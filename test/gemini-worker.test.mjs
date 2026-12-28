import test from 'node:test';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {readFileSync, writeFileSync} from 'node:fs';
import fs, {mkdir, mkdtemp, readFile, readdir, writeFile, stat, utimes} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {
  createGeminiWorker,
  geminiSettings,
  geminiAccessArgs,
  geminiEnvironment,
  geminiProfile,
  geminiStream,
  geminiOutcome,
  geminiProcess,
  geminiOutputFiles,
  collectGeminiOutputFiles,
  geminiWriteTarget,
  killGeminiTree,
  geminiInstruction,
  GEMINI_MEDIA_GUIDANCE,
  GEMINI_BROWSER_GUIDANCE
} from '../src/gemini-worker.mjs';
import {createLunaBridge, lunaResult} from '../src/luna-bridge.mjs';
import {globalRulesPath, readGlobalRules} from '../src/common-memory.mjs';
import {workerPolicyConfig, availableWorkerModels, WORKER_SERVICE_RULE} from '../src/worker-policy.mjs';
import {scratchBase} from './scratch.mjs';

const root = path.join(scratchBase, 'gemini-tests', randomUUID()),
  workspace = path.join(root, 'workspace');
await mkdir(workspace, {recursive: true});
test('browser guidance teaches current tool parameters only when the browser is connected', () => {
  assert.ok(
    geminiInstruction('test', 'workspace-write', {url: 'http://127.0.0.1:45678/mcp'}).includes(GEMINI_BROWSER_GUIDANCE)
  );
  assert.ok(!geminiInstruction('test', 'read-only').includes(GEMINI_BROWSER_GUIDANCE));
});
test('Flash prompt defines behavioral boundaries without prescribing methods or expanding permissions', () => {
  for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
    const prompt = geminiInstruction('bounded task', mode);
    assert.match(prompt, /除非使用者明確要求互動視窗/);
    assert.match(prompt, /在任務與既定權限內自行選擇方法與工具/);
    assert.match(prompt, /背景工作不得開啟可見終端機、黑窗或搶走前景焦點/);
    assert.match(prompt, /隱藏視窗不得隱藏錯誤或把失敗說成成功/);
    assert.match(prompt, /不得在沒有新證據或修正下反覆執行相同失敗操作/);
    assert.match(prompt, /不得重送結果未確認的工作/);
    assert.match(prompt, /保留已完成成果，只停止受阻步驟並向主代理回報/);
    assert.match(prompt, /不得擅改系統設定、終止其他工作或繞過核准/);
    assert.equal(prompt.includes('不得寫檔或執行終端機指令'), mode === 'read-only');
    assert.equal(prompt.includes('命令只在沙盒內執行'), mode === 'workspace-write');
    assert.equal(prompt.includes('不能連網（含本機服務）或改登錄檔'), mode === 'workspace-write');
    assert.equal(prompt.includes('不保證會被自動取消'), mode !== 'read-only');
    assert.equal(prompt.includes('不可宣稱稍後會自動接續'), mode !== 'read-only');
    assert.match(prompt, /\.gsheet 只是連結/);
    assert.match(prompt, /先讀 metadata，再讀所需範圍/);
    assert.match(prompt, /不繞過拒絕、不把未查到當成零/);
    assert.match(prompt, /<DELEGATED_TASK>\nbounded task\n<\/DELEGATED_TASK>/);
  }
});
const modelList = ['low', 'medium', 'high'].map(e => `gemini-3.8-flash-${e}\tFlash`).join('\n');
const success = response => JSON.stringify({event: 'result', result: {status: 'SUCCESS', response}}) + '\n';
function fakeSpawn(answer = success('done'), models = modelList) {
  const calls = [],
    children = [];
  const spawnImpl = (exe, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, {pid: 43210 + calls.length, stdout: new PassThrough(), stderr: new PassThrough()});
    if (options.stdio[0] === 'pipe') child.stdin = new PassThrough();
    calls.push({exe, args, options});
    children.push(child);
    queueMicrotask(() => {
      if (args[0] === 'models') {
        child.stdout.write(models);
        child.emit('close', 0);
      } else if (answer !== null) {
        child.stdout.write(answer);
        child.emit('close', 0);
      }
    });
    return child;
  };
  return {spawnImpl, calls, children};
}
const make = (fake, options = {}) =>
  createGeminiWorker({
    root,
    workspace,
    accessMode: 'read-only',
    env: {
      LOCALAPPDATA: path.join(root, 'original-local'),
      Path: 'fake-path',
      SystemRoot: 'C:/Windows',
      OPENAI_API_KEY: 'do-not-forward',
      NODE_OPTIONS: 'do-not-forward'
    },
    spawnImpl: fake.spawnImpl,
    gitStatus: async () => null,
    ...options
  });

const nativeResult = (response, num_turns, conversation_id = 'same-native-conversation') =>
  JSON.stringify({event: 'result', result: {status: 'SUCCESS', response, conversation_id, num_turns}}) + '\n';

test(
  'Gemini sends a parent answer through the original print process and completes from its next result',
  {timeout: 3000},
  async () => {
    const fake = fakeSpawn(null);
    let started, asked, reply;
    const ready = new Promise(resolve => (started = resolve));
    const question = new Promise(resolve => (asked = resolve));
    const response = new Promise(resolve => (reply = resolve));
    const run = make(fake).run({
      task: 'bounded task',
      effort: 'low',
      onStart: started,
      askParent: text => {
        asked(text);
        return response;
      }
    });
    await ready;
    const child = fake.children.at(-1);
    const launches = fake.calls.filter(call => call.args[0] === '-p');
    assert.deepEqual(launches[0].args.slice(0, 4), ['-p', '', '--input-format', 'stream-json']);
    const task = JSON.parse(child.stdin.read().toString());
    assert.equal(task.event, 'user');
    assert.match(task.message.content, /k_worker_question/);
    assert.match(task.message.content, /<DELEGATED_TASK>\nbounded task/);
    const first = nativeResult('{"k_worker_question":"  文件是哪一份？  "}', 1);
    child.stdout.write(first);
    assert.equal(await question, '文件是哪一份？');
    assert.equal(child.stdin.read(), null);
    assert.equal(child.stdin.writableEnded, false);
    const answerSent = new Promise(resolve => child.stdin.once('data', chunk => resolve(JSON.parse(chunk.toString()))));
    reply(' 檔案 A ');
    assert.equal(
      (await answerSent).message.content,
      '以下是主代理對剛才問題的答覆。沿用原任務和既定權限，據此接續工作。\n{"answer":"檔案 A"}'
    );
    child.stdout.write(first); // Duplicate result cannot settle or prompt again.
    assert.equal(child.stdin.writableEnded, false);
    child.stdout.write(nativeResult('已核對檔案 A。還有疑問？', 2));
    assert.equal(child.stdin.writableEnded, true);
    child.emit('close', 0);
    const result = await run;
    assert.equal(result.status, 'completed');
    assert.equal(result.output, '已核對檔案 A。還有疑問？');
    assert.equal(fake.calls.filter(call => call.args[0] === '-p').length, 1);
  }
);

test('Gemini refreshes private rules and prepends an update when answering in the same print process', {timeout: 5000}, async () => {
  const privateRoot = await mkdtemp(path.join(scratchBase, 'gemini-reply-'));
  const rules = globalRulesPath(privateRoot);
  const fake = fakeSpawn(null);
  const started = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const run = make(fake, {root: privateRoot}).run({
    task: '合成任務',
    effort: 'low',
    onStart: started.resolve,
    askParent: text => {
      asked.resolve(text);
      return reply.promise;
    }
  });

  await started.promise;
  const child = fake.children.at(-1);
  const runHome = fake.calls.at(-1).options.env.USERPROFILE;
  const reference = path.join(runHome, '.gemini/config/rules/k-global-rules.md');
  try {
    await assert.rejects(readFile(reference), {code: 'ENOENT'});
    child.stdin.read();
    child.stdout.write(nativeResult('{"k_worker_question":"請提供下一步"}', 1));
    assert.equal(await asked.promise, '請提供下一步');
    await mkdir(path.dirname(rules), {recursive: true});
    await writeFile(rules, '- 合成續答規則');
    const sent = new Promise(resolve => child.stdin.once('data', chunk => resolve(JSON.parse(chunk.toString()))));
    reply.resolve('照原任務繼續');

    const {content} = (await sent).message;
    const version = readGlobalRules(privateRoot).version;
    assert.ok(content.startsWith(`K 跨模型全域工作規則已更新至版本 ${version}`));
    assert.ok(content.includes(rules));
    assert.match(content, /\n\n以下是主代理對剛才問題的答覆。[^\n]*\n\{"answer":"照原任務繼續"\}$/u);
    assert.doesNotMatch(content, /合成續答規則/);
    const saved = await readFile(reference, 'utf8');
    assert.ok(saved.includes(`@[K 跨模型全域工作規則](${rules})`));
    assert.ok(saved.includes(version));
    child.stdout.write(nativeResult('已續行', 2));
    child.emit('close', 0);
    assert.equal((await run).output, '已續行');
    assert.equal(fake.calls.filter(call => call.args[0] === '-p').length, 1);
  } finally {
    child.emit('close', 0);
    reply.resolve('測試結束');
    await run.catch(() => {});
  }
});

test(
  'Gemini cancellation kills the original process without delivering a late parent answer',
  {timeout: 3000},
  async () => {
    const fake = fakeSpawn(null),
      abort = new AbortController(),
      kills = [];
    let started, asked, reply;
    const ready = new Promise(resolve => (started = resolve));
    const question = new Promise(resolve => (asked = resolve));
    const response = new Promise(resolve => (reply = resolve));
    const run = make(fake, {
      killTree: async pid => {
        kills.push(pid);
        fake.children.at(-1).emit('close', 1);
      }
    }).run({
      task: 'bounded task',
      effort: 'low',
      signal: abort.signal,
      onStart: started,
      askParent: text => {
        asked(text);
        return response;
      }
    });
    await ready;
    const child = fake.children.at(-1);
    child.stdin.read();
    child.stdout.write(nativeResult('{"k_worker_question":"需等決定"}', 1));
    await question;
    abort.abort();
    reply('不應送出的答覆');
    assert.equal((await run).status, 'cancelled');
    assert.deepEqual(kills, [child.pid]);
    assert.equal(child.stdin.read(), null);
  }
);

test('Gemini exiting while waiting for an answer never completes from the question result', {timeout: 3000}, async () => {
  const fake = fakeSpawn(null);
  let started, asked, reply;
  const ready = new Promise(resolve => (started = resolve));
  const question = new Promise(resolve => (asked = resolve));
  const response = new Promise(resolve => (reply = resolve));
  const run = make(fake).run({
    task: 'bounded task',
    effort: 'low',
    onStart: started,
    askParent: text => {
      asked(text);
      return response;
    }
  });
  await ready;
  const child = fake.children.at(-1);
  child.stdin.read();
  child.stdout.write(nativeResult('{"k_worker_question":"需等決定"}', 1));
  await question;
  child.emit('close', 0);
  await assert.rejects(run, /無法確認主代理答覆已完成原生回合/);
  reply('遲到的答覆');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(child.stdin.read(), null);
});

test('native quota hint requests only a read before the process closes and cannot alter its outcome', async () => {
  const fake = fakeSpawn(null);
  let started, check;
  const ready = new Promise(r => (started = r)),
    hint = new Promise(r => (check = r));
  const run = make(fake).run({
    task: 'fake quota event',
    effort: 'low',
    onStart: () => started(),
    onQuotaHint: () => {
      check();
      throw Error('quota read failed');
    }
  });
  await ready;
  const child = fake.children.at(-1);
  let finished = false;
  run.then(() => (finished = true));
  child.stdout.write(
    JSON.stringify({event: 'result', result: {status: 'ERROR', error: {message: 'resource exhausted quota'}}}) + '\n'
  );
  await hint;
  await new Promise(r => setImmediate(r));
  assert.equal(finished, false);
  assert.equal(fake.calls.filter(c => c.args[0] === '-p').length, 1);
  child.emit('close', 1);
  const outcome = await run;
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.settled, true);
  assert.equal(outcome.quotaCheckNeeded, true);
});

test('all Gemini families and exact efforts dispatch from the native catalog without a Flash allowlist', async () => {
  for (const [model, effort] of [
    ['gemini-3.1-pro', 'low'],
    ['gemini-3.1-pro', 'high'],
    ['gemini-3.7-flash', 'medium'],
    ['gemini-future', 'native-effort'],
    ['antigravity:claude-sonnet-4-6', null],
    ['antigravity:claude-opus-4-6-thinking', null],
    ['antigravity:gpt-oss-120b', 'medium']
  ]) {
    const native = model.replace(/^antigravity:/u, '') + (effort === null ? '' : `-${effort}`),
      fake = fakeSpawn(success('native family done'), native + '\tNative model');
    const result = await make(fake).run({task: 'bounded fake task', model, effort});
    assert.equal(result.status, 'completed');
    const args = fake.calls.find(call => call.args[0] === '-p').args;
    assert.equal(args[args.indexOf('--model') + 1], native);
    assert.equal(
      args[args.indexOf('-p') + 1].includes(GEMINI_MEDIA_GUIDANCE),
      ['gemini-3.1-pro', 'gemini-3.7-flash'].includes(model)
    );
  }
  const fake = fakeSpawn(success('must not run'), 'gemini-3.1-pro-low\tPro\ngemini-3.1-pro-high\tPro');
  await assert.rejects(
    make(fake).run({task: 'bounded fake task', model: 'gemini-3.1-pro', effort: 'medium'}),
    /目前不可用/
  );
  assert.equal(
    fake.calls.some(call => call.args[0] === '-p'),
    false
  );
});

test('Antigravity worker rejects a missing native model without inference or fallback', async () => {
  const fake = fakeSpawn(success('must not run'));
  await assert.rejects(
    make(fake).run({task: 'fake', model: 'antigravity:claude-sonnet-4-6', effort: null}),
    /目前不可用/
  );
  assert.equal(
    fake.calls.some(c => c.args[0] === '-p'),
    false
  );
});

test('Antigravity workers reject noncanonical Gemini aliases before querying or inference', async () => {
  const fake = fakeSpawn(success('must not run'));
  await assert.rejects(
    make(fake).run({task: 'fake', model: 'antigravity:gemini-3.8-flash', effort: 'high'}),
    /須指定原生模型/
  );
  assert.equal(fake.calls.length, 0);
});

function browserFixture({server = true, closeError = false} = {}) {
  const sessions = [];
  const browserSession = () => {
    const session = {
      closed: 0,
      input: null,
      async config(input) {
        this.input = input;
        return server
          ? {
              url: `http://127.0.0.1:45678/${input.conversationId}`,
              http_headers: {Authorization: `Bearer fake-${input.conversationId}`}
            }
          : null;
      },
      async close() {
        this.closed++;
        if (closeError) throw Error('fixture close failed');
      }
    };
    sessions.push(session);
    return session;
  };
  return {sessions, browserSession};
}

const mcpConfigPath = home => path.join(home, '.gemini/config/mcp_config.json');

test('Flash browser is task-owned: parallel runs use distinct homes and only their AI endpoint', async () => {
  const browser = browserFixture(),
    fake = fakeSpawn();
  const configsAtLaunch = new Map();
  const worker = make(fake, {
    accessMode: 'workspace-write',
    browserSession: browser.browserSession,
    spawnImpl(exe, args, options) {
      if (args[0] === '-p') {
        const {HOME: home} = options.env;
        configsAtLaunch.set(home, JSON.parse(readFileSync(mcpConfigPath(home), 'utf8')));
      }
      return fake.spawnImpl(exe, args, options);
    }
  });
  const results = await Promise.all(['one', 'two'].map(task => worker.run({task, effort: 'low'})));
  assert.ok(results.every(r => r.status === 'completed'));
  const launches = fake.calls.filter(c => c.args[0] === '-p');
  assert.equal(launches.length, 2);
  assert.notEqual(launches[0].options.env.HOME, launches[1].options.env.HOME);
  for (const launch of launches) {
    const home = launch.options.env.HOME,
      id = `flash-${path.basename(home)}`;
    assert.deepEqual(configsAtLaunch.get(home), {
      mcpServers: {
        k_browser: {serverUrl: `http://127.0.0.1:45678/${id}`, headers: {Authorization: `Bearer fake-${id}`}}
      }
    });
    await assert.rejects(readFile(mcpConfigPath(home)), {code: 'ENOENT'});
    const settings = JSON.parse(await readFile(path.join(home, '.gemini/antigravity-cli/settings.json')));
    assert.ok(settings.permissions.allow.includes('mcp(k_browser/*)'));
    assert.ok(!settings.permissions.deny.includes('mcp(*)'));
    // Commands are allowed only inside the native sandbox; leaving it is never preapproved.
    assert.ok(settings.permissions.allow.includes('command(*)'));
    assert.ok(!settings.permissions.allow.some(rule => rule.startsWith('unsandboxed')));
    assert.ok(launch.args.includes('--sandbox'));
    assert.equal(launch.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(browser.sessions.find(s => s.input.conversationId === id).closed, 1);
  }
  assert.deepEqual(JSON.parse(await readFile(mcpConfigPath(worker.home))), {
    mcpServers: {}
  });
});

test('Flash read-only never opens a browser; no configured helper still permits ordinary work', async () => {
  const readonly = make(fakeSpawn(), {
    browserSession: () => {
      throw Error('must not open');
    }
  });
  assert.equal((await readonly.run({task: 'read', effort: 'low'})).status, 'completed');
  const fake = fakeSpawn(),
    browser = browserFixture({server: false});
  assert.equal(
    (
      await make(fake, {accessMode: 'workspace-write', browserSession: browser.browserSession}).run({
        task: 'text',
        effort: 'low'
      })
    ).status,
    'completed'
  );
  const home = fake.calls.find(c => c.args[0] === '-p').options.env.HOME;
  await assert.rejects(readFile(mcpConfigPath(home)), {code: 'ENOENT'});
  assert.ok(
    JSON.parse(await readFile(path.join(home, '.gemini/antigravity-cli/settings.json'))).permissions.deny.includes(
      'mcp(*)'
    )
  );
  assert.equal(browser.sessions[0].closed, 1);
});

test('Gemini removes settled run MCP headers, preserves logs and leaves unconfirmed runs intact', async () => {
  const privateRoot = await mkdtemp(path.join(scratchBase, 'gemini-mcp-cleanup-'));
  const headers = {Authorization: 'Bearer synthetic-fixture-only'};
  const binding = path.join(privateRoot, '.runtime/gemini-mcp.json');
  await mkdir(path.dirname(binding), {recursive: true});
  await writeFile(binding, JSON.stringify([{
    workspace,
    mcpServers: {fixture: {serverUrl: 'http://127.0.0.1:1/fixture', headers}},
    allowReadOnly: ['mcp(fixture/read)']
  }]));

  const fake = fakeSpawn(null), launches = [];
  const logText = 'fixture native log\n';
  const worker = make(fake, {
    root: privateRoot,
    spawnImpl(exe, args, options) {
      if (args[0] !== '-p') return fake.spawnImpl(exe, args, options);
      const {HOME: home} = options.env;
      const config = mcpConfigPath(home);
      const initialHeaders = JSON.parse(readFileSync(config, 'utf8')).mcpServers.fixture.headers;
      const log = args[args.indexOf('--log-file') + 1];
      writeFileSync(log, logText);
      launches.push({home, config, initialHeaders, log});
      const child = fake.spawnImpl(exe, args, options);
      if (launches.length <= 2)
        queueMicrotask(() => {
          child.stdout.write(success('done'));
          child.emit('close', 0);
        });
      return child;
    },
    async killTree(pid) {
      fake.children.find(child => child.pid === pid).emit('close', 1);
      throw Error('fixture tree stop unconfirmed');
    }
  });

  for (const task of ['first', 'second']) {
    const result = await worker.run({task, effort: 'low'});
    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'done');
  }
  const stop = new AbortController();
  const unresolved = await worker.run({task: 'unconfirmed', effort: 'low', signal: stop.signal, onStart: () => stop.abort()});
  assert.equal(unresolved.status, 'unresolved');
  assert.equal(unresolved.settled, false);
  assert.equal(new Set(launches.map(launch => launch.home)).size, 3);
  for (const {home, initialHeaders, log} of launches) {
    assert.deepEqual(initialHeaders, headers);
    assert.equal(path.dirname(home), path.join(worker.home, 'runs'));
    assert.equal(path.dirname(log), home);
    assert.equal(await readFile(log, 'utf8'), logText);
  }
  for (const {config} of launches.slice(0, 2)) await assert.rejects(readFile(config), {code: 'ENOENT'});
  const retained = JSON.parse(await readFile(launches[2].config, 'utf8'));
  assert.deepEqual(retained.mcpServers.fixture.headers, headers);
});

for (const [stage, cleanupFails, browserCloseFails] of [
  ['writeFile', false, false],
  ['sync', false, false],
  ['rename', false, false],
  ['rename', true, false],
  ['rename', true, true]
]) {
  const outcome = cleanupFails
    ? (browserCloseFails ? 'reports both cleanup failures' : 'reports failed temporary cleanup')
    : 'removes its temporary config';
  test(`Gemini reports MCP ${stage} failure and ${outcome}`, async t => {
    const privateRoot = await mkdtemp(path.join(scratchBase, 'gemini-mcp-write-'));
    const fake = fakeSpawn(), browser = browserFixture({closeError: browserCloseFails});
    const worker = make(fake, {root: privateRoot, accessMode: 'workspace-write', browserSession: browser.browserSession});
    const runs = path.join(worker.home, 'runs') + path.sep;
    const ioError = Object.assign(Error(`fixture ${stage} failed`), {code: 'EIO'});
    const cleanupError = Object.assign(Error('fixture temporary file is locked'), {code: 'EPERM'});
    let temporary, temporaryConfig;
    const {open, rename, rm} = fs;
    const mocks = [
      t.mock.method(fs, 'open', async (file, ...args) => {
        const handle = await open(file, ...args);
        if (file.startsWith(runs) && path.basename(file).startsWith('mcp_config.json.')) {
          temporary = file;
          if (stage !== 'rename') {
            const write = handle[stage].bind(handle);
            handle[stage] = async (...args) => {
              await write(...args);
              throw ioError;
            };
          }
        }
        return handle;
      }),
      t.mock.method(fs, 'rename', async (file, target) => {
        if (stage === 'rename' && file === temporary) throw ioError;
        return rename(file, target);
      }),
      t.mock.method(fs, 'rm', async (file, options) => {
        if (file === temporary) {
          temporaryConfig = JSON.parse(await readFile(file, 'utf8'));
          if (cleanupFails) throw cleanupError;
        }
        return rm(file, options);
      })
    ];
    syncBuiltinESMExports();
    t.after(async () => {
      for (const mock of mocks) mock.mock.restore();
      syncBuiltinESMExports();
      if (temporary) await rm(temporary, {force: true});
    });
    await assert.rejects(worker.run({task: 'fixture', effort: 'low'}), error => {
      if (!cleanupFails) return error === ioError;
      const cleanupDiagnostic = /fixture rename failed.*暫存檔清理失敗.*EPERM.*temporary file is locked/u;
      if (browserCloseFails) {
        assert.equal(error.failureKind, 'cleanup-unconfirmed');
        assert.match(error.message, /fixture close failed/);
        assert.match(error.nativeError, cleanupDiagnostic);
      } else {
        assert.deepEqual(error.errors, [ioError, cleanupError]);
        assert.match(error.message, cleanupDiagnostic);
      }
      return true;
    });
    assert.match(path.basename(temporary), /^mcp_config\.json\.[0-9a-f-]{36}\.tmp$/u);
    assert.deepEqual(temporaryConfig.mcpServers.k_browser.headers, {
      Authorization: `Bearer fake-${browser.sessions[0].input.conversationId}`
    });
    assert.deepEqual(await readdir(path.dirname(temporary)), cleanupFails ? [path.basename(temporary)] : []);
    assert.deepEqual(fake.calls.map(call => call.args[0]), ['models']);
    assert.equal(browser.sessions[0].closed, 1);
  });
}

for (const closeError of [false, true]) {
  const extraFailure = closeError ? ' alongside a browser close error' : '';
  test(`Gemini preserves MCP rename and target cleanup errors${extraFailure}`, async t => {
    const privateRoot = await mkdtemp(path.join(scratchBase, 'gemini-mcp-errors-'));
    const fake = fakeSpawn(), browser = browserFixture({closeError});
    const worker = make(fake, {root: privateRoot, accessMode: 'workspace-write', browserSession: browser.browserSession});
    const runs = path.join(worker.home, 'runs') + path.sep;
    const writeError = Object.assign(Error('fixture MCP rename failed'), {code: 'EIO'});
    const configCleanupError = Object.assign(Error('fixture MCP target is locked'), {code: 'EPERM'});
    const {rename, rm} = fs;
    let target;
    const mockedRename = t.mock.method(fs, 'rename', async (from, to) => {
      if (to.startsWith(runs) && path.basename(to) === 'mcp_config.json') {
        target = to;
        throw writeError;
      }
      return rename(from, to);
    });
    const mockedRemove = t.mock.method(fs, 'rm', async (file, options) => {
      if (file === target) throw configCleanupError;
      return rm(file, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      mockedRename.mock.restore();
      mockedRemove.mock.restore();
      syncBuiltinESMExports();
    });

    await assert.rejects(worker.run({task: 'fixture', effort: 'low'}), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors.slice(0, 2), [writeError, configCleanupError]);
      assert.equal(error.errors.length, closeError ? 3 : 2);
      assert.match(error.nativeError, /fixture MCP rename failed/u);
      assert.match(error.nativeError, /MCP 設定清理失敗.*EPERM.*fixture MCP target is locked/u);
      assert.equal(error.workerResult.acceptance, 'not-reviewed');
      if (closeError) {
        assert.equal(error.settled, false);
        assert.equal(error.failureKind, 'cleanup-unconfirmed');
        assert.equal(error.errors[2].message, 'fixture close failed');
        assert.match(error.nativeError, /fixture close failed/u);
      }
      return true;
    });
    assert.deepEqual(fake.calls.map(call => call.args[0]), ['models']);
    assert.equal(browser.sessions[0].closed, 1);
  });
}

test('Flash closes its browser after process cancellation, not another run or the main browser', async () => {
  const fake = fakeSpawn(null),
    browser = browserFixture(),
    signal = new AbortController();
  let started;
  const ready = new Promise(r => (started = r));
  const worker = make(fake, {
    accessMode: 'workspace-write',
    browserSession: browser.browserSession,
    killTree: async pid => fake.children.find(c => c.pid === pid).emit('close', 1)
  });
  const result = worker.run({task: 'cancel', effort: 'low', signal: signal.signal, onStart: () => started()});
  await ready;
  assert.equal(browser.sessions[0].closed, 0);
  signal.abort();
  assert.equal((await result).status, 'cancelled');
  assert.equal(browser.sessions[0].closed, 1);
});

test('Flash does not claim settled if its browser cannot close, and does not retry close', async () => {
  const browser = browserFixture({closeError: true});
  await assert.rejects(
    make(fakeSpawn(), {accessMode: 'workspace-write', browserSession: browser.browserSession}).run({
      task: 'test',
      effort: 'low'
    }),
    error => error.settled === false && /不得重播/.test(error.message)
  );
  assert.equal(browser.sessions[0].closed, 1);
});

test('Flash model validation precedes browser creation; browser setup failure never starts a model turn', async () => {
  const fake = fakeSpawn(undefined, 'gemini-3.8-flash-high'),
    browser = browserFixture();
  await assert.rejects(
    make(fake, {accessMode: 'workspace-write', browserSession: browser.browserSession}).run({
      task: 'bad model',
      effort: 'low'
    }),
    /目前不可用/
  );
  assert.equal(browser.sessions.length, 0);
  let closed = 0;
  const setup = fakeSpawn();
  await assert.rejects(
    make(setup, {
      accessMode: 'workspace-write',
      browserSession: () => ({
        config: async () => {
          throw Error('setup failed');
        },
        close: async () => closed++
      })
    }).run({task: 'setup', effort: 'low'}),
    /setup failed/
  );
  assert.equal(closed, 1);
  assert.equal(
    setup.calls.some(c => c.args[0] === '-p'),
    false
  );
});

test('Gemini profile hashes canonical workspace and access mode; settings keep each mode separate', () => {
  const p = geminiProfile(workspace, 'read-only');
  assert.match(p, /^[a-f0-9]{16}$/);
  assert.equal(p, geminiProfile(workspace + path.sep, 'read-only'));
  assert.notEqual(p, geminiProfile(workspace, 'danger-full-access'));
  assert.notEqual(p, geminiProfile(root, 'read-only'));
  if (process.platform === 'win32') assert.equal(p, geminiProfile(workspace.toUpperCase(), 'read-only'));
  // Default mode + deny: strict would turn reads into headless Ask and ignores allow.
  assert.deepEqual(geminiSettings(workspace, 'read-only'), {
    permissions: {allow: ['read_url(*)'], deny: ['write_file(*)', 'command(*)', 'mcp(*)'], ask: []}
  });
  // Native-path allow (drive-stripped did not match live); %TEMP% denied unless it holds the workspace.
  const temp = path.join(root, 'temp'),
    write = geminiSettings(workspace, 'workspace-write', [temp, temp, '']);
  assert.equal(write.toolPermission, undefined);
  // agy 1.5.3 ignores `unsandboxed` rules, so workspace-write allows commands and relies on
  // --sandbox (geminiAccessArgs); leaving the sandbox stays headless-denied.
  assert.deepEqual(write.permissions.allow, ['read_url(*)', `write_file(${path.resolve(workspace)})`, 'command(*)']);
  assert.deepEqual(write.permissions.deny, ['mcp(*)', `write_file(${path.resolve(temp)})`]);
  assert.deepEqual(geminiSettings(workspace, 'workspace-write', [root]).permissions.deny, ['mcp(*)']);
  assert.deepEqual(geminiAccessArgs('workspace-write'), ['--sandbox']);
  assert.deepEqual(geminiAccessArgs('read-only'), []);
  assert.deepEqual(geminiAccessArgs('danger-full-access'), ['--dangerously-skip-permissions']);
  // Extra writable files and the k_luna gateway only open what they name.
  const shared = path.join(root, 'shared', 'learned-rules.md'),
    extended = geminiSettings(
      workspace,
      'workspace-write',
      [],
      null,
      null,
      {allow: []},
      {writable: [shared], gateway: true}
    );
  assert.deepEqual(extended.permissions.allow, [
    'read_url(*)',
    `write_file(${path.resolve(workspace)})`,
    `write_file(${shared})`,
    'command(*)',
    'mcp(k_luna/*)'
  ]);
  assert.deepEqual(extended.permissions.deny, []);
  const readOnlyGateway = geminiSettings(
    workspace,
    'read-only',
    [],
    null,
    null,
    {allow: []},
    {writable: [shared], gateway: true}
  );
  assert.deepEqual(readOnlyGateway.permissions, {
    allow: ['read_url(*)', 'mcp(k_luna/*)'],
    deny: ['write_file(*)', 'command(*)'],
    ask: []
  });
  assert.deepEqual(geminiSettings(workspace, 'danger-full-access').permissions, {
    allow: ['read_url(*)'],
    deny: ['mcp(*)'],
    ask: []
  });
  assert.throws(() => geminiProfile('relative', 'read-only'));
  assert.throws(() => geminiSettings(workspace, 'unknown'));
});
test('Gemini environment forwards only OS basics and the private home; removes every credential and K variable', () => {
  const source = Object.fromEntries(
    [
      'SystemRoot',
      'WINDIR',
      'TEMP',
      'TMP',
      'Path',
      'PathExt',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'K_MCP_TOKEN',
      'MCP_SERVER',
      'APPDATA',
      'LOCALAPPDATA',
      'NODE_OPTIONS',
      'USERPROFILE',
      'HOME'
    ].map(k => [k, 'private'])
  );
  source.AGY_CLI_DISABLE_AUTO_UPDATE = 'false';
  assert.deepEqual(geminiEnvironment(source, 'k-home'), {
    SystemRoot: 'private',
    WINDIR: 'private',
    TEMP: 'private',
    TMP: 'private',
    Path: 'private',
    PathExt: 'private',
    USERPROFILE: 'k-home',
    HOME: 'k-home',
    // The sandbox needs LOCALAPPDATA; it points inside the private home, never the caller's value.
    LOCALAPPDATA: path.join('k-home', 'AppData', 'Local'),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
  });
  assert.equal(source.AGY_CLI_DISABLE_AUTO_UPDATE, 'false'); // K child only; never alter the caller/global environment.
});
test(
  'Windows Gemini environment preserves real command streams, files and failure status through PowerShell',
  {skip: process.platform !== 'win32'},
  async () => {
    const directory = path.join(root, 'command 中文 space');
    await mkdir(directory, {recursive: true});
    const script = path.join(directory, 'probe.mjs'),
      target = path.join(directory, 'result.txt');
    await writeFile(
      script,
      "import {writeFileSync} from 'node:fs';console.log('K_STDOUT');console.error('K_STDERR');writeFileSync(process.argv[2],'中文','utf8');process.exit(7);\n"
    );
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    const command = `& ${quote(process.execPath)} ${quote(script)} ${quote(target)}; exit $LASTEXITCODE`;
    const result = await geminiProcess(
      path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {cwd: directory, env: geminiEnvironment(process.env, path.join(root, 'command-home')), timeoutMs: 30000}
    );
    assert.equal(result.code, 7);
    assert.match(result.stdout, /K_STDOUT/);
    assert.match(result.stderr, /K_STDERR/);
    assert.equal(await readFile(target, 'utf8'), '中文');
    assert.equal(result.cleanupError, undefined);
  }
);
for (const effort of ['low', 'medium', 'high'])
  test(`Gemini ${effort} resolves executable before overrides, caches catalog, isolates settings/logs and closes stdin`, async () => {
    const fake = fakeSpawn(),
      worker = make(fake);
    const result = await worker.run({task: 'bounded', effort});
    assert.equal(result.status, 'completed');
    assert.equal(result.acceptance, 'not-reviewed');
    assert.deepEqual(result.outputFiles, []);
    assert.match(result.outputFilesNote, /無法取得/);
    const launch = fake.calls[1];
    assert.equal(launch.exe, path.resolve(root, 'original-local', 'agy/bin/agy.exe'));
    assert.equal(launch.options.cwd, workspace);
    assert.equal(launch.options.shell, false);
    assert.equal(launch.options.windowsHide, true);
    assert.equal(launch.options.stdio[0], 'ignore');
    assert.equal(launch.args[launch.args.indexOf('--model') + 1], `gemini-3.8-flash-${effort}`);
    assert.equal(launch.args[launch.args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(launch.args[launch.args.indexOf('--print-timeout') + 1], '0s');
    assert.equal(launch.args.includes('--dangerously-skip-permissions'), false);
    assert.equal(launch.args.includes('--sandbox'), false);
    assert.match(launch.args[1], /主代理可在本人已授權且核心允許的範圍內交付工作/);
    assert.match(launch.args[1], /不得再委派子代理/);
    assert.ok(launch.args[1].includes(WORKER_SERVICE_RULE));
    assert.doesNotMatch(launch.args[1], /啟動背景服務/);
    assert.match(launch.args[1], /不得寫檔或執行終端機指令/);
    assert.match(launch.args[1], /<DELEGATED_TASK>\nbounded\n<\/DELEGATED_TASK>/);
    assert.equal(launch.args[1], geminiInstruction('bounded', 'read-only'));
    const runHome = launch.options.env.USERPROFILE;
    assert.equal(fake.calls[0].options.env.HOME, worker.home);
    assert.equal(path.dirname(runHome), path.join(worker.home, 'runs'));
    assert.equal(launch.options.env.HOME, runHome);
    assert.equal(launch.options.env.LOCALAPPDATA, path.join(runHome, 'AppData', 'Local'));
    assert.equal(path.dirname(launch.args[launch.args.indexOf('--log-file') + 1]), runHome);
    assert.equal(launch.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.deepEqual(
      JSON.parse(await readFile(path.join(runHome, '.gemini/antigravity-cli/settings.json'))),
      geminiSettings(workspace, 'read-only')
    );
    await worker.run({task: 'different', effort});
    assert.equal(fake.calls.filter(c => c.args[0] === 'models').length, 1);
  });
test('Gemini danger mode alone passes skip; workspace-write runs sandboxed without skip under its own settings', async () => {
  const fake = fakeSpawn(),
    result = await make(fake, {accessMode: 'danger-full-access', executable: path.join(root, 'agy.exe')}).run({
      task: 'fake',
      effort: 'low'
    });
  assert.equal(result.status, 'completed');
  assert.ok(fake.calls[1].args.includes('--dangerously-skip-permissions'));
  assert.equal(fake.calls[1].args.includes('--sandbox'), false);
  assert.doesNotMatch(fake.calls[1].args[1], /不得寫檔或執行終端機指令|命令只在沙盒內執行/);
  assert.equal(fake.calls[1].args[1], geminiInstruction('fake', 'danger-full-access'));
  assert.match(fake.calls[1].args[1], /工作區是起始目錄/);
  const write = fakeSpawn(),
    worker = make(write, {accessMode: 'workspace-write'});
  assert.equal((await worker.run({task: 'fake', effort: 'low'})).status, 'completed');
  assert.equal(write.calls[1].args.includes('--dangerously-skip-permissions'), false);
  assert.ok(write.calls[1].args.includes('--sandbox'));
  assert.match(write.calls[1].args[1], /只能寫入指定工作區/);
  assert.equal(write.calls[1].args[1], geminiInstruction('fake', 'workspace-write'));
  assert.deepEqual(
    JSON.parse(await readFile(path.join(write.calls[1].options.env.HOME, '.gemini/antigravity-cli/settings.json'))),
    geminiSettings(workspace, 'workspace-write')
  );
});
test('Gemini rejects absent native model and invalid effort without a model turn or substitute', async () => {
  const fake = fakeSpawn(undefined, 'gemini-3.8-flash-high\tFlash');
  await assert.rejects(make(fake).run({task: 'fake', effort: 'low'}), /目前不可用/);
  assert.equal(fake.calls.length, 1);
  for (const effort of ['auto', 'ultra', undefined])
    await assert.rejects(make(fake).run({task: 'fake', effort}), /原生模型與推理程度|目前不可用/);
});
test('NDJSON handles UTF-8 chunks, last result, bounded unique denied tools and unrelated tool errors', () => {
  const parser = geminiStream();
  const events = [];
  for (let i = 0; i < 25; i++)
    events.push({
      event: 'step_update',
      step_update: {
        state: 'ERROR',
        tool_info: {
          name: 'write_to_file',
          parameters: {TargetFile: `file-${i}`},
          error: {message: 'Permission denied for write_file(file). Matches user-configured deny rule.'}
        }
      }
    });
  events.push(events[0]);
  events.push({
    event: 'step_update',
    step_update: {tool_info: {name: 'view_file', error: {message: 'File not found'}}}
  });
  const buffer = Buffer.from(
    'invalid\n' + success('old') + events.map(e => JSON.stringify(e)).join('\n') + '\n' + success('完成 😀').trim()
  );
  for (let i = 0; i < buffer.length; i += 7) parser.write(buffer.subarray(i, i + 7));
  const parsed = parser.end(),
    outcome = geminiOutcome(parsed, {code: 0});
  assert.equal(parsed.result.response, '完成 😀');
  assert.equal(parsed.deniedTools.length, 20);
  assert.equal(parsed.toolErrors.length, 20);
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(outcome.deniedTools[0], {tool: 'write_to_file', target: 'file-0'});
  const second = geminiStream();
  second.write(
    Buffer.from(
      JSON.stringify({
        event: 'step_update',
        step_update: {tool_info: {name: 'view_file', error: {message: 'File not found'}}}
      })
    )
  );
  assert.deepEqual(second.end().deniedTools, []);
});
for (const [name, parsed, processResult, pattern] of [
  ['nonzero', {status: 'SUCCESS', response: 'done'}, {code: 1}, /退出碼/],
  ['result failure', {status: 'ERROR', error: {message: 'failure'}}, {code: 0}, /failure/],
  ['not logged in', {status: 'ERROR', error: 'authentication required'}, {code: 0}, /未登入/],
  ['quota', {status: 'ERROR', error: 'RESOURCE_EXHAUSTED quota'}, {code: 0}, /額度/],
  ['headless empty', {status: 'SUCCESS', response: ''}, {code: 0, stderr: 'jetski: no output produced'}, /no output/],
  ['missing result', undefined, {code: 0}, /missing/],
  ['empty success', {status: 'SUCCESS', response: ''}, {code: 0}, /no output/]
])
  test(`Gemini outcome marks ${name} failed`, () => {
    const r = geminiOutcome({result: parsed}, processResult);
    assert.equal(r.status, 'failed');
    assert.match(r.error, pattern);
  });

test('a standalone native quota notice fails without changing account state or hiding its original response', async () => {
  const warning = '\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h1m12s.\n';
  const result = {status: 'SUCCESS', response: warning};
  const outcome = geminiOutcome({result}, {code: 0});
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.failureKind, 'quota-notice');
  assert.equal(outcome.output, warning);
  assert.match(outcome.error, /額度.*4 小時 1 分 12 秒/);
  assert.equal(outcome.quotaCheckNeeded, undefined);
  const plain = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits.';
  const withoutReset = geminiOutcome({result: {...result, response: plain}}, {code: 0, stderr: 'quota'});
  assert.equal(withoutReset.failureKind, 'quota-notice');
  assert.equal(withoutReset.output, plain);
  assert.equal(withoutReset.quotaCheckNeeded, undefined);

  for (const quoted of ['範例：' + warning, warning + '引用結束', '"' + warning.trim() + '"']) {
    const quotedOutcome = geminiOutcome({result: {...result, response: quoted}}, {code: 0});
    assert.equal(quotedOutcome.status, 'completed');
    assert.equal(quotedOutcome.output, quoted);
  }

  const cancelled = geminiOutcome({result}, {code: 1, reason: 'cancelled'});
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.failureKind, 'cancelled');
  assert.equal(cancelled.output, warning);
  const denied = geminiOutcome({result, deniedTools: [{tool: 'read_file', target: 'a.txt'}]}, {code: 0});
  assert.equal(denied.failureKind, 'permission-denied');
  assert.match(denied.error, /存取被拒絕/);
  const refusal = geminiOutcome({result: {...result, status: 'ERROR', error: 'refused'}}, {code: 0});
  assert.equal(refusal.failureKind, 'native-result-error');
  assert.equal(refusal.error, 'refused');

  const fake = fakeSpawn(success(warning));
  let quotaHints = 0;
  const workerResult = await make(fake).run({task: 'notice fixture', effort: 'low', onQuotaHint: () => quotaHints++});
  assert.equal(workerResult.status, 'failed');
  assert.equal(workerResult.output, warning);
  assert.equal(workerResult.quotaCheckNeeded, undefined);
  assert.equal(quotaHints, 0);
  assert.equal(fake.calls.filter(call => call.args[0] === '-p').length, 1);
});

test('Gemini no-output reports evidenced denied targets, not an invented permission cause', () => {
  const result = {status: 'SUCCESS', response: ''};
  const native = {code: 0, stderr: 'jetski: no output produced'};
  const unknown = geminiOutcome({result}, native);
  assert.doesNotMatch(unknown.error, /無法核准/);
  assert.match(unknown.error, /未取得足以確認/);
  const deniedTools = [
    {tool: 'run_command', target: 'Get-ChildItem'},
    {tool: 'view_file', target: 'D:/outside/POLICY.md'}
  ];
  const denied = geminiOutcome({result, deniedTools}, native);
  assert.equal(denied.failureKind, 'permission-denied');
  assert.match(denied.error, /執行命令：Get-ChildItem/);
  assert.match(denied.error, /讀取檔案：D:\/outside\/POLICY.md/);
  assert.match(denied.error, /未重送或變更權限/);
  assert.equal(denied.nativeError, native.stderr);
  assert.equal(
    geminiOutcome({result: {...result, response: 'Recovered with allowed tools'}, deniedTools}, {code: 0}).status,
    'completed'
  );
});
for (const kind of ['timeout', 'cancel', 'stdout', 'stderr'])
  test(`Gemini ${kind} terminates whole tree and waits for kill completion`, async () => {
    const fake = fakeSpawn(null),
      controller = new AbortController();
    let release;
    const killed = new Promise(r => (release = r));
    const kills = [];
    const run = geminiProcess('agy', ['-p'], {
      cwd: workspace,
      env: {},
      spawnImpl: fake.spawnImpl,
      signal: controller.signal,
      timeoutMs: kind === 'timeout' ? 5 : 1000,
      maxStdout: 10,
      maxStderr: 10,
      killTree: async pid => {
        kills.push(pid);
        fake.children[0].emit('close', 1);
        await killed;
      }
    });
    if (kind === 'cancel') controller.abort();
    if (kind === 'stdout') fake.children[0].stdout.write('x'.repeat(11));
    if (kind === 'stderr') fake.children[0].stderr.write('x'.repeat(11));
    let settled = false;
    run.then(() => (settled = true));
    await new Promise(r => setTimeout(r, 15));
    assert.equal(settled, false);
    assert.deepEqual(kills, [43210]);
    release();
    const result = await run;
    assert.equal(
      result.reason,
      kind === 'cancel' ? 'cancelled' : kind === 'timeout' ? 'timeout' : `${kind} limit exceeded`
    );
  });
test('unconfirmed tree termination yields unresolved; pre-aborted signal spawns nothing', async () => {
  const fake = fakeSpawn(null),
    controller = new AbortController();
  const run = geminiProcess('agy', [], {
    cwd: workspace,
    env: {},
    spawnImpl: fake.spawnImpl,
    signal: controller.signal,
    killTree: async () => {
      fake.children[0].emit('close', 1);
      throw Error('kill failed');
    }
  });
  controller.abort();
  const result = geminiOutcome({}, await run);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.settled, false);
  const before = fake.calls.length;
  assert.equal(
    (await geminiProcess('agy', [], {spawnImpl: fake.spawnImpl, signal: controller.signal})).reason,
    'cancelled'
  );
  assert.equal(fake.calls.length, before);
});
test('git status diff keeps filenames, changed statuses and workspace boundaries; warns about attribution limits', () => {
  const result = geminiOutputFiles(
    new Map([['already.txt', ' M']]),
    new Map([
      ['already.txt', ' M'],
      ['space name.txt', '??'],
      ['deleted.txt', ' D'],
      ['../outside.txt', '??']
    ]),
    workspace
  );
  assert.deepEqual(result.outputFiles, ['space name.txt', 'deleted.txt']);
  assert.match(result.outputFilesNote, /dirty/);
  assert.deepEqual(geminiOutputFiles(null, null, workspace).outputFiles, []);
});
test('Windows tree termination uses only owned PID with taskkill /T /F and hidden bounded exec', async () => {
  const calls = [];
  await killGeminiTree(1234, {
    platform: 'win32',
    env: {SystemRoot: 'C:/Windows'},
    execImpl: async (...args) => calls.push(args)
  });
  assert.deepEqual(calls[0][1], ['/PID', '1234', '/T', '/F']);
  assert.equal(calls[0][2].windowsHide, true);
  assert.equal(calls[0][2].timeout, 10000);
  await assert.rejects(killGeminiTree(0), /無效/);
});
test('headless denied_actions can annotate a DONE tool without error, preserving its target', () => {
  const parser = geminiStream();
  parser.write(
    Buffer.from(
      JSON.stringify({
        event: 'step_update',
        step_update: {state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo fake'}}}
      }) + '\n'
    )
  );
  parser.write(
    Buffer.from(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'denied',
          denied_actions: [{action: 'command', display_name: 'RunCommand'}]
        }
      })
    )
  );
  assert.deepEqual(geminiOutcome(parser.end(), {code: 0}).deniedTools, [{tool: 'run_command', target: 'echo fake'}]);
});

test('native URL denial preserves the URL and is not duplicated by denied_actions', () => {
  const parser = geminiStream();
  parser.write(
    Buffer.from(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          state: 'ERROR',
          tool_info: {
            name: 'read_url_content',
            parameters: {Url: 'https://example.com/'},
            error: {
              message:
                'permission check failed for read_url "example.com": user denied permission for read_url(example.com)'
            }
          }
        }
      }) + '\n'
    )
  );
  parser.write(
    Buffer.from(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'denied',
          denied_actions: [{action: 'read_url', display_name: 'ReadUrlContent'}]
        }
      })
    )
  );
  assert.deepEqual(parser.end().deniedTools, [{tool: 'read_url_content', target: 'https://example.com/'}]);
});

test('permission declaration read failure is a tool error, not an authorization denial', () => {
  for (const message of [
    'error declaring permissions: failed to read file: The system cannot find the file specified',
    'permission check failed: cannot find file'
  ]) {
    const parser = geminiStream();
    parser.write(
      Buffer.from(
        JSON.stringify({event: 'step_update', step_update: {tool_info: {name: 'view_file', error: {message}}}})
      )
    );
    const result = parser.end();
    assert.equal(result.toolErrors[0].error, message);
    assert.deepEqual(result.deniedTools, []);
  }
  for (const message of [
    'Permission denied for read_file(x)',
    'user denied permission',
    'Matches user-configured deny rule',
    'auto-denied'
  ]) {
    const parser = geminiStream();
    parser.write(
      Buffer.from(
        JSON.stringify({event: 'step_update', step_update: {tool_info: {name: 'view_file', error: {message}}}})
      )
    );
    assert.equal(parser.end().deniedTools.length, 1);
  }
});
test('concurrent runs share a catalog, and cancelling one never cancels the other', async () => {
  const fake = fakeSpawn(),
    worker = make(fake),
    ac = new AbortController();
  const first = worker.run({task: 'first', effort: 'low', signal: ac.signal});
  const second = worker.run({task: 'second', effort: 'low'});
  ac.abort();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 'cancelled');
  assert.equal(b.status, 'completed');
  assert.equal(fake.calls.filter(c => c.args[0] === 'models').length, 1);
  assert.equal(fake.calls.filter(c => c.args[0] === '-p').length, 1);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(worker.home, '.gemini/antigravity-cli/settings.json'))),
    geminiSettings(workspace, 'read-only')
  );
});

test('parallel Gemini workers retain independent rule references across an interleaved missing read', {timeout: 5000}, async t => {
  const privateRoot = await mkdtemp(path.join(scratchBase, 'gemini-runs-'));
  const rules = globalRulesPath(privateRoot);
  const fake = fakeSpawn();
  const worker = make(fake, {root: privateRoot});
  await worker.models();

  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const rename = fs.rename;
  let firstWrite = true;
  const mocked = t.mock.method(fs, 'rename', async (from, to) => {
    if (firstWrite && path.basename(to) === 'k-common-memory.md') {
      firstWrite = false;
      // A has read both sources and has yet to remove its missing rule reference.
      paused.resolve();
      await resume.promise;
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();

  const first = worker.run({task: '工人 A', effort: 'low'});
  let second;
  const ruleIn = call => path.join(call.options.env.HOME, '.gemini/config/rules/k-global-rules.md');
  try {
    await paused.promise;
    await mkdir(path.dirname(rules), {recursive: true});
    await writeFile(rules, '- 合成並行規則');
    second = worker.run({task: '工人 B', effort: 'low'});
    assert.equal((await second).status, 'completed');
    const b = fake.calls.at(-1);
    assert.match(await readFile(ruleIn(b), 'utf8'), /@\[K 跨模型全域工作規則\]/);

    resume.resolve();
    assert.equal((await first).status, 'completed');
    const a = fake.calls.at(-1);
    assert.equal(path.dirname(a.options.env.HOME), path.join(worker.home, 'runs'));
    assert.equal(path.dirname(b.options.env.HOME), path.join(worker.home, 'runs'));
    assert.notEqual(a.options.env.HOME, b.options.env.HOME);
    assert.equal(fake.calls.filter(call => call.args[0] === 'models').length, 1);
    await assert.rejects(readFile(ruleIn(a)), {code: 'ENOENT'});
    assert.ok((await readFile(ruleIn(b), 'utf8')).includes(rules));
  } finally {
    resume.resolve();
    await Promise.allSettled([first, second]);
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

async function geminiBridge({
  parentId = randomUUID(),
  factory,
  onChange = () => {},
  hostFactory = () => {
    throw Error('Codex unavailable');
  },
  accessMode = 'read-only'
} = {}) {
  return createLunaBridge({
    root,
    workspace,
    parentId,
    executable: 'codex',
    hostFactory,
    geminiFactory: factory,
    onChange,
    accessMode
  });
}
const args = {requestId: 'flash', task: 'bounded', model: 'gemini-3.8-flash', effort: 'low'};
test('Gemini works when Codex init fails; concurrent requestId dedup, final persistence, deniedTools and notification', async () => {
  let runs = 0,
    finish;
  const gate = new Promise(r => (finish = r)),
    changes = [];
  const bridge = await geminiBridge({
    onChange: r => changes.push(r),
    factory: () => ({
      run: async o => {
        runs++;
        o.onStart(123);
        await gate;
        return {
          status: 'completed',
          settled: true,
          output: 'done',
          deniedTools: [{tool: 'write_to_file', target: 'outside'}],
          outputFiles: []
        };
      }
    })
  });
  const [a, b] = await Promise.all([bridge.start(args), bridge.start(args)]);
  assert.equal(a.provider, 'gemini');
  assert.equal(b.requestId, 'flash');
  assert.equal(runs, 1);
  await assert.rejects(bridge.start({...args, task: 'different'}), /不同 task/);
  await assert.rejects(bridge.start({...args, model: 'gpt-6-luna', effort: 'high'}), /Codex.*初始化失敗/);
  finish();
  const final = await bridge.wait({requestId: 'flash', timeoutMs: 2000});
  assert.equal(final.status, 'completed');
  assert.equal(final.acceptance, 'not-reviewed');
  assert.deepEqual((await lunaResult(final)).deniedTools, [{tool: 'write_to_file', target: 'outside'}]);
  const saved = JSON.parse(await readFile(path.join(root, '.runtime/luna-bridge', a.parentId, 'flash.json')));
  assert.equal(saved.status, 'completed');
  assert.ok(changes.some(r => r.settled));
  assert.equal((await bridge.start(args)).status, 'completed');
  assert.equal(runs, 1);
  await bridge.close();
});
test('restart turns persisted running Gemini into unresolved and never adopts PID or replays', async () => {
  const parentId = randomUUID();
  await mkdir(path.join(root, '.runtime/luna-bridge', parentId), {recursive: true});
  const file = path.join(root, '.runtime/luna-bridge', parentId, 'flash.json'),
    original = JSON.stringify({
      ...args,
      parentId,
      provider: 'gemini',
      workspace,
      status: 'running',
      pid: 2147483647,
      settled: false,
      acceptance: 'not-reviewed'
    });
  await writeFile(file, original);
  let runs = 0;
  const bridge = await geminiBridge({parentId, factory: () => ({run: async () => runs++})});
  const rows = await bridge.list(false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'unresolved');
  assert.equal(rows[0].executionUnowned, true);
  assert.equal(rows[0].settled, false);
  assert.equal(await readFile(file, 'utf8'), original, 'Listing does not rewrite historical evidence');
  assert.equal(
    (await lunaResult(rows[0])).executionUnowned,
    true,
    'Model-facing detail preserves the ownership distinction'
  );
  assert.equal((await bridge.inspect({requestId: 'flash'})).status, 'unresolved');
  assert.equal((await bridge.start(args)).status, 'unresolved');
  assert.equal(runs, 0);
  const beforeClose = await readFile(file, 'utf8');
  await bridge.close();
  assert.equal(
    await readFile(file, 'utf8'),
    beforeClose,
    'Closing the current bridge cannot settle or cancel historical work'
  );
  const saved = JSON.parse(beforeClose);
  assert.equal(saved.status, 'unresolved');
  assert.equal(saved.settled, false);
  assert.equal(runs, 0);
});
test('read-only worker listing stays parent-bound and does not mark owned Gemini runs historical', async () => {
  let finish;
  const bridge = await geminiBridge({
    factory: () => ({
      run: o =>
        new Promise(resolve => {
          o.onStart(123);
          finish = resolve;
        })
    })
  });
  const live = await bridge.start(args),
    otherParent = randomUUID(),
    otherDir = path.join(root, '.runtime/luna-bridge', otherParent);
  await mkdir(otherDir, {recursive: true});
  await writeFile(
    path.join(otherDir, 'foreign.json'),
    JSON.stringify({
      ...args,
      requestId: 'foreign',
      parentId: otherParent,
      provider: 'gemini',
      settled: false,
      status: 'running'
    })
  );
  const rows = await bridge.list(false);
  assert.deepEqual(
    rows.map(row => row.requestId),
    ['flash']
  );
  assert.equal(rows[0].parentId, live.parentId);
  assert.notEqual(rows[0].executionUnowned, true);
  assert.equal(rows[0].status, 'running');
  finish({status: 'completed', settled: true, output: 'done', outputFiles: []});
  await bridge.wait({requestId: 'flash', timeoutMs: 2000});
  await bridge.close();
});
test('Gemini bridge cancel aborts the owned run and persists cancellation before close', async () => {
  let aborted = false;
  const bridge = await geminiBridge({
    factory: () => ({
      run: o =>
        new Promise(r => {
          o.onStart(123);
          o.signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              r({status: 'cancelled', settled: true, output: ''});
            },
            {once: true}
          );
        })
    })
  });
  await bridge.start(args);
  assert.equal((await bridge.cancel({requestId: 'flash'})).status, 'cancelled');
  assert.equal(aborted, true);
  await bridge.close();
});
test('a current Gemini run whose stop is unconfirmed is not reclassified as historical to allow close', async () => {
  const bridge = await geminiBridge({
    factory: () => ({run: async () => ({status: 'unresolved', settled: false, error: 'current stop not confirmed'})})
  });
  await bridge.start(args);
  const result = await bridge.wait({requestId: 'flash', timeoutMs: 2000});
  assert.equal(result.status, 'unresolved');
  assert.equal(result.settled, false);
  assert.notEqual(result.executionUnowned, true);
  await assert.rejects(bridge.close(), /尚未確認停止/);
  assert.notEqual((await bridge.list(false))[0].executionUnowned, true);
});
test('cancel releases an unconfirmed Gemini stop only after its root process is gone, never replaying it', async () => {
  for (const rootAlive of [true, false]) {
    // A finished child gives a PID with no live process; this process is certainly alive.
    const pid = rootAlive ? process.pid : spawnSync(process.execPath, ['-e', '']).pid;
    let runs = 0;
    const bridge = await geminiBridge({
      factory: () => ({
        run: async o => {
          runs++;
          o.onStart(pid);
          return {status: 'unresolved', settled: false, error: 'agy stop not confirmed'};
        }
      })
    });
    await bridge.start(args);
    // A later, separate cancel: wait until the run has fully ended and no longer owns the process.
    while ((await bridge.inspect({requestId: 'flash'})).observation?.execution !== 'unconfirmed')
      await new Promise(resolve => setTimeout(resolve, 10));
    const result = await bridge.cancel({requestId: 'flash'});
    assert.equal(result.status, 'unresolved');
    assert.equal(result.settled, false);
    assert.equal(runs, 1);
    if (rootAlive) {
      assert.notEqual(result.executionUnowned, true);
      await assert.rejects(bridge.close(), /尚未確認停止/);
    } else {
      assert.equal(result.executionUnowned, true);
      assert.match(result.error, /主程序已確認結束/);
      await bridge.close();
    }
  }
});
test('Gemini init failure does not disable Codex; no fallback call', async () => {
  let turns = 0;
  const bridge = await geminiBridge({
    factory: () => {
      throw Error('Gemini unavailable');
    },
    hostFactory: () => ({
      notify() {},
      async close() {},
      async request(method) {
        if (method === 'account/read') return {account: {type: 'chatgpt'}};
        if (method === 'model/list')
          return {data: [{model: 'gpt-6-luna', supportedReasoningEfforts: [{reasoningEffort: 'high'}]}]};
        if (method === 'thread/start') return {thread: {id: 'native'}};
        if (method === 'turn/start') {
          turns++;
          return {turn: {id: 'turn'}};
        }
        if (method === 'thread/read')
          return {
            thread: {
              id: 'native',
              cwd: workspace,
              status: {type: 'idle'},
              turns: [{id: 'turn', status: 'completed', items: []}]
            }
          };
        if (method === 'thread/backgroundTerminals/list') return {data: []};
        return {};
      }
    })
  });
  await bridge.start(args);
  const failed = await bridge.wait({requestId: 'flash', timeoutMs: 2000});
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /Gemini unavailable/);
  assert.equal(turns, 0);
  await bridge.start({requestId: 'codex', task: 'bounded', model: 'gpt-6-luna', effort: 'high'});
  assert.equal(turns, 1);
  const file = path.join(root, '.runtime/luna-bridge', failed.parentId, 'codex.json');
  assert.equal(JSON.parse(await readFile(file)).provider, 'codex');
  await bridge.close();
});
test('Codex native agents config excludes Gemini even if the catalog advertises it', () => {
  assert.deepEqual(
    availableWorkerModels([{model: 'gpt-6-luna'}, {model: 'gemini-3.8-flash'}]).map(row => row.model),
    ['gpt-6-luna']
  );
  const models = [
    {model: 'gpt-6-luna', supportedReasoningEfforts: [{reasoningEffort: 'high'}]},
    {model: 'gemini-3.8-flash'}
  ];
  assert.equal(JSON.stringify(workerPolicyConfig(undefined, {models}).agents).includes('gemini'), false);
  assert.throws(() => workerPolicyConfig({model: 'gemini-3.8-flash', effort: 'low'}, {models}), /未自動換模/);
});

test('missing agy executable fails only Flash; bridge starts and both GPT workers still complete', async () => {
  const models = ['gpt-6.1-sol', 'gpt-6-luna'];
  let turns = 0;
  const bridge = await createLunaBridge({
    root,
    workspace,
    parentId: randomUUID(),
    executable: 'codex',
    geminiOptions: {executable: path.join(root, 'does-not-exist', 'agy.exe')},
    hostFactory: () => ({
      notify() {},
      async close() {},
      async request(method, p) {
        if (method === 'account/read') return {account: {type: 'chatgpt'}};
        if (method === 'model/list')
          return {data: models.map(model => ({model, supportedReasoningEfforts: [{reasoningEffort: 'high'}]}))};
        if (method === 'thread/start') return {thread: {id: `native-${++turns}`}};
        if (method === 'turn/start') return {turn: {id: `turn-${turns}`}};
        if (method === 'thread/read')
          return {
            thread: {
              id: p.threadId,
              cwd: workspace,
              status: {type: 'idle'},
              turns: [{id: `turn-${p.threadId.split('-')[1]}`, status: 'completed', items: []}]
            }
          };
        if (method === 'thread/backgroundTerminals/list') return {data: []};
        return {};
      }
    })
  });
  try {
    assert.equal(turns, 0);
    await bridge.start(args);
    const failed = await bridge.wait({requestId: 'flash', timeoutMs: 2000});
    assert.equal(failed.status, 'failed');
    assert.equal(failed.settled, true);
    assert.match(failed.error, /找不到 Antigravity.*更新.*登入/);
    assert.equal(turns, 0);
    for (const model of models) {
      await bridge.start({requestId: model, task: 'bounded', model, effort: 'high'});
      assert.equal((await bridge.wait({requestId: model, timeoutMs: 2000})).status, 'completed');
    }
    assert.equal(turns, 2);
  } finally {
    await bridge.close();
  }
});

test('agy models authentication failure explains login without launching a model turn', async () => {
  let calls = 0;
  const spawnImpl = () => {
    calls++;
    const child = new EventEmitter();
    Object.assign(child, {pid: 43210, stdout: new PassThrough(), stderr: new PassThrough()});
    queueMicrotask(() => {
      child.stderr.write('authentication required');
      child.emit('close', 1);
    });
    return child;
  };
  const worker = make({spawnImpl});
  await assert.rejects(worker.run({task: 'bounded', effort: 'low'}), /agy 未登入/);
  assert.equal(calls, 1);
});

test('managed Flash binds account metadata without changing permissions or replaying; catalog refreshes for each account', async () => {
  const fake = fakeSpawn(),
    seen = [];
  let id = 'a'.repeat(32);
  const accounts = {
    run: async (options, fn) => {
      seen.push(options);
      return {...(await fn({accountId: id, accountEmail: `${id[0]}@example.test`})), accountId: id};
    }
  };
  const worker = make(fake, {accounts});
  const first = await worker.run({task: 'remaining A', effort: 'low'});
  id = 'b'.repeat(32);
  const second = await worker.run({task: 'remaining B', effort: 'low', accountId: id});
  assert.equal(first.accountId, 'a'.repeat(32));
  assert.equal(second.accountId, id);
  assert.deepEqual(seen, [
    {worker: true, accountId: undefined},
    {worker: true, accountId: id}
  ]);
  assert.equal(fake.calls.filter(c => c.args[0] === 'models').length, 2);
  assert.equal(fake.calls.filter(c => c.args[0] === '-p').length, 2);
  assert.ok(fake.calls.filter(c => c.args[0] === 'models').every(c => c.options.env.HOME === worker.home));
  const runHomes = fake.calls.filter(c => c.args[0] === '-p').map(c => c.options.env.HOME);
  assert.equal(new Set(runHomes).size, 2);
  assert.ok(runHomes.every(home => path.dirname(home) === path.join(worker.home, 'runs')));
  assert.deepEqual(
    JSON.parse(await readFile(path.join(worker.home, '.gemini/antigravity-cli/settings.json'))),
    geminiSettings(workspace, 'read-only')
  );
});

test('official-login worker rejects account selection and hands off remaining work only after settlement', async () => {
  let done;
  const calls = [];
  const bridge = await geminiBridge({
    factory: () => ({
      run: async options => {
        calls.push(options);
        options.onStart(123);
        if (options.task === 'first')
          await new Promise(resolve => {
            done = resolve;
          });
        return {status: 'completed', settled: true, output: options.task, accountId: options.accountId};
      }
    })
  });
  try {
    const first = {...args, requestId: 'first', task: 'first'};
    await assert.rejects(bridge.start({...first, accountId: 'a'.repeat(32)}), /目前官方登入/);
    await bridge.start(first);
    await assert.rejects(bridge.start({...args, requestId: 'next', handoffFrom: 'first'}), /尚未確認停止/);
    done();
    await bridge.wait({requestId: 'first', timeoutMs: 2000});
    const next = {...args, requestId: 'next', task: 'only remaining', handoffFrom: 'first'};
    await Promise.all([bridge.start(next), bridge.start(next)]);
    const final = await bridge.wait({requestId: 'next', timeoutMs: 2000});
    assert.equal(final.handoffFrom, 'first');
    assert.equal(final.accountId, next.accountId);
    assert.equal((await lunaResult(final)).accountId, next.accountId);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].task, 'only remaining');
    await assert.rejects(bridge.start({...next, task: 'different'}), /不同 task、帳號/);
    await assert.rejects(bridge.start({...args, requestId: 'self', handoffFrom: 'self'}), /新的工作 ID/);
  } finally {
    await bridge.close();
  }
});

test('Flash-only bridge never opens a Codex worker host and refuses GPT dispatch', async () => {
  let hosts = 0,
    runs = 0;
  const bridge = await createLunaBridge({
    root,
    workspace,
    parentId: randomUUID(),
    geminiOnly: true,
    hostFactory: () => {
      hosts++;
      throw Error('must not open GPT runtime');
    },
    geminiFactory: () => ({
      run: async () => {
        runs++;
        return {provider: 'gemini', status: 'completed', settled: true, output: 'done'};
      }
    })
  });
  try {
    assert.equal(hosts, 0);
    await assert.rejects(
      bridge.start({requestId: 'gpt', task: 'bounded', model: 'gpt-6-luna', effort: 'high'}),
      /只提供 Gemini、Claude、Grok 或 DeepSeek/
    );
    await bridge.start({...args, requestId: 'flash-only'});
    const result = await bridge.wait({requestId: 'flash-only', timeoutMs: 2000});
    assert.equal(result.status, 'completed');
    assert.equal(hosts, 0);
    assert.equal(runs, 1);
  } finally {
    await bridge.close();
  }
});

test('Flash streams real child activity without a second model call or status-query heartbeat', async () => {
  const updates = [],
    fake = fakeSpawn(null);
  let started;
  const ready = new Promise(r => (started = r));
  const run = make(fake).run({
    task: 'fake activity',
    effort: 'low',
    onStart: started,
    onActivity: a => updates.push(structuredClone(a))
  });
  await ready;
  const child = fake.children.at(-1);
  child.stdout.write(
    JSON.stringify({event: 'step_update', step_update: {step_index: 1, text_delta: 'working'}}) + '\n'
  );
  const at = updates.at(-1).lastEventAt;
  assert.equal(typeof at, 'number');
  child.stdout.write(JSON.stringify({event: 'ping'}) + '\n');
  assert.equal(updates.at(-1).lastEventAt, at);
  child.stdout.write(success('done'));
  child.emit('close', 0);
  assert.equal((await run).status, 'completed');
  assert.equal(fake.calls.filter(c => c.args[0] === '-p').length, 1);
});

test('bridge activity is display-only; waiting inspections neither rerun nor settle Flash', async () => {
  let finish,
    options,
    runs = 0;
  const changes = [],
    gate = new Promise(r => (finish = r));
  const bridge = await geminiBridge({
    onChange: r => changes.push(r),
    factory: () => ({
      run: async o => {
        options = o;
        runs++;
        o.onStart(123);
        await gate;
        return {status: 'completed', settled: true, output: 'done'};
      }
    })
  });
  try {
    await bridge.start(args);
    await new Promise(r => setImmediate(r));
    options.onActivity({startedAt: 1000, lastEventAt: 2000, phase: 'tool', phaseSince: 2000});
    assert.equal(changes.at(-1).activity.lastEventAt, 2000);
    for (let n = 0; n < 3; n++) {
      const record = await bridge.inspect({requestId: 'flash'});
      assert.equal(record.settled, false);
      assert.equal(record.lastActivityAt, 2000);
    }
    assert.equal(runs, 1);
    finish();
    await new Promise(r => setTimeout(r, 30));
    assert.equal((await bridge.inspect({requestId: 'flash'})).settled, true);
  } finally {
    finish();
    await bridge.close();
  }
});

test('default Flash survives ten minutes and a quiet day without killing or replaying', async t => {
  const fake = fakeSpawn(null),
    kills = [],
    updates = [];
  let started;
  const ready = new Promise(resolve => (started = resolve));
  const worker = make(
    {
      spawnImpl: (...args) => {
        if (args[1][0] === '-p') t.mock.timers.enable({apis: ['setTimeout']});
        return fake.spawnImpl(...args);
      }
    },
    {
      killTree: async pid => {
        kills.push(pid);
        fake.children.at(-1).emit('close', 1);
      }
    }
  );
  let settled = false;
  const run = worker
    .run({task: 'long synthetic task', effort: 'low', onStart: started, onActivity: a => updates.push(a)})
    .then(r => {
      settled = true;
      return r;
    });
  await ready;
  try {
    const child = fake.children.at(-1);
    child.stdout.write(
      JSON.stringify({event: 'step_update', step_update: {step_index: 1, text_delta: 'still working'}}) + '\n'
    );
    const count = updates.length;
    t.mock.timers.tick(601000);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(kills, []);
    t.mock.timers.tick(86400000);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(kills, []);
    assert.equal(updates.length, count);
    child.stdout.write(success('finished after long work'));
    child.emit('close', 0);
    assert.equal((await run).status, 'completed');
    assert.equal(fake.calls.filter(c => c.args[0] === '-p').length, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test('unlimited Flash still bounds model-catalog lookup separately', async t => {
  const fake = fakeSpawn(null),
    kills = [];
  const worker = make(
    {
      spawnImpl: (...args) => {
        t.mock.timers.enable({apis: ['setTimeout']});
        // No catalog response; no model turn has started.
        const child = new EventEmitter();
        Object.assign(child, {pid: 43210, stdout: new PassThrough(), stderr: new PassThrough()});
        fake.calls.push(args);
        fake.children.push(child);
        return child;
      }
    },
    {
      killTree: async pid => {
        kills.push(pid);
        fake.children[0].emit('close', 1);
      }
    }
  );
  // Preparation does real filesystem I/O before the fake query is launched.
  const pending = worker.models();
  while (!fake.children.length) await new Promise(r => setImmediate(r));
  try {
    t.mock.timers.tick(30001);
    await assert.rejects(pending, /K 模型目錄查詢期限已到；未啟動模型工作/);
    assert.deepEqual(kills, [43210]);
    assert.equal(fake.calls.length, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test('Flash parses more than eight MiB of stream without a duplicate stdout size cutoff', async () => {
  const fake = fakeSpawn(null),
    kills = [];
  let started;
  const ready = new Promise(resolve => (started = resolve));
  const worker = make(fake, {
    killTree: async pid => {
      kills.push(pid);
      fake.children.at(-1).emit('close', 1);
    }
  });
  const run = worker.run({task: 'large synthetic stream', effort: 'low', onStart: started});
  await ready;
  const child = fake.children.at(-1),
    chunk = Buffer.from('{"event":"ping"}\n'.repeat(10000));
  for (let n = 0; n < 60; n++) child.stdout.write(chunk);
  assert.ok(chunk.length * 60 > 8 * 1024 * 1024);
  assert.deepEqual(kills, []);
  child.stdout.write(success('complete'));
  child.emit('close', 0);
  assert.equal((await run).output, 'complete');
});

test('failure and missing git metadata never claim no files or network timeout', () => {
  const result = geminiOutcome({}, {code: 1, reason: 'timeout'});
  assert.equal(result.status, 'failed');
  assert.equal(result.settled, true);
  assert.match(result.error, /K 指定的等待時限/);
  assert.match(result.error, /不是網路或額度/);
  const files = geminiOutputFiles(null, null, workspace);
  assert.deepEqual(files.outputFiles, []);
  assert.match(files.outputFilesNote, /清單未知，不代表沒有輸出/);
  assert.match(files.outputFilesNote, /先讀回任務指定檔案/);
});

test('Gemini diagnostics reach inspection before terminal result without another model call', async () => {
  const fake = fakeSpawn(null),
    diagnostics = [];
  const worker = make(fake);
  let started;
  const ready = new Promise(r => {
    started = r;
  });
  const running = worker.run({
    task: 'synthetic read',
    effort: 'low',
    onStart: started,
    onDiagnostic: d => diagnostics.push(d)
  });
  await ready;
  const child = fake.children.at(-1);
  const errorEvent =
    JSON.stringify({
      step_update: {
        step_index: 4,
        state: 'DONE',
        tool_info: {name: 'view_file', parameters: {AbsolutePath: 'fixture.txt'}, error: 'synthetic not found'}
      }
    }) + '\n';
  child.stdout.write(errorEvent);
  child.stdout.write(errorEvent);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].toolErrors[0].error, /not found/);
  assert.equal(fake.calls.filter(c => c.args[0] === '-p').length, 1);
  child.stdout.write(success('done'));
  child.emit('close', 0);
  await running;
});

test('native quota or rate text only requests official checking; DNS, login, cancellation and unknown stop do not', () => {
  for (const error of ['RESOURCE_EXHAUSTED quota', 'rate limit exceeded', 'credits exhausted']) {
    const outcome = geminiOutcome({result: {status: 'ERROR', error}}, {code: 1});
    assert.equal(outcome.quotaCheckNeeded, true);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.settled, true);
  }
  for (const [error, process] of [
    ['lookup service.example.invalid: no such host', {code: 1}],
    ['authentication required; quota unavailable', {code: 1}],
    ['rate limit', {reason: 'cancelled', code: 1}],
    ['quota', {cleanupError: 'unknown stop', code: 1}]
  ]) {
    assert.equal(geminiOutcome({result: {status: 'ERROR', error}}, process).quotaCheckNeeded, undefined);
  }
});

// Synthetic protocol events, not a capture from a real agy run.
const writeEvent = (target, name = 'write_to_file', extra = {}) => ({
  event: 'step_update',
  step_update: {
    state: 'DONE',
    tool_info: {name, parameters: {TargetFile: target}},
    ...extra
  }
});
const jsonLines = events => events.map(event => JSON.stringify(event) + '\n').join('');
test('stream collects every full successful write target, sharing the main-controller criterion', () => {
  const long = 'a'.repeat(1400),
    events = [
      writeEvent('a'),
      writeEvent('b', 'replace_file_content'),
      writeEvent(long, 'multi_replace_file_content'),
      writeEvent('a'),
      writeEvent('error', 'write_to_file', {error: 'failed'}),
      writeEvent('pending', 'write_to_file', {state: 'RUNNING'}),
      writeEvent('tool-error', 'write_to_file', {
        tool_info: {name: 'write_to_file', error: 'failed', parameters: {TargetFile: 'tool-error'}}
      })
    ];
  const parser = geminiStream();
  parser.write(Buffer.from(jsonLines(events)));
  assert.deepEqual(parser.end().writeTargets, ['a', 'b', long]);
  assert.equal(geminiWriteTarget(events[2].step_update), long);
});
test('non-git outputs stat DONE targets inside and outside workspace, including old mtime; git sources union', async () => {
  const inside = path.join(workspace, `written-${randomUUID()}.txt`),
    outside = path.join(root, `outside-${randomUUID()}.txt`);
  await writeFile(inside, '中文');
  await writeFile(outside, 'outside');
  await utimes(inside, new Date(0), new Date(0));
  const name = path.basename(inside),
    events = [
      writeEvent(inside),
      writeEvent(outside, 'replace_file_content'),
      writeEvent('missing'),
      writeEvent('not-output', 'write_to_file', {state: 'ERROR'})
    ];
  const result = await make(fakeSpawn(jsonLines(events) + success('done'))).run({
    task: 'synthetic writes',
    effort: 'low'
  });
  assert.deepEqual(result.outputFiles, [name, outside.replaceAll('\\', '/')]);
  assert.equal(result.outputFileDetails[0].size, (await stat(inside)).size);
  assert.equal(result.outputFileDetails[0].mtime, new Date(0).toISOString());
  assert(result.outputFileDetails.every(file => file.source === 'stream'));
  const union = await collectGeminiOutputFiles(
    new Map(),
    new Map([
      [name, '??'],
      ['missing', '??']
    ]),
    workspace,
    [inside, outside]
  );
  assert.deepEqual(
    union.outputFileDetails.map(file => file.source),
    ['both', 'stream']
  );
  const gitOnly = await collectGeminiOutputFiles(new Map(), new Map([[name, '??']]), workspace);
  assert.equal(gitOnly.outputFileDetails[0].source, 'git');
});
test('cancellation retains landed outputs and cleanup error carries them through bridge persistence', async () => {
  const file = path.join(workspace, `cancel-output-${randomUUID()}.txt`);
  await writeFile(file, 'landed');
  const fake = fakeSpawn(null),
    ready = Promise.withResolvers(),
    abort = new AbortController();
  const running = make(fake, {killTree: async () => fake.children.at(-1).emit('close', 1)}).run({
    task: 'cancel synthetic',
    effort: 'low',
    signal: abort.signal,
    onStart: ready.resolve
  });
  await ready.promise;
  fake.children.at(-1).stdout.write(jsonLines([writeEvent(file)]));
  abort.abort();
  const cancelled = await running;
  assert.equal(cancelled.failureKind, 'cancelled');
  assert.deepEqual(cancelled.outputFiles, [path.basename(file)]);
  const browser = browserFixture({closeError: true});
  const worker = make(fakeSpawn(jsonLines([writeEvent(file)]) + success('full report')), {
    accessMode: 'workspace-write',
    browserSession: browser.browserSession
  });
  const persisted = Promise.withResolvers();
  const bridge = await createLunaBridge({
    root,
    workspace,
    parentId: randomUUID(),
    geminiOnly: true,
    geminiFactory: () => worker,
    onChange: record => {
      if (record.endedAt) persisted.resolve();
    }
  });
  await bridge.start({requestId: 'cleanup', task: 'cleanup fixture', model: 'gemini-3.8-flash', effort: 'low'});
  const result = await bridge.wait({requestId: 'cleanup', timeoutMs: 2000});
  assert.equal(result.failureKind, 'cleanup-unconfirmed');
  assert.equal(result.settled, false);
  assert.deepEqual(result.outputFiles, [path.basename(file)]);
  assert.equal(result.output, 'full report');
  assert.match(result.nativeError, /fixture close failed/);
  assert.equal(result.acceptance, 'not-reviewed');
  const compact = await lunaResult(result);
  assert.deepEqual(compact.outputFileDetails, result.outputFileDetails);
  await persisted.promise;
  await assert.rejects(bridge.close(), /尚未確認停止/);
  const saved = JSON.parse(
    await readFile(path.join(root, '.runtime/luna-bridge', result.parentId, 'cleanup.json'), 'utf8')
  );
  assert.deepEqual(saved.outputFiles, result.outputFiles);
  // close awaited completion persistence but correctly refused to declare the fake browser stopped.
});
test('factory, spawn, models and account wrapper throws always carry unknown-output notes and raw errors', async () => {
  const factories = [
    () => {
      throw Error('factory failure');
    },
    () =>
      make({
        spawnImpl: () => {
          throw Error('synthetic spawn');
        }
      }),
    () => make(fakeSpawn(success('unused'), '')),
    () =>
      make(fakeSpawn(), {
        accounts: {
          run: async () => {
            throw Error('synthetic account wrapper');
          }
        }
      })
  ];
  for (const [i, geminiFactory] of factories.entries()) {
    const bridge = await createLunaBridge({root, workspace, parentId: randomUUID(), geminiOnly: true, geminiFactory});
    await bridge.start({requestId: `throw-${i}`, task: 'synthetic failure', model: 'gemini-3.8-flash', effort: 'low'});
    const record = await bridge.wait({requestId: `throw-${i}`, timeoutMs: 2000});
    assert.equal(record.status, 'failed');
    assert.match(record.outputFilesNote, /清單未知，不代表沒有輸出/);
    assert.equal(record.failureKind, i === 1 ? 'spawn-failed' : 'unknown');
    assert(record.nativeError);
    assert.equal((await lunaResult(record)).outputFilesNote, record.outputFilesNote);
    await bridge.close();
  }
});
test('failure kinds use process facts and retain raw native error without keyword classification', () => {
  for (const [process, kind] of [
    [{reason: 'timeout'}, 'k-timeout'],
    [{reason: 'cancelled'}, 'cancelled'],
    [{reason: 'stderr limit exceeded'}, 'stderr-limit'],
    [{cleanupError: 'not confirmed'}, 'cleanup-unconfirmed'],
    [{code: 503}, 'nonzero-exit']
  ]) {
    const result = geminiOutcome({result: {error: {message: 'native 503', details: 'original'}}}, process);
    assert.equal(result.failureKind, kind);
    assert.match(result.nativeError, /original/);
  }
  assert.equal(geminiOutcome({result: {status: 'SUCCESS', response: ''}}, {code: 0}).failureKind, 'no-output');
  const native = geminiOutcome({result: {status: 'ERROR', error: 'output limit ' + 'x'.repeat(5000)}}, {code: 0});
  assert.equal(native.failureKind, 'native-result-error');
  assert.equal(native.nativeError.length, 4000);
});

test('account release wrapper cannot discard a previously computed cleanup receipt', async () => {
  const file = path.join(workspace, `release-${randomUUID()}.txt`);
  await writeFile(file, 'saved');
  const browser = browserFixture({closeError: true});
  const worker = make(fakeSpawn(jsonLines([writeEvent(file)]) + success('saved report')), {
    accessMode: 'workspace-write',
    browserSession: browser.browserSession,
    accounts: {
      run: async (options, execute) => {
        try {
          await execute({accountId: 'synthetic', accountEmail: 'fake@example.invalid'});
        } finally {
          throw Object.assign(Error('synthetic account release failure'), {settled: false});
        }
      }
    }
  });
  await assert.rejects(worker.run({task: 'synthetic account release', effort: 'low'}), error => {
    assert.deepEqual(error.workerResult.outputFiles, [path.basename(file)]);
    assert.equal(error.workerResult.output, 'saved report');
    assert.equal(error.failureKind, 'cleanup-unconfirmed');
    assert.match(error.nativeError, /fixture close failed/);
    assert.match(error.nativeError, /release failure/);
    assert(error.outputFilesNote);
    return true;
  });
});

test('long reports remain complete in the worker record and compact-result output file', async () => {
  const text = 'BEGIN\n' + '報告'.repeat(20000) + '\nEND';
  const worker = make(fakeSpawn(success(text)));
  const bridge = await createLunaBridge({
    root,
    workspace,
    parentId: randomUUID(),
    geminiOnly: true,
    geminiFactory: () => worker
  });
  await bridge.start({requestId: 'long-report', task: 'synthetic report', model: 'gemini-3.8-flash', effort: 'low'});
  const record = await bridge.wait({requestId: 'long-report', timeoutMs: 2000});
  assert.equal(record.output, text);
  const compact = await lunaResult(record);
  assert.equal(compact.outputLength, text.length);
  assert.equal(await readFile(compact.outputPath, 'utf8'), text);
  assert.equal((await bridge.list()).find(r => r.requestId === 'long-report').output, text);
  await bridge.close();
});

test('geminiStream records textless tool ERROR and FAILED states as diagnostics without forging deniedTools', () => {
  const diagnostics = [];
  const parser = geminiStream(() => {}, d => diagnostics.push(d));
  const feed = obj => parser.write(Buffer.from(JSON.stringify(obj) + '\n'));

  // Tool fails with FAILED and no error text.
  feed({event: 'step_update', step_update: {step_index: 1, state: 'FAILED', step_type: 'tool', tool_name: 'run_command'}});
  // Tracked tool starts with name/target, then fails via minimal step_index + ERROR follow-up.
  feed({
    event: 'step_update',
    step_update: {step_index: 2, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {FilePath: 'notes.md'}}}
  });
  feed({event: 'step_update', step_update: {step_index: 2, state: 'ERROR'}});
  // Unnamed tool fails with FAILED and no error text.
  feed({event: 'step_update', step_update: {step_index: 3, state: 'FAILED', step_type: 'tool'}});
  // Canceled tool or non-tool step without error text must not forge toolErrors.
  feed({event: 'step_update', step_update: {step_index: 4, state: 'CANCELED', step_type: 'tool', tool_name: 'run_command'}});
  feed({event: 'step_update', step_update: {step_index: 5, state: 'ERROR', step_type: 'agent_response'}});

  const parsed = parser.end();
  assert.deepEqual(parsed.toolErrors, [
    {tool: 'run_command', target: '', error: 'FAILED'},
    {tool: 'read_file', target: 'notes.md', error: 'ERROR'},
    {tool: 'unknown', target: '', error: 'FAILED'}
  ]);
  assert.deepEqual(parsed.deniedTools, []);
  assert.equal(diagnostics.length, 3);
});

test('interleaved tool completions never attribute a normal command as denied via denied_actions', () => {
  // Case 1: Command A starts, Command B is explicitly denied, Command A finishes with minimal {step_index, DONE},
  // and result carries denied_actions for command -> only B is denied (both in parser and geminiOutcome).
  const p1 = geminiStream();
  const feed1 = obj => p1.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed1({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed1({
    event: 'step_update',
    step_update: {
      step_index: 2,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'rm -rf /'},
        error: {message: 'Permission denied for command(rm -rf /)'}
      }
    }
  });
  feed1({event: 'step_update', step_update: {step_index: 1, state: 'DONE'}});
  feed1({
    event: 'result',
    result: {status: 'SUCCESS', response: '', denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  const parsed1 = p1.end();
  assert.deepEqual(parsed1.deniedTools, [{tool: 'run_command', target: 'rm -rf /'}]);
  const out1 = geminiOutcome(parsed1, {code: 0, stderr: 'jetski: no output produced'});
  assert.match(out1.error, /rm -rf \//);
  assert.doesNotMatch(out1.error, /echo A/);

  // Case 2: Even if Command A finishes with full tool_info after Command B's explicit denial,
  // denied_actions for the same action does not forge a second denial on Command A,
  // while a different denied action (read_url) is still annotated normally.
  const p2 = geminiStream();
  const feed2 = obj => p2.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed2({
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'blocked-cmd'},
        error: {message: 'Permission denied for command(blocked-cmd)'}
      }
    }
  });
  feed2({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo ok'}}}
  });
  feed2({
    event: 'step_update',
    step_update: {step_index: 3, state: 'DONE', tool_info: {name: 'read_url_content', parameters: {Url: 'https://blocked.test'}}}
  });
  feed2({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: 'done',
      denied_actions: [
        {action: 'command', display_name: 'RunCommand'},
        {action: 'read_url', display_name: 'ReadUrlContent'}
      ]
    }
  });
  assert.deepEqual(p2.end().deniedTools, [
    {tool: 'run_command', target: 'blocked-cmd'},
    {tool: 'read_url_content', target: 'https://blocked.test'}
  ]);

  // Case 3: Without explicit error text, minimal completion of A (including empty tool_info: {} or nameless/targetless
  // completion) does not overwrite lastTools of B.
  for (const completion of [
    {step_index: 1, state: 'DONE'},
    {step_index: 1, state: 'DONE', tool_info: {}},
    {step_index: 1, state: 'DONE', tool_info: {parameters: {}}},
    {step_index: 1, state: 'DONE', tool_info: {name: 'run_command'}}
  ]) {
    const p3 = geminiStream();
    const feed3 = obj => p3.write(Buffer.from(JSON.stringify(obj) + '\n'));
    feed3({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
    });
    feed3({
      event: 'step_update',
      step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
    });
    feed3({event: 'step_update', step_update: completion});
    feed3({
      event: 'result',
      result: {status: 'SUCCESS', response: 'denied', denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
    });
    assert.deepEqual(p3.end().deniedTools, [{tool: 'run_command', target: 'echo B'}]);
  }

  // Case 4: After a tool ends (or a turn emits result), its step target is released so a reused step_index
  // in a follow-up turn does not inherit the previous tool's target.
  const p4 = geminiStream();
  const feed4 = obj => p4.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed4({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {FilePath: 'old.txt'}}}
  });
  feed4({event: 'step_update', step_update: {step_index: 1, state: 'DONE'}});
  feed4({event: 'result', result: {status: 'SUCCESS', response: '{"k_worker_question":"next?"}', num_turns: 1}});
  feed4({event: 'step_update', step_update: {step_index: 1, state: 'FAILED', step_type: 'tool', tool_name: 'run_command'}});
  assert.deepEqual(p4.end().toolErrors, [{tool: 'run_command', target: '', error: 'FAILED'}]);

  // Case 5: Cross-turn denials stay scoped to the active turn so a Turn 1 explicit denial does not mask
  // a Turn 2 command reported only via denied_actions, while Turn 1's diagnostic history is preserved.
  const p5 = geminiStream();
  const feed5 = obj => p5.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed5({
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'old-denied'},
        error: {message: 'Permission denied for command(old-denied)'}
      }
    }
  });
  feed5({event: 'result', result: {status: 'SUCCESS', response: '{"k_worker_question":"next?"}', num_turns: 1}});
  feed5({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'new-only-command'}}}
  });
  feed5({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  const parsed5 = p5.end();
  assert.deepEqual(parsed5.deniedTools, [
    {tool: 'run_command', target: 'old-denied'},
    {tool: 'run_command', target: 'new-only-command'}
  ]);
  const out5 = geminiOutcome(parsed5, {code: 0, stderr: 'jetski: no output produced'});
  assert.match(out5.error, /new-only-command/);
});

test('multi-turn askParent preserves Turn 2 denied_actions and ignores stale Turn 1 results during Turn 2', {timeout: 3000}, async () => {
  const fake = fakeSpawn(null);
  let started, asked, reply;
  const ready = new Promise(resolve => (started = resolve));
  const question = new Promise(resolve => (asked = resolve));
  const response = new Promise(resolve => (reply = resolve));
  const run = make(fake).run({
    task: 'multi-turn denial check',
    effort: 'low',
    onStart: started,
    askParent: text => {
      asked(text);
      return response;
    }
  });
  await ready;
  const child = fake.children.at(-1);
  child.stdin.read();

  // Turn 1: explicit denial on old-denied, then ask parent.
  child.stdout.write(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ERROR',
        tool_info: {
          name: 'run_command',
          parameters: {CommandLine: 'old-denied'},
          error: {message: 'Permission denied for command(old-denied)'}
        }
      }
    }) + '\n'
  );
  const turn1Result = nativeResult('{"k_worker_question":"proceed?"}', 1, 'conv-multi-deny');
  child.stdout.write(turn1Result);
  assert.equal(await question, 'proceed?');
  const sentTurn2 = new Promise(resolve => child.stdin.once('data', resolve));
  reply('go ahead');
  await sentTurn2;

  // Turn 2: runs new-only-command, stale Turn 1 result arrives mid-turn (must be ignored), then Turn 2 completes with denied_actions.
  child.stdout.write(
    JSON.stringify({
      event: 'step_update',
      step_update: {step_index: 2, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'new-only-command'}}}
    }) + '\n'
  );
  child.stdout.write(turn1Result);
  child.stdout.write(
    JSON.stringify({event: 'step_update', step_update: {step_index: 2, state: 'DONE'}}) + '\n'
  );
  child.stdout.write(
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '',
        conversation_id: 'conv-multi-deny',
        num_turns: 2,
        denied_actions: [{action: 'command', display_name: 'RunCommand'}]
      }
    }) + '\n'
  );
  // A trailing step_update after finalResult must not clear Turn 2's lastTools/turnDeniedActions before end().
  child.stdout.write(
    JSON.stringify({event: 'step_update', step_update: {step_index: 3, state: 'DONE', step_type: 'agent_response'}}) + '\n'
  );
  child.stderr.write('jetski: no output produced\n');
  child.emit('close', 0);

  const outcome = await run;
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.failureKind, 'permission-denied');
  assert.deepEqual(outcome.deniedTools, [
    {tool: 'run_command', target: 'old-denied'},
    {tool: 'run_command', target: 'new-only-command'}
  ]);
  assert.match(outcome.error, /new-only-command/);
});

test('denied_actions settles immediately when each accepted result arrives and survives trailing steps or clean follow-up turns', () => {
  // 1. Late tool_info metadata after accepted result cannot wipe the settled command target.
  const p1 = geminiStream();
  const feed1 = obj => p1.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed1({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'only-command'}}}
  });
  feed1({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  feed1({event: 'step_update', step_update: {step_index: 2, tool_info: {name: 'run_command'}}});
  assert.deepEqual(p1.end().deniedTools, [{tool: 'run_command', target: 'only-command'}]);

  // 2. Late full completion of an earlier command A after result cannot replace settled denial target B.
  const p2 = geminiStream();
  const feed2 = obj => p2.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed2({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed2({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
  });
  feed2({
    event: 'result',
    result: {status: 'SUCCESS', response: '', denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  feed2({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  assert.deepEqual(p2.end().deniedTools, [{tool: 'run_command', target: 'echo B'}]);

  // 3. Default geminiStream() with num_turns followed by trailing agent_response DONE keeps settled denial target.
  const p3 = geminiStream();
  const feed3 = obj => p3.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed3({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'only-command'}}}
  });
  feed3({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 1, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  feed3({event: 'step_update', step_update: {step_index: 2, state: 'DONE', step_type: 'agent_response'}});
  assert.deepEqual(p3.end().deniedTools, [{tool: 'run_command', target: 'only-command'}]);

  // 4. Turn 1 denial reported ONLY via result.denied_actions is preserved even when Turn 2 succeeds cleanly.
  const p4 = geminiStream();
  const feed4 = obj => p4.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed4({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'turn1-denied'}}}
  });
  feed4({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: '{"k_worker_question":"continue?"}',
      num_turns: 1,
      denied_actions: [{action: 'command', display_name: 'RunCommand'}]
    }
  });
  feed4({event: 'step_update', step_update: {step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'ok'}});
  feed4({event: 'result', result: {status: 'SUCCESS', response: 'ok', num_turns: 2}});
  assert.deepEqual(p4.end().deniedTools, [{tool: 'run_command', target: 'turn1-denied'}]);

  // 5. Same tool+target denied via result.denied_actions then explicit permission error (or across turns with
  // different error messages) is deduplicated across both write paths.
  const p5 = geminiStream();
  const feed5 = obj => p5.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed5({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'rm -rf /'}}}
  });
  feed5({
    event: 'result',
    result: {
      status: 'SUCCESS',
      response: '{"k_worker_question":"continue?"}',
      num_turns: 1,
      denied_actions: [{action: 'command', display_name: 'RunCommand'}]
    }
  });
  feed5({
    event: 'step_update',
    step_update: {
      step_index: 2,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'rm -rf /'},
        error: {message: 'Permission denied for command(rm -rf /)'}
      }
    }
  });
  feed5({
    event: 'step_update',
    step_update: {
      step_index: 3,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'rm -rf /'},
        error: {message: 'Permission was denied for command(rm -rf /) on retry'}
      }
    }
  });
  assert.deepEqual(p5.end().deniedTools, [{tool: 'run_command', target: 'rm -rf /'}]);

  // 6. Late explicit denial arriving AFTER result.denied_actions corrects the inferred target B to explicit target A,
  // both with full tool_info and with num_turns + minimal tracked step_index error.
  const p6 = geminiStream();
  const feed6 = obj => p6.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed6({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed6({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
  });
  feed6({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 1, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  feed6({
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'ERROR',
      error: {message: 'Permission denied for command(echo A)'}
    }
  });
  const parsed6 = p6.end();
  assert.deepEqual(parsed6.deniedTools, [{tool: 'run_command', target: 'echo A'}]);
  const out6 = geminiOutcome(parsed6, {code: 0, stderr: 'jetski: no output produced'});
  assert.match(out6.error, /echo A/);
  assert.doesNotMatch(out6.error, /echo B/);

  // 7. Same late explicit denial with full tool_info (no num_turns) also replaces inferred target B.
  const p7 = geminiStream();
  const feed7 = obj => p7.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed7({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed7({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
  });
  feed7({
    event: 'result',
    result: {status: 'SUCCESS', response: '', denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  feed7({
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'echo A'},
        error: {message: 'Permission denied for command(echo A)'}
      }
    }
  });
  assert.deepEqual(p7.end().deniedTools, [{tool: 'run_command', target: 'echo A'}]);

  // 8. Reused step_index in Turn 2 ignores late named DONE from Turn 1's superseded tool,
  // keeping Turn 2's tool tracked so a subsequent minimal FAILED still records Turn 2's diagnostic.
  const p8 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
  const feed8 = obj => p8.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed8({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {FilePath: 'old.txt'}}}
  });
  p8.resetTurn();
  feed8({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'cmd-turn2'}}}
  });
  feed8({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file'}
  });
  feed8({
    event: 'step_update',
    step_update: {step_index: 1, state: 'FAILED'}
  });
  assert.deepEqual(p8.end().toolErrors, [{tool: 'run_command', target: 'cmd-turn2', error: 'FAILED'}]);

  // 9. Cross-turn late explicit denial for Turn 1's A arriving AFTER Turn 2 starts (both before and
  // after Turn 2's result) corrects Turn 1's inferred B without wiping or polluting Turn 2's C.
  for (const afterTurn2Result of [false, true]) {
    const p9 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
    const feed9 = obj => p9.write(Buffer.from(JSON.stringify(obj) + '\n'));
    feed9({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
    });
    feed9({
      event: 'step_update',
      step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
    });
    feed9({
      event: 'result',
      result: {status: 'SUCCESS', response: '{"k_worker_question":"go?"}', num_turns: 1, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
    });
    p9.resetTurn();
    feed9({
      event: 'step_update',
      step_update: {step_index: 3, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
    });
    const lateDenialA = {
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ERROR',
        tool_info: {
          name: 'run_command',
          parameters: {CommandLine: 'echo A'},
          error: {message: 'Permission denied for command(echo A)'}
        }
      }
    };
    const turn2Result = {
      event: 'result',
      result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
    };
    if (afterTurn2Result) {
      feed9(turn2Result);
      feed9(lateDenialA);
    } else {
      feed9(lateDenialA);
      feed9(turn2Result);
    }
    const parsed9 = p9.end();
    assert.deepEqual(
      parsed9.deniedTools.map(d => d.target).sort(),
      ['echo A', 'echo C'],
      `afterTurn2Result=${afterTurn2Result} must keep A and C without B`
    );
    const out9 = geminiOutcome(parsed9, {code: 0, stderr: 'jetski: no output produced'});
    assert.match(out9.error, /echo A/);
    assert.match(out9.error, /echo C/);
    assert.doesNotMatch(out9.error, /echo B/);
  }

  // 10. Reused step_index 1 across turns (A running -> Turn 2 reuses step 1 for C):
  // late explicit denial for A arriving while C is running OR after C finishes (both before and
  // after Turn 2 result) corrects Turn 1's inferred B to A without losing Turn 2's C.
  for (const mode of ['c-running-before-r2', 'c-running-after-r2', 'c-done-before-r2', 'c-done-after-r2']) {
    const p10 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
    const feed10 = obj => p10.write(Buffer.from(JSON.stringify(obj) + '\n'));
    feed10({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
    });
    feed10({
      event: 'step_update',
      step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
    });
    feed10({
      event: 'result',
      result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
    });
    p10.resetTurn();
    feed10({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
    });
    if (mode.startsWith('c-done')) {
      feed10({
        event: 'step_update',
        step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
      });
    }
    const lateA = {
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ERROR',
        tool_info: {
          name: 'run_command',
          parameters: {CommandLine: 'echo A'},
          error: {message: 'Permission denied for command(echo A)'}
        }
      }
    };
    const r2 = {
      event: 'result',
      result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
    };
    if (mode.endsWith('after-r2')) {
      feed10(r2);
      feed10(lateA);
    } else {
      feed10(lateA);
      feed10(r2);
    }
    assert.deepEqual(
      p10.end().deniedTools.map(d => d.target).sort(),
      ['echo A', 'echo C'],
      `mode=${mode} must keep A and C without B`
    );
  }

  // 11. Duplicate replay of Turn 1's explicit denial A arriving in Turn 2 must not suppress Turn 2's C.
  for (const afterR2 of [false, true]) {
    const p11 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
    const feed11 = obj => p11.write(Buffer.from(JSON.stringify(obj) + '\n'));
    const denyA = {
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ERROR',
        tool_info: {
          name: 'run_command',
          parameters: {CommandLine: 'echo A'},
          error: {message: 'Permission denied for command(echo A)'}
        }
      }
    };
    feed11({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
    });
    feed11(denyA);
    feed11({
      event: 'result',
      result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
    });
    p11.resetTurn();
    feed11({
      event: 'step_update',
      step_update: {step_index: 3, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
    });
    const r2 = {
      event: 'result',
      result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
    };
    if (afterR2) {
      feed11(r2);
      feed11(denyA);
    } else {
      feed11(denyA);
      feed11(r2);
    }
    assert.deepEqual(
      p11.end().deniedTools.map(d => d.target).sort(),
      ['echo A', 'echo C'],
      `duplicate A (afterR2=${afterR2}) must preserve C`
    );
  }

  // 12. Two turns both provisionally inferring the same target B: once BOTH turns receive explicit
  // denials (A and C), B is completely removed; if only Turn 1 is corrected, B stays for Turn 2.
  for (const correctTurn2 of [true, false]) {
    const p12 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
    const feed12 = obj => p12.write(Buffer.from(JSON.stringify(obj) + '\n'));
    feed12({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
    });
    feed12({
      event: 'step_update',
      step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
    });
    feed12({
      event: 'result',
      result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
    });
    p12.resetTurn();
    feed12({
      event: 'step_update',
      step_update: {step_index: 3, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
    });
    feed12({
      event: 'step_update',
      step_update: {step_index: 4, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
    });
    feed12({
      event: 'result',
      result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
    });
    feed12({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ERROR', error: 'Permission denied for command(echo A)'}
    });
    if (correctTurn2) {
      feed12({
        event: 'step_update',
        step_update: {step_index: 3, state: 'ERROR', error: 'Permission denied for command(echo C)'}
      });
    }
    assert.deepEqual(
      p12.end().deniedTools.map(d => d.target).sort(),
      correctTurn2 ? ['echo A', 'echo C'] : ['echo A', 'echo B'],
      `correctTurn2=${correctTurn2} must derive exact denials`
    );
  }

  // 13. Post-DONE name-only metadata patch in the same turn must not clear lastTools target or re-open tool.
  const p13 = geminiStream();
  const feed13 = obj => p13.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed13({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed13({event: 'step_update', step_update: {step_index: 1, tool_name: 'run_command'}});
  feed13({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 1, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}
  });
  assert.deepEqual(p13.end().deniedTools, [{tool: 'run_command', target: 'echo A'}]);

  // 14. Duplicate unnamed or name-only DONE after Turn 2 finishes C on reused step 1 must NOT consume
  // superseded Turn 1 entry A; Turn 1's late explicit denial A still corrects B -> A while keeping C.
  for (const dup of [
    {step_index: 1, state: 'DONE'},
    {step_index: 1, state: 'DONE', tool_name: 'run_command'}
  ]) {
    const p14 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
    const feed14 = obj => p14.write(Buffer.from(JSON.stringify(obj) + '\n'));
    feed14({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
    });
    feed14({
      event: 'step_update',
      step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
    });
    feed14({
      event: 'result',
      result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
    });
    p14.resetTurn();
    feed14({
      event: 'step_update',
      step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
    });
    feed14({
      event: 'step_update',
      step_update: {step_index: 1, state: 'DONE'}
    });
    feed14({event: 'step_update', step_update: dup});
    feed14({
      event: 'result',
      result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
    });
    feed14({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ERROR',
        tool_info: {
          name: 'run_command',
          parameters: {CommandLine: 'echo A'},
          error: {message: 'Permission denied for command(echo A)'}
        }
      }
    });
    assert.deepEqual(
      p14.end().deniedTools.map(d => d.target).sort(),
      ['echo A', 'echo C'],
      `duplicate ${JSON.stringify(dup)} must not consume superseded Turn 1 entry A`
    );
  }

  // 15. Duplicate minimal step_index + error replay (no tool_info) must not forge {tool: 'unknown'}
  // or corrupt Turn 2's inferred target C.
  const p15 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
  const feed15 = obj => p15.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed15({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  const minDenyA = {
    event: 'step_update',
    step_update: {step_index: 1, state: 'ERROR', error: 'Permission denied for command(echo A)'}
  };
  feed15(minDenyA);
  feed15(minDenyA);
  feed15({
    event: 'result',
    result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
  });
  p15.resetTurn();
  feed15({
    event: 'step_update',
    step_update: {step_index: 3, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
  });
  feed15(minDenyA);
  feed15({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
  });
  const parsed15 = p15.end();
  assert.deepEqual(parsed15.toolErrors, [
    {tool: 'run_command', target: 'echo A', error: 'Permission denied for command(echo A)'}
  ]);
  assert.deepEqual(
    parsed15.deniedTools.map(d => d.target).sort(),
    ['echo A', 'echo C']
  );

  // 16. Legitimate independent Turn 2 ACTIVE -> ERROR for the exact same step/command/error as Turn 1
  // still counts as an explicit Turn 2 denial so Turn 2's other command D is not falsely blamed.
  const p16 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
  const feed16 = obj => p16.write(Buffer.from(JSON.stringify(obj) + '\n'));
  const startA = {
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  };
  const denyA16 = {
    event: 'step_update',
    step_update: {
      step_index: 1,
      state: 'ERROR',
      tool_info: {
        name: 'run_command',
        parameters: {CommandLine: 'echo A'},
        error: {message: 'Permission denied for command(echo A)'}
      }
    }
  };
  feed16(startA);
  feed16(denyA16);
  feed16({
    event: 'result',
    result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
  });
  p16.resetTurn();
  feed16(startA);
  feed16(denyA16);
  feed16({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo D'}}}
  });
  feed16({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
  });
  assert.deepEqual(p16.end().deniedTools, [{tool: 'run_command', target: 'echo A'}]);

  // 17. Turn 1 run_command(A) superseded by Turn 2 single-shot DONE read_file(foo.txt):
  // Turn 1's late name-only ERROR (run_command, no parameters) still resolves target A and corrects B -> A.
  const p17 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
  const feed17 = obj => p17.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed17({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed17({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
  });
  feed17({
    event: 'result',
    result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
  });
  p17.resetTurn();
  feed17({
    event: 'step_update',
    step_update: {step_index: 1, state: 'DONE', tool_info: {name: 'view_file', parameters: {FilePath: 'secret.txt'}}}
  });
  feed17({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'read_file'}]}
  });
  feed17({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ERROR', tool_name: 'run_command', error: 'Permission denied'}
  });
  assert.deepEqual(p17.end().deniedTools, [
    {tool: 'run_command', target: 'echo A'},
    {tool: 'view_file', target: 'secret.txt'}
  ]);

  // 18. Minimal step.error carrying target (no tool_info) while Turn 2 runs C on reused step 1
  // still disambiguates back to Turn 1's superseded A without clearing C or misattributing to Turn 2.
  const p18 = geminiStream(() => {}, () => {}, {acceptResult: () => true});
  const feed18 = obj => p18.write(Buffer.from(JSON.stringify(obj) + '\n'));
  feed18({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo A'}}}
  });
  feed18({
    event: 'step_update',
    step_update: {step_index: 2, state: 'DONE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo B'}}}
  });
  feed18({
    event: 'result',
    result: {status: 'SUCCESS', response: '{"k_worker_question":"?"}', num_turns: 1, denied_actions: [{action: 'command'}]}
  });
  p18.resetTurn();
  feed18({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'run_command', parameters: {CommandLine: 'echo C'}}}
  });
  feed18({
    event: 'step_update',
    step_update: {step_index: 1, state: 'ERROR', error: 'Permission denied for command(echo A)'}
  });
  feed18({
    event: 'result',
    result: {status: 'SUCCESS', response: '', num_turns: 2, denied_actions: [{action: 'command'}]}
  });
  assert.deepEqual(
    p18.end().deniedTools.map(d => d.target).sort(),
    ['echo A', 'echo C']
  );
});

test('malformed denied_actions and primitive NDJSON lines never throw inside geminiProcess onChunk', {timeout: 3000}, async () => {
  const payload = [
    'null',
    '42',
    '[]',
    JSON.stringify({event: 'step_update', step_update: null}),
    JSON.stringify({event: 'step_update', step_update: []}),
    JSON.stringify({event: 'step_update', step_update: {step_index: 1, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {FilePath: 'keep.txt'}}}}),
    JSON.stringify({event: 'step_update', step_update: {step_index: [1], state: 'DONE', step_type: 'tool'}}),
    JSON.stringify({event: 'step_update', step_update: {step_index: {toString: null}, state: 'DONE', step_type: 'tool'}}),
    JSON.stringify({event: 'step_update', step_update: {step_index: 1, state: 'ERROR'}}),
    JSON.stringify({event: 'step_update', step_update: {step_index: 1, state: 'DONE', tool_info: 'bad'}}),
    JSON.stringify({event: 'step_update', step_update: {step_index: 2, state: 'ACTIVE', tool_info: []}}),
    JSON.stringify({event: 'result', result: {status: 'SUCCESS', response: 'a', denied_actions: {}}}),
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'ok',
        denied_actions: [
          null,
          123,
          {},
          {action: '   ', display_name: '\t\n'},
          {action: 123, display_name: {}},
          {action: 'command', display_name: 'RunCommand'}
        ]
      }
    })
  ].join('\n') + '\n';
  const fake = fakeSpawn(payload);
  const worker = make(fake);
  const res = await worker.run({task: 'malformed stream resilience', effort: 'low'});
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'ok');
  assert.deepEqual(res.toolErrors, [{tool: 'read_file', target: 'keep.txt', error: 'ERROR'}]);
  assert.deepEqual(res.deniedTools, [{tool: 'RunCommand', target: ''}]);
});
