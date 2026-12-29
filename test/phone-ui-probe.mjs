import {launchProbeBrowser, probeEvidenceDir} from './ui-probe.mjs';
import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {buildPhoneForTest} from './phone-build.mjs';

// Real-browser probe of the packed phone page (android/assets/phone). The page is served the way
// PhoneShell serves it: https://phone.k.invalid/{index.html,phone.js,phone.css} with the same CSP, every
// other request blocked. The KPhone bridge below is a test stand-in that exists only in this probe.
// Build into this test's scratch directory. K_PHONE_ASSETS can instead select an existing build.
const assets = process.env.K_PHONE_ASSETS ?? buildPhoneForTest();
const output = probeEvidenceDir('phone-termux-ui-20261210');
await mkdir(output, {recursive: true});
const ORIGIN = 'https://phone.k.invalid';
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const TYPES = {'/index.html': 'text/html', '/phone.js': 'application/javascript', '/phone.css': 'text/css'};

// The stand-in keeps its state in sessionStorage so a reload sees the same backend, like the real app.
function installFakeBridge(options) {
  if (options.noBridge) return;
  const saved = sessionStorage.getItem('__fake');
  const state = saved
    ? JSON.parse(saved)
    : {
        projects: [],
        rooms: [],
        runs: [],
        cores: Object.fromEntries(['gemini','gpt'].map(provider => [provider, {
          status: options.core ?? 'ready',
          permissionNeeded: options.core === 'unavailable',
          detail: options.core === 'unavailable' ? '請在 Android 設定允許這個 App 在 Termux 執行指令。' : '',
          models: provider === 'gemini' ? ['gemini-test-high', 'gemini-test-low', 'gemini-only-medium'] : ['gpt-test', 'gpt-plain'],
          efforts: provider === 'gemini' ? undefined : {'gpt-test': ['low', 'medium', 'high', 'xhigh'], 'gpt-plain': []}
        }])),
        calls: [],
        files: {},
        pickers: [],
        screenTools:false,
        openComputer: 0,
        openAccessibility:0,
        throwNextStart: null,
        throwNextManage: null,
        openPermissions: 0
      };
  const save = () => sessionStorage.setItem('__fake', JSON.stringify(state));
  const changed = () => setTimeout(() => window.dispatchEvent(new Event('k-phone-changed')), 0);
  const id = () => Math.random().toString(36).slice(2);
  window.__fake = {
    state: () => state,
    set(patch) {
      Object.assign(state, patch);
      save();
      changed();
    },
    finish(status, output) {
      const run = state.runs.findLast(r => r.status === 'running' || r.status === 'stopping');
      Object.assign(run, {status, output: output ?? run.output, canStop: false, held: false});
      save();
      changed();
    },
    core(provider, core) {
      state.cores[provider] = {...state.cores[provider], ...core};
      save();
      changed();
    }
  };
  window.KPhone = {
    openComputer() {state.openComputer++; save();},
    openAccessibility() {state.openAccessibility++; save();},
    call(json) {
      const {method, params} = JSON.parse(json);
      state.calls.push({method, params});
      save();
      const ok = data => (save(), changed(), JSON.stringify({ok: true, data}));
      const fail = error => JSON.stringify({ok: false, error});
      const listed = (provider, model, effort) => {
        const core = state.cores[provider];
        return core.status === 'ready' && core.models.includes(model) && (effort === '' || Boolean(core.efforts?.[model]?.includes(effort)));
      };
      const visibleProject = id => state.projects.some(p => p.id === id && !p.archived && !p.trashed);
      // Room changes follow PhoneBackend.manageRoom. state.rooms holds the saved order.
      const manage = () => {
        const at = state.rooms.findIndex(r => r.id === params.roomId), room = state.rooms[at];
        if (!room) return fail('找不到這個手機對話。');
        if (!visibleProject(room.projectId)) return fail('請先還原手機專案。');
        const busy = state.runs.some(r => r.roomId === room.id && (['running', 'stopping'].includes(r.status) || r.awaitingTermux || r.held || r.owned));
        const toEnd = () => state.rooms.push(...state.rooms.splice(at, 1));
        if (method === 'archiveRoom' || method === 'deleteRoom' || 'model' in params)
          if (busy) return fail('這個對話仍在等候原工作的結果。');
        if ((method === 'moveRoom' || method === 'updateRoom') && room.archived) return fail('請先還原對話。');
        switch (method) {
          case 'archiveRoom':
            room.archived = 1;
            break;
          case 'restoreRoom':
            if (room.archived) toEnd();
            room.archived = 0;
            break;
          case 'deleteRoom':
            if (!room.archived || params.confirmed !== true) return fail('請先封存對話，再確認刪除。');
            state.rooms.splice(at, 1);
            state.runs = state.runs.filter(r => r.roomId !== room.id);
            break;
          case 'updateRoom':
            if ('title' in params) room.title = params.title;
            if ('pinned' in params) {
              if (typeof params.pinned !== 'boolean') return fail('釘選設定無法辨認。');
              toEnd();
              room.pinned = Number(params.pinned);
            }
            if ('model' in params) {
              if (!listed(room.provider, params.model, params.effort)) return fail('請使用手機核心列出的型號與推理程度。');
              Object.assign(room, {model: params.model, effort: params.effort});
            }
            break;
          case 'moveRoom': {
            const peer = r => r.projectId === room.projectId && !r.archived && Boolean(r.pinned) === Boolean(room.pinned);
            const order = state.rooms.filter(peer), before = order.indexOf(room);
            const after = params.position !== undefined ? params.position - 1 : before + (params.direction === 'up' ? -1 : 1);
            if (!Number.isInteger(after) || after < 0 || after >= order.length) return fail('請輸入這組對話內的有效位置。');
            order.splice(after, 0, ...order.splice(before, 1));
            state.rooms = state.rooms.map(r => (peer(r) ? order.shift() : r));
          }
        }
        return ok({id: params.roomId});
      };
      // Project operations mirror the phone backend; hiding a project never alters its rooms or drafts.
      const manageProject = () => {
        const at = state.projects.findIndex(p => p.id === params.projectId), project = state.projects[at];
        if (!project) return fail('找不到這個手機專案。');
        if (project.trashed && method !== 'recoverProject') return fail('請先從回收筒還原專案。');
        const busy = state.rooms.some(room => room.projectId === project.id && state.runs.some(run =>
          run.roomId === room.id && (['running', 'stopping'].includes(run.status) || run.awaitingTermux || run.held || run.owned)));
        const toEnd = () => state.projects.push(...state.projects.splice(at, 1));
        switch (method) {
          case 'updateProject':
            if (project.archived) return fail('請先還原專案再調整設定。');
            if ('name' in params) project.name = params.name;
            if ('pinned' in params) {
              if (typeof params.pinned !== 'boolean') return fail('釘選設定無法辨認。');
              if (Boolean(project.pinned) !== params.pinned) toEnd();
              project.pinned = Number(params.pinned);
            }
            break;
          case 'moveProject': {
            if (project.archived) return fail('請先還原專案再調整順序。');
            const peer = p => !p.archived && !p.trashed && Boolean(p.pinned) === Boolean(project.pinned);
            const order = state.projects.filter(peer), before = order.indexOf(project), after = params.position - 1;
            if (!Number.isInteger(after) || after < 0 || after >= order.length) return fail('請輸入這組專案內的有效位置。');
            order.splice(after, 0, ...order.splice(before, 1));
            state.projects = state.projects.map(p => peer(p) ? order.shift() : p);
            break;
          }
          case 'archiveProject':
          case 'deleteProject':
            if (method === 'deleteProject' && params.confirmed !== true) return fail('請確認將專案移到回收筒。');
            if (busy) return fail('這個專案仍有工作執行中。');
            project[method === 'archiveProject' ? 'archived' : 'trashed'] = 1;
            break;
          case 'restoreProject':
            project.archived = 0;
            break;
          case 'recoverProject':
            if (!project.trashed) return fail('這個專案不在回收筒。');
            project.trashed = 0;
            break;
        }
        return ok({id: params.projectId});
      };
      // Check the entire selection first: the real bridge deletes it in one transaction and returns the same order.
      const deleteMany = () => {
        if (params.confirmed !== true || !Array.isArray(params.roomIds) || !params.roomIds.length ||
            new Set(params.roomIds).size !== params.roomIds.length) return fail('請確認要刪除的封存對話。');
        for (const id of params.roomIds) {
          const room = state.rooms.find(r => r.id === id);
          const project = room && state.projects.find(p => p.id === room.projectId);
          if (!room || !room.archived || !project || project.archived || project.trashed)
            return fail('請先封存對話，再確認刪除。');
          if (state.runs.some(run => run.roomId === id &&
              (['running', 'stopping'].includes(run.status) || run.awaitingTermux || run.held || run.owned)))
            return fail('這個對話仍在等候原工作的結果。');
        }
        state.rooms = state.rooms.filter(r => !params.roomIds.includes(r.id));
        state.runs = state.runs.filter(r => !params.roomIds.includes(r.roomId));
        return ok({roomIds: params.roomIds});
      };
      switch (method) {
        case 'snapshot': {
          const projects = state.projects.map(p => ({...p, pinned: p.pinned ?? 0, archived: p.archived ?? 0, trashed: p.trashed ?? 0}))
            .sort((a, b) => a.trashed - b.trashed || a.archived - b.archived || b.pinned - a.pinned);
          if (state.incomplete) return JSON.stringify({ok: true, data: {projects, runs: state.runs, rooms: state.incomplete}});
          return JSON.stringify({
            ok: true,
            data: {projects, rooms: [...state.rooms].sort((a, b) => (a.archived ?? 0) - (b.archived ?? 0) || (b.pinned ?? 0) - (a.pinned ?? 0)), runs: state.runs, cores: state.cores, screenTools:state.screenTools}
          });
        }
        case 'createProject': {
          const project = {id: id(), name: params.name, pinned: 0, archived: 0, trashed: 0};
          state.projects.push(project);
          return ok({id: project.id});
        }
        case 'createRoom': {
          if (state.refuseRoom) return fail('目前無法建立這個對話。');
          if (!visibleProject(params.projectId)) return fail('請先還原手機專案。');
          if ('model' in params && !listed(params.provider, params.model, params.effort)) return fail('請使用手機核心列出的型號與推理程度。');
          const room = {id: id(), projectId: params.projectId, title: params.title, provider:params.provider, model:params.model ?? null, effort:params.effort ?? '', archived:0, pinned:0};
          state.rooms.push(room);
          return ok({id: room.id});
        }
        case 'updateRoom':
        case 'moveRoom':
        case 'archiveRoom':
        case 'restoreRoom':
        case 'deleteRoom':
        case 'deleteRooms':
        case 'updateProject':
        case 'moveProject':
        case 'archiveProject':
        case 'restoreProject':
        case 'deleteProject':
        case 'recoverProject': {
          const action = method === 'deleteRooms' ? deleteMany : method.endsWith('Project') ? manageProject : manage;
          if (!state.throwNextManage) return action();
          const mode = state.throwNextManage;
          state.throwNextManage = null;
          if (mode === 'accepted') action();
          save();
          throw Error('bridge lost');
        }
        case 'startRun': {
          const target = state.rooms.find(r => r.id === params.roomId);
          if (!target || !visibleProject(target.projectId) || target.archived) return fail('請先還原對話和手機專案。');
          const record = () => {
            const tool = params.kind !== 'message';
            const run = {
              id: id(),
              roomId: params.roomId,
              requestId: params.requestId,
              kind: params.kind,
              text: params.text ?? '',
              status: tool ? 'completed' : 'running',
              output:
                params.kind === 'rootCheck'
                  ? '0\n'
                  : params.kind === 'projectFiles'
                    ? 'total 0\ndrwx------ 2 u0_a1 u0_a1 .\n'
                    : '',
              exitCode: tool ? 0 : null,
              error: '',
              canStop: !tool
            };
            if (!tool) state.rooms.find(r => r.id === params.roomId).model = params.model;
            state.runs.push(run);
            return run;
          };
          if (state.throwNextStart) {
            const mode = state.throwNextStart;
            state.throwNextStart = null;
            if (mode === 'accepted') record();
            save();
            throw Error('bridge lost');
          }
          const existing = state.runs.find(r => r.requestId === params.requestId);
          if (existing) return ok({runId: existing.id});
          // `held`: the backend still owns the original process, whatever the shown status is.
          if (
            state.runs.some(
              r => r.roomId === params.roomId && (r.status === 'running' || r.status === 'stopping' || r.held)
            )
          )
            return fail('這個對話仍有工作執行中。');
          if (params.kind === 'message') {
            const room = state.rooms.find(r => r.id === params.roomId);
            if (state.cores[room.provider].status === 'unavailable') return fail('請先查證手機原生核心與訂閱登入。');
            // A bound room goes on with its own setting even before the catalog is read again.
            if (room.model ? params.model !== room.model || params.effort !== (room.effort ?? '') : !listed(room.provider, params.model, params.effort))
              return fail('請使用這個對話所選的原生型號。');
          }
          return ok({runId: record().id});
        }
        case 'stopRun': {
          const run = state.runs.find(r => r.id === params.runId);
          if (!run || run.roomId !== params.roomId) return fail('這項工作不屬於目前對話。');
          if (run.canStop) Object.assign(run, {status: 'stopping', canStop: false});
          return ok({runId: run.id});
        }
        case 'forceStopRun': {
          if (params.confirmed !== true) return fail('強制結束需要再次確認。');
          const run = state.runs.find(r => r.id === params.runId);
          if (!run || run.roomId !== params.roomId || !run.canForceStop) return fail('找不到這個對話持有的程序。');
          if (state.throwNextForce) {
            // The reply is lost before the backend acted; the process is still owned and still forcible.
            state.throwNextForce = false;
            save();
            throw Error('bridge lost');
          }
          // Like PhoneCodex.forceStop: sent once, the run stays unknown until the killed process is reaped.
          run.canForceStop = false;
          return ok({runId: run.id});
        }
        case 'refreshCore':
          return ok({});
        // Reads do not raise k-phone-changed.
        case 'listProjectFiles':
          if (!visibleProject(params.projectId)) return fail('請先還原手機專案。');
          if (state.failFiles) return fail(state.failFiles);
          return JSON.stringify({
            ok: true,
            data: {
              files: Object.entries(state.files[params.projectId] ?? {}).map(([name, text]) => ({
                name,
                bytes: new TextEncoder().encode(text).length
              }))
            }
          });
        case 'readProjectFile': {
          if (!visibleProject(params.projectId)) return fail('請先還原手機專案。');
          const text = state.files[params.projectId]?.[params.name];
          if (text === undefined) return fail('找不到這個專案檔案。');
          return JSON.stringify({
            ok: true,
            data: {name: params.name, bytes: new TextEncoder().encode(text).length, text}
          });
        }
        default:
          return fail('不支援這項手機操作。');
      }
    },
    // Like the app: only opens the Android picker; the outcome comes later as a k-phone-changed.
    importProjectFile(...args) {
      state.pickers.push(['import', ...args]);
      save();
    },
    exportProjectFile(...args) {
      state.pickers.push(['export', ...args]);
      save();
    },
    openPermissions() {
      state.openPermissions++;
      save();
      return true;
    }
  };
}

const browser = await launchProbeBrowser();
const blocked = [];
async function openPage(options = {}) {
  const context = await browser.newContext({
    viewport: {width: 393, height: 740},
    deviceScaleFactor: 2.75,
    isMobile: true,
    hasTouch: true,
    locale: 'zh-TW'
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const type = url.origin === ORIGIN && route.request().method() === 'GET' ? TYPES[url.pathname] : null;
    if (!type) {
      blocked.push(url.href);
      return route.fulfill({
        status: 404,
        contentType: 'text/plain',
        body: '',
        headers: {'Content-Security-Policy': CSP}
      });
    }
    await route.fulfill({
      status: 200,
      contentType: type,
      body: await readFile(path.join(assets, url.pathname.slice(1))),
      headers: {'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store'}
    });
  });
  await context.addInitScript(installFakeBridge, options);
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', error => problems.push(`pageerror: ${error.message}`));
  page.on('console', message => message.type() === 'error' && problems.push(`console: ${message.text()}`));
  await page.goto(`${ORIGIN}/index.html`);
  return {context, page, problems};
}
const calls = (page, method) => page.evaluate(m => window.__fake.state().calls.filter(c => c.method === m), method);
const shot = (page, name) => page.screenshot({path: path.join(output, `${name}.png`)});
// Room settings moved to the header. The composer must not repeat them.
const settingButton = page => page.locator('.kp-header').getByRole('button', {name: '對話設定'});
const headerSetting = page => settingButton(page).locator('.kp-head-setting').innerText().then(text => text.replace(/\s*·\s*/, ' · '));
const settings = page => page.getByRole('dialog', {name: '對話設定', exact: true});
const locationButton = page => page.locator('.kp-header').getByRole('button', {name: '工作位置'});
const chooseSetting = async (page, base, level) => {
  await settingButton(page).click();
  const sheet = settings(page);
  await sheet.getByLabel('模型', {exact: true}).selectOption(base);
  if (level !== undefined) await sheet.getByLabel('推理程度', {exact: true}).selectOption(level);
  await sheet.getByRole('button', {name: '套用'}).click();
  await sheet.waitFor({state: 'detached'});
};

try {
  // 1. No bridge: an honest error and no data.
  {
    const {context, page, problems} = await openPage({noBridge: true});
    await page.getByText('手機端無法使用：找不到 App 介面。').waitFor();
    assert.equal(await page.getByText('新增專案').count(), 0);
    assert.equal(await page.evaluate(() => window.KPhoneUI.back()), false);
    await shot(page, '01-no-bridge');
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Tool access starts off, belongs to one submitted message and is not shared across rooms.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => {
      const room = (id, title) => ({id, title, projectId:'p', provider:'gpt', model:'gpt-test'});
      window.__fake.set({projects:[{id:'p',name:'同意測試'}], rooms:[room('a','A 房'),room('b','B 房')], screenTools:true});
      localStorage.setItem('k-phone-room','a');
    });
    await page.reload();
    const input=page.getByLabel('訊息'), send=page.getByRole('button',{name:'送出'});
    await input.waitFor();
    const sent = async text => {
      await input.fill(text);
      await send.click();
      return (await calls(page,'startRun')).at(-1).params;
    };
    let params=await sent('一般聊天');
    assert.deepEqual([params.allowFiles,params.allowScreen],[false,false]);
    await page.evaluate(()=>window.__fake.finish('completed','完成'));
    await send.waitFor();
    await page.setViewportSize({width:240,height:500});
    await page.getByRole('button',{name:'手機工具'}).click();
    const menuBox=await page.locator('.kp-menu').boundingBox();
    assert.ok(menuBox && menuBox.x >= 0 && menuBox.x + menuBox.width <= 240, 'tool choices fit a narrow screen');
    await shot(page, '02-tool-choices-240');
    const files=page.getByRole('menuitemcheckbox',{name:/本次允許 AI 讀取及新建專案文字檔/});
    const screen=page.getByRole('menuitemcheckbox',{name:/本次允許 AI 讀取及操作手機畫面/});
    assert.equal(await files.getAttribute('aria-checked'),'false');
    assert.equal(await screen.getAttribute('aria-checked'),'false');
    await files.click();
    await page.getByText('本次允許：專案文字檔。送出後清除。').waitFor();
    await page.setViewportSize({width:393,height:740});
    params=await sent('使用本次專案檔案');
    assert.deepEqual([params.allowFiles,params.allowScreen],[true,false]);
    assert.equal(await page.getByText('本次允許：專案文字檔。送出後清除。').count(),0);
    await page.evaluate(()=>window.__fake.finish('completed','完成'));
    await send.waitFor();
    await page.getByRole('button',{name:'手機工具'}).click();
    assert.equal(await files.getAttribute('aria-checked'),'false');
    await screen.click();
    await page.getByRole('button',{name:'手機工具'}).click();
    await page.getByRole('menuitemcheckbox',{name:/單一 App 截圖/}).click();
    await page.getByRole('button',{name:'手機工具'}).click();
    await page.getByRole('menuitemcheckbox',{name:/手機指令/}).click();
    params=await sent('本次操作');
    assert.deepEqual([params.allowFiles,params.allowScreen,params.allowCapture,params.allowCommands],[false,true,true,true]);
    await page.evaluate(()=>window.__fake.finish('completed','完成'));
    await send.waitFor();
    params=await sent('回到一般聊天');
    assert.deepEqual([params.allowFiles,params.allowScreen,params.allowCapture,params.allowCommands],[false,false,false,false]);
    await page.evaluate(()=>window.__fake.finish('completed','完成'));
    await send.waitFor();
    await page.getByRole('button',{name:'手機工具'}).click();
    await screen.click();
    await page.getByRole('button',{name:'開啟專案與對話'}).click();
    await page.locator('.kp-room',{hasText:'B 房'}).click();
    params=await sent('另一個房間');
    assert.deepEqual([params.allowFiles,params.allowScreen],[false,false]);
    assert.deepEqual(problems,[]);
    await context.close();
  }

  // Missing Android permission affects only core chat; it cannot trigger root or native account operations.
  {
    const {context, page, problems} = await openPage({core: 'unavailable'});
    await page.getByRole('button', {name:'新增專案'}).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '專案名稱');
    await page.getByLabel('專案名稱').fill('手機測試');
    await page.getByRole('button', {name:'建立'}).click();
    await page.getByText('請在 Android 設定允許這個 App 在 Termux 執行指令。').waitFor();
    assert.equal(await headerSetting(page), 'Gemini · 不可用');
    await page.getByRole('button', {name:'開啟 App 權限'}).click();
    assert.equal(await page.evaluate(() => window.__fake.state().openPermissions), 1);
    await page.getByLabel('訊息').fill('先打草稿');
    assert.equal(await page.getByRole('button', {name:'送出'}).isDisabled(), true);
    await page.getByRole('button', {name:'手機工具'}).click();
    assert.equal(await page.getByRole('menuitem', {name:/root/}).count(), 0);
    await page.getByRole('menuitem', {name:'專案檔案'}).click();
    await page.getByText('目前沒有可檢視的文字檔。').waitFor();
    await shot(page, '02-permission-and-files');
    assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
    await page.locator('.kp-files').waitFor({state:'detached'});
    assert.equal(await page.getByLabel('訊息').inputValue(), '先打草稿');
    assert.equal((await calls(page, 'startRun')).length, 0, 'viewing files starts no work');
    // A listing kept from an earlier version still shows as it was recorded.
    await page.evaluate(() => {
      const state = window.__fake.state();
      state.runs.push({id:'old', roomId:state.rooms[0].id, kind:'projectFiles', text:'', status:'completed', output:'total 0', exitCode:0, error:'', canStop:false});
      window.__fake.set({});
    });
    await page.getByText(/列出 App 專案檔案 · 已完成 · 退出碼 0/).waitFor();
    assert.deepEqual(problems, []);
    await context.close();
  }

  // The project was made, the first room was refused. Keep the user's choice without resubmitting either.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => window.__fake.set({refuseRoom: true}));
    await page.getByRole('button', {name: '新增專案'}).click();
    await page.getByLabel('專案名稱').fill('第一間對話');
    await page.getByRole('button', {name: 'GPT', exact: true}).click();
    await page.getByLabel('模型', {exact: true}).selectOption('gpt-test');
    await page.getByLabel('推理程度', {exact: true}).selectOption('high');
    await page.getByRole('button', {name: '建立專案'}).click();
    const form = page.getByRole('dialog', {name: '新對話'});
    await form.getByRole('alert').waitFor();
    assert.equal(await form.getByLabel('模型', {exact: true}).inputValue(), 'gpt-test');
    assert.equal(await form.getByLabel('推理程度', {exact: true}).inputValue(), 'high');
    assert.equal((await calls(page, 'createRoom')).length, 1);
    assert.equal((await calls(page, 'createProject')).length, 1);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // 2b. Drafts per room: kept while the page is open even when nothing can be saved, and a late receipt for
  // one room never touches the input of another.
  {
    const {context, page, problems} = await openPage();
    const input = page.getByLabel('訊息');
    const unsaved = page.getByText('草稿無法存到手機，離開 App 後可能無法復原。');
    const unconfirmed = page.getByText('送出結果未確認；沒有自動重送。');
    const stored = room => page.evaluate(id => localStorage.getItem('k-phone-draft:' + id), room);
    const go = async title => {
      await page.getByRole('button', {name: '開啟專案與對話'}).click();
      await page.locator('.kp-room', {hasText: title}).click();
      await page.locator('.kp-title', {hasText: title}).waitFor();
    };
    // 'full': only writing fails. 'blocked': every localStorage call throws. The bridge stand-in uses sessionStorage.
    const storage = mode => page.evaluate(value => { window.__storage = value; }, mode);
    await page.addInitScript(() => {
      for (const method of ['getItem', 'setItem', 'removeItem']) {
        const original = Storage.prototype[method];
        Storage.prototype[method] = function (...args) {
          if (this === localStorage && (window.__storage === 'blocked' || (window.__storage === 'full' && method === 'setItem')))
            throw new DOMException('test', 'QuotaExceededError');
          return original.apply(this, args);
        };
      }
    });
    await page.evaluate(() => {
      const room = (id, title) => ({id, title, projectId: 'p', provider: 'gpt', model: 'gpt-test'});
      window.__fake.set({projects: [{id: 'p', name: '草稿專案'}], rooms: [room('a', 'A 房'), room('b', 'B 房')]});
      localStorage.setItem('k-phone-room', 'a');
      localStorage.setItem('k-phone-draft:a', 'A 舊值');
      localStorage.setItem('k-phone-draft:b', 'B 原有');
    });
    await page.reload();
    await input.waitFor();
    assert.equal(await input.inputValue(), 'A 舊值');
    assert.equal(await unsaved.count(), 0);
    for (const mode of ['full', 'blocked']) {
      await storage(mode);
      await input.fill(`A 最新 ${mode}`);
      await unsaved.waitFor();
      assert.equal(await input.evaluate(el => el === document.activeElement), true, 'the notice keeps the focus');
      if (mode === 'full') await shot(page, '02b-draft-not-saved');
      await go('B 房');
      assert.equal(await input.inputValue(), 'B 原有');
      assert.equal(await unsaved.count(), 0, 'the notice belongs to the room whose draft is not saved');
      await go('A 房');
      assert.equal(await input.inputValue(), `A 最新 ${mode}`);
      await unsaved.waitFor();
    }
    // Cleared while blocked: the old stored text does not come back while the page is open.
    await input.fill('');
    assert.equal(await unsaved.count(), 0);
    await go('B 房');
    await go('A 房');
    assert.equal(await input.inputValue(), '');
    await storage(null);
    assert.equal(await stored('a'), 'A 舊值', 'the stored text really was stale');
    await storage('full');
    await input.fill('可以存了嗎');
    await unsaved.waitFor();
    await storage(null);
    await input.fill('可以存了');
    await unsaved.waitFor({state: 'detached'});
    assert.equal(await stored('a'), '可以存了');

    const sendLost = async text => {
      await input.fill(text);
      await page.evaluate(() => window.__fake.set({throwNextStart: 'lost'}));
      await page.getByRole('button', {name: '送出'}).click();
      await unconfirmed.waitFor();
      assert.equal(await input.inputValue(), text);
    };
    // The original request turns out accepted and finished; waits until the page has read it.
    const receipt = async () => {
      const reads = (await calls(page, 'snapshot')).length;
      await page.evaluate(() => {
        const {params} = window.__fake.state().calls.findLast(c => c.method === 'startRun');
        window.__fake.state().runs.push({...params, id: params.requestId, status: 'completed', output: '', error: '', canStop: false});
        window.__fake.set({});
      });
      await page.waitForFunction(n => window.__fake.state().calls.filter(c => c.method === 'snapshot').length > n, reads);
      await page.waitForTimeout(100);
    };
    // Typing goes on in the very same, still focused input.
    const typingThrough = async (before, after) => {
      await input.fill(before);
      const node = await input.elementHandle();
      await node.evaluate(el => el.setSelectionRange(1, 1));
      await receipt();
      assert.deepEqual(
        await node.evaluate(el => [el.isConnected, el === document.activeElement, el.value, el.selectionStart]),
        [true, true, before, 1]
      );
      await page.keyboard.type('X');
      assert.equal(await input.inputValue(), after);
    };
    for (const mode of [null, 'full', 'blocked']) {
      await storage(mode);
      await sendLost(`A 送出 ${mode}`);
      await go('B 房');
      await typingThrough('乙房輸入中', '乙X房輸入中');
      await go('A 房');
      assert.equal(await unconfirmed.count(), 0);
      assert.equal(await input.inputValue(), '', 'the accepted text is not left to be sent again');
      // Newer text in the room itself is kept, with its focus.
      await sendLost(`A 再送 ${mode}`);
      await typingThrough('新的內容', '新X的內容');
      assert.equal(await unconfirmed.count(), 0);
    }
    // The same text in the room on screen is cleared without losing the focus.
    await storage(null);
    await sendLost('同一段文字');
    await input.focus();
    await receipt();
    assert.equal(await input.inputValue(), '');
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    assert.equal(await stored('a'), null);
    assert.equal((await calls(page, 'startRun')).length, 7, 'one start per tap, never a resend');
    assert.deepEqual(problems, []);
    await context.close();
  }

  // 2c. Rooms: menu, order, pin, rename, archive, restore and delete, each one call and none of them a start.
  {
    const {context, page, problems} = await openPage();
    const input = page.getByLabel('訊息');
    const sidebar = page.getByRole('navigation', {name: '專案與對話'});
    const menu = title => page.getByRole('dialog', {name: title, exact: true});
    const archive = page.getByRole('dialog', {name: /^已封存/});
    const confirm = page.getByRole('alertdialog', {name: /的 K 紀錄？$/});
    const openSidebar = () => page.getByRole('button', {name: '開啟專案與對話'}).click();
    const openMenu = async title => {
      await sidebar.getByRole('button', {name: `管理對話 ${title}`, exact: true}).click();
      await menu(title).waitFor();
    };
    const titles = () => page.locator('.kp-sidebar .kp-room-title').allInnerTexts();
    const last = async method => (await calls(page, method)).at(-1)?.params;
    const count = async method => (await calls(page, method)).length;
    const back = () => page.evaluate(() => window.KPhoneUI.back());
    const stored = room => page.evaluate(id => localStorage.getItem('k-phone-draft:' + id), room);
    const setRuns = runs => page.evaluate(value => window.__fake.set({runs: value}), runs);
    // Nothing runs off the sides, the sheet is on screen, and its buttons and pickers are tall enough to tap.
    const fits = async size => {
      const box = await page.evaluate(() => {
        const sheet = document.querySelector('.kp-room-sheet, .kp-dialog'), rect = sheet.getBoundingClientRect();
        const controls = [...sheet.querySelectorAll('button, select, input')].map(el => el.getBoundingClientRect());
        return {
          overflow: Math.max(document.documentElement.scrollWidth - window.innerWidth, sheet.scrollWidth - sheet.clientWidth),
          top: rect.top, below: rect.bottom - window.innerHeight,
          small: controls.filter(r => r.height < 40).length,
          outside: controls.filter(r => r.left < 0 || r.right > window.innerWidth).length
        };
      });
      assert.equal(box.overflow <= 0 && box.top >= 0 && box.below <= 0 && !box.small && !box.outside, true, `${size} ${JSON.stringify(box)}`);
    };
    const widths = async (name, check = async () => {}) => {
      for (const [width, height] of [[320, 568], [360, 300], [740, 240], [412, 860], [393, 740]]) {
        await page.setViewportSize({width, height});
        await fits(`${name} ${width}x${height}`);
        await check(`${name} ${width}x${height}`);
        if (width === 320 || width === 393) await shot(page, `${name}-${width}x${height}`);
      }
    };
    await page.evaluate(() => {
      const room = (id, title, extra) => ({id, title, projectId: 'p', provider: 'gpt', model: 'gpt-test', effort: 'low', archived: 0, pinned: 0, ...extra});
      window.__fake.set({
        projects: [{id: 'p', name: '甲專案'}, {id: 'q', name: '乙專案'}],
        rooms: [room('a', '一號'), room('b', '二號'), room('c', '三號'), room('d', '四號', {projectId: 'q', provider: 'gemini', model: 'gemini-test-low', effort: ''})]
      });
      localStorage.setItem('k-phone-room', 'a');
      localStorage.setItem('k-phone-draft:a', '一號草稿');
      localStorage.setItem('k-phone-draft:b', '二號草稿');
    });
    await page.reload();
    await input.waitFor();
    await openSidebar();
    assert.deepEqual(await titles(), ['一號', '二號', '三號', '四號']);
    // The frameless ⋯ still has a full touch target without hovering, at every phone width.
    for (const width of [320, 360, 412, 393]) {
      await page.setViewportSize({width, height: 740});
      const dots = await sidebar.getByRole('button', {name: /^管理對話/}).evaluateAll(list => list.map(el => {
        const r = el.getBoundingClientRect(), style = getComputedStyle(el);
        return r.width >= 48 && r.height >= 48 && style.borderTopWidth === '0px' && el.querySelector('svg')?.getBoundingClientRect().width > 0
          && r.right <= el.closest('nav').getBoundingClientRect().right && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }));
      assert.deepEqual(dots, [true, true, true, true], `${width}`);
    }
    await shot(page, '10-sidebar-rooms');

    // Order: only among the same project and pin state; the menu stays open for the next move.
    await openMenu('二號');
    await widths('11-room-menu');
    const up = menu('二號').getByRole('button', {name: '上移'}), down = menu('二號').getByRole('button', {name: '下移'});
    const place = menu('二號').getByLabel('移到第幾位');
    assert.equal(await place.locator('option').count(), 3);
    await up.click();
    assert.deepEqual(await last('moveRoom'), {roomId: 'b', direction: 'up'});
    assert.deepEqual(await titles(), ['二號', '一號', '三號', '四號']);
    assert.equal(await up.isDisabled(), true);
    await place.selectOption('3');
    assert.deepEqual(await last('moveRoom'), {roomId: 'b', position: 3});
    assert.deepEqual(await titles(), ['一號', '三號', '二號', '四號']);
    assert.equal(await place.inputValue(), '3');
    assert.equal(await down.isDisabled(), true);
    // The reply is lost before anything happened: said so, not sent again, nothing moved.
    await page.evaluate(() => window.__fake.set({throwNextManage: 'lost'}));
    await up.click();
    await menu('二號').getByRole('alert').waitFor();
    assert.deepEqual(await titles(), ['一號', '三號', '二號', '四號']);
    assert.equal(await count('moveRoom'), 3);
    // Lost after it took effect: the snapshot shows it, so no error and no second call.
    await page.evaluate(() => window.__fake.set({throwNextManage: 'accepted'}));
    await up.click();
    await menu('二號').getByRole('alert').waitFor({state: 'detached'});
    assert.deepEqual(await titles(), ['一號', '二號', '三號', '四號']);
    assert.equal(await count('moveRoom'), 4);

    // Rename; Android back goes from the name to the menu to the list.
    await menu('二號').getByRole('button', {name: '重新命名'}).click();
    const rename = page.getByRole('dialog', {name: '重新命名對話'});
    await rename.waitFor();
    await fits('rename');
    assert.equal(await rename.getByLabel('對話名稱').evaluate(el => el === document.activeElement), true);
    assert.equal(await back(), true);
    await menu('二號').waitFor();
    await menu('二號').getByRole('button', {name: '重新命名'}).click();
    // A long name is cut in the list and wraps or cuts in the dialogs; it never widens the page.
    const long = '很長的對話名稱'.repeat(12);
    await rename.getByLabel('對話名稱').fill(long);
    await rename.getByRole('button', {name: '儲存'}).click();
    await openMenu(long);
    await widths('11b-long-name');
    await menu(long).getByRole('button', {name: '重新命名'}).click();
    await rename.getByLabel('對話名稱').fill('  二號改名  ');
    await page.keyboard.press('Enter');
    await rename.waitFor({state: 'detached'});
    assert.deepEqual(await last('updateRoom'), {roomId: 'b', title: '二號改名'});
    assert.deepEqual(await titles(), ['一號', '二號改名', '三號', '四號']);

    // Pin: first in its project and a group of its own, so it cannot move among the others.
    await openMenu('三號');
    await menu('三號').getByRole('button', {name: '釘選', exact: true}).click();
    await menu('三號').waitFor({state: 'detached'});
    assert.deepEqual(await last('updateRoom'), {roomId: 'c', pinned: true});
    assert.equal((await titles())[0], '三號');
    assert.equal(await sidebar.getByRole('img', {name: '已釘選'}).count(), 1);
    await openMenu('三號');
    assert.equal(await menu('三號').getByLabel('移到第幾位').isDisabled(), true);
    await menu('三號').getByRole('button', {name: '取消釘選'}).click();
    assert.deepEqual(await last('updateRoom'), {roomId: 'c', pinned: false});

    // A room can leave the list while its form is open. Never render its menu without the room.
    await openMenu('三號');
    await menu('三號').getByRole('button', {name: '重新命名'}).click();
    await rename.waitFor();
    const changeArchive = value => page.evaluate(archived => {
      window.__fake.set({rooms: window.__fake.state().rooms.map(r => r.id === 'c' ? {...r, archived} : r)});
    }, value);
    await changeArchive(1);
    await rename.waitFor({state: 'detached'});
    await sidebar.getByRole('button', {name: '已封存（1）'}).waitFor();
    await changeArchive(0);
    await sidebar.getByRole('button', {name: '已封存（0）'}).waitFor();
    assert.equal(await rename.count(), 0);

    // Running, unknown-but-held and unconfirmed work: no archive and no other model, with the reason on screen.
    const locked = async reason => {
      await openMenu('一號');
      await menu('一號').getByText(`${reason}，現在不能封存。`).waitFor();
      assert.equal(await menu('一號').getByRole('button', {name: '封存對話'}).isDisabled(), true);
      await menu('一號').getByRole('button', {name: '模型與推理程度…'}).click();
      const sheet = page.getByRole('dialog', {name: '模型與推理程度'});
      await sheet.getByText(`${reason}，現在不能更換。`).waitFor();
      assert.equal(await sheet.getByLabel('模型', {exact: true}).isDisabled(), true);
      assert.equal(await sheet.getByLabel('推理程度', {exact: true}).isDisabled(), true);
      assert.equal(await sheet.getByRole('button', {name: '套用'}).isDisabled(), true);
      assert.equal(await back(), true);
      assert.equal(await back(), true);
      await menu('一號').waitFor({state: 'detached'});
    };
    const message = extra => ({id: 'm', roomId: 'a', requestId: 'm', kind: 'message', text: '工作', output: '', error: '', ...extra});
    await setRuns([message({status: 'running', canStop: true})]);
    await locked('工作仍在進行');
    await setRuns([message({status: 'unknown', canStop: false, awaitingTermux: true})]);
    await locked('原工作的結果未確認');
    await setRuns([message({status: 'completed', output: '一號的回覆'})]);
    await page.evaluate(() => {
      localStorage.setItem('k-phone-pending', JSON.stringify({a: {requestId: 'lost', kind: 'message', text: '未確認', model: 'gpt-test', effort: 'low'}}));
    });
    await page.reload();
    await openSidebar();
    await locked('有一則訊息的送出結果未確認');
    await page.evaluate(() => localStorage.removeItem('k-phone-pending'));
    await page.reload();
    await input.waitFor();
    assert.equal(await count('archiveRoom'), 0);
    assert.equal(await count('startRun'), 0);

    // Archiving the open room shows its neighbour with that room's own draft; the archived draft is kept.
    assert.equal(await input.inputValue(), '一號草稿');
    await openSidebar();
    assert.equal(await sidebar.getByRole('button', {name: '已封存（0）'}).count(), 1);
    await openMenu('一號');
    await page.evaluate(() => window.__fake.set({throwNextManage: 'lost'}));
    await menu('一號').getByRole('button', {name: '封存對話'}).click();
    await menu('一號').getByRole('alert').waitFor();
    assert.equal(await page.locator('.kp-title').innerText(), '一號', 'not archived: the room stays open');
    await menu('一號').getByRole('button', {name: '封存對話'}).click();
    await menu('一號').waitFor({state: 'detached'});
    assert.equal(await count('archiveRoom'), 2, 'one call per tap');
    assert.equal(await page.locator('.kp-title').innerText(), '二號改名');
    assert.equal(await input.inputValue(), '二號草稿');
    assert.equal(await stored('a'), '一號草稿');
    assert.equal((await titles()).includes('一號'), false);

    // Restore brings the messages and the draft back and does not change the open room.
    await sidebar.getByRole('button', {name: '已封存（1）'}).click();
    await widths('12-archive');
    await archive.getByRole('button', {name: '移回清單：一號'}).click();
    await archive.getByText('已將「一號」移回清單。').waitFor();
    await archive.getByText('目前沒有已封存的對話。').waitFor();
    assert.deepEqual(await last('restoreRoom'), {roomId: 'a'});
    assert.equal(await back(), true);
    assert.equal(await page.locator('.kp-title').innerText(), '二號改名');
    await sidebar.locator('.kp-room', {hasText: '一號'}).click();
    await page.getByText('一號的回覆').waitFor();
    assert.equal(await input.inputValue(), '一號草稿');

    // Delete: only from the archive, and only after a second confirmation whose default is cancel.
    await openSidebar();
    await openMenu('一號');
    assert.equal(await menu('一號').getByRole('button', {name: /刪除/}).count(), 0);
    await menu('一號').getByRole('button', {name: '封存對話'}).click();
    await sidebar.getByRole('button', {name: '已封存（1）'}).click();
    const remove = archive.getByRole('button', {name: '刪除 K 紀錄：一號'});
    await remove.click();
    await confirm.getByText('專案「甲專案」 · 訊息紀錄 1 則').waitFor();
    await confirm.getByText('會刪除 K 手機端存放的這個對話，包括訊息紀錄與未送出的草稿，刪除後無法復原。').waitFor();
    await confirm.getByText('GPT 自己保存的對話紀錄，以及手機專案與專案檔案都會保留。').waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === '取消');
    await widths('13-delete');
    await page.keyboard.press('Enter');
    await confirm.waitFor({state: 'detached'});
    await remove.click();
    assert.equal(await back(), true);
    await archive.waitFor();
    assert.equal(await count('deleteRoom'), 0, 'nothing but the confirmation deletes');
    await remove.click();
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'k-phone-check-deletion:a') throw new DOMException('full', 'QuotaExceededError');
        return write.call(this, key, value);
      };
      window.__enableCheck = () => { Storage.prototype.setItem = write; };
    });
    try {
      await confirm.getByRole('button', {name: '確認刪除'}).click();
      await confirm.getByText(/無法儲存草稿的核對資料/).waitFor();
      assert.equal(await count('deleteRoom'), 0);
      assert.equal(await stored('a'), '一號草稿');
    } finally {
      await page.evaluate(() => window.__enableCheck());
    }
    // Simulate a WebView that starts with localStorage blocked despite an existing on-disk draft.
    await page.addInitScript(() => {
      if (sessionStorage.getItem('deny-read') !== '1') return;
      const disk = localStorage;
      Object.defineProperty(window, 'localStorage', {configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); }});
      window.__allowRead = () => Object.defineProperty(window, 'localStorage', {configurable: true, value: disk});
    });
    await page.evaluate(() => sessionStorage.setItem('deny-read', '1'));
    await page.reload();
    await openSidebar();
    await sidebar.getByRole('button', {name: '已封存（1）'}).click();
    await remove.click();
    await confirm.getByRole('button', {name: '確認刪除'}).click();
    await confirm.getByText(/無法讀取手機上的草稿/).waitFor();
    assert.equal(await count('deleteRoom'), 0);
    await page.evaluate(() => { sessionStorage.removeItem('deny-read'); window.__allowRead(); });
    assert.equal(await stored('a'), '一號草稿');
    for (const incomplete of ['missing', [{id: 'a'}]]) {
      await page.evaluate(value => Object.assign(window.__fake.state(), {throwNextManage: 'lost', incomplete: value}), incomplete);
      await confirm.getByRole('button', {name: '確認刪除'}).click();
      await confirm.getByRole('alert').waitFor();
      await page.getByText(/手機資料不完整/).waitFor();
      assert.equal(await stored('a'), '一號草稿');
      assert.equal(await confirm.getByRole('button', {name: '確認刪除'}).count(), 0);
      const beforeCheck = await count('deleteRoom');
      await page.evaluate(() => { window.__fake.state().incomplete = null; });
      if (typeof incomplete === 'string') {
        await confirm.getByRole('button', {name: '重新讀取'}).click();
      } else {
        await confirm.getByRole('button', {name: '重新讀取'}).focus();
        await page.evaluate(() => window.__fake.set({}));
      }
      await page.getByText(/手機資料不完整/).waitFor({state: 'detached'});
      await confirm.waitFor({state: 'detached'});
      await archive.waitFor();
      await archive.getByText(/核對完成.*未刪除/).waitFor();
      await page.keyboard.press('Enter');
      assert.equal(await count('deleteRoom'), beforeCheck);
      await remove.click();
      await page.waitForFunction(() => document.activeElement?.textContent === '取消');
      assert.equal(await confirm.getByRole('alert').count(), 0);
    }
    await page.evaluate(() => window.__fake.set({throwNextManage: 'lost'}));
    await confirm.getByRole('button', {name: '確認刪除'}).click();
    await confirm.getByRole('alert').waitFor();
    assert.equal(await stored('a'), '一號草稿', 'an unconfirmed delete clears nothing');
    await page.evaluate(() => { Object.assign(window.__fake.state(), {throwNextManage: 'accepted', incomplete: 'missing'}); });
    await confirm.getByRole('button', {name: '確認刪除'}).click();
    await confirm.getByText(/無法確認是否刪除/).waitFor();
    assert.equal(await stored('a'), '一號草稿');
    await page.reload();
    await page.getByText(/手機資料不完整/).waitFor();
    assert.equal(await stored('a'), '一號草稿');
    await page.evaluate(() => window.__fake.set({incomplete: null}));
    await input.waitFor();
    await openSidebar();
    await sidebar.getByRole('button', {name: '已封存（0）'}).click();
    await archive.getByText('目前沒有已封存的對話。').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('k-phone-check-deletion:a')), null);
    assert.deepEqual(await last('deleteRoom'), {roomId: 'a', confirmed: true});
    assert.equal(await count('deleteRoom'), 4);
    assert.equal(await stored('a'), null);
    assert.equal(await stored('b'), '二號草稿', 'only the deleted room loses its draft');
    assert.equal(await back(), true);

    // The last room can go too: an empty page that can start a new room, and nothing comes back on reload.
    for (const title of ['四號', '三號', '二號改名']) {
      await openMenu(title);
      await menu(title).getByRole('button', {name: '封存對話'}).click();
      await menu(title).waitFor({state: 'detached'});
    }
    assert.deepEqual(await titles(), []);
    assert.equal(await back(), true);
    await page.getByText('目前沒有對話。已封存的對話可以從左上角的側欄移回。').waitFor();
    await page.reload();
    await page.getByText('目前沒有對話。').waitFor();
    assert.equal(await page.locator('.kp-title').innerText(), '甲專案');
    assert.equal(await input.count(), 0);
    await shot(page, '14-empty');
    // Two archived rooms in the same project have the same default title but only one contains a draft.
    await page.evaluate(() => window.__fake.set({rooms: window.__fake.state().rooms.map(
      r => r.id === 'c' ? {...r, title: '二號改名'} : r
    )}));
    await openSidebar();
    await sidebar.getByRole('button', {name: '已封存（3）'}).click();
    const withDraft = archive.getByRole('button', {name: /刪除 K 紀錄：二號改名，同名第 \d+ 間 · 有未送出的草稿/});
    await withDraft.waitFor();
    const detail = (await withDraft.getAttribute('aria-label')).split('，')[1];
    await withDraft.click();
    await confirm.getByText(detail, {exact: true}).waitFor();
    assert.equal(await confirm.getByText('二號草稿').count(), 0);
    await page.evaluate(() => {
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (key === 'k-phone-draft:b') throw new Error('blocked');
        return remove.call(this, key);
      };
    });
    await confirm.getByRole('button', {name: '確認刪除'}).click();
    await archive.getByText(/草稿可能仍保留/).waitFor();
    assert.equal(await stored('b'), '二號草稿');
    await archive.getByRole('button', {name: '刪除 K 紀錄：二號改名'}).click();
    await confirm.getByRole('button', {name: '確認刪除'}).click();
    await archive.getByText('已刪除「二號改名」的 K 紀錄。').waitFor();
    assert.equal(await stored('b'), '二號草稿');
    await back();
    await archive.waitFor({state: 'detached'});
    await back();
    await sidebar.waitFor({state: 'detached'});
    await page.getByRole('button', {name: '新對話'}).click();
    assert.equal(await page.getByRole('dialog').getByLabel('專案').inputValue(), 'p');
    await page.getByRole('button', {name: '建立對話'}).click();
    await input.waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await count('startRun'), 0, 'managing rooms never starts work');
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Two visible projects with six archived rooms and no active room. All data stay in this browser context.
  const seedSixArchived = async page => {
    await page.evaluate(() => {
      const room = (id, title, projectId) => ({id, title, projectId, provider: 'gpt', model: 'gpt-test',
        effort: 'low', archived: 1, pinned: 0});
      window.__fake.set({
        projects: [{id: 'p', name: '甲專案', pinned: 0, archived: 0, trashed: 0},
          {id: 'q', name: '乙專案', pinned: 0, archived: 0, trashed: 0}],
        rooms: [room('a', '追蹤同名', 'p'), room('b', '追蹤同名', 'p'), room('c', '其他一', 'p'),
          room('d', '追蹤外', 'q'), room('e', '其他二', 'q'), room('f', '其他三', 'q')],
        runs: []
      });
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) localStorage.setItem('k-phone-draft:' + id, '草稿 ' + id);
    });
    await page.reload();
    await page.getByText('目前沒有對話。').waitFor();
  };
  const openArchived = async (page, count) => {
    await page.getByRole('button', {name: '開啟專案與對話'}).click();
    await page.getByRole('navigation', {name: '專案與對話'}).getByRole('button', {name: `已封存（${count}）`}).click();
  };
  const draft = (page, id) => page.evaluate(room => localStorage.getItem('k-phone-draft:' + room), id);
  const disjointX = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x;
  const checkFooter = async (page, sheet, label) => {
    for (const [width, height] of [[240, 320], [320, 568], [360, 300], [740, 240]]) {
      await page.setViewportSize({width, height});
      const buttons = await sheet.locator('.kp-sheet-foot button').evaluateAll(nodes => nodes.map(node => {
        const r = node.getBoundingClientRect();
        return {left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height};
      }));
      assert.equal(buttons.length, 2, `${label} ${width}x${height}`);
      assert.ok(buttons.every(r => r.left >= 0 && r.right <= width && r.top >= 0 && r.bottom <= height && r.height >= 48),
        `${label} ${width}x${height}: ${JSON.stringify(buttons)}`);
      if (width === 320) await shot(page, label);
    }
    await page.setViewportSize({width: 393, height: 740});
  };

  // Search selects only its results across projects; cancellation, storage failure and a lost reply never resend.
  {
    const {context, page, problems} = await openPage();
    await seedSixArchived(page);
    await openArchived(page, 6);
    const archive = page.getByRole('dialog', {name: '已封存（6）', exact: true});
    await archive.getByLabel('搜尋已封存的對話').fill('追蹤');
    await archive.getByText('找到 3 個，已選 0 個').waitFor();
    await archive.getByRole('button', {name: '全選搜尋結果'}).click();
    await archive.getByText('找到 3 個，已選 3 個').waitFor();
    await checkFooter(page, archive, '19-batch-selection');
    await archive.getByRole('button', {name: '刪除所選（3）…'}).click();
    const confirm = page.getByRole('dialog', {name: '刪除 3 個對話？', exact: true});
    await checkFooter(page, confirm, '20-batch-confirm');
    const selected = confirm.getByRole('list', {name: '要刪除的對話'});
    assert.equal(await selected.getByRole('listitem').count(), 3);
    await selected.getByText(/同名第 1 間/).waitFor();
    await selected.getByText(/同名第 2 間/).waitFor();
    await confirm.getByText(/來自 2 個專案/).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === '取消');
    await confirm.getByRole('button', {name: '取消'}).click();
    await archive.getByText('找到 3 個，已選 3 個').waitFor();
    assert.equal(await archive.getByLabel('搜尋已封存的對話').inputValue(), '追蹤');
    assert.equal((await calls(page, 'deleteRooms')).length, 0);
    assert.match(await page.evaluate(() => document.activeElement.textContent), /刪除所選/);
    for (const [width, height] of [[240, 320], [320, 568], [360, 300], [740, 240]]) {
      await page.setViewportSize({width, height});
      const remove = archive.getByRole('button', {name:/刪除 K 紀錄：追蹤同名，同名第 1 間/});
      await remove.scrollIntoViewIfNeeded();
      const before = await remove.boundingBox();
      await remove.click();
      const single = page.getByRole('alertdialog');
      const after = await single.getByRole('button', {name:'確認刪除'}).boundingBox();
      assert.ok(before && after && disjointX(before, after), `single delete ${width}x${height}`);
      const cancel = await single.getByRole('button', {name: '取消'}).boundingBox();
      assert.ok([after, cancel].every(b => b.y >= 0 && b.height >= 48 && b.y + b.height <= height));
      if (width === 320) await shot(page, '21-single-confirm');
      await single.getByRole('button', {name:'取消'}).click();
    }
    await page.setViewportSize({width: 393, height: 740});
    await archive.getByText('找到 3 個，已選 3 個').waitFor();
    assert.equal(await archive.getByLabel('搜尋已封存的對話').inputValue(), '追蹤');
    assert.equal(await page.evaluate(() => document.activeElement.type), 'checkbox');
    const firstTap = await archive.getByRole('button', {name:'刪除所選（3）…'}).boundingBox();

    await archive.getByRole('button', {name: '刪除所選（3）…'}).click();
    const lastTap = await confirm.getByRole('button', {name:'確認刪除（3）'}).boundingBox();
    assert.ok(lastTap.x + lastTap.width <= firstTap.x, 'repeated taps must not land on confirmation');
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'k-phone-check-deletion:d') throw new DOMException('full', 'QuotaExceededError');
        return write.call(this, key, value);
      };
      window.__enableBatchCheck = () => { Storage.prototype.setItem = write; };
    });
    try {
      await confirm.getByRole('button', {name: '確認刪除（3）'}).click();
      await confirm.getByText(/無法儲存草稿的核對資料/).waitFor();
      assert.equal((await calls(page, 'deleteRooms')).length, 0);
      for (const id of ['a', 'b', 'd']) {
        assert.equal(await draft(page, id), `草稿 ${id}`);
        assert.equal(await page.evaluate(room => localStorage.getItem('k-phone-check-deletion:' + room), id), null);
      }
    } finally {
      await page.evaluate(() => window.__enableBatchCheck());
    }

    // The backend acts, but both the reply and the immediate read are lost. A later read reconciles once.
    await page.evaluate(() => Object.assign(window.__fake.state(), {throwNextManage: 'accepted', incomplete: 'missing'}));
    await confirm.getByRole('button', {name: '確認刪除（3）'}).click();
    await confirm.getByText(/無法確認是否刪除/).waitFor();
    for (const id of ['a', 'b', 'd']) assert.equal(await draft(page, id), `草稿 ${id}`);
    assert.deepEqual((await calls(page, 'deleteRooms')).map(call => call.params), [{roomIds: ['a', 'b', 'd'], confirmed: true}]);
    await page.reload();
    await page.getByText(/手機資料不完整/).waitFor();
    await page.evaluate(() => window.__fake.set({incomplete: null}));
    await page.getByText('目前沒有對話。').waitFor();
    await page.getByText(/已確認刪除/).waitFor();
    for (const id of ['a', 'b', 'd']) {
      assert.equal(await draft(page, id), null);
      assert.equal(await page.evaluate(room => localStorage.getItem('k-phone-check-deletion:' + room), id), null);
    }
    for (const id of ['c', 'e', 'f']) assert.equal(await draft(page, id), `草稿 ${id}`);
    assert.equal((await calls(page, 'deleteRooms')).length, 1);
    assert.deepEqual(await page.evaluate(() => window.__fake.state().rooms.map(r => r.id)), ['c', 'e', 'f']);

    // A non-contiguous, cross-project selection deletes just those two, leaving the other draft intact.
    await openArchived(page, 3);
    const remaining = page.getByRole('dialog', {name: '已封存（3）', exact: true});
    await remaining.getByRole('checkbox', {name: /^選取：其他一/}).check();
    await remaining.getByRole('checkbox', {name: /^選取：其他三/}).check();
    await remaining.getByRole('button', {name: '刪除所選（2）…'}).click();
    await page.getByRole('dialog', {name: '刪除 2 個對話？'}).getByRole('button', {name: '確認刪除（2）'}).click();
    await page.getByRole('dialog', {name: '已封存（1）'}).getByText('已刪除 2 個對話的 K 紀錄。').waitFor();
    assert.deepEqual((await calls(page, 'deleteRooms')).at(-1).params, {roomIds: ['c', 'f'], confirmed: true});
    assert.deepEqual(await page.evaluate(() => window.__fake.state().rooms.map(r => r.id)), ['e']);
    assert.equal(await draft(page, 'c'), null);
    assert.equal(await draft(page, 'f'), null);
    assert.equal(await draft(page, 'e'), '草稿 e');
    assert.equal((await calls(page, 'startRun')).length, 0);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // A lost reply without deletion must report that the rooms remain, without replaying the request.
  {
    const {context, page, problems} = await openPage();
    await seedSixArchived(page);
    await openArchived(page, 6);
    const archive = page.getByRole('dialog', {name: '已封存（6）'});
    await archive.getByRole('checkbox', {name: /選取：追蹤同名，同名第 1 間/}).check();
    await archive.getByRole('button', {name: '刪除所選（1）…'}).click();
    const confirm = page.getByRole('dialog', {name: '刪除 1 個對話？'});
    await page.evaluate(() => Object.assign(window.__fake.state(), {throwNextManage: 'lost', incomplete: 'missing'}));
    await confirm.getByRole('button', {name: '確認刪除（1）'}).click();
    await confirm.getByText(/無法確認是否刪除/).waitFor();
    await page.reload();
    await page.getByText(/手機資料不完整/).waitFor();
    await page.evaluate(() => window.__fake.set({incomplete: null}));
    await page.getByText(/未刪除/).waitFor();
    assert.equal((await calls(page, 'deleteRooms')).length, 1);
    assert.equal(await draft(page, 'a'), '草稿 a');
    assert.equal(await page.evaluate(() => window.__fake.state().rooms.length), 6);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // A room without a draft still gets a visible reconciliation after all sheets are closed.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => window.__fake.set({
      projects: [{id: 'p', name: '甲專案', pinned: 0, archived: 0, trashed: 0}],
      rooms: [{id: 'a', title: '無草稿', projectId: 'p', provider: 'gpt', model: 'gpt-test',
        effort: 'low', archived: 1, pinned: 0}],
      runs: []
    }));
    await page.reload();
    await page.getByText('目前沒有對話。').waitFor();
    await openArchived(page, 1);
    const archive = page.getByRole('dialog', {name: '已封存（1）'});
    const sidebar = page.getByRole('navigation', {name: '專案與對話'});
    await archive.getByRole('button', {name: '刪除 K 紀錄：無草稿'}).click();
    const confirm = page.getByRole('alertdialog', {name: /無草稿.*K 紀錄/});
    assert.equal(await draft(page, 'a'), null);
    await page.evaluate(() => Object.assign(window.__fake.state(), {throwNextManage: 'accepted', incomplete: 'missing'}));
    await confirm.getByRole('button', {name: '確認刪除'}).click();
    await confirm.getByRole('alert').waitFor();
    assert.deepEqual((await calls(page, 'deleteRoom')).map(call => call.params), [{roomId: 'a', confirmed: true}]);
    await confirm.getByRole('button', {name: '取消'}).click();
    await confirm.waitFor({state: 'detached'});
    await archive.getByRole('button', {name: '關閉'}).click();
    await archive.waitFor({state: 'detached'});
    assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
    await sidebar.waitFor({state: 'detached'});
    await page.evaluate(() => window.__fake.set({incomplete: null}));
    const result = page.locator('.kp-read-result');
    await result.waitFor();
    assert.match(await result.innerText(), /已確認刪除/);
    assert.doesNotMatch(await result.innerText(), /草稿/);
    assert.equal(await draft(page, 'a'), null);
    assert.equal((await calls(page, 'deleteRoom')).length, 1);
    assert.equal(await page.evaluate(() => window.__fake.state().rooms.some(room => room.id === 'a')), false);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Only a fresh read, never a second mutation, is available while a restore is uncertain.
  {
    const {context, page, problems} = await openPage();
    await seedSixArchived(page);
    await openArchived(page, 6);
    const archive = page.getByRole('dialog', {name: /^已封存/});
    const restore = archive.getByRole('button', {name: /^移回清單：其他一/});
    await page.evaluate(() => Object.assign(window.__fake.state(), {throwNextManage: 'accepted', incomplete: 'missing'}));
    await restore.click();
    const reread = archive.getByRole('button', {name: '重新讀取'});
    await reread.waitFor();
    assert.equal(await restore.isDisabled(), true);
    await page.evaluate(() => { window.__fake.state().incomplete = null; });
    await reread.click();
    await archive.getByText('已封存（5）').waitFor();
    assert.equal(await restore.count(), 0);
    assert.equal((await calls(page, 'restoreRoom')).length, 1);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // A room becoming busy after selection blocks confirmation. Locked rooms cannot be selected or deleted.
  {
    const {context, page, problems} = await openPage();
    await seedSixArchived(page);
    await openArchived(page, 6);
    const archive = page.getByRole('dialog', {name: '已封存（6）', exact: true});
    const first = archive.getByRole('checkbox', {name: /選取：追蹤同名，同名第 1 間/});
    const second = archive.getByRole('checkbox', {name: /選取：追蹤同名，同名第 2 間/});
    await first.check();
    await second.check();
    await archive.getByRole('button', {name: '刪除所選（2）…'}).click();
    const confirm = page.getByRole('dialog', {name: '刪除 2 個對話？'});
    await page.evaluate(() => window.__fake.set({runs: [
      {id: 'run-a', roomId: 'a', requestId: 'run-a', kind: 'message', text: '', output: '', error: '', status: 'running', canStop: true},
      {id: 'run-b', roomId: 'b', requestId: 'run-b', kind: 'message', text: '', output: '', error: '', status: 'unknown', held: true, owned: true}
    ]}));
    await confirm.getByText(/工作仍在進行/).waitFor();
    assert.equal(await confirm.getByRole('button', {name: '確認刪除（2）'}).isDisabled(), true);
    assert.equal((await calls(page, 'deleteRooms')).length, 0);
    await confirm.getByRole('button', {name: '取消'}).click();
    assert.equal(await first.isDisabled(), true);
    assert.equal(await second.isDisabled(), true);
    assert.equal(await archive.getByRole('button', {name: /刪除 K 紀錄：追蹤同名，同名第 1 間/}).isDisabled(), true);
    const lockedRuns = await page.evaluate(() => window.__fake.state().runs);
    await page.evaluate(() => window.__fake.set({runs: []}));
    await page.waitForFunction(() => [...document.querySelectorAll('input[type="checkbox"]')].every(el => !el.disabled));
    assert.equal(await first.isChecked(), false, 'unlocking must not restore a selection');
    assert.equal(await second.isChecked(), false, 'unlocking must not restore a selection');
    await page.evaluate(runs => window.__fake.set({runs}), lockedRuns);
    await page.waitForFunction(() => document.querySelectorAll('input[type="checkbox"]:disabled').length === 2);
    await archive.getByRole('button', {name: '全選'}).click();
    await archive.getByText('共 6 個，已選 4 個').waitFor();
    await page.evaluate(() => window.__fake.set({runs: []}));
    await page.waitForFunction(() => [...document.querySelectorAll('input[type="checkbox"]')].every(el => !el.disabled));
    await archive.getByRole('button', {name: '全選'}).click();
    await archive.getByText('共 6 個，已選 6 個').waitFor();
    await archive.getByRole('button', {name: '刪除所選（6）…'}).click();
    await page.getByRole('dialog', {name: '刪除 6 個對話？'}).getByRole('button', {name: '確認刪除（6）'}).click();
    await page.getByRole('dialog', {name: '已封存（0）'}).getByText('目前沒有已封存的對話。').waitFor();
    assert.deepEqual((await calls(page, 'deleteRooms')).map(call => call.params),
      [{roomIds: ['a', 'b', 'c', 'd', 'e', 'f'], confirmed: true}]);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) assert.equal(await draft(page, id), null);
    assert.equal((await calls(page, 'startRun')).length, 0);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Project changes preserve each room's individual archive state and draft, including through the trash.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => {
      const room = (id, title, projectId, archived) => ({id, title, projectId, provider: 'gpt', model: 'gpt-test',
        effort: 'low', archived, pinned: 0});
      window.__fake.set({
        projects: [{id: 'p', name: '甲專案', pinned: 0, archived: 0, trashed: 0},
          {id: 'q', name: '乙專案', pinned: 0, archived: 0, trashed: 0}],
        rooms: [room('pa', '甲現用', 'p', 0), room('pb', '甲封存', 'p', 1),
          room('qa', '乙現用', 'q', 0), room('qb', '乙封存', 'q', 1)],
        runs: []
      });
      localStorage.setItem('k-phone-room', 'pa');
      for (const id of ['pa', 'pb', 'qa', 'qb']) localStorage.setItem('k-phone-draft:' + id, '草稿 ' + id);
    });
    await page.reload();
    await page.getByLabel('訊息').waitFor();
    await page.getByRole('button', {name: '開啟專案與對話'}).click();
    const sidebar = page.getByRole('navigation', {name: '專案與對話'});
    const menu = page.getByRole('dialog', {name: '管理專案', exact: true});
    const projectDelete = page.getByRole('dialog', {name: '刪除專案？', exact: true});
    const names = () => page.locator('.kp-sidebar .kp-project-name').allInnerTexts();
    const openProject = async name => {
      await sidebar.getByRole('button', {name: `管理專案 ${name}`, exact: true}).click();
      await menu.waitFor();
    };
    const projectState = id => page.evaluate(projectId => {
      const p = window.__fake.state().projects.find(item => item.id === projectId);
      return {name: p.name, pinned: p.pinned, archived: p.archived, trashed: p.trashed};
    }, id);
    const roomState = () => page.evaluate(() => window.__fake.state().rooms.map(r => [r.id, r.archived]));
    const expectedRooms = [['pa', 0], ['pb', 1], ['qa', 0], ['qb', 1]];
    const checkDrafts = async () => {
      for (const id of ['pa', 'pb', 'qa', 'qb']) assert.equal(await draft(page, id), `草稿 ${id}`);
    };

    await openProject('甲專案');
    await menu.getByRole('button', {name: '重新命名'}).click();
    const rename = page.getByRole('dialog', {name: '重新命名專案'});
    await rename.getByLabel('專案名稱').fill('甲更名');
    // A background snapshot fails while the typed name is still in the form.
    await page.evaluate(() => window.__fake.set({incomplete: 'missing'}));
    await rename.getByRole('alert').waitFor();
    const reread = rename.getByRole('button', {name: '重新讀取'});
    assert.equal(await reread.getAttribute('type'), 'button');
    assert.equal(await rename.getByRole('button', {name: '儲存'}).isDisabled(), true);
    await rename.getByLabel('專案名稱').press('Enter');
    assert.equal((await calls(page, 'updateProject')).length, 0);
    assert.equal((await projectState('p')).name, '甲專案');
    await page.evaluate(() => { window.__fake.state().incomplete = null; });
    await reread.click();
    await rename.getByRole('alert').waitFor({state: 'detached'});
    assert.equal(await rename.getByLabel('專案名稱').inputValue(), '甲更名');
    assert.equal((await calls(page, 'updateProject')).length, 0);
    assert.equal((await projectState('p')).name, '甲專案');
    await rename.getByRole('button', {name: '儲存'}).click();
    await rename.waitFor({state: 'detached'});
    assert.equal((await calls(page, 'updateProject')).length, 1);
    assert.deepEqual((await calls(page, 'updateProject')).at(-1).params, {projectId: 'p', name: '甲更名'});
    await openProject('甲更名');
    await menu.getByRole('button', {name: '釘選', exact: true}).click();
    assert.deepEqual((await calls(page, 'updateProject')).at(-1).params, {projectId: 'p', pinned: true});
    await openProject('乙專案');
    await menu.getByRole('button', {name: '釘選', exact: true}).click();
    await openProject('乙專案');
    await menu.getByRole('button', {name: '上移'}).click();
    assert.deepEqual((await calls(page, 'moveProject')).at(-1).params, {projectId: 'q', position: 1});
    assert.deepEqual(await names(), ['乙專案', '甲更名']);

    await page.evaluate(() => window.__fake.set({runs: [{id: 'busy', roomId: 'qa', requestId: 'busy',
      kind: 'message', text: '', output: '', error: '', status: 'running', canStop: true}]}));
    await menu.getByText(/工作仍在進行.*現在不能封存或刪除專案/).waitFor();
    assert.equal(await menu.getByRole('button', {name: '封存專案'}).isDisabled(), true);
    assert.equal(await menu.getByRole('button', {name: '刪除專案…'}).isDisabled(), true);
    assert.equal((await calls(page, 'archiveProject')).length, 0);
    assert.equal((await calls(page, 'deleteProject')).length, 0);
    await page.evaluate(() => window.__fake.set({runs: []}));
    await menu.getByRole('button', {name: '封存專案'}).click();
    await menu.waitFor({state: 'detached'});
    assert.deepEqual((await calls(page, 'archiveProject')).at(-1).params, {projectId: 'q'});
    assert.equal((await projectState('q')).archived, 1);
    assert.deepEqual(await roomState(), expectedRooms);
    await checkDrafts();

    await sidebar.getByRole('button', {name: '已封存（2）'}).click();
    const archive = page.getByRole('dialog', {name: /^已封存/});
    await archive.getByLabel('搜尋已封存的對話').fill('甲');
    await archive.getByRole('button', {name: '全選搜尋結果'}).click();
    await archive.getByText('找到 1 個，已選 1 個').waitFor();
    await archive.getByRole('button', {name: '專案（1）'}).click();
    assert.equal(await archive.getByRole('button', {name: '專案（1）'}).getAttribute('aria-pressed'), 'true');
    await archive.getByRole('button', {name: '刪除專案：乙專案'}).click();
    await projectDelete.getByRole('button', {name: '取消'}).click();
    assert.equal(await archive.getByRole('button', {name: '專案（1）'}).getAttribute('aria-pressed'), 'true');
    await archive.getByRole('button', {name: '刪除專案：乙專案'}).waitFor();
    assert.equal((await calls(page, 'deleteProject')).length, 0);
    await archive.getByRole('button', {name: '對話（1）'}).click();
    assert.equal(await archive.getByLabel('搜尋已封存的對話').inputValue(), '甲');
    await archive.getByText('找到 1 個，已選 0 個').waitFor();
    await archive.getByRole('button', {name: '專案（1）'}).click();
    await archive.getByRole('button', {name: '刪除專案：乙專案'}).click();
    await projectDelete.getByRole('button', {name: '移到回收筒'}).click();
    assert.deepEqual((await calls(page, 'deleteProject')).at(-1).params, {projectId: 'q', confirmed: true});
    assert.equal((await projectState('q')).trashed, 1);
    assert.deepEqual(await roomState(), expectedRooms);
    await checkDrafts();
    await page.getByRole('dialog', {name: '已封存（1）', exact: true}).waitFor();
    await archive.getByRole('button', {name: '回收筒（1）'}).click();
    await archive.getByRole('button', {name: '復原專案：乙專案'}).click();
    assert.deepEqual((await calls(page, 'recoverProject')).at(-1).params, {projectId: 'q'});
    assert.deepEqual(await projectState('q'), {name: '乙專案', pinned: 1, archived: 1, trashed: 0});
    await archive.getByRole('button', {name: '專案（1）'}).waitFor();
    assert.equal(await archive.getByRole('button', {name: '專案（1）'}).getAttribute('aria-pressed'), 'true');
    await archive.getByRole('button', {name: '還原專案：乙專案'}).click();
    assert.deepEqual((await calls(page, 'restoreProject')).at(-1).params, {projectId: 'q'});
    assert.deepEqual(await roomState(), expectedRooms);
    await checkDrafts();
    await archive.getByRole('button', {name: '關閉'}).click();

    // Hide both projects in different ways; their recovery controls must remain reachable with no visible project.
    await openProject('甲更名');
    await page.setViewportSize({width: 320, height: 568});
    const projectRemove = menu.getByRole('button', {name: '刪除專案…'});
    await projectRemove.scrollIntoViewIfNeeded();
    const beforeProject = await projectRemove.boundingBox();
    await projectRemove.click();
    const afterProject = await projectDelete.getByRole('button', {name: '移到回收筒'}).boundingBox();
    assert.ok(beforeProject && afterProject && disjointX(beforeProject, afterProject), 'project delete confirmation position');
    await shot(page, '22-project-confirm');
    await projectDelete.getByRole('button', {name: '取消'}).click();
    await page.setViewportSize({width: 393, height: 740});
    assert.equal((await calls(page, 'deleteProject')).length, 1);
    await menu.getByRole('button', {name: '刪除專案…'}).click();
    await projectDelete.getByRole('button', {name: '移到回收筒'}).click();
    await openProject('乙專案');
    await menu.getByRole('button', {name: '封存專案'}).click();
    await sidebar.getByText('可從下方「已封存」還原專案。').waitFor();
    assert.deepEqual(await names(), []);
    await sidebar.getByRole('button', {name: '已封存（1）'}).click();
    await archive.getByText('目前沒有已封存的對話。').waitFor();
    await archive.getByRole('button', {name: '回收筒（1）'}).click();
    await archive.getByRole('button', {name: '復原專案：甲更名'}).click();
    assert.equal(await archive.getByRole('button', {name: '專案（1）'}).getAttribute('aria-pressed'), 'true');
    await archive.getByRole('button', {name: '還原專案：乙專案'}).click();
    assert.deepEqual(await projectState('p'), {name: '甲更名', pinned: 1, archived: 0, trashed: 0});
    assert.deepEqual(await projectState('q'), {name: '乙專案', pinned: 1, archived: 0, trashed: 0});
    assert.deepEqual(await roomState(), expectedRooms);
    await checkDrafts();
    await archive.getByRole('button', {name: '關閉'}).click();
    await sidebar.getByRole('button', {name: '甲現用', exact: true}).click();
    assert.equal(await page.getByLabel('訊息').inputValue(), '草稿 pa');
    assert.equal((await calls(page, 'deleteRooms')).length, 0);
    assert.equal((await calls(page, 'deleteRoom')).length, 0);
    assert.equal((await calls(page, 'startRun')).length, 0);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Trash alone must remain reachable even though neither its projects nor their rooms count as archived.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => {
      const room = (id, projectId, archived) => ({id, title: `回收對話 ${id}`, projectId, provider: 'gpt',
        model: 'gpt-test', effort: 'low', archived, pinned: 0});
      window.__fake.set({
        projects: [{id: 'p', name: '甲回收', pinned: 0, archived: 0, trashed: 1},
          {id: 'q', name: '乙回收', pinned: 0, archived: 0, trashed: 1}],
        rooms: [room('a', 'p', 1), room('b', 'p', 0), room('c', 'q', 1), room('d', 'q', 0),
          room('e', 'q', 1), room('f', 'q', 0)],
        runs: []
      });
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) localStorage.setItem('k-phone-draft:' + id, '草稿 ' + id);
    });
    await page.reload();
    // The home entry works with zero archived items; opening it initially shows the empty conversations view.
    await page.getByRole('button', {name: '已封存（0）', exact: true}).click();
    const archive = page.getByRole('dialog', {name: /^已封存/});
    assert.equal(await archive.getAttribute('aria-label'), '已封存');
    await archive.getByText('目前沒有已封存的對話。').waitFor();
    for (const [name, pressed] of [['對話（0）', 'true'], ['專案（0）', 'false'], ['回收筒（2）', 'false']]) {
      assert.equal(await archive.getByRole('button', {name, exact: true}).getAttribute('aria-pressed'), pressed);
    }
    assert.equal(await archive.getByRole('button', {name: /^復原專案：/}).count(), 0);
    await shot(page, '23-archive-trash-only-default');
    await archive.getByRole('button', {name: '關閉'}).click();
    await page.getByRole('button', {name: '開啟專案與對話'}).click();
    const sidebar = page.getByRole('navigation', {name: '專案與對話'});
    await sidebar.getByRole('button', {name: '已封存（0）', exact: true}).click();
    await archive.getByText('目前沒有已封存的對話。').waitFor();
    assert.equal(await archive.getByRole('button', {name: '對話（0）'}).getAttribute('aria-pressed'), 'true');
    await archive.getByRole('button', {name: '回收筒（2）'}).click();
    assert.equal(await archive.getByRole('button', {name: '回收筒（2）'}).getAttribute('aria-pressed'), 'true');
    await archive.locator('li').filter({hasText: '甲回收'}).getByText('對話 2 個').waitFor();
    await archive.locator('li').filter({hasText: '乙回收'}).getByText('對話 4 個').waitFor();
    await shot(page, '24-archive-trash-only-list');
    await archive.getByRole('button', {name: '復原專案：甲回收'}).click();
    await archive.getByRole('button', {name: '回收筒（1）'}).waitFor();
    assert.equal(await archive.getByRole('button', {name: '回收筒（1）'}).getAttribute('aria-pressed'), 'true');
    await page.getByRole('dialog', {name: '已封存（1）', exact: true}).waitFor();
    await archive.getByRole('button', {name: '復原專案：乙回收'}).click();
    await page.getByRole('dialog', {name: '已封存（3）', exact: true}).waitFor();
    await archive.getByRole('checkbox', {name: /^選取：回收對話 a/}).waitFor();
    assert.equal(await archive.locator('.kp-archive-views').count(), 0);
    assert.deepEqual((await calls(page, 'recoverProject')).map(call => call.params), [{projectId: 'p'}, {projectId: 'q'}]);
    assert.equal((await calls(page, 'deleteProject')).length, 0);
    assert.equal((await calls(page, 'deleteRoom')).length, 0);
    assert.equal((await calls(page, 'deleteRooms')).length, 0);
    assert.equal((await calls(page, 'startRun')).length, 0);
    assert.deepEqual(await page.evaluate(() => window.__fake.state().rooms.map(r => [r.id, r.projectId, r.archived])),
      [['a', 'p', 1], ['b', 'p', 0], ['c', 'q', 1], ['d', 'q', 0], ['e', 'q', 1], ['f', 'q', 0]]);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) assert.equal(await draft(page, id), `草稿 ${id}`);
    await archive.getByRole('button', {name: '關閉'}).click();
    await sidebar.getByRole('button', {name: '已封存（3）', exact: true}).waitFor();
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Many hidden projects must not push archived conversations out of the first phone screen.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => {
      const room = (id, title) => ({id, title, projectId: 'p', provider: 'gpt', model: 'gpt-test',
        effort: 'low', archived: 1, pinned: 0});
      window.__fake.set({
        projects: [{id: 'p', name: '現用專案', pinned: 0, archived: 0, trashed: 0},
          ...Array.from({length: 4}, (_, i) => ({id: `archived-${i}`, name: `封存專案 ${i + 1}`, archived: 1, trashed: 0})),
          ...Array.from({length: 6}, (_, i) => ({id: `trash-${i}`, name: `回收專案 ${i + 1}`, archived: 0, trashed: 1}))],
        rooms: [room('a', '共同封存一'), room('b', '共同封存二'), room('c', '共同封存三')],
        runs: []
      });
    });
    await page.reload();
    await page.setViewportSize({width: 320, height: 568});
    await openArchived(page, 7);
    const archive = page.getByRole('dialog', {name: '已封存（7）', exact: true});
    for (const [name, pressed] of [['對話（3）', 'true'], ['專案（4）', 'false'], ['回收筒（6）', 'false']]) {
      assert.equal(await archive.getByRole('button', {name, exact: true}).getAttribute('aria-pressed'), pressed);
    }
    assert.equal(await archive.getByRole('button', {name: /^(復原|還原|刪除)專案：/}).count(), 0);
    const firstRoom = archive.getByRole('checkbox', {name: /^選取：共同封存一/});
    const firstRoomBox = await firstRoom.boundingBox();
    assert.ok(firstRoomBox && firstRoomBox.y >= 0 && firstRoomBox.y + firstRoomBox.height <= 568,
      'the first conversation selection is visible without scrolling at 320x568');
    await shot(page, '25-archive-mixed-default');
    await archive.getByLabel('搜尋已封存的對話').fill('共同');
    await firstRoom.check();
    await archive.getByText('找到 3 個，已選 1 個').waitFor();
    assert.equal(await archive.locator('.kp-sheet-foot').count(), 1);
    await archive.getByRole('button', {name: '專案（4）'}).click();
    assert.equal(await archive.getByRole('button', {name: '專案（4）'}).getAttribute('aria-pressed'), 'true');
    assert.equal(await archive.locator('.kp-sheet-foot').count(), 0);
    await archive.getByRole('button', {name: '還原專案：封存專案 1'}).waitFor();
    await archive.getByRole('button', {name: '對話（3）'}).click();
    assert.equal(await archive.getByLabel('搜尋已封存的對話').inputValue(), '共同');
    await archive.getByText('找到 3 個，已選 0 個').waitFor();
    assert.equal(await firstRoom.isChecked(), false);
    await firstRoom.check();
    await archive.getByText('找到 3 個，已選 1 個').waitFor();
    assert.equal(await archive.locator('.kp-sheet-foot').count(), 1);
    await archive.getByRole('button', {name: '回收筒（6）'}).click();
    await archive.getByRole('button', {name: '復原專案：回收專案 1'}).waitFor();
    assert.equal(await archive.locator('.kp-sheet-foot').count(), 0);
    await shot(page, '26-archive-mixed-trash');
    await archive.getByRole('button', {name: '對話（3）'}).click();
    assert.equal(await archive.getByLabel('搜尋已封存的對話').inputValue(), '共同');
    await archive.getByText('找到 3 個，已選 0 個').waitFor();
    assert.equal(await firstRoom.isChecked(), false);
    await archive.getByRole('button', {name: '回收筒（6）'}).click();
    await archive.getByRole('button', {name: '關閉'}).click();
    await page.getByRole('navigation', {name: '專案與對話'}).getByRole('button', {name: '已封存（7）'}).click();
    assert.equal(await archive.getByRole('button', {name: '對話（3）'}).getAttribute('aria-pressed'), 'true');
    assert.equal(await archive.getByRole('button', {name: /^復原專案：/}).count(), 0);
    await firstRoom.waitFor();
    await shot(page, '27-archive-mixed-reopened');
    // Batch cancellation retains the selection; confirmation removes exactly that room in the mixed view.
    await firstRoom.check();
    await archive.getByRole('button', {name: '刪除所選（1）…'}).click();
    const confirm = page.getByRole('dialog', {name: '刪除 1 個對話？', exact: true});
    await confirm.getByRole('button', {name: '取消'}).click();
    assert.equal((await calls(page, 'deleteRooms')).length, 0);
    assert.equal(await firstRoom.isChecked(), true);
    await archive.getByRole('button', {name: '刪除所選（1）…'}).click();
    await confirm.getByRole('button', {name: '確認刪除（1）'}).click();
    const remaining = page.getByRole('dialog', {name: '已封存（6）', exact: true});
    await remaining.getByRole('checkbox', {name: /^選取：共同封存二/}).waitFor();
    assert.deepEqual((await calls(page, 'deleteRooms')).map(call => call.params), [{roomIds: ['a'], confirmed: true}]);
    assert.deepEqual(await page.evaluate(() => window.__fake.state().rooms.map(r => r.id)), ['b', 'c']);
    assert.equal((await calls(page, 'recoverProject')).length, 0);
    assert.equal((await calls(page, 'restoreProject')).length, 0);
    assert.equal((await calls(page, 'deleteProject')).length, 0);
    assert.equal((await calls(page, 'deleteRooms')).length, 1);
    assert.equal((await calls(page, 'deleteRoom')).length, 0);
    assert.equal((await calls(page, 'startRun')).length, 0);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Restoring the last archived project returns to conversations even if the trash is not empty.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => window.__fake.set({
      projects: [{id: 'p', name: '現用專案', archived: 0, trashed: 0},
        {id: 'q', name: '最後封存專案', archived: 1, trashed: 0},
        {id: 't', name: '仍在回收筒', archived: 0, trashed: 1}],
      rooms: [{id: 'a', title: '保留的封存對話', projectId: 'p', provider: 'gpt', model: 'gpt-test',
        effort: 'low', archived: 1, pinned: 0}],
      runs: []
    }));
    await page.reload();
    await openArchived(page, 2);
    const archive = page.getByRole('dialog', {name: /^已封存/});
    await archive.getByRole('button', {name: '專案（1）'}).click();
    await archive.getByRole('button', {name: '還原專案：最後封存專案'}).click();
    await page.getByRole('dialog', {name: '已封存（1）', exact: true}).waitFor();
    await archive.getByRole('checkbox', {name: /^選取：保留的封存對話/}).waitFor();
    assert.equal(await archive.getByRole('button', {name: '對話（1）'}).getAttribute('aria-pressed'), 'true');
    assert.equal(await archive.getByRole('button', {name: '專案（0）'}).getAttribute('aria-pressed'), 'false');
    assert.equal(await archive.getByRole('button', {name: '回收筒（1）'}).getAttribute('aria-pressed'), 'false');
    assert.deepEqual((await calls(page, 'restoreProject')).map(call => call.params), [{projectId: 'q'}]);
    assert.equal((await calls(page, 'recoverProject')).length, 0);
    assert.deepEqual(await page.evaluate(() => window.__fake.state().projects.map(p => [p.id, p.archived, p.trashed])),
      [['p', 0, 0], ['q', 0, 0], ['t', 0, 1]]);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Identical project names remain distinguishable in the new-room selector.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => window.__fake.set({
      projects: [{id: 'p', name: '同名專案', pinned: 0, archived: 0, trashed: 0},
        {id: 'q', name: '同名專案', pinned: 0, archived: 0, trashed: 0}],
      rooms: [{id: 'a', projectId: 'p', title: '現用', provider: 'gpt', model: 'gpt-test', effort: 'low', archived: 0, pinned: 0}],
      runs: []
    }));
    await page.reload();
    await page.getByLabel('訊息').waitFor();
    await page.getByRole('button', {name: '開啟專案與對話'}).click();
    await page.getByRole('navigation', {name: '專案與對話'}).getByRole('button', {name: '新對話', exact: true}).click();
    const sheet = page.getByRole('dialog', {name: '新對話'});
    const select = sheet.getByLabel('專案', {exact: true});
    const options = await select.locator('option').evaluateAll(nodes => nodes.map(node => ({value: node.value, label: node.textContent.trim()})));
    assert.deepEqual(options, [{value: 'p', label: '同名專案，同名第 1 個'}, {value: 'q', label: '同名專案，同名第 2 個'}]);
    await select.selectOption('q');
    assert.equal(await select.inputValue(), 'q');
    await page.evaluate(() => window.__fake.set({projects: [{id: 'p', name: '同名專案'}, {id: 'q', name: '同名專案', archived: 1}]}));
    await select.locator('option[value=""]').waitFor({state: 'attached'});
    assert.equal(await select.inputValue(), '');
    assert.equal(await sheet.getByRole('button', {name: '建立對話'}).isDisabled(), true);
    await page.evaluate(() => window.__fake.set({projects: [{id: 'p', name: '同名專案', trashed: 1}, {id: 'q', name: '同名專案', archived: 1}]}));
    await sheet.waitFor({state: 'detached'});
    assert.equal((await calls(page, 'createRoom')).length, 0);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // Only synthetic audio. The Android bridge is deliberately delayed across a room switch.
  {
    const {context, page, problems} = await openPage();
    await page.evaluate(() => {
      window.__fake.set({projects: [{id:'p', name:'測試'}], rooms:[
        {id:'a',projectId:'p',title:'原對話',provider:'gemini',model:'gemini-test-high',effort:'high'}
      ]});
      window.voiceLog = [];
      window.deliver = (id,type,value) => window.dispatchEvent(new CustomEvent('k-phone-voice',{detail:{id,type,value}}));
      Object.assign(window.KPhone, {
        beginVoice(id,bundled,retry) {
          window.voiceLog.push([bundled,retry]);
          window.deliver(id,'ready','');
        },
        recognize(id,audio) {
          if (!audio.startsWith('UklGR')) throw Error('expected a local WAV');
          window.reply = (type,value) => window.deliver(id,type,value);
        },
        endVoice() {}
      });
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext();
        const dest = ctx.createMediaStreamDestination();
        const tone = ctx.createOscillator();
        tone.connect(dest);
        tone.start();
        window.track = dest.stream.getAudioTracks()[0];
        window.toneContext = ctx;
        return dest.stream;
      };
    });
    const button = name => page.getByRole('button', {name,exact:true});
    const area = page.getByLabel('訊息',{exact:true});
    const record = async () => {
      await page.evaluate(() => { window.reply = null; });
      await button('X-ASR 離線聽寫').click();
      await button('停止聽寫並填入草稿').waitFor();
      await page.waitForTimeout(600);
    };
    const reply = async (value, type='text') => {
      await page.waitForFunction(() => !!window.reply);
      await page.evaluate(([type,value]) => window.reply(type,value), [type,value]);
    };
    await area.waitFor();
    assert.equal(await area.evaluate(el => el.offsetHeight),48);
    await area.fill('第一行\n第二行\n第三行');
    const expanded = await area.evaluate(el=>el.offsetHeight);
    assert.ok(expanded > 48);
    await record();
    await shot(page,'phone-recording');
    await button('取消聽寫').click();
    assert.equal(await page.evaluate(() => window.track.readyState),'ended');
    assert.equal(await area.inputValue(),'第一行\n第二行\n第三行');
    assert.equal(await area.evaluate(el=>el.offsetHeight),expanded);
    await record();
    await page.evaluate(()=>window.dispatchEvent(new Event('k-phone-pause')));
    await page.getByText('已離開手機 K，這次聽寫已取消。').waitFor();
    assert.equal(await page.evaluate(() => window.track.readyState),'ended');
    await button('關閉').click();
    await area.fill('草稿');
    await record();
    await button('停止聽寫並填入草稿').click();
    await reply('手機聽寫');
    assert.equal(await area.inputValue(),'草稿\n手機聽寫');
    await record();
    await button('停止聽寫並送出').click();
    await reply('無法辨識','error');
    await button('手機工具').click();
    assert.equal(await page.getByText(/GPT 訂閱聽寫/).count(),0);
    await page.getByRole('menuitemradio',{name:/Android 離線/}).click();
    await button('X-ASR 離線重新辨識').click();
    await page.getByText('X-ASR 離線 · 辨識中',{exact:true}).waitFor();
    await reply('再試');
    assert.equal(await area.inputValue(),'草稿\n手機聽寫\n再試');
    assert.deepEqual(await page.evaluate(() => window.voiceLog),[[true,false],[true,false],[true,false],[true,false],[true,true]]);
    await button('Android 離線聽寫').waitFor();
    await button('手機工具').click();
    await page.getByRole('menuitemradio',{name:/X-ASR 離線/}).click();
    await record();
    await button('停止聽寫並送出').click();
    await button('開啟專案與對話').click();
    await page.evaluate(()=>window.__fake.set({rooms:[...window.__fake.state().rooms,
      {id:'b',projectId:'p',title:'另一房',provider:'gpt',model:'gpt-test',effort:'low'}]}));
    await page.locator('.kp-room').filter({hasText:'另一房'}).click();
    await area.waitFor();
    await reply('留在原房');
    assert.equal(await area.inputValue(),'');
    assert.equal(await page.evaluate(()=>localStorage.getItem('k-phone-draft:a')),'草稿\n手機聽寫\n再試\n留在原房');
    assert.equal((await calls(page,'startRun')).length,0);
    await area.fill('原稿');
    await record();
    await button('停止聽寫並送出').click();
    await reply('前面〔未辨識〕不要删掉');
    await page.getByText(/請補上或刪除/).waitFor();
    assert.equal(await area.inputValue(),'原稿\n前面〔未辨識〕不要刪掉');
    assert.equal(await button('送出').isDisabled(),true);
    assert.equal((await calls(page,'startRun')).length,0);
    await record();
    assert.equal(await button('停止聽寫並送出').isDisabled(),true);
    await button('取消聽寫').click();
    await area.fill('請');
    await record();
    await button('停止聽寫並送出').click();
    await reply('打開手機');
    await page.waitForFunction(()=>window.__fake.state().runs.length===1);
    assert.deepEqual((await calls(page,'startRun')).map(({params:p})=>[p.roomId,p.text]),[['b','請\n打開手機']]);
    assert.deepEqual(problems,[]);
    await context.close();
  }

  // Work location is available even before the first room. Only an explicit switch may open the remote page.
  {
    const {context, page, problems} = await openPage();
    assert.equal(await page.title(), 'K 執行中樞');
    const location = page.getByRole('dialog', {name: '工作位置', exact: true});
    const remote = location.getByRole('button', {name: /電腦/});
    const switches = () => page.evaluate(() => window.__fake.state().openComputer);
    const back = () => page.evaluate(() => window.KPhoneUI.back());
    await locationButton(page).click();
    await location.getByText(/在這支手機上工作/).waitFor();
    await location.getByText(/連到電腦上的 K/).waitFor();
    await location.getByText(/允許通知後，在手機模式也能收到電腦 K 的通知。/).waitFor();
    assert.equal(await back(), true);
    await location.waitFor({state: 'detached'});
    assert.equal(await switches(), 0);
    const title = '週末的拍攝清單'.repeat(10), project = '海島筆記'.repeat(12);
    await page.evaluate(({title, project}) => window.__fake.set({
      projects: [{id: 'p', name: project}],
      rooms: [{id: 'r', projectId: 'p', title, provider: 'gpt', model: 'gpt-test', effort: 'xhigh'}]
    }), {title, project});
    await page.getByLabel('訊息').fill('這份草稿還沒送出');
    assert.equal(await settingButton(page).getAttribute('aria-label'), ['對話設定', title, 'GPT-Test · 極高', project].join('，'));
    assert.equal(await page.locator('.kp-composer').getByRole('button').count(), 3);
    for (const [width, height] of [[320, 480], [393, 480], [411, 820]]) {
      await page.setViewportSize({width, height});
      assert.equal(await headerSetting(page), 'GPT-Test · 極高');
      assert.match(await locationButton(page).innerText(), /手機/);
      assert.match(await locationButton(page).getAttribute('aria-label'), /手機/);
      for (const button of [settingButton(page), locationButton(page), page.getByRole('button', {name: '開啟專案與對話'}),
        page.getByRole('button', {name: '手機工具'}), page.getByRole('button', {name: 'X-ASR 離線聽寫'}), page.getByRole('button', {name: '送出'})]) {
        assert.equal(await button.evaluate(el => {
          const r = el.getBoundingClientRect();
          return r.height >= 48 && r.width >= 48 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight &&
            el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        }), true, `unobstructed 48px control at ${width}x${height}: ${button}`);
      }
      const size = await page.evaluate(() => ({
        messages: document.querySelector('.kp-messages').clientHeight,
        overflow: document.documentElement.scrollWidth - innerWidth,
        composer: document.querySelector('.kp-composer').clientHeight
      }));
      assert.ok(size.messages >= height - 128 && size.overflow <= 0 && size.composer <= 56, JSON.stringify(size));
      await shot(page, `17-header-${width}x${height}`);
    }
    await settingButton(page).click();
    await settings(page).getByText(title, {exact: true}).waitFor();
    await settings(page).getByText(project, {exact: true}).waitFor();
    await settings(page).getByLabel('推理程度', {exact: true}).selectOption('medium');
    await settings(page).getByRole('button', {name: /管理對話/}).click();
    const manage = page.getByRole('dialog', {name: title});
    await manage.getByRole('button', {name: '封存對話'}).waitFor();
    for (const [action, label] of [['重新命名', '重新命名對話'], ['模型與推理程度…', '模型與推理程度']]) {
      await manage.getByRole('button', {name: action}).click();
      await page.getByRole('dialog', {name: label, exact: true}).getByRole('button', {name: '取消'}).click();
      await manage.waitFor();
    }
    assert.equal(await back(), true);
    await settings(page).waitFor();
    assert.equal(await settings(page).getByLabel('推理程度', {exact: true}).inputValue(), 'medium');
    assert.equal(await back(), true);
    assert.equal(await headerSetting(page), 'GPT-Test · 極高');
    await locationButton(page).click();
    await shot(page, '18-location');
    await remote.click();
    await location.waitFor({state: 'detached'});
    assert.equal(await switches(), 1);
    assert.equal(await page.getByLabel('訊息').inputValue(), '這份草稿還沒送出');
    assert.equal((await calls(page, 'startRun')).length, 0);
    assert.equal((await calls(page, 'updateRoom')).length, 0);
    await settingButton(page).click();
    await settings(page).getByLabel('推理程度', {exact: true}).selectOption('medium');
    await settings(page).getByRole('button', {name: /管理對話/}).click();
    await manage.getByRole('button', {name: '釘選', exact: true}).click();
    assert.equal(await settings(page).getByLabel('推理程度', {exact: true}).inputValue(), 'medium');
    await settings(page).getByRole('button', {name: /管理對話/}).click();
    await manage.getByRole('button', {name: '重新命名'}).click();
    await page.getByLabel('對話名稱').fill('新的房名');
    await page.getByRole('button', {name: '儲存', exact: true}).click();
    await settings(page).getByText('新的房名', {exact: true}).waitFor();
    assert.equal(await settings(page).getByLabel('推理程度', {exact: true}).inputValue(), 'medium');
    assert.deepEqual((await calls(page, 'updateRoom')).map(c => c.params), [{roomId: 'r', pinned: true}, {roomId: 'r', title: '新的房名'}]);
    assert.deepEqual(problems, []);
    await context.close();
  }

  // 2d. Model and effort: only what the phone returned, in Chinese; a new room may be made before that is read.
  {
    const {context, page, problems} = await openPage({core: 'unchecked'});
    const form = page.getByRole('dialog', {name: '新對話', exact: true});
    const sheet = settings(page);
    const model = scope => scope.getByLabel('模型', {exact: true}), effort = scope => scope.getByLabel('推理程度', {exact: true});
    const options = locator => locator.locator('option').allInnerTexts();
    const last = async method => (await calls(page, method)).at(-1)?.params;
    const send = async text => {
      await page.getByLabel('訊息').fill(text);
      await page.getByRole('button', {name: '送出'}).click();
      await page.locator('.kp-user', {hasText: text}).waitFor();
      const {params} = (await calls(page, 'startRun')).at(-1);
      await page.evaluate(() => window.__fake.finish('completed', '好。'));
      await page.getByRole('button', {name: '送出'}).waitFor();
      return [params.model, params.effort];
    };
    await page.evaluate(() => window.__fake.set({projects: [{id: 'p', name: '甲專案'}, {id: 'q', name: '乙專案'}]}));
    await page.getByRole('button', {name: '新對話'}).click();
    // Unread: nothing to pick, but the room can be made. The reading is asked for once per tap.
    assert.equal(await model(form).isDisabled(), true);
    assert.deepEqual(await options(model(form)), ['尚未讀取型號']);
    await form.getByRole('button', {name: '讀取型號'}).click();
    assert.deepEqual((await calls(page, 'refreshCore')).map(c => c.params), [{provider: 'gemini'}]);
    await form.getByLabel('專案').selectOption('p');
    await form.getByLabel('對話名稱').fill('先開空房');
    await form.getByRole('button', {name: '建立對話'}).click();
    await form.waitFor({state: 'detached'});
    assert.deepEqual(await last('createRoom'), {projectId: 'p', title: '先開空房', provider: 'gemini'});
    await page.getByLabel('訊息').fill('還不能送');
    assert.equal(await page.getByRole('button', {name: '送出'}).isDisabled(), true);
    await page.getByRole('button', {name: '讀取型號'}).waitFor();
    await page.evaluate(() => { window.__fake.core('gemini', {status: 'ready'}); window.__fake.core('gpt', {status: 'ready'}); });

    // Gemini: one entry per model, its real efforts only; the full native ID is what is saved and sent.
    await settingButton(page).click();
    await sheet.getByText('建立後不能更換').waitFor();
    await model(sheet).locator('option[value="gemini-test"]').waitFor({state: 'attached'});
    assert.deepEqual(await options(model(sheet)), ['選擇模型', 'Gemini Test', 'Gemini Only']);
    assert.equal(await sheet.getByRole('button', {name: '套用'}).isDisabled(), true);
    await model(sheet).selectOption('gemini-test');
    assert.deepEqual(await options(effort(sheet)), ['低', '高']);
    await effort(sheet).selectOption('low');
    await model(sheet).selectOption('gemini-only');
    assert.deepEqual(await options(effort(sheet)), ['中']);
    assert.equal((await calls(page, 'updateRoom')).length, 0, 'nothing is saved before 套用');
    await model(sheet).selectOption('gemini-test');
    await effort(sheet).selectOption('low');
    for (const [width, height] of [[320, 568], [360, 300], [393, 740]]) {
      await page.setViewportSize({width, height});
      const apply = await sheet.getByRole('button', {name: '套用'}).evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.bottom <= window.innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      });
      assert.equal(apply, true, `套用 stays in view at ${width}x${height}`);
      assert.equal(await effort(sheet).evaluate(el =>
        el.getBoundingClientRect().bottom <= el.closest('form').querySelector('.kp-sheet-actions').getBoundingClientRect().top
      ), true, `推理程度 stays above 套用 at ${width}x${height}`);
      await shot(page, `15-setting-${width}x${height}`);
    }
    await sheet.getByRole('button', {name: '套用'}).click();
    await sheet.waitFor({state: 'detached'});
    assert.equal((await last('updateRoom')).model, 'gemini-test-low');
    assert.equal((await last('updateRoom')).effort, '');
    assert.equal(await headerSetting(page), 'Gemini Test · 低');
    assert.deepEqual(await send('用低'), ['gemini-test-low', '']);

    // GPT in a new room: model and effort go with createRoom, then with every message.
    await page.getByRole('button', {name: '開啟專案與對話'}).click();
    await page.getByRole('button', {name: '在 乙專案 新增對話'}).click();
    assert.equal(await form.getByLabel('專案').inputValue(), 'q');
    assert.equal(await model(form).inputValue(), 'gemini-test', 'starts from the open room with the same provider');
    await page.evaluate(() => window.__fake.core('gemini', {status: 'unchecked'}));
    await form.getByText(/目前無法確認選取/).waitFor();
    assert.equal(await form.getByRole('button', {name: '建立對話'}).isDisabled(), true);
    assert.equal(await model(form).inputValue(), 'gemini-test');
    assert.equal(await effort(form).inputValue(), 'low');
    await page.evaluate(() => window.__fake.core('gemini', {status: 'ready'}));
    await form.getByText(/目前無法確認選取/).waitFor({state: 'detached'});
    await form.getByRole('button', {name: 'GPT', exact: true}).click();
    assert.deepEqual(await options(model(form)), ['建立後再選', 'GPT-Test', 'GPT-Plain']);
    await model(form).selectOption('gpt-test');
    assert.deepEqual(await options(effort(form)), ['模型預設', '低', '中', '高', '極高']);
    await effort(form).selectOption('xhigh');
    await page.evaluate(() => window.__fake.core('gpt', {status: 'unchecked'}));
    await form.getByText(/目前無法確認選取/).waitFor();
    assert.equal(await form.getByRole('button', {name: '建立對話'}).isDisabled(), true);
    assert.equal(await effort(form).inputValue(), 'xhigh');
    await page.evaluate(() => window.__fake.core('gpt', {status: 'ready'}));
    await form.getByText(/目前無法確認選取/).waitFor({state: 'detached'});
    for (const [width, height] of [[320, 568], [384, 696], [393, 740]]) {
      await page.setViewportSize({width, height});
      for (const picker of [model(form), effort(form)]) {
        const clear = await picker.evaluate(el => {
          const r = el.getBoundingClientRect();
          const actions = el.closest('form').querySelector('.kp-sheet-actions').getBoundingClientRect();
          return r.bottom <= actions.top && document.elementFromPoint(r.left + 8, r.bottom - 4) === el;
        });
        assert.equal(clear, true, `room actions cover the picker at ${width}x${height}`);
      }
    }
    await shot(page, '16-new-room');
    await form.getByRole('button', {name: '建立對話'}).click();
    await form.waitFor({state: 'detached'});
    const created = await last('createRoom');
    assert.deepEqual([created.projectId, created.provider, created.model, created.effort], ['q', 'gpt', 'gpt-test', 'xhigh']);
    await page.getByLabel('訊息').fill('鍵盤開啟時的長草稿\n'.repeat(16));
    for (const [width, height] of [[360, 300], [740, 240], [320, 240], [393, 740]]) {
      await page.setViewportSize({width, height});
      for (const button of [settingButton(page), page.getByRole('button', {name: '送出'})]) {
        assert.equal(await button.evaluate(el => {
          const r = el.getBoundingClientRect();
          return r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        }), true, `long draft at ${width}x${height}`);
      }
    }
    assert.deepEqual(await send('用極高'), ['gpt-test', 'xhigh']);
    await chooseSetting(page, 'gpt-test', 'medium');
    assert.deepEqual(await send('改用中'), ['gpt-test', 'medium']);
    await chooseSetting(page, 'gpt-plain');
    assert.equal(await headerSetting(page), 'GPT-Plain · 模型預設');
    assert.deepEqual(await send('換模型'), ['gpt-plain', '']);

    // After a restart nothing is read yet: the room goes on with its own setting. A refusal is shown in the sheet.
    await page.evaluate(() => window.__fake.core('gpt', {status: 'unchecked', detail: ''}));
    await page.reload();
    assert.deepEqual(await send('重開續聊'), ['gpt-plain', '']);
    await settingButton(page).click();
    await sheet.waitFor();
    assert.deepEqual(await options(model(sheet)), ['GPT-Plain']);
    assert.equal(await model(sheet).isDisabled(), true);
    // Dropped from the catalog: still selected and named as missing, never swapped for another model.
    await page.evaluate(() => window.__fake.core('gpt', {status: 'ready', models: ['gpt-test']}));
    await sheet.getByLabel('模型', {exact: true}).locator('option', {hasText: '（目前目錄沒有）'}).waitFor({state: 'attached'});
    assert.equal(await model(sheet).inputValue(), 'gpt-plain');
    await model(sheet).selectOption('gpt-test');
    await page.evaluate(() => window.__fake.set({throwNextManage: 'lost'}));
    await sheet.getByRole('button', {name: '套用'}).click();
    await sheet.getByRole('alert').waitFor();
    assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
    assert.equal(await headerSetting(page), 'GPT-Plain · 模型預設');
    assert.deepEqual(problems, []);
    await context.close();
  }

  // 3. Ready core: send, stop stays visible with a draft, stop targets this room's run only.
  const {context, page, problems} = await openPage({core: 'ready'});
  await page.getByRole('button', {name: '新增專案'}).click();
  await page.getByLabel('專案名稱').fill('A 專案');
  await page.getByRole('button', {name: '建立'}).click();
  await page
    .locator('.kp-title')
    .getByText(/^新對話 /)
    .waitFor();
  const roomA = await page.evaluate(() => window.__fake.state().rooms[0].id);
  await page.getByLabel('訊息').fill('列出今天的工作');
  assert.equal(await page.getByRole('button',{name:'送出'}).isDisabled(), true);
  await page.getByRole('button', {name: '選擇模型', exact: true}).waitFor();
  await chooseSetting(page, 'gemini-test', 'high');
  assert.deepEqual((await calls(page, 'updateRoom')).map(c => c.params), [{roomId: roomA, model: 'gemini-test-high', effort: ''}]);
  await page.getByRole('button', {name: '送出'}).click();
  await page.locator('.kp-user', {hasText: '列出今天的工作'}).waitFor();
  const [firstStart] = await calls(page, 'startRun');
  assert.equal(firstStart.params.roomId, roomA);
  assert.equal(firstStart.params.kind, 'message');
  assert.equal(firstStart.params.model, 'gemini-test-high');
  assert.equal(firstStart.params.effort, '', 'the Gemini effort is part of the model ID');
  assert.equal(typeof firstStart.params.requestId, 'string');
  assert.equal(await page.getByLabel('訊息').inputValue(), '');
  await page.getByLabel('訊息').fill('下一步草稿');
  await page.getByRole('button', {name: '停止這項工作'}).waitFor();
  assert.equal(await page.getByRole('button', {name: '送出'}).count(), 0);
  await page.evaluate(() => {
    const run = window.__fake.state().runs.at(-1);
    run.output =
      '## 今日\n\n- 第一項\n- 第二項\n\n```\ncode line that is quite long and should scroll inside the block only\n```';
    window.__fake.set({});
  });
  await page.locator('.kp-reply h2', {hasText: '今日'}).waitFor();
  await shot(page, '04-running-with-draft');
  // Capture writes inside this page only. Never read or replace the host clipboard.
  await page.evaluate(() => {
    window.__copies = [];
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async text => window.__copies.push(text)}});
  });
  const mine = page.getByRole('button', {name: '複製我的發言'});
  const reply = page.getByRole('button', {name: '複製 AI 回覆'});
  await mine.click();
  await mine.getByText('已複製').waitFor();
  await reply.click();
  await reply.getByText('已複製').waitFor();
  assert.deepEqual(await page.evaluate(() => window.__copies),
    ['列出今天的工作', await page.evaluate(() => window.__fake.state().runs.at(-1).output)]);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('denied'); }; });
  await reply.click();
  await reply.getByText('複製失敗，請重試').waitFor();
  assert.equal(await page.getByLabel('訊息').inputValue(), '下一步草稿');
  await locationButton(page).click();
  await page.getByRole('dialog', {name: '工作位置'}).getByRole('button', {name: /電腦/}).click();
  assert.equal(await page.evaluate(() => window.__fake.state().openComputer), 1);
  assert.equal((await calls(page, 'startRun')).length, 1);
  assert.equal((await calls(page, 'stopRun')).length, 0);
  assert.equal(await page.getByLabel('訊息').inputValue(), '下一步草稿');
  await page.getByRole('button', {name: '停止這項工作'}).click();
  const [stopCall] = await calls(page, 'stopRun');
  assert.deepEqual(stopCall.params, {
    roomId: roomA,
    runId: await page.evaluate(() => window.__fake.state().runs.at(-1).id)
  });
  await page.getByRole('button', {name: '停止中'}).waitFor();
  assert.equal(await page.getByRole('button', {name: '停止中'}).isDisabled(), true);
  await page.evaluate(() => window.__fake.finish('stopped'));
  await page.locator('.kp-status', {hasText: '已停止'}).waitFor();
  assert.equal(await page.getByLabel('訊息').inputValue(), '下一步草稿');

  // 4. Even a manual reconciliation or refresh must only read the original request.
  await page.evaluate(() => window.__fake.set({throwNextStart: 'lost'}));
  await page.getByRole('button', {name: '送出'}).click();
  await page.getByText('送出結果未確認；沒有自動重送。').waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('k-phone-changed')));
  await page.waitForTimeout(400);
  let starts = await calls(page, 'startRun');
  assert.equal(starts.length, 2, 'no automatic resend after an unknown result');
  assert.equal(await page.getByRole('button', {name: '送出'}).isDisabled(), true);
  // The pending send and the draft survive a reload of the page.
  await page.reload();
  await page.getByText('送出結果未確認；沒有自動重送。').waitFor();
  assert.equal(await page.getByLabel('訊息').inputValue(), '下一步草稿');
  await shot(page, '05-unconfirmed');
  await page.getByRole('button', {name:'核對原要求'}).click();
  assert.equal((await calls(page,'startRun')).length, 2, 'reconciliation only reads');
  // The pending receipt then appears, as it would when Android recovers the stored turn.
  await page.evaluate(q => {
    const state = window.__fake.state();
    state.runs.push({...q, id:'late-receipt', status:'running', canStop:true});
    window.__fake.set({});
  }, starts[1].params);
  await page.locator('.kp-user', {hasText:'下一步草稿'}).waitFor();
  assert.equal(await page.getByText('送出結果未確認；沒有自動重送。').count(), 0);
  assert.equal(await page.getByLabel('訊息').inputValue(), '');
  await page.evaluate(() => window.__fake.finish('completed', '完成。'));
  await page.getByText('完成。').waitFor();

  // 5. Accepted but the reply was lost: the next snapshot settles it without a resend.
  await page.evaluate(() => window.__fake.set({throwNextStart: 'accepted'}));
  await page.getByLabel('訊息').fill('第三則');
  await page.getByRole('button', {name: '送出'}).click();
  await page.locator('.kp-user', {hasText: '第三則'}).waitFor();
  await page.waitForFunction(() => !document.body.innerText.includes('送出結果未確認'));
  assert.equal((await calls(page, 'startRun')).length, 3);
  assert.equal(await page.getByLabel('訊息').inputValue(), '');
  await page.evaluate(() => window.__fake.finish('completed', '好。'));

  // 5b. The backend lost a receipt but still owns the original process (unknown, canStop): the stop button stays,
  // nothing is treated as finished and sending stays off.
  const lastRun = () => page.evaluate(() => window.__fake.state().runs.at(-1).id);
  const patchLast = patch =>
    page.evaluate(value => {
      Object.assign(window.__fake.state().runs.at(-1), value);
      window.__fake.set({});
    }, patch);
  await page.getByLabel('訊息').fill('第四則');
  await page.getByRole('button', {name: '送出'}).click();
  await page.locator('.kp-user', {hasText: '第四則'}).waitFor();
  await patchLast({
    status: 'unknown',
    canStop: true,
    held: true,
    error: '等待手機原生核心回覆逾時。 原有工作結果待確認。'
  });
  await page.getByText('狀態未知：等待手機原生核心回覆逾時。 原有工作結果待確認。（原工作仍可停止）').waitFor();
  const stopUnknown = page.getByRole('button', {name: '停止這項工作'});
  assert.equal(await stopUnknown.isDisabled(), false);
  await page.getByLabel('訊息').fill('第五則草稿');
  assert.equal(await page.getByRole('button', {name: '送出'}).count(), 0, 'unknown with canStop still holds the room');
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  assert.equal(await page.locator('.kp-room.kp-selected .kp-busy').innerText(), '待確認');
  assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
  await page.locator('.kp-sidebar').waitFor({state: 'detached'});
  await shot(page, '05b-unknown-can-stop');
  await stopUnknown.click();
  assert.deepEqual((await calls(page, 'stopRun')).at(-1).params, {roomId: roomA, runId: await lastRun()});
  await page.getByRole('button', {name: '停止中'}).waitFor();
  assert.equal(await page.getByRole('button', {name: '停止中'}).isDisabled(), true);

  // A missing Termux receipt stays held even when the app cannot signal the old job after reopening.
  await patchLast({status:'unknown', canStop:false, awaitingTermux:true, error:'停止結果未確認。'});
  await page.getByText('狀態未知：停止結果未確認。', {exact:true}).waitFor();
  const startsBefore = (await calls(page, 'startRun')).length;
  await page.reload();
  await page.getByRole('button', {name:'目前無法停止'}).waitFor();
  assert.equal(await page.getByRole('button', {name:'送出'}).count(), 0);
  assert.equal((await calls(page,'startRun')).length, startsBefore);
  assert.equal(await page.getByLabel('訊息').inputValue(), '第五則草稿');
  await shot(page, '05c-unknown-held');
  await patchLast({status:'completed', canStop:false, held:false, awaitingTermux:false, output:'晚到的結果。', error:''});
  await page.getByText('晚到的結果。').waitFor();

  // 6. Rooms keep their own drafts; switching rooms sends nothing.
  await page.getByLabel('訊息').fill('A 的草稿');
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await shot(page, '06-sidebar');
  assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
  await page.locator('.kp-sidebar').waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => window.KPhoneUI.back()), false);
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await page.getByRole('button', {name: '在 A 專案 新增對話'}).click();
  await page.getByRole('button', {name: 'GPT', exact: true}).click();
  await page.getByRole('button',{name:'建立對話'}).click();
  await page.waitForFunction(() => window.__fake.state().rooms.length === 2);
  await chooseSetting(page, 'gpt-test');
  await page.getByLabel('訊息').fill('另一個核心');
  await page.getByRole('button',{name:'送出'}).click();
  await page.getByText('另一個核心',{exact:true}).waitFor();
  assert.equal((await calls(page,'startRun')).at(-1).params.model,'gpt-test');
  assert.equal((await calls(page,'startRun')).at(-1).params.effort,'','no effort chosen: the model default');
  await page.evaluate(() => window.__fake.finish('completed','GPT 回覆。'));
  await page.getByText('GPT 回覆。',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('訊息').inputValue(), '');
  const before = (await page.evaluate(() => window.__fake.state().calls)).filter(c => c.method !== 'snapshot').length;
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await page.locator('.kp-room').first().click();
  assert.equal(await page.getByLabel('訊息').inputValue(), 'A 的草稿');
  const after = (await page.evaluate(() => window.__fake.state().calls)).filter(c => c.method !== 'snapshot').length;
  assert.equal(after, before, 'switching rooms only reads');

  // 6b. The ordinary stop timed out and the app still owns the process (canForceStop): a separate, explicit
  // force entry with a second confirmation that defaults to cancel. Only a confirmation calls forceStopRun.
  const forceCalls = () => calls(page, 'forceStopRun');
  const forceEntry = page.getByRole('button', {name: '強制結束…'});
  const confirmDialog = page.getByRole('alertdialog', {name: '強制結束這項工作？'});
  await page.getByRole('button', {name: '送出'}).click();
  await page.locator('.kp-user', {hasText: 'A 的草稿'}).waitFor();
  await page.getByRole('button', {name: '停止這項工作'}).click();
  await page.getByRole('button', {name: '停止中'}).waitFor();
  const stuckRun = await lastRun();
  await patchLast({
    status: 'unknown',
    canStop: false,
    canForceStop: true,
    held: true,
    owned: true,
    error: '等待手機原生核心回覆逾時。'
  });
  await page.getByText('這項工作無法正常停止，App 仍持有它的程序。').waitFor();
  assert.equal(await page.getByRole('button', {name: '目前無法停止'}).isDisabled(), true);
  assert.equal(await page.getByRole('button', {name: '送出'}).count(), 0, 'the owned process still holds the room');
  await shot(page, '06b-force-entry');
  // Switching rooms sends nothing and the entry belongs to room A only.
  const switchBefore = (await page.evaluate(() => window.__fake.state().calls)).filter(
    c => c.method !== 'snapshot'
  ).length;
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await page.locator('.kp-room').nth(1).click();
  await page.getByRole('button', {name: '送出'}).waitFor();
  assert.equal(await forceEntry.count(), 0);
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await page.locator('.kp-room').first().click();
  await forceEntry.waitFor();
  const switchAfter = (await page.evaluate(() => window.__fake.state().calls)).filter(
    c => c.method !== 'snapshot'
  ).length;
  assert.equal(switchAfter, switchBefore, 'switching rooms neither stops nor force-stops');
  // Every way out of the dialog except 強制結束 sends nothing: 取消, back, a tap outside, Enter on the default.
  const cancelFocused = () => page.waitForFunction(() => document.activeElement?.textContent === '取消');
  await forceEntry.click();
  await confirmDialog.waitFor();
  await cancelFocused();
  await shot(page, '06c-force-confirm');
  await confirmDialog.getByRole('button', {name: '取消'}).click();
  await confirmDialog.waitFor({state: 'detached'});
  await forceEntry.click();
  assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
  await confirmDialog.waitFor({state: 'detached'});
  await forceEntry.click();
  await page.mouse.click(6, 6);
  await confirmDialog.waitFor({state: 'detached'});
  await forceEntry.click();
  await cancelFocused();
  await page.keyboard.press('Enter');
  await confirmDialog.waitFor({state: 'detached'});
  // The run stops needing it while the dialog is open: only 關閉 is left.
  await forceEntry.click();
  await patchLast({canForceStop: false});
  await confirmDialog.getByText('這項工作的狀態已改變，目前不需要或無法強制結束。').waitFor();
  assert.equal(await confirmDialog.getByRole('button', {name: '強制結束', exact: true}).count(), 0);
  await confirmDialog.getByRole('button', {name: '關閉'}).click();
  assert.equal((await forceCalls()).length, 0, 'nothing but a confirmation sends forceStopRun');
  // Confirmed, but the reply is lost: say so, claim nothing and do not resend.
  await patchLast({canForceStop: true});
  await page.evaluate(() => window.__fake.set({throwNextForce: true}));
  await forceEntry.click();
  await confirmDialog.getByRole('button', {name: '強制結束', exact: true}).click();
  await page.getByText('強制結束要求的結果未確認；沒有自動重送，請看工作狀態。').waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('k-phone-changed')));
  await page.waitForTimeout(400);
  assert.equal((await forceCalls()).length, 1, 'an unknown force-stop reply is not retried');
  assert.equal(await page.locator('.kp-status').last().innerText(), '狀態未知：等待手機原生核心回覆逾時。');
  // A fresh confirmation by the person is the only way to try again; it targets this room's run only.
  await forceEntry.click();
  await confirmDialog.getByRole('button', {name: '強制結束', exact: true}).click();
  assert.deepEqual((await forceCalls()).at(-1).params, {roomId: roomA, runId: stuckRun, confirmed: true});
  await forceEntry.waitFor({state: 'detached'});
  assert.equal(await page.getByText('強制結束要求的結果未確認').count(), 0);
  assert.doesNotMatch(await page.locator('.kp-status').last().innerText(), /已停止/, 'a sent force-stop is not a stop');
  assert.equal(await page.getByRole('button', {name: '送出'}).count(), 0, 'a live forced process still occupies the room');
  // The killed process is reaped; the backend reports the outcome as unknown and the room is free again.
  await patchLast({held: false, owned: false, error: '已結束這次工作持有的手機核心程序，原生回合的執行結果未確認。'});
  await page.getByText('狀態未知：已結束這次工作持有的手機核心程序，原生回合的執行結果未確認。').waitFor();
  await page.getByRole('button', {name: '送出'}).waitFor();
  assert.equal((await forceCalls()).length, 2);

  // 7. Status panel: honest limits, closes with back.
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await page.getByRole('button', {name: '手機端狀態與權限'}).click();
  await page.getByRole('button',{name:'開啟無障礙設定'}).click();
  assert.equal(await page.evaluate(() => window.__fake.state().openAccessibility),1);
  await page.evaluate(() => window.__fake.set({screenTools:true}));
  await page.getByText(/已連接。.*一般 App.*視窗截圖.*銀行/).waitFor();
  await page.getByText(/進階指令由你逐次核准.*刪除檔案、連網/).waitFor();
  await page.getByText(/每則訊息須在「＋」允許手機畫面工具/).waitFor();
  assert.equal(await page.getByRole('button',{name:'開啟無障礙設定'}).count(),0);
  await shot(page, '07-status');
  assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
  await page.locator('.kp-sheet').waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => window.KPhoneUI.back()), true);
  await page.locator('.kp-sidebar').waitFor({state: 'detached'});

  // 7b. Project files, opened from a room while its work is running: list, raw text, import and save-as.
  await page.getByLabel('訊息').fill('檔案期間的工作');
  await page.getByRole('button', {name: '送出'}).click();
  await page.getByRole('button', {name: '停止這項工作'}).waitFor();
  await page.getByLabel('訊息').fill('檔案期間的草稿');
  const raw = '# 標題\n<img src="https://example.invalid/x.png" onerror="window.__fileRan=1">\n<script>window.__fileRan=1</script>\n![圖](https://example.invalid/y.png)\n' + '長'.repeat(300) + '\n第二行\n'.repeat(80);
  const projectA = await page.evaluate(text => {
    const state = window.__fake.state();
    const id = state.projects[0].id;
    state.projects.push({id: 'other', name: 'B 專案'});
    state.rooms.push({id: 'room-b', projectId: 'other', title: 'B 房', provider: 'gpt', model: 'gpt-test'});
    window.__fake.set({files: {[id]: {'成果.md': text, ['很長的檔名'.repeat(12) + '.csv']: 'a,b\n1,2\n'}, other: {'只在B.txt': 'B 的內容'}}});
    return id;
  }, raw);
  const pickers = () => page.evaluate(() => window.__fake.state().pickers);
  const effects = () => page.evaluate(() => window.__fake.state().calls.filter(c => !['snapshot', 'listProjectFiles', 'readProjectFile'].includes(c.method)).length);
  const back = () => page.evaluate(() => window.KPhoneUI.back());
  const effectsBefore = await effects();
  const files = page.getByRole('dialog', {name: '專案檔案'});
  const openFiles = async () => {
    await page.getByRole('button', {name: '手機工具'}).click();
    await page.getByRole('menuitem', {name: '專案檔案'}).click();
    await files.waitFor();
  };
  const fits = async () => {
    const box = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      sheet: document.querySelector('.kp-files').scrollWidth - document.querySelector('.kp-files').clientWidth,
      bottom: document.querySelector('.kp-file-actions').getBoundingClientRect().bottom - window.innerHeight
    }));
    assert.equal(box.overflow <= 0 && box.sheet <= 0 && box.bottom <= 0, true, JSON.stringify(box));
  };
  await openFiles();
  await files.getByRole('button', {name: /成果\.md/}).waitFor();
  assert.equal(await files.getByText('只在B.txt').count(), 0, 'only this project');
  await files.getByText('僅複製到這個手機專案，匯入時不會自動上傳。每則訊息須在「＋」允許專案文字檔，AI 才能讀取或新建。').waitFor();
  await files.getByText('支援 UTF-8 的 .txt、.md、.csv、.json，每檔最多 32 KiB，同名檔不覆蓋。').waitFor();
  await fits();
  await shot(page, '08-files-list');
  // A click made by script is not a tap: it opens no picker.
  const scriptClick = name => files.getByRole('button', {name}).evaluate(el => el.click());
  await scriptClick('從手機匯入檔案');
  assert.deepEqual(await pickers(), []);
  // Import only opens the picker: no file and no claim until the app reports a change.
  await files.getByRole('button', {name: '從手機匯入檔案'}).click();
  assert.deepEqual(await pickers(), [['import', projectA]]);
  assert.equal(await files.locator('.kp-file').count(), 2);
  await page.evaluate(id => {
    window.__fake.state().files[id]['匯入.json'] = '{}';
    window.__fake.set({});
  }, projectA);
  await files.getByRole('button', {name: /匯入\.json/}).waitFor();
  // One change reads the list once; reading does not feed itself.
  const lists = async () => (await calls(page, 'listProjectFiles')).length;
  const listsBefore = await lists();
  await page.evaluate(() => window.dispatchEvent(new Event('k-phone-changed')));
  await page.waitForTimeout(900);
  assert.equal(await lists(), listsBefore + 1, 'one change, one re-read');
  // A failed re-read says so and keeps the list.
  await page.evaluate(() => window.__fake.set({failFiles: '專案資料夾暫時無法讀取。'}));
  await files.getByText('無法讀取檔案清單：專案資料夾暫時無法讀取。').waitFor();
  assert.equal(await files.locator('.kp-file').count(), 3);
  await page.evaluate(() => window.__fake.set({failFiles: null}));
  await files.getByRole('alert').waitFor({state: 'detached'});
  // Low screens (split screen, landscape): the list, the notes and the text all scroll into view by a real
  // wheel, and the title row and the action button stay tappable at both ends.
  const seen = locator => locator.evaluate(el => {
    // The part of the element between the title row and the action button.
    const r = el.getBoundingClientRect();
    const top = Math.max(r.top, document.querySelector('.kp-files .kp-sheet-head').getBoundingClientRect().bottom);
    const bottom = Math.min(r.bottom, document.querySelector('.kp-file-actions').getBoundingClientRect().top);
    return {visible: Math.round(bottom - top), height: Math.round(r.height)};
  });
  const tappable = locator => locator.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });
  const wheel = async distance => {
    const {width, height} = page.viewportSize();
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, distance);
    await page.waitForTimeout(150);
  };
  const lowEnd = async (action, last, size) => {
    for (const distance of [-99999, 99999]) {
      await wheel(distance);
      for (const name of [action, '關閉專案檔案']) assert.equal(await tappable(files.getByRole('button', {name})), true, `${size} ${name}`);
      await fits();
    }
    const end = await seen(last);
    assert.equal(end.visible, end.height, `${size}: the last line scrolls into view`);
  };
  for (const [width, height] of [[360, 300], [320, 300], [740, 240]]) {
    const size = `${width}x${height}`;
    await page.setViewportSize({width, height});
    const first = files.getByRole('button', {name: /成果\.md/});
    const row = await seen(first);
    assert.equal(row.visible, row.height, `${size}: the first file is in view without scrolling`);
    await shot(page, `08-files-list-${size}`);
    await lowEnd('從手機匯入檔案', files.locator('.kp-file-note p').last(), size);
    await files.getByRole('button', {name: '從手機匯入檔案'}).click();
    assert.deepEqual((await pickers()).at(-1), ['import', projectA]);
    await wheel(-99999);
    // Opened from a scrolled list, the text still starts at its first line.
    await wheel(40);
    await first.click();
    const text = files.locator('.kp-file-text');
    await text.waitFor();
    assert.equal(await files.evaluate(el => el.scrollTop), 0, `${size}: the text opens at its start`);
    assert.equal((await seen(text)).visible >= 100, true, `${size}: ${JSON.stringify(await seen(text))}`);
    await shot(page, `09-file-preview-${size}`);
    await lowEnd('另存到手機…', files.locator('.kp-file-note p'), size);
    const count = (await pickers()).length;
    await scriptClick('另存到手機…');
    assert.equal((await pickers()).length, count, 'a scripted click saves nothing');
    await files.getByRole('button', {name: '另存到手機…'}).click();
    assert.deepEqual((await pickers()).at(-1), ['export', projectA, '成果.md']);
    await files.getByRole('button', {name: '返回檔案清單'}).click();
    await first.waitFor();
  }
  await page.setViewportSize({width: 393, height: 740});
  await fits();
  // Raw text only, byte for byte; nothing in it runs or loads.
  await files.getByRole('button', {name: /成果\.md/}).click();
  const body = files.locator('.kp-file-text');
  await body.waitFor();
  assert.equal(await body.evaluate(el => el.textContent), raw);
  assert.equal(await body.evaluate(el => el.childElementCount), 0);
  assert.equal(await page.evaluate(() => window.__fileRan), undefined);
  await fits();
  await shot(page, '09-file-preview');
  // Save-as names this file; the event afterwards keeps the preview and its scroll position.
  await body.evaluate(el => { el.scrollTop = 400; });
  await files.getByRole('button', {name: '另存到手機…'}).click();
  assert.deepEqual((await pickers()).at(-1), ['export', projectA, '成果.md']);
  await page.evaluate(() => window.dispatchEvent(new Event('k-phone-changed')));
  await page.waitForTimeout(400);
  assert.equal(await body.evaluate(el => el.scrollTop), 400);
  // What is on screen is what save-as would copy: a rewrite shows, a missing file keeps the old text but not the action.
  await page.evaluate(id => {
    window.__fake.state().files[id]['成果.md'] = '改寫後';
    window.__fake.set({});
  }, projectA);
  await files.getByText('改寫後').waitFor();
  await page.evaluate(id => {
    delete window.__fake.state().files[id]['成果.md'];
    window.__fake.set({});
  }, projectA);
  await files.getByText('無法讀取這個檔案：找不到這個專案檔案。下方是先前讀到的內容。').waitFor();
  assert.equal(await body.innerText(), '改寫後');
  assert.equal(await files.getByRole('button', {name: '另存到手機…'}).isDisabled(), true);
  // Android back: text, list, conversation, then leave.
  assert.equal(await back(), true);
  await files.getByRole('button', {name: '從手機匯入檔案'}).waitFor();
  assert.equal(await back(), true);
  await files.waitFor({state: 'detached'});
  assert.equal(await back(), false);
  assert.equal(await page.getByLabel('訊息').inputValue(), '檔案期間的草稿');
  assert.equal(await page.getByRole('button', {name: '停止這項工作'}).isDisabled(), false, 'the running work is untouched');
  // Another project's room lists and imports into its own project.
  await page.getByRole('button', {name: '開啟專案與對話'}).click();
  await page.locator('.kp-room', {hasText: 'B 房'}).click();
  await openFiles();
  await files.getByText('只在B.txt').waitFor();
  assert.equal(await files.locator('.kp-file').count(), 1);
  await files.getByRole('button', {name: '從手機匯入檔案'}).click();
  assert.deepEqual((await pickers()).at(-1), ['import', 'other']);
  // Reopening the page starts nothing again.
  const pickersBefore = (await pickers()).length;
  await page.reload();
  await page.getByLabel('訊息').waitFor();
  await page.waitForTimeout(400);
  assert.equal(await files.count(), 0);
  assert.equal((await pickers()).length, pickersBefore);
  assert.equal(await effects(), effectsBefore, 'files never start, stop or resend work');

  // 8. Layout: no sideways scrolling, 48px touch targets, composer on screen.
  const layout = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    small: [...document.querySelectorAll('.kp-icon:not(.kp-small), .kp-send')]
      .map(el => el.getBoundingClientRect())
      .filter(r => r.width < 48 || r.height < 48).length,
    composerBottom: document.querySelector('.kp-composer').getBoundingClientRect().bottom,
    height: window.innerHeight
  }));
  assert.equal(layout.overflow <= 0, true, 'no horizontal overflow');
  assert.equal(layout.small, 0, 'icon buttons are at least 48px');
  assert.equal(layout.composerBottom <= layout.height, true);

  // 9. The page itself ran without errors or CSP reports; then prove the CSP is in force here (an injected
  // inline script does not run) and that nothing left the origin.
  assert.deepEqual(problems, []);
  const inline = await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__inlineRan = true';
    document.head.append(script);
    return window.__inlineRan === true;
  });
  assert.equal(inline, false, 'inline script is blocked by the page CSP');
  assert.deepEqual(blocked, []);
  await context.close();
  console.log(`phone UI probe passed; screenshots in ${output}`);
} finally {
  await browser.close();
}
