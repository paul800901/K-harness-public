// Built UI, synthetic microphone and native signaling. No subscription, Python or ASR model.
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdir, mkdtemp} from 'node:fs/promises';
import {launchProbeBrowser, probeEvidenceDir} from './ui-probe.mjs';
import {startConfiguredDesktop} from './configured-desktop.mjs';

const out = probeEvidenceDir('gpt-dictation-ui-probe');
await mkdir(out, {recursive: true});
const root = await mkdtemp(path.join(out, 'empty-install-'));
const sends = [],
  requests = [];
let hostCount = 0,
  rejectNext = false;
const room = {
  threadId: 'dictation-room',
  title: '聽寫驗證',
  workspace: root,
  provider: 'codex',
  model: 'gpt-6.1-sol',
  status: 'ready',
  busy: false,
  messages: [],
  tools: [],
  questions: [],
  notices: [],
  artifacts: [],
  workers: [],
  queuedMessages: [],
  capabilities: {},
  accessMode: 'workspace-write',
  effort: 'low',
  efforts: ['low'],
  inputModalities: ['text']
};
const controller = {
  state: room,
  async sessions() {
    return {sessions: [room]};
  },
  async models() {
    return {
      models: [
        {
          provider: 'codex',
          model: room.model,
          displayName: 'GPT',
          available: true,
          supportedReasoningEfforts: [{reasoningEffort: 'low'}],
          defaultReasoningEffort: 'low',
          inputModalities: ['text']
        }
      ]
    };
  },
  async usage() {
    return {};
  },
  async send(args) {
    sends.push(args);
    return {sent: true};
  },
  markViewed() {
    return {ok: true};
  },
  async close() {}
};
const login = () => ({
  async status() {
    return {available: false};
  },
  async close() {}
});
const app = await startConfiguredDesktop(
  {
    root,
    port: 0,
    controllerFactory: () => controller,
    claudeLoginFactory: login,
    codexLoginFactory: login,
    geminiLoginFactory: login,
    localDictationFactory: () => ({
      configured: false,
      busy: false,
      close() {},
      prepare() {
        assert.fail('local prepare');
      },
      transcribe() {
        assert.fail('local ASR');
      }
    }),
    openVoiceHost(options) {
      hostCount++;
      const exit = Promise.withResolvers();
      return {
        closed: exit.promise,
        notify() {},
        async close() {
          exit.resolve();
        },
        async request(method) {
          requests.push(method);
          if (method === 'account/read') return {account: {type: 'chatgpt'}};
          if (method === 'config/read') return {config: {}};
          if (method === 'thread/start') return {thread: {id: 'fake-voice'}};
          if (method === 'thread/realtime/start') {
            if (rejectNext) {
              rejectNext = false;
              throw Error('測試用訂閱拒絕');
            }
            options.onEvent({method: 'thread/realtime/sdp', params: {threadId: 'fake-voice', sdp: 'synthetic-answer'}});
          }
        }
      };
    }
  },
  ['codex', 'dictation']
);
let browser;
try {
  browser = await launchProbeBrowser({args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']});
  for (const width of [1440, 390]) {
    const page = await browser.newPage({viewport: {width, height: 900}});
    page.setDefaultTimeout(15000);
    const errors = [],
      endpoints = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => {
      if (r.url().includes('/api/dictation/')) endpoints.push(new URL(r.url()).pathname);
    });
    await page.addInitScript(() => {
      window.kBrowser = {
        onWindowHidden() {
          return () => {};
        }
      };
      window.__peers = [];
      window.RTCPeerConnection = class {
        constructor() {
          this.connectionState = 'new';
          window.__peers.push(this);
        }
        createDataChannel() {
          return (this.channel = {
            send: text => {
              if (JSON.parse(text).type === 'session.close') {
                this.channel.onmessage({
                  data: JSON.stringify({type: 'turn.done', turn: {id: 'one', role: 'user', transcript: '测试支持 GPT'}})
                });
                this.channel.onmessage({
                  data: JSON.stringify({
                    type: 'turn.done',
                    turn: {id: 'assistant', role: 'assistant', transcript: '不得放入草稿'}
                  })
                });
                this.channel.onmessage({data: JSON.stringify({type: 'session.closed'})});
              }
            }
          });
        }
        addTrack() {}
        async createOffer() {
          return {type: 'offer', sdp: 'v=0 synthetic-offer'};
        }
        async setLocalDescription(value) {
          this.localDescription = value;
        }
        async setRemoteDescription() {
          this.connectionState = 'connected';
          this.channel.onopen();
        }
        async getStats() {
          return new Map([['audio', {type: 'remote-inbound-rtp', kind: 'audio', timestamp: performance.now()}]]);
        }
        close() {
          this.connectionState = 'closed';
        }
      };
    });
    await page.goto(app.createLaunchUrl());
    const input = page.getByRole('textbox', {name: '工作訊息', exact: true});
    await input.waitFor();
    const setProvider = async gpt => {
      const expand = page.getByRole('button', {name: '展開側欄', exact: true});
      if (await expand.count()) await expand.click();
      await page.getByRole('button', {name: '設定', exact: true}).click();
      const group = page.getByRole('radiogroup', {name: '聽寫辨識方式'});
      await group.waitFor();
      const choice = group.getByRole('radio', {name: gpt ? /^GPT 辨識/ : /^本機辨識/});
      await choice.click();
      await page.waitForFunction(
        value => document.querySelectorAll('input[name="dictation-provider"]')[value ? 1 : 0]?.checked,
        gpt
      );
      await page.screenshot({path: path.join(out, `${width}-settings.png`)});
      await page.getByRole('button', {name: '關閉', exact: true}).click();
      if (width < 600) await page.getByRole('button', {name: '收合側欄', exact: true}).click();
    };
    await setProvider(false);
    await page.getByRole('button', {name: '開始聽寫', exact: true}).click();
    await page.getByText(/本機聽寫尚未設定。可選/).waitFor();
    const before = hostCount;
    await setProvider(true);
    await input.fill('原草稿');
    await page.getByRole('button', {name: '開始聽寫', exact: true}).click();
    await page.getByRole('button', {name: '停止聽寫', exact: true}).waitFor();
    await page.waitForTimeout(500);
    await page.getByRole('button', {name: '停止聽寫', exact: true}).click();
    await page.waitForFunction(
      () => document.querySelector('textarea.composer-input')?.value === '原草稿\n測試支持 GPT'
    );
    assert.equal(hostCount, before + 1);
    assert.equal(sends.length, 0, 'stopping only fills draft');
    // Subscription failure retains the captured WAV; only the retry button starts another request.
    rejectNext = true;
    await page.getByRole('button', {name: '開始聽寫', exact: true}).click();
    await page.getByRole('button', {name: '停止聽寫', exact: true}).waitFor();
    await page.waitForTimeout(500);
    await page.getByRole('button', {name: '停止聽寫', exact: true}).click();
    await page.getByRole('button', {name: '重新辨識', exact: true}).waitFor();
    const failed = hostCount;
    await setProvider(false);
    assert.equal(hostCount, failed, 'changing preference must not replay');
    await page.getByRole('button', {name: '重新辨識', exact: true}).click();
    await page.waitForFunction(
      () => document.querySelector('textarea.composer-input')?.value === '原草稿\n測試支持 GPT\n測試支持 GPT'
    );
    assert.equal(hostCount, failed + 1, 'retained GPT audio still uses GPT after preference changes');
    assert.equal(sends.length, 0);
    assert(!endpoints.some(p => /prepare|transcribe|text$/.test(p)), JSON.stringify(endpoints));
    assert.deepEqual(errors, []);
    await page.screenshot({path: path.join(out, `${width}-draft.png`)});
    await page.close();
  }
  assert(requests.includes('thread/realtime/start'));
  console.log(JSON.stringify({ok: true, widths: [1440, 390], hostCount, localRecognitionCalls: 0, evidence: out}));
} finally {
  await browser?.close();
  await app.close();
}
