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
  assert.deepEqual(server.enabledTools,['read_ui','open_settings','open_app','tap','scroll','back','list_files','read_file','create_file']);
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

async function androidPeer(t,{wrongProof=false,drop=false,filesEnabled=true,screenEnabled=true,respond}={}) {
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
  return {id,requests,address:{port:server.address().port,nonce:nonce.toString('base64'),filesEnabled,screenEnabled}};
}

const testSocket=()=>process.platform==='win32'?'\\\\.\\pipe\\kptest-'+randomUUID():undefined;

const fileNames=['list_files','read_file','create_file'];
const screenNames=['read_ui','open_settings','open_app','tap','scroll','back'];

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
    [false,true,screenNames],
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
  const app=await androidPeer(t);
  const relay=await screen.relay(env,app.id,app.address,testSocket());
  t.after(relay.close);
  const mcp=launchMcp(t,relay.socketPath);
  assert.equal((await mcp.call('initialize',{protocolVersion:'2025-06-18'})).protocolVersion,'2025-06-18');
  assert.deepEqual((await mcp.call('tools/list')).tools.map(t=>t.name), screen.names);
  const call=(name,args)=>mcp.call('tools/call',{name,arguments:args});
  assert.equal((await call('shell',{command:'anything'})).isError,true);
  assert.equal((await call('open_app',{snapshot:'fixture',app:'other'})).isError,true);
  assert.equal((await call('open_app',{snapshot:'fixture',app:'calculator',uri:'other'})).isError,true);
  assert.equal((await call('tap',{snapshot:'fixture',target:'a',x:'10'})).isError,true);
  const result=await call('read_ui',{});
  assert.equal(JSON.parse(result.content[0].text).title,'Display');
  assert.equal((await call('open_app',{snapshot:'fixture',app:'calculator'})).isError,false);
  assert.deepEqual(app.requests,[{seq:1,tool:'read_ui',args:{}},
    {seq:2,tool:'open_app',args:{snapshot:'fixture',app:'calculator'}}]);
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
