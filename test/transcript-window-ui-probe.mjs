// Built UI and a synthetic long room only. All API traffic is intercepted.
// Reading, selecting and typing in a long room must behave as if every message were mounted.
import assert from 'node:assert/strict';
import {launchProbeBrowser} from './ui-probe.mjs';
import {preview} from 'vite';

const root = process.cwd(),
  server = await preview({preview: {host: '127.0.0.1', port: 5231, strictPort: true}}),
  TURNS = 400,
  errors = [];
const time = i => new Date(1791250000000 + i * 60000).toISOString();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const messages = [],
  tools = [];
for (let i = 0; i < TURNS; i++) {
  const turn = {groupId: `g${i}`, turnId: `g${i}`};
  messages.push({
    id: `u${i}`,
    role: 'user',
    ...turn,
    text: `第 ${i} 題${i % 9 ? '' : '\n很長的需求'.repeat(20)}`,
    createdAt: time(i),
    ...(i === 3 ? {attachments: [{id: 'pic', name: '早期圖片.png', kind: 'image', size: 90}]} : {})
  });
  for (let k = 0; k < 2; k++)
    messages.push({id: `p${i}-${k}`, role: 'assistant', ...turn, text: `過程 ${i}-${k}`, createdAt: time(i), partial: true});
  messages.push({
    id: `a${i}`,
    role: 'assistant',
    ...turn,
    text: `第 ${i} 答開頭\n\n${'一段回覆內容，用來撐出不同高度。'.repeat(1 + ((i * 7) % 23))}\n\n${'- 項目\n'.repeat(i % 6)}\n第 ${i} 答結尾`,
    createdAt: time(i),
    completedAt: time(i)
  });
  tools.push({id: `t${i}`, groupId: `g${i}`, name: '讀檔', status: 'completed', output: `輸出 ${i}`, createdAt: time(i)});
}
const state = (threadId, extra = {}) => ({
  threadId,
  workspace: root,
  title: threadId,
  provider: 'codex',
  model: 'gpt-new',
  accessMode: 'read-only',
  status: 'ready',
  busy: false,
  capabilities: {},
  artifacts: [],
  questions: [],
  notices: [],
  workers: [],
  conversationActivity: [],
  workerActivity: {running: 0, uncertain: false, unconfirmed: 0},
  messages: [],
  tools: [],
  ...extra
});
const long = state('long-room', {
    messages,
    tools,
    modelChanges: [{turnId: 'g200', fromModel: 'gpt-old', toModel: 'gpt-new'}]
  }),
  short = state('short-room', {messages: [{id: 's', role: 'user', text: '短房', createdAt: time(1)}]});
let browser;
try {
  browser = await launchProbeBrowser();
  // Independent pages, so the sizes run side by side.
  await Promise.all([
    [1366, 768, 100],
    [1200, 800, 125],
    [390, 844, 100]
  ].map(async ([width, height, scale]) => {
    const page = await browser.newPage({viewport: {width, height}}),
      label = `${width}x${height}@${scale}`,
      phone = width < 680;
    page.setDefaultTimeout(4000);
    page.on('pageerror', e => errors.push(`${label} ${e.message}`));
    page.on('console', m => m.type() === 'error' && !/Failed to load/.test(m.text()) && errors.push(`${label} ${m.text()}`));
    await page.addInitScript(
      ({initial, scale}) => {
        localStorage.setItem('k-appearance', JSON.stringify({interfaceScale: scale, dialogueFontSize: 16}));
        window.dateCalls = 0;
        const original = Date.prototype.toLocaleDateString;
        // Each sidebar row formats its date when it is drawn.
        Date.prototype.toLocaleDateString = function (...args) {
          window.dateCalls++;
          return original.apply(this, args);
        };
        let revision = 0;
        window.EventSource = class {
          constructor() {
            window.send = event => {
              this.onopen?.();
              this.onmessage?.({data: JSON.stringify(event)});
            };
            window.patch = changes => window.send({type: 'patch', revision: ++revision, changes});
            setTimeout(() => window.send({type: 'snapshot', state: initial}), 0);
          }
          close() {}
        };
      },
      {initial: long, scale}
    );
    await page.route('**/api/**', route => {
      const p = new URL(route.request().url()).pathname;
      if (p === '/api/attachment') return route.fulfill({contentType: 'image/png', body: png});
      return route.fulfill({
        json:
          p === '/api/projects'
            ? {projects: [{path: root, name: '假工作區'}]}
            : p === '/api/sessions'
              ? {
                  sessions: Array.from({length: 40}, (_, i) => ({
                    threadId: i ? `room-${i}` : 'long-room',
                    title: `房 ${i}`,
                    workspace: root,
                    model: 'gpt-new',
                    lastOpenedAt: time(i)
                  }))
                }
              : p === '/api/models'
                ? {models: []}
                : p === '/api/send'
                  ? {sent: true}
                  : p.endsWith('/auth')
                    ? {available: false}
                    : {}
      });
    });
    await page.goto('http://127.0.0.1:5231');
    const viewport = page.locator('.viewport'),
      frames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))),
      settle = async () => {
        for (let i = 0; i < 4; i++) await frames();
      },
      row = id => page.locator(`.transcript-row[data-row="${id}"]`),
      // Part of the visible area that shows blank stand-in space, and how much is mounted.
      look = () =>
        viewport.evaluate(v => {
          const box = v.getBoundingClientRect();
          return {
            rows: v.querySelectorAll('.transcript-row').length,
            blank: [...v.querySelectorAll('.transcript-gap')].some(g => {
              const r = g.getBoundingClientRect();
              return r.bottom > box.top + 1 && r.top < box.bottom - 1;
            }),
            fromEnd: v.scrollHeight - v.clientHeight - v.scrollTop,
            top: v.scrollTop
          };
        }),
      // The first message in view and where it sits.
      reading = () =>
        viewport.evaluate(v => {
          const top = v.getBoundingClientRect().top;
          const el = [...v.querySelectorAll('.transcript-row')].find(r => r.getBoundingClientRect().bottom > top + 5);
          return {id: el.dataset.row, y: el.getBoundingClientRect().top - top};
        }),
      yOf = id =>
        viewport.evaluate((v, id) => {
          const el = v.querySelector(`[data-row="${id}"]`);
          return el && el.getBoundingClientRect().top - v.getBoundingClientRect().top;
        }, id);
    await row(`a${TURNS - 1}`).waitFor();
    if (phone) {
      const close = page.getByRole('button', {name: '收合側欄', exact: true});
      if (await close.isVisible()) await close.click();
    }
    await settle();

    // Opens at the newest message with a small part of the room mounted.
    let now = await look();
    assert(now.fromEnd < 2, `${label} opens at the end: ${JSON.stringify(now)}`);
    assert(!now.blank && now.rows < 60, `${label} ${JSON.stringify(now)}`);

    // Wheel upwards: every step moves the text by exactly that step.
    await viewport.hover();
    for (let i = 0; i < 40; i++) {
      const before = await reading(),
        start = (await look()).top;
      await page.mouse.wheel(0, -300);
      await page.waitForFunction(start => document.querySelector('.viewport').scrollTop !== start, start);
      await settle();
      const y = await yOf(before.id);
      if (y !== null) assert(Math.abs(y - before.y - 300) < 4, `${label} step ${i}: ${before.y} -> ${y}`);
      now = await look();
      assert(!now.blank, `${label} blank after step ${i}`);
    }
    assert(now.rows < 90, `${label} mounted rows stay bounded: ${now.rows}`);

    // New words, new turns and a new run leave the reader alone, and neither the sidebar nor other rows redraw.
    const held = await reading();
    await page.evaluate(
      last =>
        window.patch({
          busy: true,
          status: 'working',
          messages: {
            remove: [],
            upsert: [
              {id: 'new-u', op: 'set', message: {id: 'new-u', role: 'user', groupId: 'new', turnId: 'new', text: '新問題', createdAt: last}},
              {id: 'new-a', op: 'set', message: {id: 'new-a', role: 'assistant', groupId: 'new', turnId: 'new', text: '新', streaming: true, createdAt: last}}
            ]
          }
        }),
      time(TURNS)
    );
    await settle();
    await page.evaluate(() => (window.dateCalls = 0));
    for (let i = 0; i < 30; i++)
      await page.evaluate(i => window.patch({messages: {remove: [], upsert: [{id: 'new-a', op: 'append', text: `字${i}\n\n`}]}}), i);
    await settle();
    assert.equal(await page.evaluate(() => window.dateCalls), 0, `${label} the sidebar must not redraw for reply text`);
    assert(Math.abs((await yOf(held.id)) - held.y) < 2, `${label} new replies moved the reader`);
    assert.match(await row('new-a').innerText(), /字29/, 'the newest reply keeps updating while reading history');

    // Back to the bottom, then follow.
    await page.getByRole('button', {name: '回到最新訊息'}).click();
    await settle();
    now = await look();
    assert(now.fromEnd < 2 && !now.blank, `${label} back to the end: ${JSON.stringify(now)}`);
    for (let i = 0; i < 10; i++) {
      await page.evaluate(i => window.patch({messages: {remove: [], upsert: [{id: 'new-a', op: 'append', text: `尾${i}\n\n`}]}}), i);
      await frames();
    }
    await settle();
    assert((await look()).fromEnd < 2, `${label} follows at the end`);
    await page.evaluate(() => window.patch({busy: false, status: 'ready'}));

    // A long stretch following the newest replies must still release earlier ones.
    await page.evaluate(async createdAt => {
      for (let i = 0; i < 48; i++) {
        const turnId = 'follow-' + i;
        const upsert = ['user', 'assistant'].map(role => {
          const id = turnId + role;
          return {id, op: 'set', message: {id, role, groupId: turnId, turnId, text: id, createdAt}};
        });
        window.patch({messages: {remove: [], upsert}});
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      }
    }, time(TURNS + 1));
    await settle();
    now = await look();
    assert(!now.blank && now.rows < 60 && now.fromEnd < 2, `${label} long follow: ${JSON.stringify(now)}`);

    // Straight to the beginning, as with the scroll bar.
    await viewport.evaluate(v => (v.scrollTop = 0));
    await settle();
    now = await look();
    assert(!now.blank && now.rows < 90, `${label} at the start: ${JSON.stringify(now)}`);
    assert.equal((await reading()).id, 'u0');
    assert.match(await row('a0').innerText(), /gpt-old/, 'replies keep the model that wrote them');
    // The same mounted reply can acquire a model or lose it when the room metadata arrives.
    await page.evaluate(() => window.patch({modelChanges: []}));
    await settle();
    await page.evaluate(() => window.patch({lastUsedModel: 'gpt-label-test'}));
    await settle();
    assert.match(await row('a0').innerText(), /gpt-label-test/);
    await page.evaluate(() => window.patch({parentThreadId: 'source'}));
    await settle();
    assert.doesNotMatch(await row('a0').innerText(), /gpt-label-test/);
    await page.evaluate(modelChanges => window.patch({parentThreadId: null, modelChanges}), long.modelChanges);
    await settle();
    const bring = async id => {
      for (let i = 0; i < 40 && !(await row(id).count()); i++) {
        await viewport.evaluate(v => (v.scrollTop += v.clientHeight));
        await settle();
      }
      await row(id).scrollIntoViewIfNeeded();
      await settle();
    };
    await bring('u3');
    await row('u3').locator('.attachment-image, .attachment-image-failed').first().waitFor();
    await viewport.evaluate(v => (v.scrollTop = 0));
    await settle();

    // Opened details survive a trip through the room.
    await bring('a1');
    await row('a1').locator('.turn-process summary').first().click();
    await row('a1').getByText('輸出 1', {exact: true}).waitFor();
    await viewport.evaluate(v => (v.scrollTop = v.scrollHeight / 2));
    await settle();
    now = await look();
    assert(!now.blank, `${label} middle: ${JSON.stringify(now)}`);
    const middle = await reading();
    assert(!['u0', 'a0'].includes(middle.id));
    assert.equal(await row('a0').count(), 0, 'far messages are released');
    await row('a1').getByText('輸出 1', {exact: true}).waitFor({state: 'attached'});

    // A selection may start far above where it ends and still holds everything in between.
    await viewport.evaluate(v => (v.scrollTop = 0));
    await settle();
    await bring('a2');
    await page.evaluate(() => {
      const from = document.querySelector('[data-row="a2"] .markdown');
      getSelection().setBaseAndExtent(from, 0, from, 1);
    });
    for (let i = 0; i < 12; i++) {
      await viewport.evaluate(v => (v.scrollTop += v.clientHeight));
      await settle();
    }
    const end = (await reading()).id;
    await page.evaluate(id => {
      const node = document.querySelector(`[data-row="${id}"]`),
        {anchorNode, anchorOffset} = getSelection();
      getSelection().setBaseAndExtent(anchorNode, anchorOffset, node, node.childNodes.length);
    }, end);
    await settle();
    const selected = await page.evaluate(() => getSelection().toString()),
      endTurn = Number(end.slice(1));
    assert(endTurn > 6, `${label} selection spans pages: ${end}`);
    for (let i = 2; i < endTurn; i++) assert(selected.includes(`第 ${i} 答結尾`), `${label} selection misses turn ${i}`);
    await page.evaluate(() => getSelection().removeAllRanges());

    // Quote and branch from an old message.
    const old = row(`a${endTurn}`);
    await old.scrollIntoViewIfNeeded();
    await settle();
    await page.evaluate(id => {
      const text = document.querySelector(`[data-row="${id}"] .markdown p`);
      getSelection().selectAllChildren(text);
      document.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
    }, `a${endTurn}`);
    await page.getByRole('button', {name: '加入聊天'}).click();
    const comment = page.locator('.response-selection-popover').getByRole('textbox');
    await comment.waitFor();
    assert(
      await page.evaluate(
        text => Object.values(sessionStorage).some(value => value.includes(text)),
        `第 ${endTurn} 答開頭`
      ),
      `${label} quotes an old reply`
    );
    // The comment stays open while its message is scrolled out of reach.
    const away = (await look()).top;
    await viewport.evaluate(v => (v.scrollTop = v.scrollHeight / 2));
    await settle();
    assert.equal(await comment.count(), 1, `${label} the open comment keeps its message`);
    await viewport.evaluate((v, top) => (v.scrollTop = top), away);
    await settle();
    await page.keyboard.press('Escape');
    await bring(`a${endTurn}`);
    await old.getByRole('button', {name: '分支'}).click();
    await page.locator('dialog[open]').waitFor();
    await page.keyboard.press('Escape');

    // The draft survives scrolling, streaming and a visit to another room.
    const input = page.getByRole('textbox', {name: '工作訊息'});
    await input.fill('還沒送出的草稿');
    await viewport.evaluate(v => (v.scrollTop = v.scrollHeight / 3));
    await settle();
    assert.equal(await input.inputValue(), '還沒送出的草稿');
    await page.evaluate(s => window.send({type: 'snapshot', state: s}), short);
    await row('s').waitFor();
    await page.evaluate(s => window.send({type: 'snapshot', state: s}), long);
    await row(`a${TURNS - 1}`).waitFor();
    await settle();
    now = await look();
    assert(now.fromEnd < 2 && !now.blank, `${label} reopened: ${JSON.stringify(now)}`);
    assert.equal(await input.inputValue(), '還沒送出的草稿');

    // Sending from an old message goes to the newest one.
    await viewport.evaluate(v => (v.scrollTop = 1000));
    await settle();
    await page.getByRole('button', {name: '送出訊息'}).click();
    await settle();
    now = await look();
    assert(now.fromEnd < 2 && !now.blank, `${label} after sending: ${JSON.stringify(now)}`);

    // A narrower window re-measures without losing the place.
    if (!phone) {
      await viewport.evaluate(v => (v.scrollTop = v.scrollHeight / 2));
      await settle();
      const place = await reading();
      await page.setViewportSize({width: 900, height});
      await settle();
      assert(!(await look()).blank, `${label} blank after resize`);
      const y = await yOf(place.id);
      assert(y !== null && Math.abs(y - place.y) < height, `${label} resize kept the place: ${place.y} -> ${y}`);
    }
    // Do not lose the first visible row as a short conversation grows into a long one.
    const grow = async turns => {
      await page.evaluate(s => window.send({type: 'snapshot', state: s}), state('growing', {
        messages: messages.slice(0, 4 * turns)
      }));
      await row('a' + (turns - 1)).waitFor();
      await settle();
    };
    await grow(6);
    await viewport.evaluate(v => (v.scrollTop = 0));
    await settle();
    assert.equal((await reading()).id, 'u0');
    await row('a0').locator('.turn-process summary').first().click();
    await settle();
    await grow(7);
    assert.equal(await row('a0').locator('.turn-process[open]').count(), 1, 'first open details survive growth');
    assert.equal((await reading()).id, 'u0', `${label} first window preserves reading position`);
    assert(!(await look()).blank);
    console.log(`ok ${label}`);
    await page.close();
  }));
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await new Promise(r => server.httpServer.close(r));
}
process.exit(0);
