import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {fixtureBrowser} from './fixtures/owner-browser.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDesktopController} from '../src/desktop-controller.mjs';
import {startDesktop} from '../src/desktop-server.mjs';
import {listMainSessions, saveMainSession} from '../src/main-sessions.mjs';
import {scratchBase} from './scratch.mjs';
import {desktopControlMcp, DESKTOP_CONTROL_GUIDANCE} from '../src/desktop-control-mcp.mjs';
async function fixture({catalog, modelPages, browser = false, browserState, selfHosted} = {}) {
  const base = scratchBase;
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'desktop-'));
  const calls = [];
  let hooks;
  let close;
  let modelPageIndex = 0,
    hostFactoryCalls = 0,
    hostCloseCalls = 0;
  const host = {
    closed: new Promise(r => {
      close = r;
    }),
    notify() {},
    waitForMcp: async () => {},
    close: async () => {
      hostCloseCalls++;
      close();
    },
    request: async (method, p) => {
      calls.push({method, p});
      if (method === 'account/read') return {account: {type: 'chatgpt'}};
      if (method === 'model/list' && modelPages) return modelPages[modelPageIndex++] ?? {data: [], nextCursor: null};
      if (method === 'model/list')
        return {
          data: (catalog ?? []).length
            ? catalog
            : [
                {
                  model: 'gpt-6-astra',
                  displayName: 'GPT-6 Astra',
                  hidden: false,
                  supportedReasoningEfforts: [{reasoningEffort: 'high'}],
                  defaultReasoningEffort: 'high',
                  inputModalities: ['text', 'image']
                },
                {
                  model: 'gpt-5.6-sol',
                  displayName: 'GPT-5.6 Sol',
                  hidden: false,
                  supportedReasoningEfforts: [{reasoningEffort: 'medium'}],
                  defaultReasoningEffort: 'medium',
                  inputModalities: ['text', 'image']
                },
                {
                  model: 'gpt-5.6-terra',
                  displayName: 'GPT-5.6 Terra',
                  hidden: false,
                  supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'high'}],
                  defaultReasoningEffort: 'low',
                  inputModalities: ['text', 'image']
                },
                {
                  model: 'gpt-6-luna',
                  displayName: 'GPT-6 Luna',
                  hidden: false,
                  supportedReasoningEfforts: [{reasoningEffort: 'minimal'}, {reasoningEffort: 'high'}],
                  defaultReasoningEffort: 'minimal',
                  inputModalities: ['text', 'image']
                },
                {
                  model: 'gpt-5.5',
                  displayName: 'GPT-5.5',
                  hidden: false,
                  supportedReasoningEfforts: [{reasoningEffort: 'medium'}],
                  defaultReasoningEffort: 'medium',
                  inputModalities: ['text', 'image']
                },
                {
                  model: 'gpt-5.3-codex-spark',
                  displayName: 'GPT-5.3 Codex Spark',
                  hidden: false,
                  supportedReasoningEfforts: [{reasoningEffort: 'high'}],
                  defaultReasoningEffort: 'high',
                  inputModalities: ['text']
                }
              ]
        };
      if (method === 'thread/start' || method === 'thread/resume') return {thread: {id: 'test-thread'}};
      if (method === 'thread/read')
        return {
          thread: {
            turns: [
              {
                items: [
                  {type: 'userMessage', id: 'u-old', content: [{type: 'text', text: '原始要求'}]},
                  {type: 'agentMessage', id: 'a-old', text: '原回答'}
                ]
              }
            ]
          }
        };
      if (method === 'thread/backgroundTerminals/list') return {data: [], nextCursor: null};
      if (method === 'thread/loaded/list') return {data: ['test-thread']};
      if (method === 'turn/start') {
        hooks.onEvent({method: 'turn/started', params: {threadId: 'test-thread', turn: {id: 'turn-1'}}});
        return {turn: {id: 'turn-1'}};
      }
      if (method === 'turn/interrupt')
        hooks.onEvent({
          method: 'turn/completed',
          params: {threadId: 'test-thread', turn: {id: 'turn-1', status: 'interrupted'}}
        });
      if (method === 'mcpServer/tool/call') return {structuredContent: {status: 'unresolved', outputFiles: []}};
      return {};
    }
  };
  const c = createDesktopController({
    ...(browser ? await fixtureBrowser(root, browserState) : {}),
    root,
    selfHosted,
    executable: 'fixture',
    hostFactory: options => {
      hostFactoryCalls++;
      hooks = options;
      host.closed = new Promise(r => {
        close = r;
      });
      return host;
    }
  });
  return {
    c,
    calls,
    root,
    host,
    get hooks() {
      return hooks;
    },
    get hostFactoryCalls() {
      return hostFactoryCalls;
    },
    get hostCloseCalls() {
      return hostCloseCalls;
    }
  };
}

test('failed Codex host termination retains the host for cleanup and refuses new sends', async () => {
  const f = await fixture();
  let attempts = 0;
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const close = f.host.close;
    f.host.close = async () => {
      attempts++;
      if (attempts === 1) throw Error('termination not confirmed');
      await close();
    };
    await assert.rejects(f.c.close(), /termination not confirmed/);
    assert.equal(f.c.state.status, 'uncertain');
    await assert.rejects(f.c.send({text: 'must not dispatch'}), /請先開啟/);
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 0);
    await f.c.close();
    assert.equal(attempts, 2, 'the unconfirmed host remains owned for the next cleanup');
    assert.equal(f.c.state.status, 'offline');
  } finally {
    await f.c.close();
  }
});

test('self-hosted Gemma retains native permissions, persisted model identity and normal turn lifecycle without ChatGPT auth', async () => {
  const model = 'gemma-local/gemma-4-12b-it-qat';
  let prepared = 0;
  let available = true;
  const backend = {
    models: async () => ({models: [{model, displayName: 'Gemma', available, inputModalities: ['text']}]}),
    prepare: async () => {
      prepared++;
    },
    nativeModel: id => {
      assert.equal(id, model);
      return 'gemma-4-12b-it-qat';
    }
  };
  const f = await fixture({selfHosted: backend});
  try {
    await f.c.open({model});
    assert.equal(prepared, 1);
    const config = f.calls.find(x => x.method === 'thread/start').p;
    assert.equal(config.model, 'gemma-4-12b-it-qat');
    assert.equal(config.modelProvider, 'k_gemma');
    assert.equal(config.sandbox, 'workspace-write');
    assert.equal(config.approvalPolicy, 'on-request');
    assert.equal(
      f.calls.some(x => x.method === 'account/read'),
      false
    );
    assert.equal(f.c.state.model, model);
    let receipt;
    await f.c.send({text: 'synthetic file test', onVoiceTurn: (run, turnId) => { receipt = {run, turnId}; }});
    assert.deepEqual(receipt, {run: f.c.runningWorkId, turnId: f.c.state.messages.find(m => m.role === 'user').turnId});
    assert.equal(f.calls.find(x => x.method === 'turn/start').p.model, 'gemma-4-12b-it-qat');
    await f.c.stop();
    const saved = (await f.c.sessions()).sessions[0];
    assert.equal(saved.provider, 'gemma');
    assert.equal(saved.codexSession.hasSubmitted, true);
    await f.c.open({model, threadId: saved.threadId});
    assert.equal(f.calls.findLast(x => x.method === 'thread/resume').p.model, 'gemma-4-12b-it-qat');
    await f.c.close();
    available = false;
    await f.c.open({model, threadId: saved.threadId});
    assert.equal(f.c.state.model, model, 'saved history remains readable while inference endpoint is offline');
    await assert.rejects(f.c.open({model}), /目前帳號/);
  } finally {
    await f.c.close();
  }
});

for (const model of ['gpt-6-astra', 'gemma-local/gemma-4-12b-it-qat']) {
  test(`${model} settles all native reply snapshots through tools and steering, and restores them on reopen`, async t => {
    const selfHosted = model.startsWith('gemma-')
      ? {
          models: async () => ({models: [{model, displayName: 'Gemma', available: true, inputModalities: ['text']}]}),
          prepare: async () => {},
          nativeModel: () => 'gemma-4-12b-it-qat'
        }
      : undefined;
    const f = await fixture({selfHosted});
    const request = f.host.request;
    const start = {type: 'userMessage', id: 'start', content: [{type: 'text', text: 'task'}]};
    const before = {type: 'agentMessage', id: 'before', text: 'Before tool'};
    const tool = {type: 'commandExecution', id: 'tool', command: 'fixture', status: 'completed'};
    const steer = {type: 'userMessage', id: 'steered', content: [{type: 'text', text: 'change'}]};
    const after = {type: 'agentMessage', id: 'after', text: 'After steering'};
    const terminalOnly = {type: 'agentMessage', id: 'terminal-only', text: 'Recovered before steering'};
    const empty = {type: 'agentMessage', id: 'empty', text: ''};
    const historyOnly = {type: 'agentMessage', id: 'history-only', text: 'Native history without K timing'};
    const terminal = {id: 'turn-1', status: 'completed'};
    f.host.request = async (method, p) => {
      if (method === 'turn/steer') return {turnId: p.expectedTurnId};
      if (method === 'thread/read')
        return {thread: {turns: [{...terminal, items: [start, historyOnly, before, tool, terminalOnly, steer, after]}]}};
      return request(method, p);
    };
    const releaseWrite = Promise.withResolvers();
    let mocked;
    try {
      const {threadId} = await f.c.open({model});
      await f.c.send({text: 'task'});
      const emit = (method, params) =>
        f.hooks.onEvent({method, params: {threadId, turnId: 'turn-1', ...params}});
      emit('item/completed', {item: start});
      emit('item/agentMessage/delta', {itemId: before.id, delta: 'draft'});
      emit('item/completed', {item: {...before, text: 'Earlier native snapshot'}});
      emit('item/completed', {item: tool});
      await f.c.steer({text: 'change'});
      emit('item/completed', {item: steer});
      emit('item/started', {item: {...after, text: ''}});
      emit('item/agentMessage/delta', {itemId: 'unconfirmed', delta: 'incomplete tail'});
      assert.equal(f.c.state.messages.find(m => m.id === before.id).partial, true);
      const timingPath = path.join(f.root, '.runtime', 'ui-message-timing', threadId + '.json');
      const originalRename = fs.rename;
      const completionWrite = Promise.withResolvers();
      mocked = t.mock.method(fs, 'rename', async (from, to) => {
        if (to === timingPath && JSON.parse(await fs.readFile(from, 'utf8')).messages.after?.completedAt) {
          completionWrite.resolve();
          await releaseWrite.promise;
        }
        return originalRename(from, to);
      });
      syncBuiltinESMExports();
      emit('item/completed', {item: {...empty, text: 'Superseded text'}});
      emit('turn/completed', {turn: {...terminal, items: [before, terminalOnly, steer, after, empty]}});
      emit('item/completed', {item: before});
      const completed = f.c.state.messages.filter(m => m.role === 'assistant' && !m.partial);
      assert.deepEqual(completed.map(m => m.text), [before.text, terminalOnly.text, after.text, '']);
      const ids = f.c.state.messages.map(m => m.id);
      assert.ok(ids.indexOf(terminalOnly.id) < ids.indexOf(steer.id));
      assert.ok(completed.every(m => m.completedAt && m.nativeSnapshot));
      assert.equal(f.c.state.messages.find(m => m.id === 'unconfirmed').partial, true);
      assert.equal(f.c.state.messages.find(m => m.id === 'unconfirmed').completedAt, undefined);
      assert.equal(f.c.state.tools.find(t => t.id === tool.id).status, 'completed');
      const hostClosed = Promise.withResolvers();
      const closeHost = f.host.close;
      f.host.close = async () => { await closeHost(); hostClosed.resolve(); };
      let closed = false;
      const closing = f.c.close().then(() => { closed = true; });
      await Promise.all([completionWrite.promise, hostClosed.promise]);
      await new Promise(setImmediate);
      assert.equal(closed, false);
      releaseWrite.resolve();
      await closing;
      await f.c.open({threadId, model});
      const reopened = f.c.state.messages.filter(m => m.role === 'assistant' && !m.partial);
      assert.deepEqual(reopened.map(m => m.text), [historyOnly.text, before.text, terminalOnly.text, after.text]);
      assert.equal(new Set(f.c.state.messages.map(m => m.groupId)).size, 1);
      assert.ok(reopened.every(m => m.nativeSnapshot));
      assert.equal(reopened[0].completedAt, undefined);
      assert.deepEqual(reopened.slice(1).map(m => m.completedAt), completed.filter(m => m.id !== empty.id).map(m => m.completedAt));
    } finally {
      releaseWrite.resolve();
      mocked?.mock.restore();
      syncBuiltinESMExports();
      await f.c.close();
    }
  });
}

test('direct work permissions are workspace-scoped, persisted, and may switch back to readonly', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const start = f.calls.find(x => x.method === 'thread/start').p;
    assert.equal(start.config.approvals_reviewer, 'user');
    assert.deepEqual(start.config.sandbox_workspace_write.writable_roots, [f.root]);
    assert.equal(start.config.sandbox_workspace_write.network_access, false);
    await assert.rejects(f.c.send({text: 'bad', accessMode: 'danger-full-access'}));
    await f.c.send({text: 'read', accessMode: 'read-only'});
    assert.deepEqual(f.calls.findLast(x => x.method === 'turn/start').p.sandboxPolicy, {type: 'readOnly'});
    await f.c.stop();
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.equal(f.c.state.accessMode, 'read-only');
    await f.c.send({text: 'edit', accessMode: 'workspace-write'});
    const turn = f.calls.findLast(x => x.method === 'turn/start').p;
    assert.equal(turn.sandboxPolicy.type, 'workspaceWrite');
    assert.deepEqual(turn.sandboxPolicy.writableRoots, [f.root]);
    assert.equal(turn.sandboxPolicy.networkAccess, false);
    assert.equal((await f.c.sessions()).sessions[0].accessMode, 'workspace-write');
  } finally {
    await f.c.close();
  }
});

test('Codex accepted steering stays accepted if its activity save fails', async t => {
  const f = await fixture();
  let armed = false;
  let failed;
  const failure = new Promise(resolve => {
    failed = resolve;
  });
  const originalRename = fs.rename;
  let mocked;
  let accepted = 0;
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'initial fake work'});
    const originalRequest = f.host.request;
    f.host.request = async (method, p) => {
      if (method === 'turn/steer') {
        accepted++;
        armed = true;
        return {turnId: p.expectedTurnId};
      }
      return originalRequest(method, p);
    };
    mocked = t.mock.method(fs, 'rename', async (from, to) => {
      if (armed && String(to).endsWith('test-thread-current.json')) {
        armed = false;
        failed();
        throw Object.assign(new Error('fake activity disk failure'), {code: 'EIO'});
      }
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    assert.deepEqual(await f.c.steer({text: 'accepted fake correction'}), {steered: true, turnId: 'turn-1'});
    await failure;
    await new Promise(setImmediate);
    assert.equal(accepted, 1);
    assert.equal(f.c.state.messages.at(-1).text, 'accepted fake correction');
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
    assert.equal(f.c.state.busy, true);
    assert.match(f.c.state.error, /活動時間保存失敗/);
  } finally {
    mocked?.mock.restore();
    syncBuiltinESMExports();
    await f.c.close();
  }
});

test('unloaded native thread gets a safe readback explanation without starting or changing the K record', async () => {
  const f = await fixture();
  const record = {
    threadId: 'empty-native-thread',
    model: 'gpt-6-astra',
    title: '尚未送出的對話',
    workspace: f.root,
    accessMode: 'workspace-write'
  };
  await saveMainSession(f.root, record);
  const before = (await listMainSessions(f.root)).sessions;
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'thread/read') {
      const error = new Error('Codex request thread/read failed (code -32600).');
      error.protocolMessage = `thread not loaded: ${record.threadId}`;
      throw error;
    }
    return original(method, p);
  };
  try {
    await assert.rejects(
      f.c.open({model: record.model, threadId: record.threadId}),
      /無法讀回這個對話；清單與原資料未變，也未重送訊息。若你確認此對話從未送出訊息，可建立新對話。/
    );
    assert.equal(
      f.calls.some(call => call.method === 'thread/start'),
      false
    );
    assert.equal(
      f.calls.some(call => call.method === 'thread/resume'),
      false
    );
    assert.deepEqual((await listMainSessions(f.root)).sessions, before);
  } finally {
    await f.c.close();
  }
});

test('other native thread read errors remain unchanged and do not create a replacement', async () => {
  const f = await fixture();
  const record = {
    threadId: 'historical-thread',
    model: 'gpt-6-astra',
    title: '既有對話',
    workspace: f.root,
    accessMode: 'workspace-write'
  };
  await saveMainSession(f.root, record);
  const before = (await listMainSessions(f.root)).sessions;
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'thread/read') {
      const error = new Error('Codex request thread/read failed (code -32600).');
      error.protocolMessage = 'Invalid Request';
      throw error;
    }
    return original(method, p);
  };
  try {
    await assert.rejects(
      f.c.open({model: record.model, threadId: record.threadId}),
      /Codex request thread\/read failed \(code -32600\)\./
    );
    assert.equal(
      f.calls.some(call => call.method === 'thread/start'),
      false
    );
    assert.equal(
      f.calls.some(call => call.method === 'thread/resume'),
      false
    );
    assert.deepEqual((await listMainSessions(f.root)).sessions, before);
  } finally {
    await f.c.close();
  }
});

test('native approvals show exact operations, resolve once, cancel on stop and reject stale requests', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'test'});
    const params = {threadId: 'test-thread', turnId: 'turn-1', itemId: 'cmd', command: 'node task.mjs', cwd: f.root};
    let result = f.hooks.onRequest({id: 1, method: 'item/commandExecution/requestApproval', params});
    assert.equal(f.c.state.questions[0].details.command, params.command);
    const id = f.c.state.questions[0].id;
    f.c.answer({id, accept: true});
    assert.deepEqual(await result, {decision: 'accept'});
    assert.throws(() => f.c.answer({id, accept: true}));
    result = f.hooks.onRequest({id: 2, method: 'item/commandExecution/requestApproval', params});
    f.c.answer({id: f.c.state.questions[0].id, accept: false});
    assert.deepEqual(await result, {decision: 'decline'});
    const file = {
      id: 'patch',
      type: 'fileChange',
      status: 'inProgress',
      changes: [{path: 'result.txt', kind: {type: 'add'}, diff: '+hello'}]
    };
    f.hooks.onEvent({method: 'item/started', params: {threadId: 'test-thread', item: file}});
    result = f.hooks.onRequest({
      id: 3,
      method: 'item/fileChange/requestApproval',
      params: {...params, itemId: 'patch'}
    });
    assert.deepEqual(f.c.state.questions[0].details.changes, file.changes);
    f.c.answer({id: f.c.state.questions[0].id, accept: true});
    assert.deepEqual(await result, {decision: 'accept'});
    result = f.hooks.onRequest({
      id: 4,
      method: 'item/permissions/requestApproval',
      params: {...params, permissions: {network: {enabled: true}}}
    });
    f.c.answer({id: f.c.state.questions[0].id, accept: true});
    assert.deepEqual(await result, {permissions: {network: {enabled: true}}, scope: 'turn'});
    result = f.hooks.onRequest({id: 5, method: 'item/commandExecution/requestApproval', params});
    f.hooks.onEvent({method: 'serverRequest/resolved', params: {threadId: 'test-thread', requestId: 5}});
    assert.deepEqual(await result, {decision: 'cancel'});
    assert.equal(f.c.state.questions.length, 0);
    result = f.hooks.onRequest({id: 6, method: 'item/commandExecution/requestApproval', params});
    await f.c.stop();
    assert.deepEqual(await result, {decision: 'cancel'});
    assert.equal(f.c.state.questions.length, 0);
    assert.equal(f.hooks.onRequest({method: 'item/commandExecution/requestApproval', params}), undefined);
  } finally {
    await f.c.close();
  }
});

test('child approval is routed only after checking its parent and live turn', async () => {
  const f = await fixture();
  const original = f.host.request;
  let parent = 'foreign',
    childStatus = 'inProgress';
  f.host.request = async (method, p) =>
    p?.threadId === 'child' && method === 'thread/read'
      ? {
          thread: {
            parentThreadId: parent,
            status: {type: childStatus === 'inProgress' ? 'active' : 'idle'},
            turns: [{id: 'child-turn', status: childStatus}]
          }
        }
      : original(method, p);
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'delegated'});
    f.hooks.onEvent({
      method: 'item/started',
      params: {
        threadId: 'test-thread',
        item: {id: 'child-activity', type: 'subAgentActivity', agentThreadId: 'child', kind: 'started'}
      }
    });
    const message = {
      id: 11,
      method: 'item/commandExecution/requestApproval',
      params: {threadId: 'child', turnId: 'child-turn', itemId: 'child-cmd', command: 'node test.mjs'}
    };
    assert.equal(await f.hooks.onRequest(message), undefined);
    assert.equal(f.c.state.questions.length, 0);
    parent = 'test-thread';
    const result = f.hooks.onRequest(message);
    await new Promise(setImmediate);
    assert.equal(f.c.state.questions[0].isSubagent, true);
    f.c.answer({id: f.c.state.questions[0].id, accept: false});
    assert.deepEqual(await result, {decision: 'decline'});
    childStatus = 'completed';
    assert.equal(await f.hooks.onRequest(message), undefined);
  } finally {
    childStatus = 'completed';
    await f.c.close();
  }
});

test('completed main file changes join artifacts, survive worker refresh and reopen, exclude declined/outside files', async () => {
  const f = await fixture();
  const changes = [
    {
      id: 'good',
      type: 'fileChange',
      status: 'completed',
      changes: [{path: path.join(f.root, 'result.txt'), kind: {type: 'add'}, diff: '+hello'}]
    },
    {id: 'denied', type: 'fileChange', status: 'declined', changes: [{path: 'denied.txt', kind: {type: 'add'}}]},
    {id: 'outside', type: 'fileChange', status: 'completed', changes: [{path: '../outside.txt', kind: {type: 'add'}}]}
  ];
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'fixture file work'});
    await f.c.stop();
    await writeFile(path.join(f.root, 'result.txt'), 'hello');
    for (const item of changes) f.hooks.onEvent({method: 'item/completed', params: {threadId: 'test-thread', item}});
    await f.c.workers();
    assert.deepEqual(f.c.state.artifacts, ['result.txt']);
    assert.equal((await f.c.artifact('result.txt')).bytes.toString(), 'hello');
    const original = f.host.request;
    f.host.request = async (method, p) =>
      method === 'thread/read' ? {thread: {turns: [{items: changes}]}} : original(method, p);
    await f.c.selectWorkspace({path: f.root});
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.deepEqual(f.c.state.artifacts, ['result.txt']);
  } finally {
    await f.c.close();
  }
});
test('desktop scopes runtime to subscription and K; stream, approval, interruption never silently grant or replay', async () => {
  const f = await fixture();
  const {c} = f;
  try {
    await c.open({model: 'gpt-6-astra'});
    assert.equal(c.state.status, 'ready');
    assert.equal(f.calls.find(x => x.method === 'thread/start').p.sandbox, 'workspace-write');
    await c.send({text: 'test'});
    await assert.rejects(c.send({text: 'duplicate'}));
    f.hooks.onEvent({method: 'item/agentMessage/delta', params: {threadId: 'test-thread', itemId: 'a', delta: '回答'}});
    assert.equal(c.state.messages.at(-1).text, '回答');
    const p = {
      threadId: 'test-thread',
      turnId: 'turn-1',
      mode: 'form',
      serverName: 'k_flash',
      message: 'Create output',
      requestedSchema: {properties: {}},
      _meta: {codex_approval_kind: 'mcp_tool_call', tool_params: {requestId: 'once'}}
    };
    const result = f.hooks.onRequest({method: 'mcpServer/elicitation/request', params: p});
    assert.equal(c.state.questions.length, 1);
    assert.throws(() => c.answer({id: c.state.questions[0].id}));
    const id = c.state.questions[0].id;
    c.answer({id, accept: false});
    assert.equal((await result).action, 'decline');
    assert.throws(() => c.answer({id, accept: true}));
    const approve = f.hooks.onRequest({method: 'mcpServer/elicitation/request', params: p});
    c.answer({id: c.state.questions[0].id, accept: true});
    assert.equal((await approve).action, 'accept');
    assert.equal(
      f.hooks.onRequest({method: 'mcpServer/elicitation/request', params: {...p, threadId: 'other'}}),
      undefined
    );
    await c.stop();
    assert.equal(c.state.status, 'interrupted');
    assert.equal(c.state.busy, false);
    assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 1);
  } finally {
    await c.close();
  }
});

test('native goal, plan, steering, token usage and compaction stay on the first-party thread', async () => {
  const f = await fixture();
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'turn/steer') {
      f.calls.push({method, p});
      return {turnId: p.expectedTurnId};
    }
    if (method === 'thread/goal/set') {
      f.calls.push({method, p});
      return {
        goal: {
          threadId: p.threadId,
          objective: p.objective,
          status: p.status ?? 'active',
          tokensUsed: 7,
          timeUsedSeconds: 2,
          createdAt: 1,
          updatedAt: 2
        }
      };
    }
    if (method === 'thread/goal/clear' || method === 'thread/compact/start') {
      f.calls.push({method, p});
      return {};
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'long task'});
    let cuts = 0;
    const beforeSteer = () => cuts++;
    await assert.rejects(
      f.c.steer({text: 'stopped before native dispatch', automatic: true, canDeliver: () => false, beforeSteer}),
      {notSent: true}
    );
    assert.equal(cuts, 0);
    assert.equal(f.calls.some(call => call.method === 'turn/steer'), false);
    const first = f.c.steer({text: 'use the newer constraint', beforeSteer});
    await assert.rejects(f.c.steer({text: 'already pending', beforeSteer}), {notSent: true});
    assert.deepEqual(await first, {steered: true, turnId: 'turn-1'});
    assert.equal(cuts, 1);
    const steer = f.calls.findLast(call => call.method === 'turn/steer');
    assert.equal(steer.p.expectedTurnId, 'turn-1');
    assert.equal(steer.p.input[0].text, 'use the newer constraint');
    assert.equal(f.c.state.messages.filter(message => message.text === 'use the newer constraint').length, 1);
    const nativeSteer = {
      id: 'native-steer',
      type: 'userMessage',
      content: [{type: 'text', text: 'use the newer constraint'}]
    };
    f.hooks.onEvent({method: 'item/started', params: {threadId: 'test-thread', turnId: 'turn-1', item: nativeSteer}});
    f.hooks.onEvent({method: 'item/completed', params: {threadId: 'test-thread', turnId: 'turn-1', item: nativeSteer}});
    assert.equal(f.c.state.messages.filter(message => message.text === 'use the newer constraint').length, 1);
    assert.equal(f.c.state.messages.find(message => message.text === 'use the newer constraint').id, 'native-steer');
    f.hooks.onEvent({
      method: 'turn/plan/updated',
      params: {
        threadId: 'test-thread',
        turnId: 'turn-1',
        explanation: 'current',
        plan: [{step: 'verify', status: 'inProgress'}]
      }
    });
    f.hooks.onEvent({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'test-thread',
        turnId: 'turn-1',
        tokenUsage: {total: {totalTokens: 123}, last: {totalTokens: 23}, modelContextWindow: 1000}
      }
    });
    assert.equal(f.c.state.progress.plan[0].step, 'verify');
    assert.equal(f.c.state.progress.tokenUsage.last.totalTokens, 23);
    assert.equal(f.c.state.progress.tokenUsage.total.totalTokens, 123);
    const set = await f.c.goal({objective: 'deliver verified result'});
    assert.equal(set.goal.objective, 'deliver verified result');
    assert.equal(f.c.state.goal.status, 'active');
    f.hooks.onEvent({
      method: 'item/started',
      params: {threadId: 'test-thread', turnId: 'turn-1', item: {id: 'compact-1', type: 'contextCompaction'}}
    });
    assert.equal(f.c.state.progress.compaction, 'compacting');
    f.hooks.onEvent({
      method: 'item/completed',
      params: {threadId: 'test-thread', turnId: 'turn-1', item: {id: 'compact-1', type: 'contextCompaction'}}
    });
    assert.equal(f.c.state.progress.compaction, 'completed');
    f.hooks.onEvent({
      method: 'turn/completed',
      params: {threadId: 'test-thread', turn: {id: 'turn-1', status: 'completed'}}
    });
    assert.deepEqual(await f.c.compact(), {requested: true});
    assert.equal(f.calls.findLast(call => call.method === 'thread/compact/start').p.threadId, 'test-thread');
    await f.c.goal({clear: true});
    assert.equal(f.c.state.goal, null);
  } finally {
    await f.c.close();
  }
});

test('unconfirmed steering is not added to the visible conversation', async () => {
  const f = await fixture();
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'turn/steer') throw Error('connection lost');
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'long task'});
    await assert.rejects(f.c.steer({text: 'do not claim this was accepted'}), /connection lost/);
    assert.equal(
      f.c.state.messages.some(message => message.text === 'do not claim this was accepted'),
      false
    );
  } finally {
    await f.c.close();
  }
});

test('quota refresh is a coalesced read, accepts account events without thread ID, and preserves stale values on failure', async () => {
  const f = await fixture();
  let reads = 0,
    failed = false;
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'account/rateLimits/read') {
      reads++;
      assert.equal(p.excludeResetCreditDetails, false, 'every read asks for reset-credit details');
      if (failed) throw Error('offline');
      return {rateLimits: {primary: {usedPercent: 34, windowDurationMins: 10080}}};
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.usage();
    assert.equal(f.c.state.usage.codex.windows[0].remainingPercent, 66);
    const previous = reads;
    await Promise.all([f.c.usage(), f.c.usage()]);
    assert.equal(reads, previous);
    f.hooks.onEvent({method: 'account/rateLimits/updated', params: {rateLimits: {primary: {usedPercent: 35}}}});
    await f.c.usage();
    assert.equal(reads, previous + 1);
    failed = true;
    await f.c.usage(true);
    assert.equal(f.c.state.usage.codex.status, 'stale');
    assert.equal(f.c.state.usage.codex.windows[0].remainingPercent, 66);
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 0);
  } finally {
    await f.c.close();
  }
});

test('a delayed quota read cannot overwrite a newer native credit recovery notification', async () => {
  const f = await fixture();
  let release;
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.usage();
    const original = f.host.request;
    f.host.request = async (method, p) => {
      if (method === 'account/rateLimits/read') return new Promise(resolve => (release = resolve));
      return original(method, p);
    };
    const pending = f.c.usage(true);
    await new Promise(resolve => setImmediate(resolve));
    const secondary = {usedPercent: 100, resetsAt: Date.now() / 1000 + 86400};
    f.hooks.onEvent({
      method: 'account/rateLimits/updated',
      params: {rateLimits: {secondary, credits: {hasCredits: true}}}
    });
    release({rateLimits: {secondary, credits: {hasCredits: false}}});
    await pending;
    assert.equal(f.c.state.usage.codex.credits.hasCredits, true);
    assert.equal(f.c.state.usage.codex.status, 'available');
  } finally {
    release?.({});
    await f.c.close();
  }
});

test('desktop attachment scope and restored display survive reopen without exposing generated context', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await assert.rejects(f.c.upload({threadId: 'other', name: 'test.txt', base64: 'YQ=='}));
    const a = await f.c.upload({
      threadId: 'test-thread',
      name: '測試.txt',
      base64: Buffer.from('合計 19').toString('base64')
    });
    await f.c.send({text: '請整理附件', attachmentIds: [a.id]});
    const input = f.calls.find(x => x.method === 'turn/start').p.input;
    assert.match(input[0].text, /K_ATTACHMENT_CONTEXT/);
    const context = JSON.parse(input[0].text.match(/<K_ATTACHMENT_CONTEXT>\n([\s\S]+)\n<\/K_ATTACHMENT_CONTEXT>/)[1]);
    assert.equal(context.files[0].originalPath, path.resolve(f.root, a.path));
    assert.equal(context.files[0].readPath, path.resolve(f.root, a.textPath));
    assert.equal(f.c.state.messages[0].attachments[0].id, a.id);
    const item = {type: 'userMessage', id: 'native-attachment', content: input};
    for (const method of ['item/started', 'item/completed']) {
      f.hooks.onEvent({method, params: {threadId: 'test-thread', turnId: 'turn-1', item}});
      assert.equal(f.c.state.messages.length, 1);
      assert.equal(f.c.state.messages[0].text, '請整理附件');
      assert.equal(f.c.state.messages[0].attachments[0].id, a.id);
    }
    await f.c.stop();
    const original = f.host.request;
    f.host.request = async (method, p) =>
      method === 'thread/read'
        ? {thread: {turns: [{items: [{type: 'userMessage', id: 'restored', content: input}]}]}}
        : original(method, p);
    await f.c.open({
      model: 'gpt-6-astra',
      threadId: 'test-thread',
      effort: f.c.state.effort,
      accessMode: f.c.state.accessMode,
      workerPolicy: f.c.state.workerPolicy
    });
    assert.equal(f.c.state.messages[0].text, '請整理附件');
    assert.equal(f.c.state.messages[0].attachments[0].name, '測試.txt');
    assert.equal((await f.c.attachmentFile(a.id)).bytes.toString(), '合計 19');
    await assert.rejects(f.c.artifact('README.md'));
  } finally {
    await f.c.close();
  }
});

test('Codex direct send is blocked while a native goal is pending or submitted', async () => {
  const f = await fixture();
  let releaseGoal, goalRequested;
  const requested = new Promise(resolve => {
      goalRequested = resolve;
    }),
    held = new Promise(resolve => {
      releaseGoal = resolve;
    });
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'thread/goal/set') {
      f.calls.push({method, p});
      goalRequested();
      await held;
      return {goal: {threadId: p.threadId, objective: p.objective, status: 'active'}};
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const setting = f.c.goal({objective: 'synthetic held goal'});
    await requested;
    assert.equal(f.c.state.goalPending, true);
    await assert.rejects(
      f.c.send({text: 'must wait for goal'}),
      error => error.notSent === true && /等待目前工作結束/.test(error.message)
    );
    f.c.state.goalPending = false;
    await assert.rejects(
      f.c.send({text: 'submission also blocks'}),
      error => error.notSent === true && /等待目前工作結束/.test(error.message)
    );
    assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 0);
    releaseGoal();
    await setting;
  } finally {
    releaseGoal();
    await f.c.close();
  }
});

test('Codex rechecks goal state after reopening a thread for a permission change', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const turnStarts = () => f.calls.filter(x => x.method === 'turn/start').length;
    const before = turnStarts(),
      open = f.c.open.bind(f.c);
    f.c.open = async options => {
      const result = await open(options);
      f.c.state.goalPending = true;
      return result;
    };
    await assert.rejects(
      f.c.send({text: 'must not send after goal starts', accessMode: 'read-only'}),
      error => error.notSent === true && /權限切換後對話狀態已改變/.test(error.message)
    );
    assert.equal(turnStarts(), before, 'permission reopen must not bypass the goal guard');
  } finally {
    await f.c.close();
  }
});

test('unrecognized and extraction-failed attachments reach Codex by original path with warnings', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const media = await f.c.upload({
      threadId: 'test-thread',
      name: 'flight.LRF',
      base64: Buffer.from('synthetic LRF fixture').toString('base64')
    });
    const broken = await f.c.upload({
      threadId: 'test-thread',
      name: 'broken.docx',
      base64: Buffer.from('synthetic invalid DOCX').toString('base64')
    });
    assert.match(broken.warning, /保留原始附件/);
    assert.equal(broken.textPath, undefined);
    await f.c.send({text: '請依原生檔案工具檢查', attachmentIds: [media.id, broken.id]});
    const input = f.calls.findLast(x => x.method === 'turn/start').p.input[0].text;
    const context = JSON.parse(input.match(/<K_ATTACHMENT_CONTEXT>\n([\s\S]+)\n<\/K_ATTACHMENT_CONTEXT>/)[1]);
    assert.equal(context.files[0].originalPath, path.resolve(f.root, media.path));
    assert.equal(context.files[0].readPath, path.resolve(f.root, media.path));
    assert.equal(context.files[1].originalPath, path.resolve(f.root, broken.path));
    assert.equal(context.files[1].readPath, path.resolve(f.root, broken.path));
    assert.match(context.files[1].warning, /保留原始附件/);
  } finally {
    await f.c.close();
  }
});

for (const early of [true, false])
  test(`attachment input stays compact across native echoes ${early ? 'before' : 'after'} acknowledgement`, async () => {
    const f = await fixture();
    try {
      await f.c.open({model: 'gpt-6-astra'});
      const attachments = [];
      for (let n = 0; n < 12; n++)
        attachments.push(
          await f.c.upload({
            threadId: 'test-thread',
            name: `fixture-${n}.txt`,
            base64: Buffer.from(`fake ${n}`).toString('base64')
          })
        );
      const original = f.host.request;
      let nativeInput;
      const echo = () => {
        for (const method of ['item/started', 'item/completed'])
          f.hooks.onEvent({
            method,
            params: {
              threadId: 'test-thread',
              turnId: 'turn-1',
              item: {type: 'userMessage', id: 'native-12', content: nativeInput}
            }
          });
      };
      f.host.request = async (method, p) => {
        const result = await original(method, p);
        if (method === 'turn/start') {
          nativeInput = p.input;
          if (early) echo();
        }
        return result;
      };
      await f.c.send({text: '十二份假附件', attachmentIds: attachments.map(a => a.id)});
      if (!early) echo();
      assert.equal(f.c.state.messages.length, 1);
      assert.equal(f.c.state.messages[0].text, '十二份假附件');
      assert.equal(f.c.state.messages[0].attachments.length, 12);
      assert.equal(
        JSON.parse(nativeInput[0].text.match(/<K_ATTACHMENT_CONTEXT>\n([\s\S]+)\n<\/K_ATTACHMENT_CONTEXT>/)[1]).files
          .length,
        12
      );
      await f.c.stop();
      f.host.request = async (method, p) =>
        method === 'thread/read'
          ? {thread: {turns: [{id: 'turn-1', items: [{type: 'userMessage', id: 'native-12', content: nativeInput}]}]}}
          : original(method, p);
      await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
      assert.equal(f.c.state.messages[0].text, '十二份假附件');
      assert.equal(f.c.state.messages[0].attachments.length, 12);
    } finally {
      await f.c.close();
    }
  });

for (const early of [true, false])
  test(`steering carries scoped files and images with compact echoes ${early ? 'before' : 'after'} acknowledgement`, async () => {
    const f = await fixture();
    try {
      await f.c.open({model: 'gpt-6-astra'});
      await f.c.send({text: 'original task'});
      const a = await f.c.upload({
        threadId: 'test-thread',
        name: 'extra.txt',
        base64: Buffer.from('fake steer file').toString('base64')
      });
      const image = await f.c.upload({
        threadId: 'test-thread',
        name: 'pixel.png',
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY9kAAAAASUVORK5CYII='
      });
      const original = f.host.request;
      let input;
      const echo = () => {
        for (const method of ['item/started', 'item/completed'])
          f.hooks.onEvent({
            method,
            params: {
              threadId: 'test-thread',
              turnId: 'turn-1',
              item: {type: 'userMessage', id: 'native-steered-files', content: input}
            }
          });
      };
      f.host.request = async (method, p) => {
        if (method === 'turn/steer') {
          input = p.input;
          if (early) echo();
          return {turnId: p.expectedTurnId};
        }
        return original(method, p);
      };
      await f.c.steer({text: '補上附件', attachmentIds: [a.id, image.id]});
      if (!early) echo();
      assert.match(input[0].text, /extra.txt/);
      assert.equal(input[1].type, 'localImage');
      assert.equal(f.c.state.messages.length, 2);
      assert.equal(f.c.state.messages[1].text, '補上附件');
      assert.deepEqual(
        f.c.state.messages[1].attachments.map(a => a.id),
        [a.id, image.id]
      );
      assert.equal(f.c.state.messages[1].id, 'native-steered-files');
    } finally {
      await f.c.close();
    }
  });

test('restored attachment display keeps available cards and preserves unreadable native references with a warning', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const a = await f.c.upload({threadId: 'test-thread', name: 'kept.txt', base64: 'YQ=='});
    await f.c.send({text: 'keep my text', attachmentIds: [a.id]});
    const input = structuredClone(f.calls.find(x => x.method === 'turn/start').p.input);
    const match = input[0].text.match(/<K_ATTACHMENT_CONTEXT>\n([\s\S]+)\n<\/K_ATTACHMENT_CONTEXT>/),
      context = JSON.parse(match[1]);
    context.files.unshift({id: 'not-an-existing-upload', name: 'missing.txt', readPath: 'not-a-real-path'});
    input[0].text = input[0].text.replace(match[1], JSON.stringify(context));
    const originalInput = JSON.stringify(input);
    await f.c.stop();
    const original = f.host.request;
    f.host.request = async (method, p) =>
      method === 'thread/read'
        ? {thread: {turns: [{id: 'turn-1', items: [{type: 'userMessage', id: 'restored', content: input}]}]}}
        : original(method, p);
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.equal(f.c.state.messages[0].text, input[0].text);
    assert.deepEqual(
      f.c.state.messages[0].attachments.map(a => a.id),
      [a.id]
    );
    assert.match(f.c.state.error, /部分附件無法重新載入/);
    assert.equal(JSON.stringify(input), originalInput);
  } finally {
    await f.c.close();
  }
});

test('user-authored attachment-like text is not stripped and foreign attachments cannot be steered', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const literal = 'explain this syntax\n\n<K_ATTACHMENT_CONTEXT>\n{"files":[]}\n</K_ATTACHMENT_CONTEXT>';
    await f.c.send({text: literal});
    const input = f.calls.find(x => x.method === 'turn/start').p.input;
    for (const method of ['item/started', 'item/completed'])
      f.hooks.onEvent({
        method,
        params: {threadId: 'test-thread', turnId: 'turn-1', item: {id: 'literal', type: 'userMessage', content: input}}
      });
    assert.equal(f.c.state.messages[0].text, literal);
    const {saveAttachment} = await import('../src/desktop-files.mjs'),
      foreign = await saveAttachment(f.root, 'other-thread', {name: 'foreign.txt', base64: 'YQ=='});
    await assert.rejects(f.c.steer({text: 'must not send', attachmentIds: [foreign.id]}), {
      message: /其他對話/,
      notSent: true
    });
    assert.equal(f.calls.filter(x => x.method === 'turn/steer').length, 0);
    await f.c.stop();
    const original = f.host.request;
    f.host.request = async (method, p) =>
      method === 'thread/read'
        ? {thread: {turns: [{id: 'turn-1', items: [{id: 'literal', type: 'userMessage', content: input}]}]}}
        : original(method, p);
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.equal(f.c.state.messages[0].text, literal);
  } finally {
    await f.c.close();
  }
});

test('stop during turn submission interrupts that same turn once instead of losing the stop', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const original = f.host.request;
    let release, entered;
    const enteredPromise = new Promise(r => {
      entered = r;
    });
    const gate = new Promise(r => {
      release = r;
    });
    f.host.request = async (method, p) => {
      if (method === 'turn/start') {
        entered();
        await gate;
      }
      return original(method, p);
    };
    const sending = f.c.send({text: '開始測試'});
    await enteredPromise;
    const stopping = f.c.stop();
    release();
    await Promise.all([sending, stopping]);
    assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 1);
    assert.equal(f.calls.filter(x => x.method === 'turn/interrupt').length, 1);
    assert.equal(f.c.state.status, 'interrupted');
    assert.equal(f.c.state.busy, false);
  } finally {
    await f.c.close();
  }
});

test('stop keeps the desktop busy until its background command is confirmed terminated', async () => {
  const f = await fixture();
  const original = f.host.request;
  let cleaned = false,
    release,
    entered;
  const enteredPromise = new Promise(r => {
      entered = r;
    }),
    gate = new Promise(r => {
      release = r;
    });
  f.host.request = async (method, p) => {
    if (method === 'thread/backgroundTerminals/list')
      return {data: cleaned ? [] : [{processId: '12', itemId: 'command'}]};
    if (method === 'thread/backgroundTerminals/clean') {
      assert.equal(p.threadId, 'test-thread');
      entered();
      await gate;
      cleaned = true;
      return {};
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'test stop'});
    f.hooks.onEvent({
      method: 'item/started',
      params: {
        threadId: 'test-thread',
        item: {id: 'command', type: 'commandExecution', status: 'inProgress', command: 'node test.mjs'}
      }
    });
    const stopping = f.c.stop();
    await enteredPromise;
    assert.equal(f.c.state.busy, true);
    assert.equal(f.c.state.status, 'stopping');
    release();
    await stopping;
    assert.equal(f.c.state.status, 'interrupted');
    assert.equal(f.c.state.busy, false);
    assert.equal(f.c.state.tools.find(t => t.id === 'command').status, 'interrupted');
    assert.equal(f.calls.filter(c => c.method === 'turn/interrupt').length, 1);
  } finally {
    release();
    await f.c.close();
  }
});
test('desktop resumes only saved K conversations and displays original history', async () => {
  const {c, root} = await fixture();
  try {
    await assert.rejects(c.open({model: 'gpt-6-astra', threadId: 'foreign'}));
    await c.open({model: 'gpt-6-astra'});
    await c.send({text: 'fixture history'});
    await c.stop();
    await c.selectWorkspace({path: root});
    await c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.deepEqual(
      c.state.messages.map(m => m.text),
      ['原始要求', '原回答']
    );
  } finally {
    await c.close();
  }
});

test('workspace switching binds Codex, attachments and saved history while disabling automatic Flash', async () => {
  const f = await fixture();
  const selected = path.join(f.root, 'selected');
  await mkdir(selected);
  try {
    await f.c.selectWorkspace({path: selected});
    await f.c.open({model: 'gpt-6-astra'});
    const start = f.calls.find(c => c.method === 'thread/start').p;
    assert.equal(start.cwd, selected);
    assert.equal(start.config.mcp_servers.k_flash.enabled, false);
    const a = await f.c.upload({
      threadId: 'test-thread',
      name: '中文.txt',
      base64: Buffer.from('人工資料').toString('base64')
    });
    assert.equal((await f.c.attachmentFile(a.id)).bytes.toString(), '人工資料');
    await f.c.send({text: '人工驗收'});
    await assert.rejects(f.c.selectWorkspace({path: f.root}));
    await f.c.stop();
    await f.c.selectWorkspace({path: f.root});
    assert.equal(f.c.state.threadId, null);
    assert.equal(f.c.state.messages.length, 0);
    await assert.rejects(f.c.attachmentFile(a.id));
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.equal(f.c.state.workspace, selected);
    assert.equal((await f.c.sessions()).sessions[0].workspace, selected);
  } finally {
    await f.c.close();
  }
});

test('project browser opt-in adds a dedicated browser MCP profile to one Codex thread and leaves Flash disabled', async () => {
  const f = await fixture({browser: true});
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const start = f.calls.find(x => x.method === 'thread/start').p;
    assert.equal(start.config.mcp_servers.k_flash.enabled, false);
    const browser = start.config.mcp_servers.k_browser;
    assert.equal(browser.url, 'http://127.0.0.1:45678/mcp');
    assert.deepEqual(browser.http_headers, {Authorization: 'Bearer fixture'});
    assert.equal(Object.hasOwn(start.config.mcp_servers.k_browser, 'env'), false);
  } finally {
    await f.c.close();
  }
});

test('Codex browser config follows effective access mode and refreshes native thread before a read-only turn', async () => {
  const f = await fixture({browser: true});
  try {
    await f.c.open({model: 'gpt-6-astra', accessMode: 'workspace-write'});
    assert.equal(f.c.state.browserAccess.enabled, true);
    await f.c.send({text: 'fixture prior turn'});
    await f.c.stop();
    assert.ok(f.calls.find(x => x.method === 'thread/start').p.config.mcp_servers.k_browser);
    await f.c.send({text: '以唯讀模式接續', accessMode: 'read-only'});
    const resumes = f.calls.filter(x => x.method === 'thread/resume');
    assert.equal(resumes.length, 1, 'mode change reconfigures the same native thread');
    assert.deepEqual(resumes.at(-1).p.config.mcp_servers.k_browser, {
      enabled: false,
      command: process.execPath,
      args: ['--version']
    });
    assert.equal(f.c.state.browserAccess.enabled, false);
    assert.equal(
      f.calls.filter(x => x.method === 'thread/read' && x.p.includeTurns === true).length,
      1,
      'native history is read, not replayed'
    );
    assert.equal(f.calls.filter(x => x.method === 'thread/start').length, 1);
    assert.equal(f.calls.filter(x => x.method === 'turn/start').length, 2);
  } finally {
    await f.c.close();
  }
});

test('browser fail-closed state explicitly replaces the Codex host before resuming the same thread', async () => {
  const f = await fixture({
    browser: true,
    browserState: {available: false, busy: false, recoveryRequired: true, error: '瀏覽器連線已中止。'}
  });
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'fixture prior turn'});
    await f.c.stop();
    f.c.state.status = 'completed';
    const baselineHosts = f.hostFactoryCalls,
      baselineCloses = f.hostCloseCalls;
    const beforeResume = f.calls.filter(call => call.method === 'thread/resume').length;
    await f.c.open({
      model: 'gpt-6-astra',
      threadId: 'test-thread',
      effort: f.c.state.effort,
      accessMode: f.c.state.accessMode,
      workerPolicy: f.c.state.workerPolicy
    });
    assert.equal(
      f.hostFactoryCalls,
      baselineHosts + 1,
      'the old app-server is replaced only after the fail-closed signal'
    );
    assert.equal(f.hostCloseCalls, baselineCloses + 1);
    assert.equal(f.calls.filter(call => call.method === 'thread/resume').length, beforeResume + 1);
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1, 'recovery never replays a turn');
    assert.equal(f.c.state.threadId, 'test-thread');
  } finally {
    await f.c.close();
  }
});

test('browser not-yet-available state does not replace a ready Codex host', async () => {
  const f = await fixture({
    browser: true,
    browserState: {available: false, busy: false, recoveryRequired: false, error: '瀏覽器尚未準備好，請稍後再試。'}
  });
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const baselineHosts = f.hostFactoryCalls,
      baselineCloses = f.hostCloseCalls;
    const beforeResume = f.calls.filter(call => call.method === 'thread/resume').length;
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread'});
    assert.equal(f.hostFactoryCalls, baselineHosts);
    assert.equal(f.hostCloseCalls, baselineCloses);
    assert.equal(f.calls.filter(call => call.method === 'thread/resume').length, beforeResume);
  } finally {
    await f.c.close();
  }
});

test('workspace selection rejects invalid locations without losing the current conversation', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await assert.rejects(f.c.selectWorkspace({path: path.parse(f.root).root}));
    assert.equal(f.c.state.threadId, 'test-thread');
    assert.equal(f.c.state.status, 'ready');
  } finally {
    await f.c.close();
  }
});
test('desktop HTTP denies foreign origins, unauthenticated API and implicit writes; serves UI and worker query without cancellation', async () => {
  let stopArgument = 'not-called';
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    controllerFactory: () => ({
      state: {status: 'idle'},
      sessions: async () => ({sessions: []}),
      workers: async arg => {
        stopArgument = arg;
        return [];
      },
      close: async () => {}
    })
  });
  try {
    assert.equal((await fetch(app.origin + '/api/state')).status, 403);
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    assert.equal(page.status, 303);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    assert.match(await (await fetch(app.origin, {headers: {cookie}})).text(), /K 執行中樞/);
    assert.equal((await fetch(app.origin + '/api/state', {headers: {cookie}})).status, 200);
    assert.equal(
      (await fetch(app.origin + '/api/state', {headers: {cookie, origin: 'https://foreign.example'}})).status,
      403
    );
    assert.equal(
      (
        await fetch(app.origin + '/api/workers', {
          method: 'POST',
          headers: {cookie, 'Content-Type': 'application/json'},
          body: '{}'
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(app.origin + '/api/workers', {
          method: 'POST',
          headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
          body: '{}'
        })
      ).status,
      200
    );
    assert.equal(stopArgument, undefined);
    assert.equal((await fetch(app.origin + '/dsh/design-platform.css', {headers: {cookie}})).status, 403);
  } finally {
    await app.close();
  }
});

test('native review and file search routes preserve the explicit local POST contract', async () => {
  const calls = [];
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    controllerFactory: () => ({
      state: {status: 'ready', workspace: process.cwd()},
      close: async () => {},
      review: async data => {
        calls.push(['review', data]);
        return {started: true};
      },
      fuzzyFileSearch: async data => {
        calls.push(['fuzzyFileSearch', data]);
        return {files: []};
      }
    })
  });
  try {
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const post = (route, body) =>
      fetch(app.origin + route, {
        method: 'POST',
        headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
        body: JSON.stringify(body)
      });
    assert.equal((await fetch(app.origin + '/api/native/review')).status, 403);
    assert.deepEqual(await (await post('/api/native/review', {confirmed: true})).json(), {started: true});
    assert.deepEqual(await (await post('/api/native/files/search', {query: 'foo'})).json(), {files: []});
    assert.deepEqual(calls, [
      ['review', {confirmed: true}],
      ['fuzzyFileSearch', {query: 'foo'}]
    ]);
  } finally {
    await app.close();
  }
});

test('large artifact preview reads only its prefix and download streams without whole-file allocation', async t => {
  const f = await fixture();
  await f.c.open({model: 'gpt-6-astra'});
  const file = path.join(f.root, 'large.txt'),
    size = 3 * 1024 * 1024;
  await writeFile(file, Buffer.alloc(size, 65));
  f.c.state.artifacts = ['large.txt'];
  const original = fs.readFile;
  const mock = t.mock.method(fs, 'readFile', async (target, ...args) => {
    assert.notEqual(path.resolve(String(target)), file, 'HTTP must not buffer the entire artifact');
    return original(target, ...args);
  });
  syncBuiltinESMExports();
  const app = await startDesktop({root: f.root, executable: 'test', port: 0, controllerFactory: () => f.c});
  try {
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    await page.text();
    const url = app.origin + '/api/artifact?path=large.txt';
    const preview = await fetch(url, {headers: {cookie}}).then(r => r.json());
    assert.equal(preview.size, size);
    assert.equal(preview.text.length, 262144);
    assert.equal(preview.truncated, true);
    const download = await fetch(url + '&download=1', {headers: {cookie}});
    assert.equal(Number(download.headers.get('content-length')), size);
    let received = 0;
    for await (const chunk of download.body) received += chunk.length;
    assert.equal(received, size);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await app.close();
  }
});

test('HTTP attachment upload and artifact preview/download preserve bytes and reject unlisted paths', async () => {
  const f = await fixture();
  await f.c.open({model: 'gpt-6-astra'});
  const app = await startDesktop({root: f.root, executable: 'test', port: 0, controllerFactory: () => f.c});
  try {
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const r = await fetch(app.origin + '/api/upload', {
      method: 'POST',
      headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
      body: JSON.stringify({
        threadId: 'test-thread',
        name: '結果.csv',
        base64: Buffer.from('name,total\r\nsynthetic,19\r\n').toString('base64')
      })
    });
    assert.equal(r.status, 200);
    const a = await r.json();
    f.c.state.artifacts = [a.path];
    const preview = await fetch(app.origin + '/api/artifact?path=' + encodeURIComponent(a.path), {headers: {cookie}});
    assert.equal((await preview.json()).text, 'name,total\r\nsynthetic,19\r\n');
    const download = await fetch(app.origin + '/api/artifact?path=' + encodeURIComponent(a.path) + '&download=1', {
      headers: {cookie}
    });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
    assert.equal(await download.text(), 'name,total\r\nsynthetic,19\r\n');
    assert.equal((await fetch(app.origin + '/api/artifact?path=README.md', {headers: {cookie}})).status, 400);
    assert.equal(
      (await fetch(app.origin + '/api/attachment?id=' + a.id + '&download=1', {headers: {cookie}})).status,
      200
    );
    const stopped = await fetch(app.origin + '/api/stop', {
      method: 'POST',
      headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
      body: '{}'
    });
    assert.deepEqual(await stopped.json(), {stopRequested: true});
  } finally {
    await app.close();
  }
});

test('model catalog reads every page, filters hidden entries, and does not start a thread', async () => {
  const f = await fixture({
    modelPages: [
      {
        data: [
          {
            model: 'gpt-5.6-terra',
            displayName: 'Terra',
            hidden: false,
            inputModalities: ['text'],
            supportedReasoningEfforts: []
          },
          {model: 'internal-hidden', displayName: 'Hidden', hidden: true}
        ],
        nextCursor: 'page-2'
      },
      {
        data: [
          {
            model: 'gpt-6-luna',
            displayName: 'Luna',
            hidden: false,
            inputModalities: ['text', 'image'],
            supportedReasoningEfforts: []
          }
        ],
        nextCursor: null
      }
    ]
  });
  try {
    const result = await f.c.models();
    assert.deepEqual(
      result.models.map(item => item.model),
      ['gpt-5.6-terra', 'gpt-6-luna']
    );
    assert.equal(result.models[0].displayName, 'Terra');
    assert.equal(f.calls.filter(call => call.method === 'model/list').length, 2);
    assert.equal(
      f.calls.some(
        call => call.method === 'thread/start' || call.method === 'thread/resume' || call.method === 'turn/start'
      ),
      false
    );
  } finally {
    await f.c.close();
  }
});

test('Terra and Luna can be created with official display metadata and selected effort', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-5.6-terra', effort: 'high'});
    assert.equal(f.c.state.model, 'gpt-5.6-terra');
    assert.equal(f.c.state.modelDisplayName, 'GPT-5.6 Terra');
    assert.deepEqual(f.c.state.inputModalities, ['text', 'image']);
    assert.deepEqual(f.c.state.efforts, ['low', 'high']);
    const terraStart = f.calls.find(call => call.method === 'thread/start');
    assert.equal(terraStart.p.config.model_reasoning_effort, 'high');
    assert.equal(terraStart.p.model_reasoning_effort, undefined);
    await f.c.open({model: 'gpt-6-luna'});
    assert.equal(f.c.state.model, 'gpt-6-luna');
    assert.equal(f.c.state.modelDisplayName, 'GPT-6 Luna');
  } finally {
    await f.c.close();
  }
});

test('unknown model and unsupported effort are rejected before changing the current conversation', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const before = {threadId: f.c.state.threadId, model: f.c.state.model, status: f.c.state.status};
    await assert.rejects(f.c.open({model: 'not-in-picker'}), /未提供指定模型/);
    assert.deepEqual({threadId: f.c.state.threadId, model: f.c.state.model, status: f.c.state.status}, before);
    await assert.rejects(f.c.open({model: 'gpt-6-astra', effort: 'ultra'}), /推理程度目前不可用/);
    assert.deepEqual({threadId: f.c.state.threadId, model: f.c.state.model, status: f.c.state.status}, before);
  } finally {
    await f.c.close();
  }
});

test('text-only model refuses image input without sending an unsupported image part', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-5.3-codex-spark'});
    const image = await f.c.upload({
      threadId: 'test-thread',
      name: 'pixel.png',
      base64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')
    });
    await assert.rejects(f.c.send({text: '讀圖', attachmentIds: [image.id]}), /不支援圖片附件/);
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 0);
  } finally {
    await f.c.close();
  }
});

test('selected GPT worker persists independently of the main model and native configuration preserves authority', async () => {
  const f = await fixture();
  const original = f.host.request;
  f.host.request = async (method, p) =>
    method === 'config/read' ? {config: {developer_instructions: 'Existing user boundary.'}} : original(method, p);
  try {
    await f.c.open({model: 'gpt-5.6-terra', effort: 'high', workerPolicy: {model: 'gpt-6-luna'}});
    const start = f.calls.find(c => c.method === 'thread/start').p;
    assert.equal(start.model, 'gpt-5.6-terra');
    assert.equal(start.config.agents.default_subagent_model, 'gpt-6-luna');
    assert.equal(start.sandbox, 'workspace-write');
    assert.match(start.developerInstructions, /^Existing user boundary\./);
    assert.match(start.developerInstructions, /Delegation is optional/);
    assert.match(start.developerInstructions, /gpt-6-luna/);
    assert.equal((await f.c.sessions()).sessions[0].workerPolicy.model, 'gpt-6-luna');
    assert.equal((await f.c.sessions()).sessions[0].effort, 'high');
    await f.c.selectModel({threadId: 'test-thread', model: 'gpt-6-luna'});
    await f.c.open({model: 'gpt-6-luna', threadId: 'test-thread'});
    assert.equal(f.c.state.workerPolicy.model, 'gpt-6-luna');
    assert.equal(f.calls.filter(c => c.method === 'thread/resume' && c.p.threadId === 'test-thread').length, 0);
    assert.equal(f.calls.find(c => c.method === 'thread/start').p.config.model_reasoning_effort, 'high');
    const before = f.c.state.threadId;
    await assert.rejects(f.c.open({model: 'gpt-5.6-terra', workerPolicy: {model: 'not-available'}}), /未自動換模/);
    assert.equal(f.c.state.threadId, before);
  } finally {
    await f.c.close();
  }
});

test('native subagent activity is tracked and a stop reaches the owned child', async () => {
  const f = await fixture();
  const original = f.host.request;
  let childStopped = false;
  f.host.request = async (method, p) => {
    if (p?.threadId === 'native-child') {
      if (method === 'turn/interrupt') {
        childStopped = true;
        return {};
      }
      if (method === 'thread/read')
        return {
          thread: {
            parentThreadId: 'test-thread',
            status: {type: childStopped ? 'idle' : 'active'},
            turns: [{id: 'native-turn', status: childStopped ? 'interrupted' : 'inProgress'}]
          }
        };
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await f.c.send({text: 'fixture'});
    f.hooks.onEvent({
      method: 'item/completed',
      params: {
        threadId: 'test-thread',
        item: {
          type: 'collabAgentToolCall',
          id: 'spawn',
          tool: 'spawnAgent',
          status: 'completed',
          senderThreadId: 'test-thread',
          receiverThreadIds: ['native-child'],
          agentsStates: {},
          model: 'gpt-6-luna'
        }
      }
    });
    assert.equal(f.c.state.tools.at(-1).name, 'spawnAgent');
    await f.c.stop();
    assert.equal(childStopped, true);
    assert.equal(f.c.state.workers.find(w => w.threadId === 'native-child').status, 'cancelled');
  } finally {
    await f.c.close();
  }
});

test('native review requires confirmation, uses one inline review request, and guards a busy turn', async () => {
  const f = await fixture();
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'review/start') {
      f.calls.push({method, p});
      return {reviewThreadId: p.threadId, turn: {id: 'review-turn'}};
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    await assert.rejects(f.c.review({confirmed: false}), /明確確認/);
    assert.equal(
      f.calls.some(c => c.method === 'review/start'),
      false
    );
    const result = await f.c.review({confirmed: true});
    assert.deepEqual(f.calls.find(c => c.method === 'review/start').p, {
      threadId: 'test-thread',
      target: {type: 'uncommittedChanges'},
      delivery: 'inline'
    });
    assert.deepEqual(result, {reviewThreadId: 'test-thread', turn: {id: 'review-turn'}, started: true});
    assert.equal(f.c.state.busy, true);
    await assert.rejects(f.c.review({confirmed: true}), /尚未就緒或仍有工作/);
    f.hooks.onEvent({
      method: 'turn/completed',
      params: {threadId: 'test-thread', turn: {id: 'review-turn', status: 'completed'}}
    });
    assert.equal(f.c.state.busy, false);
    assert.equal(f.c.state.status, 'completed');
    const second = await f.c.review({confirmed: true});
    assert.equal(second.started, true);
    assert.equal(
      f.c.state.messages.some(message => message.role === 'user'),
      false
    );
  } finally {
    await f.c.close();
  }
});

test('native review reserves the turn before awaiting and does not overwrite an early terminal event', async () => {
  const f = await fixture();
  let release, entered;
  const started = new Promise(r => {
    entered = r;
  });
  const original = f.host.request;
  f.host.request = (method, p) =>
    method === 'review/start'
      ? new Promise(resolve => {
          release = () => resolve({reviewThreadId: p.threadId, turn: {id: 'fast-review'}});
          entered();
        })
      : original(method, p);
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const pending = f.c.review({confirmed: true});
    assert.equal(f.c.state.busy, true);
    await assert.rejects(f.c.review({confirmed: true}), /仍有工作/);
    await started;
    f.hooks.onEvent({method: 'turn/started', params: {threadId: 'test-thread', turn: {id: 'fast-review'}}});
    f.hooks.onEvent({
      method: 'turn/completed',
      params: {threadId: 'test-thread', turn: {id: 'fast-review', status: 'completed'}}
    });
    release();
    const result = await pending;
    assert.equal(result.started, true);
    assert.equal(f.c.state.busy, false);
    assert.equal(f.c.state.status, 'completed');
  } finally {
    await f.c.close();
  }
});

test('native file search pins the root to the active workspace and returns only safe candidate paths', async () => {
  const f = await fixture();
  const original = f.host.request;
  f.host.request = async (method, p) => {
    if (method === 'fuzzyFileSearch') {
      f.calls.push({method, p});
      return {
        files: [
          {
            root: f.root,
            path: path.join(f.root, 'src', 'entry.mjs'),
            file_name: 'entry.mjs',
            match_type: 'file',
            score: 8
          },
          {
            root: f.root,
            path: path.resolve(f.root, '..', 'outside.txt'),
            file_name: 'outside.txt',
            match_type: 'file',
            score: 5
          }
        ]
      };
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const result = await f.c.fuzzyFileSearch({query: '  entry  '});
    assert.deepEqual(f.calls.find(c => c.method === 'fuzzyFileSearch').p, {query: 'entry', roots: [f.root]});
    assert.deepEqual(result.files, [
      {root: f.root, path: path.join(f.root, 'src', 'entry.mjs'), file_name: 'entry.mjs', match_type: 'file', score: 8},
      {
        root: f.root,
        path: path.resolve(f.root, '..', 'outside.txt'),
        file_name: 'outside.txt',
        match_type: 'file',
        score: 5
      }
    ]);
    await assert.rejects(f.c.fuzzyFileSearch({query: 'x'.repeat(257)}), /超過 256/);
  } finally {
    await f.c.close();
  }
});

test('settings shutdown notifies the native owner only after busy resources and HTTP are closed', async () => {
  let resourceClosed = false,
    notifications = 0;
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    controllerFactory: () => ({
      state: {busy: true, status: 'working'},
      async close() {
        await new Promise(r => setTimeout(r, 20));
        resourceClosed = true;
      }
    })
  });
  const notified = new Promise(resolve =>
    app.onClosed(() => {
      notifications++;
      assert.equal(resourceClosed, true);
      resolve();
    })
  );
  const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
  const cookie = page.headers.get('set-cookie').split(';')[0];
  const response = await fetch(app.origin + '/api/shutdown', {
    method: 'POST',
    headers: {cookie, 'content-type': 'application/json', 'X-K-Request': '1'},
    body: '{}'
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).closed, true);
  await notified;
  assert.equal(notifications, 1);
  await app.close();
  assert.equal(notifications, 1);
});

test('Codex persists and restores the selected worker model/effort in native agent defaults', async () => {
  const policy = {model: 'gpt-6.1-sol', effort: 'ultra'};
  const f = await fixture({
    catalog: [
      {model: 'gpt-6-astra', supportedReasoningEfforts: [{reasoningEffort: 'high'}]},
      {model: 'gpt-6.1-sol', supportedReasoningEfforts: [{reasoningEffort: 'ultra'}]}
    ]
  });
  try {
    await f.c.open({model: 'gpt-6-astra', workerPolicy: policy});
    const start = f.calls.find(c => c.method === 'thread/start').p;
    assert.equal(start.config.agents.default_subagent_model, policy.model);
    assert.equal(start.config.agents.default_subagent_reasoning_effort, policy.effort);
    await f.c.send({text: 'fixture prior turn'});
    await f.c.stop();
    await f.c.open({threadId: 'test-thread', model: 'gpt-6-astra', effort: 'high'});
    assert.deepEqual(f.c.state.workerPolicy, policy);
    assert.deepEqual((await f.c.sessions()).sessions[0].workerPolicy, policy);
    const resume = f.calls.findLast(c => c.method === 'thread/resume').p;
    assert.equal(resume.config.agents.default_subagent_model, policy.model);
    assert.equal(resume.config.agents.default_subagent_reasoning_effort, policy.effort);
  } finally {
    await f.c.close();
  }
});

test('Codex receives Google Ops connector without replacing Flash MCP or native permissions', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.root, 'google_ops_worker'), {recursive: true});
    await mkdir(path.join(f.root, '.venv/Scripts'), {recursive: true});
    await writeFile(path.join(f.root, 'google_ops_worker/google_ops_client.py'), '# fixture');
    await writeFile(path.join(f.root, '.venv/Scripts/python.exe'), 'fixture');
    await mkdir(path.join(f.root, '.runtime'), {recursive: true});
    await writeFile(path.join(f.root, '.runtime/google-ops.json'), JSON.stringify({directory: f.root}));
    await f.c.open({model: 'gpt-6-astra', accessMode: 'read-only'});
    const call = f.calls.find(c => c.method === 'thread/start').p;
    assert.ok(call.config.mcp_servers.k_google_ops.args.includes(f.root));
    assert.ok(call.config.mcp_servers.k_gemini.url);
    assert.equal(call.sandbox, 'read-only');
  } finally {
    await f.c.close();
  }
});

test('Codex gives Desktop Control only in full access and replaces the host when a switch changes it', async () => {
  const f = await fixture();
  try {
    const exe = path.join(f.root, 'windows-mcp.exe');
    await writeFile(exe, 'fixture');
    await mkdir(path.join(f.root, '.runtime'), {recursive: true});
    await writeFile(path.join(f.root, '.runtime/desktop-control.json'), JSON.stringify({executable: exe}));
    const desktop = await desktopControlMcp({root: f.root, fullAccess: true});

    await f.c.open({model: 'gpt-6-astra', accessMode: 'danger-full-access', permissionConfirmed: true});
    const start = f.calls.find(c => c.method === 'thread/start').p;
    assert.deepEqual(start.config.mcp_servers.k_desktop, {...desktop, startup_timeout_sec: 30});
    assert.ok(start.developerInstructions.includes(DESKTOP_CONTROL_GUIDANCE));
    await f.c.send({text: 'fixture prior turn'});
    await f.c.stop();
    f.c.state.status = 'completed';

    // A loaded thread keeps its MCP processes on resume, so the downgrade must use a new app-server.
    const hosts = f.hostFactoryCalls,
      closes = f.hostCloseCalls;
    await f.c.send({text: '改唯讀', accessMode: 'read-only'});
    assert.equal(f.hostFactoryCalls, hosts + 1);
    assert.equal(f.hostCloseCalls, closes + 1);
    const resume = f.calls.findLast(c => c.method === 'thread/resume').p;
    assert.equal(resume.config.mcp_servers.k_desktop.enabled, false);
    assert.ok(!resume.developerInstructions.includes(DESKTOP_CONTROL_GUIDANCE));
    await f.c.stop();
    f.c.state.status = 'completed';

    // A switch that leaves desktop control unchanged keeps the existing host.
    await f.c.send({text: '改要求核准', accessMode: 'workspace-write'});
    assert.equal(f.hostFactoryCalls, hosts + 1);
  } finally {
    await f.c.close();
  }
});

test('a read-only Codex fork releases the full-access parent host before creating the child', async () => {
  const f = await fixture();
  try {
    const exe = path.join(f.root, 'windows-mcp.exe');
    await writeFile(exe, 'fixture');
    await mkdir(path.join(f.root, '.runtime'), {recursive: true});
    await writeFile(path.join(f.root, '.runtime/desktop-control.json'), JSON.stringify({executable: exe}));
    await f.c.open({model: 'gpt-6-astra', accessMode: 'danger-full-access', permissionConfirmed: true});
    f.c.state.messages = [{id: 'fork-point', role: 'assistant', turnId: 'turn-fork', partial: false}];
    const request = f.host.request;
    f.host.request = async (method, p) => {
      if (method === 'thread/fork') return (f.calls.push({method, p}), {thread: {id: 'fork-child'}});
      if (method === 'thread/read')
        return {
          thread: {
            turns: [
              {id: 'turn-fork', status: 'completed', items: [{id: 'fork-point', type: 'agentMessage', text: '完成'}]}
            ]
          }
        };
      return request(method, p);
    };
    const beforeFork = f.hostFactoryCalls;
    await f.c.fork({messageId: 'fork-point', accessMode: 'read-only'});
    assert.equal(f.hostFactoryCalls, beforeFork + 1);
    assert.equal(f.calls.find(c => c.method === 'thread/fork').p.config.mcp_servers.k_desktop.enabled, false);

    const hosts = f.hostFactoryCalls;
    await f.c.open({model: 'gpt-6-astra', threadId: 'test-thread', accessMode: 'read-only'});
    assert.equal(f.hostFactoryCalls, hosts, 'the old full-access parent is no longer loaded on the child host');
    const reopen = f.calls.findLast(c => c.method === 'thread/start' || c.method === 'thread/resume').p;
    assert.equal(reopen.config.mcp_servers.k_desktop.enabled, false);
  } finally {
    await f.c.close();
  }
});

test('a cancelled full-access Codex resume still counts as loaded with Desktop Control', async () => {
  const f = await fixture();
  try {
    const exe = path.join(f.root, 'windows-mcp.exe');
    await writeFile(exe, 'fixture');
    await mkdir(path.join(f.root, '.runtime'), {recursive: true});
    await writeFile(path.join(f.root, '.runtime/desktop-control.json'), JSON.stringify({executable: exe}));
    await f.c.open({model: 'gpt-6-astra'});
    await saveMainSession(f.root, {
      threadId: 'saved-b',
      model: 'gpt-6-astra',
      workspace: f.root,
      title: 'B',
      accessMode: 'danger-full-access',
      codexSession: {nativeThreadId: 'saved-b', hasSubmitted: true}
    });
    let sent, release;
    const request = f.host.request;
    f.host.request = async (method, p) => {
      if (method !== 'thread/resume' || p.threadId !== 'saved-b' || release) return request(method, p);
      f.calls.push({method, p});
      await new Promise(r => {
        release = r;
        sent();
      });
      return {thread: {id: 'saved-b'}};
    };
    const resumeSent = new Promise(r => (sent = r));
    const opening = f.c.open({model: 'gpt-6-astra', threadId: 'saved-b'});
    await resumeSent;
    await f.c.stop();
    await assert.rejects(opening, /已取消連線/);
    release();

    // The native side may have finished loading B with k_desktop after the cancel.
    const hosts = f.hostFactoryCalls;
    await f.c.open({model: 'gpt-6-astra', threadId: 'saved-b', accessMode: 'read-only'});
    assert.equal(f.hostFactoryCalls, hosts + 1);
  } finally {
    await f.c.close();
  }
});

test('native child activity survives status reads while its parent stays idle and never starts another turn', async () => {
  const f = await fixture();
  const original = f.host.request;
  let ended = false;
  f.host.request = async (method, p) => {
    if (p?.threadId === 'observed-child' && method === 'thread/read')
      return {
        thread: {
          parentThreadId: 'test-thread',
          status: {type: ended ? 'idle' : 'active'},
          turns: [{id: 'child-turn', status: ended ? 'completed' : 'inProgress'}]
        }
      };
    if (p?.threadId === 'observed-child' && method === 'turn/interrupt') {
      ended = true;
      return {};
    }
    return original(method, p);
  };
  try {
    await f.c.open({model: 'gpt-6-astra'});
    f.hooks.onEvent({
      method: 'item/started',
      params: {
        threadId: 'test-thread',
        item: {id: 'child-announcement', type: 'subAgentActivity', agentThreadId: 'observed-child', kind: 'started'}
      }
    });
    await f.c.workers();
    const before = f.calls.filter(c => c.method === 'turn/start').length;
    f.hooks.onEvent({method: 'turn/started', params: {threadId: 'observed-child', turn: {id: 'child-turn'}}});
    f.hooks.onEvent({
      method: 'item/reasoning/textDelta',
      params: {threadId: 'observed-child', turnId: 'child-turn', delta: 'work'}
    });
    await f.c.workers();
    const at = f.c.state.workers[0].activity.lastEventAt;
    assert.equal(typeof at, 'number');
    assert.equal(f.c.state.busy, false);
    f.hooks.onEvent({method: 'thread/tokenUsage/updated', params: {threadId: 'observed-child'}});
    await f.c.workers();
    assert.equal(f.c.state.workers[0].activity.lastEventAt, at);
    f.hooks.onEvent({
      method: 'item/reasoning/textDelta',
      params: {threadId: 'foreign', turnId: 'child-turn', delta: 'foreign'}
    });
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, before);
  } finally {
    ended = true;
    await f.c.close();
  }
});

test('Codex confirms pre-dispatch rejection while attempted delivery stays unknown', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.c.send({text: 'fake'}), e => e.notSent === true);
    await f.c.open({model: 'gpt-6-astra'});
    await assert.rejects(f.c.send({text: ''}), e => e.notSent === true);
    await assert.rejects(f.c.send({text: 'fake', attachmentIds: ['missing']}), e => e.notSent === true);
    const request = f.host.request;
    f.host.request = async (method, p) => {
      if (method === 'turn/start') throw Error('unknown native delivery');
      return request(method, p);
    };
    await assert.rejects(f.c.send({text: 'fake'}), e => e.notSent !== true);
    assert.equal(f.c.state.status, 'uncertain');
  } finally {
    await f.c.close();
  }
});

test('cold Codex history is exposed before native resume and metadata saves preserve sidebar order', async () => {
  const f = await fixture();
  try {
    await saveMainSession(f.root, {
      threadId: 'test-thread',
      model: 'gpt-6-astra',
      workspace: f.root,
      title: 'old room'
    });
    const before = (await listMainSessions(f.root)).sessions[0].sortAt;
    let preview;
    await f.c.open(
      {model: 'gpt-6-astra', threadId: 'test-thread'},
      {
        onHistory: async state => {
          preview = structuredClone(state.messages);
          assert.equal(
            f.calls.some(x => x.method === 'thread/resume'),
            false
          );
          assert.equal(state.busy, false);
        }
      }
    );
    assert.equal(preview.at(-1).text, '原回答');
    assert.equal((await listMainSessions(f.root)).sessions[0].sortAt, before);
    await f.c.send({text: 'new activity'});
    assert.ok((await listMainSessions(f.root)).sessions[0].sortAt >= before);
  } finally {
    await f.c.close();
  }
});

test('Codex sends and steers attachment-only input without inventing user text', async () => {
  const f = await fixture();
  try {
    const {threadId} = await f.c.open({model: 'gpt-6-astra'});
    for (const input of [
      {text: ''},
      {text: '   '},
      {text: null, attachmentIds: ['fake']},
      {text: 'x'.repeat(32001), attachmentIds: ['fake']}
    ])
      await assert.rejects(f.c.send(input), /訊息/);
    const image = await f.c.upload({
      threadId,
      name: 'pixel.png',
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY9kAAAAASUVORK5CYII='
    });
    await assert.rejects(f.c.send({text: '', attachmentIds: ['missing']}));
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 0);
    await f.c.send({attachmentIds: [image.id]});
    const send = f.calls.findLast(c => c.method === 'turn/start');
    assert.equal(send.p.input[1].type, 'localImage');
    assert.ok(send.p.input[0].text.startsWith('\n\n<K_ATTACHMENT_CONTEXT>'));
    assert.equal(f.c.state.messages.find(m => m.role === 'user').text, '');
    assert.equal(f.c.state.title, 'pixel.png');
    const prior = f.host.request;
    f.host.request = async (method, p) => {
      if (method === 'turn/steer') {
        f.calls.push({method, p});
        return {turnId: p.expectedTurnId};
      }
      return prior(method, p);
    };
    await assert.rejects(f.c.steer({text: '   '}), /修正/);
    await f.c.steer({text: '', attachmentIds: [image.id]});
    const steer = f.calls.findLast(c => c.method === 'turn/steer');
    assert.equal(steer.p.input[1].type, 'localImage');
    assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 1);
  } finally {
    await f.c.close();
  }
});

test('Codex sends and steers a recording natively only while the selected model lists audio', async () => {
  const f = await fixture();
  try {
    const prior = f.host.request;
    f.host.request = async (method, p) => {
      if (method === 'turn/steer') {
        f.calls.push({method, p});
        return {turnId: p.expectedTurnId};
      }
      const value = await prior(method, p);
      return method === 'model/list'
        ? {
            ...value,
            data: value.data.map(row =>
              row.model === 'gpt-6-astra' ? {...row, inputModalities: ['text', 'image', 'audio']} : row
            )
          }
        : value;
    };
    const {threadId} = await f.c.open({model: 'gpt-6-astra'});
    const clip = await f.c.upload({threadId, name: 'clip.mp3', base64: 'SUQzBAAAAAAA'});
    const last = method => f.calls.findLast(c => c.method === method).p.input;
    for (const [model, audio] of [
      ['gpt-6-astra', true],
      ['gpt-6-luna', false],
      ['gpt-6-astra', true]
    ]) {
      if (f.c.state.model !== model) await f.c.selectModel({threadId, model, confirmed: true});
      await f.c.send({text: '聽', attachmentIds: [clip.id]});
      await f.c.steer({text: '再聽', attachmentIds: [clip.id]});
      for (const input of [last('turn/start'), last('turn/steer')]) {
        assert.match(input[0].text, /source\.mp3/);
        assert.deepEqual(
          input.slice(1).map(item => [item.type, path.isAbsolute(item.path), path.basename(item.path)]),
          audio ? [['localAudio', true, 'source.mp3']] : []
        );
      }
      f.hooks.onEvent({method: 'turn/completed', params: {threadId, turn: {id: 'turn-1', status: 'completed'}}});
      assert.equal(f.c.state.busy, false);
    }
  } finally {
    await f.c.close();
  }
});

test('discussion host turn uses existing Codex native ID and its isolated interrupt keeps the host usable', async () => {
  const f = await fixture();
  try {
    await f.c.open({model: 'gpt-6-astra'});
    const initial = f.hostFactoryCalls,
      closedBefore = f.hostCloseCalls,
      bindings = [];
    await f.c.send({
      text: 'internal host',
      discussionTurn: {id: 'discussion-host-test', bind: async b => bindings.push(b)}
    });
    assert.equal(f.calls.findLast(c => c.method === 'turn/start').p.threadId, 'test-thread');
    assert.equal(f.c.state.messages.at(-1).groupId, 'discussion-host-test');
    assert.equal(bindings.at(-1).turnId, 'turn-1');
    await f.c.interruptDiscussion('discussion-host-test');
    assert.equal(f.hostCloseCalls, closedBefore);
    assert.equal(f.c.state.busy, false);
    await f.c.send({text: 'ordinary continuation'});
    assert.equal(f.hostFactoryCalls, initial);
    assert.notEqual(f.c.state.messages.at(-1).groupId, 'discussion-host-test');
    await f.c.stop();
  } finally {
    await f.c.close();
  }
});
