'use strict';

// Termux runs this packaged source once per request with Node. Only JSON on stdin is user data.
const fs = require('node:fs');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const readline = require('node:readline');
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
// Only locally constructed, user-facing messages may leave the native process.
class PublicError extends Error {}

const GEMINI_POLICY = {
  agentMode: '',
  toolPermission: 'request-review',
  useG1Credits: false,
  permissions: {
    allow: [],
    ask: [],
    deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)']
  }
};

function childEnvironment(env) {
  const clean = {};
  for (const key of [
    'HOME',
    'PREFIX',
    'PATH',
    'TMPDIR',
    'ANDROID_ROOT',
    'ANDROID_DATA',
    'ANDROID_RUNTIME_ROOT',
    'ANDROID_I18N_ROOT',
    'ANDROID_TZDATA_ROOT',
    'LD_LIBRARY_PATH',
    'LD_PRELOAD',
    'LANG',
    'TZ'
  ]) {
    if (typeof env[key] === 'string') clean[key] = env[key];
  }
  clean.BROWSER = path.join(clean.PREFIX, 'bin/true');
  clean.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  clean.PROOT_NO_SECCOMP = '1';
  clean.SSL_CERT_FILE = path.join(clean.PREFIX, 'etc/tls/cert.pem');
  clean.SSL_CERT_DIR = path.join(clean.PREFIX, 'etc/tls/certs');
  return clean;
}

function command(provider, env, args) {
  if (provider === 'gemini') return [path.join(env.HOME, '.local/bin/agy'), args];
  if (provider !== 'gpt') throw new PublicError('手機不支援這個核心。');
  return [
    path.join(env.PREFIX, 'bin/proot'),
    [
      '-b',
      path.join(env.PREFIX, 'etc/resolv.conf') + ':/etc/resolv.conf',
      path.join(env.PREFIX, 'lib/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex'),
      '-c',
      'model_provider="openai"',
      '-c',
      'forced_login_method="chatgpt"',
      ...args
    ]
  ];
}

// Native diagnostics sometimes contain sign-in links, account identifiers or excerpts of the prompt.
function reason(text, fallback, cwd) {
  if (
    cwd &&
    /untrusted (?:project|workspace|directory)|(?:project|workspace|directory).*(?:not trusted|trust required)/i.test(
      text
    )
  ) {
    const leaf = path.basename(cwd);
    const folder = UUID.test(leaf) ? '~/.k-harness-phone/projects/' + leaf : '~/.k-harness-phone/probe';
    return '原生核心要求確認專案信任。請本人在 Termux 核對 ' + folder + '。';
  }
  if (/unauthenticat|not (?:logged|signed) in|login required|authenticat(?:ion)? required|401\b/i.test(text))
    return '手機核心要求登入，請在 Termux 由本人完成原訂閱的官方登入。';
  if (/quota|usage limit|rate limit|credits?.*exhaust|resource.exhausted|429\b/i.test(text))
    return '手機核心回報使用額度或請求速率限制。';
  if (/MCP[^\n]{0,120}(?:startup failed|failed to start|handshak|initializ)|(?:failed to start|handshak|initializ)[^\n]{0,120}MCP/i.test(text))
    return '手機核心與手機工具未能完成連線初始化。';
  if (/permission|denied|approval|sandbox/i.test(text)) return '手機核心拒絕這項權限或沙盒操作。';
  if (/invalid model|model.*not (?:found|recognized|available|supported)|model_not_found/i.test(text))
    return '手機核心無法使用所選的模型。';
  if (/no such file|not found.*executable|cannot access.*codex/i.test(text))
    return 'Termux 找不到所需的核心或相容套件。';
  if (/network|dns|certificate|connect(?:ion)? (?:refused|reset)|error sending request/i.test(text))
    return '手機核心回報連線、DNS 或憑證驗證失敗。';
  return fallback;
}

function inspect(provider, env, cwd, args, limit = 1024 * 1024) {
  const [exe, argv] = command(provider, env, args);
  const r = spawnSync(exe, argv, {cwd, env, encoding: 'utf8', maxBuffer: limit, timeout: 30000, windowsHide: true});
  if (r.error || r.status !== 0) {
    if (r.error?.code === 'ENOENT') throw new PublicError('Termux 找不到這個官方核心或 PRoot。');
    if (r.error?.code === 'ETIMEDOUT') throw new PublicError('手機核心檢查逾時，尚未送出訊息。');
    throw new PublicError(
      reason(
        String(r.stderr) + '\n' + String(r.stdout),
        '手機核心檢查失敗（退出碼 ' + (r.status ?? '未知') + '）。',
        cwd
      )
    );
  }
  return {stdout: r.stdout, stderr: r.stderr};
}

function verify(provider, env, cwd) {
  if (provider === 'gemini') {
    const help = inspect(provider, env, cwd, ['--help']);
    if (!/--settings[ \t]+Settings for this session only, never saved/i.test(help.stdout + help.stderr))
      throw new PublicError('這版手機 Antigravity 未提供本次對話專用的權限設定。');
  } else {
    const auth = inspect(provider, env, cwd, ['login', 'status']);
    if (!/^\s*Logged in using ChatGPT\s*$/im.test(auth.stdout + '\n' + auth.stderr))
      throw new PublicError('手機 Codex 沒有回報 ChatGPT 訂閱登入，請在 Termux 確認。');
  }
}

function modelCatalog(provider, text) {
  if (provider === 'gemini') {
    const models = [
      ...new Set(
        text
          .split(/\r?\n/)
          .map(line => line.trim().split(/\s/)[0])
          .filter(id => MODEL.test(id) && id.startsWith('gemini-'))
      )
    ];
    return {models};
  }
  const rows = JSON.parse(text).models;
  const efforts = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const slug = row?.slug;
    if (row?.visibility !== 'list' || typeof slug !== 'string' || !slug.startsWith('gpt-') || !MODEL.test(slug))
      continue;
    const levels = (efforts[slug] ??= []);
    if (!Array.isArray(row.supported_reasoning_levels)) continue;
    for (const level of row.supported_reasoning_levels) {
      const value = level?.effort;
      if (typeof value === 'string' && EFFORT.test(value) && !levels.includes(value)) levels.push(value);
    }
  }
  return {models: Object.keys(efforts), efforts};
}

function turnArgs(provider, model, session, screens, effort = '') {
  if (
    !MODEL.test(model) ||
    !model.startsWith(provider === 'gpt' ? 'gpt-' : 'gemini-') ||
    (session && !UUID.test(session))
  )
    throw new PublicError('模型或原生對話識別碼無法核對。');
  if (effort !== '' && (provider !== 'gpt' || typeof effort !== 'string' || !EFFORT.test(effort)))
    throw new PublicError('所選的推理程度無法套用到這個手機核心。');
  const hasTools = Array.isArray(screens?.names) && screens.names.length > 0;
  if (provider === 'gemini')
    return [
      '--settings',
      JSON.stringify(hasTools ? {...GEMINI_POLICY, permissions:{
        allow:screens.names.map(name => 'mcp(k_phone/' + name + ')'), ask:[],
        deny:GEMINI_POLICY.permissions.deny.filter(rule => rule !== 'mcp(*)')
      }} : GEMINI_POLICY),
      '--model',
      model,
      '--disable-slash-commands',
      '--print',
      '',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      ...(session ? ['--conversation', session] : [])
    ];
  return [
    '-a',
    'never',
    'exec',
    '--sandbox',
    'read-only',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--json',
    '--model',
    model,
    '-c',
    'web_search="disabled"',
    ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
    ...(hasTools ? screens.argv ?? [] : []),
    ...['shell_tool', 'unified_exec', 'code_mode', 'multi_agent', 'apps', 'plugins', 'hooks', 'browser_use'].flatMap(
      key => ['--disable', key]
    ),
    ...(session ? ['resume', session] : []),
    '-'
  ];
}

// A valid terminal receipt and the actual process exit are both required. A signal or missing JSON
// after the prompt was written cannot tell us whether the provider processed the turn.
function nativeTurn(provider, argv, text, previous, env, cwd, control, run = spawn) {
  return new Promise(resolve => {
    const [exe, args] = command(provider, env, argv);
    const child = run(exe, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    });
    let session = previous || '',
      mismatch = false,
      configurationError = '',
      parseLost = false,
      nativeStatus = '',
      detail = '',
      answer = '',
      diagnostic = '';
    let spawned = false,
      submitted = false,
      stopSent = false,
      seenSession = false;
    const interrupt = () => {
      control.closeScreen?.();
      if (!spawned || child.exitCode !== null || child.signalCode !== null || stopSent) return;
      try {
        // This live, directly owned group includes PRoot and its Codex child on Android.
        if (process.platform === 'win32') child.kill('SIGINT');
        else process.kill(-child.pid, 'SIGINT');
        stopSent = true;
      } catch {
        /* The final exit/receipt decides; never target a PID from a file. */
      }
    };
    control.onStop(interrupt);
    function bind(id) {
      if (!id) return;
      if (typeof id !== 'string' || !UUID.test(id) || (session && session !== id)) mismatch = true;
      else {
        session = id;
        seenSession = true;
      }
    }
    const lines = readline.createInterface({input: child.stdout, crlfDelay: Infinity});
    lines.on('line', line => {
      if (!line.trim()) return;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        parseLost = true;
        return;
      }
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        parseLost = true;
        return;
      }
      if (provider === 'gemini') {
        const event = e.event ?? e.type;
        if (event === 'init') {
          const config = e.init ?? e;
          bind(e.conversation_id ?? config.conversation_id);
          if (config.model && config.model !== argv[argv.indexOf('--model') + 1])
            configurationError = '原生核心回報的型號與這個房間不符。';
          if (config.permission_mode && config.permission_mode !== 'request-review')
            configurationError = '原生核心回報的權限與此次聊天設定不符。';
          if (configurationError) interrupt();
        }
        if (event !== 'result') return;
        control.closeScreen?.();
        const result = e.result ?? e;
        bind(result.conversation_id);
        if (typeof result.response === 'string') answer = result.response;
        nativeStatus =
          {SUCCESS: 'completed', ERROR: 'failed', CANCELED: 'stopped', INTERRUPTED: 'stopped'}[result.status] ||
          'unknown';
        detail = typeof result.error === 'string' ? result.error : '';
      } else {
        if (e.type === 'thread.started') bind(e.thread_id);
        if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string')
          answer = (answer ? answer + '\n' : '') + e.item.text;
        if (e.type === 'turn.completed') { nativeStatus = 'completed'; control.closeScreen?.(); }
        if (e.type === 'turn.failed') {
          control.closeScreen?.();
          nativeStatus = 'failed';
          detail = e.error?.message || '';
        }
        if (e.type === 'error') detail = e.message || detail;
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      diagnostic = (diagnostic + chunk).slice(-8192);
    });
    child.stdin.on('error', () => {
      /* final output may still follow EPIPE */
    });
    child.on('spawn', () => {
      spawned = true;
      if (control.stopped()) {
        interrupt();
        child.stdin.end();
        return;
      }
      submitted = true;
      child.stdin.end(provider === 'gemini' ? JSON.stringify({event: 'user', message: {content: text}}) + '\n' : text);
    });
    child.once('error', err => {
      if (!spawned) detail = err.code === 'ENOENT' ? 'no such file' : '';
    });
    child.once('exit', () => control.closeScreen?.());
    child.once('close', exitCode => {
      control.closeScreen?.();
      let status = nativeStatus,
        error = '';
      if (configurationError) {
        status = 'unknown';
        error = configurationError;
      } else if (mismatch || parseLost) {
        status = 'unknown';
        error = '原生回傳不完整或對話識別碼不符。';
      } else if (!spawned) {
        status = 'failed';
        error = reason(detail, 'Termux 無法啟動所選的手機核心。');
      } else if (!submitted && control.stopped()) status = 'stopped';
      else if (status === 'stopped') error = '';
      else if (status === 'failed') error = reason(detail || diagnostic, '原生核心回報回合失敗。', cwd);
      else if (status === 'completed' && exitCode === 0 && seenSession && answer.trim()) error = '';
      else {
        status = 'unknown';
        if (nativeStatus === 'completed' && answer.trim() && exitCode !== 0)
          error = 'AI 已有回覆，但手機程序未正常結束，先前送出的操作仍需核對。';
        else if (stopSent)
          error = '已要求停止，手機上的執行程序已結束。未取得完整的最終結果，先前送出的操作仍需核對。';
        else error = reason(detail || diagnostic, '未取得完整的原生對話結果。', cwd);
      }
      resolve({
        status,
        processExited: true,
        error,
        output: mismatch || configurationError ? '' : answer,
        session: mismatch || configurationError ? '' : session,
        exitCode
      });
    });
  });
}

function cancellation(dir, id) {
  const flag = path.join(dir, id + '.stop');
  let callback = () => {};
  const stopped = () => fs.existsSync(flag);
  const watcher = fs.watch(dir, (event, file) => {
    if ((!file || String(file) === id + '.stop') && stopped()) callback();
  });
  return {
    stopped,
    onStop(fn) {
      callback = fn;
      if (stopped()) fn();
    },
    close() {
      watcher.close();
      try {
        fs.unlinkSync(flag);
      } catch {
        /* A stale flag can only address this never-reused request. */
      }
    }
  };
}

// WebRTC carries microphone audio directly. The phone's signed-in Codex owns signaling only.
async function dictate(input, env, cwd, link, run = spawn) {
  const {signal} = link;
  const [exe, args] = command('gpt', env, ['app-server', '--stdio']);
  const child = run(exe, args, {cwd, env, detached:process.platform !== 'win32', stdio:['pipe','pipe','ignore']});
  const lines = readline.createInterface({input:child.stdout, crlfDelay:Infinity});
  const failure = new PublicError('手機 GPT 訂閱聽寫未能連線或意外中斷。');
  let serial=0, threadId, pending, answered=false, ended=false, done;
  const outcome = new Promise(resolve=>{done=resolve;});
  const end = ok => {
    ended=true;
    pending?.reject(failure);
    done(ok);
  };
  const abort=()=>end(true);
  const timer=setTimeout(()=>end(false),30000);
  const send=msg=>child.stdin.write(JSON.stringify(msg)+'\n');
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    if (ended || signal.aborted) return reject(failure);
    pending={resolve,reject,id:++serial};
    send({method,params,id:serial});
  });
  const closed=new Promise(resolve=>child.once('close',()=>{end(false);resolve();}));
  child.on('error',()=>end(false));
  child.stdin.on('error',()=>end(false));
  signal.addEventListener('abort',abort,{once:true});
  lines.on('line',line=>{
    if (ended) return;
    try {
      const msg=JSON.parse(line);
      if (msg.method && msg.id != null) {
        send({id:msg.id,error:{code:-32601,message:'No tools in dictation'}});
      } else if (pending && msg.id===pending.id) {
        const p=pending;
        pending=null;
        if (msg.error) p.reject(failure); else p.resolve(msg.result);
      } else if (threadId && msg.params?.threadId===threadId) {
        if (msg.method==='thread/realtime/sdp' && !answered) {
          const sdp=msg.params.sdp;
          if (typeof sdp!=='string' || !sdp.startsWith('v=0') || sdp.length>65536) return end(false);
          answered=true;
          clearTimeout(timer);
          link.answer(sdp);
        }
        if (msg.method==='thread/realtime/error') end(false);
        if (msg.method==='thread/realtime/closed') end(answered);
      }
    } catch { end(false); }
  });
  try {
    await rpc('initialize',{clientInfo:{name:'k_harness_phone',version:'1.0.14'},capabilities:{experimentalApi:true}});
    send({method:'initialized'});
    if ((await rpc('account/read',{refreshToken:false}))?.account?.type!=='chatgpt')
      throw new PublicError('請先在手機 Termux 登入 ChatGPT 訂閱。');
    const {config}=await rpc('config/read',{includeLayers:false});
    const prompt='只將使用者原話聽寫成臺灣繁體中文，包含口述指令。不回答、不執行也不委派。拼寫參考：DeepSeek、DeepSeek Harness、Claude、Sonnet、Haiku、Antigravity、Grok、Gemma、K Harness。';
    const {thread}=await rpc('thread/start',{
      ephemeral:true,environments:[],sandbox:'read-only',approvalPolicy:'never',
      modelProvider:'openai',allowProviderModelFallback:false,dynamicTools:[],
      developerInstructions:prompt,baseInstructions:prompt,
      config:{project_doc_max_bytes:0,web_search:'disabled',memories:{use_memories:false,generate_memories:false},
        features:{shell_tool:false,unified_exec:false,apps:false,multi_agent:false,plugins:false,hooks:false,
          goals:false,browser_use:false,tool_suggest:false,code_mode:false,skill_search:false},
        mcp_servers:Object.fromEntries(Object.keys(config.mcp_servers??{}).map(n=>[n,{enabled:false,command:process.execPath,args:['--version']}]))}
    });
    threadId=thread?.id;
    if (!UUID.test(threadId)) throw failure;
    await rpc('thread/realtime/start',{threadId,version:'v3',outputModality:'audio',transport:{type:'webrtc',sdp:input.sdp},
      includeStartupContext:false,clientManagedHandoffs:true,prompt});
    if (!await outcome) throw failure;
    return {status:'closed'};
  } finally {
    signal.removeEventListener('abort',abort);
    clearTimeout(timer);
    ended=true;
    if (threadId && child.stdin.writable) send({id:++serial,method:'thread/realtime/stop',params:{threadId}});
    child.stdin.end();
    const kill=setTimeout(()=>{
      try {
        if (process.platform==='win32') child.kill();
        else if (child.pid && child.exitCode===null && child.signalCode===null) process.kill(-child.pid,'SIGKILL');
      } catch { /* Already exited. */ }
    },4000);
    await closed;
    clearTimeout(kill);
  }
}

async function handle(input, env) {
  const {op, id, provider, project, model, session, text} = input;
  if (!UUID.test(id) || !['gemini', 'gpt'].includes(provider) || !['models', 'turn', 'stop','dictate'].includes(op))
    throw new PublicError('手機核心要求格式錯誤。');
  const base = path.join(env.HOME, '.k-harness-phone');
  const stops = path.join(base, 'stops');
  fs.mkdirSync(stops, {recursive: true, mode: 0o700});
  if (op === 'stop') {
    fs.closeSync(fs.openSync(path.join(stops, id + '.stop'), 'a', 0o600));
    return {status: 'requested'};
  }
  const cwd = op === 'turn' && UUID.test(project) ? path.join(base, 'projects', project) : path.join(base, 'probe');
  fs.mkdirSync(cwd, {recursive: true, mode: 0o700});
  if (op==='dictate') {
    if (provider!=='gpt' || typeof input.sdp!=='string' || !input.sdp.startsWith('v=0') || input.sdp.length>65536)
      throw new PublicError('無法確認聽寫連線。');
    const screen = typeof kPhoneScreenModule === 'function' ? kPhoneScreenModule() : require('./phone-screen.cjs');
    const link=await screen.relay(env,id,input.address,undefined,undefined,true);
    try { return await dictate(input,env,cwd,link); } finally { link.close(); }
  }
  verify(provider, env, cwd);
  if (op === 'models') {
    const result = inspect(
      provider,
      env,
      cwd,
      provider === 'gemini' ? ['models'] : ['debug', 'models'],
      24 * 1024 * 1024
    );
    const catalog = modelCatalog(provider, result.stdout);
    if (!catalog.models.length) throw new PublicError('原生核心未列出可選模型。');
    return {status: 'ready', ...catalog};
  }
  if (!UUID.test(project) || typeof text !== 'string' || !text.trim()) throw new PublicError('手機對話資料不完整。');
  const control = cancellation(stops, id);
  let relay, screens, toolNotice = input.screenUnavailable ? '本回合無法建立手機工具連線。' : '';
  control.closeScreen = () => relay?.close();
  control.onStop(control.closeScreen);
  try {
    if (control.stopped()) return {status: 'stopped', output: '', error: '', exitCode: null};
    if (input.screen) {
      const screen = typeof kPhoneScreenModule === 'function' ? kPhoneScreenModule() : require('./phone-screen.cjs');
      try {
        relay = await screen.relay(env, id, input.screen, undefined, cwd);
        delete input.screen;
        if (!relay.names?.length) throw Error('no phone tools enabled');
        const argv = await screen.config(provider, env, cwd, relay.names);
        screens = {names:relay.names, argv};
        env = {...env, K_PHONE_TOOL_SOCKET:relay.socketPath};
      } catch {
        control.closeScreen();
        toolNotice = '這個回合僅提供聊天。手機工具的連線或 MCP 設定未能核對。';
      }
    }
    if (control.stopped()) return {status:'stopped', output:'', error:'', exitCode:null};
    const argv = turnArgs(provider, model, session, screens, input.effort);
    const result = await nativeTurn(provider, argv, text, session, env, cwd, control);
    if (toolNotice) result.toolNotice = toolNotice;
    return result;
  } finally {
    control.closeScreen();
    control.close();
  }
}

function encode(result) {
  // Stay below Termux's combined 100 KB result budget even after quoting, for all Unicode inputs.
  if (typeof result.output === 'string') {
    let chars = result.output.length;
    while (Buffer.byteLength(JSON.stringify(result)) > 85000 && chars > 0) {
      chars = Math.floor(chars * 0.75);
      result.output = result.output.slice(0, chars) + '\n（畫面輸出已截短）';
    }
  }
  return JSON.stringify(result);
}

if (process.argv[1] === 'k-phone-core') {
  (async () => {
    let input;
    try {
      input = JSON.parse(fs.readFileSync(0, 'utf8'));
      const result = await handle(input, childEnvironment(process.env));
      process.stdout.write(encode({id: input.id, op: input.op, provider: input.provider, ...result}));
    } catch (e) {
      const safe = e instanceof PublicError ? e.message : '手機核心驅動無法處理這次要求。';
      process.stdout.write(
        JSON.stringify({id: input?.id, op: input?.op, provider: input?.provider, status: 'failed', error: safe})
      );
    }
  })();
}
module.exports = {
  childEnvironment, command, models: (provider, text) => modelCatalog(provider, text).models,
  turnArgs, verify, nativeTurn, cancellation, handle, encode, dictate
};
