import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDesktopController} from '../src/desktop-controller.mjs';
import {loadUiMessageTiming, turnGroupId} from '../src/ui-message-timing.mjs';
import {saveMainSession} from '../src/main-sessions.mjs';
import {observeAtomicWrite} from './fixtures/observe-atomic-write.mjs';
import {scratchBase} from './scratch.mjs';

async function fixture(root, {historyTurnStatus, closeError} = {}) {
  let hook,
    hostFactoryCalls = 0;
  const calls = [];
  const hostFactory = options => {
    hook = options;
    hostFactoryCalls++;
    let closeHost;
    const host = {
      closed: new Promise(resolve => {
        closeHost = resolve;
      }),
      notify() {},
      waitForMcp: async () => {},
      close: async () => {
        closeHost();
        if (closeError?.()) throw Error('close-failed');
      },
      request: async (method, p) => {
        calls.push({method, p});
        if (method === 'account/read') return {account: {type: 'chatgpt'}};
        if (method === 'model/list')
          return {
            data: [
              {
                model: 'gpt-6-astra',
                displayName: 'GPT-6 Astra',
                hidden: false,
                supportedReasoningEfforts: [{reasoningEffort: 'high'}],
                defaultReasoningEffort: 'high',
                inputModalities: ['text']
              },
              {
                model: 'gpt-6-luna',
                displayName: 'GPT-6 Luna',
                hidden: false,
                supportedReasoningEfforts: [{reasoningEffort: 'high'}],
                defaultReasoningEffort: 'high',
                inputModalities: ['text']
              }
            ]
          };
        if (method === 'thread/start' || method === 'thread/resume') return {thread: {id: 'timing-thread'}};
        if (method === 'thread/read')
          return {
            thread: {
              turns: [
                {
                  id: 'turn-a',
                  ...(historyTurnStatus === undefined ? {} : {status: historyTurnStatus}),
                  items: [
                    {type: 'userMessage', id: 'native-user', content: [{type: 'text', text: 'hello'}]},
                    {type: 'agentMessage', id: 'assistant-final', text: 'done'},
                    {
                      type: 'commandExecution',
                      id: 'tool-a',
                      command: 'test',
                      aggregatedOutput: 'ok',
                      status: 'completed'
                    }
                  ]
                }
              ]
            }
          };
        if (method === 'thread/backgroundTerminals/list') return {data: [], nextCursor: null};
        if (method === 'thread/goal/get') return {goal: null};
        if (method === 'account/rateLimits/read') return {rateLimits: {}};
        if (method === 'turn/start') {
          options.onEvent({method: 'turn/started', params: {threadId: 'timing-thread', turn: {id: 'turn-live'}}});
          return {turn: {id: 'turn-live'}};
        }
        if (method === 'turn/steer') return {turnId: p.expectedTurnId};
        if (method === 'config/read') return {config: {}};
        return {};
      }
    };
    return host;
  };
  const controller = createDesktopController({root, executable: 'fixture', hostFactory});
  return {
    controller,
    calls,
    get hook() {
      return hook;
    },
    get hostFactoryCalls() {
      return hostFactoryCalls;
    }
  };
}

test('cancelled open flushes the pending tool to its original room and restores its time on reopen', async t => {
  const root = await mkdtemp(path.join(scratchBase, 'tool-cancel-'));
  const threadId = 'timing-thread', model = 'gpt-6-astra';
  await saveMainSession(root, {threadId, model});
  const f = await fixture(root), abort = new AbortController();
  t.after(() => f.controller.close());
  let createdAt;
  await assert.rejects(f.controller.open({model, threadId}, {
    signal: abort.signal,
    onHistory() {
      f.hook.onEvent({
        method: 'item/started',
        params: {threadId, turnId: 'turn-a', item: {id: 'tool-a', type: 'commandExecution'}}
      });
      createdAt = f.controller.state.tools.find(tool => tool.id === 'tool-a').createdAt;
      abort.abort();
    }
  }), {name: 'AbortError'});
  assert.ok(createdAt);
  assert.equal((await loadUiMessageTiming(root, threadId)).tools['tool-a'].createdAt, createdAt);
  await f.controller.close();
  const next = await fixture(root);
  t.after(() => next.controller.close());
  await next.controller.open({model, threadId});
  assert.equal(next.controller.state.tools.find(tool => tool.id === 'tool-a').createdAt, createdAt);
});

test('a cancelled same-room reconnect retains both in-flight and subsequent timing', async t => {
  const root = await mkdtemp(path.join(scratchBase, 'tool-reconnect-'));
  const threadId = 'timing-thread', model = 'gpt-6-astra', abort = new AbortController();
  const f = await fixture(root);
  t.after(() => f.controller.close());
  await f.controller.open({model});
  const tool = id => f.hook.onEvent({
    method: 'item/started',
    params: {threadId, turnId: 'turn-a', item: {id, type: 'commandExecution'}}
  });
  await assert.rejects(f.controller.open({model, threadId, effort: 'high'}, {
    signal: abort.signal,
    onHistory() {
      tool('during');
      abort.abort();
    }
  }), {name: 'AbortError'});
  tool('after');
  await f.controller.close();
  const saved = await loadUiMessageTiming(root, threadId);
  assert.ok(saved.tools.during.createdAt);
  assert.ok(saved.tools.after.createdAt);
});

test('failed reconnect and failed close drain tool times before rejection', async t => {
  for (const failure of ['open', 'close']) {
    const root = await mkdtemp(path.join(scratchBase, 'tool-error-'));
    const threadId = 'timing-thread', model = 'gpt-6-astra';
    let failClose = false;
    const f = await fixture(root, {closeError: () => failClose});
    t.after(() => f.controller.close().catch(() => {}));
    await f.controller.open({model});
    const emit = () => f.hook.onEvent({
      method: 'item/started',
      params: {threadId, turnId: 'turn-a', item: {id: 'last-tool', type: 'commandExecution'}}
    });
    if (failure === 'open') {
      await assert.rejects(f.controller.open({model, threadId, effort: 'high'}, {
        onHistory() {
          emit();
          throw Error('open-failed');
        }
      }), /open-failed/);
    } else {
      emit();
      failClose = true;
      await assert.rejects(f.controller.close(), /close-failed/);
    }
    assert.ok((await loadUiMessageTiming(root, threadId)).tools['last-tool'].createdAt);
  }
});

test('tool bursts share one timed write and close flushes the trailing batch', async t => {
  const root = await mkdtemp(path.join(scratchBase, 'tool-burst-'));
  const f = await fixture(root);
  t.after(() => f.controller.close());
  await f.controller.open({model: 'gpt-6-astra'});
  const writes = [];
  const persisted = observeAtomicWrite(t, path.join(root, '.runtime/ui-message-timing/timing-thread.json'), record => {
    writes.push(Object.keys(record.tools).length);
    return !!record.tools['burst-184'];
  });
  const tool = i => f.hook.onEvent({
    method: 'item/started',
    params: {threadId: 'timing-thread', turnId: 'turn-live', item: {id: 'burst-' + i, type: 'commandExecution'}}
  });
  for (let i = 0; i < 185; i++) tool(i);
  await persisted;
  assert.deepEqual(writes, [185]);
  tool(185);
  await f.controller.close();
  assert.deepEqual(writes, [185, 186]);
  assert.ok((await loadUiMessageTiming(root, 'timing-thread')).tools['burst-185'].createdAt);
});

test('live timestamps and groups survive native ID reconciliation and reload without inventing old times', async t => {
  const base = scratchBase;
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'ui-timing-'));
  const f = await fixture(root);
  try {
    await f.controller.open({model: 'gpt-6-astra'});
    await f.controller.send({text: 'hello'});
    const user = f.controller.state.messages.find(m => m.text === 'hello');
    assert.ok(user.createdAt);
    assert.ok(user.groupId);
    assert.equal(user.turnId, 'turn-live');
    f.hook.onEvent({
      method: 'item/started',
      params: {
        threadId: 'timing-thread',
        turnId: 'turn-live',
        item: {id: 'native-user', type: 'userMessage', content: [{type: 'text', text: 'hello'}]}
      }
    });
    f.hook.onEvent({
      method: 'item/completed',
      params: {
        threadId: 'timing-thread',
        turnId: 'turn-live',
        item: {id: 'native-user', type: 'userMessage', content: [{type: 'text', text: 'hello'}]}
      }
    });
    assert.equal(f.controller.state.messages.filter(m => m.text === 'hello').length, 1);
    assert.equal(f.controller.state.messages[0].id, 'native-user');
    assert.equal(f.controller.state.messages[0].createdAt, user.createdAt);
    await f.controller.steer({text: 'continue'});
    const steer = f.controller.state.messages.find(m => m.text === 'continue');
    assert.equal(steer.groupId, user.groupId);
    assert.ok(steer.createdAt);
    f.hook.onEvent({
      method: 'item/started',
      params: {
        threadId: 'timing-thread',
        turnId: 'turn-live',
        item: {id: 'tool-live', type: 'commandExecution', command: 'test'}
      }
    });
    const tool = f.controller.state.tools.find(t => t.id === 'tool-live');
    assert.ok(tool.createdAt);
    assert.equal(tool.groupId, user.groupId);
    assert.equal(tool.turnId, 'turn-live');
    const persisted = observeAtomicWrite(t, path.join(root, '.runtime/ui-message-timing/timing-thread.json'), record =>
      Boolean(record.messages['answer-live']?.completedAt)
    );
    f.hook.onEvent({
      method: 'item/agentMessage/delta',
      params: {threadId: 'timing-thread', turnId: 'turn-live', itemId: 'answer-live', delta: 'result'}
    });
    f.hook.onEvent({
      method: 'item/completed',
      params: {
        threadId: 'timing-thread',
        turnId: 'turn-live',
        item: {id: 'answer-live', type: 'agentMessage', text: 'result'}
      }
    });
    f.hook.onEvent({
      method: 'turn/completed',
      params: {threadId: 'timing-thread', turn: {id: 'turn-live', status: 'completed'}}
    });
    const answer = f.controller.state.messages.find(m => m.id === 'answer-live');
    assert.ok(answer.completedAt);
    assert.equal(answer.partial, undefined);
    await persisted;
    assert.equal(f.controller.state.error, null);
    const saved = await loadUiMessageTiming(root, 'timing-thread');
    assert.equal(saved.messages['native-user'].createdAt, user.createdAt);
    assert.ok(saved.messages['answer-live'].completedAt);
    assert.ok(saved.tools['tool-live'].createdAt);
    await f.controller.close();

    const reopened = await fixture(root);
    await reopened.controller.open({model: 'gpt-6-astra', threadId: 'timing-thread'});
    const restored = reopened.controller.state.messages;
    assert.equal(restored.find(m => m.id === 'native-user').createdAt, user.createdAt);
    assert.equal(restored.find(m => m.id === 'assistant-final').createdAt, undefined);
    assert.equal(restored.find(m => m.id === 'assistant-final').partial, undefined);
    assert.equal(restored.find(m => m.id === 'native-user').groupId, user.groupId);
    assert.equal(reopened.controller.state.tools.find(t => t.id === 'tool-a').createdAt, undefined);
    await reopened.controller.close();
  } finally {
    await f.controller.close().catch(() => {});
  }
});

test('interrupted live answer persists partial without marking an earlier completed answer', async () => {
  const base = scratchBase;
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'ui-partial-'));
  const f = await fixture(root);
  try {
    await f.controller.open({model: 'gpt-6-astra'});
    await f.controller.send({text: 'new turn'});
    f.controller.state.messages.unshift({
      id: 'old-final',
      role: 'assistant',
      text: 'old final',
      turnId: 'turn-old',
      completedAt: new Date().toISOString()
    });
    f.hook.onEvent({
      method: 'item/agentMessage/delta',
      params: {threadId: 'timing-thread', turnId: 'turn-live', itemId: 'assistant-partial', delta: 'unfinished'}
    });
    const partial = f.controller.state.messages.find(m => m.id === 'assistant-partial');
    assert.equal(partial.partial, true);
    await f.controller.stop();
    assert.equal(partial.partial, true);
    assert.equal(f.controller.state.messages.find(m => m.id === 'old-final').partial, undefined);
    // The timing record is written in the background; wait for it (bounded) instead of a fixed 40 ms.
    let saved;
    for (
      let i = 0;
      i < 100 && !(saved = (await loadUiMessageTiming(root, 'timing-thread')).messages['assistant-partial']);
      i++
    )
      await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(saved?.partial, true);
  } finally {
    await f.controller.close().catch(() => {});
  }
});

test('historical assistant is partial only when native turn status proves it', async () => {
  const base = scratchBase;
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'ui-history-partial-'));
  const f = await fixture(root, {historyTurnStatus: 'interrupted'});
  try {
    await saveMainSession(root, {
      threadId: 'timing-thread',
      model: 'gpt-6-astra',
      workspace: root,
      accessMode: 'workspace-write'
    });
    await f.controller.open({model: 'gpt-6-astra', threadId: 'timing-thread'});
    assert.equal(f.controller.state.messages.find(m => m.id === 'assistant-final').partial, true);
  } finally {
    await f.controller.close().catch(() => {});
  }
});

test('turn fallback group is deterministic and does not imply a timestamp', () => {
  assert.equal(turnGroupId('old-turn'), 'turn:old-turn');
  assert.equal(turnGroupId(undefined), undefined);
});

test('quota reads without an active host are throttled for five minutes', async () => {
  const base = scratchBase;
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'ui-quota-'));
  const f = await fixture(root),
    realNow = Date.now;
  try {
    await f.controller.open({model: 'gpt-6-astra'});
    await f.controller.usage(true);
    await f.controller.close();
    const before = f.calls.filter(call => call.method === 'account/rateLimits/read').length;
    Date.now = () => realNow() + 300000;
    await f.controller.usage();
    const afterFirst = f.calls.filter(call => call.method === 'account/rateLimits/read').length;
    await f.controller.usage();
    const afterSecond = f.calls.filter(call => call.method === 'account/rateLimits/read').length;
    assert.equal(afterFirst, before + 1);
    assert.equal(afterSecond, afterFirst);
  } finally {
    Date.now = realNow;
    await f.controller.close().catch(() => {});
  }
});

test('fresh native completed turn overrides stale partial UI projection', async () => {
  const base = scratchBase;
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'ui-native-completed-'));
  const {saveUiMessageTiming} = await import('../src/ui-message-timing.mjs');
  await saveUiMessageTiming(root, 'timing-thread', {messages: {'assistant-final': {partial: true}}, tools: {}});
  await saveMainSession(root, {threadId: 'timing-thread', model: 'gpt-6-astra', workspace: root});
  const f = await fixture(root, {historyTurnStatus: 'completed'});
  try {
    await f.controller.open({model: 'gpt-6-astra', threadId: 'timing-thread'});
    assert.equal(f.controller.state.messages.find(m => m.id === 'assistant-final').partial, undefined);
  } finally {
    await f.controller.close();
  }
});
