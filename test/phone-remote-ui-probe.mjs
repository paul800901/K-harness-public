// Offline React UI probe: synthetic room and responses, no server or real K data.
// K_REMOTE_TEST_DIST selects an existing desktop build; K_REMOTE_TEST_OUT keeps evidence.
// Pass --fixture-only to check the unmodified React fixture without the Android layout.
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {launchProbeBrowser, probeEvidenceDir} from './ui-probe.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const dist = path.resolve(process.env.K_REMOTE_TEST_DIST ?? path.join(process.cwd(), 'dist-ui'));
const out = path.resolve(process.env.K_REMOTE_TEST_OUT ?? probeEvidenceDir('phone-remote-ui'));
const fixtureOnly = process.argv.includes('--fixture-only');
const base = {
  threadId: 'synthetic-phone-room',
  workspace: 'D:\\假工作區',
  title: '手機版 K',
  provider: 'codex',
  model: 'gpt-6.3-astra',
  modelDisplayName: 'GPT-6.3 Astra',
  effort: 'ultra',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  accessMode: 'danger-full-access',
  status: 'ready',
  busy: false,
  capabilities: {},
  tools: [],
  questions: [],
  artifacts: [],
  notices: [],
  workers: [],
  conversationActivity: [],
  messages: [
    {id: 'user-1', role: 'user', groupId: 'group-1', turnId: 'turn-1',
      text: '用手機連到電腦後，我可以怎麼接續工作？'},
    {id: 'assistant-1', role: 'assistant', groupId: 'group-1', turnId: 'turn-1',
      text: '開啟原本的對話，就能接著查看進度、回覆問題，也可以加入附件。\n\n切換到手機工作不會停止電腦上的任務。兩邊的草稿和附件都會留在原處。'}
  ]
};
const model = {
  model: base.model, displayName: base.modelDisplayName, provider: base.provider,
  inputModalities: ['text', 'image'], defaultReasoningEffort: 'ultra',
  supportedReasoningEfforts: base.efforts.map(reasoningEffort => ({reasoningEffort}))
};
const html = (await readFile(path.join(dist, 'index.html'), 'utf8'))
  .replace(/<html\b/i, '<html data-k-remote="true"');
assert.match(html, /data-k-remote="true"/);
const layoutPath = path.join(root, 'android', 'assets', 'remote');
const layout = fixtureOnly ? null : await readFile(path.join(layoutPath, 'layout.js'), 'utf8');
const css = fixtureOnly ? null : await readFile(path.join(layoutPath, 'layout.css'));
await mkdir(out, {recursive: true});
const report = {fixtureOnly, dist, results: [], pageErrors: [], blockedRequests: []};
let browser, page;

function rectInViewport(box, viewport) {
  return box && box.width > 0 && box.height > 0 && box.x >= -1 && box.y >= -1 &&
    box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1;
}
async function visibleInViewport(locator, label) {
  await locator.waitFor({state: 'visible'});
  const box = await locator.boundingBox();
  assert(rectInViewport(box, page.viewportSize()), `${label} is outside the visible viewport: ${JSON.stringify(box)}`);
  return box;
}
async function measure(name) {
  const sample = await page.evaluate(() => {
    const rect = selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom};
    };
    return {
      viewport: {width: innerWidth, height: innerHeight},
      documentWidth: document.documentElement.scrollWidth,
      header: rect('.app > main > header'),
      transcript: rect('.viewport'),
      composer: rect('.composer-card'),
      room: rect('.kr-room'),
      more: rect('.kr-more'),
      place: rect('.kr-place')
    };
  });
  report.results.push({name, ...sample});
  await page.screenshot({path: path.join(out, `${name}.png`)});
  return sample;
}
async function update(state) {
  await page.evaluate(s => window.fixtureSnapshot(s), state);
}
async function installFixture(width, height) {
  page = await browser.newPage({
    viewport: {width, height}, deviceScaleFactor: 2, hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0 Mobile Safari/537.36',
    serviceWorkers: 'block'
  });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.addInitScript(initial => {
    window.EventSource = class {
      constructor() {
        window.fixtureSnapshot = state => {
          this.onopen?.();
          this.onmessage?.({data: JSON.stringify({type: 'snapshot', state})});
        };
        window.fixtureDisconnect = () => this.onerror?.();
        setTimeout(() => window.fixtureSnapshot(initial), 0);
      }
      close() {}
    };
  }, base);
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== 'https://k.test' || request.method() !== 'GET') {
      report.blockedRequests.push({method: request.method(), url: request.url()});
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({contentType: 'text/html; charset=utf-8', body: html,
      headers: {'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: http: https:; connect-src 'self' wss://generativelanguage.googleapis.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}});
    if (url.pathname === '/__k_android/remote-layout-v1.css' && css)
      return route.fulfill({contentType: 'text/css; charset=utf-8', body: css});
    if (url.pathname.startsWith('/api/')) {
      const json = url.pathname === '/api/state' ? base :
        url.pathname === '/api/schedules' ? {schedules: []} :
        url.pathname === '/api/voice/log' ? {entries: [], notes: []} :
        url.pathname === '/api/models' ? {models: [model]} :
        url.pathname === '/api/projects' ? {projects: [{path: base.workspace, name: '工作區'}]} :
        url.pathname === '/api/sessions' ? {sessions: []} : {};
      return route.fulfill({json});
    }
    if (/^\/assets\/[^/]+$/.test(url.pathname)) {
      try {
        const file = path.join(dist, 'assets', path.basename(url.pathname));
        const type = {'.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg',
          '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2'}[path.extname(file)] ?? 'application/octet-stream';
        return route.fulfill({contentType: type, body: await readFile(file)});
      } catch {
        report.blockedRequests.push({method: request.method(), url: request.url(), reason: 'missing local asset'});
        return route.abort();
      }
    }
    // The build may declare a manifest; it is not needed for an offline layout probe.
    if (url.pathname === '/manifest.webmanifest') return route.fulfill({json: {}});
    report.blockedRequests.push({method: request.method(), url: request.url()});
    return route.abort();
  });
  await page.goto('https://k.test/');
  await page.locator('.remote-connection.connected').waitFor();
  await page.getByText('用手機連到電腦後，我可以怎麼接續工作？').waitFor({state: 'attached'});
  await page.getByText('開啟原本的對話，就能接著查看進度、回覆問題，也可以加入附件。', {exact: false})
    .first().waitFor({state: 'attached'});
  await page.locator('.composer-card').waitFor();
}
async function installLayout() {
  assert.equal(await page.evaluate(layout), true, 'layout.js must accept this remote page');
  await page.evaluate(() => {
    const channel = new MessageChannel();
    window.fixtureSignals = [];
    channel.port1.onmessage = event => window.fixtureSignals.push(event.data);
    window.fixturePort = channel.port1;
    // Android WebView.postWebMessage has no web window as source.
    window.dispatchEvent(new MessageEvent('message', {data: 'k-remote-layout-v1', ports: [channel.port2]}));
  });
  await page.waitForFunction(() => window.fixtureSignals.includes('compact'));
  await page.locator('html.kr-compact .kr-room').waitFor({state: 'visible'});
}
async function checkPinch() {
  const client = await page.context().newCDPSession(page);
  const pinch = async (y, start, step) => {
    for (let i = 0; i <= 10; i++) {
      const d = start + i * step;
      await client.send('Input.dispatchTouchEvent', {
        type: i ? 'touchMove' : 'touchStart',
        touchPoints: [{x: 160 - d, y, id: 1}, {x: 160 + d, y, id: 2}]
      });
    }
    await client.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  for (const y of [28, 320, 710]) {
    await pinch(y, 60, 4);
    assert.deepEqual(await page.evaluate(() => [visualViewport.scale, visualViewport.offsetLeft, scrollX]),
      [1, 0, 0], `page shifted after pinch at y=${y}`);
  }
  // A picture may have been closed before the user pinched back to normal.
  await client.send('Emulation.setPageScaleFactor', {pageScaleFactor: 1.25});
  await page.waitForFunction(() => visualViewport.scale > 1 && document.documentElement.hasAttribute('data-zoomed'));
  await pinch(300, 110, -6);
  await page.waitForFunction(() => visualViewport.scale === 1 && !document.documentElement.hasAttribute('data-zoomed') &&
    document.querySelector('.app').offsetHeight === innerHeight);
  await pinch(28, 60, 4);
  assert.equal(await page.evaluate(() => visualViewport.scale), 1, 'pinch guard must resume after zooming out');
  await client.detach();
}
async function exercise(width) {
  const viewport = page.viewportSize();
  const initial = await measure(`${width}-before`);
  if (!fixtureOnly) {
    await installLayout();
    const compact = await measure(`${width}-after`);
    assert(compact.documentWidth <= viewport.width + 1, 'compact layout must not overflow horizontally');
    for (const selector of ['.kr-room', '.kr-more', '.kr-place'])
      await visibleInViewport(page.locator(selector), selector);
    assert.match(await page.locator('.kr-room').getAttribute('aria-label'), /手機版 K.*GPT-6\.3 Astra.*超高.*完整存取權/);
    assert(compact.composer && compact.transcript && compact.transcript.height > 0);
    assert(compact.transcript.height > initial.transcript.height + 90);
    assert(compact.header.height <= 60 && compact.composer.height <= 60);
    await visibleInViewport(page.locator('.header-title > .icon-button'), 'sidebar');
    if (width === 384) await checkPinch();

    await page.locator('.kr-room').click();
    const settings = page.getByRole('dialog', {name: '對話設定'});
    await settings.waitFor({state: 'visible'});
    await measure(`${width}-settings`);
    await settings.getByRole('button', {name: '完成'}).click();
    await settings.waitFor({state: 'hidden'});

    await page.locator('.kr-more').click();
    assert.equal(await page.locator('html').evaluate(el => el.classList.contains('kr-expanded')), true);
    assert.equal(await page.locator('.kr-more').getAttribute('aria-expanded'), 'true');
    await visibleInViewport(page.locator('.header-actions > .icon-button'), 'tools');
    await visibleInViewport(page.locator('.voice-call-button'), 'call');
    await visibleInViewport(page.locator('.goal-header'), 'goal');
    await visibleInViewport(page.locator('.discussion-controls select').first(), 'discussion');
    await measure(`${width}-more`);
    await page.locator('.kr-more').click();
    assert.equal(await page.locator('html').evaluate(el => el.classList.contains('kr-expanded')), false);

    await page.locator('.kr-place').click();
    const places = page.locator('dialog.kr-places');
    await places.waitFor({state: 'visible'});
    assert.equal(await places.locator('a[href="/__k_android/back-to-phone"]').count(), 1);
    await measure(`${width}-places`);
    await places.getByRole('button', {name: '關閉', exact: true}).click();
  }
  const composer = page.locator('.composer-input');
  await composer.fill('稍後再補上要處理的內容。');
  await composer.focus();
  await page.setViewportSize({width, height: 450});
  await page.waitForFunction(() => document.querySelector('.app').offsetHeight <= 450);
  await visibleInViewport(composer, 'composer with draft and reduced viewport');
  await measure(`${width}-draft-keyboard`);
  await page.setViewportSize(viewport);
  await page.waitForFunction(height => document.querySelector('.app').offsetHeight === height, viewport.height);
  assert.equal(await composer.inputValue(), '稍後再補上要處理的內容。');
  await composer.fill('');
  await page.getByRole('button', {name: '加入檔案', exact: true}).click();
  const menu = page.locator('.attach-menu:popover-open');
  await menu.waitFor({state: 'visible'});
  assert.deepEqual(await menu.locator('[role=menuitem]').allInnerTexts(), ['相機', '照片', '檔案']);
  await visibleInViewport(menu, 'attachment menu');
  await measure(`${width}-attachments`);
  if (fixtureOnly) await page.keyboard.press('Escape');
  else assert.equal(await page.evaluate(() => window.__kRemoteClose()), true);
  await menu.waitFor({state: 'hidden'});

  if (!fixtureOnly && width === 384) {
    await update({...base, provider: 'gemini', model: 'gemini-test-high', modelDisplayName: 'Gemini 測試'});
    await page.locator('input[type=file][accept="image/*,video/*"][multiple]').waitFor({state: 'attached'});
    await page.getByRole('button', {name: '加入檔案', exact: true}).click();
    await page.getByRole('menuitem', {name: '錄影'}).waitFor();
    assert.deepEqual(await menu.locator('[role=menuitem]').allInnerTexts(), ['相機', '錄影', '照片', '檔案']);
    assert.equal(await page.locator('input[type=file][accept="image/*"][capture="environment"]').count(), 1);
    assert.equal(await page.locator('input[type=file][accept="video/*"][capture="environment"]').count(), 1);
    assert.equal(await page.locator('input[type=file][accept="image/*,video/*"][multiple]').count(), 1);
    assert.equal(await page.evaluate(() => window.__kRemoteClose()), true);
    await menu.waitFor({state: 'hidden'});
    await update(base);
  }

  const now = Date.now();
  await update({...base, busy: true, status: 'working', activity: {startedAt: now - 9000, lastEventAt: now - 3000, phase: 'active'}});
  const work = page.locator('.work-status').filter({hasText: '執行中'});
  await visibleInViewport(work, 'working status');
  await measure(`${width}-working`);
  if (!fixtureOnly) {
    await visibleInViewport(page.getByRole('button', {name: '停止工作', exact: true}), 'stop work');
    await update({...base, busy: true, status: 'working', goal: {status: 'active'},
      questions: [{kind: 'approval', id: 'check', text: '允許整理這份測試筆記嗎？'}]});
    await visibleInViewport(page.locator('.goal-header.active'), 'active goal');
    await visibleInViewport(page.locator('.approval-card .primary'), 'approval');
    await visibleInViewport(page.locator('.approval-buttons button').first(), 'reject');
    await measure(`${width}-approval`);
    await update({...base, workers: [{requestId: 'synthetic-helper', status: 'running', settled: false, lastActivityAt: now}]});
    await visibleInViewport(page.locator('button.worker-activity'), 'background work');
    await measure(`${width}-worker`);
  }
  await update({...base, busy: true, status: 'uncertain'});
  const uncertain = page.locator('.work-status').filter({hasText: '工作狀態待確認'});
  await visibleInViewport(uncertain, 'uncertain status');
  await measure(`${width}-uncertain`);
  await page.evaluate(() => window.fixtureDisconnect());
  const disconnected = page.locator('.alert.remote-disconnected');
  await visibleInViewport(disconnected, 'disconnection alert');
  assert.match(await disconnected.innerText(), /斷線/);
  await measure(`${width}-disconnected`);
  await update(base);
  await page.locator('.remote-connection.connected').waitFor({state: 'attached'});

  if (!fixtureOnly && width === 384) {
    for (const tool of ['schedule', 'secretary']) {
      await page.locator('.header-title > .icon-button').click();
      await page.locator(`.sidebar-${tool}-button`).click();
      await page.locator('.schedule-page').waitFor();
      await page.waitForFunction(() => window.fixtureSignals.at(-1) === 'regular');
      await update({...base, threadId: 'back-from-' + tool});
      await page.locator('.schedule-page').waitFor({state: 'hidden'});
      await page.waitForFunction(() => window.fixtureSignals.at(-1) === 'compact');
      await visibleInViewport(page.locator('.kr-place'), 'location after ' + tool);
    }
    await page.setViewportSize({width: 1366, height: 800});
    await page.waitForFunction(() => window.fixtureSignals.at(-1) === 'regular');
    await page.waitForFunction(() => !document.documentElement.classList.contains('kr-compact'));
    assert.equal(await page.locator('.kr-room:visible').count(), 0);
    await page.locator('.composer-model').waitFor({state: 'visible'});
    await measure('desktop-restored');
    // Force an unusable work-location button. Keep the original settings and Android fallback.
    await page.evaluate(() => {
      const style = document.querySelector('link[href*="remote-layout-v1.css"]').sheet;
      style.insertRule('.kr-place {display:none!important}', 0);
    });
    await page.setViewportSize(viewport);
    await page.locator('.mobile-composer-options').waitFor({state:'visible'});
    assert.equal(await page.locator('html.kr-compact, .kr-room, .kr-place').count(), 0);
    await page.evaluate(() => {
      document.querySelector('link[href*="remote-layout-v1.css"]').sheet.deleteRule(0);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.fixtureSignals.at(-1) === 'compact');
    await visibleInViewport(page.locator('.kr-place'), 'work location restored');
  }
  return initial;
}

try {
  browser = await launchProbeBrowser();
  for (const width of [384, 320]) {
    await installFixture(width, 744);
    await exercise(width);
    await page.close();
    page = null;
  }
  assert.deepEqual(report.pageErrors, [], 'React must not throw');
  assert.deepEqual(report.blockedRequests, [], 'no request may escape the fake local site or mutate state');
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) await page.screenshot({path: path.join(out, 'failure.png')}).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await writeFile(path.join(out, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({passed: report.passed, fixtureOnly, out, samples: report.results.length,
    pageErrors: report.pageErrors, blockedRequests: report.blockedRequests}));
}
