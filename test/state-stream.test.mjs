import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {startDesktop} from '../src/desktop-server.mjs';
import {createStateStream, applyStateEvent} from '../shared/state-stream.mjs';
import {remoteStateEvent} from '../shared/remote-state.mjs';
import {scratchBase} from './scratch.mjs';
import {pathToFileURL} from 'node:url';

const stateWith = (messages = [], tools = []) => ({
  status: 'working',
  busy: true,
  progress: {plan: []},
  messages,
  tools
});

test('background revisions skip selected history while source revisions preserve in-place changes', () => {
  const stream = createStateStream(),
    state = stateWith([{id: 'm', text: 'before'}], [{id: 't', output: 'before'}]);
  let token = {};
  let client = applyStateEvent(null, stream.snapshot(state, token));
  // Getter counts assert actual skipped work, not a timing threshold on a busy PC.
  let reads = 0;
  Object.defineProperty(state.messages[0], 'text', {
    enumerable: true,
    configurable: true,
    get: () => {
      reads++;
      return 'before';
    }
  });
  for (let i = 0; i < 4; i++) {
    state.conversationActivity = [{threadId: `background-${i}`, busy: true}];
    const event = stream.update(state, token);
    assert.equal(event.changes.messages, undefined);
    client = applyStateEvent(client, event);
  }
  assert.equal(reads, 0);
  Object.defineProperty(state.messages[0], 'text', {
    enumerable: true,
    configurable: true,
    value: 'after',
    writable: true
  });
  state.tools[0].output = 'after';
  token = {};
  client = applyStateEvent(client, stream.update(state, token));
  assert.deepEqual(client, state);
  // Callers without tokens retain the original in-place-safe path.
  state.messages[0].text += ' fallback';
  client = applyStateEvent(client, stream.update(state));
  assert.deepEqual(client, state);
});

test('desktop defers settled records, keeps live output, and skips unchanged tools during text updates', () => {
  const stream = createStateStream({deferDetails: true});
  let reads = 0;
  const tool = {
    id: 't', status: 'running', output: 'live',
    get details() { reads++; return {input: 'payload'}; }
  };
  const state = stateWith([{id: 'm', text: 'first'}], [tool]);
  state.turnDiffs = [{turnId: 'turn', diff: 'a'.repeat(100000)}];
  let version = {messages: {}, tools: {}, toolMetadata: {}};
  let client = applyStateEvent(null, stream.snapshot(state, version));
  assert.equal(client.tools[0].output, 'live');
  assert.equal(client.turnDiffs[0].diff, undefined);
  const initial = client.turnDiffs[0].version;
  reads = 0;
  state.messages[0].text += ' delta';
  version = {...version, messages: {}};
  client = applyStateEvent(client, stream.update(state, version));
  assert.equal(reads, 0);
  assert.equal(client.messages[0].text, 'first delta');
  tool.output += ' line';
  version = {...version, tools: {}};
  client = applyStateEvent(client, stream.update(state, version));
  assert.equal(client.tools[0].output, 'live line');
  assert.equal(reads, 0, 'an output-only change must not reserialize tool metadata');
  tool.status = 'completed';
  tool.patchChanges = [{diff: 'private patch'}];
  state.turnDiffs[0].diff = 'b'.repeat(100000);
  const update = stream.update(state, {});
  assert(JSON.stringify(update).length < 1000);
  client = applyStateEvent(client, update);
  assert.notEqual(client.turnDiffs[0].version, initial);
  assert.deepEqual(client.tools[0], {id: 't', status: 'completed', detailsDeferred: true, hasPatchChanges: true});
  assert.equal(tool.output, 'live line');
  assert.deepEqual(client, stream.snapshot(state, {}).state);
  tool.status = 'running';
  tool.output = 'next';
  client = applyStateEvent(client, stream.update(state, {}));
  assert.equal(client.tools[0].output, 'next');
  assert.deepEqual(client, stream.snapshot(state, {}).state);
});

test('desktop and phone preserve patch availability without sending the patch twice', () => {
  const stream = createStateStream({deferDetails: true});
  const tool = {id: 't', status: 'completed', patchChanges: [{diff: 'sensitive'}]};
  const state = stateWith([], [tool]);
  const phone = event => JSON.parse(JSON.stringify(remoteStateEvent(event)));
  let view = applyStateEvent(null, phone(stream.snapshot(state)));
  assert.equal(view.tools[0].hasPatchChanges, true);
  assert.equal(view.tools[0].patchChanges, undefined);
  tool.status = 'failed';
  state.tools.push({...tool, id: 't2'});
  view = applyStateEvent(view, phone(stream.update(state)));
  assert.deepEqual(view.tools.map(t => t.hasPatchChanges), [true, true]);
  assert(!JSON.stringify(view).includes('sensitive'));
});

test('room switch uses fresh JSON records directly and never mutates them during later deltas', () => {
  const stream = createStateStream({deferDetails: true});
  const token = {messages: {}, tools: {}, toolMetadata: {}};
  const state = {...stateWith([{id: 'm', text: 'old'}]), threadId: 'a'};
  const wire = e => JSON.parse(JSON.stringify(e));
  const previous = applyStateEvent(null, wire(stream.snapshot(state, token)));
  state.threadId = 'b';
  state.messages = [{id: 'b', text: 'new'}];
  state.tools = [{id: 't', output: 'live', status: 'running'}];
  const event = wire(stream.update(state, token));
  const display = applyStateEvent(previous, event);
  const first = event.changes.messages.upsert[0].message;
  assert.equal(display.messages[0], first);
  assert.equal(display.tools[0], event.changes.tools.upsert[0].tool);
  state.messages[0].text += ' text';
  state.tools[0].output += ' output';
  const next = applyStateEvent(display, wire(stream.update(state)));
  assert.equal(next.messages[0].text, 'new text');
  assert.equal(next.tools[0].output, 'live output');
  assert.equal(first.text, 'new');
  assert.equal(display.tools[0].output, 'live');
  assert.equal(previous.messages[0].text, 'old');
});

test('snapshots on connect/reconnect resynchronize state', () => {
  const stream = createStateStream();
  const state = stateWith([{id: 'm1', role: 'assistant', text: 'one'}]);
  let client = applyStateEvent(null, stream.snapshot(state));
  state.messages[0].text += ' two';
  client = applyStateEvent(client, stream.update(state));
  assert.equal(client.messages[0].text, 'one two');
  // A reconnect receives a fresh complete snapshot, not a dependent patch.
  const reconnected = applyStateEvent(null, stream.snapshot(state));
  assert.deepEqual(reconnected, state);
});

test('mutated messages and tools stream compact append patches without drift', () => {
  const stream = createStateStream();
  const state = stateWith(
    [{id: 'm1', role: 'assistant', text: 'hello'}],
    [{id: 't1', name: 'shell', status: 'running', output: 'abc'}]
  );
  let client = applyStateEvent(null, stream.snapshot(state));
  state.messages[0].text += ' world';
  state.tools[0].output += ' def';
  const event = stream.update(state);
  assert.equal(event.changes.messages.upsert[0].op, 'append');
  assert.equal(event.changes.tools.upsert[0].op, 'append');
  client = applyStateEvent(client, event);
  assert.deepEqual(client, state);
});

test('long room tail updates stay compact while nested edits, insertions and moves survive', () => {
  const stream = createStateStream();
  const state = stateWith([], Array.from({length: 16143}, (_, i) => ({id: 't' + i, output: '', details: {i}})));
  let client = applyStateEvent(null, stream.snapshot(stateWith()));
  const apply = () => {
    const event = JSON.parse(JSON.stringify(stream.update(state)));
    client = applyStateEvent(client, event);
    assert.deepEqual(client, state);
    return event.changes.tools;
  };
  assert.equal(apply().order, undefined);
  state.tools[0].details.i++;
  state.tools[0].output = 'changed';
  state.tools.push({id: 'last', output: 'ok'});
  const delta = apply();
  assert.equal(delta.order, undefined);
  assert.ok(JSON.stringify(delta).length < 500);
  state.tools.splice(1, 0, {id: 'middle', output: ''});
  assert.equal(apply().order[1], 'middle');
  state.tools.reverse();
  assert.equal(apply().order[0], 'last');
});

test('batch indexes include new items and partial orders keep omitted items', () => {
  const tools = {
    upsert: [
      {id: 'b', op: 'set', tool: {id: 'b', output: '1'}},
      {id: 'b', op: 'append', output: '2'}
    ],
    order: ['b']
  };
  const result = applyStateEvent(stateWith([], [{id: 'a'}]), {type: 'patch', changes: {tools}});
  assert.deepEqual(result.tools, [{id: 'b', output: '12'}, {id: 'a'}]);
});

test('removal and reordering are represented and applied', () => {
  const stream = createStateStream();
  const state = stateWith(
    [
      {id: 'a', role: 'user', text: 'A'},
      {id: 'b', role: 'assistant', text: 'B'}
    ],
    [
      {id: 'x', output: 'x'},
      {id: 'y', output: 'y'}
    ]
  );
  let client = applyStateEvent(null, stream.snapshot(state));
  state.messages.splice(0, 1);
  state.messages.reverse();
  state.tools.splice(0, 1);
  state.tools.reverse();
  const event = stream.update(state);
  assert.deepEqual(event.changes.messages.remove, ['a']);
  assert.deepEqual(event.changes.messages.order, ['b']);
  assert.deepEqual(event.changes.tools.remove, ['x']);
  client = applyStateEvent(client, event);
  assert.deepEqual(client, state);
});

test('a second SSE client receives a snapshot only after pending changes reach the first client', async () => {
  const root = await mkdtemp(path.join(scratchBase, 'sse-reconnect-'));
  const state = {status: 'ready', messages: [{id: 'm1', role: 'assistant', text: 'before'}], tools: []};
  let notify;
  const app = await startDesktop({
    root,
    executable: 'fixture',
    port: 0,
    controllerFactory: ({onChange}) => {
      notify = onChange;
      return {state, historyVersion: {}, close: async () => {}};
    }
  });
  const streams = [];
  async function connect() {
    const home = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = home.headers.get('set-cookie').split(';')[0];
    const response = await fetch(new URL('/api/events', app.origin), {headers: {cookie}});
    const reader = response.body.getReader();
    streams.push(reader);
    const decoder = new TextDecoder();
    let buffer = '';
    return {
      read: async () => {
        while (!buffer.includes('\n\n')) {
          const part = await reader.read();
          if (part.done) throw Error('SSE ended before an event');
          buffer += decoder.decode(part.value, {stream: true});
        }
        const end = buffer.indexOf('\n\n'),
          frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data: '));
        return JSON.parse(data.slice(6));
      }
    };
  }
  try {
    const first = await connect();
    assert.equal((await first.read()).type, 'snapshot');
    state.messages[0].text += ' after';
    notify();
    await new Promise(resolve => setTimeout(resolve, 10));
    const second = await connect();
    const snapshot = await second.read();
    assert.equal(snapshot.type, 'snapshot');
    assert.equal(snapshot.state.messages[0].text, 'before after');
    const patch = await first.read();
    assert.equal(patch.type, 'patch');
    assert.equal(patch.changes.messages.upsert[0].op, 'append');
    const restored = applyStateEvent(
      {status: 'ready', messages: [{id: 'm1', role: 'assistant', text: 'before'}], tools: []},
      patch
    );
    assert.equal(restored.messages[0].text, 'before after');
    // A silent in-place edit must reach both existing views before a new baseline is captured.
    state.messages[0].text += '!';
    const third = await connect();
    const latest = await third.read();
    for (const [view, previous] of [[first, restored], [second, snapshot.state]]) {
      const delta = await view.read();
      assert.equal(applyStateEvent(previous, delta).messages[0].text, latest.state.messages[0].text);
    }
  } finally {
    for (const reader of streams) await reader.cancel().catch(() => {});
    await app.close();
  }
});

test('benchmark 50-tool long conversation bytes and reducer cost; keep evidence', async () => {
  const messages = Array.from({length: 80}, (_, i) => ({
    id: `m${i}`,
    role: i % 2 ? 'assistant' : 'user',
    text: `message ${i} ` + 'x'.repeat(500)
  }));
  const tools = Array.from({length: 50}, (_, i) => ({
    id: `t${i}`,
    name: 'shell',
    status: 'completed',
    details: {command: `command ${i}`},
    output: 'o'.repeat(20000)
  }));
  const state = stateWith(messages, tools),
    stream = createStateStream();
  let client = applyStateEvent(null, stream.snapshot(state));
  let fullBytes = 0,
    patchBytes = 0,
    reducerMs = 0;
  const sampleCount = 120;
  for (let i = 0; i < sampleCount; i++) {
    state.messages.at(-1).text += 'delta-' + i + ';';
    const full = JSON.stringify(state);
    const event = stream.update(state);
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    fullBytes += Buffer.byteLength(full);
    patchBytes += Buffer.byteLength(frame);
    const start = performance.now();
    client = applyStateEvent(client, event);
    reducerMs += performance.now() - start;
  }
  assert.deepEqual(client, state);
  const intervalSeconds = 0.06,
    samplesPerSecond = 1 / intervalSeconds;
  const result = {
    scenario: {toolCalls: 50, messages: 80, toolOutputBytes: 1000000, events: sampleCount, intervalMs: 60},
    baseline: {
      meanBytesPerEvent: Math.round(fullBytes / sampleCount),
      estimatedBytesPerSecond: Math.round((fullBytes / sampleCount) * samplesPerSecond)
    },
    incremental: {
      meanBytesPerEvent: Math.round(patchBytes / sampleCount),
      estimatedBytesPerSecond: Math.round((patchBytes / sampleCount) * samplesPerSecond)
    },
    reducer: {meanApplyMs: Number((reducerMs / sampleCount).toFixed(4)), totalMs: Number(reducerMs.toFixed(2))},
    note: 'Synthetic Node benchmark; no browser rendering time measured.'
  };
  const path = new URL('stream-benchmark.json', pathToFileURL(scratchBase + '/'));
  await mkdir(new URL('.', path), {recursive: true});
  await writeFile(path, JSON.stringify(result, null, 2) + '\n');
  assert.ok(patchBytes < fullBytes / 100);
});
