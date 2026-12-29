import assert from 'node:assert/strict';
import {launchProbeBrowser} from './ui-probe.mjs';
import {preview} from 'vite';

// Built UI, fake room and intercepted sends. Exercise Chromium's real preedit
// range without operating the user's desktop or depending on an installed IME.
const server = await preview({preview: {host: '127.0.0.1', port: 5271, strictPort: true}});
const history = 150;
const state = {
  threadId: 'ime',
  title: '輸入測試',
  workspace: process.cwd(),
  status: 'working',
  busy: true,
  model: 'gpt-6.3-astra',
  provider: 'codex',
  accessMode: 'workspace-write',
  capabilities: {},
  questions: [],
  artifacts: [],
  conversationActivity: [],
  messages: Array.from({length: history + 1}, (_, i) => {
    const common = {
      groupId: 'g' + i,
      turnId: 't' + i,
      createdAt: new Date(Date.now() - (history - i) * 10000).toISOString()
    };
    return [
      {...common, role: 'user', id: 'u' + i, text: '測試 ' + i},
      {
        ...common,
        role: 'assistant',
        id: 'a' + i,
        ...(i === history
          ? {text: '進行中', partial: true}
          : {completedAt: common.createdAt, text: '**舊訊息** ' + i + '\n\n- 一\n- 二\n- 三'})
      }
    ];
  }).flat(),
  tools: Array.from({length: history * 10}, (_, i) => ({
    id: 'tool' + i,
    groupId: 'g' + Math.floor(i / 10),
    status: 'completed',
    output: '好'
  }))
};
const sends = [],
  errors = [];
let browser;
const pending = Promise.withResolvers(),
  ack = Promise.withResolvers();
try {
  browser = await launchProbeBrowser();
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => {
    errors.push(error.message);
    console.error(error.message);
  });
  await page.addInitScript(initial => {
    window.EventSource = class {
      constructor() {
        let revision = 0;
        const emit = event => this.onmessage?.({data: JSON.stringify(event)});
        window.tick = () =>
          emit({
            type: 'patch',
            revision: ++revision,
            changes: {messages: {upsert: [{op: 'append', id: initial.messages.at(-1).id, text: '。'}]}}
          });
        window.switchRoom = (threadId, busy = true) =>
          emit({type: 'snapshot', revision: 0, state: {...initial, threadId, busy, status: busy ? 'working' : 'ready'}});
        setTimeout(() => emit({type: 'snapshot', revision, state: initial}), 0);
      }
      close() {}
    };
    window.stats = {writes: [], times: 0, drafts: [], long: []};
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
      ...desc,
      set(v) {
        if (this.matches('.composer-input')) stats.writes.push([this.value, v]);
        desc.set.call(this, v);
      }
    });
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === 'k-draft:ime') stats.drafts.push(v);
      return set.call(this, k, v);
    };
    const time = Date.prototype.toLocaleTimeString,
      // The finished reply just above the streaming one: on screen, so a needless redraw would show.
      settled = Date.parse(initial.messages.at(-3).createdAt);
    Date.prototype.toLocaleTimeString = function (...args) {
      if (this.getTime() === settled) stats.times++;
      return time.apply(this, args);
    };
    new PerformanceObserver(list => {
      stats.long.push(...list.getEntries().map(e => Math.round(e.duration)));
    }).observe({entryTypes: ['longtask']});
  }, state);
  await page.route('**/api/**', async route => {
    const request = route.request(),
      url = new URL(request.url());
    let json = {};
    if (url.pathname === '/api/state') json = state;
    if (url.pathname === '/api/projects') json = {projects: []};
    if (url.pathname === '/api/sessions') json = {sessions: []};
    if (url.pathname === '/api/models') json = {models: []};
    if (url.pathname === '/api/native/files/search') json = {files: [{path: '測試.txt'}]};
    if (url.pathname === '/api/send') {
      sends.push(request.postDataJSON().text);
      if (sends.length === 2) {
        pending.resolve();
        await ack.promise;
      }
      json = {sent: true};
    }
    await route.fulfill({json});
  });
  await page.goto('http://127.0.0.1:5271');
  const field = page.locator('.composer-input'),
    cdp = await page.context().newCDPSession(page);
  await field.click();
  // A long room mounts only the messages near the reading position.
  for (const id of [history - 1, history])
    await page.locator('.transcript-row[data-row="a' + id + '"] .assistant-message').waitFor({state: 'attached'});
  assert.ok(await page.evaluate(() => stats.times > 0));
  await page.evaluate(() => {
    stats.times = 0;
    stats.long = [];
  });
  const compose = text =>
    cdp.send('Input.imeSetComposition', {text, selectionStart: text.length, selectionEnd: text.length});
  const commit = text => cdp.send('Input.insertText', {text});
  const samples = [];
  for (const text of ['確', '確認', '確認卡', '確認卡沒', '確認卡沒放', '確認卡沒放掉']) {
    const start = performance.now();
    await page.evaluate(() => window.tick());
    await compose(text);
    await page.evaluate(
      () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    samples.push(Math.round(performance.now() - start));
  }
  await field.evaluate(el =>
    el.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, key: 'Enter', isComposing: true}))
  );
  assert.equal(await page.evaluate(() => sessionStorage.getItem('k-draft:ime')), null);
  assert.deepEqual(sends, []);
  await commit('確認卡沒放掉');
  await page.getByText('進行中。。。。。。', {exact: true}).waitFor({state: 'attached'});
  const stats = await page.evaluate(() => window.stats);
  console.log(JSON.stringify({samples, stats}));
  assert.deepEqual(stats.writes, []);
  assert.equal(stats.times, 0);
  assert.deepEqual(stats.drafts, ['確認卡沒放掉']);
  assert.equal(await field.inputValue(), '確認卡沒放掉');
  await field.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.composer-input').value);
  assert.deepEqual(sends, ['確認卡沒放掉']);
  // An intentional repetition is valid, including when entered in the middle.
  await field.fill('前後');
  await field.evaluate(el => el.setSelectionRange(1, 1));
  for (let i = 0; i < 2; i++) {
    await compose('點數');
    await page.evaluate(() => window.tick());
    await commit('點數不夠');
  }
  assert.equal(await field.inputValue(), '前點數不夠點數不夠後');
  assert.equal(await field.evaluate(el => el.selectionStart), 9);
  await field.press('Shift+Enter');
  assert.equal(await field.inputValue(), '前點數不夠點數不夠\n後');
  await field.press('Enter');
  await pending.promise;
  assert.deepEqual(sends, ['確認卡沒放掉', '前點數不夠點數不夠\n後']);
  await field.press('Control+a');
  await compose('新草');
  const response = page.waitForResponse('**/api/send');
  ack.resolve();
  await response;
  await page.waitForFunction(() => sessionStorage.getItem('k-draft:ime') === null);
  assert.equal(await field.inputValue(), '新草');
  await commit('新草稿');
  await page.evaluate(() => window.switchRoom('other'));
  await page.waitForFunction(() => !document.querySelector('.composer-input').value);
  await field.fill('另一房');
  await page.evaluate(() => window.switchRoom('ime'));
  await page.waitForFunction(() => document.querySelector('.composer-input').value === '新草稿');
  await field.fill('新草稿 @');
  await compose('測試');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('k-draft:ime')), '新草稿 @');
  await page.locator('.native-file-picker').getByText('測試.txt', {exact: true}).click();
  assert.equal(await field.inputValue(), '新草稿 "測試.txt" ');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('k-draft:other')), '另一房');
  assert.equal(sends.length, 2);
  await page.evaluate(() => window.switchRoom('idle', false));
  const send = page.getByRole('button', {name: '送出訊息', exact: true});
  await send.waitFor();
  await field.click();
  await compose('待命時選字');
  assert.ok(await send.isEnabled());
  await send.click();
  await page.waitForFunction(() => !document.querySelector('.composer-input').value);
  assert.deepEqual(sends, ['確認卡沒放掉', '前點數不夠點數不夠\n後', '待命時選字']);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.httpServer.close();
}
