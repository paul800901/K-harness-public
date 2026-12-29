import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {launchProbeBrowser, probeEvidenceDir} from './ui-probe.mjs';
import {preview} from 'vite';

const out = probeEvidenceDir('windows-layout');
await mkdir(out, {recursive: true});
const server = await preview({preview: {host: '127.0.0.1', port: 0}});
const state = {
  threadId: 'room',
  title: '測試長對話及不同解析度的筆記型電腦和桌上型電腦',
  workspace: process.cwd(),
  provider: 'codex',
  model: 'gpt-test',
  status: 'ready',
  busy: false,
  messages: Array.from({length: 72}, (_, i) => ({
    id: 'm' + i,
    role: i % 2 ? 'assistant' : 'user',
    text: '訊息 ' + i + '，用於測試桌面寬度切換。'.repeat(7)
  })),
  tools: [],
  questions: [],
  notices: [],
  artifacts: [],
  capabilities: {},
  conversationActivity: [],
  workerActivity: {running: 1},
  effort: 'high',
  efforts: ['low', 'high'],
  accessMode: 'workspace-write'
};
const panel = 'button[title="切換工具與成果面板"]',
  settings = 'button[title="設定"]';
const errors = [];
let browser;
try {
  browser = await launchProbeBrowser();
  for (const scale of [125, 100, 110, 90]) {
    const page = await browser.newPage({viewport: {width: 1440, height: 820}});
    page.setDefaultTimeout(5000);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(
      ({state, scale}) => {
        localStorage.setItem('k-appearance', JSON.stringify({interfaceScale: scale, dialogueFontSize: 22}));
        window.EventSource = class {
          constructor() {
            window.update = changes => {
              this.onopen?.();
              this.onmessage?.({data: JSON.stringify({type: 'snapshot', state: {...state, ...changes}})});
            };
            setTimeout(() => window.update({}), 0);
          }
          close() {}
        };
      },
      {state, scale}
    );
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      const data = {
        '/api/projects': {projects: [{path: state.workspace, name: '視窗排版測試工作區'}]},
        '/api/sessions': {sessions: [state]},
        '/api/models': {models: [{model: state.model, displayName: 'GPT 測試模型', provider: 'codex'}]},
        '/api/state': state
      };
      return route.fulfill({json: data[url.pathname] ?? {}});
    });
    await page.goto(server.resolvedUrls.local[0]);
    await page.locator('.transcript-row').first().waitFor();
    const settle = () =>
      page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    let label;
    const check = async selector => {
      const node = page.locator(selector);
      await node.waitFor({state: 'visible'});
      const failure = await node.evaluate(n => {
        const r = n.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || !n.contains(hit))
          return [r.toJSON(), hit?.className];
      });
      assert(!failure, label + ' ' + selector + ' ' + JSON.stringify(failure));
    };
    const input = page.locator('.composer-input');
    const cases = [
      [1920, 960],
      [1440, 820],
      [1280, 640],
      [1130, 570],
      [1093, 540],
      [900, 500],
      [800, 430],
      [710, 400]
    ];
    for (const [width, height] of cases) {
      label = width + 'x' + height + '@' + scale;
      await page.setViewportSize({width, height});
      await settle();
      await check(panel);
      await check('.send-button');
      await check('.composer-input');
      assert(await page.locator('.viewport').evaluate(n => n.clientHeight > 30), label + ' reading area');
      const compact = await page.locator('.mobile-composer-options').isVisible();
      await check(compact ? '.mobile-composer-options' : '.composer-model');
      assert.equal(await page.locator('.composer-model').isVisible(), !compact, label + ' duplicate model');
      if (compact) {
        await page.locator('.mobile-composer-options').click();
        await page.locator('dialog[open] .permission-trigger').waitFor();
        await page.locator('dialog[open] button[title="關閉"]').click();
      }
      await input.fill('保留這段長草稿。\n'.repeat(16));
      await settle();
      await check('.send-button');
      await page.locator(panel).click();
      await settle();
      await check('.panel-add');
      await check('button[title="收合工作面板"]');
      const split = page.locator('.panel-resizer');
      if (await split.isVisible()) {
        const r = await split.boundingBox();
        assert(await page.locator('main').evaluate(n => n.clientWidth >= 410), label + ' chat squeezed');
        await page.mouse.move(r.x + r.width / 2, r.y + 20);
        await page.mouse.down();
        await page.mouse.move(r.x + r.width / 2 + 20, r.y + 20);
        await page.mouse.up();
        await settle();
        const x = (await split.boundingBox()).x;
        assert(Math.abs(x - r.x - 20) < 2, label + ' drag ' + r.x + ' -> ' + x);
        const available = await page
          .locator('.app')
          .evaluate(
            n =>
              n.clientWidth - n.querySelector('.sidebar').offsetWidth - 462 - n.querySelector('.inspector').offsetWidth
          );
        assert.equal(
          Number(await split.getAttribute('aria-valuenow')),
          await page.locator('.inspector').evaluate(n => n.offsetWidth)
        );
        await split.press('ArrowLeft');
        await settle();
        assert(
          Math.abs((await split.boundingBox()).x - x + (Math.min(24, available) * scale) / 100) < 2,
          label + ' keyboard'
        );
      }
      if (scale === 125 && width === 1130) await page.screenshot({path: path.join(out, 'panel.png')});
      await page.locator('button[title="收合工作面板"]').click();
      assert.equal(await input.inputValue(), '保留這段長草稿。\n'.repeat(16));
      await input.fill('');
      await page.evaluate(() => window.update({busy: true, status: 'running'}));
      await page.locator('button[aria-label="停止工作"]').waitFor();
      await settle();
      await check('button[aria-label="停止工作"]');
      await page.evaluate(() =>
        window.update({
          busy: true,
          status: 'running',
          questions: [{kind: 'approval', text: '由使用者決定的測試操作說明'.repeat(15), id: 'a'}]
        })
      );
      await page.locator('.approval-buttons').waitFor();
      await page.locator('.approval-buttons button.primary').scrollIntoViewIfNeeded();
      await settle();
      await check('.approval-buttons button.primary');
      await check('.approval-buttons button:first-child');
      await page.evaluate(() => window.update({}));
      await page.locator('.approval-buttons').waitFor({state: 'detached'});
      await settle();
      if (scale === 125 && width === 800) await page.screenshot({path: path.join(out, 'small.png')});
      await check(settings);
      await page.locator(settings).click();
      const body = page.locator('dialog[open] .modal-body');
      await body.waitFor();
      const ok = await body.evaluate(n => {
        n.scrollTop = n.scrollHeight;
        return n.scrollHeight - n.clientHeight - n.scrollTop < 2 && n.scrollWidth <= n.clientWidth + 2;
      });
      assert(ok, label + ' settings overflow');
      await check('dialog[open] button[title="關閉"]');
      await page.locator('dialog[open] button[title="關閉"]').click();
      console.log(label, compact ? 'compact' : 'standard');
    }
    if (scale === 125) {
      // A long draft and a queue once shrank pending approvals to zero height on laptops.
      label = '900x700@125 queued draft and approval';
      await page.setViewportSize({width: 900, height: 700});
      const draft = '完整的長草稿。\n'.repeat(16);
      await input.fill(draft);
      await page.evaluate(() => window.update({
        busy: true, status: 'running',
        queuedMessages: [{id: 'q1', text: '待送一', status: 'queued'}],
        questions: [{kind: 'approval', text: '請核准本次操作'.repeat(34), id: 'a'}]
      }));
      await page.locator('.approval-buttons').waitFor();
      await settle();
      for (const target of ['.approval-buttons button.primary', '.approval-buttons button:first-child',
        '.queued-message-actions button:first-child', '.composer-input', '.composer-send-actions .send-button']) {
        await page.locator(target).scrollIntoViewIfNeeded();
        await check(target);
      }
      assert.equal(await input.inputValue(), draft);
    }
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
