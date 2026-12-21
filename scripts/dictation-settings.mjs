import {createHash, randomUUID} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {mkdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {recyclePath} from './recycle-path.mjs';

const filename = 'Qwen3-ASR-1.7B-zh-TW-Q8_0.gguf';
const revision = 'f8c9aef94329e30f6c408a6d5c9255d83367a406';
const url = 'https://huggingface.co/Maxkuo/Qwen3-ASR-1.7B-zh-TW-GGUF/resolve/' + revision + '/' + filename;
const bytes = 2185031008;
const sha256 = '86376ba5f4d1ca8c9be23da31c9fd1c0f7ee2c2d8e3a74fe2e764d76a6aced80';

async function verify(file) {
  const info = await stat(file);
  if (!info.isFile() || info.size !== bytes) throw Error('Qwen3-ASR 模型檔案大小不符，請確認是臺灣版 Q8_0。');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) throw Error('Qwen3-ASR 模型 SHA-256 不符，未套用設定。');
}

async function statIfPresent(file) {
  try {
    return await stat(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function ensureQwen(file, download) {
  if (await statIfPresent(file)) return verify(file);
  if (!download) throw Error('找不到 Qwen3-ASR 模型。請指定 -DictationModel 或加上 -DownloadQwen 下載約 2.19 GB。');
  const dir = path.dirname(file);
  await mkdir(dir, {recursive: true});
  console.log('正在從 Hugging Face 下載 Qwen3-ASR 臺灣版 Q8_0（約 2.19 GB），完成後會核對檔案。');
  const response = await fetch(url, {signal: AbortSignal.timeout(60 * 60 * 1000)});
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error('Qwen3-ASR 下載失敗，HTTP ' + response.status);
  }
  const pending = file + '.' + randomUUID() + '.part';
  const output = createWriteStream(pending, {flags: 'wx'});
  let created = false;
  output.once('open', () => { created = true; });
  try {
    await pipeline(response.body, async function* (chunks) {
      let total = 0;
      for await (const chunk of chunks) {
        total += chunk.length;
        if (total > bytes) throw Error('Qwen3-ASR 下載大小超出預期。');
        yield chunk;
      }
    }, output);
    await verify(pending);
    // Windows File.Move publishes in the same directory without replacing an
    // existing file. A successful download has no second 2 GB name to recycle.
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(shell, [
      '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; [IO.File]::Move($env:K_ASR_PENDING, $env:K_ASR_TARGET)"
    ], {env: {...process.env, K_ASR_PENDING: pending, K_ASR_TARGET: file}, windowsHide: true, stdio: 'pipe'});
  } catch (error) {
    if (created) {
      try {
        await recyclePath(pending, dir);
      } catch {
        console.warn('模型下載暫存檔未能確認移入資源回收筒，請檢查 ' + pending);
      }
    }
    throw error;
  }
}

// Return only explicit changes. Updating K alone never fetches, switches or requires a speech model.
export async function dictationSettings(root, options, previous) {
  const requested = options['--dictation-provider'];
  const download = options['--download-qwen'];
  const input = options['--dictation-model'];
  const python = options['--dictation-python'];
  if (download && (requested !== 'qwen' || input))
    throw Error('-DownloadQwen 需搭配 -DictationProvider qwen，已有模型請只指定 -DictationModel。');
  if (!requested && !python && !input) return {};
  if (requested && !['whisper', 'windows', 'qwen'].includes(requested))
    throw Error('聽寫來源須為 whisper、windows 或 qwen。');
  const provider = requested ?? previous.dictationProvider;
  const changes = requested ? {dictationProvider: requested} : {};
  if (python) changes.dictationPython = path.resolve(python);
  if (input) changes.dictationModel = path.resolve(input);
  const pythonFile = changes.dictationPython ?? previous.dictationPython;
  if (python || provider === 'qwen' || provider === 'whisper') {
    if (!pythonFile || !(await statIfPresent(pythonFile))?.isFile())
      throw Error('請以 -DictationPython 指定已安裝聽寫套件的 python.exe。');
  }
  if (provider === 'qwen') {
    const reuse = previous.dictationProvider === 'qwen' && !download && previous.dictationModel;
    changes.dictationModel ??= reuse || path.join(root, '.local', 'models', filename);
    await ensureQwen(changes.dictationModel, download);
  } else if (provider === 'whisper') {
    const model = changes.dictationModel ?? previous.dictationModel;
    if (!model || !(await statIfPresent(model))?.isDirectory())
      throw Error('請以 -DictationModel 指定 Whisper 本機模型資料夾。');
  } else if (input && !(await statIfPresent(changes.dictationModel))) {
    throw Error('找不到 -DictationModel 指定的模型。');
  }
  return changes;
}
