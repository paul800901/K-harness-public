import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {scratchBase} from './scratch.mjs';
import {startConfiguredDesktop as startDesktop} from './configured-desktop.mjs';
import {runCodexVoice} from '../src/codex-dictation.mjs';
import {createVoiceSecretary} from '../src/voice-secretary.mjs';
import {remoteRouteAllowed} from '../src/remote-access.mjs';
import {startGptSecretary} from '../frontend/gpt-voice.mjs';
import {defaultGptVoiceSettings} from '../shared/gpt-voice-settings.mjs';

function hostFixture({account = 'chatgpt', failClose = false, stopError = false,
  catalog = () => ({voices: {v1: ['fixture-a', 'fixture-b'], defaultV1: 'fixture-a'}})} = {}) {
  const started = Promise.withResolvers(),
    exited = Promise.withResolvers(),
    closing = Promise.withResolvers();
  const requests = [];
  let handlers,
    closes = 0;
  const openHost = options => {
    handlers = options;
    return {
      closed: exited.promise,
      notify() {},
      async request(method, params) {
        requests.push([method, params]);
        if (method === 'account/read') return {account: {type: account}};
        if (method === 'thread/realtime/listVoices') return catalog();
        if (method === 'config/read') return {config: {mcp_servers: {unrelated: {}}}};
        if (method === 'thread/start') return {thread: {id: 'voice'}};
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
  return {
    requests,
    openHost,
    started,
    exited,
    closing,
    get handlers() {
      return handlers;
    },
    get closes() {
      return closes;
    }
  };
}

test('hang up waits for an accepted secretary tool and declines later requests without replay', async () => {
  const abort = new AbortController(),
    host = hostFixture(),
    reply = Promise.withResolvers();
  let calls = 0,
    settled = false;
  const secretary = {
    gptSetup: async () => ({instructions: 'fixture', tools: [{name: 'room_send'}]}),
    tool() {
      calls++;
      return reply.promise;
    }
  };
  const run = runCodexVoice({
    openHost: host.openHost,
    secretary,
    signal: abort.signal,
    sdp: 'offer',
    emit(event) {
      assert.equal(event.type, 'settings', 'No relay update may arrive after hang up');
      assert.equal(event.voice, 'fixture-a');
    }
  }).then(() => {
    settled = true;
  });
  await host.started.promise;
  const realtime = host.requests.find(([m]) => m === 'thread/realtime/start')[1];
  assert.equal(realtime.voice, 'fixture-a');
  assert(!('delegationAckFiller' in realtime), 'native default is left unspecified');
  const request = {
    method: 'item/tool/call',
    params: {threadId: 'voice', tool: 'room_send', callId: 'one', arguments: {}}
  };
  const accepted = host.handlers.onRequest(request);
  abort.abort();
  await host.exited.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(await host.handlers.onRequest(request), undefined);
  assert.equal(calls, 1);
  reply.resolve({status: 'uncertain'});
  await accepted;
  await run;
  assert.equal(calls, 1);
});

test('both secretaries use the same history, notes and memory, while only allowed GPT calls reach K', async () => {
  const root = path.join(scratchBase, 'shared');
  await mkdir(path.join(root, 'agent-home', 'shared'), {recursive: true});
  await writeFile(path.join(root, 'agent-home', 'shared', 'common-memory.md'), '共用偏好測試');
  const voice = createVoiceSecretary({root, rooms: {list: async () => [], peek: () => null}});
  await voice.log({callId: 'emma-test', seq: 0, role: 'owner', text: '上一次秘書室對話'});
  await voice.tool({name: 'note_add', args: {text: '共用筆記'}, callId: 'emma-test', toolCallId: 'one'});
  const {instructions, tools} = await voice.gptSetup();
  for (const text of ['共用偏好測試', '上一次秘書室對話', '共用筆記', '本次通話']) assert(instructions.includes(text));
  assert.deepEqual(tools.map(t => t.name).sort(), [
    'file_find',
    'file_list',
    'file_read',
    'note_add',
    'note_remove',
    'options_list',
    'room_create',
    'room_list',
    'room_read',
    'room_send'
  ]);
  const abort = new AbortController(),
    f = hostFixture();
  const running = runCodexVoice({
    openHost: f.openHost,
    secretary: voice,
    sdp: 'offer',
    signal: abort.signal,
    emit() {}
  });
  await f.started.promise;
  const req = (tool, args = {}, extra = {}) =>
    f.handlers.onRequest({
      method: 'item/tool/call',
      params: {threadId: 'voice', callId: 'fixture-one', tool, arguments: args, ...extra}
    });
  assert.equal(await req('exec_command'), undefined);
  assert.equal(await req('note_add', {text: '不准'}, {threadId: 'other'}), undefined);
  assert.equal(await req('note_add', {text: '不准'}, {namespace: 'other'}), undefined);
  const logged = await req('note_add', {text: 'GPT 的筆記'});
  assert.equal(logged.success, true);
  const entry = (await voice.entries()).notes.find(n => n.text === 'GPT 的筆記');
  assert.equal(entry.source, 'gpt');
  f.handlers.onEvent({
    method: 'thread/realtime/transcript/done',
    params: {threadId: 'voice', role: 'user', text: '這次的原話'}
  });
  abort.abort();
  await running;
  assert.match((await voice.gptSetup()).instructions, /這次的原話/);
  assert.equal(await voice.monthCost(), null);
  await voice.close();
});

test('the phone allows only exact GPT secretary paths', () => {
  for (const path of ['/api/voice/gpt', '/api/voice/provider']) {
    assert(remoteRouteAllowed('POST', path));
    assert(!remoteRouteAllowed('GET', path));
    assert(!remoteRouteAllowed('POST', path + '/other'));
  }
});

test('GPT secretary settings persist, bind one native voice per call, and retain a missing selection', async () => {
  const route = '/api/voice/gpt/settings';
  for (const method of ['GET', 'POST']) {
    assert(remoteRouteAllowed(method, route));
    assert(!remoteRouteAllowed(method, route + '/other'));
  }
  const root = path.join(scratchBase, 'gpt-settings');
  const hosts = [];
  let catalog = {voices: {v1: ['one', 'two'], defaultV1: 'one', v2: ['other']}}, failClose = false;
  await mkdir(path.join(root, '.local'), {recursive: true});
  await writeFile(path.join(root, '.local', 'update-ready.json'), JSON.stringify({ref: 'b'.repeat(40)}));
  const app = await startDesktop({
    root, port: 0, selfUpdate: {repoRoot: root},
    openVoiceHost(options) {
      const host = hostFixture({catalog: () => catalog, failClose});
      hosts.push(host);
      return host.openHost(options);
    },
    controllerFactory: () => ({
      state: {}, async close() {},
      voice: {gptSetup: async () => ({instructions: '既有口譯與授權規則', tools: []})}
    })
  });
  const launch = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
  const cookie = launch.headers.get('set-cookie').split(';')[0];
  const get = async (path = route) => (await fetch(app.origin + path, {headers: {cookie}})).json();
  const post = (body, path = route, signal) => fetch(app.origin + path, {
    method: 'POST', headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
    body: JSON.stringify(body), signal
  });
  const abort = new AbortController();
  try {
    assert.equal((await fetch(app.origin + route)).status, 403);
    assert.deepEqual(await get(), {
      settings: defaultGptVoiceSettings, defaultVoice: 'one',
      voices: [{id: 'one', name: 'One'}, {id: 'two', name: 'Two'}], error: ''
    });
    assert.equal(hosts[0].closes, 1);
    for (const patch of [{voice: 'other'}, {pace: 'x'}, {delivery: 2}, {echoCancellation: 'true'},
      {acknowledgement: 0}, {autoGainControl: null}, {volume: 1}, {model: 'x'}, []]) {
      assert.equal((await post(patch)).status, 400);
    }
    const preferences = {
      voice: 'two', pace: 'slow', delivery: 'natural', acknowledgement: false, echoCancellation: false,
      noiseSuppression: false, autoGainControl: false
    };
    const writes = await Promise.all([post({voice: 'two', pace: 'slow'}), post({
      delivery: 'natural', acknowledgement: false, echoCancellation: false,
      noiseSuppression: false, autoGainControl: false
    })]);
    assert(writes.every(r => r.ok));
    assert.deepEqual((await get()).settings, preferences);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, '.runtime', 'gpt-voice-settings.json'))), preferences);

    assert.equal((await post({sdp: 'v=0'}, '/api/voice/gpt')).status, 400);
    assert((await post({provider: 'gpt'}, '/api/voice/provider')).ok);
    const response = await post({sdp: 'v=0\r\n'}, '/api/voice/gpt', abort.signal);
    const reader = response.body.getReader();
    const event = JSON.parse(new TextDecoder().decode((await reader.read()).value));
    assert.deepEqual(event, {type: 'settings', settings: preferences, voice: 'two'});
    const callHost = hosts.at(-1);
    await callHost.started.promise;
    const start = callHost.requests.find(([method]) => method === 'thread/realtime/start')[1];
    assert.equal(start.voice, 'two');
    assert.equal(start.delegationAckFiller, false);
    assert.match(start.prompt, /既有口譯與授權規則/);
    assert.match(start.prompt, /語速放慢，語調自然/);
    assert((await post({pace: 'fast', acknowledgement: true})).ok);
    assert.equal(callHost.requests.filter(([method]) => method === 'thread/realtime/start').length, 1);
    abort.abort();
    await callHost.exited.promise;

    const next = new AbortController();
    const nextCall = await post({sdp: 'v=0\r\n'}, '/api/voice/gpt', next.signal);
    const nextEvent = JSON.parse(new TextDecoder().decode((await nextCall.body.getReader().read()).value));
    const nextHost = hosts.at(-1);
    await nextHost.started.promise;
    const nextStart = nextHost.requests.find(([method]) => method === 'thread/realtime/start')[1];
    assert.equal(nextEvent.settings.acknowledgement, true);
    assert.equal(nextStart.delegationAckFiller, true);
    assert.match(nextStart.prompt, /語速稍快/);
    next.abort();
    await nextHost.exited.promise;

    catalog = {voices: {v1: ['one'], defaultV1: 'one'}};
    const stale = await post({sdp: 'v=0\r\n'}, '/api/voice/gpt');
    assert.match((await stale.text()).trim(), /已儲存的 GPT 秘書聲音不在/);
    assert(!hosts.at(-1).requests.some(([method]) => method === 'thread/start'));
    catalog = {};
    failClose = true;
    const failed = await get();
    assert.equal(failed.settings.voice, 'two');
    assert.equal(failed.settings.pace, 'fast');
    assert.equal(failed.defaultVoice, null);
    assert.deepEqual(failed.voices, []);
    assert.match(failed.error, /聲音清單/);
    assert.match((await get('/api/self-update?busy=1')).busy.join(' '), /GPT 聽寫或秘書通話/);
    hosts.at(-1).exited.resolve();
    const count = hosts.length;
    assert((await post({components: ['emma']}, '/api/components')).ok);
    assert.match((await get()).error, /元件尚未接通/);
    assert.equal((await post({provider: 'gpt'}, '/api/voice/provider')).status, 400);
    assert.equal((await post({sdp: 'v=0'}, '/api/voice/gpt')).status, 400);
    assert.equal((await post({pace: 'normal'})).status, 400);
    assert.equal(hosts.length, count);
  } finally {
    abort.abort();
    for (const host of hosts) host.exited.resolve();
    await app.close();
  }
});

test('hang up releases audio and ignores late ready and speech events', async () => {
  const events = new EventTarget(),
    connected = Promise.withResolvers();
  const track = {
      enabled: true,
      stop() {
        this.stopped = true;
      }
    },
    gain = {
      gain: {
        setTargetAtTime(v) {
          this.value = v;
        }
      },
      connect() {},
      disconnect() {}
    };
  let closed = false,
    view;
  class Ctx {
    createGain() {
      return gain;
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      closed = true;
      return Promise.resolve();
    }
  }
  const call = startGptSecretary({
    mic: {call() {}},
    onUpdate: v => {
      view = v;
    },
    media: {getUserMedia: async () => ({getTracks: () => [track], getAudioTracks: () => [track]})},
    AudioContextImpl: Ctx,
    AudioElement: null,
    win: events,
    doc: events,
    connect: async opts => {
      connected.resolve(opts);
    }
  });
  const opts = await connected.promise;
  opts.onEvent({type: 'ready'});
  assert(view.canAdjustVolume);
  call.setVolume(1.5);
  assert.equal(gain.gain.value, 1.5);
  call.setMuted(true);
  assert.equal(track.enabled, false);
  call.hangUp();
  opts.onEvent({type: 'ready'});
  opts.onRemoteEvent({type: 'turn.created', turn: {role: 'assistant'}});
  assert.equal(view.phase, 'ended');
  assert(track.stopped && closed && opts.signal.aborted);
});

test('secretary selection never enables the other provider or its billing implicitly', async () => {
  const root = path.join(scratchBase, 'one-secretary');
  const app = await startDesktop({
    root, port: 0, openVoiceHost: () => assert.fail('must not open a real voice host'),
    controllerFactory: () => ({state: {}, async close() {}, voice: {token: () => assert.fail('must not mint a token')}})
  }, ['codex', 'gptSecretary']);
  try {
    const launch = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = launch.headers.get('set-cookie').split(';')[0];
    const provider = async () => (await (await fetch(app.origin + '/api/state', {headers: {cookie}})).json()).voiceProvider;
    const post = (route, body) => fetch(app.origin + '/api/' + route, {
      method: 'POST', headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'},
      body: JSON.stringify(body)
    });
    assert.equal(await provider(), 'gpt');
    assert.equal((await post('voice/token', {voice: 'Kore'})).status, 400);
    assert.equal((await post('voice/log', {callId: 'emma', seq: 0, role: 'owner', text: 'test'})).status, 400);
    assert((await post('components', {components: ['codex', 'gptSecretary', 'emma']})).ok);
    assert.equal(await provider(), null);
    assert((await post('voice/provider', {provider: 'gpt'})).ok);
    assert((await post('components', {components: ['codex', 'emma']})).ok);
    assert.equal(await provider(), null);
    assert.equal((await post('voice/gpt', {sdp: 'v=0'})).status, 400);
    assert.equal((await post('voice/token', {})).status, 400);
    assert((await post('voice/provider', {provider: 'gemini'})).ok);
    assert.equal(await provider(), 'gemini');
    assert((await post('components', {components: ['codex']})).ok);
    assert.equal((await post('voice/notes/remove', {id: '1'})).status, 400);
    assert.equal(await provider(), null);
  } finally {
    await app.close();
  }
});
