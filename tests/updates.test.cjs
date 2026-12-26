const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {transformSync}=require('esbuild');
const source=fs.readFileSync(require.resolve('../src/release.ts'),'utf8');
const core={};
new Function('module','require',transformSync(source,{loader:'ts',format:'cjs'}).code)(core,require);
const {repository,latest,installUpdate,verify,checkURL}=core.exports;
const signal=new AbortController().signal;
const name='source-onsight-win32-x64.vsix';
const response=(tag_name,extra={})=>async()=>Buffer.from(JSON.stringify({
  tag_name,assets:[{name},{name:name+'.sha256'}],...extra
}));
const id='source-onsight-local.source-onsight';
const update={repo:'sample/source-onsight',version:'0.10.0',asset:'https://github.com/sample/source-onsight/releases/download/v0.10.0/'+name};
function fixture(change={}) {
  return execFileSync('python',['-c',[
    'import zipfile,io,json,sys',
    'p=json.loads(sys.argv[1])',
    'b=io.BytesIO()',
    'with zipfile.ZipFile(b,"w") as z:',
    ' z.writestr("extension/package.json",json.dumps(p))',
    ' z.writestr("extension.vsixmanifest",\'<Identity Publisher="source-onsight-local" Id="source-onsight" Version="0.10.0" TargetPlatform="win32-x64"/>\')',
    ' z.writestr("extension/bin/source-onsight-engine.exe","test")',
    ' z.writestr("extension/dist/extension.js","test")',
    'sys.stdout.buffer.write(b.getvalue())'
  ].join('\n'), JSON.stringify({publisher:'source-onsight-local',name:'source-onsight',version:update.version,engines:{vscode:'^1.90.0'},...change})]);
}
const sum=(b,filename=name)=>createHash('sha256').update(b).digest('hex')+'  '+filename+'\n';
test('only GitHub public repositories and HTTPS asset hosts',()=>{
  assert.equal(repository('https://github.com/sample/source-onsight.git'),'sample/source-onsight');
  for(const bad of ['owner/..','https://example.com/x/y','user/proj/foo','a/b?a','a/@'])assert.throws(()=>repository(bad));
  for(const bad of ['http://github.com','https://github.com.example.com','https://user:pass@github.com/'])assert.throws(()=>checkURL(new URL(bad)));
  checkURL(new URL('https://release-assets.githubusercontent.com/path'));
});
test('compare numeric versions, skip rollback and reject missing or unstable releases',async()=>{
  for(const tag of ['v0.10.0','0.10.0','V0.10.0']){
    assert.equal((await latest(update.repo,'0.9.1',signal,response(tag))).version,update.version);
  }
  for(const tag of ['v0.9.1','v0.8.0']) assert.equal(await latest(update.repo,'0.9.1',signal,response(tag)),undefined);
  for(const extra of [{draft:true},{prerelease:true},{assets:[]},{tag_name:'../trick'}])
    await assert.rejects(latest(update.repo,'0.9.1',signal,response('v0.10.0',extra)));
});
test('match the versioned VSIX and its own checksum, preferring them over legacy assets',async()=>{
  const buf=fixture();
  const versioned='source-onsight-win32-x64-0.10.0.vsix';
  const wrong='source-onsight-win32-x64-0.1.0.vsix';
  const assets=[name,name+'.sha256',versioned,versioned+'.sha256'].map(name=>({name}));
  for (const tag of ['v0.10.0','V0.10.0','0.10.0']) {
    const result=await latest(update.repo,'0.9.1',signal,response(tag,{assets}));
    assert.equal(result.asset,'https://github.com/'+update.repo+'/releases/download/'+tag+'/'+versioned);
    let installed=false;
    await installUpdate(result,id,'1.100.3',signal,async()=>{installed=true;},async url=>{
      if (url===result.asset) return buf;
      assert.equal(url,result.asset+'.sha256');
      return Buffer.from(sum(buf,versioned));
    });
    assert(installed);
    for (const other of [name,wrong,'../'+versioned]) {
      await assert.rejects(verify(buf,sum(buf,other),result,id,'1.100.3'),/SHA-256/);
    }
  }
  for (const files of [[versioned,name+'.sha256'],[wrong,wrong+'.sha256'],[name,versioned+'.sha256']]) {
    const release=response('v0.10.0',{assets:files.map(name=>({name}))});
    await assert.rejects(latest(update.repo,'0.9.1',signal,release));
  }
});
test('only verified VSIX reaches installer, including checksum and package identity',async()=>{
  const buf=fixture();
  const read=async url=>url===update.asset?buf:Buffer.from(sum(buf));
  let path;
  await installUpdate(update,id,'1.100.3',signal,async file=>{path=file;assert.deepEqual(fs.readFileSync(file),buf);},read);
  assert(path && !fs.existsSync(path));
  for(const wrong of [{publisher:'wrong'},{version:'0.9.0'},{engines:{vscode:'^2.0.0'}}]) {
    const bytes=fixture(wrong);
    await assert.rejects(verify(bytes,sum(bytes),update,id,'1.100.3'));
  }
  await assert.rejects(verify(buf,sum(buf),{...update,digest:'sha256:invalid'},id,'1.100.3'));
  let called=false;
  await assert.rejects(installUpdate(update,id,'1.100.3',signal,async()=>{called=true;},
    async url=>url===update.asset?buf:Buffer.from('0'.repeat(64)+'  '+name)));
  assert(!called);
  await assert.rejects(installUpdate(update,id,'1.100.3',signal,async file=>{path=file;throw Error('cancelled')},read));
  assert(!fs.existsSync(path));
});
