import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createConversationController} from '../src/conversation-controller.mjs';
import {createDesktopController} from '../src/desktop-controller.mjs';
import {scratchBase} from './scratch.mjs';

const base = scratchBase;
const sourceModel = 'gpt-source',
  targetModel = 'gpt-native-target';
const entry = (model, efforts, defaultReasoningEffort) => ({
  model,
  supportedReasoningEfforts: efforts.map(reasoningEffort => ({reasoningEffort})),
  defaultReasoningEffort
});
async function fixture({childTerminal = false, childOpening} = {}) {
  await mkdir(base, {recursive: true});
  const root = await mkdtemp(path.join(base, 'fresh-target-'));
  const rows = [],
    calls = [];
  let nativeGoal = null,
    workerGate,
    workerFailure;
  let sequence = 0,
    catalog = [entry(sourceModel, ['medium', 'ultra'], 'medium'), entry(targetModel, ['low', 'high'], 'low')],
    catalogGate;
  const c = createConversationController({
    root,
    sessionFactory: options => {
      const row = {
        id: null,
        hooks: null,
        gateway: null,
        turns: [],
        continue: options.onContinueConversation,
        settledEvents: []
      };
      rows.push(row);
      let ended;
      const host = {
        closed: new Promise(r => (ended = r)),
        notify() {},
        close: async () => ended(),
        async request(method, data) {
          calls.push([method, data]);
          if (method === 'model/list') {
            if (catalogGate) {
              catalogGate.enter();
              await catalogGate.promise;
            }
            return {data: catalog};
          }
          if (method === 'account/read') return {account: {type: 'chatgpt'}};
          if (method === 'config/read') return {config: {}};
          if (method === 'thread/start') {
            if (sequence) childOpening?.();
            row.id = `native-${++sequence}`;
            return {thread: {id: row.id, turns: []}};
          }
          if (method === 'thread/goal/get') return {goal: nativeGoal};
          if (method === 'thread/loaded/list') return {data: ['native-1', 'settled-worker']};
          if (method === 'thread/backgroundTerminals/clean') childTerminal = false;
          if (method === 'thread/backgroundTerminals/list')
            return {data: childTerminal && data.threadId === 'settled-worker' ? [{itemId: 'still-live'}] : []};
          if (method === 'thread/read' && data.threadId === 'settled-worker') {
            if (workerGate) {
              workerGate.enter();
              await workerGate.promise;
            }
            if (workerFailure) throw workerFailure;
            return {
              thread: {
                id: 'settled-worker',
                parentThreadId: rows.find(r => r.id)?.id,
                status: {type: 'idle'},
                turns: [{id: 'settled-turn', status: 'completed', items: []}]
              }
            };
          }
          if (method === 'thread/read') {
            const source = rows.find(r => r.id === data.threadId);
            return {thread: {id: data.threadId, turns: source?.turns ?? []}};
          }
          if (method === 'turn/start') {
            const id = `turn-${row.id}`;
            row.hooks.onEvent({method: 'turn/started', params: {threadId: row.id, turn: {id, status: 'inProgress'}}});
            return {turn: {id}};
          }
          return {};
        }
      };
      row.disconnect = host.close;
      row.owner = createDesktopController({
        ...options,
        onConversationSettled: data => {
          row.settledEvents.push(data);
          options.onConversationSettled?.(data);
        },
        hostFactory: hooks => {
          if (!hooks.onEvent) return {...host, close: async () => {}};
          row.hooks = hooks;
          return host;
        },
        gatewayFactory: async gateway => {
          row.gateway = gateway;
          return {
            mcpConfig: {mcpServers: {k_gemini: {url: 'http://fake/mcp', headers: {Authorization: 'fake'}}}},
            close: async () => {}
          };
        }
      });
      row.owner.state.provider = 'codex';
      return row.owner;
    }
  });
  const opened = await c.open({model: sourceModel, workspace: root, effort: 'ultra', accessMode: 'read-only'});
  await c.send({threadId: opened.threadId, text: 'blank new room; only remaining work'});
  const source = rows.find(row => row.id === opened.threadId),
    turnId = `turn-${source.id}`;
  const request = args =>
    source.gateway.continueConversation(
      {mode: 'fresh', nextInstruction: 'remaining only', ...args},
      {'x-codex-turn-metadata': JSON.stringify({thread_id: source.id, turn_id: turnId})}
    );
  const receipt = () =>
    readFile(path.join(root, '.runtime/chat-continuations', `${source.id}.json`), 'utf8').then(JSON.parse);
  const finish = async (status = 'completed') => {
    source.turns = [
      {
        id: turnId,
        status,
        ...(status === 'failed' ? {error: {message: 'stream failed', codexErrorInfo: 'serverOverloaded'}} : {}),
        items: []
      }
    ];
    source.hooks.onEvent({method: 'turn/completed', params: {threadId: source.id, turn: source.turns[0]}});
    // Do not open a Windows receipt repeatedly while the writer is replacing it.
    await wait(() => c.state.threadId !== source.id || ['cancelled', 'uncertain'].includes(c.state.continuation?.status));
  };
  return {
    root,
    c,
    rows,
    calls,
    source,
    request,
    receipt,
    finish,
    setCatalog: value => (catalog = value),
    blockCatalog: value => (catalogGate = value),
    setGoal: value => (nativeGoal = value),
    setWorkerGate: value => (workerGate = value),
    setWorkerFailure: value => (workerFailure = value)
  };
}
async function wait(check) {
  const until = Date.now() + 2500;
  while (!(await check())) {
    if (Date.now() > until) throw Error('target handoff timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

const projection = state => ({
  human: state.messages.filter(m => m.role === 'user').map(m => [m.turnId, m.text]),
  tools: state.tools
    .filter(t => !['conversation_create', 'conversation_continue'].includes(t.name))
    .map(t => t.id)
    .sort(),
  goal: state.goal
    ? [state.goal.threadId, state.goal.createdAt, state.goal.objective, state.goal.status, state.goal.tokenBudget]
    : null,
  workers: state.workers.map(w => [w.provider, w.requestId, w.threadId, w.turnId]).sort(),
  completionPending: state.completionPending,
  busy: state.busy,
  questions: state.questions.length,
  queued: state.queuedMessages?.length ?? 0
});
const toolEvent = (f, tool) => {
  for (const method of ['item/started', 'item/completed'])
    f.source.hooks.onEvent({
      method,
      params: {
        threadId: f.source.id,
        turnId: `turn-${f.source.id}`,
        item: {
          id: 'own-create',
          type: 'mcpToolCall',
          server: 'k_gemini',
          tool,
          status: method === 'item/completed' ? 'completed' : 'inProgress',
          arguments: {nextInstruction: 'remaining only'}
        }
      }
    });
};
for (const scenario of [
  {name: 'bare-own-tool', change: f => toolEvent(f, 'conversation_create'), status: 'sent'},
  {
    name: 'unrelated-command',
    change: f =>
      f.source.hooks.onEvent({
        method: 'item/started',
        params: {
          threadId: f.source.id,
          turnId: `turn-${f.source.id}`,
          item: {
            id: 'new-command',
            type: 'commandExecution',
            command: 'not executed synthetic event',
            status: 'completed'
          }
        }
      }),
    status: 'cancelled'
  },
  {
    name: 'same-human-input-echo',
    change: f => {
      for (const method of ['item/started', 'item/completed'])
        f.source.hooks.onEvent({
          method,
          params: {
            threadId: f.source.id,
            turnId: `turn-${f.source.id}`,
            item: {
              id: 'native-human-echo',
              type: 'userMessage',
              content: [{type: 'text', text: 'blank new room; only remaining work'}]
            }
          }
        });
    },
    status: 'sent'
  },
  {
    name: 'changed-human-input',
    change: f =>
      f.source.hooks.onEvent({
        method: 'item/completed',
        params: {
          threadId: f.source.id,
          turnId: `turn-${f.source.id}`,
          item: {
            id: 'another-human',
            type: 'userMessage',
            content: [{type: 'text', text: 'different human instruction'}]
          }
        }
      }),
    status: 'cancelled'
  },
  {
    name: 'paused-goal-usage-only',
    goal: true,
    change: f => {
      const goal = {...f.source.owner.state.goal, tokensUsed: 20, updatedAt: 2};
      f.setGoal(goal);
      f.source.hooks.onEvent({method: 'thread/goal/updated', params: {threadId: f.source.id, goal}});
    },
    status: 'sent'
  },
  {
    name: 'paused-goal-objective-change',
    goal: true,
    change: f => {
      const goal = {...f.source.owner.state.goal, objective: 'new objective'};
      f.setGoal(goal);
      f.source.hooks.onEvent({method: 'thread/goal/updated', params: {threadId: f.source.id, goal}});
    },
    status: 'cancelled'
  }
])
  test('source guard normal-settlement probe ' + scenario.name, async () => {
    const f = await fixture();
    try {
      if (scenario.goal)
        f.setGoal({
          threadId: f.source.id,
          createdAt: 1,
          objective: 'remaining',
          status: 'paused',
          tokenBudget: null,
          tokensUsed: 10
        });
      const accepted = await f.request({});
      const before = projection(f.source.owner.state);
      scenario.change(f);
      const after = projection(f.source.owner.state);
      assert.equal(accepted.accepted, true);
      assert.equal(JSON.stringify(before) === JSON.stringify(after), scenario.status === 'sent');
      await f.finish();
      const receipt = await f.receipt();
      assert.equal(receipt.status, scenario.status);
      assert.equal(f.calls.filter(([m]) => m === 'thread/start').length, scenario.status === 'sent' ? 2 : 1);
    } finally {
      await f.c.close();
    }
  });

for (const event of ['duplicate', 'child-terminal', 'worker-restarted', 'old-tool', 'other-server', 'new-turn', 'corrected', 'old-turn', 'old-failure']) {
  test('handoff source readback during ' + event, async () => {
    const f = await fixture({childTerminal: event === 'child-terminal', childOpening() {
      const threadId = f.source.id;
      if (event === 'old-turn')
        f.source.hooks.onEvent({method: 'turn/completed', params: {threadId, turn: {id: 'old', status: 'completed'}}});
      if (event === 'old-failure')
        f.source.hooks.onEvent({method: 'turn/completed', params: {threadId, turn: {id: 'old', status: 'failed'}}});
      if (event === 'corrected')
        f.source.hooks.onEvent({method: 'turn/completed',
          params: {threadId, turn: {...f.source.turns[0], status: 'interrupted'}}});
      if (event === 'new-turn') {
        for (const status of ['inProgress', 'completed'])
          f.source.hooks.onEvent({method: status === 'inProgress' ? 'turn/started' : 'turn/completed',
            params: {threadId, turn: {id: 'later-turn', status, items: []}}});
      }
      if (event === 'duplicate')
        f.source.hooks.onEvent({method: 'turn/completed', params: {threadId, turn: f.source.turns[0]}});
      if (event === 'worker-restarted')
        Object.assign(f.source.owner.state.workers[0], {settled: false, status: 'running'});
      if (event === 'old-tool' || event === 'other-server')
        f.source.hooks.onEvent({method: 'item/completed', params: {
          threadId, turnId: event === 'old-tool' ? 'old' : 'turn-' + threadId,
          item: event === 'old-tool' ? {type: 'commandExecution', id: 'old-command', status: 'completed'} :
            {type: 'mcpToolCall', id: 'unrelated', server: 'other', tool: 'conversation_create', status: 'completed'}
        }});
    }});
    try {
      f.source.owner.state.messages.unshift({turnId: 'old', role: 'user', text: 'an earlier turn'});
      if (event !== 'old-failure')
        f.source.owner.state.messages.push({turnId: 'old', role: 'assistant', text: 'earlier reply', completedAt: '2026-12-11T00:00:00Z'});
      f.source.hooks.onEvent({method: 'item/completed', params: {
        threadId: f.source.id, turnId: 'old',
        item: {id: 'old-dispatch', type: 'collabAgentToolCall', tool: 'spawn_agent',
          receiverThreadIds: ['settled-worker'], status: 'completed'}
      }});
      await f.source.owner.workers();
      await f.request({});
      await f.finish();
      const receipt = await f.receipt();
      const sent = ['duplicate', 'old-tool', 'old-turn', 'old-failure'].includes(event);
      assert.equal(receipt.status, sent ? 'sent' : 'cancelled', receipt.error);
      assert.equal(f.source.settledEvents.length, ['new-turn', 'corrected'].includes(event) ? 2 : 1);
      if (event === 'corrected') assert.match(receipt.error, /更正/);
      if (event === 'new-turn') assert.match(receipt.error, /其他回合/);
      assert.equal(f.calls.filter(([m]) => m === 'turn/start').length, sent ? 2 : 1);
      if (event === 'child-terminal') assert.equal(receipt.newThreadId, undefined);
    } finally {
      await f.c.close();
    }
  });
}

for (const slow of [false, true])
  test(
    'unchanged settled historical worker readback ' +
      (slow ? 'delayed' : 'immediate') +
      ' does not revoke accepted handoff',
    async () => {
      const f = await fixture();
      let enter, release;
      const entered = new Promise(r => (enter = r)),
        promise = new Promise(r => (release = r));
      try {
        f.source.hooks.onEvent({
          method: 'item/completed',
          params: {
            threadId: f.source.id,
            turnId: `turn-${f.source.id}`,
            item: {
              id: 'old-dispatch',
              type: 'collabAgentToolCall',
              tool: 'spawn_agent',
              receiverThreadIds: ['settled-worker'],
              status: 'completed'
            }
          }
        });
        await f.source.owner.workers();
        const accepted = await f.request({});
        toolEvent(f, 'conversation_create');
        const before = projection(f.source.owner.state);
        if (slow) f.setWorkerGate({enter, promise});
        const finishing = f.finish();
        if (slow) {
          await entered;
          await new Promise(setImmediate);
          assert.equal(f.source.settledEvents.length, 0);
          assert.equal(f.source.owner.state.completionPending, true);
          assert.equal((await f.receipt()).status, 'pending');
          release();
        }
        await finishing;
        const terminal = projection(f.source.owner.state),
          receipt = await f.receipt();
        release();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(accepted.accepted, true);
        assert.equal(f.source.settledEvents.length, 1);
        assert.equal(f.calls.filter(([m]) => m === 'thread/start').length, 2);
        assert.deepEqual(terminal.human, before.human);
        assert.deepEqual(terminal.tools, before.tools);
        assert.deepEqual(terminal.workers, before.workers);
        assert.deepEqual(terminal.goal, before.goal);
        assert.equal(receipt.status, 'sent');
      } finally {
        release();
        f.setWorkerFailure(null);
        await f.c.close();
      }
    }
  );

for (const action of ['worker-failure', 'stop', 'new-human', 'new-native-turn', 'new-native-turn-completed'])
  test('delayed completion readback does not hand off after ' + action, async () => {
    const f = await fixture();
    let enter, release;
    const entered = new Promise(r => (enter = r)),
      promise = new Promise(r => (release = r));
    try {
      f.source.hooks.onEvent({
        method: 'item/completed',
        params: {
          threadId: f.source.id,
          turnId: `turn-${f.source.id}`,
          item: {
            id: 'old-dispatch',
            type: 'collabAgentToolCall',
            tool: 'spawn_agent',
            receiverThreadIds: ['settled-worker'],
            status: 'completed'
          }
        }
      });
      await f.source.owner.workers();
      await f.request({});
      f.setWorkerGate({enter, promise});
      const finishing = f.finish();
      await entered;
      let operation;
      if (action === 'worker-failure') f.setWorkerFailure(Error('synthetic worker read unavailable'));
      if (action === 'stop') operation = f.c.stop({threadId: f.source.id});
      if (action === 'new-human')
        f.source.hooks.onEvent({
          method: 'item/completed',
          params: {
            threadId: f.source.id,
            turnId: 'new-native-turn',
            item: {
              id: 'new-human',
              type: 'userMessage',
              content: [{type: 'text', text: 'new instruction while old worker refresh waits'}]
            }
          }
        });
      if (action.startsWith('new-native-turn'))
        f.source.hooks.onEvent({
          method: 'turn/started',
          params: {threadId: f.source.id, turn: {id: 'new-native-turn', status: 'inProgress'}}
        });
      if (action === 'new-native-turn-completed') {
        const next = {id: 'new-native-turn', status: 'completed', items: []};
        f.source.turns.push(next);
        f.source.hooks.onEvent({method: 'turn/completed', params: {threadId: f.source.id, turn: next}});
      }
      // The blocked read is a real gate, not a timeout: release only after the invalidating event.
      release();
      if (operation) await operation;
      await finishing;
      if (action === 'stop')
        assert.equal(f.source.settledEvents.find(e => e.turnId === `turn-${f.source.id}`)?.status, 'completed');
      const receipt = await f.receipt();
      assert.equal(receipt.status, 'cancelled');
      assert.equal(receipt.newThreadId, undefined);
      assert.equal(f.calls.filter(([m]) => m === 'thread/start').length, 1);
    } finally {
      release();
      f.setWorkerFailure(null);
      await f.c.close();
    }
  });

test('a disconnected Codex source cancels an accepted move without masking the offline state', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.request({})).accepted, true);
    assert.equal(f.c.state.handingOff, true);
    await f.source.disconnect();
    await wait(() => f.c.state.continuation?.status === 'cancelled');
    assert.equal(f.c.state.status, 'offline');
    assert.equal(f.c.state.busy, false);
    assert.ok(!f.c.state.handingOff);
    assert.equal((await f.receipt()).status, 'cancelled');
    assert.equal(f.source.settledEvents.length, 1);
    assert.equal(f.calls.filter(([method]) => method === 'thread/start').length, 1);
  } finally {
    await f.c.close();
  }
});
