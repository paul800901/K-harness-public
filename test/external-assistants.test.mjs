import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {mkdtemp, mkdir, readFile, writeFile, access} from 'node:fs/promises';
import path from 'node:path';
import {createVoiceSecretary} from '../src/voice-secretary.mjs';
import {
  startExternalAssistants,
  externalTokenHash,
  validateExternalConfig,
  listExternalAssistants,
  removeExternalAssistant
} from '../src/external-assistants.mjs';
import {remoteRouteAllowed} from '../src/remote-access.mjs';
import {scratchBase} from './scratch.mjs';
import {startConfiguredDesktop} from './configured-desktop.mjs';

const SERVE_HOST = 'assistant.example.test';

const freePort = () =>
  new Promise(resolve => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const {port} = s.address();
      s.close(() => resolve(port));
    });
  });

function call(port, {token, message, method = 'POST', pathName = '/mcp'}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathName,
        method,
        headers: {
          host: SERVE_HOST,
          ...(token ? {authorization: `Bearer ${token}`} : {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        }
      },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (text += chunk));
        res.on('end', () => {
          const data = text
            .split(/\r?\n/u)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trim())
            .join('\n');
          resolve({status: res.statusCode, json: data || text ? JSON.parse(data || text) : null});
        });
      }
    );
    req.on('error', reject);
    req.end(message ? JSON.stringify(message) : undefined);
  });
}
const tool = (port, token, name, args) =>
  call(port, {token, message: {jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name, arguments: args}}});

async function setup({accepting, track, allowRelay = true} = {}) {
  const root = await mkdtemp(path.join(scratchBase, 'external-assistant-'));
  const port = await freePort(),
    token = 'muse-test-token',
    file = path.join(root, '.local', 'external-assistants.json');
  await mkdir(path.dirname(file), {recursive: true});
  await writeFile(file, JSON.stringify({port, assistants: [{name: 'Muse', allowRelay, tokenHash: externalTokenHash(token), createdAt: '2026-12-11T09:00:00.000Z'}]}));
  const sent = [];
  const rooms = {
    list: async () => [{threadId: 'r1', title: '甲房', workspace: 'D:\\work', status: 'idle', pendingNotes: 0}],
    session: async id => (id === 'r1' ? {threadId: 'r1', title: '甲房'} : null),
    read: async () => ({messages: []}),
    peek: () => null,
    send: async data => {
      sent.push(data);
      return {sent: true};
    },
    note: async () => {}
  };
  const instances = new Map();
  const assistant = name => {
    if (!instances.has(name))
      instances.set(
        name,
        createVoiceSecretary({
          root,
          rooms,
          logFile: path.join('.runtime', 'external-assistants', `${name}.jsonl`),
          relayLabel: `${name} 轉達`
        })
      );
    return instances.get(name);
  };
  const gateway = await startExternalAssistants({file, assistant, ...(accepting ? {accepting} : {}), ...(track ? {track} : {})});
  return {root, port, token, file, sent, gateway};
}

test('external assistant entry needs its own bearer token and only answers POST /mcp', async () => {
  const f = await setup();
  try {
    assert.equal((await call(f.port, {message: {}})).status, 401);
    assert.equal((await call(f.port, {token: 'wrong', message: {}})).status, 401);
    assert.equal((await call(f.port, {token: f.token, method: 'GET'})).status, 405);
    assert.equal((await call(f.port, {token: f.token, pathName: '/other', message: {}})).status, 404);
    // Removing the assistant from the config revokes it on its next request, without restarting K.
    await writeFile(f.file, JSON.stringify({port: f.port, assistants: []}));
    assert.equal((await tool(f.port, f.token, 'room_list', {})).status, 401);
  } finally {
    await f.gateway.close();
  }
});

test('external assistant sees the secretary room tools without notes and relays under its own name and log', async () => {
  const f = await setup();
  try {
    const init = await call(f.port, {
      token: f.token,
      message: {jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 't', version: '1'}}}
    });
    assert.equal(init.status, 200);
    const listed = await call(f.port, {token: f.token, message: {jsonrpc: '2.0', id: 3, method: 'tools/list', params: {}}});
    assert.deepEqual(
      listed.json.result.tools.map(t => t.name).sort(),
      ['file_find', 'file_list', 'file_read', 'options_list', 'room_create', 'room_list', 'room_read', 'room_send']
    );

    const rooms = JSON.parse((await tool(f.port, f.token, 'room_list', {})).json.result.content[0].text);
    assert.equal(rooms.rooms[0].threadId, 'r1');

    const sent = (await tool(f.port, f.token, 'room_send', {threadId: 'r1', text: '幫我看一下排程'})).json.result;
    assert.equal(sent.isError, undefined);
    assert.equal(JSON.parse(sent.content[0].text).status, 'sent');
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /^（Muse 轉達 #[a-z0-9]{6}）\n幫我看一下排程$/u);
    // Its own log; the secretary room's log is untouched.
    const log = await readFile(path.join(f.root, '.runtime', 'external-assistants', 'Muse.jsonl'), 'utf8');
    assert.match(log, /"type":"send"/u);
    await assert.rejects(access(path.join(f.root, '.runtime', 'voice-secretary.jsonl')));

    const extra = (await tool(f.port, f.token, 'room_send', {threadId: 'r1', text: 'x', model: 'gpt'})).json;
    assert.ok(extra.error || extra.result.isError);
    assert.equal(f.sent.length, 1);
  } finally {
    await f.gateway.close();
  }
});

test('external assistant entry refuses work while K closes or updates, and parallel requests keep their own replies', async () => {
  let open = true,
    running = 0,
    seen = 0;
  const f = await setup({
    accepting: () => open,
    track: async fn => {
      running++;
      seen = Math.max(seen, running);
      try {
        return await fn();
      } finally {
        running--;
      }
    }
  });
  try {
    const [a, b] = await Promise.all([tool(f.port, f.token, 'room_list', {}), tool(f.port, f.token, 'room_read', {threadId: 'r1'})]);
    assert.equal(JSON.parse(a.json.result.content[0].text).rooms[0].threadId, 'r1');
    assert.equal(JSON.parse(b.json.result.content[0].text).threadId, 'r1');
    assert.ok(seen >= 1 && running === 0, 'each tool run is counted while it runs');
    open = false;
    assert.equal((await tool(f.port, f.token, 'room_send', {threadId: 'r1', text: 'x'})).status, 503);
    assert.equal(f.sent.length, 0);
  } finally {
    await f.gateway.close();
  }
});

test('Settings lists each linked assistant with when it was linked and last used, and removing one revokes it', async () => {
  const f = await setup();
  try {
    assert.deepEqual((await listExternalAssistants(f.file)).assistants, [
      {name: 'Muse', allowRelay: true, createdAt: '2026-12-11T09:00:00.000Z', lastUsedAt: null}
    ]);
    assert.equal((await tool(f.port, f.token, 'room_list', {})).status, 200);
  } finally {
    await f.gateway.close();
  }
  const [linked] = (await listExternalAssistants(f.file)).assistants;
  assert.ok(Date.now() - Date.parse(linked.lastUsedAt) < 60_000, 'a used link shows when');
  await assert.rejects(removeExternalAssistant(f.file, 'Echo'), /沒有名為/);
  assert.deepEqual((await removeExternalAssistant(f.file, 'Muse')).assistants, []);
  // Linking Muse again within the minute: the removed link's use is not shown, and the new link's first use is recorded.
  await new Promise(resolve => setTimeout(resolve, 5));
  const relinked = {name: 'Muse', tokenHash: externalTokenHash('new'), createdAt: new Date().toISOString()};
  await writeFile(f.file, JSON.stringify({port: f.port, assistants: [relinked]}));
  assert.equal((await listExternalAssistants(f.file)).assistants[0].lastUsedAt, null);
  const again = await startExternalAssistants({file: f.file, assistant: () => ({tool: async () => ({})})});
  try {
    assert.equal((await tool(f.port, f.token, 'room_list', {})).status, 401);
    assert.equal((await tool(f.port, 'new', 'room_list', {})).status, 200);
  } finally {
    await again.close();
  }
  assert.ok((await listExternalAssistants(f.file)).assistants[0].lastUsedAt >= relinked.createdAt);
  assert.equal(remoteRouteAllowed('GET', '/api/external-assistants'), true);
  assert.equal(remoteRouteAllowed('POST', '/api/external-assistants/remove'), true);
});

test('external assistant config rejects bad names, duplicates and hashes', () => {
  const hash = externalTokenHash('t');
  assert.throws(() => validateExternalConfig({port: 47833, assistants: [{name: '../x', tokenHash: hash}]}), /名稱/);
  assert.throws(
    () => validateExternalConfig({port: 47833, assistants: [{name: 'Muse', tokenHash: hash}, {name: 'muse', tokenHash: hash}]}),
    /重複/
  );
  assert.throws(() => validateExternalConfig({port: 47833, assistants: [{name: 'Muse', tokenHash: 'abc'}]}), /tokenHash/);
  assert.throws(() => validateExternalConfig({port: 47833, assistants: [{name: 'Muse ', tokenHash: hash}]}), /名稱/);
  assert.throws(() => validateExternalConfig({port: 47833, assistants: [{name: '語'.repeat(33), tokenHash: hash}]}), /名稱/);
  assert.throws(() => validateExternalConfig({port: 80, assistants: []}), /port/);
});

test('simultaneous removals from two settings pages keep both assistants removed', async () => {
  const file = path.join(scratchBase, 'links.json');
  const assistants = ['A', 'B', 'C'].map(name => ({name, tokenHash: externalTokenHash(name)}));
  await writeFile(file, JSON.stringify({port: 47833, assistants}));
  const results = await Promise.allSettled(['A', 'A', 'B'].map(name => removeExternalAssistant(file, name)));
  assert.deepEqual((await listExternalAssistants(file)).assistants.map(a => a.name), ['C']);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled']);
});

test('read-only pairing omits delivery and creation, including on direct calls', async () => {
  const f = await setup({allowRelay: false});
  try {
    const listed = await call(f.port, {token: f.token, message: {jsonrpc: '2.0', id: 3, method: 'tools/list', params: {}}});
    assert.deepEqual(listed.json.result.tools.map(t => t.name).sort(),
      ['file_find', 'file_list', 'file_read', 'options_list', 'room_list', 'room_read']);
    for (const name of ['room_send', 'room_create']) {
      const {json} = await tool(f.port, f.token, name, {threadId: 'r1', text: '測試'});
      assert(json.error || json.result?.isError);
    }
    assert.deepEqual(f.sent, []);
  } finally {
    await f.gateway.close();
  }
});

test('external component starts only by opt-in, refuses revoked links and stops listening when deselected', async () => {
  const root = await mkdtemp(path.join(scratchBase, 'linked-desktop-')), port = await freePort();
  const file = path.join(root, '.local', 'external-assistants.json');
  await mkdir(path.dirname(file), {recursive: true});
  const token = 'synthetic-local';
  await writeFile(file, JSON.stringify({port, assistants: [{name: 'Muse', tokenHash: externalTokenHash(token)}]}));
  const options = {root, port: 0, controllerFactory: () => ({
    state: {}, async close() {}, externalAssistant: () => ({tool: () => ({rooms: []})})
  })};
  const off = await startConfiguredDesktop(options, ['codex']);
  try {
    await assert.rejects(call(port, {token}), {code: 'ECONNREFUSED'});
  } finally {
    await off.close();
  }
  const app = await startConfiguredDesktop(options, ['codex', 'external']);
  try {
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const post = (route, body) => fetch(app.origin + '/api/' + route, {
      method: 'POST', headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
      body: JSON.stringify(body)
    });
    const state = await (await fetch(app.origin + '/api/external-assistants', {headers: {cookie}})).json();
    assert.equal(state.active, true);
    assert.equal(state.assistants[0].allowRelay, false);
    assert(!JSON.stringify(state).includes(externalTokenHash(token)));
    assert.deepEqual(JSON.parse((await tool(port, token, 'room_list', {})).json.result.content[0].text), {rooms: []});
    assert((await post('external-assistants/remove', {name: 'Muse'})).ok);
    assert.equal((await tool(port, token, 'room_list', {})).status, 401);
    assert((await post('components', {components: ['codex']})).ok);
    await assert.rejects(call(port, {token}), {code: 'ECONNREFUSED'});
  } finally {
    await app.close();
  }
});

test('a broken link file reports the problem without revealing JSON fragments', async () => {
  const file = path.join(await mkdtemp(path.join(scratchBase, 'broken-link-')), 'links.json');
  await writeFile(file, 'not-json-private-fragment');
  await assert.rejects(listExternalAssistants(file), {message: '外接助理設定不是有效的 JSON，請檢查設定檔。'});
});
