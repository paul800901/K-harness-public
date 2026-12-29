import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {scratchBase} from './scratch.mjs';
import core from '../android/assets/termux/phone-core.cjs';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';

test('phone dictation requires a subscription and cannot start a tool turn', async () => {
  for (const auth of ['apiKey','chatgpt']) {
    const seen=[], answers=[];
    const controller=new AbortController();
    function fake(exe,args) {
      assert.deepEqual(args.slice(-2),['app-server','--stdio']);
      const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      const reply=msg=>child.stdout.write(JSON.stringify(msg)+'\n');
      child.stdin.on('end',()=>{child.stdout.end();child.emit('close',0);});
      child.stdin.on('data',line=>{
        const packet=JSON.parse(line);
        const {id,method,params}=packet;
        seen.push(packet);
        if (method==='initialized'||method==='thread/realtime/stop'||packet.error) return;
        if (method==='initialize') reply({id,result:{}});
        if (method==='account/read') reply({id,result:{account:{type:auth}}});
        if (method==='config/read') reply({id,result:{config:{mcp_servers:{sample:{enabled:true}}}}});
        if (method==='thread/start') reply({id,result:{thread:{id:session}}});
        if (method==='thread/realtime/start') {
          assert.equal(params.clientManagedHandoffs,true);
          assert.equal(params.includeStartupContext,false);
          assert.deepEqual(params.transport,{type:'webrtc',sdp:'v=0 offer'});
          reply({id,result:{}});
          reply({method:'item/tool/call',id:98,params:{threadId:session}});
          for (const threadId of [other,session,session])
            reply({method:'thread/realtime/sdp',params:{threadId,sdp:'v=0 '+threadId}});
          reply({method:'thread/realtime/closed',params:{threadId:session}});
        }
      });
      return child;
    }
    const outcome=core.dictate({sdp:'v=0 offer'},env,scratchBase,{signal:controller.signal,answer:s=>answers.push(s)},fake);
    if(auth==='apiKey'){
      await assert.rejects(outcome,/訂閱/);
      assert.equal(seen.some(m=>m.method==='thread/start'),false);
      assert.deepEqual(answers,[]);
    } else {
      assert.deepEqual(await outcome,{status:'closed'});
      const p=seen.find(m=>m.method==='thread/start').params;
      assert.equal(p.ephemeral,true);
      assert.equal(p.sandbox,'read-only');
      assert.equal(p.config.mcp_servers.sample.enabled,false);
      assert.equal(p.config.features.shell_tool,false);
      assert.deepEqual(answers,['v=0 '+session]);
      assert.equal(seen.find(m=>m.id===98).error.code,-32601);
      assert.equal(seen.some(m=>m.method==='turn/start'),false);
    }
  }
});

const env = {HOME: scratchBase, PREFIX: path.join(scratchBase, 'usr')};
const session = '216cb289-4c11-4ae2-9104-60b07d7374ad';
const other = '5a760411-f24a-4fc2-9206-816389cbc778';
const text = '多行 "文字"\n$(echo literal) — 😀';
const quiet = {stopped: () => false, onStop() {}};
function peer(provider, events, {previous, code = 0, diagnostic = '', control = quiet, onInput} = {}) {
  const capture = [];
  const run = (exe, argv, options) => {
    capture.push({exe, argv, cwd: options.cwd});
    const source = [
      "const fs=require('node:fs'); const input=fs.readFileSync(0,'utf8');",
      'const expected=JSON.parse(process.argv[1]);',
      "if (input !== expected) {process.stderr.write('wrong stdin'); process.exit(92);}",
      'process.stdout.write(JSON.parse(process.argv[2]));',
      'process.stderr.write(JSON.parse(process.argv[3])); process.exitCode=Number(process.argv[4]);'
    ].join('\n');
    const input = provider === 'gemini' ? JSON.stringify({event: 'user', message: {content: text}}) + '\n' : text;
    onInput?.(input);
    return spawn(
      process.execPath,
      [
        '-e',
        source,
        '--',
        JSON.stringify(input),
        JSON.stringify(events.map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n'),
        JSON.stringify(diagnostic),
        String(code)
      ],
      {...options, env: {}, windowsHide: true}
    );
  };
  const model = provider === 'gemini' ? 'gemini-test-high' : 'gpt-test';
  return {
    capture,
    result: core.nativeTurn(
      provider,
      core.turnArgs(provider, model, previous),
      text,
      previous,
      env,
      scratchBase,
      control,
      run
    )
  };
}

test('fixed native entry points use the Termux HOME, DNS and certificate, with no API or override environment', () => {
  const clean = core.childEnvironment({
    ...env,
    PATH: 'native-path',
    GEMINI_API_KEY: 'fixture',
    OPENAI_API_KEY: 'fixture',
    NODE_OPTIONS: 'fixture',
    GOOGLE_APPLICATION_CREDENTIALS: 'fixture',
    OPENAI_BASE_URL: 'fixture',
    CODEX_HOME: 'fixture'
  });
  for (const key of [
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'CODEX_HOME',
    'NODE_OPTIONS',
    'GOOGLE_APPLICATION_CREDENTIALS'
  ])
    assert.equal(Object.hasOwn(clean, key), false);
  assert.equal(clean.HOME, env.HOME);
  assert.equal(clean.PROOT_NO_SECCOMP, '1');
  assert.equal(clean.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(clean.SSL_CERT_FILE, path.join(env.PREFIX, 'etc/tls/cert.pem'));
  assert.equal(
    core.command('gemini', clean, [])[0],
    path.join(env.HOME, '.local/bin/agy')
  );
  const [proot, argv] = core.command('gpt', clean, []);
  assert.equal(proot, path.join(env.PREFIX, 'bin/proot'));
  assert.equal(argv[1], path.join(env.PREFIX, 'etc/resolv.conf') + ':/etc/resolv.conf');
  assert.ok(argv.includes('forced_login_method="chatgpt"'));
  assert.throws(() => core.command('claude', clean, []));
});

test('the native catalog excludes hidden rows and foreign providers; no guessed default or effort', () => {
  assert.deepEqual(
    core.models(
      'gemini',
      'Models:\ngemini-demo-high (high)\ngemini-demo-low Low\nclaude-no ignored\ngemini-demo-high duplicate'
    ),
    ['gemini-demo-high', 'gemini-demo-low']
  );
  assert.deepEqual(
    core.models(
      'gpt',
      JSON.stringify({
        models: [
          {slug: 'gpt-visible', visibility: 'list'},
          {slug: 'gpt-hidden', visibility: 'hide'},
          {slug: 'other', visibility: 'list'},
          {slug: 'gpt-visible', visibility: 'list'}
        ]
      })
    ),
    ['gpt-visible']
  );
  assert.throws(() => core.turnArgs('gemini', 'gpt-exact', null));
  assert.throws(() => core.turnArgs('gpt', 'gpt-exact', '--last'));
  const agy = core.turnArgs('gemini', 'gemini-demo-high', session);
  assert.deepEqual(agy.slice(-2), ['--conversation', session]);
  const policy = JSON.parse(agy[agy.indexOf('--settings') + 1]);
  for (const rule of ['command(*)', 'write_file(*)', 'mcp(*)']) assert.ok(policy.permissions.deny.includes(rule));
  assert.equal(policy.useG1Credits, false);
  assert.equal(agy.includes('--dangerously-skip-permissions'), false);
  const gpt = core.turnArgs('gpt', 'gpt-exact', session);
  assert.deepEqual(gpt.slice(-3), ['resume', session, '-']);
  assert.ok(gpt.includes('read-only') && gpt.includes('never') && gpt.includes('--ignore-user-config'));
  for (const feature of ['shell_tool', 'unified_exec', 'plugins', 'apps', 'hooks', 'multi_agent'])
    assert.equal(gpt[gpt.indexOf(feature) - 1], '--disable');
});

for (const provider of ['gemini', 'gpt']) {
  test(
    provider +
      ' sends literal stdin, binds the native session and displays a real terminal receipt from the fixture process',
    async () => {
      const events =
        provider === 'gemini'
          ? [
              {event: 'init', conversation_id: session},
              {event: 'result', result: {conversation_id: session, status: 'SUCCESS', response: '原生回覆'}}
            ]
          : [
              {type: 'thread.started', thread_id: session},
              {type: 'item.completed', item: {type: 'agent_message', text: '原生回覆'}},
              {type: 'turn.completed'}
            ];
      const {capture, result} = peer(provider, events, {previous: session});
      assert.deepEqual(await result, {status: 'completed', processExited: true, error: '', output: '原生回覆', session, exitCode: 0});
      assert.equal(capture.length, 1);
      assert.equal(
        capture[0].argv.some(v => v.includes(text)),
        false
      );
      assert.equal(capture[0].cwd, scratchBase);
    }
  );
}

test('a terminal from another session, malformed JSON, missing native ID or nonzero success exit cannot complete a resumed turn', async () => {
  const done = {event: 'result', result: {status: 'SUCCESS', response: '資料'}};
  for (const [events, code] of [
    [[{event: 'init', conversation_id: other}, done], 0],
    [[null, done], 0],
    [[done], 0],
    [[{event: 'init', conversation_id: session}, 'not-json', done], 0],
    [[{event: 'init', conversation_id: session}, done], 3]
  ]) {
    const {result, capture} = peer('gemini', events, {previous: session, code});
    assert.equal((await result).status, 'unknown');
    assert.equal(capture.length, 1);
  }
});

test('a conflicting model or permission reported by Antigravity cannot become a successful answer', async () => {
  const result = {event: 'result', result: {status: 'SUCCESS', response: 'wrong', conversation_id: session}};
  for (const init of [{model: 'gemini-other'}, {model: 'gemini-test-high', permission_mode: 'always-proceed'}]) {
    const reply = await peer('gemini', [{event: 'init', init}, result]).result;
    assert.equal(reply.status, 'unknown');
    assert.equal(reply.session, '');
    assert.equal(reply.output, '');
  }
});

test('Gemini binds its top-level init conversation_id even when model and permissions are nested', async () => {
  const init = {model: 'gemini-test-high', permission_mode: 'request-review'};
  const result = {event: 'result', result: {conversation_id: session, status: 'SUCCESS', response: '回覆'}};
  const expected = await peer('gemini', [{event: 'init', conversation_id: session, init}, result], {previous: session}).result;
  assert.equal(expected.status, 'completed');
  const wrong = await peer('gemini', [{event: 'init', conversation_id: other, init}, result], {previous: session}).result;
  assert.equal(wrong.status, 'unknown');
  assert.equal(wrong.processExited, true);
  assert.equal(wrong.session, '');
  assert.equal(wrong.output, '');
});

test('failure is localized and partial text or a terminated command is never claimed as completion', async () => {
  const prefix = [
    {type: 'thread.started', thread_id: session},
    {type: 'item.completed', item: {type: 'agent_message', text: '部分'}}
  ];
  const failed = await peer(
    'gpt',
    [...prefix, {type: 'turn.failed', error: {message: 'quota exceeded for private@example.invalid'}}],
    {code: 1}
  ).result;
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /額度/);
  assert.doesNotMatch(failed.error, /private/);
  const lost = await peer('gpt', prefix, {code: 1}).result;
  assert.equal(lost.status, 'unknown');
  assert.equal(lost.processExited, true);
  assert.equal(lost.output, '部分');
  const cancelled = await peer('gemini', [{event: 'result', result: {conversation_id: session, status: 'CANCELED'}}])
    .result;
  assert.equal(cancelled.status, 'stopped');
});

test('MCP startup failure after input was sent is localized and never triggers another native turn', async () => {
  const {result,capture}=peer('gpt',[],{code:1,diagnostic:'MCP client for k_phone failed to start: handshaking with MCP server failed at private-identifier'});
  const reply=await result;
  assert.equal(reply.status,'unknown');
  assert.match(reply.error,/手機工具.*初始化/);
  assert.doesNotMatch(reply.error,/private-identifier/);
  assert.equal(capture.length,1);
});

test('stop signals address only their own random work id, including a stop before creation of the listener', async () => {
  const dir = mkdtempSync(path.join(scratchBase, 'stop-')),
    id = randomUUID();
  writeFileSync(path.join(dir, id + '.stop'), '');
  const c = core.cancellation(dir, id);
  let seen = 0;
  try {
    c.onStop(() => seen++);
    assert.equal(seen, 1);
    assert.equal(c.stopped(), true);
    const otherJob = core.cancellation(dir, randomUUID());
    try {
      assert.equal(otherJob.stopped(), false);
    } finally {
      otherJob.close();
    }
  } finally {
    c.close();
  }
  assert.equal(existsSync(path.join(dir, id + '.stop')), false);
});

test(
  'a live stop waits for the subprocess exit and keeps a missing terminal receipt unknown',
  {timeout: 8000},
  async t => {
    const dir = mkdtempSync(path.join(scratchBase, 'signal-')),
      id = randomUUID();
    const control = core.cancellation(dir, id);
    let started, child;
    const ready = new Promise(resolve => {
      started = resolve;
    });
    const run = (_exe, _args, opts) => {
      const script =
        "require('node:fs').readFileSync(0,'utf8'); process.stderr.write('ready'); setInterval(()=>{},1000);";
      child = spawn(process.execPath, ['-e', script], {...opts, env: {}});
      child.stderr.once('data', started);
      return child;
    };
    t.after(() => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      control.close();
    });
    const result = core.nativeTurn(
      'gpt',
      core.turnArgs('gpt', 'gpt-test', null),
      text,
      '',
      env,
      scratchBase,
      control,
      run
    );
    await ready;
    writeFileSync(path.join(dir, id + '.stop'), '');
    const ended = await result;
    assert.equal(ended.status, 'unknown');
    assert.match(ended.error, /已要求停止.*程序已結束.*仍需核對/);
    assert.equal(ended.processExited,true);
  }
);

test('completed output plus an abnormal exit is preserved for verification, never reported as missing or successful', async () => {
  for (const provider of ['gpt','gemini']) {
    const events = provider === 'gpt'
      ? [{type:'thread.started',thread_id:session},{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed'}]
      : [{event:'result',result:{status:'SUCCESS',conversation_id:session,response:text}}];
    const ended = await peer(provider,events,{code:130}).result;
    assert.equal(ended.status,'unknown');
    assert.equal(ended.processExited,true);
    assert.equal(ended.output,text);
    assert.match(ended.error,/已有回覆.*未正常結束/);
    const partial = await peer(provider,[...events,'{'],{code:130}).result;
    assert.equal(partial.status,'unknown');
    assert.match(partial.error,/回傳不完整/);
  }
});

test('the actual packaged Node entry accepts one background stop and never puts untrusted text into a program argument', () => {
  const program = readFileSync(new URL('../android/assets/termux/phone-core.cjs', import.meta.url), 'utf8');
  const request = {id: randomUUID(), op: 'stop', provider: 'gpt'};
  const result = spawnSync(process.execPath, ['-e', program, '--', 'k-phone-core'], {
    cwd: scratchBase,
    env,
    encoding: 'utf8',
    input: JSON.stringify(request)
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {...request, status: 'requested'});
  assert.equal(existsSync(path.join(env.HOME, '.k-harness-phone/stops', request.id + '.stop')), true);
  assert.equal(result.stderr, '');
});

// Exercise the complete packaged command on this host. Only the two official executable paths are
// redirected to a local fixture. The actual driver still serializes inputs, invokes both checks,
// launches a child process and writes its single JSON reply on stdout.
test('packaged entry runs both provider catalogs, turns, resumes and rejects an incompatible CLI before submission', () => {
  const home = mkdtempSync(path.join(scratchBase, 'entry-'));
  const prefix = path.join(home, 'usr');
  const preload = path.join(home, 'redirect.cjs');
  const fixture = path.join(home, 'fixture.cjs');
  const codexCatalog = {models: [
    {slug: 'gpt-test', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [
      {effort: 'low', description: 'Fast responses'},
      {effort: 'high', description: 'Deeper reasoning'},
      {effort: 'low', description: 'Duplicate'},
      {effort: 'malformed value'}, {effort: 3}, null
    ]},
    {slug: 'gpt-no-options', visibility: 'list', default_reasoning_level: 'medium'},
    {slug: 'gpt-other', visibility: 'list', supported_reasoning_levels: [{effort: 'medium'}]},
    {slug: 'gpt-hidden', visibility: 'hide', supported_reasoning_levels: [{effort: 'high'}]}
  ]};
  writeFileSync(
    preload,
    [
      "const cp=require('node:child_process'),path=require('node:path');",
      "const fake=path.join(process.env.HOME,'fixture.cjs');",
      "for (const name of ['spawn','spawnSync']) { const run=cp[name]; cp[name]=(exe,argv,options)=>{",
      "const provider=path.basename(exe)==='proot'?'gpt':path.basename(exe)==='agy'?'gemini':null;",
      "if(!provider)throw Error('unexpected executable');return run(process.execPath,[fake,provider,...argv],options);};}"
    ].join('\n')
  );
  writeFileSync(
    fixture,
    [
      "const fs=require('node:fs'),path=require('node:path'),[provider,...args]=process.argv.slice(2),home=process.env.HOME;",
      'const covered=v=>args.includes(v);',
      "if(covered('--help')){console.log(fs.existsSync(path.join(home,'incompatible'))?'old version':'--settings    Settings for this session only, never saved');}",
      "else if(covered('login'))console.log(fs.existsSync(path.join(home,'incompatible'))?'API key':'Logged in using ChatGPT');",
      `else if(covered('models'))console.log(provider==='gpt'?JSON.stringify(${JSON.stringify(codexCatalog)}):'gemini-test-high  High');`,
      "else {const body=fs.readFileSync(0,'utf8');const message=provider==='gpt'?body:JSON.parse(body).message.content;",
      "const session='216cb289-4c11-4ae2-9104-60b07d7374ad'; fs.appendFileSync(path.join(home,'turns'),JSON.stringify({provider,args,message})+'\\n');",
      "const line=v=>console.log(JSON.stringify(v)); if(provider==='gemini'){line({event:'init',init:{model:'gemini-test-high',permission_mode:'request-review'}});",
      "line({event:'result',result:{conversation_id:session,status:'SUCCESS',response:message}});}else{line({type:'thread.started',thread_id:session});",
      "line({type:'item.completed',item:{type:'agent_message',text:message}});line({type:'turn.completed'});}}"
    ].join('\n')
  );
  const program = readFileSync(new URL('../android/assets/termux/phone-screen.cjs', import.meta.url), 'utf8') +
    readFileSync(new URL('../android/assets/termux/phone-core.cjs', import.meta.url), 'utf8');
  const programFile = path.join(home, 'packed-driver.cjs');
  writeFileSync(programFile, program);
  function request(provider, fields) {
    const input = {id: randomUUID(), provider, ...fields};
    const r = spawnSync(process.execPath, ['-r', preload, '-e', "eval(require('node:fs').readFileSync(process.argv[2], 'utf8'))", '--', 'k-phone-core', programFile], {
      cwd: home,
      env: {HOME: home, PREFIX: prefix},
      input: JSON.stringify(input),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    });
    assert.equal(r.status, 0, r.stderr);
    const packet = JSON.parse(r.stdout);
    assert.deepEqual([packet.id, packet.provider, packet.op], [input.id, input.provider, input.op]);
    return packet;
  }
  const project = randomUUID();
  for (const provider of ['gemini', 'gpt']) {
    const listed = request(provider, {op: 'models'});
    assert.equal(listed.status, 'ready');
    const [model] = listed.models;
    if (provider === 'gpt') {
      assert.deepEqual(listed.models, ['gpt-test', 'gpt-no-options', 'gpt-other']);
      assert.deepEqual(listed.efforts, {'gpt-test': ['low', 'high'], 'gpt-no-options': [], 'gpt-other': ['medium']});
    } else {
      assert.deepEqual(listed.models, ['gemini-test-high']);
      assert.equal(Object.hasOwn(listed, 'efforts'), false);
    }
    const first = request(provider, {op: 'turn', project, model, text, ...(provider === 'gpt' ? {effort: 'low'} : {})});
    assert.deepEqual([first.status, first.session, first.output], ['completed', session, text]);
    const next = request(provider, {op: 'turn', project, model, session: first.session, text: '請接續',
      effort: provider === 'gpt' ? 'high' : ''});
    assert.equal(next.status, 'completed');
    assert.equal(next.output, '請接續');
  }
  for (const fields of [{}, {effort: ''}]) {
    assert.equal(request('gpt', {op: 'turn', project, model: 'gpt-test', text, ...fields}).status, 'completed');
  }
  const emptyProject = randomUUID();
  const unavailable = request('gemini', {op:'turn', project:emptyProject, model:'gemini-test-high', text,
    screenUnavailable:true});
  assert.equal(unavailable.status,'completed');
  assert.match(unavailable.toolNotice,/手機工具/);
  const empty = request('gemini', {op:'turn', project:emptyProject, model:'gemini-test-high', text,
    screen:{port:1,nonce:'A'.repeat(43)+'=',filesEnabled:false,screenEnabled:false}});
  assert.equal(empty.status,'completed');
  assert.match(empty.toolNotice,/手機工具/);
  assert.equal(existsSync(path.join(home,'.k-harness-phone/projects',emptyProject,'.agents/mcp_config.json')),false);
  for (const [provider, model, effort] of [
    ['gpt', 'gpt-test', 'low"\nother=1'], ['gpt', 'gpt-test', ['high']], ['gpt', 'gpt-test', null],
    ['gemini', 'gemini-test-high', 'high']
  ]) {
    const rejected = request(provider, {op: 'turn', project, model, effort, text: '禁止送出'});
    assert.equal(rejected.status, 'failed');
    assert.match(rejected.error, /推理程度/);
  }
  writeFileSync(path.join(home, 'incompatible'), '');
  for (const provider of ['gemini', 'gpt']) {
    const denied = request(provider, {
      op: 'turn',
      project,
      model: provider === 'gpt' ? 'gpt-test' : 'gemini-test-high',
      text: '禁止送出'
    });
    assert.equal(denied.status, 'failed');
    assert.match(denied.error, /登入|權限設定/);
  }
  const turns = readFileSync(path.join(home, 'turns'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(turns.length, 8);
  assert.ok(turns[1].args.includes('--conversation') && turns[1].args.includes(session));
  assert.ok(turns[3].args.includes('resume') && turns[3].args.includes(session));
  assert.equal(turns[0].message, turns[2].message);
  for (const [i, expected] of [null, null, 'low', 'high', null, null].entries()) {
    const {args} = turns[i];
    assert.equal(args[args.indexOf('--model') + 1], i < 2 ? 'gemini-test-high' : 'gpt-test');
    const overrides = args.filter(arg => arg.startsWith('model_reasoning_effort='));
    assert.deepEqual(overrides, expected ? ['model_reasoning_effort=' + JSON.stringify(expected)] : []);
    if (expected) assert.equal(args[args.indexOf(overrides[0]) - 1], '-c');
  }
  for (const {args} of turns.slice(6)) {
    const permissions=JSON.parse(args[args.indexOf('--settings')+1]).permissions;
    assert.ok(permissions.deny.includes('mcp(*)'));
    assert.deepEqual(permissions.allow,[]);
  }
});

test('long Unicode replies stay inside the Termux transaction budget and clearly mark the display limit', () => {
  const packet = JSON.parse(core.encode({status: 'completed', session, output: '𠮷\\"漢字'.repeat(30000)}));
  assert.ok(Buffer.byteLength(JSON.stringify(packet)) <= 85000);
  assert.match(packet.output, /畫面輸出已截短/);
  assert.equal(packet.status, 'completed');
});

test('SQLite runs the storage migration against prior turns and keeps unresolved Termux rows across restart', () => {
  const java = readFileSync(new URL('../android/src/tw/k/harness/PhoneBackend.java', import.meta.url), 'utf8');
  const setup = java.slice(java.indexOf('db.beginTransaction()'), java.indexOf('db.setTransactionSuccessful()'));
  const sql = Array.from(setup.matchAll(/db\.execSQL\("([^"]+)"\)/g), m => m[1]);
  const db = new DatabaseSync(':memory:');
  try {
    for (const q of sql.filter(q => q.startsWith('CREATE TABLE'))) db.exec(q);
    db.exec(
      "INSERT INTO projects VALUES ('p','工作'); INSERT INTO rooms VALUES ('old','p','舊房','old-thread'), ('empty','p','空房',NULL);"
    );
    db.exec(
      "INSERT INTO runs (id,roomId,requestId,kind,text,status) VALUES ('r','old','req','message','原文','running')"
    );
    for (const q of sql.filter(q => !q.startsWith('CREATE TABLE'))) db.exec(q);
    assert.deepEqual(
      Array.from(db.prepare('SELECT provider FROM rooms ORDER BY rowid').all(), r => r.provider),
      ['legacy', 'gpt']
    );
    assert.equal(db.prepare("SELECT status FROM runs WHERE id='r'").get().status, 'unknown');
    db.exec("UPDATE runs SET status='stopping',awaitingTermux=1,stopRequested=1 WHERE id='r'");
    db.exec(sql.find(q => q.startsWith("UPDATE runs SET status='unknown'")));
    const row = db.prepare("SELECT status,awaitingTermux,stopRequested,text FROM runs WHERE id='r'").get();
    assert.deepEqual({...row}, {status: 'unknown', awaitingTermux: 1, stopRequested: 1, text: '原文'});
  } finally {
    db.close();
  }
});
