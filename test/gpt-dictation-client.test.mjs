import test from 'node:test';
import assert from 'node:assert/strict';
import {createGptDictation} from '../frontend/gpt-dictation.mjs';
import {normalizeDictationText} from '../shared/dictation-text.mjs';
import {connectGptVoice} from '../frontend/gpt-dictation-connection.mjs';

test('GPT dictation cancels a waiting signal once and never adopts late transcript or fallback', async () => {
  let peer,
    closed = 0;
  const adapter = createGptDictation({
    createContext: () => ({
      createMediaStreamDestination: () => ({stream: {getTracks: () => []}}),
      resume: async () => {},
      close: async () => {
        closed++;
      }
    }),
    connect: async opts => {
      peer = opts;
    },
    normalize() {
      assert.fail('cancelled text must not be delivered');
    }
  });
  const recording = new AbortController(),
    stop = new AbortController();
  adapter.prepareTranscription(recording.signal);
  const completion = adapter.requestTranscription('', stop.signal);
  stop.abort();
  recording.abort();
  peer.onRemoteEvent({type: 'turn.done', turn: {id: '1', role: 'user', transcript: '晚到'}});
  await assert.rejects(completion);
  assert.equal(closed, 1);
});

test('dictation waits for receiver progress and a final user turn, then requires native closure', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => (now += 1200));
  for (const evidence of ['complete', 'signaling first', 'missing reports', 'missing closure']) {
    let callbacks,
      reports = 0,
      closes = 0,
      context;
    const adapter = createGptDictation({
      createContext: () => (context = {
        state: evidence === 'complete' ? 'suspended' : 'running',
        currentTime: 1,
        createMediaStreamDestination: () => ({stream: {getTracks: () => []}}),
        async resume() {
          await new Promise(resolve => setImmediate(resolve));
          this.state = 'running';
        },
        close: async () => {}
      }),
      connect: async options => {
        callbacks = options;
      },
      normalize: async text => ({ok: true, text})
    });
    const signal = new AbortController().signal;
    const turn = (id, role, transcript) => callbacks.onRemoteEvent({type: 'turn.done', turn: {id, role, transcript}});
    adapter.prepareTranscription(signal);
    turn('one', 'user', '第一句');
    turn('secretary', 'assistant', '不該出現在草稿');
    callbacks.onEvent({
      type: 'ready',
      receiverReport: async () => {
        reports++;
        if (reports === 2) {
          for (const id of ['middle', 'last']) callbacks.onRemoteEvent({type: 'turn.created', turn: {role: 'user', id}});
          turn('middle', 'user', '第二句');
        }
        if (reports === 4) {
          turn('last', 'user', '最後一句');
          turn('last', 'user', '最後一句');
        }
        return evidence === 'missing reports' ? undefined : reports;
      },
      finishInput() {
        closes++;
        assert(reports >= 4);
        if (evidence === 'signaling first' || evidence === 'missing closure') callbacks.onEvent({type: 'closed'});
        if (evidence === 'signaling first') {
          context.state = 'suspended';
          setImmediate(() => {
            turn('extra', 'user', '收尾');
            callbacks.onRemoteEvent({type: 'session.closed'});
            callbacks.onEvent({type: 'error', message: 'GPT 語音連線中斷。'});
          });
        }
        if (evidence === 'complete') callbacks.onRemoteEvent({type: 'session.closed'});
      }
    });
    const stopped = adapter.requestTranscription('', signal);
    if (evidence === 'complete' || evidence === 'signaling first')
      assert.deepEqual(await stopped, {ok: true, text: '第一句\n第二句\n最後一句' + (evidence === 'signaling first' ? '\n收尾' : '')});
    else await assert.rejects(stopped, /錄音已保留/);
    assert.equal(closes, evidence === 'missing reports' ? 0 : 1);
    assert(callbacks.signal.aborted);
  }
});

test('paused audio and premature closure fail while retaining the recording', async () => {
  for (const failure of ['suspended', 'interrupted', 'native close', 'data close']) {
    let callbacks;
    const adapter = createGptDictation({
      createContext: () => ({
        state: failure.includes('close') ? 'running' : failure,
        currentTime: 0,
        createMediaStreamDestination: () => ({stream: {getTracks: () => []}}),
        resume: () => new Promise(() => {}),
        close: async () => {}
      }),
      connect: async options => {
        callbacks = options;
      },
      normalize() {
        assert.fail('incomplete transcript must not be adopted');
      }
    });
    adapter.prepareTranscription(new AbortController().signal);
    if (!failure.includes('close')) callbacks.onEvent({type: 'ready'});
    if (failure === 'native close') callbacks.onEvent({type: 'closed'});
    if (failure === 'data close') callbacks.onRemoteEvent({type: 'session.closed'});
    await assert.rejects(adapter.requestTranscription('', new AbortController().signal), /暫停|提早結束/);
    assert(callbacks.signal.aborted);
  }
});

test('normal signaling EOF keeps the peer alive for final data-channel delivery; unexpected EOF fails', async () => {
  for (const normal of [true, false]) {
    let closed = 0;
    const received = Promise.withResolvers(),
      abort = new AbortController();
    class Peer {
      createDataChannel() {
        return {};
      }
      addTrack() {}
      async createOffer() {
        return {type: 'offer', sdp: 'v=0'};
      }
      async setLocalDescription(value) {
        this.localDescription = value;
      }
      close() {
        closed++;
      }
    }
    const run = connectGptVoice({
      stream: {getAudioTracks: () => []},
      signal: abort.signal,
      Peer,
      onEvent: event => {
        if (event.type === 'closed') received.resolve();
      },
      fetchImpl: async () => ({
        ok: true,
        body: new ReadableStream({
          start(controller) {
            if (normal) controller.enqueue(new TextEncoder().encode('{"type":"closed"}\n'));
            controller.close();
          }
        })
      })
    });
    if (normal) {
      await received.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(closed, 0, 'HTTP completion must not drop the remaining data-channel messages');
      abort.abort();
      await run;
      assert(closed > 0);
    } else {
      await assert.rejects(run, /連線已結束/);
      assert(closed > 0);
    }
  }
});

test('public dictation converts script without private phrase rewriting', () => {
  assert.equal(normalizeDictationText('测试支持 GPT\n软件 Python 3.11，123'), '測試支持 GPT\n軟件 Python 3.11，123');
  assert.equal(normalizeDictationText('原草稿\nEnglish 123'), '原草稿\nEnglish 123');
});

test('cancelling during audio recovery stays cancelled when resume rejects', async () => {
  const recording = new AbortController(), resumed = Promise.withResolvers();
  const adapter = createGptDictation({
    createContext: () => ({
      state: 'suspended',
      createMediaStreamDestination: () => ({stream: {getTracks: () => []}}),
      resume: () => resumed.promise,
      close: async () => resumed.reject(Error('context closed'))
    }),
    connect: async opts => opts.onEvent({type: 'ready'}),
    normalize: () => assert.fail('no text after cancellation')
  });
  adapter.prepareTranscription(recording.signal);
  const result = adapter.requestTranscription('', new AbortController().signal);
  recording.abort();
  await assert.rejects(result, /已取消 GPT 聽寫/);
});
