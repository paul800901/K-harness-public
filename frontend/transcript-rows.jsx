import React, {useContext, useMemo, useRef, useState} from 'react';
import {flushSync} from 'react-dom';
import {ThreadPrimitive, useAuiState} from '@assistant-ui/react';
import {TranscriptContext} from './app-common.jsx';
import {messageComponents} from './chat-messages.jsx';
import {estimateHeight, isDiscussionPart, rowOffsets, rowsBetween, shownRows} from './transcript-window.mjs';

// Only messages near the reading position are mounted and handed to the chat library. Blank space of the
// same height stands in for the others, so the scroll bar still covers the whole conversation.
// A handful of messages costs less to keep than to measure and swap while the composer resizes.
const SMALL_ROOM = 12;
const NEAR = 0.75, // screens left before the next messages are fetched from memory
  AHEAD = 1.5; // screens kept ready above and below

export function useTranscriptWindow(index, keepId) {
  const [stored, setView] = useState(null),
    [sizes] = useState(() => ({known: new Map(), guessed: new Map(), width: 720, gap: 32}));
  const {rows, position} = index;
  const heightOf = id => {
    const known = sizes.known.get(id) ?? sizes.guessed.get(id);
    if (known !== undefined) return known;
    const guess = estimateHeight(index.byId.get(id), sizes.width);
    sizes.guessed.set(id, guess);
    return guess;
  };
  const previous = useRef([]);
  const view = useMemo(() => {
    if (rows.length <= SMALL_ROOM) return {from: rows[0], to: null, keep: []};
    if (stored && position.has(stored.from) && (stored.to === null || position.has(stored.to))) return stored;
    let from = rows.length - 1;
    for (let height = 0; from > 0 && height < window.innerHeight * (1 + AHEAD); from--) height += heightOf(rows[from]);
    // Keep the old rows until Column measures the new window, including a short room's
    // first transition to windowing. Open details and selections must survive that commit.
    return {from: rows[from], to: null, keep: previous.current.map(message => message.id)};
  }, [rows, stored]);
  const messages = shownRows(rows, position, view).map(i => index.byId.get(rows[i]));
  // A last message that shows nothing still tells the library whether a reply has begun.
  const last = index.messages.at(-1);
  if (last && !position.has(last.id)) messages.push(last);
  if (messages.length !== previous.current.length || messages.some((m, i) => m !== previous.current[i]))
    previous.current = messages;
  return {messages: previous.current, view, setView, sizes, heightOf, keepId};
}

// A finished message is drawn again only when its own record, its turn's details or a room setting changed,
// not for every word another message receives.
const Row = React.memo(function Row({id}) {
  const live = useContext(TranscriptContext),
    {index, settled} = live;
  const record = index.byId.get(id),
    group = index.groups.get(id);
  const own = useMemo(() => ({...settled}), [settled, index.version, record, group, index.detailMark(group)]);
  const current =
    !record || isDiscussionPart(record) || group === index.groups.get(index.messages.at(-1)?.id);
  return (
    <div className="transcript-row" data-row={id}>
      <TranscriptContext.Provider value={current ? live : own}>
        <ThreadPrimitive.Unstable_MessageById messageId={id} components={messageComponents} />
      </TranscriptContext.Provider>
    </div>
  );
});

export function TranscriptRows({list, columnRef, covered}) {
  const {index} = useContext(TranscriptContext),
    // What the library holds, which follows `list` one step later.
    stored = useAuiState(s => s.thread.messages);
  const offsets = useMemo(
    () => rowOffsets(index.rows, list.heightOf, list.sizes.gap),
    [index.rows, list.view]
  );
  const items = [];
  let next = 0;
  stored.forEach((message, i) => {
    const at = index.position.get(message.id);
    if (at === undefined) {
      // The library's own placeholder while the first words of a reply are awaited.
      if (i === stored.length - 1 && !index.byId.has(message.id)) items.push({id: message.id});
      return;
    }
    if (at > next) items.push({gap: `gap-${message.id}`, height: Math.max(0, offsets[at] - offsets[next] - list.sizes.gap)});
    items.push({id: message.id});
    next = at + 1;
  });
  if (!items.length) return null;
  return (
    <Column
      ref={columnRef}
      covered={covered}
      index={index}
      list={list}
      rows={index.rows}
      layout={items.map(item => item.id ?? item.height).join('\n')}
    >
      {items.map(item =>
        item.id ? (
          <Row key={item.id} id={item.id} />
        ) : (
          <div key={item.gap} className="transcript-gap" style={{height: item.height}} aria-hidden="true" />
        )
      )}
    </Column>
  );
}

// A class because only getSnapshotBeforeUpdate can read the old positions right before the rows change.
class Column extends React.Component {
  root = React.createRef();
  componentDidMount() {
    this.viewport = this.root.current.closest('.viewport');
    this.viewport.addEventListener('scroll', this.onScroll, {passive: true});
    document.addEventListener('selectionchange', this.onSelection);
    this.observer = new ResizeObserver(() => this.check());
    this.observer.observe(this.viewport);
    this.observer.observe(this.root.current);
    this.readSizes();
    this.toEnd();
    this.check();
  }
  componentWillUnmount() {
    this.viewport.removeEventListener('scroll', this.onScroll);
    document.removeEventListener('selectionchange', this.onSelection);
    this.observer.disconnect();
    if (this.frame) cancelAnimationFrame(this.frame);
  }
  getSnapshotBeforeUpdate(previous) {
    if (previous.layout === this.props.layout) return null;
    const {scrollTop, scrollHeight, clientHeight} = this.viewport;
    if (scrollHeight - clientHeight - scrollTop < 1.5) return {end: true};
    return {visible: this.visibleRows().map(row => [row, this.topOf(row) - scrollTop])};
  }
  componentDidUpdate(previous, _state, before) {
    // The message library can commit the new rows one render after the index changed.
    if (previous.rows !== this.props.rows) this.rowsPending = true;
    // Keep the same line breaks behind a covering page. Restoring the panel changes
    // the available width again before the next frame.
    if (!previous.covered && this.props.covered) this.root.current.style.maxWidth = this.props.list.sizes.width + 'px';
    if (previous.covered && !this.props.covered) this.onScroll();
    if (!before) return;
    if (before.end) this.toEnd();
    else {
      // Whatever changed above, the line being read stays where it was.
      const [row, top] = before.visible.find(([row]) => row.isConnected) ?? [];
      const moved = row ? this.topOf(row) - this.viewport.scrollTop - top : 0;
      if (moved) this.viewport.scrollTop += moved;
    }
    if (this.rowsPending) {
      this.rowsPending = false;
      this.move();
    } else if (!previous.covered) this.check();
  }
  rowElements = () => [...this.root.current.children].filter(element => element.dataset.row);
  visibleRows() {
    const {scrollTop, clientHeight} = this.viewport;
    return this.rowElements().filter(
      row => this.topOf(row) + row.offsetHeight > scrollTop && this.topOf(row) < scrollTop + clientHeight
    );
  }
  topOf = element => element.offsetTop - this.viewport.offsetTop;
  toEnd = () => {
    this.viewport.scrollTop = this.viewport.scrollHeight;
  };
  // Runs in the frame of the scroll itself, after the library noted that the human left the end.
  onScroll = () => {
    this.frame ??= requestAnimationFrame(() => {
      this.frame = null;
      if (!this.props.covered && this.root.current.style.maxWidth) this.root.current.style.maxWidth = '';
      this.check(true);
    });
  };
  // Selecting from here to a message far away must not leave blank space in the middle.
  onSelection = () => {
    if (this.selectedRows().some(id => !this.root.current.querySelector(`[data-row="${CSS.escape(id)}"]`)))
      this.move({now: true});
  };
  // Heights depend on the width, so a resized panel or rotated phone starts over.
  readSizes() {
    const {sizes} = this.props.list;
    sizes.width = this.root.current.clientWidth;
    sizes.gap = parseFloat(getComputedStyle(this.root.current).rowGap) || 0;
    sizes.known.clear();
    sizes.guessed.clear();
  }
  selectedRows() {
    const selected = window.getSelection(),
      {rows, position} = this.props.index;
    const [a, b] = [selected?.anchorNode, selected?.focusNode].map(node => {
      const row = (node?.nodeType === 1 ? node : node?.parentElement)?.closest('.transcript-row');
      return this.root.current.contains(row) ? position.get(row.dataset.row) : undefined;
    });
    if (a === undefined || b === undefined) return a === undefined ? [] : [rows[a]];
    return rows.slice(Math.min(a, b), Math.max(a, b) + 1);
  }
  check(now = false) {
    const {scrollTop, clientHeight} = this.viewport;
    if (this.props.covered || !clientHeight) return;
    if (this.root.current.clientWidth !== this.props.list.sizes.width) {
      this.readSizes();
      this.move({force: true});
      return;
    }
    let near = false,
      blank = false;
    for (const gap of this.root.current.querySelectorAll(':scope>.transcript-gap')) {
      const above = scrollTop - this.topOf(gap) - gap.offsetHeight,
        below = this.topOf(gap) - scrollTop - clientHeight;
      near ||= above < clientHeight * NEAR && below < clientHeight * NEAR;
      blank ||= above < 0 && below < 0;
    }
    // Never paint the blank space when the browser gives us the chance to fill it first.
    if (near) this.move({now: now && blank});
  }
  move({now = false, force = false} = {}) {
    const {index, list} = this.props,
      {rows} = index,
      {scrollTop, clientHeight} = this.viewport;
    if (!clientHeight || rows.length <= SMALL_ROOM) return;
    // A bounded range already keeps just the last new row. Don't move it using a covering page's width.
    if (this.props.covered && list.view.to !== null) return;
    const mounted = this.rowElements();
    // Background replies still need a bounded window, but a covering page can change line breaks.
    if (!this.props.covered && this.root.current.clientWidth === list.sizes.width) {
      for (const row of mounted) list.sizes.known.set(row.dataset.row, row.offsetHeight);
    }
    const offsets = rowOffsets(rows, list.heightOf, list.sizes.gap),
      // Count from a message in view: the space above it may still have its previous estimate.
      seen = this.visibleRows().find(row => index.position.has(row.dataset.row)),
      top = seen
        ? offsets[index.position.get(seen.dataset.row)] + scrollTop - this.topOf(seen)
        : scrollTop - this.topOf(this.root.current),
      [first, last] = rowsBetween(offsets, top - clientHeight * AHEAD, top + clientHeight * (1 + AHEAD));
    const from = rows[first],
      to = last === rows.length - 1 ? null : rows[last];
    // Anything the human opened, selected or is typing in stays mounted wherever they scroll.
    const keep = [
      ...new Set([
        ...mounted
          .filter(row => row.matches(':focus-within') || row.querySelector('details[open],dialog[open],[data-expanded="true"]'))
          .map(row => row.dataset.row),
        ...this.selectedRows(),
        ...(list.keepId ? [list.keepId] : [])
      ])
    ].filter(id => index.position.has(id));
    const {view} = list;
    if (!force && from === view.from && to === view.to && keep.join('\n') === view.keep.join('\n')) return;
    const update = () => list.setView({from, to, keep});
    if (now) flushSync(update);
    else update();
  }
  render() {
    return (
      <div ref={this.root} className="transcript-rows">
        {this.props.children}
      </div>
    );
  }
}
