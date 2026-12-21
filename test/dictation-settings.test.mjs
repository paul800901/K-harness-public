import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {dictationSettings} from '../scripts/dictation-settings.mjs';
import {scratchBase} from './scratch.mjs';

const qwen = {'--dictation-provider': 'qwen', '--dictation-python': process.execPath};

test('ordinary updates preserve existing dictation without checking or downloading optional files', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  for (const previous of [{}, {dictationProvider: 'whisper'}, {dictationProvider: 'qwen', dictationModel: 'missing'}]) {
    assert.deepEqual(await dictationSettings(scratchBase, {}, previous), {});
    assert.deepEqual(await dictationSettings(scratchBase, {'--dictation-provider': 'windows'}, previous),
      {dictationProvider: 'windows'});
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('Qwen selection requires a Python file and either a model or explicit download consent', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  const settings = options => dictationSettings(scratchBase, options, {});
  await assert.rejects(settings({'--dictation-provider': 'qwen'}), /DictationPython/);
  await assert.rejects(settings(qwen), /DownloadQwen/);
  const absent = path.join(scratchBase, 'missing');
  await assert.rejects(settings({...qwen, '--dictation-python': absent}), /請以 -DictationPython/);
  await assert.rejects(settings({...qwen, '--dictation-provider': 'whisper', '--dictation-model': absent}), /請以 -DictationModel/);
  await assert.rejects(settings({'--download-qwen': true}), /DictationProvider qwen/);
  await assert.rejects(settings({...qwen, '--download-qwen': true, '--dictation-model': scratchBase}), /DictationModel/);
  await assert.rejects(settings({...qwen, '--dictation-provider': 'unknown'}), /聽寫來源/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('no model format mixup or replacement of an existing invalid file', async t => {
  const root = await mkdtemp(path.join(scratchBase, 'model-'));
  const model = path.join(root, 'local.gguf');
  await writeFile(model, 'unchanged');
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  await assert.rejects(dictationSettings(root, {...qwen, '--dictation-model': model}, {}), /大小不符/);
  const whisper = {...qwen, '--dictation-provider': 'whisper'};
  await assert.rejects(dictationSettings(root, whisper, {dictationModel: model}), /資料夾/);
  assert.deepEqual(await dictationSettings(root, {...whisper, '--dictation-model': root}, {}),
    {dictationProvider: 'whisper', dictationPython: process.execPath, dictationModel: root});
  assert.equal(await readFile(model, 'utf8'), 'unchanged');
  assert.equal(fetch.mock.callCount(), 0);
});

test('explicit Qwen downloads use a pinned source and reject HTTP errors or truncated responses', async t => {
  const root = await mkdtemp(path.join(scratchBase, 'download-'));
  const responses = [new Response(null, {status: 503}), new Response('not a model')];
  const fetch = t.mock.method(globalThis, 'fetch', url => {
    assert.match(url, /^https:\/\/huggingface\.co\/Maxkuo\/Qwen3-ASR-1\.7B-zh-TW-GGUF\/resolve\/[a-f0-9]{40}\/Qwen3-ASR-1\.7B-zh-TW-Q8_0\.gguf$/);
    return responses.shift();
  });
  const download = () => dictationSettings(root, {...qwen, '--download-qwen': true}, {});
  await assert.rejects(download(), /HTTP 503/);
  await assert.rejects(download(), /大小不符/);
  assert.deepEqual(await readdir(path.join(root, '.local', 'models')), []);
  assert.equal(fetch.mock.callCount(), 2);
});
