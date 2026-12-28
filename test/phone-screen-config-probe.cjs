'use strict';

// The base must not exist. All files are synthetic, including the old private template and user edits.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');

async function probe(moduleFile, freshDir, includeLinks=true) {
  fs.mkdirSync(freshDir,{mode:0o700});
  const env={HOME:path.join(freshDir,'home'),PREFIX:path.dirname(path.dirname(process.execPath))};
  const current=require(moduleFile);
  const source=fs.readFileSync(moduleFile,'utf8');
  const oldDescription='讀取 K 手機端切換列或本回合開啟的 Android 顯示設定。結果是可見標題和可導覽的項目。';
  assert.notEqual(current.definitions[0].description,oldDescription);
  const oldModule=path.join(freshDir,'prior.cjs');
  fs.writeFileSync(oldModule,source.replace(current.definitions[0].description,oldDescription),{flag:'wx',mode:0o600});
  const prior=require(oldModule);
  const project=name=>path.join(freshDir,name);
  const file=dir=>path.join(dir,'.agents','mcp_config.json');
  const setup=(driver,dir)=>driver.config('gemini',env,dir);
  const stat=p=>fs.lstatSync(p,{bigint:true});
  let checks=0;
  function check(ok,note) { assert.ok(ok,note); checks++; }

  const a=project('first'), b=project('second');
  await setup(prior,a);
  await setup(prior,b);
  const oldBytes=fs.readFileSync(file(a));
  const oldStat=stat(file(a));
  check(oldStat.isFile() && stat(file(b)).isFile(),'both workspace configs are regular files');
  check(oldStat.ino!==stat(file(b)).ino,'workspaces have separate files');
  const server=JSON.parse(oldBytes).mcpServers.k_phone;
  check(server.args[1]===prior.launcher && server.command===path.join(env.PREFIX,'bin/node'),'the file starts this version of the launcher');
  check(!server.env && !oldBytes.includes('127.0.0.1') && !oldBytes.includes('nonce'),'no run address or key in config');

  const concurrent=project('concurrent');
  await setup(prior,concurrent);
  const attempts=await Promise.allSettled([setup(current,concurrent),setup(current,concurrent)]);
  check(attempts.every(r=>r.status==='fulfilled'),'both rooms reuse the same config after the serialized upgrade');
  await setup(current,concurrent);
  check(JSON.parse(fs.readFileSync(file(concurrent))).mcpServers.k_phone.args[1]===current.launcher,
    'the winning upgrade leaves a reusable regular file and receipt');

  await setup(current,a);
  const freshBytes=fs.readFileSync(file(a));
  check(JSON.parse(freshBytes).mcpServers.k_phone.args[1]===current.launcher,'a launcher upgrade publishes the new bytes');
  check(fs.readFileSync(file(b)).equals(oldBytes),'another workspace retains its own launcher');
  const stamp=stat(file(a));
  await setup(current,a);
  check(stat(file(a)).ino===stamp.ino && stat(file(a)).ctimeNs===stamp.ctimeNs,'reuse leaves the file intact');

  const copy=project('foreign-copy');
  fs.mkdirSync(path.dirname(file(copy)),{recursive:true});
  fs.writeFileSync(file(copy),freshBytes,{flag:'wx'});
  await assert.rejects(()=>setup(current,copy),/foreign workspace config/);
  check(fs.readFileSync(file(copy)).equals(freshBytes),'a foreign byte-for-byte copy is preserved');

  const edit=Buffer.from(oldBytes);
  edit[0]=0x5b;
  fs.writeFileSync(file(b),edit);
  fs.utimesSync(file(b),946684800,946684800);
  await assert.rejects(()=>setup(current,b),/foreign workspace config/);
  check(fs.readFileSync(file(b)).equals(edit),'same-size user edit with restored mtime is preserved');

  fs.renameSync(file(a),file(a)+'.original');
  fs.writeFileSync(file(a),freshBytes,{flag:'wx'});
  fs.utimesSync(file(a),946684800,946684800);
  await assert.rejects(()=>setup(current,a),/foreign workspace config/);
  check(fs.readFileSync(file(a)).equals(freshBytes),'a replacement at a previously owned path is preserved');

  if (includeLinks) {
    const base=path.join(env.HOME,'.k-harness-phone','mcp');
    const template=path.join(base,createHash('sha256').update(oldBytes).digest('hex')+'.json');
    fs.writeFileSync(template,oldBytes,{flag:'wx',mode:0o400});
    fs.utimesSync(template,946684800,946684800);
    function legacy(name,destination) {
      const dir=project(name);
      fs.mkdirSync(path.dirname(file(dir)),{recursive:true});
      fs.symlinkSync(destination,file(dir),'file');
      return dir;
    }
    const good=legacy('old-pointer',template), changed=legacy('changed-template',template);
    await setup(current,good);
    check(stat(file(good)).isFile() && fs.readFileSync(file(good)).equals(freshBytes),'genuine old pointer migrates to a new regular file');
    await setup(current,good);
    check(fs.readlinkSync(file(changed))===template && fs.readFileSync(template).equals(oldBytes),'migration leaves old template and other pointers intact');
    for (const name of ['outside','dangling','relative']) {
      const target=name==='relative'?path.relative(path.dirname(file(project(name))),template):project(name+'.json');
      if (name==='outside') fs.writeFileSync(target,oldBytes,{flag:'wx'});
      const dir=legacy(name,target);
      await assert.rejects(()=>setup(current,dir),/foreign workspace config/);
      check(fs.readlinkSync(file(dir))===target,'preserves '+name+' pointer');
    }
    fs.chmodSync(template,0o600);
    fs.writeFileSync(template,edit);
    fs.utimesSync(template,946684800,946684800);
    fs.chmodSync(template,0o400);
    await assert.rejects(()=>setup(current,changed),/modified template/);
    check(fs.readlinkSync(file(changed))===template && fs.readFileSync(template).equals(edit),'preserves same-size edited private template and link');
  }
  return {passed:true,checks,legacySymlinks:includeLinks,platform:process.platform};
}
module.exports=probe;
if (require.main===module) {
  probe(path.resolve(process.argv[2]),path.resolve(process.argv[3]))
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{ console.error(error.message); process.exitCode=1; });
}
