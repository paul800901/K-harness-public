// Which messages of a long room are on screen, without re-reading the whole room for every streamed word.
// No React and no DOM here; frontend/transcript-rows.jsx measures and scrolls.
import {groupConversationMessages} from '../shared/conversation-groups.mjs';

export const isQuoteableReply = record =>
  record?.role === 'assistant' && !!record.text?.trim() && !record.partial && !record.streaming;
// Older projections used the native message UUID as their only proof of a public text snapshot.
const hasNativeReplySnapshot = record =>
  record?.role === 'assistant' && !!record.text?.trim() && !!(record.nativeSnapshot || record.nativeUuid);
export const isCompletedReply = record =>
  isQuoteableReply(record) && !!(record.completedAt || hasNativeReplySnapshot(record));
export const isTranscriptReply = (record, group) =>
  record?.role === 'assistant' &&
  (record.id === group.latestAssistant?.id ||
    record.id === group.conclusion?.id ||
    isCompletedReply(record) ||
    hasNativeReplySnapshot(record));
export const isDiscussionPart = record => record?.kind === 'discussion' && !record.summary;

// A streamed word replaces one record by a copy that differs in text only. Text that appears or vanishes
// can change what is shown, so only non-blank to non-blank counts.
function onlyTextChanged(a, b) {
  if (a.id !== b.id || !a.text?.trim?.() || !b.text?.trim?.()) return false;
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every(key => key === 'text' || a[key] === b[key]);
}

/** Lookups for one room, kept in place. `version` moves whenever anything but reply text changed. */
export function createTranscriptIndex() {
  let modelInputs = [],
    tools = [],
    reasoning = [];
  const marks = new Map(),
    turnGroups = new Map();
  const index = {
    version: 0,
    messages: [],
    byId: new Map(),
    groups: new Map(),
    userTurns: new Map(),
    replyModels: new Map(),
    latestConclusionId: undefined,
    // Ids of the messages that show something, oldest first, and each one's place in that list.
    rows: [],
    position: new Map(),
    // Moves when a tool record or a thought of this group changed.
    detailMark: group => `${marks.get(null) ?? 0}:${marks.get(group?.id) ?? 0}`,
    update(state) {
      const messages = state.messages ?? [];
      if (messages !== index.messages && !updateText(messages)) rebuild(messages);
      const inputs = [index.version, state.modelChanges, state.lastUsedModel, state.parentThreadId];
      if (inputs.some((value, i) => value !== modelInputs[i])) {
        modelInputs = inputs;
        readReplyModels(state);
      }
      tools = markChanges(tools, state.tools, (a, b) => a === b);
      // Thoughts arrive as a fresh copy every time, so compare what they say.
      reasoning = markChanges(reasoning, state.reasoning, (a, b) => a.text === b.text);
      return index;
    }
  };
  function updateText(messages) {
    if (messages.length !== index.messages.length) return false;
    const changed = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i] === index.messages[i]) continue;
      if (!onlyTextChanged(index.messages[i], messages[i])) return false;
      changed.push([index.messages[i], messages[i]]);
    }
    for (const [before, after] of changed) {
      const old = index.groups.get(after.id),
        swap = record => (record === before ? after : record);
      if (index.byId.get(after.id) === before) index.byId.set(after.id, after);
      if (index.userTurns.get(after.turnId) === before) index.userTurns.set(after.turnId, after);
      const group = {
        ...old,
        messages: old.messages.map(swap),
        latestAssistant: swap(old.latestAssistant),
        conclusion: swap(old.conclusion),
        root: swap(old.root)
      };
      for (const message of group.messages) index.groups.set(message.id, group);
    }
    index.messages = messages;
    return true;
  }
  function rebuild(messages) {
    index.version++;
    index.messages = messages;
    index.byId.clear();
    index.groups.clear();
    index.userTurns.clear();
    turnGroups.clear();
    index.latestConclusionId = undefined;
    for (const group of groupConversationMessages(messages))
      for (const message of group.messages) {
        index.groups.set(message.id, group);
        if (message.turnId) turnGroups.set(message.turnId, group.id);
      }
    for (const message of messages) {
      index.byId.set(message.id, message);
      if (message.role === 'user' && !index.userTurns.has(message.turnId)) index.userTurns.set(message.turnId, message);
    }
    const rows = [],
      runs = new Set();
    for (const message of messages) {
      const group = index.groups.get(message.id);
      if (group?.conclusion?.id === message.id) index.latestConclusionId = message.id;
      if (index.byId.get(message.id) !== message) continue;
      let shown = message.role === 'user';
      if (isDiscussionPart(message)) {
        // A discussion shows one entry, at its first message.
        shown = !runs.has(message.runId);
        runs.add(message.runId);
      } else if (message.role === 'assistant')
        shown = message.kind === 'discussion' || !group || isTranscriptReply(message, group);
      if (shown) rows.push(message.id);
    }
    if (rows.length !== index.rows.length || rows.some((id, i) => id !== index.rows[i])) {
      index.rows = rows;
      index.position.clear();
      rows.forEach((id, i) => index.position.set(id, i));
    }
  }
  // Which main model wrote each reply, replayed from the recorded switches. Claude keeps no switch record,
  // so its replies stay without a model here and show only the provider. A branch does not carry the
  // source room's switches and the view has no fork boundary, so its replies get a model only after a
  // switch recorded in the branch itself; earlier ones, inherited or not, show only the provider.
  function readReplyModels(state) {
    const changes = state.modelChanges ?? [],
      switched = new Map();
    for (const change of changes) if (!switched.has(change.turnId)) switched.set(change.turnId, change);
    index.replyModels.clear();
    let model = state.parentThreadId ? null : (changes[0]?.fromModel ?? state.lastUsedModel ?? null);
    for (const message of index.messages) {
      const change = message.role === 'user' && (switched.get(message.turnId) ?? switched.get(message.id));
      if (change) model = change.toModel;
      else if (message.role === 'assistant' && model) index.replyModels.set(message.id, model);
    }
  }
  function markChanges(before, value, same) {
    const after = Array.isArray(value) ? value : [];
    if (value === before) return before;
    const mark = id => marks.set(id, (marks.get(id) ?? 0) + 1);
    if (after.length < before.length || before.some((item, i) => item.id !== after[i].id)) {
      mark(null);
      return after;
    }
    const touched = new Set();
    after.forEach((item, i) => {
      if (before[i] && same(before[i], item)) return;
      for (const id of [item.groupId, before[i]?.groupId, turnGroups.get(item.turnId)]) if (id) touched.add(id);
    });
    for (const id of touched) mark(id);
    return after;
  }
  return index;
}

/** A first guess for a message that was never on screen; replaced by its real height once it was. */
export function estimateHeight(record, width = 720) {
  const perLine = Math.max(12, Math.floor(width / 15)),
    text = record?.text ?? '';
  let lines = 0;
  for (let from = 0; from <= text.length && lines < 400; ) {
    const end = text.indexOf('\n', from),
      stop = end < 0 ? text.length : end;
    lines += Math.max(1, Math.ceil((stop - from) / perLine));
    from = stop + 1;
  }
  // Long human messages are folded to eight lines.
  return 70 + 28 * (record?.role === 'user' ? Math.min(lines, 9) : lines);
}

/** offsets[i] is where row i starts; the last entry is the full height. Every row includes the gap below it. */
export function rowOffsets(rows, heightOf, gap) {
  const offsets = [0];
  for (const id of rows) offsets.push(offsets.at(-1) + heightOf(id) + gap);
  return offsets;
}

/** The rows touching [top, bottom], as [first, last]. */
export function rowsBetween(offsets, top, bottom) {
  const last = offsets.length - 2;
  if (last < 0) return [0, -1];
  // First row that ends below y.
  const at = y => {
    let low = 0,
      high = last;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (offsets[middle + 1] > y) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  return [at(top), at(bottom)];
}

/**
 * Turns a stored window into row numbers. The window holds ids, so messages added or removed elsewhere do
 * not move it. The last row always stays: new replies arrive there and "back to the bottom" lands on it.
 */
export function shownRows(rows, position, {from, to, keep = []}) {
  const last = rows.length - 1;
  if (last < 0) return [];
  // to === null follows the end of the conversation.
  const start = position.get(from),
    end = to === null ? last : position.get(to);
  const shown = new Set([last]);
  if (start !== undefined && end !== undefined)
    for (let i = Math.min(start, end); i <= Math.max(start, end); i++) shown.add(i);
  for (const id of keep) if (position.has(id)) shown.add(position.get(id));
  return [...shown].sort((a, b) => a - b);
}
