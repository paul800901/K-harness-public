// Built UI, synthetic data and a local Vite preview only; no K backend or external requests.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {launchProbeBrowser, probeEvidenceDir} from './ui-probe.mjs';
import {preview} from 'vite';

const output = probeEvidenceDir('archive-views-ui-probe');
await mkdir(output, {recursive: true});
const server = await preview({preview: {host: '127.0.0.1', port: 0, strictPort: true}});
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
const profiles = [
  {name: 'desktop', width: 1366, height: 768, remote: false},
  {name: 'remote-phone-small', width: 360, height: 740, remote: true},
  {name: 'remote-phone', width: 412, height: 915, remote: true}
];
const activeWorkspace = 'D:/fake/active-workspace';
const archivedWorkspaces = Array.from({length: 24}, (_, index) => ({
  name: `範例封存工作區 ${String(index + 1).padStart(2, '0')}`,
  path: `D:/fake/archive-workspace-${String(index + 1).padStart(2, '0')}/long-example-folder-name`,
  archived: true
}));
const archivedChats = [
  {threadId: 'chat-a', title: '可刪對話甲', workspace: activeWorkspace, archived: true, sortAt: '2026-12-28T00:00:00Z'},
  {threadId: 'chat-b', title: '可刪對話乙', workspace: activeWorkspace, archived: true, sortAt: '2026-12-27T00:00:00Z'},
  {threadId: 'chat-current', title: '目前開啟對話', workspace: activeWorkspace, archived: true, sortAt: '2026-12-26T00:00:00Z'}
];
const initialState = {
  threadId: 'chat-current',
  title: '目前開啟對話',
  status: 'ready',
  busy: false,
  provider: 'codex',
  model: 'gpt-example',
  workspace: activeWorkspace,
  components: ['codex', 'remote'],
  messages: [],
  tools: [],
  questions: [],
  workers: [],
  queuedMessages: [],
  artifacts: [],
  conversationActivity: [],
  usage: {}
};

// Playwright's isVisible() alone does not detect a control clipped by a scrolling ancestor.
async function assertInView(locator, label) {
  const geometry = await locator.evaluate(element => {
    const rect = element.getBoundingClientRect();
    let left = Math.max(rect.left, 0), right = Math.min(rect.right, innerWidth);
    let top = Math.max(rect.top, 0), bottom = Math.min(rect.bottom, innerHeight);
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
        left = Math.max(left, bounds.left);
        right = Math.min(right, bounds.right);
      }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }
    return {width: rect.width, height: rect.height, visibleWidth: right - left, visibleHeight: bottom - top};
  });
  assert.ok(geometry.width > 0 && geometry.height > 0, `${label} has no size`);
  assert.ok(
    geometry.visibleWidth >= geometry.width - 1 && geometry.visibleHeight >= geometry.height - 1,
    `${label} is outside the initial viewport: ${JSON.stringify(geometry)}`
  );
}

async function assertNoHorizontalOverflow(page, dialog) {
  const pageSize = await page.evaluate(() => ({width: innerWidth, scrollWidth: document.documentElement.scrollWidth}));
  assert.ok(pageSize.scrollWidth <= pageSize.width + 1, `page overflows horizontally: ${JSON.stringify(pageSize)}`);
  const containers = await dialog.evaluate(element =>
    [element, ...element.querySelectorAll('.modal-body, .archive-section, .archive-results')].map(node => ({
      name: node.className,
      client: node.clientWidth,
      scroll: node.scrollWidth
    }))
  );
  assert.ok(containers.every(row => row.scroll <= row.client + 1), `dialog overflows: ${JSON.stringify(containers)}`);
}

async function runCase(browser, profile, {workspaces, chats, name, exerciseActions = false, restoreLast = false}) {
  const context = await browser.newContext({
    viewport: {width: profile.width, height: profile.height},
    ...(profile.remote ? {isMobile: true, hasTouch: true, deviceScaleFactor: 2} : {}),
    serviceWorkers: 'block',
    reducedMotion: 'reduce'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const projects = [{path: activeWorkspace, name: '範例現行工作區', archived: false}, ...workspaces.map(p => ({...p}))];
  const sessions = chats.map(chat => ({...chat, lastOpenedAt: chat.sortAt, model: 'gpt-example', provider: 'codex'}));
  const errors = [], blocked = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(state => {
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({data: JSON.stringify({type: 'snapshot', state})});
        }, 0);
      }
      close() {}
    };
    window.WebSocket = class {
      constructor() {
        throw Error('Unexpected WebSocket in offline archive fixture');
      }
    };
  }, initialState);
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) {
      blocked.push(`${request.method()} ${url.origin}${url.pathname}`);
      return route.abort();
    }
    if (url.pathname.startsWith('/api/')) {
      if (request.method() !== 'GET') {
        const data = request.postDataJSON();
        writes.push({path: url.pathname, data});
        if ((exerciseActions || restoreLast) && url.pathname === '/api/projects/metadata' && data.archived === false) {
          const project = projects.find(item => item.path === data.path && item.archived);
          if (project) {
            project.archived = false;
            return route.fulfill({json: {ok: true}});
          }
        }
        return route.fulfill({status: 403, json: {error: 'Unexpected command in offline archive fixture'}});
      }
      const body = url.pathname === '/api/sessions' ? {sessions}
        : url.pathname === '/api/projects' ? {projects}
          : url.pathname === '/api/state' ? initialState
            : url.pathname === '/api/models' ? {models: []}
              : url.pathname === '/api/external-assistants' ? {assistants: []}
                : url.pathname.endsWith('/auth') ? {available: true, auth: {loggedIn: true, status: 'authenticated'}}
                  : {};
      return route.fulfill({json: body});
    }
    if (request.method() !== 'GET') {
      blocked.push(`${request.method()} ${url.pathname}`);
      return route.abort();
    }
    if (profile.remote && request.isNavigationRequest() && url.pathname === '/') {
      // This is the same HTML marker set by K for its remote client, before the app module executes.
      const response = await route.fetch();
      const html = await response.text();
      assert.ok(html.includes('<html '), 'built HTML must allow the remote marker');
      return route.fulfill({response, body: html.replace('<html ', '<html data-k-remote="true" ')});
    }
    return route.continue();
  });

  const openArchive = async () => {
    await page.getByRole('button', {name: '設定', exact: true}).click();
    const settings = page.getByRole('dialog', {name: '設定', exact: true});
    await settings.waitFor();
    assert.equal(await settings.getByRole('button', {name: '登出此遠端裝置', exact: true}).count(), profile.remote ? 1 : 0);
    const count = sessions.length + projects.filter(project => project.archived).length;
    await settings.getByRole('button', {name: `管理已封存（${count}）`, exact: true}).click();
    const dialog = page.getByRole('dialog', {name: '已封存', exact: true});
    await dialog.waitFor();
    return dialog;
  };

  try {
    await page.goto(origin);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.kRemote === 'true'), profile.remote);
    if (profile.remote) await page.getByRole('button', {name: '展開側欄', exact: true}).click();
    let dialog = await openArchive();
    const search = dialog.getByRole('textbox', {name: '搜尋已封存對話', exact: true});
    await assertNoHorizontalOverflow(page, dialog);
    assert.equal(await dialog.getByRole('button', {name: '還原工作區', exact: true}).count(), 0);
    if (!workspaces.length)
      assert.equal(await dialog.locator('.archive-views').count(), 0, 'no archived workspaces: no category row');
    if (chats.length) {
      await search.waitFor();
      await assertInView(search, `${profile.name}: search on open`);
      const firstTitle = dialog.getByText('可刪對話甲', {exact: true});
      await firstTitle.waitFor();
      await assertInView(firstTitle, `${profile.name}: first conversation on open`);
      const currentRow = dialog.locator('.archive-result').filter({hasText: '目前開啟對話'});
      const otherRow = dialog.locator('.archive-result').filter({hasText: '可刪對話甲'});
      assert.equal(await currentRow.getByRole('button', {name: '刪除 K 紀錄', exact: true}).isDisabled(), true);
      assert.equal(await otherRow.getByRole('button', {name: '刪除 K 紀錄', exact: true}).isDisabled(), false);
    } else {
      await dialog.getByText('目前沒有已封存的對話。', {exact: true}).waitFor();
      assert.equal(await search.count(), 0);
      assert.equal(await dialog.getByRole('button', {name: /^清空可刪除對話/}).count(), 0);
      await page.screenshot({path: path.join(output, profile.name + (workspaces.length ? '-no-conversations.png' : '-empty-archive.png'))});
    }

    if (workspaces.length) {
      let chatsTab = dialog.getByRole('button', {name: `對話（${chats.length}）`, exact: true});
      let workspacesTab = dialog.getByRole('button', {name: `工作區（${workspaces.length}）`, exact: true});
      assert.equal(await chatsTab.getAttribute('aria-pressed'), 'true');
      assert.equal(await workspacesTab.getAttribute('aria-pressed'), 'false');
      const [chatBox, workspaceBox] = await Promise.all([chatsTab.boundingBox(), workspacesTab.boundingBox()]);
      assert.ok(chatBox && workspaceBox && Math.abs(chatBox.y - workspaceBox.y) < 2, 'archive choices must share one row');
      if (exerciseActions) {
        await page.screenshot({path: path.join(output, `${profile.name}-conversations.png`)});
        await search.fill('甲');
        await dialog.getByText('「清空可刪除對話」也會包含搜尋結果以外的對話。', {exact: true}).waitFor();
        assert.equal(await dialog.getByText('可刪對話甲', {exact: true}).count(), 1);
        assert.equal(await dialog.getByText('可刪對話乙', {exact: true}).count(), 0);
      }
      if (restoreLast) await search.fill('甲');
      await workspacesTab.click();
      assert.equal(await chatsTab.getAttribute('aria-pressed'), 'false');
      assert.equal(await workspacesTab.getAttribute('aria-pressed'), 'true');
      assert.equal(await dialog.getByRole('textbox', {name: '搜尋已封存對話'}).count(), 0);
      await dialog.getByText(workspaces[0].name, {exact: true}).waitFor();
      await dialog.getByText(workspaces[0].path, {exact: true}).waitFor();
      assert.equal(await dialog.getByRole('button', {name: '還原工作區', exact: true}).count(), workspaces.length);
      await assertNoHorizontalOverflow(page, dialog);
      if (restoreLast) {
        assert.equal(workspaces.length, 1, 'last-workspace fixture must start with exactly one');
        const lastProject = dialog.locator('.archive-result').filter({hasText: workspaces[0].name});
        await lastProject.getByRole('button', {name: '還原工作區', exact: true}).click();
        await search.waitFor();
        assert.equal(await search.inputValue(), '甲', 'return to conversations retains the filter');
        assert.equal(await dialog.locator('.archive-views').count(), 0, 'restoring the last workspace removes the category row');
        assert.equal(await dialog.getByText('可刪對話甲', {exact: true}).count(), 1);
        assert.equal(await dialog.getByText('可刪對話乙', {exact: true}).count(), 0);
        assert.equal(await dialog.getByRole('button', {name: '還原工作區', exact: true}).count(), 0);
        assert.deepEqual(writes, [{path: '/api/projects/metadata', data: {path: workspaces[0].path, archived: false}}]);
        await assertNoHorizontalOverflow(page, dialog);
      }
      if (exerciseActions) {
        await page.screenshot({path: path.join(output, `${profile.name}-workspaces.png`)});
        await chatsTab.click();
        assert.equal(await search.inputValue(), '甲');
        assert.equal(await chatsTab.getAttribute('aria-pressed'), 'true');
        assert.equal(await workspacesTab.getAttribute('aria-pressed'), 'false');
        await dialog.getByRole('button', {name: '清空可刪除對話（2）', exact: true}).click();
        const confirmation = dialog.getByRole('region', {name: '確認刪除封存紀錄'});
        await confirmation.getByRole('heading', {name: '刪除 2 筆 K 對話紀錄？', exact: true}).waitFor();
        const selected = await confirmation.locator('li').allTextContents();
        assert.equal(selected.length, 2);
        assert.ok(selected.some(text => text.includes('可刪對話甲')));
        assert.ok(selected.some(text => text.includes('可刪對話乙')), 'filtered-out eligible chat must remain selected');
        assert.ok(selected.every(text => !text.includes('目前開啟對話')), 'current chat is not eligible');
        await confirmation.getByRole('button', {name: '取消', exact: true}).click();
        assert.equal(await search.inputValue(), '甲');
        assert.equal(writes.length, 0, 'cancel must not send any command');

        // Close while on workspaces, then reopen: the default must be conversations again.
        await workspacesTab.click();
        await dialog.locator('.modal-head').getByRole('button', {name: '關閉', exact: true}).click();
        await dialog.waitFor({state: 'hidden'});
        dialog = await openArchive();
        chatsTab = dialog.getByRole('button', {name: `對話（${chats.length}）`, exact: true});
        workspacesTab = dialog.getByRole('button', {name: `工作區（${workspaces.length}）`, exact: true});
        assert.equal(await chatsTab.getAttribute('aria-pressed'), 'true');
        assert.equal(await workspacesTab.getAttribute('aria-pressed'), 'false');
        await dialog.getByRole('textbox', {name: '搜尋已封存對話', exact: true}).waitFor();
        assert.equal(await dialog.getByRole('button', {name: '還原工作區', exact: true}).count(), 0);

        // Restore one synthetic workspace through the intercepted API and verify its payload and refreshed list.
        await workspacesTab.click();
        const firstProject = dialog.locator('.archive-result').filter({hasText: workspaces[0].name});
        await firstProject.getByRole('button', {name: '還原工作區', exact: true}).click();
        await dialog.getByRole('button', {name: `工作區（${workspaces.length - 1}）`, exact: true}).waitFor();
        assert.deepEqual(writes, [{path: '/api/projects/metadata', data: {path: workspaces[0].path, archived: false}}]);
        assert.equal(await dialog.getByText(workspaces[0].name, {exact: true}).count(), 0);
      }
    }
    assert.deepEqual(blocked, [], 'external network requests must not occur');
    assert.deepEqual(errors, [], 'browser errors');
    assert.equal(writes.some(write => write.path === '/api/archives/delete'), false, 'deletion must never be sent');
    console.log(`ok ${profile.name}: ${name}`);
  } finally {
    await context.close();
  }
}

let browser;
try {
  browser = await launchProbeBrowser({args: ['--disable-background-networking', '--no-proxy-server']});
  for (const profile of profiles) {
    await runCase(browser, profile, {name: 'both collections', workspaces: archivedWorkspaces, chats: archivedChats, exerciseActions: true});
    await runCase(browser, profile, {name: 'conversations only', workspaces: [], chats: archivedChats});
    await runCase(browser, profile, {name: 'workspaces only', workspaces: archivedWorkspaces, chats: []});
    await runCase(browser, profile, {name: 'restore last workspace', workspaces: archivedWorkspaces.slice(0, 1), chats: archivedChats, restoreLast: true});
    await runCase(browser, profile, {name: 'empty archive', workspaces: [], chats: []});
  }
  console.log(`Archive views: ${profiles.length * 5} offline browser cases passed. Screenshots: ${output}`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
