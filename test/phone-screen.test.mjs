import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import configProbe from './phone-screen-config-probe.cjs';
import {scratchBase} from './scratch.mjs';
import screen from '../android/assets/termux/phone-screen.cjs';
import core from '../android/assets/termux/phone-core.cjs';

function folder() {
  const dir=fs.mkdtempSync(path.join(scratchBase,'screen-'));
  return {dir,env:{HOME:dir,PREFIX:dir,TMPDIR:dir}};
}

function fileLinkAvailable(dir) {
  const sample=path.join(dir,'link-sample');
  fs.writeFileSync(sample,'probe',{flag:'wx'});
  try { fs.symlinkSync(sample,path.join(dir,'link-check'),'file'); }
  catch(e) { if (process.platform==='win32' && e.code==='EPERM') return false; throw e; }
  return true;
}

test('regular Gemini config contains only the fixed launcher and tool list', async () => {
  const {dir,env}=folder(), project=path.join(dir,'project');
  await screen.config('gemini',env,project);
  const target=path.join(project,'.agents','mcp_config.json');
  assert.ok(fs.lstatSync(target).isFile());
  const content=fs.readFileSync(target,'utf8');
  const server=JSON.parse(content).mcpServers.k_phone;
  assert.deepEqual(server.enabledTools,screen.names);
  assert.equal(server.command,path.join(dir,'bin/node'));
  assert.equal(server.env,undefined);
  assert.doesNotMatch(content,/127\.0\.0\.1|nonce|API_KEY/);
});

test('existing foreign config and a link outside the private template directory remain untouched', async () => {
  const {dir,env}=folder();
  const outside=path.join(dir,'user-directory');
  fs.mkdirSync(outside);
  for (const kind of ['file','link']) {
    const project=path.join(dir,kind), target=path.join(project,'.agents','mcp_config.json');
    fs.mkdirSync(path.dirname(target),{recursive:true});
    if (kind==='link') fs.symlinkSync(outside,target,process.platform==='win32'?'junction':'dir');
    else fs.writeFileSync(target,'user fixture',{flag:'wx'});
    await assert.rejects(()=>screen.config('gemini',env,project),/foreign workspace config/);
    if (kind==='link') assert.equal(fs.readlinkSync(target),outside);
    else assert.equal(fs.readFileSync(target,'utf8'),'user fixture');
  }
});

const moduleFile=fileURLToPath(new URL('../android/assets/termux/phone-screen.cjs',import.meta.url));
test('regular files create, reuse and upgrade while preserving edited and foreign configs', async () => {
  const {dir}=folder();
  assert.deepEqual(await configProbe(moduleFile,path.join(dir,'plain'),false),
    {passed:true,checks:12,legacySymlinks:false,platform:process.platform});
});

test('genuine legacy K pointers migrate and foreign links and changed templates survive', async t => {
  const {dir}=folder();
  if (!fileLinkAvailable(dir)) return t.skip('Windows has no file symlink privilege; run the same probe in Termux.');
  assert.deepEqual(await configProbe(moduleFile,path.join(dir,'probe')),
    {passed:true,checks:18,legacySymlinks:true,platform:process.platform});
});

test('creation collision preserves the winner and missing ownership after an interrupted publish fails closed', async t => {
  const {dir,env}=folder();
  const project=path.join(dir,'project'), target=path.join(project,'.agents','mcp_config.json');
  const open=fs.openSync;
  const hook=t.mock.method(fs,'openSync',function(p,flags,...rest) {
    if (p===target && typeof flags==='number' && (flags & fs.constants.O_EXCL)) {
      const fd=open(p,'wx');
      try { fs.writeFileSync(fd,'user fixture'); } finally { fs.closeSync(fd); }
    }
    return open(p,flags,...rest);
  });
  await assert.rejects(()=>screen.config('gemini',env,project),{code:'EEXIST'});
  hook.mock.restore();
  assert.equal(fs.readFileSync(target,'utf8'),'user fixture');
  const second=path.join(dir,'interrupted');
  const rename=fs.renameSync;
  const publish=t.mock.method(fs,'renameSync',(src,dst)=>{
    if (dst.endsWith('.owner')) throw Error('publish interrupted');
    return rename(src,dst);
  });
  await assert.rejects(()=>screen.config('gemini',env,second),/publish interrupted/);
  publish.mock.restore();
  const file=path.join(second,'.agents','mcp_config.json'), before=fs.statSync(file,{bigint:true});
  await assert.rejects(()=>screen.config('gemini',env,second),/foreign workspace config/);
  assert.equal(fs.statSync(file,{bigint:true}).ctimeNs,before.ctimeNs);
});

test('never opens an edited workspace config and rechecks the descriptor on upgrade', async t => {
  const {dir,env}=folder(), project=path.join(dir,'project');
  const target=path.join(project,'.agents','mcp_config.json');
  await screen.config('gemini',env,project);
  const open=fs.openSync;
  const guard=t.mock.method(fs,'openSync',(p,...args)=>{
    assert.notEqual(p,target,'must reject an edit before opening its contents');
    return open(p,...args);
  });
  const fd=open(target,'a');
  try { fs.writeFileSync(fd,'user edit'); } finally { fs.closeSync(fd); }
  await assert.rejects(()=>screen.config('gemini',env,project),/foreign workspace config/);
  guard.mock.restore();

  const second=path.join(dir,'upgrade'), next=path.join(second,'.agents','mcp_config.json');
  await screen.config('gemini',env,second);
  const race=t.mock.method(fs,'openSync',(p,flags,...rest)=>{
    if (p===next && typeof flags==='number' && (flags & fs.constants.O_WRONLY)) {
      fs.renameSync(next,next+'.original');
      const replacement=open(next,'wx');
      try { fs.writeFileSync(replacement,'user replacement'); } finally { fs.closeSync(replacement); }
    }
    return open(p,flags,...rest);
  });
  await assert.rejects(()=>screen.config('gemini',{...env,PREFIX:path.join(dir,'new-prefix')},second),/workspace config changed/);
  race.mock.restore();
  assert.equal(fs.readFileSync(next,'utf8'),'user replacement');
});

test('both native CLIs only authorize the named phone tools and keep original chat restrictions and resume', () => {
  const id=randomUUID(), {env}=folder();
  const gpt=core.turnArgs('gpt','gpt-fixture',id,{names:screen.names,argv:screen.config('gpt',env,undefined,screen.names)});
  for (const name of screen.names) assert.ok(gpt.includes('mcp_servers.k_phone.tools.'+name+'.approval_mode="approve"'));
  assert.ok(gpt.includes('never') && gpt.includes('read-only') && gpt.includes('--ignore-user-config'));
  assert.ok(gpt.includes('mcp_servers.k_phone.required=true'));
  assert.deepEqual(gpt.slice(-3),['resume',id,'-']);
  const agy=core.turnArgs('gemini','gemini-fixture',id,{names:screen.names,argv:[]});
  const policy=JSON.parse(agy[agy.indexOf('--settings')+1]);
  assert.equal(policy.toolPermission,'request-review');
  assert.equal(policy.useG1Credits,false);
  assert.deepEqual(policy.permissions.allow,screen.names.map(n=>'mcp(k_phone/'+n+')'));
  assert.deepEqual(policy.permissions.deny,['command(*)','write_file(*)','read_file(*)','read_url(*)','execute_url(*)']);
  assert.deepEqual(agy.slice(-2),['--conversation',id]);
  assert.ok(!agy.includes('--dangerously-skip-permissions'));
});

function launchMcp(t, locator) {
  const env=locator ? {K_PHONE_TOOL_SOCKET:locator} : {};
  const child=spawn(process.execPath,['-e',screen.launcher],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill());
  const waiters=new Map();
  let stderr='';
  child.stderr.setEncoding('utf8').on('data',s=>{stderr+=s;});
  readline.createInterface({input:child.stdout}).on('line',line=>{
    const msg=JSON.parse(line);
    waiters.get(msg.id)?.(msg);
    waiters.delete(msg.id);
  });
  let id=0;
  return {
    stderr:()=>stderr,
    async call(method,params={}) {
      const key=++id;
      const packet=new Promise(resolve=>waiters.set(key,resolve));
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:key,method,params})+'\n');
      return (await packet).result;
    }
  };
}

async function androidPeer(t,{wrongProof=false,drop=false,filesEnabled=true,screenEnabled=true,commandsEnabled=false,captureEnabled=false,respond}={}) {
  const id=randomUUID(), nonce=randomBytes(32), requests=[];
  const server=net.createServer(socket=>{
    t.after(()=>socket.destroy());
    const challenge=randomBytes(32).toString('base64');
    socket.write(JSON.stringify({challenge})+'\n');
    let authenticated=false;
    readline.createInterface({input:socket}).on('line',line=>{
      const msg=JSON.parse(line);
      if (!authenticated) {
        const proof=role=>createHmac('sha256',nonce).update([role,id,challenge,msg.client].join('\n')).digest('base64');
        assert.equal(msg.proof,proof('driver'));
        authenticated=true;
        socket.write(JSON.stringify({proof:wrongProof?'not-the-app':proof('app')})+'\n');
      } else {
        requests.push(msg);
        if (drop) return socket.destroy();
        if (respond) return respond(socket,msg);
        socket.write(JSON.stringify({seq:msg.seq,data:{screen:'fixture display',title:'Display',snapshot:'fixture'}})+'\n');
      }
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  return {id,requests,address:{port:server.address().port,nonce:nonce.toString('base64'),filesEnabled,screenEnabled,commandsEnabled,captureEnabled}};
}

const testSocket=()=>process.platform==='win32'?'\\\\.\\pipe\\kptest-'+randomUUID():undefined;

const fileNames=['phone_status','list_files','read_file','create_file'];
const screenNames=['read_ui','find_apps','open_settings','open_app','quick_settings','tap','long_press','set_text','gesture','scroll','back','return_to_k','navigate_ui','wait_ui'];

async function localCall(socketPath,request) {
  const stream=net.createConnection(socketPath);
  const response=once(readline.createInterface({input:stream}),'line');
  stream.on('connect',()=>stream.write(JSON.stringify(request)+'\n'));
  try { return JSON.parse((await response)[0]); }
  finally { stream.destroy(); }
}

test('concurrent Gemini rooms share one regular config while each relay enforces its own screen grant',async t=>{
  const {dir,env}=folder(), project=path.join(dir,'project');
  const fileApp=await androidPeer(t,{screenEnabled:false}), screenApp=await androidPeer(t);
  const fileRelay=await screen.relay(env,fileApp.id,fileApp.address,testSocket());
  const screenRelay=await screen.relay(env,screenApp.id,screenApp.address,testSocket());
  t.after(fileRelay.close); t.after(screenRelay.close);
  assert.deepEqual(fileRelay.names,fileNames);
  assert.deepEqual(screenRelay.names,[...screenNames,...fileNames]);
  await Promise.all([fileRelay,screenRelay].map(relay=>screen.config('gemini',env,project,relay.names)));
  const config=JSON.parse(fs.readFileSync(path.join(project,'.agents/mcp_config.json'),'utf8'));
  assert.equal(config.mcpServers.k_phone.args[1],screen.launcher);
  const fileMcp=launchMcp(t,fileRelay.socketPath), screenMcp=launchMcp(t,screenRelay.socketPath);
  assert.deepEqual((await fileMcp.call('tools/list')).tools.map(t=>t.name),fileNames);
  assert.deepEqual((await screenMcp.call('tools/list')).tools.map(t=>t.name),[...screenNames,...fileNames]);
  const args=core.turnArgs('gemini','gemini-demo',null,{names:fileRelay.names});
  const policy=JSON.parse(args[args.indexOf('--settings')+1]);
  assert.deepEqual(policy.permissions.allow,fileNames.map(name=>'mcp(k_phone/'+name+')'));
  assert.ok(policy.permissions.deny.includes('read_file(*)'));
  const gpt=screen.config('gpt',env,project,fileRelay.names);
  assert.ok(gpt.includes('mcp_servers.k_phone.enabled_tools='+JSON.stringify(fileNames)));
  assert.ok(!gpt.includes('mcp_servers.k_phone.tools.read_ui.approval_mode="approve"'));
  assert.equal((await fileMcp.call('tools/call',{name:'read_ui',arguments:{}})).isError,true);
  assert.equal(typeof (await localCall(fileRelay.socketPath,{tool:'read_ui',args:{}})).error,'string');
  assert.equal(fileApp.requests.length,0);
  assert.equal((await screenMcp.call('tools/call',{name:'read_ui',arguments:{}})).isError,false);
  assert.equal(screenApp.requests.length,1);
});

test('diagnosis is available without a screen grant and cannot request contents or choose another session',async t=>{
  const {env}=folder();
  const status={screenGrant:'absent',screenState:'協助工具未連接'};
  const app=await androidPeer(t,{screenEnabled:false,respond(socket,msg){
    socket.write(JSON.stringify({seq:msg.seq,data:status})+'\n');
  }});
  const relay=await screen.relay(env,app.id,app.address,testSocket());
  t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const ask=args=>mcp.call('tools/call',{name:'phone_status',arguments:args});
  assert.equal((await ask({roomId:'different'})).isError,true);
  assert.equal((await ask({snapshot:'x'})).isError,true);
  assert.deepEqual(JSON.parse((await ask({})).content[0].text),status);
  assert.deepEqual(app.requests,[{seq:1,tool:'phone_status',args:{}}]);
});

test('an absent screen flag or a string cannot open the screen', async t=>{
  for (const flag of [undefined,'true']) {
    const {env}=folder(), app=await androidPeer(t);
    app.address.screenEnabled=flag;
    const relay=await screen.relay(env,app.id,app.address,testSocket());
    t.after(relay.close);
    assert.deepEqual(relay.names,fileNames);
  }
});

test('each turn exposes only the tool groups explicitly enabled by the user', async t=>{
  for (const [filesEnabled,screenEnabled,expected] of [
    [false,false,[]],
    [true,false,fileNames],
    [false,true,[...screenNames,'phone_status']],
    [true,true,[...screenNames,...fileNames]],
    ['true',null,[]]
  ]) {
    const {env}=folder(), app=await androidPeer(t,{filesEnabled,screenEnabled});
    if (!expected.length) {
      await assert.rejects(()=>screen.relay(env,app.id,app.address,testSocket()),/no phone tools enabled/);
      assert.equal(app.requests.length,0);
      continue;
    }
    const relay=await screen.relay(env,app.id,app.address,testSocket());
    t.after(relay.close);
    assert.deepEqual(relay.names,expected);
    for (const [tool,args] of [['screenshot',{snapshot:'a'}],['run_command',{argv:['pwd']}]]){
      assert.equal(typeof (await localCall(relay.socketPath,{tool,args})).error,'string');
      assert.equal(app.requests.length,0);
    }
    if (!expected.includes('create_file')) {
      assert.equal(typeof (await localCall(relay.socketPath,{tool:'create_file',args:{name:'a.txt',text:'x'}})).error,'string');
      assert.equal(app.requests.length,0);
    }
  }
  const {dir,env}=folder(), project=path.join(dir,'project');
  assert.deepEqual(await screen.config('gemini',env,project,[]),[]);
  assert.equal(fs.existsSync(project),false,'no tools must not write a project MCP config');
  for (const tools of [null,{names:[],argv:['mcp_servers.k_phone.enabled=true']}]) {
    const gpt=core.turnArgs('gpt','gpt-test','',tools);
    assert.ok(!gpt.some(arg=>typeof arg==='string' && arg.includes('mcp_servers.k_phone')));
    const agy=core.turnArgs('gemini','gemini-test','',tools);
    const permissions=JSON.parse(agy[agy.indexOf('--settings')+1]).permissions;
    assert.deepEqual(permissions.allow,[]);
    assert.ok(permissions.deny.includes('mcp(*)'),'empty tool names retain the general MCP denial');
  }
});

test('screen navigation passes one validated plan through MCP and returns a partial receipt on failure',async t=>{
  const {env}=folder(), page={screen:'quick_settings',nodes:[],snapshot:'new'};
  const reply={status:'stopped',attemptedSteps:1,verifiedSteps:1,page,reason:'無唯一目標'};
  const app=await androidPeer(t,{respond(socket,{seq}){socket.write(JSON.stringify({seq,data:reply})+'\n');}});
  const relay=await screen.relay(env,app.id,app.address,testSocket()); t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const call=(name,args)=>mcp.call('tools/call',{name,arguments:args});
  const open={action:'quick_settings',expect:{screen:'quick_settings'}};
  const hold={action:'long_press',label:'藍牙',expect:{screen:'app',package:'com.android.settings'}};
  const plan={snapshot:'current',steps:[open,hold]};
  for (const steps of [[],Array(5).fill(open),[open,{...hold,x:4}],[open,{...hold,label:''}],
    [open,{action:'tap',expect:hold.expect}],[open,{...hold,expect:{screen:'other'}}],
    [{action:'open_app',expect:hold.expect}],[{...open,app:'com.android.settings'}]]) {
    assert.equal((await call('navigate_ui',{...plan,steps})).isError,true);
  }
  for (const args of [{expect:{screen:'app',extra:true},timeoutMs:40},{expect:{screen:'phone'},timeoutMs:8001}])
    assert.equal((await call('wait_ui',args)).isError,true);
  assert.equal(app.requests.length,0);
  const stopped=await call('navigate_ui',plan);
  assert.equal(stopped.isError,true);
  assert.deepEqual(JSON.parse(stopped.content[0].text),reply);
  assert.deepEqual(app.requests,[{seq:1,tool:'navigate_ui',args:plan}]);
  const wait={expect:hold.expect,timeoutMs:500};
  await call('wait_ui',wait);
  assert.deepEqual(app.requests[1],{seq:2,tool:'wait_ui',args:wait});
});

test('stdio and relay preserve 32 KiB escaped and split UTF-8 project files with exact argument and result shapes',async t=>{
  const {env}=folder(), files=new Map();
  const app=await androidPeer(t,{screenEnabled:false,respond(socket,{seq,tool,args}) {
    let data,error;
    if (tool==='list_files') data={files:[...files.values()].map(({name,bytes})=>({name,bytes}))};
    if (tool==='create_file') {
      if (files.has(args.name)) error='同名檔案已存在。';
      else {
        data={name:args.name,bytes:Buffer.byteLength(args.text)};
        files.set(args.name,{...data,text:args.text});
      }
    }
    if (tool==='read_file') data=files.get(args.name);
    const bytes=Buffer.from(JSON.stringify(error?{seq,error}:{seq,data})+'\n');
    const split=bytes.indexOf(Buffer.from('𠮷'));
    if (split<0) return socket.write(bytes);
    socket.write(bytes.subarray(0,split+1));
    setImmediate(()=>socket.write(bytes.subarray(split+1)));
  }});
  const relay=await screen.relay(env,app.id,app.address,testSocket()); t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const init=await mcp.call('initialize',{protocolVersion:'2025-11-25'});
  assert.equal(init.serverInfo.name,'k_phone');
  assert.match(init.instructions,/目前的手機專案/);
  const call=(name,args)=>mcp.call('tools/call',{name,arguments:args});
  const result=async(name,args)=>{
    const reply=await call(name,args);
    assert.equal(reply.isError,false,reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const name='𠮷的繁中 筆記.md', text='𠮷\n'+'\u0000'.repeat(32763);
  assert.equal(Buffer.byteLength(text),32768);
  assert.deepEqual(await result('list_files',{}),{files:[]});
  for (const args of [
    {name,text:text+'a'}, {name,text:'\ud800'}, {name,text:'',project:'other'},
    {name:'../別房.md',text:''}, {name:'外部\\別房.md',text:''}, {name:'.隱藏.md',text:''},
    {name:'設定.exe',text:''}
  ]) assert.equal((await call('create_file',args)).isError,true);
  assert.equal(typeof (await localCall(relay.socketPath,{tool:'create_file',args:{name,text:text+'a'}})).error,'string');
  assert.equal(app.requests.length,1);
  assert.deepEqual(await result('create_file',{name,text}),{name,bytes:32768});
  assert.deepEqual(await result('read_file',{name}),{name,bytes:32768,text});
  assert.deepEqual(await result('list_files',{}),{files:[{name,bytes:32768}]});
  assert.equal((await call('create_file',{name,text:'不同文字'})).isError,true);
  assert.deepEqual(app.requests.map(r=>r.tool),['list_files','create_file','read_file','list_files','create_file']);
});

test('the 256 KiB frame limit counts UTF-8 bytes, rejects malformed UTF-8, and closes pending calls on revocation',async t=>{
  const {env}=folder();
  const accepted=Promise.withResolvers();
  const app=await androidPeer(t,{screenEnabled:false,respond(){ accepted.resolve(); }});
  const relay=await screen.relay(env,app.id,app.address,testSocket()); t.after(relay.close);
  for (const invalidFrame of [
    Buffer.from(JSON.stringify({tool:'read_file',args:{name:'字'.repeat(90000)+'.txt'}})+'\n'),
    Buffer.concat([Buffer.from('{"tool":"read_file","args":{"name":"'),Buffer.from([0xff]),Buffer.from('.txt"}}\n')])
  ]) {
    const peer=net.createConnection(relay.socketPath);
    peer.on('error',()=>{});
    peer.on('connect',()=>peer.write(invalidFrame));
    let bytesReceived=0;
    peer.on('data',chunk=>{bytesReceived+=chunk.length;});
    await new Promise(resolve=>peer.on('close',resolve));
    assert.equal(bytesReceived,0);
    assert.equal(app.requests.length,0);
  }
  const mcp=launchMcp(t,relay.socketPath);
  const result=mcp.call('tools/call',{name:'create_file',arguments:{name:'工件.txt',text:'送出一次'}});
  await accepted.promise;
  relay.close();
  assert.equal((await result).isError,true);
  assert.deepEqual((await mcp.call('tools/list')).tools,[]);
  assert.equal(app.requests.length,1);
});

test('losing the Android response to create_file never submits a second creation',async t=>{
  const {env}=folder(), app=await androidPeer(t,{drop:true,screenEnabled:false});
  const relay=await screen.relay(env,app.id,app.address,testSocket()); t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const reply=await mcp.call('tools/call',{name:'create_file',arguments:{name:'唯一.txt',text:''}});
  assert.equal(reply.isError,true);
  assert.match(reply.content[0].text,/未確認/);
  assert.deepEqual((await mcp.call('tools/list')).tools,[]);
  assert.equal(app.requests.length,1);
});

test('actual Node stdio MCP relays allowed requests once, rejects arbitrary actions and loses ownership on close',{timeout:9000},async t=>{
  const {env}=folder();
  const app=await androidPeer(t,{captureEnabled:true,commandsEnabled:true});
  const relay=await screen.relay(env,app.id,app.address,testSocket());
  t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  assert.equal((await mcp.call('initialize',{protocolVersion:'2025-06-18'})).protocolVersion,'2025-06-18');
  assert.deepEqual((await mcp.call('tools/list')).tools.map(t=>t.name), screen.names);
  const call=(name,args)=>mcp.call('tools/call',{name,arguments:args});
  assert.equal((await call('shell',{command:'anything'})).isError,true);
  assert.equal((await call('open_app',{snapshot:'fixture',app:'other'})).isError,true);
  assert.equal((await call('open_app',{snapshot:'fixture',app:'example.unlisted',uri:'other'})).isError,true);
  assert.equal((await call('tap',{snapshot:'fixture',target:'a',x:'10'})).isError,true);
  const result=await call('read_ui',{});
  assert.equal(JSON.parse(result.content[0].text).title,'Display');
  assert.equal((await call('open_app',{snapshot:'fixture',app:'example.unlisted'})).isError,false);
  assert.deepEqual(app.requests,[{seq:1,tool:'read_ui',args:{}},
    {seq:2,tool:'open_app',args:{snapshot:'fixture',app:'example.unlisted'}}]);
  relay.close();
  assert.equal((await call('back',{snapshot:'fixture'})).isError,true);
  assert.equal(app.requests.length,2);
  assert.deepEqual((await mcp.call('tools/list')).tools,[]);
  assert.equal(mcp.stderr(),'');
  const unowned=launchMcp(t);
  assert.deepEqual((await unowned.call('tools/list')).tools,[]);
});

test('an imposter App cannot authenticate and loss of a response never replays a tap',{timeout:8000},async t=>{
  const {env}=folder();
  const impostor=await androidPeer(t,{wrongProof:true});
  await assert.rejects(screen.relay(env,impostor.id,impostor.address,testSocket()));
  assert.equal(impostor.requests.length,0);
  const app=await androidPeer(t,{drop:true});
  const relay=await screen.relay(env,app.id,app.address,testSocket()); t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const fail=await mcp.call('tools/call',{name:'tap',arguments:{snapshot:'fixture',target:'Font size'}});
  assert.equal(fail.isError,true);
  assert.match(fail.content[0].text,/未確認/);
  assert.equal(app.requests.length,1);
});

test('dynamic apps, single-window images and argv use the live relay, never a text-only screenshot',async t=>{
  const {env,dir}=folder();
  const app=await androidPeer(t,{commandsEnabled:true,captureEnabled:true,respond(socket,{tool,args,seq}) {
    const data=tool==='screenshot'?{width:120,height:48,jpeg:'/9j/AA=='}:
      tool==='run_command'?{approved:args.argv}:{status:'submitted'};
    socket.write(JSON.stringify({seq,data})+'\n');
  }});
  const prefix=path.join(dir,'cli');
  fs.mkdirSync(path.join(prefix,'bin'),{recursive:true});
  const executable=process.platform==='win32'?'node.exe':'node';
  fs.copyFileSync(process.execPath,path.join(prefix,'bin',executable));
  const relay=await screen.relay({...env,PREFIX:prefix},app.id,app.address,testSocket(),dir);
  t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const call=(name,args)=>mcp.call('tools/call',{name,arguments:args});
  const snapshot='fixture';
  for (const [tool,args] of [
    ['find_apps',{query:'範例'}],['open_app',{app:'org.sample.unknown',snapshot}],
    ['gesture',{snapshot,x:70,y:121,endX:350,endY:520,durationMs:910}],
    ['long_press',{snapshot,target:'n22'}],['set_text',{snapshot,target:'n19',text:'測試文字'}],
    ['quick_settings',{snapshot}],['return_to_k',{}]
  ]) assert.equal((await call(tool,args)).isError,false);
  const shot=await call('screenshot',{snapshot});
  assert.deepEqual(shot.content[1],{type:'image',mimeType:'image/jpeg',data:'/9j/AA=='});
  assert.ok(!shot.content[0].text.includes('jpeg'));
  assert.equal((await call('run_command',{argv:['missing_tool_k_fixture']})).isError,true);
  assert.equal((await call('run_command',{argv:[executable,'--version']})).isError,false);
  const reply=await call('run_command',{argv:[executable,'-p','JSON.stringify(process.argv.slice(1))','a b','$(whoami)']});
  assert.deepEqual(JSON.parse(reply.content[0].text),{exitCode:0,stdout:'["a b","$(whoami)"]\n',stderr:''});
  const before=app.requests.length;
  for (const argv of [[],['path/tool'],['id','\n'],['tool','\u202e'],['id',4]])
    assert.equal((await call('run_command',{argv})).isError,true);
  assert.equal((await call('gesture',{snapshot,x:70,y:121,endX:350,endY:520,durationMs:0})).isError,true);
  assert.equal(app.requests.length,before);
});

test('a changed command grant cannot execute; a denial does not produce a success receipt',async t=>{
  const {env,dir}=folder();
  const app=await androidPeer(t,{commandsEnabled:true,captureEnabled:true,respond(socket,{seq}) {
    socket.write(JSON.stringify(seq===1?{seq,error:'拒絕'}:{seq,data:{approved:['pwd']}})+'\n');
  }});
  const relay=await screen.relay(env,app.id,app.address,testSocket(),dir);
  t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  for(let i=0;i<2;i++)
    assert.equal((await mcp.call('tools/call',{name:'run_command',arguments:{argv:['whoami']}})).isError,true);
  assert.equal(app.requests.length,2);
});

test('closing the phone relay stops a running approved command without a second execution', async t=>{
  const {env,dir}=folder();
  const exe=process.platform==='win32'?'node.exe':'node';
  fs.mkdirSync(path.join(dir,'bin'));
  fs.copyFileSync(process.execPath,path.join(dir,'bin',exe));
  const app=await androidPeer(t,{commandsEnabled:true,captureEnabled:true,respond(socket,{seq,args}) {
    socket.write(JSON.stringify({seq,data:{approved:args.argv}})+'\n');
  }});
  const relay=await screen.relay(env,app.id,app.address,testSocket(),dir);
  t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  const argv=[exe,'-e',"require('fs').writeFileSync('running',String(process.pid));setTimeout(()=>{},10000)"];
  const reply=mcp.call('tools/call',{name:'run_command',arguments:{argv}});
  const running=path.join(dir,'commands','running');
  const wait=()=>new Promise(r=>setTimeout(r,30));
  for (let n=0;n<150 && (!fs.existsSync(running)||!fs.statSync(running).size);n++) await wait();
  const pid=Number(fs.readFileSync(running,'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  relay.close();
  assert.equal((await reply).isError,true);
  const exited=()=>{try {process.kill(pid,0);return false;} catch (e){return e.code==='ESRCH';}};
  for (let n=0;n<100 && !exited();n++) await wait();
  assert.ok(exited());
  assert.equal(app.requests.length,1);
});

test('approved system fallback and diagnostics both omit Termux linker overrides', async t=>{
  const {env,dir}=folder();
  const app=await androidPeer(t,{commandsEnabled:true,captureEnabled:true,respond(socket,{seq,args}) {
    socket.write(JSON.stringify({seq,data:{approved:args.argv,system:seq===2}})+'\n');
  }});
  fs.mkdirSync(path.join(dir,'bin'));
  fs.writeFileSync(path.join(dir,'bin','id'),'fixture');
  const calls=[];
  const cp=(await import('node:child_process')).default;
  t.mock.method(cp,'spawn',(exe,args,options)=>{
    calls.push({exe,env:options.env});
    return spawn(process.execPath,['-e',''],{windowsHide:true});
  });
  const relay=await screen.relay({...env,LD_PRELOAD:'test',LD_LIBRARY_PATH:'test',ANDROID_ROOT:'/system'},app.id,app.address,testSocket(),dir);
  t.after(relay.close);
  for (const name of ['dumpsys','id','id']) {
    const result=await localCall(relay.socketPath,{tool:'run_command',args:{argv:[name]}});
    assert.equal(result.data.exitCode,0);
  }
  for (const [i,name] of ['dumpsys','id'].entries()) {
    assert.equal(calls[i].exe,path.join('/system/bin',name));
    assert.equal(calls[i].env.LD_PRELOAD,undefined);
    assert.equal(calls[i].env.LD_LIBRARY_PATH,undefined);
    assert.equal(calls[i].env.PATH,'/system/bin');
    assert.equal(calls[i].env.ANDROID_ROOT,'/system');
  }
  assert.equal(calls[2].exe,path.join(dir,'bin','id'));
  assert.equal(calls[2].env.LD_PRELOAD,'test');
});
