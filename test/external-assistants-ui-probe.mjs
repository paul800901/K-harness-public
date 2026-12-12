import assert from 'node:assert/strict';
import {launchProbeBrowser, probeEvidenceDir} from './ui-probe.mjs';
import path from 'node:path';
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
import {startConfiguredDesktop as startDesktop} from './configured-desktop.mjs';
import {externalTokenHash} from '../src/external-assistants.mjs';
import {scratchBase} from './scratch.mjs';

// Settings lists linked external assistants (like an account's connected apps) and removes one after a confirm.
const root = await mkdtemp(path.join(scratchBase, 'external-assistants-ui-'));
const evidence = probeEvidenceDir('external-assistants');
await mkdir(evidence, {recursive: true});
const file = path.join(root, '.local', 'external-assistants.json');
await mkdir(path.dirname(file), {recursive: true});
await writeFile(
  file,
  JSON.stringify({
    port: 47899,
    assistants: [{name: 'Muse', tokenHash: externalTokenHash('probe-token'), createdAt: '2026-12-11T09:10:00.000Z'}]
  })
);
const state = {
  messages: [],
  questions: [],
  tools: [],
  artifacts: [],
  conversationActivity: [],
  usage: {},
  status: 'idle',
  workspace: root,
  model: null,
  threadId: null,
  busy: false
};
const login = () => ({status: async () => ({installed: false, available: false}), close: async () => {}});
const app = await startDesktop({
  root,
  port: 0,
  claudeLoginFactory: login,
  codexLoginFactory: login,
  grokLoginFactory: login,
  geminiLoginFactory: login,
  controllerFactory: () => ({
    state,
    sessions: async () => ({sessions: []}),
    close: async () => {},
    usage: async () => ({}),
    models: async () => ({models: []}),
    externalAssistant: () => ({tool: async () => ({})})
  })
});
const browser = await launchProbeBrowser();
try {
  const page = await browser.newPage({viewport: {width: 360, height: 800}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.createLaunchUrl());
  await page.getByRole('button', {name: '展開側欄', exact: true}).click();
  await page.getByRole('button', {name: '設定', exact: true}).click();
  const settings = page.getByRole('dialog', {name: '設定', exact: true});
  await settings.getByRole('heading', {name: '已連結的外接助理'}).scrollIntoViewIfNeeded();
  const row = settings.locator('.setting-row', {hasText: 'Muse'});
  await row.waitFor();
  assert.match(await row.innerText(), /2026\/12\/11 \d\d:\d\d 連結/u);
  assert.match(await row.innerText(), /尚無使用紀錄/u);
  for (const width of [360, 412]) {
    await page.setViewportSize({width, height: 800});
    await row.scrollIntoViewIfNeeded();
    assert.equal(
      await row.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth),
      true,
      `row fits at ${width}px`
    );
    await page.screenshot({path: path.join(evidence, `${width}.png`)});
  }
  await row.getByRole('button', {name: '移除連結'}).click();
  assert.match(await row.innerText(), /下次連線即被拒絕/u);
  await row.getByRole('button', {name: '取消'}).click();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).assistants.length, 1, 'cancel keeps the link');
  await row.getByRole('button', {name: '移除連結'}).click();
  await page.screenshot({path: path.join(evidence, 'confirm.png')});
  await row.getByRole('button', {name: '確定移除'}).click();
  await settings.getByText('目前沒有已連結的外接助理。').waitFor();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).assistants, []);
  assert.deepEqual(errors, []);
  console.log('external assistants settings probe passed');
} finally {
  await browser.close();
  await app.close();
}
