import assert from 'node:assert/strict';
import test from 'node:test';
import {connectGptVoice} from '../frontend/gpt-dictation-connection.mjs';
import {startGptSecretary} from '../frontend/gpt-voice.mjs';
import {defaultGptVoiceSettings} from '../shared/gpt-voice-settings.mjs';

const settings = {...defaultGptVoiceSettings, echoCancellation: false, autoGainControl: false};
const snapshot = {type: 'settings', settings, voice: 'sol'};

function audioTrack() {
  return {enabled: true, stopped: false, stop() { this.stopped = true; }};
}

async function openCall(t, applyConstraints = async () => {}) {
  const connected = Promise.withResolvers();
  const microphone = {...audioTrack(), applyConstraints};
  const stream = {getTracks: () => [microphone], getAudioTracks: () => [microphone]};
  const gain = {value: 1};
  const sources = new Set();
  const elements = new Set();
  const doc = new EventTarget();
  doc.body = {appendChild: element => elements.add(element)};
  let view;
  class AudioContext {
    async resume() {}
    async close() {}
    createGain() { return {gain, connect() {}}; }
    createMediaStreamSource(received) {
      const source = {
        track: received.getTracks()[0],
        connect() { sources.add(source); },
        disconnect() { sources.delete(source); }
      };
      return source;
    }
  }
  class AudioElement {
    play() {
      this.playback = Promise.withResolvers();
      return this.playback.promise;
    }
    // Browser play() may still be pending when a replacement removes this element.
    pause() { this.playback?.reject(Error('Playback interrupted')); }
    remove() { elements.delete(this); }
  }
  const call = startGptSecretary({
    mic: {call() {}}, volume: 0.5, media: {getUserMedia: async () => stream},
    doc, win: new EventTarget(), AudioContextImpl: AudioContext, AudioElement,
    onUpdate: update => { view = update; },
    connect: options => {
      connected.resolve(options);
      return new Promise(resolve => options.signal.addEventListener('abort', resolve, {once: true}));
    }
  });
  t.after(call.hangUp);
  return {call, microphone, gain, sources, elements, events: await connected.promise, get view() { return view; }};
}

test('a repeated or replacement GPT track leaves only the current one playing; hang-up releases it', async t => {
  if (typeof globalThis.MediaStream === 'undefined') {
    globalThis.MediaStream = class {
      constructor(tracks) { this.tracks = tracks; }
      getTracks() { return this.tracks; }
    };
    t.after(() => { delete globalThis.MediaStream; });
  }
  const f = await openCall(t);
  const first = audioTrack(), second = audioTrack(), late = audioTrack();
  f.events.onTrack(first);
  const [firstDecoder] = f.elements;
  f.events.onTrack(first);
  assert.deepEqual([...f.elements], [firstDecoder]);
  assert.equal(f.sources.size, 1);
  assert.equal(first.stopped, false);

  f.events.onTrack(second);
  await Promise.resolve(); // Let the old decoder's interrupted play() report its rejection.
  assert.equal(first.stopped, true);
  assert.equal(firstDecoder.srcObject, null);
  assert.equal(f.elements.has(firstDecoder), false);
  assert.equal(f.elements.size, 1);
  assert.deepEqual([...f.sources].map(source => source.track), [second]);
  assert.equal(second.stopped, false);
  assert.equal(f.view.ended, false);

  f.call.hangUp();
  f.events.onTrack(late);
  assert.equal(f.view.ended, true);
  assert.equal(f.microphone.stopped, true);
  assert.equal(second.stopped, true);
  assert.equal(late.stopped, true);
  assert.equal(f.sources.size, 0);
  assert.equal(f.elements.size, 0);
});

test('GPT keeps the microphone disabled until its settings are applied and preserves the device volume', async t => {
  const applied = Promise.withResolvers();
  const f = await openCall(t, options => {
    assert.deepEqual(options, {echoCancellation: false, noiseSuppression: true, autoGainControl: false});
    return applied.promise;
  });
  assert.equal(f.microphone.enabled, false);
  const pending = f.events.onEvent(snapshot);
  f.call.setMuted(false);
  assert.equal(f.microphone.enabled, false);
  applied.resolve();
  await pending;
  assert.equal(f.microphone.enabled, true);
  assert.equal(f.view.voice, 'sol');
  assert.deepEqual(f.view.settings, settings);
  assert.equal(f.view.volume, 0.5);
  assert.equal(f.gain.value, 0.5);
});

test('hang-up while GPT applies microphone settings prevents a late completion from enabling the track', async t => {
  const applied = Promise.withResolvers();
  const f = await openCall(t, () => applied.promise);
  const pending = f.events.onEvent(snapshot);
  f.call.hangUp();
  applied.resolve();
  await pending;
  assert.equal(f.microphone.enabled, false);
  assert.equal(f.microphone.stopped, true);
  assert.equal(f.view.ended, true);
  assert.equal(f.view.voice, undefined);
});

test('the GPT signaling reader waits for settings before handing a buffered answer to WebRTC', async () => {
  const abort = new AbortController();
  const started = Promise.withResolvers(), applied = Promise.withResolvers();
  const answers = [];
  class Peer {
    createDataChannel() { return {}; }
    async createOffer() { return {type: 'offer', sdp: 'offer'}; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(answer) { answers.push(answer); abort.abort(); }
    close() {}
  }
  const answer = {type: 'answer', sdp: 'answer'};
  const stream = [snapshot, answer].map(event => JSON.stringify(event)).join('\n') + '\n';
  const connection = connectGptVoice({
    signal: abort.signal, stream: {getAudioTracks: () => []}, Peer,
    fetchImpl: async () => new Response(stream),
    onEvent: async event => {
      assert.equal(event.type, 'settings');
      started.resolve();
      await applied.promise;
    }
  });
  await started.promise;
  assert.deepEqual(answers, []);
  applied.resolve();
  await connection;
  assert.deepEqual(answers, [answer]);
});
