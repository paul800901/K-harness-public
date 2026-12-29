import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createConversationController} from '../src/conversation-controller.mjs';
import {saveMainSession, listMainSessions} from '../src/main-sessions.mjs';
import {startDesktop} from '../src/desktop-server.mjs';
import {createFollowUpPreference} from '../src/follow-up-preference.mjs';
import {remoteRouteAllowed} from '../src/remote-access.mjs';
import {scratchBase} from './scratch.mjs';

const base = scratchBase;
const codexModel = 'gpt-6-astra',
  claudeModel = 'claude-opus-5-5';
async function fixture({
  beforeOpen = async () => {},
  browserRequest = async () => ({available: true, busy: false}),
  browserEndTurn,
  closeFailure = () => false,
  onStateChange = () => {}
} = {}) {
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'concurrent-conversations-'));
  let seq = 0,
    notifications = 0;
  const native = [],
    saved = new Map();
  let roomTools;
  const factory =
    provider =>
    ({onChange, roomTools: tools}) => {
      roomTools = tools;
      const state = {
        provider,
        status: 'idle',
        workspace: root,
        threadId: null,
        title: '',
        model: null,
        busy: false,
        messages: [],
        questions: [],
        workers: [],
        artifacts: [],
        usage: {},
        accessMode: provider === 'claude' ? 'claude-manual' : 'workspace-write'
      };
      const calls = [];
      const notify = scope => onChange(state, scope);
      const persist = async () => {
        saved.set(state.threadId, structuredClone(state));
        await saveMainSession(root, {...state, model: state.model ?? codexModel});
      };
      const c = {
        state,
        calls,
        closed: 0,
        failOpen: false,
        async models() {
          return {models: [{model: codexModel, supportedReasoningEfforts: [{reasoningEffort: 'high'}]}]};
        },
        async usage() {
          return state.usage;
        },
        async selectWorkspace({path}) {
          calls.push(['workspace', path]);
          assert.equal(state.busy, false);
          state.workspace = path;
          return {workspace: path};
        },
        async open(data, {relocation} = {}) {
          await beforeOpen(data, relocation);
          calls.push(['open', data]);
          if (data.threadId === 'will-fail') throw Error('fixture connection failure');
          assert.equal(state.busy, false);
          const threadId = data.threadId ?? `${provider}-${++seq}`;
          Object.assign(
            state,
            saved.get(threadId) ?? {messages: [], title: ''},
            {model: data.model, threadId, status: 'ready', busy: false, questions: []},
            relocation ?? {}
          );
          await persist();
          notify();
          return {threadId};
        },
        async send(data) {
          calls.push(['send', data]);
          assert.equal(state.busy, false);
          state.busy = true;
          state.status = 'working';
          state.messages.push({id: `user-${seq}-${state.messages.length}`, role: 'user', text: data.text});
          await persist();
          notify();
          return {sent: true};
        },
        async finish(text = 'finished') {
          state.messages.push({id: `assistant-${seq}-${state.messages.length}`, role: 'assistant', text});
          state.busy = false;
          state.status = 'completed';
          await persist();
          notify();
        },
        async stop() {
          calls.push(['stop']);
          state.busy = false;
          state.status = 'interrupted';
          state.questions = [];
          notify();
          return {stopped: true};
        },
        async workers() {
          calls.push(['workers']);
          return state.workers;
        },
        async answer(data) {
          calls.push(['answer', data]);
          if (!state.questions.find(q => q.id === data.id)) throw Error('stale approval');
          state.questions = state.questions.filter(q => q.id !== data.id);
          notify();
          return {answered: true};
        },
        async upload(data) {
          calls.push(['upload', data]);
          return {id: data.name};
        },
        async artifact(name) {
          return {name, bytes: Buffer.from(state.threadId), contentType: 'text/plain', isText: true};
        },
        async artifactSource(name) {
          const file = path.join(root, `${state.threadId}-${name}`);
          await writeFile(file, state.threadId);
          return {path: file, name, contentType: 'text/plain', isText: true, size: Buffer.byteLength(state.threadId)};
        },
        async attachmentFile(id) {
          return this.artifact(id);
        },
        async selectModel(data) {
          state.model = data.model;
          await persist();
          notify();
          return {model: data.model};
        },
        async metadata(data) {
          const row = (await listMainSessions(root)).sessions.find(row => row.threadId === data.threadId);
          await saveMainSession(root, {...row, ...data});
          if (state.threadId === data.threadId) Object.assign(state, data);
          notify();
          return data;
        },
        async fork(data) {
          calls.push(['fork', data]);
          state.threadId = `${provider}-${++seq}`;
          await persist();
          return {threadId: state.threadId};
        },
        async close() {
          calls.push(['close']);
          if (closeFailure(state)) throw Error('close failure');
          c.closed++;
          state.busy = false;
          state.status = 'offline';
          notify();
        },
        notify
      };
      for (const method of ['compact', 'goal', 'steer', 'review', 'fuzzyFileSearch', 'directories'])
        c[method] = async data => {
          calls.push([method, data]);
          return {};
        };
      native.push(c);
      return c;
    };
  const controller = createConversationController({
    root,
    codexFactory: factory('codex'),
    claudeFactory: factory('claude'),
    geminiFactory: factory('gemini'),
    inspect: async () => ({available: true}),
    browserRequest,
    browserEndTurn,
    onChange: () => {
      notifications++;
      onStateChange();
    }
  });
  return {
    root,
    controller,
    native,
    get roomTools() {
      return roomTools;
    },
    get notifications() {
      return notifications;
    },
    room: id => native.find(c => c.state.threadId === id)
  };
}
const eventually = async check => {
  const end = Date.now() + 2500;
  while (!check()) {
    if (Date.now() > end) throw Error('condition timed out');
    await new Promise(r => setTimeout(r, 20));
  }
};

test('logout reserves every work entry, refuses live workers and keeps native history for reopening', async () => {
  const f = await fixture();
  try {
    const {threadId} = await f.controller.open({model: claudeModel});
    const room = f.room(threadId);
    room.state.workers = [{status: 'running', settled: false}];
    let changes = 0;
    await assert.rejects(
      f.controller.withAccountChange('claude', async () => {
        changes++;
      }),
      /還有工作/
    );
    assert.equal(changes, 0);
    room.state.workers = [];
    let release, entered;
    const started = new Promise(resolve => {
      entered = resolve;
    });
    const pending = f.controller.withAccountChange('claude', async () => {
      entered();
      await new Promise(resolve => {
        release = resolve;
      });
      changes++;
    });
    await started;
    await assert.rejects(f.controller.send({threadId, text: 'must not send'}), /正在登出/);
    await assert.rejects(f.controller.open({model: codexModel}), /正在登出/);
    await assert.rejects(
      f.controller.withAccountChange('codex', async () => {
        changes++;
      }),
      /正在登出/
    );
    release();
    await pending;
    assert.equal(changes, 1);
    assert.equal(
      room.calls.some(([method]) => method === 'send'),
      false
    );
    assert.equal(
      (await listMainSessions(f.root)).sessions.some(row => row.threadId === threadId),
      true
    );
    await f.controller.open({threadId, model: claudeModel});
    await f.controller.send({threadId, text: 'explicit work after login'});
  } finally {
    await f.controller.close();
  }
});

test('logout never reaches credential removal when idle client shutdown fails', async () => {
  let fail = false, removals = 0;
  const f = await fixture({closeFailure: state => fail && state.provider === 'claude'});
  try {
    const {threadId} = await f.controller.open({model: claudeModel});
    fail = true;
    await assert.rejects(f.controller.withAccountChange('claude', async () => { removals++; }), /close failure/);
    assert.equal(removals, 0);
    fail = false;
    await f.controller.open({threadId, model: claudeModel});
    await f.controller.send({threadId, text: 'mutex released after failure'});
  } finally { fail = false; await f.controller.close(); }
});

test('logout reads native workers and rechecks activity immediately before each idle close', async () => {
  let trigger = false, room;
  const f = await fixture({closeFailure: state => {
    if (trigger && !state.threadId) room.state.busy = true;
    return false;
  }});
  let removals = 0;
  try {
    const {threadId} = await f.controller.open({model: claudeModel});
    room = f.room(threadId);
    const readWorkers = room.workers;
    room.workers = async () => [{status: 'running', settled: false}];
    await assert.rejects(f.controller.withAccountChange('claude', async () => { removals++; }), /子代理狀態/);
    assert.equal(room.closed, 0);
    room.workers = readWorkers;
    trigger = true;
    await assert.rejects(f.controller.withAccountChange('claude', async () => { removals++; }), /還有工作/);
    assert.equal(room.closed, 0, 'a turn that starts while another idle client closes is not interrupted');
    assert.equal(removals, 0);
  } finally { trigger = false; if (room) room.state.busy = false; await f.controller.close(); }
});

test('desktop file menu resolves the original room after switching and rejects unrelated destinations', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel});
    const file = path.join(f.root, 'original.md');
    await f.room(a.threadId).finish(`[檔案](<${file}>)`);
    const b = await c.open({model: claudeModel});
    assert.equal(c.messageFilePath(file, {threadId: a.threadId}), file);
    assert.throws(() => c.messageFilePath(file, {threadId: b.threadId}), /本聊天室/);
    assert.throws(() => c.messageFilePath(path.join(f.root, 'other.md'), {threadId: a.threadId}), /本聊天室/);
  } finally {
    await c.close();
  }
});

test('history invalidation follows the selected room, not background activity or quota', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel});
    const b = await c.open({model: codexModel});
    const version = c.historyVersion;
    f.room(a.threadId).state.messages.push({id: 'background', text: 'new'});
    f.room(a.threadId).notify();
    assert.equal(c.historyVersion, version);
    await c.usage();
    assert.equal(c.historyVersion, version);
    f.room(b.threadId).state.messages.push({id: 'selected', text: 'new'});
    f.room(b.threadId).notify('messages');
    const textUpdate = c.historyVersion;
    assert.notEqual(textUpdate.messages, version.messages);
    assert.equal(textUpdate.tools, version.tools);
    f.room(b.threadId).notify('output');
    const output = c.historyVersion;
    assert.equal(output.toolMetadata, textUpdate.toolMetadata);
    assert.notEqual(output.tools, textUpdate.tools);
    assert.equal(output.messages, textUpdate.messages);
    f.room(b.threadId).notify('tools');
    assert.notEqual(c.historyVersion.toolMetadata, output.toolMetadata);
    const both = c.historyVersion;
    assert.notEqual(both.tools, version.tools);
    assert.equal(both.messages, textUpdate.messages);
    f.room(b.threadId).notify('fields');
    assert.equal(c.historyVersion.tools, both.tools);
    assert.equal(c.historyVersion.messages, both.messages);
    f.room(b.threadId).notify();
    const next = c.historyVersion;
    assert.notEqual(next.tools, both.tools);
    assert.notEqual(next.messages, both.messages);
    f.room(b.threadId).notify('tools');
    f.room(b.threadId).notify('messages');
    for (const key of ['tools', 'toolMetadata', 'messages']) assert.notEqual(c.historyVersion[key], next[key]);
    await c.open({model: codexModel, threadId: a.threadId});
    assert.notEqual(c.historyVersion, next);
    assert.equal(c.state.messages.at(-1).id, 'background');
  } finally {
    await c.close();
  }
});

test('Flash worker detail projection never searches native tool history without a native thread ID', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel}),
      room = f.room(a.threadId);
    room.state.workers = [{requestId: 'flash', provider: 'gemini', status: 'running', settled: false}];
    room.state.tools = [
      {
        get id() {
          assert.fail('Flash must not scan native tools');
        }
      }
    ];
    assert.equal(c.state.workerDetails[0].requestId, 'flash');
    room.state.tools = [];
  } finally {
    await c.close();
  }
});

test('a slow scoped submission cancels an idle probe before the native busy flag changes', async () => {
  const f = await fixture(),
    c = f.controller,
    entered = Promise.withResolvers(),
    read = Promise.withResolvers(),
    sending = Promise.withResolvers(),
    accepted = Promise.withResolvers();
  let submission;
  try {
    const a = await c.open({model: codexModel}),
      owner = f.room(a.threadId);
    for (let i = 0; i < 3; i++) await c.open({model: codexModel});
    owner.workers = async () => {
      entered.resolve();
      return read.promise;
    };
    await c.open({model: codexModel});
    await entered.promise;
    const original = owner.send;
    owner.send = async data => {
      sending.resolve();
      await accepted.promise;
      return original(data);
    };
    submission = c.send({...a, text: 'only this explicit submission'});
    await sending.promise;
    assert.equal(owner.state.busy, false);
    read.resolve([]);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(owner.closed, 0);
    accepted.resolve();
    await submission;
    assert.equal(owner.calls.filter(([method]) => method === 'send').length, 1);
    assert.equal(owner.state.busy, true);
  } finally {
    read.resolve([]);
    accepted.resolve();
    await submission;
    await c.close();
  }
});

test('global worker count follows live rooms, not the selection, history, or background commands', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    assert.deepEqual(c.state.workerActivity, {running: 0, uncertain: false, unconfirmed: 0});
    const a = await c.open({model: codexModel}),
      source = f.room(a.threadId);
    source.state.workers = [
      {provider: 'codex', status: 'running'},
      {provider: 'gemini', status: 'running'},
      ...['starting', 'pending', 'completed', 'failed', 'cancelled', 'stopped', 'interrupted'].map(status => ({
        status
      })),
      {status: 'running', settled: true},
      {kind: 'command', status: 'running'}
    ];
    source.notify();
    const b = await c.open({model: claudeModel}),
      other = f.room(b.threadId);
    other.state.workers = [{provider: 'claude-native', status: 'running'}];
    other.notify();
    assert.deepEqual(c.state.workerActivity, {running: 3, uncertain: false, unconfirmed: 0});
    assert.equal(c.state.workers.length, 1, 'Selected-room details stay separate');
    await c.selectWorkspace({path: f.root});
    assert.equal(c.state.threadId, null);
    assert.deepEqual(c.state.workerActivity, {running: 3, uncertain: false, unconfirmed: 0});
    source.state.workers[0].status = 'completed';
    source.notify();
    assert.deepEqual(c.state.workerActivity, {running: 2, uncertain: false, unconfirmed: 0});
    other.state.workers[0].status = 'failed';
    other.notify();
    source.state.workers[1].status = 'cancelled';
    source.notify();
    assert.deepEqual(c.state.workerActivity, {running: 0, uncertain: false, unconfirmed: 0});
    assert.equal(
      source.calls.some(([name]) => name === 'workers'),
      false,
      'Projection does not add polling'
    );
  } finally {
    await c.close();
  }
});

test('unknown workers and disconnected hidden owners do not advertise a trustworthy zero or stale running count', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel}),
      source = f.room(a.threadId);
    source.state.workers = [{status: 'running'}, {status: 'unresolved'}];
    await c.open({model: claudeModel});
    assert.deepEqual(c.state.workerActivity, {running: 1, uncertain: true, unconfirmed: 1});
    source.state.workers[1] = {status: 'unavailable'};
    source.notify();
    assert.equal(c.state.workerActivity.uncertain, true);
    source.state.workers[1] = {status: 'completed', settled: true};
    source.state.status = 'offline';
    source.notify();
    assert.deepEqual(c.state.workerActivity, {running: 0, uncertain: true, unconfirmed: 1});
    source.state.status = 'ready';
    source.state.workers[0].status = 'completed';
    source.notify();
    assert.deepEqual(c.state.workerActivity, {running: 0, uncertain: false, unconfirmed: 0});
  } finally {
    await c.close();
  }
});

test('seven live workers remain counted even when another room has unconfirmed work', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel}),
      source = f.room(a.threadId);
    source.state.workers = Array.from({length: 7}, (_, n) => ({
      requestId: `live-${n}`,
      provider: 'gemini',
      status: 'running',
      settled: false
    }));
    const b = await c.open({model: claudeModel}),
      other = f.room(b.threadId);
    other.state.workers = [{status: 'unresolved'}, {status: 'running'}, {status: 'completed', settled: true}];
    other.state.status = 'offline';
    assert.deepEqual(c.state.workerActivity, {running: 7, uncertain: true, unconfirmed: 2});
    const before = source.calls.length;
    await c.open({threadId: a.threadId, model: codexModel});
    assert.deepEqual(c.state.workerActivity, {running: 7, uncertain: true, unconfirmed: 2});
    assert.equal(source.calls.length, before, 'view switch does not rerun jobs');
  } finally {
    await c.close();
  }
});

test('unowned historical work remains unresolved but is separate from current execution and waiting', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel}),
      source = f.room(a.threadId);
    const note = {
      summary: '人工查核註記：原結果仍未知。',
      evidence: '假資料依據；不證明完成或停止。',
      reviewedAt: '2026-10-07T01:02:03.000Z'
    };
    source.state.workers = [
      {
        requestId: 'old',
        provider: 'gemini',
        status: 'unresolved',
        settled: false,
        executionUnowned: true,
        reconciliation: note
      },
      {requestId: 'old-unreviewed', provider: 'gemini', status: 'unresolved', settled: false, executionUnowned: true},
      {requestId: 'live', provider: 'gemini', status: 'running', settled: false},
      {requestId: 'unknown', provider: 'gemini', status: 'unresolved', settled: false, reconciliation: note},
      {requestId: 'ended', status: 'completed', settled: true, executionUnowned: true}
    ];
    source.notify();
    assert.deepEqual(c.state.workerActivity, {running: 1, uncertain: true, unconfirmed: 1, historicalUnconfirmed: 1});
    // Sidebar waiting badge: owned unfinished workers only (live + unresolved), not old or ended tickets.
    assert.equal(c.state.conversationActivity.find(row => row.threadId === a.threadId).pendingWorkers, 2);
    const old = c.state.workerDetails.find(row => row.requestId === 'old');
    assert.equal(old.executionUnowned, true);
    assert.equal(old.settled, false);
    assert.equal(old.status, 'unresolved');
    assert.deepEqual(old.reconciliation, note);
    const unreviewed = c.state.workerDetails.find(row => row.requestId === 'old-unreviewed');
    assert.equal(unreviewed.status, 'unresolved');
    assert.equal(unreviewed.reconciliation, undefined);
    const ownedWithNote = c.state.workerDetails.find(row => row.requestId === 'unknown');
    assert.equal(ownedWithNote.status, 'unresolved');
    assert.equal(ownedWithNote.settled, false);
    assert.deepEqual(ownedWithNote.reconciliation, note);
    source.state.workers = source.state.workers.filter(row => row.requestId === 'old');
    source.notify();
    assert.deepEqual(c.state.workerActivity, {running: 0, uncertain: false, unconfirmed: 0});
    assert.equal(c.state.conversationActivity.find(row => row.threadId === a.threadId).pendingWorkers, 0);
    source.state.status = 'offline';
    source.notify();
    assert.equal(c.state.workerActivity.historicalUnconfirmed, undefined);
    assert.equal(
      source.calls.some(([name]) => ['workers', 'stop', 'send'].includes(name)),
      false,
      'Projection neither polls nor stops/replays work'
    );
  } finally {
    await c.close();
  }
});

test('worker details retain the first matching activity across native, shared and direct records', async () => {
  const f = await fixture(), c = f.controller;
  try {
    const a = await c.open({model: codexModel}), source = f.room(a.threadId);
    source.state.workers = ['a', 'b', 'c', 'd', 'none'].map(threadId => ({threadId, requestId: threadId}));
    source.state.tools = [
      {id: 'native:a', details: {path: 'first'}},
      {id: 'group', details: {threadIds: ['a', 'b', 'c'], task: 'shared'}},
      {id: 'single', details: {threadId: 'd', task: 'direct'}},
      {id: 'native:b', details: {task: 'later'}}
    ];
    assert.deepEqual(c.state.workerDetails.map(row => row.task), ['first', 'shared', 'shared', 'direct', undefined]);
    source.state.tools[1].details.task = 'changed';
    assert.equal(c.state.workerDetails[1].task, 'changed');
  } finally {
    await c.close();
  }
});

test('global worker details project only unresolved rows with their owning room and evidence', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel}),
      source = f.room(a.threadId);
    source.state.title = '原生工人來源聊天室';
    source.state.tools = [
      {
        id: 'native:child-thread',
        name: 'GPT 子代理',
        status: 'running',
        details: {threadId: 'child-thread', path: '/agent'},
        createdAt: '2026-10-06T01:02:03.000Z'
      }
    ];
    source.state.workers = [
      {
        requestId: 'codex:child-thread',
        threadId: 'child-thread',
        provider: 'codex',
        model: 'gpt-6.1-sol',
        agentNickname: 'reviewer',
        lastReadAt: '2026-10-06T01:04:05.000Z',
        status: 'running',
        settled: false
      },
      {
        requestId: 'flash-job',
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        task: '檢查候選樣式',
        status: 'running',
        settled: false
      },
      {requestId: 'unknown-job', provider: 'gemini', status: 'unresolved', settled: false, error: '讀回失敗'},
      {
        requestId: 'object-error-job',
        provider: 'gemini',
        status: 'unresolved',
        settled: false,
        error: {message: '不可直接render'}
      },
      {requestId: 'finished-job', provider: 'gemini', status: 'completed', settled: true},
      {requestId: 'background-command', kind: 'command', status: 'running', settled: false}
    ];
    source.notify();
    const b = await c.open({model: claudeModel});
    const rows = c.state.workerDetails;
    assert.equal(c.state.threadId, b.threadId, 'selected room remains independent of global details');
    assert.equal(rows.length, 5, 'terminal rows stay available; background commands are omitted');
    const native = rows.find(row => row.requestId === 'codex:child-thread');
    assert.equal(native.conversationId, a.threadId);
    assert.equal(native.conversationTitle, '原生工人來源聊天室');
    assert.equal(native.task, 'reviewer');
    assert.equal(native.status, 'running');
    assert.equal(native.model, 'gpt-6.1-sol');
    assert.equal(native.agentNickname, 'reviewer');
    assert.equal(native.lastActivityAt, undefined, 'tool creation time is not mislabeled as last activity');
    assert.equal(native.lastReadAt, '2026-10-06T01:04:05.000Z');
    const flash = rows.find(row => row.requestId === 'flash-job');
    assert.equal(flash.model, 'gemini-3.8-flash');
    assert.equal(flash.task, '檢查候選樣式');
    const unknown = rows.find(row => row.requestId === 'unknown-job');
    assert.equal(unknown.status, 'unresolved');
    assert.equal(unknown.error, '讀回失敗');
    assert.equal(
      rows.find(row => row.requestId === 'object-error-job').error,
      undefined,
      'non-string native errors are not sent to React'
    );
    assert.equal(
      rows.find(row => row.requestId === 'finished-job').settled,
      true,
      'existing terminal job remains available for details'
    );
    source.state.status = 'offline';
    source.notify();
    assert.equal(c.state.workerDetails.find(row => row.requestId === 'codex:child-thread').status, 'unresolved');
  } finally {
    await c.close();
  }
});

test('shared Gemini account quota stays visible while a GPT conversation is selected', async () => {
  const f = await fixture();
  try {
    await f.controller.usage();
    const quota = {status: 'ready', windows: [{key: 'seven_day', remainingPercent: 97}]};
    f.native.find(c => c.state.provider === 'gemini').state.usage = {gemini: quota};
    await f.controller.open({model: codexModel});
    const usage = await f.controller.usage();
    assert.deepEqual(usage.gemini, quota);
    assert.deepEqual(f.controller.state.usage.gemini, quota);
  } finally {
    await f.controller.close();
  }
});

for (const [first, second] of [
  [claudeModel, claudeModel],
  [codexModel, codexModel],
  [claudeModel, codexModel],
  [codexModel, claudeModel]
]) {
  test(`working ${first} remains live while opening and sending to ${second}`, async () => {
    const f = await fixture(),
      c = f.controller;
    try {
      const a = await c.open({model: first});
      await c.send({...a, text: 'work A'});
      const nativeA = f.room(a.threadId),
        closeBefore = nativeA.closed;
      const b = await c.open({model: second});
      await c.send({...b, text: 'work B'});
      const nativeB = f.room(b.threadId);
      assert.notEqual(a.threadId, b.threadId);
      assert.notEqual(nativeA, nativeB);
      assert.equal(nativeA.closed, closeBefore);
      assert.equal(nativeA.state.busy, true);
      assert.equal(nativeB.state.busy, true);
      assert.deepEqual(
        c.state.messages.map(m => m.text),
        ['work B']
      );
      assert.equal(c.state.conversationActivity.filter(row => row.busy).length, 2);
      const opens = nativeA.calls.filter(([method]) => method === 'open').length;
      await c.open({...a, model: first});
      assert.equal(nativeA.calls.filter(([method]) => method === 'open').length, opens);
      assert.equal(c.state.busy, true);
      assert.deepEqual(
        c.state.messages.map(m => m.text),
        ['work A']
      );
      await nativeB.finish('B answer while hidden');
      assert.deepEqual(
        c.state.messages.map(m => m.text),
        ['work A']
      );
      await c.open({...b, model: second});
      assert.deepEqual(
        c.state.messages.map(m => m.text),
        ['work B', 'B answer while hidden']
      );
      assert.equal(c.state.busy, false);
      await c.stop(a);
      assert.equal(nativeA.state.status, 'interrupted');
      assert.equal(
        nativeB.calls.some(([m]) => m === 'stop'),
        false
      );
    } finally {
      await c.close();
    }
  });
}

test('background queues continue on their original native controller; stop only pauses the requested queue', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: claudeModel});
    await c.send({...a, text: 'A first'});
    await c.send({...a, text: 'A queued'});
    const b = await c.open({model: claudeModel});
    await c.send({...b, text: 'B first'});
    await c.send({...b, text: 'B queued'});
    await c.stop(b);
    await f.room(a.threadId).finish();
    await eventually(() => f.room(a.threadId).calls.filter(([m]) => m === 'send').length === 2);
    assert.deepEqual(
      f
        .room(a.threadId)
        .calls.filter(([m]) => m === 'send')
        .map(([, d]) => d.text),
      ['A first', 'A queued']
    );
    assert.equal(f.room(b.threadId).calls.filter(([m]) => m === 'send').length, 1);
    assert.equal(c.state.queuePaused, true);
    assert.equal(c.state.queuedMessages[0].text, 'B queued');
    await c.open({...a, model: claudeModel});
    assert.equal(c.state.queuePaused, false);
    // The native call was entered above; retain its sending row until that call's
    // asynchronous persistence/acknowledgement has actually returned to the queue.
    await eventually(() => c.state.queuedMessages.length === 0);
  } finally {
    await c.close();
  }
});

test('pending approvals and workers stay in their original room and surface only a sidebar summary', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: claudeModel});
    await c.send({...a, text: 'A'});
    const source = f.room(a.threadId);
    source.state.questions = [{id: 'approval-A', text: 'private operation'}];
    source.state.workers = [{status: 'running', settled: false}];
    source.notify();
    const b = await c.open({model: codexModel});
    assert.equal(c.state.questions.length, 0);
    assert.equal(c.state.workers.length, 0);
    assert.equal(c.state.conversationActivity.find(row => row.threadId === a.threadId).pendingQuestions, 1);
    const rows = (await c.sessions()).sessions;
    assert.equal(rows.find(row => row.threadId === a.threadId).busy, true);
    assert.equal(JSON.stringify(c.state.conversationActivity).includes('private operation'), false);
    await assert.rejects(async () => c.answer({...b, id: 'approval-A', accept: true}), /stale approval/);
    await c.answer({...a, id: 'approval-A', accept: false});
    assert.equal(source.state.questions.length, 0);
    assert.equal(source.closed, 0);
  } finally {
    await c.close();
  }
});

test('new workspace and failed opens leave background work intact; unscoped actions never fall through to selected room', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel});
    await c.send({...a, text: 'keep running'});
    const source = f.room(a.threadId);
    const workspace = path.join(f.root, 'second-workspace');
    await mkdir(workspace);
    const b = await c.open({model: claudeModel, workspace});
    assert.equal(c.state.workspace, workspace);
    assert.equal(source.state.workspace, f.root);
    await saveMainSession(f.root, {threadId: 'will-fail', model: codexModel, workspace});
    await assert.rejects(c.open({threadId: 'will-fail', model: codexModel}), /fixture connection failure/);
    assert.equal(c.state.threadId, b.threadId);
    assert.equal(source.state.busy, true);
    for (const method of ['send', 'stop', 'answer', 'compact', 'queue', 'workers'])
      await assert.rejects(async () => c[method]({text: 'missing context'}), /請指定/);
    await assert.rejects(async () => c.send({threadId: 'foreign', text: 'wrong'}), /請指定/);
    await c.selectWorkspace({path: f.root});
    assert.equal(c.state.threadId, null);
    assert.equal(source.closed, 0);
    assert.equal(source.state.busy, true);
    await c.open({...a, model: codexModel});
    assert.equal(c.state.busy, true);
  } finally {
    await c.close();
  }
});

test('late scoped file reads and mutations still target their named conversation; fork reindexes the native slot', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel});
    await c.send({...a, text: 'A'});
    await f.room(a.threadId).finish('A conclusion');
    const b = await c.open({model: claudeModel});
    assert.equal((await c.artifact('result.txt', a)).bytes.toString(), a.threadId);
    assert.equal((await c.attachmentFile('attachment', b)).bytes.toString(), b.threadId);
    await assert.rejects(async () => c.artifact('result.txt', {}), /請指定/);
    await c.open({...a, model: codexModel});
    const source = f.room(a.threadId);
    const messageId = source.state.messages.at(-1).id;
    const fork = await c.fork({...a, messageId});
    assert.notEqual(fork.threadId, a.threadId);
    assert.equal(c.state.threadId, fork.threadId);
    assert.equal(
      c.state.conversationActivity.some(row => row.threadId === a.threadId),
      false
    );
    assert.equal(
      c.state.conversationActivity.some(row => row.threadId === b.threadId),
      true
    );
    await c.open({...a, model: codexModel});
    assert.equal(c.state.threadId, a.threadId);
    assert.equal(source.state.busy, true, 'fork continues while viewing the original');
  } finally {
    await c.close();
  }
});

test('room list reports workers independently of a settled main turn', async () => {
  const f = await fixture();
  try {
    const {threadId} = await f.controller.open({model: claudeModel});
    const state = f.room(threadId).state;
    for (const [workers, expected] of [
      [[{status: 'running'}], 'active'],
      [[{status: 'running', executionUnowned: true}], 'unknown'],
      [[{status: 'failed', settled: false}], 'unknown'],
      [[{status: 'completed'}, {kind: 'command', status: 'running'}], 'idle']
    ]) {
      state.workers = workers;
      const row = (await f.roomTools.list('another-room')).rooms.find(room => room.threadId === threadId);
      assert.equal(row.status, 'idle');
      assert.equal(row.workerStatus, expected);
    }
  } finally {
    await f.controller.close();
  }
});

test('while a fork is switching providers, the source row keeps its own id in the session list', async () => {
  const f = await fixture(),
    c = f.controller;
  let release = () => {},
    forking;
  try {
    const a = await c.open({model: codexModel});
    await c.send({...a, text: 'A'});
    await f.room(a.threadId).finish('A conclusion');
    const source = f.room(a.threadId);
    const messageId = source.state.messages.at(-1).id;
    // A cross-provider fork switches the native identity before the room index is updated.
    let entered;
    const switched = new Promise(r => (entered = r)),
      held = new Promise(r => (release = r));
    source.fork = async () => {
      source.state.threadId = 'grok-branch';
      source.state.title = 'branch title';
      source.state.busy = true;
      await saveMainSession(f.root, {...source.state, model: codexModel, parentThreadId: a.threadId, branchType: 'user'});
      entered();
      await held;
      source.state.busy = false;
      return {threadId: 'grok-branch'};
    };
    forking = c.fork({...a, messageId});
    await switched;
    const rows = (await c.sessions()).sessions;
    const ids = rows.map(row => row.threadId);
    assert.equal(new Set(ids).size, ids.length, 'no duplicate thread ids reach the sidebar');
    assert.ok(ids.includes(a.threadId), 'the source room still lists under its own id');
    assert.ok(!rows.find(row => row.threadId === a.threadId).busy, 'the source row is not shown as the busy branch');
    assert.notEqual(rows.find(row => row.threadId === a.threadId).title, 'branch title');
    // The AI room list and the voice secretary's reads must not show the branch under the source id either.
    const listed = (await f.roomTools.list('someone-else')).rooms.find(row => row.threadId === a.threadId);
    assert.notEqual(listed.title, 'branch title');
    assert.notEqual(listed.status, 'busy');
    const voiceRead = await c.voice.tool({name: 'room_read', args: {threadId: a.threadId}});
    assert.match(voiceRead.error ?? '', /建立分支/u, 'the voice secretary is told to wait, not handed the branch');
    release();
    await forking;
    const after = (await c.sessions()).sessions.map(row => row.threadId);
    assert.equal(new Set(after).size, after.length);
  } finally {
    release();
    await forking?.catch(() => {});
    await c.close();
  }
});

test('archive deletion refuses busy hidden rooms, and shutdown closes every owned native runtime', async () => {
  const f = await fixture(),
    c = f.controller;
  const a = await c.open({model: claudeModel});
  await c.send({...a, text: 'A'});
  await c.metadata({...a, archived: true});
  await c.open({model: codexModel});
  await assert.rejects(c.deleteArchived({threadIds: [a.threadId], confirmed: true}), /背景聊天室/);
  assert.equal(f.room(a.threadId).state.busy, true);
  await c.close();
  assert.ok(f.native.every(controller => controller.closed > 0));
});

test('shutdown cancels an opening room and closes a late-created runtime', async () => {
  let releaseOpen, enteredOpen;
  const gate = new Promise(resolve => {
      releaseOpen = resolve;
    }),
    entered = new Promise(resolve => {
      enteredOpen = resolve;
    });
  const f = await fixture({
      beforeOpen: async () => {
        enteredOpen();
        await gate;
      }
    }),
    c = f.controller;
  const opening = c.open({model: codexModel});
  await entered;
  const shutdown = c.close();
  try {
    await assert.rejects(c.open({model: claudeModel}), /正在關閉/);
    assert.equal(
      f.native.some(controller => controller.closed > 0),
      false,
      'do not close a host before accepted open finishes'
    );
  } finally {
    const cancelled = assert.rejects(opening, /取消/);
    releaseOpen();
    await cancelled;
    await shutdown;
  }
  assert.ok(f.native.every(controller => controller.closed > 0));
  assert.equal(c.state.conversationActivity.length, 0);
});

test('a failed same-room reconnect can change history without a native notification', async () => {
  let room;
  const f = await fixture({
    beforeOpen: async () => {
      if (!room) return;
      room.state.messages.push({id: 'partial-history', role: 'assistant', text: 'restored'});
      throw Error('reconnect failed');
    }
  });
  const c = f.controller;
  try {
    const a = await c.open({model: codexModel});
    room = f.room(a.threadId);
    room.state.workerConnection = 'failed';
    room.notify();
    const before = c.historyVersion;
    await assert.rejects(c.open({...a, model: codexModel}), /reconnect failed/);
    assert.equal(c.state.messages.at(-1).id, 'partial-history');
    assert.notEqual(c.historyVersion.messages, before.messages);
  } finally {
    await c.close();
  }
});

test('opening an idle room can still reconnect its failed worker connection without touching a busy neighbour', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel}),
      nativeA = f.room(a.threadId);
    nativeA.state.workerConnection = 'failed';
    nativeA.notify();
    const b = await c.open({model: claudeModel});
    await c.send({...b, text: 'B continues'});
    const before = nativeA.calls.filter(([method]) => method === 'open').length;
    await c.open({...a, model: codexModel});
    assert.equal(nativeA.calls.filter(([method]) => method === 'open').length, before + 1);
    assert.equal(f.room(b.threadId).state.busy, true);
    assert.equal(f.room(b.threadId).closed, 0);
    assert.equal(nativeA.calls.filter(([method]) => method === 'send').length, 0, 'reconnect never replays input');
  } finally {
    await c.close();
  }
});

test('background owners reach the room and activity views without inflating the agent quick view', async () => {
  const f = await fixture(), c = f.controller;
  try {
    const claude = await c.open({model: claudeModel}), shell = f.room(claude.threadId);
    shell.state.workers = [
      {kind: 'command', status: 'running'},
      {kind: 'command', status: 'completed', settled: true},
      {kind: 'command', status: 'unresolved', executionUnowned: true}
    ];
    const codex = await c.open({model: codexModel}), native = f.room(codex.threadId);
    native.backgroundCommands = async () => {
      native.state.backgroundWork = 'Codex 背景命令未結束';
      return 2;
    };
    await c.open({...codex, model: codexModel});
    await eventually(() => c.state.backgroundWork === 'Codex 背景命令未結束');
    assert.equal(await c.backgroundCommands(), 3);
    assert.equal(c.state.backgroundWork, 'Codex 背景命令未結束');
    assert.deepEqual(c.state.conversationActivity.map(a => [a.threadId, a.backgroundWork, a.pendingWorkers]), [
      [claude.threadId, 'Claude 背景命令未結束', 0], [codex.threadId, 'Codex 背景命令未結束', 0]
    ]);
    assert.deepEqual(c.state.workerDetails, []);
    assert.equal(c.state.workerActivity.running, 0);
    await c.stop({...claude, backgroundOnly: true});
    assert.equal(shell.calls.filter(([name]) => name === 'stop').length, 1);
    assert.equal(native.calls.filter(([name]) => name === 'stop').length, 0);
    shell.state.workers.shift();
    assert.equal(c.state.conversationActivity.find(a => a.threadId === claude.threadId).backgroundWork, null);
    await assert.rejects(c.stop({...claude, backgroundOnly: true}), /狀態已改變/);
    const stopping = c.stop({...codex, backgroundOnly: true});
    native.state.busy = true;
    await assert.rejects(stopping, /狀態已改變/, 'a native turn that starts while pausing the queue is protected');
    await assert.rejects(c.stop({...codex, backgroundOnly: true}), /狀態已改變/);
    native.state.busy = false;
    native.backgroundCommands = async () => { throw Error('native list failed'); };
    await assert.rejects(c.backgroundCommands(), e => e.unconfirmedRooms?.[0]?.threadId === codex.threadId);
    assert.equal(native.calls.filter(([name]) => name === 'stop').length, 0);
  } finally {
    await c.close();
  }
});

test('an unresolved process remains reachable when selecting its room from another conversation', async () => {
  const f = await fixture(), c = f.controller;
  try {
    const first = await c.open({model: claudeModel}), source = f.room(first.threadId);
    source.state.status = 'uncertain';
    source.state.backgroundWork = 'Claude 工作停止待確認';
    const other = await c.open({model: codexModel});
    await c.open({...first, model: claudeModel});
    assert.equal(c.state.threadId, first.threadId);
    assert.equal(c.state.backgroundWork, 'Claude 工作停止待確認');
    assert.equal(source.calls.filter(([name]) => name === 'open').length, 1);
    await c.stop({...first, backgroundOnly: true});
    assert.equal(source.calls.filter(([name]) => name === 'stop').length, 1);
    assert.equal(f.room(other.threadId).calls.filter(([name]) => name === 'stop').length, 0);
  } finally {
    await c.close();
  }
});

test('idle room release preserves a Codex terminal known only to the native host', async () => {
  const f = await fixture(), c = f.controller;
  try {
    const first = await c.open({model: codexModel}), native = f.room(first.threadId);
    let reads = 0;
    native.backgroundCommands = async () => { reads++; return 1; };
    for (let i = 0; i < 6; i++) await c.open({model: codexModel});
    await eventually(() => reads > 0 && f.native.some(room => room.closed > 0));
    assert.equal(native.closed, 0);
    assert.ok(c.state.conversationActivity.some(row => row.threadId === first.threadId));
  } finally {
    await c.close();
  }
});

test('idle room release keeps four recent rooms and reopens older history on its original thread', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const opened = [];
    for (let i = 0; i < 7; i++) {
      const room = await c.open({model: codexModel});
      opened.push({room, native: f.room(room.threadId)});
    }
    await eventually(() => opened.slice(0, 3).every(({native}) => native.closed === 1));
    assert.equal(c.state.conversationActivity.length, 4);
    const reopened = await c.open({...opened[0].room, model: codexModel});
    assert.equal(reopened.threadId, opened[0].room.threadId);
    assert.notEqual(
      f.native.filter(controller => controller.state.threadId === reopened.threadId).at(-1),
      opened[0].native,
      'released controller is replaced by a native resume of the same thread'
    );
    assert.equal(c.state.threadId, opened[0].room.threadId);
  } finally {
    await c.close();
  }
});

test('idle release refuses rooms with pending approvals, queues, unfinished workers, or an active browser operation', async () => {
  const probed = [];
  const f = await fixture({
      browserRequest: async (_root, state) => {
        probed.push({threadId: state.threadId, activeThreadId: c.state.threadId});
        return {available: true, busy: state.browserAccess?.busy === true};
      }
    }),
    c = f.controller;
  try {
    const opened = [];
    for (let i = 0; i < 7; i++) {
      const room = await c.open({model: codexModel});
      opened.push(room);
      const native = f.room(room.threadId);
      if (i === 0) native.state.browserAccess = {enabled: true, busy: true};
      if (i === 1) native.state.questions = [{id: 'approval'}];
      if (i === 2) {
        await c.send({...room, text: 'first'});
        await c.send({...room, text: 'pending'});
        await c.stop(room);
        assert.equal(c.state.queuePaused, true);
        assert.equal(native.state.busy, false);
      }
      if (i === 3) native.state.workers = [{status: 'running', settled: false}];
      if (i < 4) native.notify();
      if (i === 2) assert.equal(c.state.queuedMessages.length, 1, 'fixture must populate the actual queue');
    }
    const [browser, approval, queued, worker] = opened.slice(0, 4).map(room => f.room(room.threadId));
    await eventually(() =>
      probed.some(row => row.threadId === opened[0].threadId && row.activeThreadId === opened.at(-1).threadId)
    );
    assert.deepEqual(
      [approval, queued, worker, browser].map(controller => controller.closed),
      [0, 0, 0, 0]
    );
    assert.deepEqual(
      queued.calls.filter(([method]) => method === 'send').map(([, data]) => data.text),
      ['first']
    );
    assert.ok(c.state.conversationActivity.some(row => row.threadId === opened[0].threadId));
  } finally {
    await c.close();
  }
});

test('failed idle teardown remains registered and can be retried by a later cleanup pass', async () => {
  let fail = true;
  const f = await fixture({closeFailure: state => fail && state.threadId === 'codex-1'}),
    c = f.controller;
  try {
    const opened = [];
    for (let i = 0; i < 7; i++) opened.push(await c.open({model: codexModel}));
    const oldest = f.room(opened[0].threadId);
    await eventually(
      () =>
        oldest.calls.some(([method]) => method === 'close') &&
        c.state.conversationActivity.some(row => row.threadId === opened[0].threadId)
    );
    assert.equal(oldest.closed, 0);
    fail = false;
    await c.open({...opened[6], model: codexModel});
    await eventually(() => oldest.closed === 1);
  } finally {
    await c.close();
  }
});

test('navigation preempts a stalled idle read; its late result cannot close the selected room', async () => {
  const f = await fixture(),
    c = f.controller,
    entered = Promise.withResolvers(),
    read = Promise.withResolvers();
  try {
    const rooms = [];
    for (let i = 0; i < 4; i++) rooms.push(await c.open({model: codexModel}));
    const oldest = f.room(rooms[0].threadId);
    oldest.workers = async () => {
      entered.resolve();
      return read.promise;
    };
    await c.open({model: codexModel});
    await entered.promise;
    const opened = await c.open({...rooms[0], model: codexModel});
    assert.equal(opened.threadId, rooms[0].threadId);
    assert.equal(c.state.threadId, rooms[0].threadId);
    assert.equal(
      oldest.calls.filter(([name]) => name === 'open').length,
      1,
      'View selection does not reopen or replay'
    );
    read.resolve([]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(oldest.closed, 0);
    assert.ok(c.state.conversationActivity.some(row => row.threadId === rooms[0].threadId));
    assert.equal(
      oldest.calls.some(([name]) => ['send', 'stop'].includes(name)),
      false
    );
  } finally {
    read.resolve([]);
    await c.close();
  }
});

test('shutdown does not wait on an obsolete idle read and late failure is observed', async () => {
  const f = await fixture(),
    c = f.controller,
    entered = Promise.withResolvers(),
    read = Promise.withResolvers();
  let closed = false;
  try {
    const rooms = [];
    for (let i = 0; i < 4; i++) rooms.push(await c.open({model: codexModel}));
    f.room(rooms[0].threadId).workers = async () => {
      entered.resolve();
      return read.promise;
    };
    await c.open({model: codexModel});
    await entered.promise;
    await c.close();
    closed = true;
    assert.ok(f.native.every(owner => owner.closed === 1));
    read.reject(Error('late read failure'));
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    read.resolve([]);
    if (!closed) await c.close();
  }
});

test('a room already closing can be viewed without unlocking mutations or losing its owner', async () => {
  const f = await fixture(),
    c = f.controller,
    entered = Promise.withResolvers(),
    closing = Promise.withResolvers();
  try {
    const rooms = [];
    for (let i = 0; i < 4; i++) rooms.push(await c.open({model: codexModel}));
    const oldest = f.room(rooms[0].threadId),
      close = oldest.close.bind(oldest);
    let first = true;
    oldest.close = async () => {
      if (first) {
        first = false;
        entered.resolve();
        await closing.promise;
      }
      return close();
    };
    await c.open({model: codexModel});
    await entered.promise;
    await c.open({...rooms[0], model: codexModel});
    assert.equal(c.state.threadId, rooms[0].threadId);
    await assert.rejects(c.send({...rooms[0], text: 'not sent'}), /重新連線或建立分支/);
    await assert.rejects(c.open({...rooms[0], model: codexModel, effort: 'high'}), /正在更新/);
    assert.equal(oldest.calls.filter(([name]) => name === 'open').length, 1);
    closing.resolve();
    await eventually(() => oldest.closed === 1);
    assert.ok(c.state.conversationActivity.some(row => row.threadId === rooms[0].threadId));
    await c.open({...rooms[0], model: codexModel});
    assert.equal(c.state.status, 'ready');
    assert.equal(oldest.calls.filter(([name]) => name === 'open').length, 2);
    assert.equal(
      oldest.calls.some(([name]) => name === 'send'),
      false
    );
  } finally {
    closing.resolve();
    await c.close();
  }
});

test('HTTP desktop routes preserve thread context for stop, approvals, files and switching', async () => {
  let notify;
  const f = await fixture({onStateChange: () => notify?.()});
  const app = await startDesktop({
    root: f.root,
    executable: 'fixture',
    port: 0,
    controllerFactory: options => {
      notify = options.onChange;
      return f.controller;
    }
  });
  try {
    const home = await fetch(app.createLaunchUrl(), {redirect: 'manual'}),
      cookie = home.headers.get('set-cookie').split(';')[0];
    await home.text();
    const post = async (route, data) => {
      const response = await fetch(`${app.origin}/api/${route}`, {
        method: 'POST',
        headers: {cookie, Origin: app.origin, 'Content-Type': 'application/json', 'X-K-Request': '1'},
        body: JSON.stringify(data)
      });
      return {status: response.status, body: await response.json()};
    };
    const a = (await post('open', {model: claudeModel})).body;
    assert.equal((await post('send', {...a, text: 'A'})).status, 200);
    const b = (await post('open', {model: codexModel})).body;
    await post('send', {...b, text: 'B'});
    assert.equal((await post('stop', {})).status, 400);
    assert.equal((await post('stop', a)).status, 200);
    assert.equal(f.room(a.threadId).state.busy, false);
    assert.equal(f.room(b.threadId).state.busy, true);
    assert.equal((await post('stop', {...b, backgroundOnly: true})).status, 400);
    f.room(a.threadId).state.workers = [{kind: 'command', status: 'running', settled: false}];
    assert.equal((await post('stop', {...a, backgroundOnly: true})).status, 200);
    assert.equal(f.room(b.threadId).state.busy, true);
    f.room(a.threadId).state.workers = [];
    const artifact = await fetch(`${app.origin}/api/artifact?path=result.txt&threadId=${a.threadId}`, {
      headers: {cookie}
    });
    assert.equal((await artifact.json()).text, a.threadId);
    const state = await fetch(`${app.origin}/api/state`, {headers: {cookie}}).then(r => r.json());
    assert.equal(state.conversationActivity.length, 2);
    const snapshots = [];
    const unsubscribe = app.onStateChange(s => snapshots.push(s.completionAttention));
    assert.equal(snapshots.length, 1);
    await f.room(b.threadId).finish();
    await eventually(() => snapshots.some(s => s.unread.length === 1));
    assert.equal((await post('attention/read', {threadId: b.threadId, sequence: 99})).body.viewed, false);
    assert.equal((await post('attention/read', {threadId: b.threadId, sequence: 1})).body.viewed, true);
    await eventually(() => snapshots.at(-1).unread.length === 0);
    unsubscribe();
    const count = snapshots.length;
    notify();
    await new Promise(r => setTimeout(r, 100));
    assert.equal(snapshots.length, count);
  } finally {
    await app.close();
  }
});

test('the shared follow-up setting switches sends in existing rooms and survives restart', async () => {
  const f = await fixture();
  const app = await startDesktop({root: f.root, executable: 'fixture', port: 0, controllerFactory: () => f.controller});
  try {
    const home = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = home.headers.get('set-cookie').split(';')[0];
    await home.text();
    const post = async (route, data) => {
      const response = await fetch(`${app.origin}/api/${route}`, {
        method: 'POST',
        headers: {cookie, Origin: app.origin, 'Content-Type': 'application/json', 'X-K-Request': '1'},
        body: JSON.stringify(data)
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const a = await post('open', {model: claudeModel});
    const b = await post('open', {model: codexModel});
    await post('send', {...a, text: 'A first'});
    await post('send', {...b, text: 'B first'});
    const hold = await post('send', {...a, text: 'already queued'});
    assert.equal(hold.queued, true);
    assert.deepEqual(await post('follow-up-mode', {mode: 'steer'}), {followUpMode: 'steer'});
    const state = await fetch(`${app.origin}/api/state`, {headers: {cookie}}).then(r => r.json());
    assert.equal(state.followUpMode, 'steer');
    assert.equal(remoteRouteAllowed('POST', '/api/follow-up-mode'), true);
    for (const room of [a, b]) {
      const native = f.room(room.threadId);
      const input = {text: 'current turn', attachmentIds: ['file']};
      assert.deepEqual(await post('send', {...room, ...input}), {sent: true, steered: true});
      const [{canDeliver, ...delivered}] = native.calls.filter(([kind]) => kind === 'steer').map(([, data]) => data);
      assert.equal(typeof canDeliver, 'function');
      assert.deepEqual(delivered, {...input, automatic: true});
    }
    f.room(b.threadId).state.capabilities = {steer: false};
    assert.equal((await post('send', {...b, text: 'unsupported'})).queued, true);
    assert.deepEqual(await post('follow-up-mode', {mode: 'queue'}), {followUpMode: 'queue'});
    assert.equal((await post('send', {...a, text: 'queued again'})).queued, true);
    assert.equal(f.room(a.threadId).calls.filter(([kind]) => kind === 'steer').length, 1);
    await post('follow-up-mode', {mode: 'steer'});
    assert.equal((await createFollowUpPreference(f.root)).mode, 'steer');
  } finally {
    await app.close();
  }
});

test('all three providers track unread main rooms across selection and idle controller release', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const ids = [];
    for (const model of [codexModel, claudeModel, 'gemini-3.8-flash']) {
      const room = await c.open({model});
      ids.push(room.threadId);
      await c.send({...room, text: 'bounded work'});
      await f.room(room.threadId).finish();
    }
    assert.equal(c.state.completionAttention.unread.length, 3);
    await c.open({threadId: ids[0], model: codexModel});
    assert.equal(c.state.completionAttention.unread.length, 3, 'selection is not proof that the window is visible');
    assert.equal(c.markViewed({threadId: ids[0], sequence: 1}).viewed, true);
    assert.equal(c.state.completionAttention.unread.length, 2);
    for (let i = 0; i < 4; i++) await c.open({model: codexModel});
    await eventually(() => f.room(ids[1]).closed > 0);
    assert.equal(c.state.completionAttention.unread.length, 2, 'released idle controllers retain unread markers');
    await c.metadata({threadId: ids[1], archived: true});
    assert.deepEqual(
      c.state.completionAttention.unread.map(r => r.threadId),
      [ids[2]]
    );
  } finally {
    await c.close();
  }
});

for (const model of [codexModel, claudeModel, 'gemini-3.8-flash'])
  test(`${model} moves the same conversation while another room keeps working`, async () => {
    const f = await fixture(),
      c = f.controller;
    try {
      const destination = path.join(f.root, 'destination');
      await mkdir(destination);
      const a = await c.open({model});
      await c.send({...a, text: 'keep this context'});
      await f.room(a.threadId).finish('remembered');
      const b = await c.open({model: codexModel});
      await c.send({...b, text: 'still working'});
      const other = f.room(b.threadId),
        closes = other.closed;
      await c.moveWorkspace({...a, workspace: destination});
      assert.equal(c.state.threadId, a.threadId);
      assert.equal(c.state.workspace, destination);
      assert.deepEqual(
        c.state.messages.map(m => m.text),
        ['keep this context', 'remembered']
      );
      assert.equal(other.state.busy, true);
      assert.equal(other.closed, closes);
      assert.equal((await listMainSessions(f.root, {threadId: a.threadId})).sessions[0].workspace, destination);
      await c.moveWorkspace({...a, workspace: f.root});
      assert.equal(c.state.workspace, f.root);
      assert.equal(c.state.threadId, a.threadId);
    } finally {
      await c.close();
    }
  });
test('workspace movement refuses running work, pending approvals, queue and native browser handoff without closing them', async () => {
  let browser = {available: true, busy: false};
  const f = await fixture({browserRequest: async () => browser}),
    c = f.controller;
  try {
    const dest = path.join(f.root, 'destination');
    await mkdir(dest);
    const a = await c.open({model: codexModel}),
      room = f.room(a.threadId),
      closes = room.closed;
    await c.send({...a, text: 'busy'});
    await assert.rejects(c.moveWorkspace({...a, workspace: dest}), /工作/);
    assert.equal(room.closed, closes);
    await room.finish();
    await c.send({...a, text: 'next work'});
    await c.send({...a, text: 'queued work'});
    await c.stop(a);
    await assert.rejects(c.moveWorkspace({...a, workspace: dest}), /工作/);
    assert.equal(c.state.queuedMessages.length, 1);
    await c.queue({...a, id: c.state.queuedMessages[0].id, action: 'remove'});
    room.state.questions = [{id: 'pending'}];
    await assert.rejects(c.moveWorkspace({...a, workspace: dest}), /工作/);
    room.state.questions = [];
    room.state.workers = [{status: 'running', settled: false}];
    await assert.rejects(c.moveWorkspace({...a, workspace: dest}), /工作/);
    room.state.workers = [];
    room.state.browserAccess = {enabled: true};
    browser.busy = true;
    await assert.rejects(c.moveWorkspace({...a, workspace: dest}), /瀏覽器/);
    browser.busy = false;
    assert.equal(room.state.workspace, f.root);
    assert.equal(room.closed, closes);
    await assert.rejects(c.moveWorkspace({...a, workspace: path.join(dest, 'missing')}), /./);
    assert.equal(room.state.workspace, f.root);
  } finally {
    await c.close();
  }
});

test('failed native relocation does not change saved ownership or replay messages', async () => {
  let fail = false;
  const f = await fixture({
      beforeOpen: async (data, relocation) => {
        if (fail && relocation) throw Error('native resume unavailable');
      }
    }),
    c = f.controller;
  try {
    const dest = path.join(f.root, 'dest');
    await mkdir(dest);
    const a = await c.open({model: codexModel});
    await c.send({...a, text: 'remember'});
    await f.room(a.threadId).finish();
    fail = true;
    await assert.rejects(c.moveWorkspace({...a, workspace: dest}), /resume unavailable/);
    const saved = (await listMainSessions(f.root, {threadId: a.threadId})).sessions[0];
    assert.equal(saved.workspace, f.root);
    assert.equal(f.room(a.threadId).calls.filter(([name]) => name === 'send').length, 1);
  } finally {
    await c.close();
  }
});

test('failed but settled conversation can move without retrying its failed turn', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const dest = path.join(f.root, 'dest');
    await mkdir(dest);
    const a = await c.open({model: 'gemini-3.8-flash'}),
      room = f.room(a.threadId);
    room.state.status = 'failed';
    room.notify();
    await c.moveWorkspace({...a, workspace: dest});
    assert.equal(c.state.workspace, dest);
    assert.equal(
      room.calls.some(([name]) => name === 'send'),
      false
    );
  } finally {
    await c.close();
  }
});

test('a real external browser gateway before first use does not block workspace movement', async () => {
  const {createExternalBrowserGateway} = await import('../src/external-browser-gateway.mjs');
  let gateway;
  const f = await fixture({browserRequest: async () => await gateway.getState()}),
    c = f.controller;
  try {
    const profile = path.join(f.root, 'profile'),
      directory = path.join(f.root, 'out'),
      dest = path.join(f.root, 'B');
    for (const p of [profile, directory, dest]) await mkdir(p);
    gateway = await createExternalBrowserGateway({
      profile,
      directory,
      childFactory: async () => {
        throw Error('unused browser must not start');
      }
    });
    const room = await c.open({model: codexModel});
    f.room(room.threadId).state.browserAccess = {enabled: true};
    const browser = await gateway.getState();
    assert.equal(browser.available, false);
    assert.equal(browser.browserMode, null);
    await c.moveWorkspace({...room, workspace: dest});
    assert.equal(c.state.workspace, dest);
  } finally {
    await c.close();
    await gateway?.close();
  }
});

test('active or unknown native goals and pending goal controls protect hidden rooms from idle release', async () => {
  const f = await fixture(),
    c = f.controller,
    protectedRooms = [];
  try {
    for (let i = 0; i < 8; i++) {
      const room = await c.open({model: codexModel}),
        native = f.room(room.threadId);
      if (i < 4) {
        native.state.capabilities = {goalContinuesWhileIdle: true};
        if (i === 0) native.state.goal = {status: 'active'};
        if (i === 1) native.state.goal = {status: 'unknown'};
        if (i === 2) native.state.goalPending = true;
        if (i === 3) native.state.goalError = 'unavailable';
        protectedRooms.push(native);
        native.notify();
      }
    }
    await new Promise(r => setTimeout(r, 150));
    assert(protectedRooms.every(n => n.closed === 0));
  } finally {
    await c.close();
  }
});

test('idle Claude goals and saved Gemini unknown outcomes do not keep inactive hosts alive', async () => {
  const f = await fixture(),
    c = f.controller;
  let first;
  try {
    for (let i = 0; i < 7; i++) {
      const room = await c.open({model: codexModel}),
        native = f.room(room.threadId);
      if (i === 0) {
        first = native;
        native.state.goal = {status: 'unknown'};
        native.state.goalError = 'saved native outcome unknown';
        native.notify();
      }
    }
    await new Promise(r => setTimeout(r, 150));
    assert.equal(first.closed, 1);
  } finally {
    await c.close();
  }
});

test('native file preview uses exact source room including saved discussion replies, not the selected room', async () => {
  const f = await fixture(),
    c = f.controller;
  try {
    const file = path.join(f.root, '討論交接.md');
    await writeFile(file, 'same-room discussion file');
    await mkdir(path.join(f.root, '.runtime/discussions'), {recursive: true});
    await writeFile(
      path.join(f.root, '.runtime/discussions/file-room-a.json'),
      JSON.stringify({
        threadId: 'file-room-a',
        runs: [{id: 'discussion', afterMessageId: null}],
        messages: [{runId: 'discussion', role: 'assistant', text: '[交接](<' + file + '>)'}]
      })
    );
    for (const threadId of ['file-room-a', 'file-room-b'])
      await saveMainSession(f.root, {threadId, model: codexModel, workspace: f.root, messages: []});
    const a = await c.open({model: codexModel, threadId: 'file-room-a'});
    const b = await c.open({model: codexModel, threadId: 'file-room-b'});
    assert.equal((await c.messageFile(file, a)).bytes.toString(), 'same-room discussion file');
    await assert.rejects(c.messageFile(file, b));
    assert.throws(() => c.messageFile(file, {threadId: 'not-opened'}));
  } finally {
    await c.close();
  }
});

test('the browser of a room hears when its turn finished, and of a stop before the room itself stops', async () => {
  const ended = [];
  const f = await fixture({
      browserEndTurn: async (state, {finished}) => {
        // Some rooms close their browser while they stop, so they hear of it first.
        const late = f.room(state.threadId).calls.some(([name]) => name === 'stop');
        ended.push([state.threadId, finished ? 'finished' : late ? 'stopped before' : 'stopped']);
        throw Error('browser already gone');
      }
    }),
    c = f.controller;
  try {
    const a = await c.open({model: codexModel});
    await c.send({threadId: a.threadId, text: 'look something up'});
    const b = await c.open({model: claudeModel});
    await f.room(a.threadId).finish();
    assert.deepEqual(ended, [[a.threadId, 'finished']], 'whichever room is on screen');
    await c.send({threadId: b.threadId, text: 'look something up'});
    await c.stop({threadId: b.threadId});
    assert.deepEqual(ended.slice(1), [[b.threadId, 'stopped']]);
    // The main turn is over; only what it left running is stopped.
    f.room(a.threadId).state.backgroundWork = {count: 1};
    f.room(a.threadId).notify();
    await c.stop({threadId: a.threadId, backgroundOnly: true});
    assert.deepEqual(ended.slice(2), [[a.threadId, 'stopped']]);
  } finally {
    await c.close();
  }
  assert.equal(ended.length, 3, 'closing a room neither finishes nor stops a turn');
});
