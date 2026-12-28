import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {openKChromePage} from '../src/k-chrome-page.mjs';

test("K's own page stays connected to K and is let go by it", async () => {
  const page = await openKChromePage();
  assert.match(page.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}$/);
  const html = await (await fetch(page.url)).text();
  assert.match(html, /這一頁會自動關閉/);
  assert.match(html, /new EventSource\(location\.pathname \+ '\/open'\)\.onerror = \(\) => close\(\)/);
  assert.equal((await fetch(new URL('/', page.url))).status, 404, 'only its own address answers');
  const held = await fetch(`${page.url}/open`);
  assert.equal(held.headers.get('content-type'), 'text/event-stream');
  let gone = false;
  const ending = held
    .text()
    .catch(() => {})
    .then(() => (gone = true));
  await delay(20);
  assert.equal(gone, false);
  await page.close();
  await ending;
  await assert.rejects(fetch(page.url));
});

test('a page still loading is waited for, so that it does not stay behind as an error page', async () => {
  const page = await openKChromePage();
  let closed = false;
  const closing = page.close().then(() => (closed = true));
  await delay(20);
  assert.equal(closed, false);
  assert.equal((await fetch(page.url)).status, 200);
  const held = await fetch(`${page.url}/open`);
  await closing;
  await held.text().catch(() => {});
});

test('a page nobody lets go of ends by itself and never keeps K running', async () => {
  const page = await openKChromePage({unusedMs: 20});
  await delay(60);
  await assert.rejects(fetch(page.url));
  const module = new URL('../src/k-chrome-page.mjs', import.meta.url).href;
  await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', `await (await import(${JSON.stringify(module)})).openKChromePage();`],
    {timeout: 20000, windowsHide: true}
  );
});
