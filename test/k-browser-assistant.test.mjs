import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, writeFile, mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {loadKBrowserAssistant} from '../src/k-browser-assistant.mjs';
import {scratchBase} from './scratch.mjs';

test('external browser is opt-in through trusted owner configuration, no silent fallback', async () => {
  const base = path.join(scratchBase, 'k-browser-assistant-tests');
  await mkdir(base, {recursive: true});
  const vault = await mkdtemp(path.join(base, 'vault-'));
  assert.equal(await loadKBrowserAssistant({vault}), undefined);
  await writeFile(
    path.join(vault, 'k-browser-assistant.json'),
    JSON.stringify({enabled: true, extensionId: 'invalid', chromeExecutable: process.execPath})
  );
  await assert.rejects(loadKBrowserAssistant({vault}), /設定無效/);
  await writeFile(
    path.join(vault, 'k-browser-assistant.json'),
    JSON.stringify({enabled: true, extensionId: 'a'.repeat(32), chromeExecutable: process.execPath})
  );
  assert.equal(typeof (await loadKBrowserAssistant({vault})), 'function');
});

// Exercise the public gateway and startup-page lifecycle with fake Chrome and no browser process.
async function fakeBrowser() {
  const vault = await mkdtemp(path.join(scratchBase, 'k-browser-public-')),
    directory = path.join(vault, 'out'), profile = path.join(vault, 'profiles'),
    ids = ['a'.repeat(32), 'b'.repeat(32)], online = new Set(), log = [];
  await mkdir(directory);
  await mkdir(profile);
  await writeFile(path.join(vault, 'k-browser-assistant.json'), JSON.stringify({
    enabled: true, extensionId: 'a'.repeat(32), chromeExecutable: process.execPath
  }));
  for (const profileId of ids)
    await writeFile(path.join(vault, `k-browser-native-link.json.${profileId}.json`), JSON.stringify({profileId}));
  const factory = await loadKBrowserAssistant({
    vault,
    readProfiles: async () => ids.map(profileId => ({
      profileId, connected: online.has(profileId), modes: online.has(profileId) ? ['regular'] : []
    })),
    startChrome: async ({profileId, openStartPage, listProfiles}) => {
      const id = profileId ?? ids[0];
      log.push(`start ${id[0]}`);
      const held = await fetch(`${await openStartPage()}/open`);
      void held.text().catch(() => {}).then(() => log.push('start page gone'));
      online.add(id);
      return listProfiles();
    },
    openContext: async ({onClosed}) => {
      log.push('connected');
      return {async close({leaveTabs = false} = {}) {
        log.push('closed');
        onClosed({mayCloseWindow: !leaveTabs});
        return [];
      }};
    }
  });
  const openGateway = () => factory({
    directory,
    profile,
    childGatewayFactory: async ({launchContext, profile: childProfile}) => {
      let context, closed = false;
      return {
        async getState() { return {available: !closed, busy: false, recoveryRequired: closed}; },
        async request(message) {
          if (message.method === 'tools/call' && message.params.name === 'browser_snapshot')
            context = await launchContext(childProfile, {});
          return Response.json({jsonrpc: '2.0', id: message.id, result: {content: [{type: 'text', text: 'ok'}]}});
        },
        async close(options) { closed = true; return context?.close(options); }
      };
    }
  });
  const gateway = await openGateway();
  const invoke = async (target, id, name, args = {}) => {
    const response = await fetch(target.aiMcpServer.url, {
      method: 'POST',
      headers: {...target.aiMcpServer.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'},
      body: JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {
        name, arguments: args
      }})
    });
    return response.text();
  };
  const call = (id, profileId, {target = gateway, keepOpen} = {}) =>
    invoke(target, id, 'browser_session', {mode: 'regular', profileId, keepOpen});
  return {gateway, ids, online, log, call, invoke, openGateway};
}

async function waitFor(check) {
  for (const end = Date.now() + 5000; !check();) {
    assert.ok(Date.now() < end, 'timed out');
    await delay(5);
  }
}

test("Chrome starts on K's own page, which leaves after the connection opens", async () => {
  const f = await fakeBrowser();
  try {
    assert.match(await f.call(1, f.ids[0]), /Selected external Chrome regular mode/);
    await waitFor(() => f.log.includes('start page gone'));
    assert.deepEqual(f.log, ['start a', 'connected', 'start page gone']);
    await f.gateway.endTurn({finished: true});
    assert.equal(f.log.at(-1), 'closed');
  } finally { await f.gateway.close(); }
});

test('a just-closed profile waits while another profile remains usable', async () => {
  const f = await fakeBrowser();
  f.online.add(f.ids[0]).add(f.ids[1]);
  try {
    await f.call(1, f.ids[0]);
    await f.gateway.endTurn({finished: true});
    await f.call(2, f.ids[1]);
    const again = f.call(3, f.ids[0]);
    await delay(100);
    assert.equal(f.log.filter(item => item === 'connected').length, 2, 'profile B was not held up');
    assert.equal(f.log.includes('start a'), false, 'A is not reopened while its close settles');
    assert.match(await again, /Selected external Chrome regular mode/);
    assert.equal(f.log.filter(item => item === 'start a').length, 1);
  } finally { await f.gateway.close(); }
});

test('a stopped request does not reopen a profile while waiting for close to settle', async () => {
  const f = await fakeBrowser();
  f.online.add(f.ids[0]);
  try {
    await f.call(1, f.ids[0]);
    await f.gateway.endTurn({finished: true});
    const pending = f.call(2, f.ids[0]).catch(() => 'cancelled');
    await delay(50);
    await f.gateway.endTurn({finished: false});
    await pending;
    assert.equal(f.log.includes('start a'), false);
  } finally { await f.gateway.close(); }
});

test('another room cannot silently select B while A is closing', async () => {
  const f = await fakeBrowser();
  f.online.add(f.ids[0]).add(f.ids[1]);
  const other = await f.openGateway();
  try {
    await f.call(1, f.ids[0]);
    await f.gateway.endTurn({finished: true});
    const list = JSON.parse(await f.invoke(other, 2, 'browser_profiles'));
    const profiles = JSON.parse(list.result.content[0].text).profiles;
    assert.equal(profiles.find(p => p.profileId === f.ids[0]).closing, true);
    assert.match(await f.call(3, undefined, {target: other}), /no unique connected profile/i);
    assert.match(await f.call(4, f.ids[1], {target: other}), /Selected external Chrome regular mode/);
  } finally { await Promise.all([f.gateway.close(), other.close()]); }
});

test('a lone closing profile is waited for and then checked again', async () => {
  const f = await fakeBrowser();
  f.online.add(f.ids[0]);
  const other = await f.openGateway();
  try {
    await f.call(1, f.ids[0]);
    await f.gateway.endTurn({finished: true});
    const pending = f.call(2, undefined, {target: other});
    await delay(30);
    assert.equal(f.log.includes('start a'), false, 'no start is sent while A is still closing');
    f.online.delete(f.ids[0]);
    assert.match(await pending, /Selected external Chrome regular mode/);
    assert.equal(f.log.filter(item => item === 'start a').length, 1);
  } finally { await Promise.all([f.gateway.close(), other.close()]); }
});

test('keeping pages or stopping without removing one leaves its profile online', async () => {
  for (const stopped of [false, true]) {
    const f = await fakeBrowser();
    f.online.add(f.ids[0]).add(f.ids[1]);
    const other = await f.openGateway();
    try {
      await f.call(1, f.ids[0], {keepOpen: !stopped});
      await f.gateway.endTurn({finished: !stopped});
      await f.gateway.close();
      const list = JSON.parse(await f.invoke(other, 2, 'browser_profiles'));
      const a = JSON.parse(list.result.content[0].text).profiles.find(p => p.profileId === f.ids[0]);
      assert.equal(a.connected, true, stopped ? 'stopped' : 'kept');
      assert.deepEqual(a.modes, ['regular']);
      assert.notEqual(a.closing, true);
      assert.match(await f.call(3, undefined, {target: other}), /no unique connected profile/i);
    } finally { await Promise.all([f.gateway.close(), other.close()]); }
  }
});
