// Production renderer, preload and HTTP with synthetic audio. Set K_TEST_REAL_DICTATION=1 for an explicitly configured recognizer.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {probeEvidenceDir} from './ui-probe.mjs';
import {_electron} from 'playwright';
const root = fileURLToPath(new URL('..', import.meta.url));
const output = probeEvidenceDir('voice-notices-20261001');
await mkdir(output, {recursive: true});
const run = await mkdtemp(path.join(output, 'native-ui-'));
// Synthesize the spoken sentence each run with the Windows zh-TW voice (16 kHz mono, as Whisper expects).
const wav = path.join(run, 'synthetic-voice.wav');
execFileSync(
  'powershell',
  [
    '-NoProfile',
    '-Command',
    'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ' +
      "$s.SelectVoiceByHints('NotSet', 'NotSet', 0, [Globalization.CultureInfo]'zh-TW'); " +
      "$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, 'Sixteen', 'Mono'); " +
      `$s.SetOutputToWaveFile('${wav.replaceAll("'", "''")}', $f); $s.Speak('這是本機語音聽寫測試，請把這句話寫進草稿。'); $s.Dispose()`
  ],
  {stdio: ['ignore', 'ignore', 'pipe']}
);
const env = {
  ...process.env,
  K_VOICE_TEST_ROOT: run,
  K_VOICE_TEST_WAV: wav
};
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await _electron.launch({
    executablePath: path.join(root, 'node_modules/electron/dist/electron.exe'),
    args: [path.join(root, 'test/fixtures/voice-composer-app.cjs')],
    env,
    timeout: 20000
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  await page.waitForURL('http://127.0.0.1:*/');
  const mic = page.getByRole('button', {name: '開始聽寫', exact: true});
  const draft = page.locator('textarea.composer-input');
  await draft.fill('原草稿保留');
  await mic.click();
  assert.equal(await page.getByRole('region', {name: '啟用本機聽寫'}).count(), 0);
  assert.equal(await page.getByRole('region', {name: '啟用瀏覽器聽寫'}).count(), 0);
  const stop = page.getByRole('button', {name: '停止聽寫', exact: true});
  await stop.waitFor();
  await page.waitForTimeout(8200); // Capture one complete synthetic sentence.
  await stop.click();
  await page.waitForFunction(() => document.querySelector('textarea.composer-input')?.value.includes('語音'), null, {
    timeout: 120000
  });
  const text = await draft.inputValue();
  assert.ok(text.startsWith('原草稿保留'));
  assert.ok(text.length > 15);
  const first = await app.evaluate(() => ({calls: fixture.calls, sends: fixture.sends}));
  assert.equal(first.calls.length, 1);
  assert.equal(first.sends.length, 0);
  assert.ok(first.calls[0].bytes > 16000);

  await mic.click();
  await stop.waitFor();
  await page.getByRole('button', {name: '取消聽寫', exact: true}).click();
  assert.equal(await draft.inputValue(), text);
  assert.equal(await app.evaluate(() => fixture.calls.length), 1);
  await app.evaluate(() => {
    fixture.fail = true;
  });
  await mic.click();
  await stop.waitFor();
  await page.waitForTimeout(300);
  await stop.click();
  await page.getByText('轉錄要求無法處理。 未送出；原草稿保留。', {exact: true}).waitFor();
  assert.equal(await draft.inputValue(), text);
  assert.equal(await app.evaluate(() => fixture.sends.length), 0);
  await app.evaluate(() => {
    fixture.fail = false;
  });
  // The real close-to-tray signal (main-process IPC through the production preload), then the window hides.
  const hideWindow = () =>
    app.evaluate(() => {
      fixture.window.webContents.send('k-native-window-hidden');
      fixture.window.hide();
    });
  // Hidden while recording: capture ends, the speech is transcribed into the draft only.
  await mic.click();
  await stop.waitFor();
  await page.waitForTimeout(8200);
  await hideWindow();
  await page.waitForFunction(
    previous => document.querySelector('textarea.composer-input')?.value.length > previous.length + 5,
    text,
    {timeout: 120000}
  );
  const hiddenDraft = await draft.inputValue();
  assert.ok(hiddenDraft.startsWith(`${text}\n`));
  assert.equal(await app.evaluate(() => fixture.calls.length), 3);
  assert.equal(await app.evaluate(() => fixture.sends.length), 0, 'hidden while recording never sends');
  // Send arrow, then hidden while real Whisper runs: completes and sends exactly once with the whole draft.
  await mic.click();
  await stop.waitFor();
  await page.waitForTimeout(8200);
  await page.getByRole('button', {name: '轉錄完成後送出', exact: true}).click();
  await hideWindow();
  await page.waitForFunction(() => document.querySelector('textarea.composer-input')?.value === '', null, {
    timeout: 120000
  });
  await page.waitForTimeout(500);
  const sent = await app.evaluate(() => fixture.sends.map(({threadId, text}) => ({threadId, text})));
  assert.equal(sent.length, 1, 'send-on-completion sends exactly once after the window is hidden');
  assert.equal(sent[0].threadId, 'voice-test');
  assert.ok(sent[0].text.startsWith(`${hiddenDraft}\n`) && sent[0].text.length > hiddenDraft.length + 5);
  assert.equal(await app.evaluate(() => fixture.calls.length), 4);
  await app.evaluate(async () => {
    await fixture.close();
  });
  await app.close();
  app = null;
  const restarted = await mkdtemp(path.join(output, 'native-reopen-'));
  app = await _electron.launch({
    executablePath: path.join(root, 'node_modules/electron/dist/electron.exe'),
    args: [path.join(root, 'test/fixtures/voice-composer-app.cjs')],
    env: {...env, K_VOICE_TEST_ROOT: restarted},
    timeout: 20000
  });
  const reopened = await app.firstWindow();
  reopened.setDefaultTimeout(15000);
  await reopened.waitForURL('http://127.0.0.1:*/');
  await reopened.getByRole('button', {name: '開始聽寫', exact: true}).click();
  await reopened.getByRole('button', {name: '停止聽寫', exact: true}).waitFor();
  assert.equal(await reopened.locator('.voice-consent').count(), 0);
  assert.equal(await reopened.getByRole('button', {name: '同意並開始聽寫', exact: true}).count(), 0);
  await reopened.getByRole('button', {name: '取消聽寫', exact: true}).click();
  assert.equal(await app.evaluate(() => fixture.calls.length), 0);
  await app.evaluate(async () => { await fixture.close(); });
  await app.close();
  app = null;
  const unconfiguredRoot = await mkdtemp(path.join(output, 'unconfigured-'));
  app = await _electron.launch({
    executablePath: path.join(root, 'node_modules/electron/dist/electron.exe'),
    args: [path.join(root, 'test/fixtures/voice-composer-app.cjs')],
    env: {...env, K_VOICE_TEST_ROOT: unconfiguredRoot, K_TEST_UNCONFIGURED_DICTATION: '1'},
    timeout: 20000
  });
  const unconfigured = await app.firstWindow();
  await unconfigured.waitForURL('http://127.0.0.1:*/');
  const setupMic = unconfigured.getByTitle('聽寫尚未設定，點選查看說明');
  await setupMic.click();
  await unconfigured.getByText(/本機聽寫尚未設定。可選 Windows .*Qwen3-ASR 臺灣版.*Whisper/).waitFor();
  assert.equal(await unconfigured.getByRole('button', {name: '停止聽寫', exact: true}).count(), 0);
  assert.equal(await app.evaluate(() => fixture.calls.length), 0);
  const result = {
    passed: true,
    text,
    checks: [
      'native starts without K consent',
      'synthetic microphone to retained draft',
      'stop does not send',
      'cancel keeps draft and makes no request',
      'transcription error keeps draft without send',
      'real window-hidden IPC while recording: capture ends, transcription fills the draft, no send',
      'send arrow then real window-hidden IPC: transcription completes and sends exactly once',
      'new Electron process and fresh storage start dictation without consent'
    ],
    recognizer: process.env.K_TEST_REAL_DICTATION === '1' ? 'configured local provider' : 'synthetic',
    realMicrophone: false,
    providerCalls: 0
  };
  await writeFile(path.join(run, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({run, ...result}));
} finally {
  if (app) {
    await app
      .evaluate(async () => {
        await global.fixture?.close?.();
      })
      .catch(() => {});
    await app.close();
  }
}
