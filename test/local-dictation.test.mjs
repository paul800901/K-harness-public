import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {request as httpRequest} from 'node:http';
import {PassThrough} from 'node:stream';
import {
  createLocalDictation as createEngine,
  decodePcm16Mono16kWav,
  validatePcm16Mono16kWav,
  MAX_WAV_BYTES
} from '../src/local-dictation.mjs';
import {startDesktop} from '../src/desktop-server.mjs';
import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {scratchBase} from './scratch.mjs';

const LOCAL_DICTATION_PYTHON = path.join(scratchBase, 'mock-python.exe');
const LOCAL_DICTATION_MODEL = path.join(scratchBase, 'mock-model');
function createLocalDictation(options) {
  return createEngine({provider: 'whisper', pythonPath: LOCAL_DICTATION_PYTHON, modelPath: LOCAL_DICTATION_MODEL, ...options});
}

test('unconfigured dictation rejects audio and warmup without starting a helper', async () => {
  const engine = createEngine({provider: '', spawnImpl: () => assert.fail('unexpected helper')});
  assert.equal(engine.configured, false);
  await assert.rejects(engine.prepare({id: 'example'}), {code: 'DICTATION_NOT_CONFIGURED'});
  await assert.rejects(engine.transcribe(''), {code: 'DICTATION_NOT_CONFIGURED'});
  await engine.close();
});

function wavChunk(id, data) {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, 'ascii');
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, data.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)]);
}

function makeWav({frames = 160, format = 1, channels = 1, sampleRate = 16000, bits = 16, ancillary = true} = {}) {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(format, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE((sampleRate * channels * bits) / 8, 8);
  fmt.writeUInt16LE((channels * bits) / 8, 12);
  fmt.writeUInt16LE(bits, 14);
  const chunks = [
    ...(ancillary ? [wavChunk('JUNK', Buffer.from([1, 2, 3]))] : []),
    wavChunk('fmt ', fmt),
    ...(ancillary ? [wavChunk('LIST', Buffer.from('INFO', 'ascii'))] : []),
    wavChunk('data', Buffer.alloc((frames * channels * bits) / 8))
  ];
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...chunks]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

class FakeChild extends EventEmitter {
  constructor({response = {ok: true, text: 'FAKE transcript'}, hold = false, ignoreKill = false} = {}) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.exitCode = null;
    this.signalCode = null;
    this.kills = 0;
    this.ignoreKill = ignoreKill;
    this.input = [];
    this.stdin.on('data', chunk => this.input.push(Buffer.from(chunk)));
    this.stdin.once('finish', () => {
      if (hold) return;
      setImmediate(() => this.finish(0, JSON.stringify(response) + '\n'));
    });
  }
  finish(code, output = '', error = '') {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.stdout.end(output);
    this.stderr.end(error);
    this.emit('close', code, null);
  }
  kill() {
    this.kills += 1;
    if (!this.ignoreKill) setImmediate(() => this.finish(1, '', 'killed'));
    return true;
  }
}

test('dictation persists concurrent failures with exit details, but never stdout, audio or request IDs', async () => {
  const file = path.join(scratchBase, 'dictation-errors', 'failure.jsonl');
  const children = Array.from({length: 3}, () => new FakeChild({hold: true}));
  let index = 0;
  const backend = createLocalDictation({diagnosticsFile: file, spawnImpl: () => children[index++]});
  const audio = makeWav().toString('base64');
  const pending = children.map((child, i) => {
    child.pid = 100 + i;
    const done = assert.rejects(backend.transcribe(audio, {id: `private-request-${i}`}), {code: 'LOCAL_DICTATION_PROCESS'});
    child.finish(1, 'PRIVATE TRANSCRIPT', `GPU mutex busy, using CPU\nValueError: synthetic failure ${i}\n`);
    return done;
  });
  await Promise.all(pending);
  await backend.close();
  const raw = readFileSync(file, 'utf8');
  const rows = raw.trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 3);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.pid, 100 + i);
    assert.equal(row.exitCode, 1);
    assert.equal(row.phase, 'transcribe');
    assert.equal(row.code, 'LOCAL_DICTATION_PROCESS');
    assert.match(row.stderr, new RegExp(`ValueError: synthetic failure ${i}`));
    assert.equal(row.stderrTruncated, false);
    assert.equal(row.audioBytes, makeWav().length);
    assert.ok(Number.isFinite(Date.parse(row.time)) && Number.isFinite(Date.parse(row.startedAt)));
    assert.ok(row.elapsedMs >= 0);
  }
  assert.ok(!raw.includes(audio));
  assert.doesNotMatch(raw, /PRIVATE TRANSCRIPT|private-request|audioBase64/);
});

test('dictation records prewarm failure and bounds stderr while preserving its final error', async () => {
  const file = path.join(scratchBase, 'dictation-prewarm.jsonl');
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({diagnosticsFile: file, spawnImpl: () => child});
  const prep = backend.prepare({id: 'prepare-failure'});
  child.finish(1, '', 'warning\n'.repeat(5000) + 'RuntimeError: model failed');
  assert.deepEqual(await prep, {ok: true, prepared: false});
  await backend.close();
  const row = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(row.phase, 'prepare');
  assert.equal(row.audioBytes, 0);
  assert.equal(row.stderrTruncated, true);
  assert.ok(row.stderr.length <= 16 * 1024);
  assert.match(row.stderr, /RuntimeError: model failed$/);
});

test('dictation protocol diagnostics exclude JSON parser excerpts of private stdout', async () => {
  const file = path.join(scratchBase, 'dictation-protocol.jsonl');
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({diagnosticsFile: file, spawnImpl: () => child});
  const done = assert.rejects(backend.transcribe(makeWav().toString('base64')), {code: 'LOCAL_DICTATION_PROTOCOL'});
  child.finish(0, 'PRIVATE TRANSCRIPT invalid JSON');
  await done;
  await backend.close();
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /PRIVATE TRANSCRIPT/);
  assert.equal(JSON.parse(raw).diagnostic, 'Invalid transcription response');
});

test('dictation log write failure does not hide the original failure or spawn another child', async () => {
  const child = new FakeChild({hold: true});
  let spawns = 0;
  const backend = createLocalDictation({diagnosticsFile: scratchBase, spawnImpl: () => { spawns++; return child; }});
  const done = assert.rejects(backend.transcribe(makeWav().toString('base64')), error =>
    error.code === 'LOCAL_DICTATION_PROCESS' && error.diagnostic === 'ValueError: original failure');
  child.finish(1, '', 'ValueError: original failure');
  await done;
  await backend.close();
  assert.equal(spawns, 1);
});

test('successful and normally cancelled dictation does not create failure logs', async () => {
  const file = path.join(scratchBase, 'dictation-no-failure.jsonl');
  const children = [new FakeChild(), new FakeChild({hold: true}), new FakeChild({hold: true})];
  const backend = createLocalDictation({diagnosticsFile: file, spawnImpl: () => children.shift()});
  await backend.transcribe(makeWav().toString('base64'));
  const abort = new AbortController();
  const prep = backend.prepare({id: 'cancel-prepare', signal: abort.signal});
  abort.abort();
  await prep;
  const transcribeAbort = new AbortController();
  const done = assert.rejects(backend.transcribe(makeWav().toString('base64'), {signal: transcribeAbort.signal}), {code: 'LOCAL_DICTATION_ABORTED'});
  transcribeAbort.abort();
  await done;
  await backend.close();
  assert.equal(existsSync(file), false);
});

test('PCM16 validator accepts ancillary RIFF chunks and rejects invalid formats and bounds', () => {
  const audio = makeWav();
  assert.equal(decodePcm16Mono16kWav(audio.toString('base64')).length, audio.length);
  assert.throws(() => decodePcm16Mono16kWav('bm90IGEgd2F2'), {code: 'INVALID_AUDIO'});
  assert.throws(() => decodePcm16Mono16kWav(makeWav({format: 3}).toString('base64')), {code: 'INVALID_AUDIO'});
  assert.throws(() => decodePcm16Mono16kWav(makeWav({sampleRate: 44100}).toString('base64')), {code: 'INVALID_AUDIO'});
  const truncated = Buffer.from(audio);
  truncated.writeUInt32LE(truncated.readUInt32LE(4) + 100, 4);
  assert.throws(() => decodePcm16Mono16kWav(truncated.toString('base64')), {code: 'INVALID_AUDIO'});
  assert.ok(MAX_WAV_BYTES >= 9_600_000, 'total RIFF allowance must permit five minutes of PCM plus ancillary chunks');
  const nearFiveMinutes = makeWav({frames: 16000 * 299});
  assert.equal(validatePcm16Mono16kWav(nearFiveMinutes).durationSeconds, 299);
  assert.equal(decodePcm16Mono16kWav(nearFiveMinutes.toString('base64')).length, nearFiveMinutes.length);
  const overFiveMinutes = makeWav({frames: 16000 * 300 + 1});
  assert.throws(() => validatePcm16Mono16kWav(overFiveMinutes), {code: 'INVALID_AUDIO'});
});

test('invalid payload is rejected before starting the fake runner', async () => {
  let spawnCalls = 0;
  const backend = createLocalDictation({
    spawnImpl: () => {
      spawnCalls += 1;
      throw new Error('unexpected spawn');
    }
  });
  try {
    await assert.rejects(backend.transcribe(Buffer.from('not a wav').toString('base64')), {
      code: 'INVALID_AUDIO',
      statusCode: 400
    });
    await assert.rejects(backend.transcribe('***'), {code: 'INVALID_AUDIO', statusCode: 400});
    assert.equal(spawnCalls, 0);
  } finally {
    await backend.close();
  }
});

test('local dictation starts one offline child, forwards WAV only on stdin, and permits empty transcript', async () => {
  const audio = makeWav();
  let invocation;
  const child = new FakeChild({response: {ok: true, text: ''}});
  const backend = createLocalDictation({
    provider: 'whisper',
    pythonPath: LOCAL_DICTATION_PYTHON,
    modelPath: LOCAL_DICTATION_MODEL,
    spawnImpl: (...args) => {
      invocation = args;
      return child;
    }
  });
  try {
    assert.deepEqual(await backend.transcribe(audio.toString('base64')), {ok: true, text: ''});
    assert.equal(invocation[0], LOCAL_DICTATION_PYTHON);
    assert.deepEqual(invocation[1].slice(0, 2), ['-I', '-B']);
    assert.ok(invocation[1][2].endsWith('scripts\\local-dictation.py'));
    assert.equal(invocation[2].stdio.join(','), 'pipe,pipe,pipe');
    assert.equal(invocation[2].env.HF_HUB_OFFLINE, '1');
    assert.equal(invocation[2].env.TRANSFORMERS_OFFLINE, '1');
    assert.equal(invocation[2].env.K_DICTATION_MODEL, LOCAL_DICTATION_MODEL);
    assert.equal(invocation[2].env.K_DICTATION_PROVIDER, 'whisper');
    assert.equal(invocation[2].env.ProgramFiles, process.env.ProgramFiles, 'nvidia-smi needs ProgramFiles');
    assert.deepEqual(Buffer.concat(child.input), audio);
  } finally {
    await backend.close();
  }
});

test('Qwen needs both local files and forwards only its explicit provider and offline settings', async () => {
  const opts = {provider: 'qwen', pythonPath: process.execPath, modelPath: fileURLToPath(import.meta.url)};
  for (const missing of [{pythonPath: LOCAL_DICTATION_PYTHON}, {modelPath: LOCAL_DICTATION_MODEL}, {modelPath: scratchBase}]) {
    const unavailable = createEngine({...opts, ...missing, spawnImpl: () => assert.fail('unexpected spawn')});
    assert.equal(unavailable.configured, false);
    await assert.rejects(unavailable.prepare(), {code: 'DICTATION_NOT_CONFIGURED'});
  }
  const engine = createEngine({...opts, spawnImpl: (file, args, {env}) => {
    assert.equal(file, opts.pythonPath);
    assert.deepEqual(args.slice(0, 2), ['-I', '-B']);
    assert.equal(env.K_DICTATION_PROVIDER, 'qwen');
    assert.equal(env.K_DICTATION_MODEL, opts.modelPath);
    assert.equal(env.TRANSCRIBE_LIBRARY, undefined);
    assert.equal(env.PYTHONPATH, undefined);
    assert.equal(env.HF_HUB_OFFLINE, '1');
    assert.equal(env.OPENAI_API_KEY, undefined);
    return new FakeChild({response: {ok: true, text: '測試語音'}});
  }});
  try {
    assert.equal((await engine.transcribe(makeWav().toString('base64'))).text, '測試語音');
  } finally {
    await engine.close();
  }
});

test('local dictation accepts explicitly configured portable paths', async () => {
  const audio = makeWav();
  const pythonPath = 'E:\\portable\\python.exe';
  const modelPath = 'E:\\portable\\models\\faster-whisper-large-v3';
  let invocation;
  const previousPython = process.env.K_DICTATION_PYTHON;
  const previousModel = process.env.K_DICTATION_MODEL;
  process.env.K_DICTATION_PYTHON = pythonPath;
  process.env.K_DICTATION_MODEL = modelPath;
  const backend = createEngine({
    provider: 'whisper',
    spawnImpl: (...args) => {
      invocation = args;
      return new FakeChild();
    }
  });
  try {
    await backend.transcribe(audio.toString('base64'));
    assert.equal(invocation[0], pythonPath);
    assert.equal(invocation[2].env.K_DICTATION_MODEL, modelPath);
  } finally {
    await backend.close();
    if (previousPython === undefined) delete process.env.K_DICTATION_PYTHON;
    else process.env.K_DICTATION_PYTHON = previousPython;
    if (previousModel === undefined) delete process.env.K_DICTATION_MODEL;
    else process.env.K_DICTATION_MODEL = previousModel;
  }
});

test('Windows dictation uses the built-in recognizer helper and keeps WAV, cancellation and no API credentials', async () => {
  let invocation;
  const child = new FakeChild({response: {ok: true, text: '東區測試'}});
  const backend = createLocalDictation({
    provider: 'windows',
    spawnImpl: (...args) => {
      invocation = args;
      return child;
    }
  });
  const audio = makeWav();
  try {
    assert.deepEqual(await backend.transcribe(audio.toString('base64')), {ok: true, text: '東區測試'});
    assert.match(invocation[0], /WindowsPowerShell.*powershell\.exe$/i);
    assert.deepEqual(invocation[1].slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File']);
    assert.match(invocation[1].at(-1), /windows-dictation\.ps1$/);
    assert.deepEqual(Buffer.concat(child.input), audio);
    assert.equal(invocation[2].windowsHide, true);
    assert.equal(invocation[2].env.K_DICTATION_MODEL, undefined);
    assert.equal(invocation[2].env.ANTHROPIC_API_KEY, undefined);
    assert.equal(invocation[2].env.OPENAI_API_KEY, undefined);
  } finally {
    await backend.close();
  }
  const held = new FakeChild({hold: true});
  const cancelable = createLocalDictation({provider: 'windows', spawnImpl: () => held});
  const abort = new AbortController();
  const pending = cancelable.transcribe(audio.toString('base64'), {signal: abort.signal});
  abort.abort();
  await assert.rejects(pending, {code: 'LOCAL_DICTATION_ABORTED'});
  assert.equal(held.kills, 1);
  await cancelable.close();
});

test('local dictation permits up to 3 concurrent jobs, rejects the 4th with BUSY, and abort kills only its child', async () => {
  const audio = makeWav().toString('base64');
  const children = [
    new FakeChild({hold: true}),
    new FakeChild({hold: true}),
    new FakeChild({hold: true}),
    new FakeChild({hold: true})
  ];
  let spawnIndex = 0;
  const backend = createLocalDictation({spawnImpl: () => children[spawnIndex++]});
  const abort = new AbortController();
  const first = backend.transcribe(audio, {id: 'job-1', signal: abort.signal});
  const second = backend.transcribe(audio, {id: 'job-2'});
  const third = backend.transcribe(audio, {id: 'job-3'});
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(backend.transcribe(audio, {id: 'job-4'}), {code: 'LOCAL_DICTATION_BUSY', statusCode: 409});
  abort.abort();
  await assert.rejects(first, {code: 'LOCAL_DICTATION_ABORTED', statusCode: 499});
  assert.equal(children[0].kills, 1);
  assert.equal(children[1].kills, 0);
  assert.equal(children[2].kills, 0);

  const fourth = backend.transcribe(audio, {id: 'job-4'});
  children[1].finish(0, JSON.stringify({ok: true, text: '2nd done'}));
  children[2].finish(0, JSON.stringify({ok: true, text: '3rd done'}));
  children[3].finish(0, JSON.stringify({ok: true, text: '4th done'}));
  assert.deepEqual(await second, {ok: true, text: '2nd done'});
  assert.deepEqual(await third, {ok: true, text: '3rd done'});
  assert.deepEqual(await fourth, {ok: true, text: '4th done'});
  await backend.close();
});

test('local dictation close terminates the in-flight child without a box operation', async () => {
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({spawnImpl: () => child});
  const pending = backend.transcribe(makeWav().toString('base64'));
  await new Promise(resolve => setImmediate(resolve));
  await backend.close();
  await assert.rejects(pending, {code: 'LOCAL_DICTATION_SHUTDOWN', statusCode: 503});
  assert.equal(child.kills, 1);
});

test('local dictation retains active lock after unconfirmed stop and does not lock other slots up to max', async () => {
  const child = new FakeChild({hold: true, ignoreKill: true});
  const normalChild = new FakeChild({response: {ok: true, text: 'normal done'}});
  let spawnCalls = 0;
  const backend = createLocalDictation({
    spawnImpl: () => {
      spawnCalls += 1;
      return spawnCalls === 1 ? child : normalChild;
    },
    stopTimeoutMs: 20
  });
  const abort = new AbortController();
  const pending = backend.transcribe(makeWav().toString('base64'), {id: 'job-unconf', signal: abort.signal});
  pending.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await assert.rejects(pending, {code: 'LOCAL_DICTATION_STOP_UNCONFIRMED', statusCode: 503});
  assert.equal(child.kills, 1);
  assert.equal(child.exitCode, null, 'unconfirmed process remains alive and tracked');

  // Unconfirmed stop does not lock other slots: another job can proceed!
  const normal = await backend.transcribe(makeWav().toString('base64'), {id: 'job-other'});
  assert.deepEqual(normal, {ok: true, text: 'normal done'});

  child.finish(1, '', 'late exit');
  await backend.close();
});

test('long local transcription has no fixed total deadline and still returns its text', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({spawnImpl: () => child});
  const pending = backend.transcribe(makeWav({frames: 16000 * 290}).toString('base64'));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30 * 60 * 1000); // Far beyond the former 120-second cutoff.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.kills, 0, 'a slow recognizer is not killed by elapsed time');
  child.finish(0, JSON.stringify({ok: true, text: '很長的聽寫'}));
  assert.deepEqual(await pending, {ok: true, text: '很長的聽寫'});
  await backend.close();
});

test('prepare spawns exactly one child before audio; transcribe adopts it', async () => {
  let spawnCalls = 0;
  const child = new FakeChild({response: {ok: true, text: '溫熱辨識'}});
  const backend = createLocalDictation({
    spawnImpl: () => {
      spawnCalls += 1;
      return child;
    }
  });
  try {
    const prep = backend.prepare({id: 'warm-job'});
    assert.equal(spawnCalls, 1);
    assert.equal(child.input.length, 0);
    const audio = makeWav();
    const resultPromise = backend.transcribe(audio.toString('base64'), {id: 'warm-job'});
    const prepResult = await prep;
    assert.deepEqual(prepResult, {ok: true, prepared: true});
    assert.equal(spawnCalls, 1);
    const result = await resultPromise;
    assert.deepEqual(result, {ok: true, text: '溫熱辨識'});
    assert.deepEqual(Buffer.concat(child.input), audio);
  } finally {
    await backend.close();
  }
});

test('prepare abort before audio kills child and resolves prepared:false; later transcribe cold-spawns new child', async () => {
  let spawnCalls = 0;
  const children = [
    new FakeChild({response: {ok: true, text: '第一隻'}}),
    new FakeChild({response: {ok: true, text: '第二隻'}})
  ];
  const backend = createLocalDictation({
    spawnImpl: () => children[spawnCalls++]
  });
  try {
    const controller = new AbortController();
    const prep = backend.prepare({id: 'prep-abort-job', signal: controller.signal});
    assert.equal(spawnCalls, 1);
    controller.abort();
    const prepResult = await prep;
    assert.deepEqual(prepResult, {ok: true, prepared: false});
    assert.equal(children[0].kills, 1);

    const audio = makeWav();
    const result = await backend.transcribe(audio.toString('base64'), {id: 'prep-abort-job'});
    assert.equal(spawnCalls, 2);
    assert.deepEqual(result, {ok: true, text: '第二隻'});
    assert.deepEqual(Buffer.concat(children[1].input), audio);
  } finally {
    await backend.close();
  }
});

test('prepare while another job is active resolves prepared:false without spawning', async () => {
  let spawnCalls = 0;
  const children = [
    new FakeChild({hold: true}),
    new FakeChild({hold: true}),
    new FakeChild({hold: true})
  ];
  const backend = createLocalDictation({
    spawnImpl: () => children[spawnCalls++]
  });
  try {
    const audio = makeWav();
    const trans1 = backend.transcribe(audio.toString('base64'), {id: 'j1'});
    const trans2 = backend.transcribe(audio.toString('base64'), {id: 'j2'});
    const trans3 = backend.transcribe(audio.toString('base64'), {id: 'j3'});
    assert.equal(spawnCalls, 3);
    const prepResult = await backend.prepare({id: 'j-extra'});
    assert.deepEqual(prepResult, {ok: true, prepared: false});
    assert.equal(spawnCalls, 3);
    children[0].finish(0, JSON.stringify({ok: true, text: '完成1'}));
    children[1].finish(0, JSON.stringify({ok: true, text: '完成2'}));
    children[2].finish(0, JSON.stringify({ok: true, text: '完成3'}));
    await Promise.all([trans1, trans2, trans3]);
  } finally {
    await backend.close();
  }
});

test('warm child exits on its own before audio: prepare resolves prepared:false, later transcribe cold-spawns', async () => {
  let spawnCalls = 0;
  const child1 = new FakeChild({hold: true});
  const child2 = new FakeChild({response: {ok: true, text: '冷啟動成果'}});
  const backend = createLocalDictation({
    spawnImpl: () => (spawnCalls++ === 0 ? child1 : child2)
  });
  try {
    const prep = backend.prepare({id: 'self-exit'});
    assert.equal(spawnCalls, 1);
    child1.finish(1, '', 'simulated load failure');
    const prepResult = await prep;
    assert.deepEqual(prepResult, {ok: true, prepared: false});

    const audio = makeWav();
    const result = await backend.transcribe(audio.toString('base64'), {id: 'self-exit'});
    assert.equal(spawnCalls, 2);
    assert.deepEqual(result, {ok: true, text: '冷啟動成果'});
  } finally {
    await backend.close();
  }
});

test('a helper that fails to load before reading audio reports its own error, not the broken pipe', async () => {
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({spawnImpl: () => child});
  try {
    const pending = backend.transcribe(makeWav().toString('base64'));
    child.stdin.emit('error', Object.assign(Error('write EPIPE'), {code: 'EPIPE'}));
    child.finish(1, '', 'RuntimeError: CUDA failed with error out of memory');
    await assert.rejects(
      pending,
      error => error.code === 'LOCAL_DICTATION_PROCESS' && /out of memory/.test(error.diagnostic)
    );
  } finally {
    await backend.close();
  }
});

test('our own kill after a broken stdin keeps the stdin error instead of blaming the helper', async () => {
  const child = new FakeChild({hold: true});
  child.kill = () => {
    child.kills += 1;
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', null, 'SIGTERM');
    });
    return true;
  };
  const backend = createLocalDictation({spawnImpl: () => child});
  try {
    child.stderr.write('UserWarning: harmless\n');
    const pending = backend.transcribe(makeWav().toString('base64'));
    child.stdin.emit('error', Object.assign(Error('write EPIPE'), {code: 'EPIPE'}));
    await assert.rejects(pending, error => error.code === 'LOCAL_DICTATION_STDIN' && error.diagnostic === 'write EPIPE');
    assert.equal(child.kills, 1);
  } finally {
    await backend.close();
  }
});

test('a recording right after a cancel waits for the released helper to exit instead of failing busy', async () => {
  const children = [new FakeChild({hold: true}), new FakeChild({response: {ok: true, text: '重錄成功'}})];
  let spawnCalls = 0;
  const backend = createLocalDictation({spawnImpl: () => children[spawnCalls++]});
  try {
    const controller = new AbortController();
    const prep = backend.prepare({id: 're-rec', signal: controller.signal});
    controller.abort();
    assert.equal(children[0].kills, 1);
    assert.equal(children[0].exitCode, null, 'the released helper has not exited yet');
    const result = await backend.transcribe(makeWav().toString('base64'), {id: 're-rec'});
    assert.deepEqual(await prep, {ok: true, prepared: false});
    assert.equal(spawnCalls, 2);
    assert.deepEqual(result, {ok: true, text: '重錄成功'});
  } finally {
    await backend.close();
  }
});

test('a released helper whose exit is unconfirmed keeps the lock after the stop timeout', async () => {
  const child = new FakeChild({hold: true, ignoreKill: true});
  const normalChild = new FakeChild({response: {ok: true, text: 'other ok'}});
  let spawnCalls = 0;
  const backend = createLocalDictation({
    spawnImpl: () => {
      spawnCalls += 1;
      return spawnCalls === 1 ? child : normalChild;
    },
    stopTimeoutMs: 20
  });
  const controller = new AbortController();
  const prep = backend.prepare({id: 'unconf-prep', signal: controller.signal});
  controller.abort();
  assert.deepEqual(await prep, {ok: true, prepared: false});
  assert.equal(spawnCalls, 1);

  // Unconfirmed helper does not block another id
  const other = await backend.transcribe(makeWav().toString('base64'), {id: 'other-id'});
  assert.deepEqual(other, {ok: true, text: 'other ok'});
  assert.equal(spawnCalls, 2);

  child.finish(1, '', 'late exit');
  await backend.close();
});

test('an unused preloaded helper is released after its lease, and adoption clears the lease', {timeout: 5000}, async () => {
  const idle = new FakeChild({hold: true});
  const idleBackend = createLocalDictation({spawnImpl: () => idle, prepareLeaseMs: 20});
  assert.deepEqual(await idleBackend.prepare({id: 'idle-job'}), {ok: true, prepared: false});
  assert.equal(idle.kills, 1);
  await idleBackend.close();

  const used = new FakeChild({hold: true});
  const usedBackend = createLocalDictation({spawnImpl: () => used, prepareLeaseMs: 20});
  try {
    const prep = usedBackend.prepare({id: 'used-job'});
    const pending = usedBackend.transcribe(makeWav().toString('base64'), {id: 'used-job'});
    assert.deepEqual(await prep, {ok: true, prepared: true});
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(used.kills, 0, 'an adopted helper is not released by the lease');
    used.finish(0, JSON.stringify({ok: true, text: '長錄音'}) + '\n');
    assert.deepEqual(await pending, {ok: true, text: '長錄音'});
  } finally {
    await usedBackend.close();
  }
});

test('transcribe abort after adoption kills the adopted child and rejects ABORTED', async () => {
  let spawnCalls = 0;
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({
    spawnImpl: () => {
      spawnCalls += 1;
      return child;
    }
  });
  try {
    const prep = backend.prepare({id: 'adopt-abort'});
    const audio = makeWav();
    const controller = new AbortController();
    const trans = backend.transcribe(audio.toString('base64'), {id: 'adopt-abort', signal: controller.signal});
    const prepResult = await prep;
    assert.deepEqual(prepResult, {ok: true, prepared: true});
    assert.equal(child.kills, 0);

    controller.abort();
    await assert.rejects(trans, {code: 'LOCAL_DICTATION_ABORTED', statusCode: 499});
    assert.equal(child.kills, 1);
  } finally {
    await backend.close();
  }
});

test('close() during prepare kills the warm child and resolves prepare prepared:false', async () => {
  let spawnCalls = 0;
  const child = new FakeChild({hold: true});
  const backend = createLocalDictation({
    spawnImpl: () => {
      spawnCalls += 1;
      return child;
    }
  });
  const prep = backend.prepare({id: 'close-job'});
  assert.equal(spawnCalls, 1);
  const closePromise = backend.close();
  const prepResult = await prep;
  assert.deepEqual(prepResult, {ok: true, prepared: false});
  assert.equal(child.kills, 1);
  await closePromise;
});

test('prepare route propagates client abort to signal and rejects non-{} body with 400', async () => {
  let enteredResolve;
  const entered = new Promise(resolve => {
    enteredResolve = resolve;
  });
  let abortResolve;
  const aborted = new Promise(resolve => {
    abortResolve = resolve;
  });
  let closeCalls = 0;
  let abortCalls = 0;
  let prepareCalls = 0;
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    controllerFactory: () => ({state: {status: 'idle'}, close: async () => {}}),
    localDictationFactory: () => ({
      prepare: ({signal}) => {
        prepareCalls += 1;
        return new Promise(resolve => {
          enteredResolve();
          signal.addEventListener(
            'abort',
            () => {
              abortCalls += 1;
              abortResolve();
              resolve({ok: true, prepared: false});
            },
            {once: true}
          );
        });
      },
      transcribe: async () => ({ok: true, text: ''}),
      close: async () => {
        closeCalls += 1;
      }
    })
  });
  try {
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const headers = {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'};

    // Test invalid bodies -> 400
    for (const bad of [
      '{}',
      JSON.stringify({invalid: true}),
      JSON.stringify({id: ''}),
      JSON.stringify({id: 123}),
      JSON.stringify({id: 'a', extra: 'b'}),
      '[]'
    ]) {
      const res = await fetch(`${app.origin}/api/dictation/prepare`, {
        method: 'POST',
        headers,
        body: bad
      });
      assert.equal(res.status, 400);
    }

    // Test client disconnect propagation
    const target = new URL(`${app.origin}/api/dictation/prepare`);
    const request = httpRequest(target, {
      method: 'POST',
      headers
    });
    request.on('error', () => {});
    request.end(JSON.stringify({id: 'client-abort-prep'}));
    await entered;
    request.destroy(new Error('synthetic client close'));
    await Promise.race([
      aborted,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('client abort did not reach dictation signal')), 1000)
      )
    ]);
    assert.equal(abortCalls, 1);
    assert.equal(prepareCalls, 1);
    assert.equal(closeCalls, 0);
  } finally {
    await app.close();
  }
  assert.equal(closeCalls, 1);
});


test('transcribe route retains cookie, same-origin, request-header and route-local body limits', async () => {
  let calls = 0;
  let dictationOptions;
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    controllerFactory: () => ({state: {status: 'idle'}, close: async () => {}}),
    localDictationFactory: options => (dictationOptions = options, {
      transcribe: async audio => {
        calls += 1;
        if (calls === 1)
          throw Object.assign(new Error('synthetic GPU error'), {
            code: 'LOCAL_DICTATION_PROCESS',
            statusCode: 500,
            diagnostic: 'fake failure'
          });
        return {ok: true, text: audio === 'FAKE_WAV' ? '假語音' : ''};
      },
      close: async () => {}
    })
  });
  try {
    assert.equal(dictationOptions.diagnosticsFile, path.join('test', '.runtime', 'diagnostics', 'local-dictation.jsonl'));
    const url = `${app.origin}/api/dictation/transcribe`;
    const body = JSON.stringify({id: 'trans-desktop', audioBase64: 'FAKE_WAV'});
    const headers = {'Content-Type': 'application/json', 'X-K-Request': '1'};
    assert.equal((await fetch(url, {method: 'POST', headers, body})).status, 403);
    assert.equal((await fetch(`${app.origin}/api/state`, {headers: {host: 'wrong.example'}})).status, 403);
    assert.equal((await fetch(`${app.origin}/assets/missing.js`)).status, 400);
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    assert.equal(
      (await fetch(url, {method: 'POST', headers: {...headers, cookie, origin: 'https://foreign.example'}, body}))
        .status,
      403
    );
    assert.equal(
      (await fetch(url, {method: 'POST', headers: {cookie, 'Content-Type': 'application/json'}, body})).status,
      403
    );
    assert.equal(calls, 0);
    const large = await fetch(url, {
      method: 'POST',
      headers: {...headers, cookie},
      body: ' '.repeat(16 * 1024 * 1024 + 1)
    });
    assert.equal(large.status, 413);
    assert.deepEqual(await large.json(), {ok: false, error: '請求過大。', code: 'REQUEST_TOO_LARGE'});
    assert.equal(calls, 0);
    const regularLarge = await fetch(`${app.origin}/api/workers`, {
      method: 'POST',
      headers: {...headers, cookie},
      body: ' '.repeat(65_537)
    });
    assert.equal(regularLarge.status, 400, 'non-transcribe request limit retains the existing 400 status');
    const invalidJson = await fetch(url, {method: 'POST', headers: {...headers, cookie}, body: '{'});
    assert.equal(invalidJson.status, 400);
    assert.equal((await invalidJson.json()).ok, false);
    // Test missing id or extra fields -> 400
    for (const bad of [
      JSON.stringify({audioBase64: 'FAKE_WAV'}),
      JSON.stringify({id: '', audioBase64: 'FAKE_WAV'}),
      JSON.stringify({id: 't', audioBase64: 'FAKE_WAV', extra: 1}),
      JSON.stringify({id: 't'})
    ]) {
      const res = await fetch(url, {method: 'POST', headers: {...headers, cookie}, body: bad});
      assert.equal(res.status, 400);
    }

    const failedJob = await fetch(url, {method: 'POST', headers: {...headers, cookie}, body});
    assert.equal(failedJob.status, 500);
    assert.deepEqual(await failedJob.json(), {
      ok: false,
      error: '轉錄要求無法處理。',
      code: 'LOCAL_DICTATION_PROCESS',
      diagnostic: 'fake failure'
    });
    const valid = await fetch(url, {method: 'POST', headers: {...headers, cookie}, body});
    assert.deepEqual(await valid.json(), {ok: true, text: '假語音'});
    assert.equal(calls, 2);
  } finally {
    await app.close();
  }
});

test('transcribe route propagates client abort and server shutdown to the job signal', async () => {
  let enteredResolve;
  const entered = new Promise(resolve => {
    enteredResolve = resolve;
  });
  let abortResolve;
  const aborted = new Promise(resolve => {
    abortResolve = resolve;
  });
  let closeCalls = 0;
  let abortCalls = 0;
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    controllerFactory: () => ({state: {status: 'idle'}, close: async () => {}}),
    localDictationFactory: () => ({
      transcribe: (_audio, {signal}) =>
        new Promise((resolve, reject) => {
          enteredResolve();
          signal.addEventListener(
            'abort',
            () => {
              abortCalls += 1;
              abortResolve();
              reject(Object.assign(new Error('cancelled'), {code: 'LOCAL_DICTATION_ABORTED', statusCode: 499}));
            },
            {once: true}
          );
        }),
      close: async () => {
        closeCalls += 1;
      }
    })
  });
  try {
    const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const target = new URL(`${app.origin}/api/dictation/transcribe`);
    const request = httpRequest(target, {
      method: 'POST',
      headers: {cookie, 'Content-Type': 'application/json', 'X-K-Request': '1'}
    });
    request.on('error', () => {});
    request.end(JSON.stringify({id: 'abort-job-test', audioBase64: 'FAKE_WAV'}));
    await entered;
    request.destroy(new Error('synthetic client close'));
    await Promise.race([
      aborted,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('client abort did not reach dictation signal')), 1000)
      )
    ]);
    assert.equal(abortCalls, 1);
    assert.equal(closeCalls, 0);
  } finally {
    await app.close();
  }
  assert.equal(closeCalls, 1);
});

function noOpLogins(closes) {
  const factory = name => () => ({
    close: async () => {
      closes[name] = (closes[name] ?? 0) + 1;
    },
    status: async () => ({}),
    progress: () => ({})
  });
  return {claudeLoginFactory: factory('claude'), codexLoginFactory: factory('codex')};
}

test('desktop close reports partial failure, closes other resources, and retries after late child exit', async () => {
  const closes = {};
  let controllerCloses = 0;
  const child = new FakeChild({hold: true, ignoreKill: true});
  const backend = createLocalDictation({spawnImpl: () => child, stopTimeoutMs: 20});
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    ...noOpLogins(closes),
    controllerFactory: () => ({
      state: {status: 'idle'},
      close: async () => {
        controllerCloses += 1;
      }
    }),
    localDictationFactory: () => backend
  });
  const session = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const pending = backend.transcribe(makeWav().toString('base64'));
  pending.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(
    app.close(),
    error => error.code === 'K_SHUTDOWN_PARTIAL' && error.statusCode === 503 && /本機語音辨識/.test(error.message)
  );
  assert.deepEqual(closes, {claude: 1, codex: 1});
  assert.equal(controllerCloses, 1);
  assert.equal((await fetch(`${app.origin}/health`)).status, 200, 'server remains available for retry');
  assert.equal(
    (await fetch(`${app.origin}/api/state`, {headers: {cookie}})).status,
    200,
    'state remains available for diagnosis'
  );
  assert.equal(
    (
      await fetch(`${app.origin}/api/send`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-K-Request': '1'},
        body: '{}'
      })
    ).status,
    503,
    'new work is rejected while shutdown is incomplete'
  );
  child.finish(1, '', 'late exit');
  await assert.rejects(pending, {code: 'LOCAL_DICTATION_STOP_UNCONFIRMED'});
  await app.close();
  assert.deepEqual(closes, {claude: 1, codex: 1}, 'already closed resources are not closed twice');
  assert.equal(controllerCloses, 1);
});

test('shutdown route returns partial failure and a later request can complete shutdown', async () => {
  const closes = {};
  let dictationCloses = 0;
  let controllerCloses = 0;
  const app = await startDesktop({
    root: 'test',
    executable: 'test',
    port: 0,
    ...noOpLogins(closes),
    controllerFactory: () => ({
      state: {status: 'idle'},
      close: async () => {
        controllerCloses += 1;
      }
    }),
    localDictationFactory: () => ({
      transcribe: async () => ({ok: true, text: ''}),
      close: async () => {
        dictationCloses += 1;
        if (dictationCloses === 1)
          throw Object.assign(new Error('synthetic unconfirmed stop'), {code: 'LOCAL_DICTATION_STOP_UNCONFIRMED'});
      }
    })
  });
  const page = await fetch(app.createLaunchUrl(), {redirect: 'manual'});
  const cookie = page.headers.get('set-cookie').split(';')[0];
  const url = `${app.origin}/api/shutdown`;
  const options = {
    method: 'POST',
    headers: {cookie, origin: app.origin, 'Content-Type': 'application/json', 'X-K-Request': '1'},
    body: '{}'
  };
  const first = await fetch(url, options);
  assert.equal(first.status, 503);
  assert.deepEqual(await first.json(), {error: 'K 尚未完全關閉：本機語音辨識。程序停止後請重試。'});
  assert.deepEqual(closes, {claude: 1, codex: 1});
  assert.equal(controllerCloses, 1);
  assert.equal((await fetch(`${app.origin}/health`)).status, 200);
  const second = await fetch(url, options);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), {closed: true});
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(dictationCloses, 2);
  assert.deepEqual(closes, {claude: 1, codex: 1});
  assert.equal(controllerCloses, 1);
  await app.close();
});


test('Python local-dictation helper passes all GPU mutex, sampling, and fallback unit tests', t => {
  const scriptPath = fileURLToPath(new URL('test_local_dictation_gpu.py', import.meta.url));
  // -B: no __pycache__ left in scripts/.
  const result = spawnSync('python', ['-B', scriptPath], {encoding: 'utf8', env: {...process.env, K_DICTATION_PROVIDER: 'whisper', K_TEST_SCRATCH: scratchBase}});
  if (result.error?.code === 'ENOENT') return t.skip('python is not on PATH');
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('Python helper reports an actual error stack without loading a model or recording', t => {
  const scriptPath = fileURLToPath(new URL('../scripts/local-dictation.py', import.meta.url));
  const env = {...process.env};
  delete env.K_DICTATION_MODEL;
  const result = spawnSync('python', ['-I', '-B', scriptPath], {encoding: 'utf8', env});
  if (result.error?.code === 'ENOENT') return t.skip('python is not on PATH');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Traceback \(most recent call last\):/);
  assert.match(result.stderr, /local-dictation\.py.*line \d+, in main/);
  assert.match(result.stderr, /ValueError: K_DICTATION_MODEL is required/);
});

test('prepare and transcribe id pairing: matching id adopts, mismatching id cold-spawns, and cancel of id A only affects A', async () => {
  let spawnCalls = 0;
  const childA = new FakeChild({response: {ok: true, text: 'A done'}});
  const childB = new FakeChild({response: {ok: true, text: 'B done'}});
  const childC = new FakeChild({response: {ok: true, text: 'C done'}});
  const backend = createLocalDictation({
    spawnImpl: () => [childA, childB, childC][spawnCalls++]
  });
  try {
    const ctrlA = new AbortController();
    const prepA = backend.prepare({id: 'id-A', signal: ctrlA.signal});
    const prepB = backend.prepare({id: 'id-B'});
    assert.equal(spawnCalls, 2);

    // Cancel id-A only affects childA
    ctrlA.abort();
    assert.deepEqual(await prepA, {ok: true, prepared: false});
    assert.equal(childA.kills, 1);
    assert.equal(childB.kills, 0);

    // Transcribe with id-B adopts childB without new spawn
    const transB = backend.transcribe(makeWav().toString('base64'), {id: 'id-B'});
    assert.deepEqual(await prepB, {ok: true, prepared: true});
    assert.equal(spawnCalls, 2);
    assert.deepEqual(await transB, {ok: true, text: 'B done'});

    // Transcribe with id-C has no warm helper, cold-spawns childC
    const transC = backend.transcribe(makeWav().toString('base64'), {id: 'id-C'});
    assert.equal(spawnCalls, 3);
    assert.deepEqual(await transC, {ok: true, text: 'C done'});
  } finally {
    await backend.close();
  }
});
