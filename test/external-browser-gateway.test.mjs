import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import {scratchBase} from './scratch.mjs';
import {createExternalBrowserGateway} from '../src/external-browser-gateway.mjs';

test('browser operations continue without automatic human-yield hooks', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    assert.equal(f.gateway.noteHumanActivity, undefined);
    assert.equal(f.gateway.resumeAfterUserMessage, undefined);
    for (const id of [2, 3, 4])
      assert.match(
        JSON.stringify(await f.call(id, 'browser_navigate', {url: `https://example.invalid/${id}`})),
        /regular:browser_navigate/
      );
    assert.equal('mode' in (await f.gateway.getState()), false, 'there is no human/AI control mode');
  } finally {
    await f.gateway.close();
  }
});

async function read(response) {
  const text = await response.text();
  const data = text
    .split(/\r?\n/u)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim())
    .filter(Boolean)
    .join('\n');
  return JSON.parse(data || text);
}
async function fixture(settings = {}) {
  const root = await mkdtemp(path.join(scratchBase, 'k-external-gateway-')),
    directory = path.join(root, 'out'),
    profile = path.join(root, 'profiles');
  await mkdir(directory);
  await mkdir(profile);
  const created = [],
    launched = [];
  async function childFactory(childOptions) {
    await settings.beforeChild?.();
    const childName = path.basename(childOptions.profile).replace('external-', ''),
      mode = childName.split('-')[0];
    const record = {mode, options: childOptions, calls: [], closes: []};
    created.push(record);
    let busy = false;
    const reply = message => Response.json(message);
    const request = async (m, signal) => {
      if (m.params?.name === 'refused') return reply({jsonrpc: '2.0', id: m.id, result: {isError: true, content: []}});
      if (m.method === 'initialize')
        return reply({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {tools: {}},
            serverInfo: {name: 'fake-child', version: '1'}
          }
        });
      if (m.method === 'tools/list')
        return reply({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            tools: [
              {name: 'browser_snapshot', description: 'Snapshot.', inputSchema: {type: 'object', properties: {}}},
              {name: 'browser_navigate', description: 'Navigate.', inputSchema: {type: 'object', properties: {}}}
            ]
          }
        });
      if (m.method === 'tools/call') record.calls.push(m.params.name);
      if (m.method === 'tools/call' && m.params.name === 'browser_snapshot') {
        await childOptions.launchContext?.(childOptions.profile, {width: 800, height: 600});
        if (settings.warmDelayMs) await new Promise(resolve => setTimeout(resolve, settings.warmDelayMs));
        signal?.throwIfAborted();
        return reply(
          settings.failWarmMode === mode
            ? {jsonrpc: '2.0', id: m.id, error: {code: -32000, message: 'Chrome startup refused by test'}}
            : {jsonrpc: '2.0', id: m.id, result: {content: [{type: 'text', text: `connected ${mode}`}]}}
        );
      }
      if (m.method === 'tools/call' && m.params.name === 'hold') {
        busy = true;
        await new Promise(resolve => setTimeout(resolve, 120));
        busy = false;
        return reply({jsonrpc: '2.0', id: m.id, result: {content: [{type: 'text', text: 'finished'}]}});
      }
      if (m.method === 'tools/call')
        return reply({
          jsonrpc: '2.0',
          id: m.id,
          result: {content: [{type: 'text', text: `${childName}:${m.params.name}`}]}
        });
      return reply({jsonrpc: '2.0', id: m.id, result: {}});
    };
    const gateway = {
      request,
      async getState() {
        return record.gatewayClosed ? {available: false, busy, recoveryRequired: true} : {available: true, busy};
      },
      async close(options) {
        record.gatewayClosed = true;
        const {stopSignal, discardBlank, ...decision} = options ?? {};
        record.discardBlank = discardBlank;
        record.stopSignal = stopSignal;
        record.closes.push(decision);
        if (settings.failClose) throw Error('close not confirmed');
        return record.leftTabs;
      }
    };
    record.gateway = gateway;
    return gateway;
  }
  const gateway = await createExternalBrowserGateway({
    directory,
    profile,
    childGatewayFactory: childFactory,
    ...(settings.profiles ? {listExternalProfiles: async () => structuredClone(settings.profiles)} : {}),
    ...(settings.startExternalBrowser ? {startExternalBrowser: settings.startExternalBrowser} : {}),
    launchExternalContext: async options => {
      launched.push(options);
      if (settings.failLaunch) throw Error('Chrome is gone');
      return {
        async close() {
          options.closed = true;
        }
      };
    }
  });
  const send = message =>
    fetch(gateway.aiMcpServer.url, {
      method: 'POST',
      headers: {
        ...gateway.aiMcpServer.headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify(message)
    });
  const call = (id, name, args = {}) =>
    send({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: args}}).then(read);
  // A cancelled or timed-out call ends its session at once and leaves its page open.
  const cutOff = (child, leftTabs) => {
    child.leftTabs = leftTabs;
    child.gateway.getState = async () => ({available: false, busy: false, recoveryRequired: true});
  };
  return {root, directory, profile, gateway, created, launched, send, call, cutOff};
}
async function closeFixture(f) {
  await f.gateway.close();
}

test('tool schemas are discoverable before mode selection without opening a browser; child credentials stay private', async () => {
  const f = await fixture();
  try {
    await f.send({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'}}
    });
    const listed = await read(await f.send({jsonrpc: '2.0', id: 1, method: 'tools/list'}));
    assert.deepEqual(
      listed.result.tools.map(tool => tool.name),
      ['browser_snapshot', 'browser_navigate', 'browser_session']
    );
    assert.equal(f.created.length, 1, 'schema discovery creates only a dormant child');
    assert.equal(f.launched.length, 0, 'schema discovery must not open external Chrome');
    assert.equal((await f.gateway.getState()).selectedMode, null);
    assert.match(
      JSON.stringify(await f.call(2, 'browser_navigate', {url: 'https://example.invalid'})),
      /Select browser_session mode/
    );
    assert.equal(f.created.length, 1);
    assert.equal(f.launched.length, 0);
    const selected = await f.call(3, 'browser_session', {mode: 'regular'});
    assert.match(JSON.stringify(selected), /Selected external Chrome regular mode/);
    assert.equal(f.created.length, 1);
    assert.equal(f.launched.length, 1);
    assert.equal(f.launched[0].mode, 'regular');
    const tools = await read(await f.send({jsonrpc: '2.0', id: 4, method: 'tools/list'}));
    assert.deepEqual(
      tools.result.tools.map(tool => tool.name),
      ['browser_snapshot', 'browser_navigate', 'browser_session']
    );
    assert.doesNotMatch(
      JSON.stringify({result: tools, config: f.gateway.aiMcpServer, state: await f.gateway.getState()}),
      /child-secret|external-regular/
    );
    assert.equal((await f.gateway.getState()).external, true);
    assert.equal((await f.gateway.getState()).browserMode, 'regular');
    assert.match(JSON.stringify(await f.call(5, 'browser_navigate')), /regular:browser_navigate/);
  } finally {
    await closeFixture(f);
  }
});

test('mode changes are refused during calls, and close shuts down each opened child', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    const pending = f.call(2, 'hold');
    await new Promise(resolve => setTimeout(resolve, 25));
    const rejected = await f.call(3, 'browser_session', {mode: 'incognito'});
    assert.match(JSON.stringify(rejected), /operation is active/);
    assert.equal(f.created.length, 1);
    await pending;
    assert.equal((await f.gateway.getState()).browserMode, 'regular', 'a refused selection preserves the active mode');
    await f.call(5, 'browser_session', {mode: 'incognito'});
    assert.equal(f.created.length, 2);
  } finally {
    await closeFixture(f);
  }
  assert.equal(
    f.created.every(item => item.gatewayClosed),
    true
  );
});

test('a request ID that is still pending is refused rather than run twice', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    const pending = f.call(2, 'hold');
    await new Promise(resolve => setTimeout(resolve, 25));
    for (let n = 0; n < 2; n++) {
      const duplicate = await f.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'browser_navigate'}});
      assert.equal(duplicate.status, 409, 'a refused duplicate does not free the ID for the next one');
    }
    assert.match(JSON.stringify(await pending), /finished/);
    assert.equal((await f.gateway.getState()).busy, false);
    assert.match(JSON.stringify(await f.call(2, 'browser_navigate')), /regular:browser_navigate/, 'the ID is free again');
  } finally {
    await closeFixture(f);
  }
});

test('browser state reports the external mode before and after selection', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.gateway.getState(), {
      available: false,
      busy: false,
      external: true,
      selectedMode: null,
      browserMode: null
    });
    await f.call(1, 'browser_session', {mode: 'regular'});
    const state = await f.gateway.getState();
    assert.equal(state.external, true);
    assert.equal(state.browserMode, 'regular');
    assert.equal(state.available, true);
  } finally {
    await closeFixture(f);
  }
});

test('warm-up RPC errors are reported and failed child is closed with no fallback selection', async () => {
  const f = await fixture({failWarmMode: 'incognito'});
  try {
    const result = await f.call(1, 'browser_session', {mode: 'incognito'});
    assert.match(JSON.stringify(result), /Chrome startup refused by test/);
    assert.equal((await f.gateway.getState()).selectedMode, null);
    assert.deepEqual(f.created[0].closes, [{leaveTabs: false}]);
  } finally {
    await closeFixture(f);
  }
});

test('MCP cancellation reaches a browser_session while its warm-up is queued', async () => {
  const f = await fixture({warmDelayMs: 500});
  try {
    const pending = f.call(41, 'browser_session', {mode: 'regular'});
    await new Promise(resolve => setTimeout(resolve, 40));
    const cancelled = await f.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 41}});
    assert.equal(cancelled.status, 202);
    const result = await pending;
    assert.match(JSON.stringify(result), /Could not open external Chrome regular mode/);
    assert.equal((await f.gateway.getState()).selectedMode, null);
    assert.equal(f.created[0].gatewayClosed, true);
  } finally {
    await closeFixture(f);
  }
});

test('selecting a stopped or closed browser again opens a fresh connection without replaying work', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    await f.call(2, 'browser_navigate', {url: 'https://example.invalid/form'});
    f.created[0].gateway.getState = async () => ({available: false, busy: false, recoveryRequired: true});
    const reply = await f.call(3, 'browser_session', {mode: 'regular'});
    assert.match(reply.result.content[0].text, /Selected external Chrome regular mode/);
    assert.equal(f.created.length, 2, 'a new child replaces the broken one');
    assert.equal(f.created[0].gatewayClosed, true);
    assert.deepEqual(f.created[1].calls, ['browser_snapshot'], 'only the readiness check runs; nothing is replayed');
    assert.match(JSON.stringify(await f.call(4, 'browser_navigate')), /regular:browser_navigate/);
    assert.equal(f.created[1].calls.at(-1), 'browser_navigate');
  } finally {
    await closeFixture(f);
  }
});

test('a broken browser is not replaced while a call is still running on it', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    f.created[0].gateway.getState = async () => ({available: false, busy: true, recoveryRequired: true});
    const reply = await f.call(2, 'browser_session', {mode: 'regular'});
    assert.match(JSON.stringify(reply), /operation is active/);
    assert.equal(f.created.length, 1);
  } finally {
    await closeFixture(f);
  }
});

test('with no connected profile, browser_session starts K Chrome once and selects the profile that connects', async () => {
  const id = 'a'.repeat(32);
  const profiles = [{profileId: id, connected: false, modes: []}];
  const starts = [];
  const f = await fixture({
    profiles,
    startExternalBrowser: async ({signal}) => {
      starts.push(signal instanceof AbortSignal);
      return [{profileId: id, connected: true, modes: ['regular', 'incognito']}];
    }
  });
  try {
    const selected = await f.call(1, 'browser_session', {mode: 'incognito'});
    assert.match(selected.result.content[0].text, new RegExp(`incognito mode\\. profileId=${id}`));
    assert.deepEqual(starts, [true]);
    profiles[0] = {profileId: id, connected: true, modes: ['regular', 'incognito']};
    await f.call(2, 'browser_session', {mode: 'regular'});
    assert.equal(starts.length, 1, 'a connected Chrome is not started again');
  } finally {
    await closeFixture(f);
  }
});

test('a failed Chrome start is reported and selects nothing', async () => {
  const f = await fixture({
    profiles: [{profileId: 'a'.repeat(32), connected: false, modes: []}],
    startExternalBrowser: async () => {
      throw Error('K 專用 Chrome 已在執行，但瀏覽器助手沒有連上；請確認擴充已啟用。');
    }
  });
  try {
    const reply = await f.call(1, 'browser_session', {mode: 'regular'});
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /瀏覽器助手沒有連上/);
    assert.match(reply.result.content[0].text, /No fallback was selected/);
    assert.equal((await f.gateway.getState()).selectedMode, null);
    assert.equal(f.created.length, 0);
  } finally {
    await closeFixture(f);
  }
});

test('a lone closing profile is not started twice when the recheck finds none connected', async () => {
  let starts = 0;
  const profileId = 'a'.repeat(32),
    settings = {profiles: [{profileId, connected: true, modes: ['regular'], closing: true}]};
  settings.startExternalBrowser = async () => {
    starts++;
    settings.profiles = [{profileId, connected: false, modes: []}];
    return settings.profiles;
  };
  const f = await fixture(settings);
  try {
    assert.match(JSON.stringify(await f.call(1, 'browser_session', {mode: 'regular'})), /no unique connected profile/i);
    assert.equal(starts, 1);
    assert.equal((await f.gateway.getState()).selectedMode, null);
  } finally { await closeFixture(f); }
});

test('an explicitly requested profile is not connected while it is still closing after the wait', async () => {
  let starts = 0;
  const profileId = 'a'.repeat(32),
    settings = {profiles: [{profileId, connected: true, modes: ['regular'], closing: true}]};
  settings.startExternalBrowser = async () => {
    starts++;
    return [{profileId, connected: true, modes: ['regular']}];
  };
  const f = await fixture(settings);
  try {
    assert.match(JSON.stringify(await f.call(1, 'browser_session', {mode: 'regular', profileId})), /still closing/i);
    assert.equal(starts, 1);
    assert.equal(f.launched.length, 0);
  } finally { await closeFixture(f); }
});

test('profiles are discoverable on demand, ambiguous selection fails and four targets stay distinct and pinned', async () => {
  const ids = ['a', 'b', 'c', 'd'].map(c => c.repeat(32));
  const profiles = ids.map(profileId => ({profileId, connected: true, modes: ['regular', 'incognito']}));
  const f = await fixture({profiles});
  try {
    const listing = await f.call(1, 'browser_profiles');
    assert.equal(JSON.parse(listing.result.content[0].text).profiles.length, 4);
    assert.equal(f.created.length, 0);
    assert.equal((await f.call(2, 'browser_session', {mode: 'regular'})).result.isError, true);
    assert.equal(f.created.length, 0);
    for (let i = 0; i < 4; i++) {
      const selected = await f.call(10 + i * 2, 'browser_session', {mode: 'regular', profileId: ids[i]});
      assert.match(selected.result.content[0].text, new RegExp(ids[i]));
      assert.match(
        JSON.stringify(await f.call(11 + i * 2, 'browser_evaluate')),
        new RegExp(`regular-${ids[i]}:browser_evaluate`)
      );
      assert.equal(f.launched.at(-1).profileId, ids[i]);
      assert.equal((await f.gateway.getState()).profileId, ids[i]);
    }
    profiles.push({profileId: 'e'.repeat(32), connected: true, modes: ['regular']});
    assert.match(JSON.stringify(await f.call(30, 'browser_session', {mode: 'regular'})), new RegExp(ids[3]));
    assert.equal(f.created.length, 4, 'new registration cannot silently retarget a working session');
    const failed = await f.call(31, 'browser_session', {mode: 'regular', profileId: 'f'.repeat(32)});
    assert.equal(failed.result.isError, true);
    assert.equal((await f.gateway.getState()).selectedMode, null);
    assert.equal(
      (await f.call(32, 'browser_evaluate')).result.isError,
      true,
      'failed explicit selection leaves no prior implicit fallback'
    );
    assert.ok((await f.call(33, 'browser_session', {mode: 'regular', profileId: '../../secret'})).error);
  } finally {
    await closeFixture(f);
  }
});

test('a listed but disconnected profile is opened itself while another profile is connected', async () => {
  const [a, b] = ['a', 'b'].map(c => c.repeat(32));
  const profiles = [
    {profileId: a, connected: true, modes: ['regular']},
    {profileId: b, connected: false, modes: []}
  ];
  const starts = [];
  const f = await fixture({
    profiles,
    startExternalBrowser: async ({signal, profileId}) => {
      starts.push({profileId, signal: signal instanceof AbortSignal});
      profiles[1] = {profileId: b, connected: true, modes: ['regular', 'incognito']};
      return structuredClone(profiles);
    }
  });
  try {
    const selected = await f.call(1, 'browser_session', {mode: 'incognito', profileId: b});
    assert.match(selected.result.content[0].text, new RegExp(`incognito mode\\. profileId=${b}`));
    assert.deepEqual(starts, [{profileId: b, signal: true}]);
    assert.equal(f.launched.at(-1).profileId, b);
    await f.call(2, 'browser_session', {mode: 'regular', profileId: a});
    assert.equal(starts.length, 1, 'a connected profile is used without starting anything');
  } finally {
    await closeFixture(f);
  }
});

test('an unknown profile, or a start that does not connect the target, selects nothing and opens no other profile', async () => {
  const [a, b] = ['a', 'b'].map(c => c.repeat(32));
  const starts = [];
  const f = await fixture({
    profiles: [
      {profileId: a, connected: true, modes: ['regular']},
      {profileId: b, connected: false, modes: []}
    ],
    startExternalBrowser: async ({profileId}) => {
      starts.push(profileId);
      return [
        {profileId: a, connected: true, modes: ['regular']},
        {profileId: b, connected: false, modes: []}
      ];
    }
  });
  try {
    const unknown = await f.call(1, 'browser_session', {mode: 'regular', profileId: 'c'.repeat(32)});
    assert.equal(unknown.result.isError, true);
    assert.match(unknown.result.content[0].text, /Unknown profileId.*No fallback was selected/);
    assert.deepEqual(starts, []);
    const notConnected = await f.call(2, 'browser_session', {mode: 'regular', profileId: b});
    assert.equal(notConnected.result.isError, true);
    assert.match(notConnected.result.content[0].text, /unavailable.*No fallback was selected/);
    assert.deepEqual(starts, [b]);
    assert.equal((await f.gateway.getState()).selectedMode, null);
    assert.equal(f.created.length, 0, 'the connected profile a was never used in its place');
  } finally {
    await closeFixture(f);
  }
});

test('a pinned profile that went offline is reopened itself, not replaced by a connected one', async () => {
  const [a, b] = ['a', 'b'].map(c => c.repeat(32));
  const profiles = [
    {profileId: a, connected: true, modes: ['regular', 'incognito']},
    {profileId: b, connected: true, modes: ['regular', 'incognito']}
  ];
  const starts = [];
  const f = await fixture({
    profiles,
    startExternalBrowser: async ({profileId}) => {
      starts.push(profileId);
      profiles[1] = {profileId: b, connected: true, modes: ['regular', 'incognito']};
      return structuredClone(profiles);
    }
  });
  try {
    await f.call(1, 'browser_session', {mode: 'regular', profileId: b});
    profiles[1] = {profileId: b, connected: false, modes: []};
    const reopened = await f.call(2, 'browser_session', {mode: 'incognito'});
    assert.match(reopened.result.content[0].text, new RegExp(`profileId=${b}`));
    assert.deepEqual(starts, [b]);
  } finally {
    await closeFixture(f);
  }
});

const said = reply => reply.result.content[0].text;
async function waitFor(check) {
  for (const end = Date.now() + 5000; !check();) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const chromeProfile = (letter, connected = true) => ({
  profileId: letter.repeat(32),
  connected,
  modes: connected ? ['regular', 'incognito'] : []
});

test('browser_close ends the session with its tabs; the next browser_session goes back to the same profile', async () => {
  const f = await fixture({profiles: [chromeProfile('a'), chromeProfile('b')]});
  try {
    await f.call(1, 'browser_session', {mode: 'regular', profileId: 'b'.repeat(32)});
    assert.match(said(await f.call(2, 'browser_close')), /now closed\. Call browser_session again/);
    assert.deepEqual(f.created[0].closes, [{leaveTabs: false}]);
    assert.deepEqual(f.created[0].calls, ['browser_snapshot'], 'the upstream close tool is not used');
    assert.equal((await f.gateway.getState()).available, false);
    assert.match(said(await f.call(3, 'browser_navigate')), /Select browser_session mode/);
    assert.match(said(await f.call(4, 'browser_close')), /Select browser_session mode/);
    assert.match(
      said(await f.call(5, 'browser_session', {mode: 'regular'})),
      new RegExp(`profileId=${'b'.repeat(32)}`)
    );
    assert.equal(f.created.length, 2);
  } finally {
    await closeFixture(f);
  }
});

test('a finished turn closes the tabs of every mode it used, and the next one starts afresh', async () => {
  const f = await fixture();
  try {
    assert.match(
      said(await f.call(1, 'browser_session', {mode: 'regular'})),
      /K closes the tabs opened here when this turn ends/
    );
    await f.call(2, 'browser_session', {mode: 'incognito'});
    await f.gateway.endTurn({finished: true});
    assert.deepEqual(
      f.created.map(item => item.closes),
      [[{leaveTabs: false}], [{leaveTabs: false}]]
    );
    assert.equal((await f.gateway.getState()).available, false);
    await f.gateway.endTurn({finished: true});
    assert.match(said(await f.call(3, 'browser_session', {mode: 'regular'})), /Selected external Chrome regular mode/);
    assert.equal(f.created.length, 3);
    assert.equal(f.created[2].gatewayClosed, undefined);
  } finally {
    await closeFixture(f);
  }
  assert.deepEqual(f.created[2].closes, [{leaveTabs: false}], 'closing the room closes them too');
});

test('keepOpen leaves the tabs to the owner until the AI uses the browser again in a later turn', async () => {
  const f = await fixture();
  const closes = () => f.created[0].closes.length;
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    const kept = said(await f.call(2, 'browser_session', {mode: 'regular', keepOpen: true}));
    assert.match(kept, /already selected/);
    assert.match(kept, /stay open for the owner when this turn ends/);
    await f.call(3, 'browser_navigate');
    assert.match(said(await f.call(10, 'browser_session', {mode: 'regular'})), /stay open for the owner/);
    await f.gateway.endTurn({finished: true});
    await f.gateway.endTurn({finished: true});
    assert.equal(closes(), 0, 'work after asking, and a later turn without the browser, change nothing');
    assert.match(
      JSON.stringify(await f.call(4, 'browser_navigate')),
      /regular:browser_navigate/,
      'the same tabs go on'
    );
    await f.gateway.endTurn({finished: true});
    assert.equal(closes(), 1);
  } finally {
    await closeFixture(f);
  }
});

test('keepOpen can be withdrawn, and holds when the room closes', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular', keepOpen: true});
    assert.match(
      said(await f.call(2, 'browser_session', {mode: 'regular', keepOpen: false})),
      /K closes the tabs opened here when this turn ends/
    );
    await f.gateway.endTurn({finished: true});
    assert.equal(f.created[0].closes.length, 1);
    await f.call(3, 'browser_session', {mode: 'regular', keepOpen: true});
  } finally {
    await closeFixture(f);
  }
  assert.deepEqual(f.created[1].closes, [{leaveTabs: true}]);
});

test('keepOpen and browser_close apply only to the selected profile and mode, even across turns', async () => {
  const a = chromeProfile('a'),
    b = chromeProfile('b');
  for (const next of [
    {mode: 'regular', profileId: b.profileId},
    {mode: 'incognito', profileId: a.profileId}
  ]) {
    const f = await fixture({profiles: [a, b]});
    try {
      const first = {mode: 'regular', profileId: a.profileId};
      await f.call(1, 'browser_session', {...first, keepOpen: true});
      assert.match(said(await f.call(2, 'browser_session', next)), /K closes the tabs/);
      await f.gateway.endTurn({finished: true});
      assert.deepEqual(
        f.created.map(item => item.closes),
        [[], [{leaveTabs: false}]]
      );
      await f.call(3, 'browser_session', {...next, keepOpen: false});
      await f.call(4, 'browser_close');
      await f.gateway.endTurn({finished: true});
      assert.equal(f.created[0].closes.length, 0);
      await f.call(5, 'browser_session', first);
      await f.gateway.endTurn({finished: true});
      assert.deepEqual(f.created[0].closes, [{leaveTabs: false}]);
    } finally {
      await closeFixture(f);
    }
  }
});

test('the selected kept session is usable after another mode closes and a stop checks only unkept blanks', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'incognito'});
    await f.call(2, 'browser_session', {mode: 'regular', keepOpen: true});
    await f.gateway.endTurn({finished: true});
    assert.equal((await f.gateway.getState()).selectedMode, 'regular');
    await f.call(3, 'browser_session', {mode: 'incognito'});
    await f.gateway.endTurn({finished: false});
    assert.equal(f.created[1].discardBlank, false);
    assert.equal(f.created[2].discardBlank, true);
  } finally {
    await closeFixture(f);
  }
});

test('room shutdown starts closing live tabs before cancelling the active tool', async () => {
  const f = await fixture();
  await f.call(1, 'browser_session', {mode: 'regular'});
  const record = f.created[0],
    started = Promise.withResolvers(),
    events = [];
  const close = record.gateway.close;
  record.gateway.close = options => {
    events.push('close');
    return close(options);
  };
  record.gateway.request = async (_, signal) => {
    started.resolve();
    return new Promise((resolve, reject) =>
      signal.addEventListener(
        'abort',
        () => {
          events.push('abort');
          if (!record.gatewayClosed) record.leftTabs = [41];
          reject(signal.reason);
        },
        {once: true}
      )
    );
  };
  const call = f.call(2, 'hold').catch(() => {});
  await started.promise;
  await closeFixture(f);
  await call;
  assert.deepEqual(events, ['close', 'abort']);
  assert.deepEqual(record.closes, [{leaveTabs: false}]);
  assert.equal(f.launched.length, 1);
});

test('a rejected tool call does not reclaim a page left for its owner', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular', keepOpen: true});
    await f.gateway.endTurn({finished: true});
    assert.equal((await f.call(2, 'refused')).result.isError, true);
    await f.gateway.endTurn({finished: true});
    assert.equal(f.created[0].closes.length, 0);
    await f.call(3, 'browser_navigate');
    await f.gateway.endTurn({finished: true});
    assert.equal(f.created[0].closes.length, 1);
  } finally {
    await closeFixture(f);
  }
});

test("the owner's stop leaves what is open to them for good, whatever the AI does next", async () => {
  // Stopped between two browser calls, or during one that is cut off first or a moment later.
  for (const cutOff of ['never', 'first', 'later']) {
    const f = await fixture();
    try {
      await f.call(1, 'browser_session', {mode: 'regular', keepOpen: true});
      if (cutOff === 'first') f.cutOff(f.created[0], [41]);
      const stopped = f.gateway.endTurn({finished: false});
      if (cutOff === 'later') f.cutOff(f.created[0], [41]);
      await stopped;
      assert.equal(f.created[0].discardBlank, false, 'explicitly kept pages always stay');
      assert.match(said(await f.call(2, 'browser_navigate')), /Select browser_session mode/, 'the AI starts afresh');
      assert.match(said(await f.call(3, 'browser_session', {mode: 'regular'})), /K closes the tabs opened here/);
      await f.gateway.endTurn({finished: true});
      assert.deepEqual(
        f.created.map(item => item.closes),
        [[{leaveTabs: true}], [{leaveTabs: false}]],
        cutOff
      );
      assert.deepEqual(
        f.launched.map(({leftTabs}) => leftTabs),
        [undefined, undefined]
      );
    } finally {
      await closeFixture(f);
    }
  }
});

test('a connection that is just being replaced when the owner stops does not take their pages over', async () => {
  // While K looks at the old connection a second time, to replace it, and while it closes that one.
  for (const [step, nth] of [
    ['getState', 2],
    ['close', 1]
  ]) {
    const f = await fixture();
    try {
      await f.call(1, 'browser_session', {mode: 'regular'});
      f.cutOff(f.created[0], [41]);
      const {gateway} = f.created[0],
        original = gateway[step];
      let calls = 0;
      gateway[step] = async options => {
        if (++calls === nth) await f.gateway.endTurn({finished: false});
        return original(options);
      };
      assert.equal((await f.call(2, 'browser_session', {mode: 'regular'})).result.isError, true);
      assert.equal(f.launched.length, 1, step);
      assert.equal((await f.gateway.getState()).selectedMode, null);
      await f.call(3, 'browser_session', {mode: 'regular'});
      assert.equal(f.launched.length, 2);
      assert.equal(f.launched[1].leftTabs, undefined, step);
    } finally {
      await closeFixture(f);
    }
  }
});

test('a room that closes its browser while it stops leaves the tabs too', async () => {
  const f = await fixture();
  await f.call(1, 'browser_session', {mode: 'regular'});
  const stopped = f.gateway.endTurn({finished: false});
  await closeFixture(f);
  await stopped;
  assert.equal(f.created[0].discardBlank, true);
  assert.deepEqual(f.created[0].closes, [{leaveTabs: true}]);
});

test('a replacement that finishes opening after a stop can never return the old tabs to K', async () => {
  const settings = {},
    f = await fixture(settings);
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    f.cutOff(f.created[0], [41]);
    let stopped;
    settings.beforeChild = () => {
      stopped = f.gateway.endTurn({finished: false});
    };
    assert.equal((await f.call(2, 'browser_session', {mode: 'regular'})).result.isError, true);
    await stopped;
    assert.deepEqual(f.created[1].closes, [{leaveTabs: true}]);
    assert.equal((await f.gateway.getState()).selectedMode, null);
    settings.beforeChild = undefined;
    await f.call(3, 'browser_session', {mode: 'regular'});
    assert.deepEqual(
      f.launched.map(item => item.leftTabs),
      [undefined, undefined]
    );
  } finally {
    await closeFixture(f);
  }
});

test('stopping while a close is underway cancels cleanup before it sends a removal', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    const first = f.created[0];
    f.cutOff(first, [41]);
    const close = first.gateway.close;
    first.gateway.close = async options => {
      await f.gateway.endTurn({finished: false});
      return close(options);
    };
    await f.gateway.endTurn({finished: true});
    assert.equal(first.stopSignal.aborted, true);
    assert.equal(f.launched.length, 1, 'no new cleanup connection opened');
  } finally {
    await closeFixture(f);
  }
});

test('a turn that ends while a browser call still runs closes the tabs after that call', async () => {
  const f = await fixture(),
    closes = () => f.created[0].closes.length,
    hold = async id => {
      const pending = f.call(id, 'hold');
      await waitFor(() => f.created[0].calls.filter(name => name === 'hold').length === id - 1);
      await f.gateway.endTurn({finished: true});
      assert.equal(closes(), 0, 'the running call is not cut off');
      return pending;
    };
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    const first = hold(2);
    await waitFor(() => f.created[0].calls.includes('hold'));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(JSON.stringify(await f.call(9, 'browser_navigate')), /regular:browser_navigate/);
    assert.match(JSON.stringify(await first), /finished/);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(closes(), 0, 'the next turn is already using the browser');
    assert.match(JSON.stringify(await hold(3)), /finished/);
    await waitFor(() => closes() === 1);
  } finally {
    await closeFixture(f);
  }
});

test('a browser_session call that is refused or fails leaves the owner what was kept for them', async () => {
  const settings = {failWarmMode: 'incognito'},
    f = await fixture(settings),
    [kept] = (await f.call(1, 'browser_session', {mode: 'regular', keepOpen: true}), f.created);
  try {
    for (const turn of [1, 2]) {
      for (const [n, invalid] of [{mode: 'other'}, {profileId: 'x'}, {keepOpen: 0}].entries()) {
        const {error} = await f.call(n + 2, 'browser_session', {mode: 'regular', keepOpen: false, ...invalid});
        assert.equal(error.code, -32602);
      }
      const failed = f.call(5, 'browser_session', {mode: 'incognito', keepOpen: false});
      assert.match(said(await failed), /Could not open external Chrome incognito mode/);
      assert.match(said(await f.call(6, 'browser_navigate')), /Select browser_session mode/);
      await f.gateway.endTurn({finished: true});
      assert.equal(kept.closes.length, 0, `turn ${turn}`);
    }
    // Their page no longer answers, for example because it asks something.
    settings.failWarmMode = 'regular';
    assert.match(said(await f.call(7, 'browser_session', {mode: 'regular'})), /Could not open external Chrome regular/);
    assert.deepEqual(kept.closes, [{leaveTabs: true}]);
  } finally {
    await closeFixture(f);
  }
});

test('a browser that fails to close neither fails the turn nor blocks a fresh one', async () => {
  const settings = {failClose: true},
    f = await fixture(settings);
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    await f.gateway.endTurn({finished: true});
    await f.call(2, 'browser_session', {mode: 'regular'});
    assert.match(said(await f.call(3, 'browser_close')), /could not confirm that every tab it opened closed/);
    assert.match(said(await f.call(4, 'browser_session', {mode: 'regular'})), /Selected external Chrome regular mode/);
    assert.equal(f.created.length, 3);
  } finally {
    settings.failClose = false;
    await closeFixture(f);
  }
});

test('pages a cut-off call left open are closed with the tabs of the connection that replaces it', async () => {
  const f = await fixture();
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    f.cutOff(f.created[0], [41, 42]);
    await f.call(2, 'browser_session', {mode: 'regular'});
    assert.deepEqual(
      f.launched.map(({leftTabs}) => leftTabs),
      [undefined, [41, 42]]
    );
    await f.gateway.endTurn({finished: true});
    assert.equal(f.launched.length, 2, 'they need no connection of their own');
  } finally {
    await closeFixture(f);
  }
});

test('pages a cut-off call left open are not forgotten when the connection that should replace it fails', async () => {
  const next = {
    'the AI tries again': async f => {
      await f.call(3, 'browser_session', {mode: 'regular'});
      assert.deepEqual(f.launched[2].leftTabs, [41]);
      await f.gateway.endTurn({finished: true});
      assert.equal(f.launched.length, 3, 'they went with the tabs of that connection');
    },
    'the AI gives up': async f => {
      await f.gateway.endTurn({finished: true});
      const {closed, leftTabs} = f.launched[2];
      assert.deepEqual({closed, leftTabs}, {closed: true, leftTabs: [41]});
    },
    'the owner stops': async f => {
      await f.gateway.endTurn({finished: false});
      await f.gateway.endTurn({finished: true});
      assert.equal(f.launched.length, 2);
    }
  };
  for (const [what, then] of Object.entries(next)) {
    const settings = {},
      f = await fixture(settings);
    try {
      await f.call(1, 'browser_session', {mode: 'regular'});
      f.cutOff(f.created[0], [41]);
      settings.failLaunch = true;
      assert.match(said(await f.call(2, 'browser_session', {mode: 'regular'})), /Could not open external Chrome/, what);
      settings.failLaunch = false;
      await then(f);
      const {length} = f.launched;
      await f.gateway.endTurn({finished: true});
      assert.equal(f.launched.length, length, 'nothing is left after that');
    } finally {
      await closeFixture(f);
    }
  }
});

test('pages a cut-off call left open are closed at the end also when the AI never went back to the browser', async () => {
  const ends = {
    'the turn': f => f.gateway.endTurn({finished: true}),
    'the room': f => f.gateway.close(),
    'the AI': f => f.call(9, 'browser_close')
  };
  for (const [who, end] of Object.entries(ends)) {
    const f = await fixture({profiles: [chromeProfile('b')]});
    try {
      await f.call(1, 'browser_session', {mode: 'incognito'});
      f.cutOff(f.created[0], [41]);
      await end(f);
      const {closed, ...own} = f.launched[1];
      assert.deepEqual(own, {mode: 'incognito', profileId: 'b'.repeat(32), leftTabs: [41], timeoutMs: 8000}, who);
      assert.equal(closed, true);
    } finally {
      await closeFixture(f);
    }
    assert.equal(f.launched.length, 2);
  }
});

test('pages a cut-off call left open that K cannot reach any more are not reported as closed', async () => {
  const settings = {},
    f = await fixture(settings);
  try {
    await f.call(1, 'browser_session', {mode: 'regular'});
    f.cutOff(f.created[0], [41]);
    settings.failLaunch = true;
    assert.match(said(await f.call(2, 'browser_close')), /one may still be open/);
    settings.failLaunch = false;
    await f.call(3, 'browser_session', {mode: 'regular'});
    assert.deepEqual(f.launched[2].leftTabs, [41]);
  } finally {
    await closeFixture(f);
  }
});
