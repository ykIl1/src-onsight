const {test}=require('node:test');
const assert=require('node:assert/strict');
const {transformSync}=require('esbuild');
const {readFileSync}=require('node:fs');

function load(name,api,extras={}) {
  const source=readFileSync(require.resolve('../src/'+name+'.ts'),'utf8');
  const {code}=transformSync(source,{loader:'ts',format:'cjs'});
  const mod={exports:{}};
  new Function('module','require',code)(mod,id=>id==='vscode'?api:extras[id]??{});
  return mod.exports;
}
class EventEmitter {
  handlers=new Set();
  event=fn=>{this.handlers.add(fn);return {dispose:()=>this.handlers.delete(fn)};};
  fire=value=>{for (const fn of [...this.handlers]) { fn(value); }};
  dispose(){this.handlers.clear();}
}
const path=name=>({scheme:'file',fsPath:'/'+name,toString:()=>'file:///'+name});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(t,{multi=false,initial={},focused=true,installed=true,memory={}}={}) {
  const folders=(multi?['one','two']:['one']).map(name=>({name,uri:path(name)}));
  const changes=new EventEmitter(), extensions=new EventEmitter(), roots=new EventEmitter(), focus=new EventEmitter();
  const values={...initial}, writes=[], prompts=[], warnings=[], errors=[];
  const client=()=>{
    const states=new EventEmitter();
    const result={running:true,isRunning:()=>result.running,onDidChangeState:states.event,
      clientOptions:{documentSelector:[{language:'cpp'}]},states};
    return result;
  };
  const service={client:client(),installed,enabled:true,activations:0};
  const extension={isActive:true,exports:{getApi:()=>({languageClient:service.client})},activate(){service.activations++;}};
  const edit=(scope,value)=>{
    if (value===undefined) { delete values[scope]; } else { values[scope]=value; }
    changes.fire({affectsConfiguration:k=>k==='source-onsight.clangd.enabled'});
  };
  const workspace={
    isTrusted:true,workspaceFolders:folders,workspaceFile:multi?path('project.code-workspace'):undefined,
    onDidChangeConfiguration:changes.event,onDidChangeWorkspaceFolders:roots.event,
    getConfiguration(section,uri){
      const folder=folders.find(f=>f.uri===uri)?.name;
      return {
        inspect:()=>({globalValue:values.user,workspaceValue:values.workspace,workspaceFolderValue:multi?values[folder]:undefined}),
        get:()=>section==='clangd'?service.enabled:(values[folder]??values.workspace??values.user??false),
        async update(key,value,target){
          assert.equal(section,'source-onsight.clangd');
          assert.equal(key,'enabled');
          if (service.failWrite) { throw new Error('read-only settings'); }
          const scope=target===1?'user':target===2?'workspace':folder;
          assert(scope);
          writes.push([scope,value]);
          edit(scope,value);
          service.afterWrite?.();
        },
      };
    },
  };
  const api={
    workspace,EventEmitter,ConfigurationTarget:{Global:1,Workspace:2,WorkspaceFolder:3},
    languages:{match:(_,doc)=>doc.languageId==='cpp'?10:0},
    window:{state:{focused},onDidChangeWindowState:focus.event,showWarningMessage:async(...args)=>{warnings.push(args);}},
    extensions:{onDidChange:extensions.event,getExtension:()=>service.installed?extension:undefined},
  };
  const {ClangdMode}=load('clangdMode',api,{'./clangd':load('clangd',api)});
  const state={values,writes,prompts,warnings,errors,service,client,edit,workspace,folders,extensions,memory,changes,roots,
    approve:async()=>true};
  const mode=new ClangdMode({appendLine:s=>errors.push(s)},async scope=>{
    prompts.push({scope,before:{...values}});
    return state.approve();
  },{get:key=>memory[key],async update(key,value){memory[key]=value;}});
  t.after(()=>{mode.dispose();assert.deepEqual(errors,[]);});
  const setFocus=focused=>{api.window.state.focused=focused; focus.fire(api.window.state);};
  return {...state,mode,setFocus,setApproval:fn=>state.approve=fn};
}

test('the panel checks consent, root and client on enable and immediately applies a valid disable',async t=>{
  const {mode,folders:[folder],setApproval,service,writes,client,prompts}=fixture(t);
  assert(!mode.isEnabled(folder));
  let settle;
  setApproval(()=>new Promise(resolve=>settle=resolve));
  let valid=true;
  const stale=mode.setEnabled(folder,true,()=>valid);
  await tick();
  assert(!mode.isEnabled(folder));
  assert.deepEqual(writes,[]);
  valid=false;
  settle(true);
  await stale;
  const replaced=mode.setEnabled(folder,true);
  await tick();
  service.client=client();
  settle(true);
  await replaced;
  assert.deepEqual(writes,[]);
  setApproval(async()=>true);
  await mode.setEnabled(folder,true);
  assert(mode.isEnabled(folder));
  setApproval(async()=>false);
  await mode.setEnabled(folder,false,()=>false);
  assert(mode.isEnabled(folder));
  assert.deepEqual(writes,[['workspace',true]]);
  await mode.setEnabled(folder,false);
  assert(!mode.isEnabled(folder));
  assert.equal(prompts.length,3);
  assert.deepEqual(writes,[['workspace',true],['workspace',false]]);
  assert.equal(service.client.states.handlers.size,0);
  assert.equal(service.activations,0);
});

test('native Settings restores the exact prior value only for enabling and never rewrites a disable',async t=>{
  const {mode,folders:[folder],edit,setApproval,values,prompts,writes}=fixture(t);
  await tick();
  let settle;
  setApproval(()=>new Promise(resolve=>settle=resolve));
  edit('workspace',true);
  await tick();
  assert.deepEqual(values,{});
  assert(!mode.isEnabled(folder));
  settle(false);
  await tick();
  assert.deepEqual(values,{});
  edit('workspace',true);
  await tick();
  settle(true);
  await tick();
  assert(mode.isEnabled(folder));
  assert.deepEqual(values,{workspace:true});
  const count=writes.length;
  edit('workspace',false);
  await tick();
  assert.equal(values.workspace,false);
  assert(!mode.isEnabled(folder));
  assert.equal(writes.length,count);
  assert.deepEqual(prompts.map(p=>p.before),[{},{}]);
});

test('resetting a true setting to the default disables directly at every scope',async t=>{
  for (const scope of ['one','workspace','user']) {
    const {mode,folders:[a,b],edit,values,prompts,writes,service}=fixture(t,{multi:true,initial:{[scope]:true}});
    await tick();
    assert(mode.isEnabled(a));
    edit(scope,undefined);
    await tick();
    assert(!mode.isEnabled(a) && !mode.isEnabled(b));
    assert.equal(service.client.states.handlers.size,0);
    assert.deepEqual(values,{});
    assert.equal(prompts.length,1);
    assert.deepEqual(writes,[]);
  }
});

test('resetting a false override still asks before inheriting a true preference',async t=>{
  const initial={workspace:true,one:false};
  const {mode,folders:[a,b],edit,values,prompts,setApproval}=fixture(t,{multi:true,initial});
  await tick();
  assert(!mode.isEnabled(a) && mode.isEnabled(b));
  setApproval(async()=>false);
  edit('one',undefined);
  await tick();
  assert(!mode.isEnabled(a) && mode.isEnabled(b));
  assert.deepEqual(values,initial);
  assert.deepEqual(prompts.at(-1),{scope:'文件夹 one',before:initial});
  setApproval(async()=>true);
  edit('one',undefined);
  await tick();
  assert(mode.isEnabled(a) && mode.isEnabled(b));
  assert.equal(prompts.length,3);
});

test('global, workspace and folder overrides remain independent when values are reset',async t=>{
  const {mode,folders:[a,b],edit,values,writes}=fixture(t,{multi:true});
  await mode.setEnabled(a,true);
  assert.deepEqual(writes,[['one',true]]);
  edit('user',true);
  await tick();
  assert(mode.isEnabled(a) && mode.isEnabled(b));
  edit('workspace',false);
  await tick();
  assert(mode.isEnabled(a) && !mode.isEnabled(b));
  edit('workspace',undefined);
  await tick();
  assert(mode.isEnabled(a) && mode.isEnabled(b));
  await mode.setEnabled(b,false);
  edit('user',undefined);
  await tick();
  assert(mode.isEnabled(a) && !mode.isEnabled(b));
  assert.deepEqual(values,{one:true,two:false});
});

test('an unfocused window never reverts other windows’ global Settings edits or silently opts in',async t=>{
  const {mode,folders:[folder],edit,prompts,writes}=fixture(t,{focused:false});
  await tick();
  edit('user',true);
  await tick();
  assert(!mode.isEnabled(folder));
  edit('user',false);
  await tick();
  assert.deepEqual(writes,[]);
  assert.deepEqual(prompts,[]);
});

test('a service outage falls back to Norn once, including when the panel is hidden',async t=>{
  const {mode,folders:[folder],service,values,writes,client,prompts}=fixture(t);
  await mode.setEnabled(folder,true);
  const asm={uri:path('one/startup.S'),languageId:'cpp'};
  assert(!mode.state(folder,asm).available);
  assert(!mode.state(folder,asm).enabled);
  assert(mode.isEnabled(folder));
  service.client.running=false;
  service.client.states.fire();
  service.client.running=true;
  await tick();
  assert(!mode.isEnabled(folder));
  assert.equal(values.workspace,false);
  assert(mode.state(folder).available);
  await mode.setEnabled(folder,true);
  service.client=client();
  assert(!mode.isEnabled(folder));
  await tick();
  assert.equal(prompts.length,2);
  assert.deepEqual(writes.map(([,value])=>value),[true,false,true,false]);
});

test('a global opt-in is never cleared on disk by an outage and requires explicit reactivation',async t=>{
  const {mode,folders:[folder],service,memory,changes,values,edit}=fixture(t);
  await tick();
  edit('user',true);
  await tick();
  assert(mode.isEnabled(folder));
  service.enabled=false;
  changes.fire({affectsConfiguration:k=>k==='clangd.enable'});
  service.enabled=true;
  await tick();
  assert.deepEqual(values,{user:true});
  assert(!mode.isEnabled(folder));
  const next=fixture(t,{initial:values,memory});
  await tick();
  assert(!next.mode.isEnabled(next.folders[0]));
  assert.deepEqual(next.prompts,[]);
  await next.mode.setEnabled(next.folders[0],true);
  assert(next.mode.isEnabled(next.folders[0]));
});

test('existing true settings require workspace consent before use, scoped to the confirmed level',async t=>{
  const first=fixture(t,{initial:{workspace:true}});
  assert(!first.mode.isEnabled(first.folders[0]));
  await tick();
  assert(first.mode.isEnabled(first.folders[0]));
  assert.equal(first.prompts.length,1);
  const next=fixture(t,{initial:first.values,memory:first.memory});
  await tick();
  assert(next.mode.isEnabled(next.folders[0]));
  assert.deepEqual(next.prompts,[]);
  const changed=fixture(t,{initial:{user:true},memory:first.memory});
  changed.setApproval(async()=>false);
  await tick();
  assert.equal(changed.prompts.length,1);
  assert(!changed.mode.isEnabled(changed.folders[0]));
});

test('unavailable shared service blocks native Settings opt-in without activating an extension',async t=>{
  const {mode,folders:[folder],service,edit,warnings,values,prompts}=fixture(t,{installed:false});
  await tick();
  edit('workspace',true);
  await tick();
  assert.deepEqual(values,{});
  assert.equal(warnings.length,1);
  assert.deepEqual(prompts,[]);
  assert.equal(service.activations,0);
  service.installed=true;
  assert(mode.state(folder).available);
  assert(!mode.isEnabled(folder));
});

test('a second Settings edit waiting on confirmation is never mistaken for our rollback',async t=>{
  const {mode,folders:[folder],edit,setApproval,values,prompts}=fixture(t);
  await tick();
  let reply;
  setApproval(()=>new Promise(resolve=>reply=resolve));
  edit('workspace',true);
  await tick();
  edit('workspace',true);
  reply(false);
  await tick();
  assert.equal(prompts.length,2);
  assert.deepEqual(values,{});
  assert(!mode.isEnabled(folder));
  reply(true);
  await tick();
  assert(mode.isEnabled(folder));
  assert.deepEqual(values,{workspace:true});
  assert.equal(prompts.length,2);
});

test('a persisted true at startup with no shared client needs a panel confirmation after recovery',async t=>{
  const {mode,folders:[folder],service,prompts,writes,setApproval}=fixture(t,{initial:{workspace:true},installed:false});
  await tick();
  assert(!mode.state(folder).enabled);
  assert(!mode.state(folder).available);
  assert.match(mode.state(folder).reason,/安装并启用/);
  assert.equal(prompts.length,0);
  service.installed=true;
  assert(!mode.state(folder).enabled);
  assert(mode.state(folder).available);
  setApproval(async()=>false);
  await mode.setEnabled(folder,true);
  assert(!mode.isEnabled(folder));
  setApproval(async()=>true);
  await mode.setEnabled(folder,true);
  assert(mode.isEnabled(folder));
  assert.deepEqual(writes,[]);
  assert.equal(prompts.length,2);
});

test('an approved startup setting cannot reactivate a disabled or stopped client',async t=>{
  for (const disable of [service=>service.enabled=false,service=>service.client.running=false]) {
    const initial={workspace:true};
    const first=fixture(t,{initial});
    await tick();
    const {mode,folders:[folder],service,prompts,writes}=fixture(t,{initial,memory:first.memory});
    disable(service);
    await tick();
    assert(!mode.state(folder).enabled);
    assert(!mode.state(folder).available);
    assert.match(mode.state(folder).reason,/启用|尚未就绪/);
    service.enabled=service.client.running=true;
    assert(mode.state(folder).available);
    assert(!mode.isEnabled(folder));
    assert.equal(service.activations,0);
    assert.deepEqual(prompts,[]);
    assert.deepEqual(writes,[]);
  }
});

test('failed Settings rollback or panel write cannot grant permission or permanently block retry',async t=>{
  for (const native of [true,false]) {
    const {mode,folders:[folder],service,edit,errors,warnings}=fixture(t);
    await tick();
    service.failWrite=true;
    if (native) { edit('workspace',true); } else { await mode.setEnabled(folder,true); }
    await tick();
    assert(!mode.isEnabled(folder));
    assert.equal(warnings.length,1);
    assert.match(errors.shift(),/read-only settings/);
    service.failWrite=false;
    await mode.setEnabled(folder,true);
    assert(mode.isEnabled(folder));
  }
});

test('a workspace folder removed while Settings awaits consent receives no later write',async t=>{
  const {mode,workspace,folders,roots,writes,edit,setApproval}=fixture(t,{multi:true});
  let settle;
  setApproval(()=>new Promise(resolve=>settle=resolve));
  edit('two',true);
  await tick();
  const removed=folders[1];
  workspace.workspaceFolders=[folders[0]];
  roots.fire({removed:[removed],added:[]});
  settle(true);
  await tick();
  assert(!mode.isEnabled(removed));
  assert.deepEqual(writes,[['two',undefined]]);
});

test('a shared startup preference prompts once even in a multi-root workspace',async t=>{
  const {mode,folders,prompts}=fixture(t,{multi:true,initial:{workspace:true}});
  await tick();
  assert.equal(prompts.length,1);
  assert(folders.every(folder=>mode.isEnabled(folder)));
});

test('replacement during a settings write cannot bind the new service to an old confirmation',async t=>{
  const {mode,folders:[folder],values,service,prompts,client}=fixture(t);
  service.afterWrite=()=>{service.client=client();};
  await mode.setEnabled(folder,true);
  await tick();
  assert.deepEqual(values,{});
  assert.equal(prompts.length,1);
  assert(!mode.isEnabled(folder));
});

test('a native disable detaches only the affected root, even when subsequent writes are blocked',async t=>{
  const {mode,folders:[a,b],service,edit,prompts,writes,values}=fixture(t,{multi:true});
  await mode.setEnabled(a,true);
  await mode.setEnabled(b,true);
  let events=0;
  mode.onDidChange(()=>events++);
  service.failWrite=true;
  edit('one',false);
  await tick();
  assert.equal(prompts.length,2);
  assert.deepEqual(writes,[['one',true],['two',true]]);
  assert.equal(events,1);
  assert.deepEqual(values,{one:false,two:true});
  assert(!mode.state(a).enabled);
  assert(!mode.isEnabled(a));
  assert(mode.isEnabled(b));
  service.failWrite=false;
  await mode.setEnabled(a,true);
  assert(mode.isEnabled(a));
});

test('a passive window never writes shared .vscode settings or repeats the owner prompt',async t=>{
  for (const [multi,key] of [[false,'workspace'],[true,'one']]) {
    const {mode,folders:[a],edit,writes,prompts,setFocus}=fixture(t,{multi,focused:false});
    await tick();
    edit(key,true);
    await tick();
    setFocus(true);
    await tick();
    assert.deepEqual(writes,[]);
    assert.deepEqual(prompts,[]);
    assert(!mode.isEnabled(a));
    await mode.setEnabled(a,true);
    assert.equal(prompts.length,1);
    assert(mode.isEnabled(a));
  }
});

test('a global disable also revokes background consent before focus returns',async t=>{
  const {mode,folders:[a],edit,writes,prompts,setFocus,service}=fixture(t,{initial:{user:true}});
  await tick();
  assert(mode.isEnabled(a));
  setFocus(false);
  edit('user',false);
  await tick();
  assert(!mode.isEnabled(a));
  assert.equal(service.client.states.handlers.size,0);
  edit('user',true);
  await tick();
  assert(!mode.isEnabled(a));
  setFocus(true);
  await tick();
  assert(!mode.isEnabled(a));
  assert.equal(prompts.length,1);
  assert.deepEqual(writes,[]);
});

test('a passive window drops stale permissions when a workspace disable survives focus change',async t=>{
  const {mode,folders:[a],edit,setFocus,service,client,writes}=fixture(t,{initial:{workspace:true}});
  await tick();
  setFocus(false);
  edit('workspace',false);
  await tick();
  setFocus(true);
  await tick();
  assert(!mode.isEnabled(a));
  assert.equal(service.client.states.handlers.size,0);
  setFocus(false);
  edit('workspace',true);
  await tick();
  assert(!mode.isEnabled(a));
  service.client=client();
  assert.deepEqual(writes,[]);
});

test('removal during the final workspace write cannot attach a client for the removed folder',async t=>{
  const {mode,folders:[a,b],workspace,roots,edit,values,service}=fixture(t,{multi:true});
  service.afterWrite=()=>{
    if (values.workspace!==true) { return; }
    workspace.workspaceFolders=[a];
    roots.fire({removed:[b],added:[]});
  };
  edit('workspace',true);
  await tick();
  assert(mode.isEnabled(a));
  assert(!mode.isEnabled(b));
  assert.equal(service.client.states.handlers.size,1);
});
