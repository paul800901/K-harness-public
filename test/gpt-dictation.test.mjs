import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {scratchBase} from './scratch.mjs';
import {startDesktop} from '../src/desktop-server.mjs';
import {startIsolatedDesktop} from '../src/isolated-desktop.mjs';
import {runCodexDictation} from '../src/codex-dictation.mjs';
import {remoteRouteAllowed} from '../src/remote-access.mjs';

// A fake Codex app-server: records requests, never contacts a real service.
function hostFixture({account = 'chatgpt', failClose = false, stopError = false} = {}) {
  const started = Promise.withResolvers(),
    exited = Promise.withResolvers(),
    closing = Promise.withResolvers();
  const requests = [];
  let handlers,
    opened = 0,
    closes = 0;
  const openHost = options => {
    opened++;
    handlers = options;
    return {
      closed: exited.promise,
      notify() {},
      async request(method, params) {
        requests.push([method, params]);
        if (method === 'account/read') return {account: account && {type: account}};
        if (method === 'config/read') return {config: {mcp_servers: {unrelated: {}}}};
        if (method === 'thread/start') return {thread: {id: 'dictation'}};
        if (method === 'thread/realtime/start') started.resolve();
        if (method === 'thread/realtime/stop' && stopError)
          throw Error('Codex thread/realtime/stop timed out; do not replay automatically.');
      },
      async close() {
        closes++;
        closing.resolve();
        if (failClose) throw Error('Codex host process termination was not accepted.');
        exited.resolve();
      }
    };
  };
  const count = method => requests.filter(([m]) => m === method).length;
  return {
    requests,
    openHost,
    started,
    exited,
    closing,
    count,
    get handlers() {
      return handlers;
    },
    get opened() {
      return opened;
    },
    get closes() {
      return closes;
    }
  };
}

const noLocalRecognizer = () => ({
  configured: false,
  busy: false,
  close() {},
  prepare() {
    assert.fail('GPT dictation must not use local recognition');
  },
  transcribe() {
    assert.fail('GPT dictation must not use local recognition');
  }
});

async function desktop(t, root, {openVoiceHost, selfUpdate} = {}) {
  const app = await startDesktop({
    root,
    executable: 'fixture',
    port: 0,
    openVoiceHost,
    selfUpdate,
    localDictationFactory: noLocalRecognizer,
    controllerFactory: () => ({state: {}, async close() {}})
  });
  let closed = false;
  t.after(() => !closed && app.close().catch(() => {}));
  const launch = await fetch(app.createLaunchUrl(), {redirect: 'manual'}),
    cookie = launch.headers.get('set-cookie').split(';')[0];
  const state = async () => (await fetch(app.origin + '/api/state', {headers: {cookie}})).json();
  const post = (route, body, signal) =>
    fetch(app.origin + route, {
      method: 'POST',
      headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
      body: JSON.stringify(body),
      signal
    });
  return {
    app,
    state,
    post,
    async close() {
      closed = true;
      await app.close();
    }
  };
}

async function freshRoot(name) {
  await mkdir(scratchBase, {recursive: true});
  return mkdtemp(path.join(scratchBase, name + '-'));
}

test('dictation thread grants no tools, search, MCP or fallback, and stops once without replay', async () => {
  const abort = new AbortController(),
    f = hostFixture({stopError: true}),
    events = [];
  const running = runCodexDictation({openHost: f.openHost, signal: abort.signal, sdp: 'v=0 offer', emit: e => events.push(e)});
  await f.started.promise;
  const [initialize] = f.requests;
  assert.equal(initialize[0], 'initialize');
  assert.equal(initialize[1].capabilities.experimentalApi, true);
  assert.equal(initialize[1].clientInfo.name, 'k_harness_desktop');
  const params = f.requests.find(([m]) => m === 'thread/start')[1];
  const realtime = f.requests.find(([m]) => m === 'thread/realtime/start')[1];
  assert.equal(params.ephemeral, true);
  assert.deepEqual(params.environments, []);
  assert.deepEqual(params.dynamicTools, []);
  assert.equal(params.sandbox, 'read-only');
  assert.equal(params.approvalPolicy, 'never');
  assert.equal(params.allowProviderModelFallback, false);
  assert.equal(params.config.web_search, 'disabled');
  assert.equal(params.config.project_doc_max_bytes, 0);
  assert.deepEqual(params.config.memories, {use_memories: false, generate_memories: false});
  assert.equal(params.config.mcp_servers.unrelated.enabled, false);
  for (const flag of ['shell_tool', 'unified_exec', 'apps', 'multi_agent', 'plugins', 'hooks', 'goals', 'browser_use', 'code_mode'])
    assert.equal(params.config.features[flag], false, flag);
  assert.equal(realtime.version, 'v3');
  assert.deepEqual(realtime.transport, {type: 'webrtc', sdp: 'v=0 offer'});
  assert.equal(realtime.includeStartupContext, false);
  assert(!('voice' in realtime) && !('delegationAckFiller' in realtime));
  assert.equal(f.count('thread/realtime/listVoices'), 0);
  // A spoken command reaches the native core only as words: every request it makes is refused.
  for (const method of ['item/tool/call', 'item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
    assert.equal(await f.handlers.onRequest({method, params: {threadId: 'dictation', tool: 'web_search'}}), undefined);
  f.handlers.onEvent({method: 'thread/realtime/sdp', params: {threadId: 'other', sdp: 'stray'}});
  f.handlers.onEvent({method: 'thread/realtime/sdp', params: {threadId: 'dictation', sdp: 'v=0 answer'}});
  assert.deepEqual(events, [{type: 'answer', sdp: 'v=0 answer'}]);
  abort.abort();
  await running;
  assert.equal(f.closes, 1);
  assert.equal(f.count('thread/realtime/stop'), 1);
  assert.equal(f.count('thread/realtime/start'), 1);
});

test('an API key or missing login is refused before any thread starts', async () => {
  for (const account of ['apiKey', null]) {
    const f = hostFixture({account});
    await assert.rejects(
      runCodexDictation({openHost: f.openHost, signal: new AbortController().signal, sdp: 'v=0', emit() {}}),
      /ChatGPT 訂閱/
    );
    assert.equal(f.count('thread/start'), 0);
    assert.equal(f.count('thread/realtime/start'), 0);
    assert.equal(f.closes, 1);
  }
});

test('native signaling closure is distinct from failure and is never replayed', async () => {
  const f = hostFixture(),
    events = [];
  const running = runCodexDictation({openHost: f.openHost, signal: new AbortController().signal, sdp: 'v=0', emit: e => events.push(e)});
  await f.started.promise;
  f.handlers.onEvent({method: 'thread/realtime/closed', params: {threadId: 'dictation'}});
  await running;
  f.handlers.onEvent({method: 'thread/realtime/sdp', params: {threadId: 'dictation', sdp: 'late'}});
  assert.deepEqual(events, [{type: 'closed'}]);
  assert.equal(f.count('thread/realtime/start'), 1);
  assert.equal(f.opened, 1);
});

test('phone access lists exactly the two GPT dictation writes', () => {
  for (const route of ['/api/dictation/provider', '/api/dictation/gpt']) {
    assert.equal(remoteRouteAllowed('POST', route), true);
    assert.equal(remoteRouteAllowed('GET', route), false);
  }
  for (const route of ['/api/dictation/text', '/api/dictation/gpt/start', '/api/voice/gpt', '/api/voice/provider'])
    assert.equal(remoteRouteAllowed('POST', route), false, route);
});

test('GPT dictation is off for a new install, gated by components, and persists across restarts', async t => {
  const root = await freshRoot('gpt-provider');
  const f = hostFixture();
  let k = await desktop(t, root, {openVoiceHost: f.openHost});
  let state = await k.state();
  assert.equal(state.components, null);
  assert.equal(state.gptDictation, false);
  assert.equal(state.gptVoiceAvailable, false);
  assert.equal(state.dictationConfigured, false);
  // Nothing selected yet: neither choosing GPT nor starting a call is possible.
  assert.equal((await k.post('/api/dictation/provider', {gpt: true})).status, 400);
  assert.equal((await k.post('/api/dictation/gpt', {sdp: 'v=0\r\n'})).status, 400);
  assert.equal((await k.post('/api/components', {components: ['codex']})).status, 200);
  assert.equal((await k.state()).gptVoiceAvailable, true);
  assert.equal((await k.post('/api/dictation/provider', {gpt: true})).status, 400);
  assert.equal((await k.post('/api/dictation/gpt', {sdp: 'v=0\r\n'})).status, 400);
  assert.equal((await k.post('/api/components', {components: ['dictation']})).status, 200);
  assert.equal((await k.state()).gptVoiceAvailable, false);
  assert.equal((await k.post('/api/dictation/gpt', {sdp: 'v=0\r\n'})).status, 400);
  assert.equal(f.opened, 0);
  assert.equal((await k.post('/api/components', {components: ['codex', 'dictation']})).status, 200);
  for (const body of [{}, {gpt: 'yes'}, {gpt: true, extra: 1}, [true]])
    assert.equal((await k.post('/api/dictation/provider', body)).status, 400);
  const chosen = await k.post('/api/dictation/provider', {gpt: true});
  assert.deepEqual([chosen.status, await chosen.json()], [200, {gpt: true}]);
  state = await k.state();
  assert.equal(state.gptDictation, true);
  assert.equal(state.dictationConfigured, false, 'dictationConfigured keeps describing local recognition only');
  assert.equal(await readFile(path.join(root, '.runtime', 'dictation-provider'), 'utf8'), 'gpt');
  await k.close();

  k = await desktop(t, root, {openVoiceHost: f.openHost});
  assert.equal((await k.state()).gptDictation, true);
  // Returning to local always works, even after the GPT components were removed.
  assert.equal((await k.post('/api/components', {components: ['gemini']})).status, 200);
  assert.equal((await k.post('/api/dictation/provider', {gpt: false})).status, 200);
  assert.equal(await readFile(path.join(root, '.runtime', 'dictation-provider'), 'utf8'), 'local');
  await k.close();

  k = await desktop(t, root);
  state = await k.state();
  assert.equal(state.gptDictation, false);
  assert.equal(state.gptVoiceAvailable, false, 'no voice host means no GPT entry');
  assert.equal((await k.post('/api/components', {components: ['codex', 'dictation']})).status, 200);
  assert.equal((await k.post('/api/dictation/provider', {gpt: true})).status, 400);
  assert.equal(f.opened, 0);
});

test('GPT dictation streams without local recognition and refuses an API key login without starting', async t => {
  const root = await freshRoot('gpt-stream');
  await mkdir(path.join(root, '.runtime'), {recursive: true});
  await writeFile(
    path.join(root, '.runtime', 'components.json'),
    JSON.stringify({version: 1, mode: 'chosen', selected: ['codex', 'dictation']})
  );
  const key = hostFixture({account: 'apiKey'});
  const k = await desktop(t, root, {openVoiceHost: key.openHost});
  const response = await k.post('/api/dictation/gpt', {sdp: 'v=0\r\n'});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /ndjson/);
  const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'error');
  assert.match(lines[0].message, /ChatGPT 訂閱/);
  assert.equal(key.count('thread/start'), 0);
  assert.equal(key.closes, 1);
  for (const body of [{sdp: 'offer'}, {sdp: 'v=0', extra: true}, {}])
    assert.equal((await k.post('/api/dictation/gpt', body)).status, 400);
  assert.equal(key.opened, 1);
  await k.close();
});

test('a dropped connection is not replayed and an unconfirmed host exit keeps K busy', async t => {
  const root = await freshRoot('gpt-disconnect');
  await mkdir(path.join(root, '.local'), {recursive: true});
  await mkdir(path.join(root, '.runtime'), {recursive: true});
  await writeFile(path.join(root, '.local', 'update-ready.json'), JSON.stringify({ref: 'a'.repeat(40)}));
  await writeFile(
    path.join(root, '.runtime', 'components.json'),
    JSON.stringify({version: 1, mode: 'chosen', selected: ['codex', 'dictation']})
  );
  const f = hostFixture({failClose: true, stopError: true});
  const k = await desktop(t, root, {
    openVoiceHost: f.openHost,
    selfUpdate: {
      repoRoot: root,
      request() {
        assert.fail('update must not start while the voice host may be running');
      }
    }
  });
  const abort = new AbortController();
  const response = await k.post('/api/dictation/gpt', {sdp: 'v=0\r\n'}, abort.signal);
  assert.equal(response.status, 200);
  await f.started.promise;
  f.handlers.onEvent({method: 'thread/realtime/sdp', params: {threadId: 'dictation', sdp: 'v=0 answer'}});
  const reader = response.body.getReader();
  assert.deepEqual(JSON.parse(new TextDecoder().decode((await reader.read()).value)), {type: 'answer', sdp: 'v=0 answer'});
  abort.abort();
  await f.closing.promise;
  let busy;
  for (let attempt = 0; attempt < 50; attempt++) {
    const update = await k.post('/api/self-update', {});
    busy = (await update.json()).busy ?? [];
    if (busy.some(item => item.includes('GPT 聽寫'))) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert(busy.some(item => item.includes('GPT 聽寫')), busy.join(' / '));
  assert.equal(f.count('thread/realtime/start'), 1);
  assert.equal(f.count('thread/realtime/stop'), 1);
  assert.equal(f.opened, 1);
  await assert.rejects(k.app.close(), /尚未完全關閉/);
  assert.equal(f.closes, 2);
  f.exited.resolve();
  await k.close();
  assert.equal(f.count('thread/realtime/start'), 1);
});

test('only an isolated launch that allows real login receives a Codex voice host', async () => {
  for (const allowLogin of [false, true]) {
    const base = await freshRoot('gpt-isolated');
    const root = path.join(base, 'state'),
      workspace = path.join(base, 'workspace');
    await mkdir(root);
    await mkdir(workspace);
    let received;
    const app = await startIsolatedDesktop({
      root,
      workspace,
      port: 47899,
      executable: path.resolve('test-fixture', 'codex.exe'),
      commandSpec: {command: process.execPath, argsPrefix: []},
      env: {PATH: path.join(base, 'bin')},
      browsers: {request: async () => ({}), close: async () => {}, session: () => ({config: async () => null, close: async () => {}})},
      allowLogin,
      startDesktopImpl: async options => {
        received = options;
        return {controller: {async selectWorkspace() {}}, async close() {}};
      }
    });
    await app.close();
    assert.equal(typeof received.openVoiceHost, allowLogin ? 'function' : 'undefined');
  }
});
