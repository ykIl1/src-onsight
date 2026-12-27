const {test}=require('node:test');
const assert=require('node:assert/strict');
const {transformSync}=require('esbuild');
const {readFileSync}=require('node:fs');
function load(name, vscode={}, dependencies={}) {
  const source=readFileSync(require.resolve('../src/'+name+'.ts'),'utf8');
  const mod={exports:{}};
  const {code}=transformSync(source,{loader:'ts',format:'cjs'});
  new Function('module','require',code)(mod,id=>id==='vscode'?vscode:dependencies[id]??(id.startsWith('.')?{}:require(id)));
  return mod.exports;
}
const uri='file:///src/a.cpp';
const parse=s=>({scheme:'file',fsPath:s.slice(7),toString:()=>s});
const api={Uri:{parse}};
const lib={'vscode-languageclient/node':{ResponseError:class extends Error {}}};
const {mergeLocations,agreeEdits}=load('clangd',api,{...lib,'./core':load('core')});
const {IndexFeedback}=load('indexCoverage');
const covered={phase:'partial',current:8,total:10,percent:80,skipped:2,pending:0,failed:0};
const ready={...covered,phase:'ready',current:10,percent:100,skipped:0};

test('short updates do not repaint and consecutive slow batches keep the previous coverage', t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const seen=[];
  const feedback=new IndexFeedback(s=>seen.push(s));
  feedback.reset(covered);
  for(let i=0;i<100;i++) feedback.changed({...covered});
  feedback.activity({active:false});
  assert.deepEqual(seen,[covered]);
  feedback.activity({active:true,files:null});
  feedback.activity({active:true,files:3});
  feedback.activity({active:true,files:3});
  assert.deepEqual(seen,[covered,{...covered,phase:'updating',updateFiles:undefined},
    {...covered,phase:'updating',updateFiles:3}]);
  feedback.activity({active:false});
  feedback.changed(ready);
  t.mock.timers.tick(155);
  feedback.activity({active:true,files:1});
  t.mock.timers.tick(500);
  assert.deepEqual(seen.at(-1),{...covered,phase:'updating',updateFiles:1});
  assert.equal(seen.length,4);
  feedback.activity({active:false});
  t.mock.timers.tick(180);
  assert.deepEqual(seen.at(-1),ready);
  assert.equal(seen.length,5);
});

test('builds and restarts supersede old batches and disposal cancels pending feedback per root', t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const seen=[], other=[];
  const a=new IndexFeedback(s=>seen.push(s)), b=new IndexFeedback(s=>other.push(s));
  for (const f of [a,b]) {
    f.reset(ready);
    f.activity({active:true,files:2});
    f.activity({active:false});
    f.changed(covered);
  }
  const build={...ready,phase:'building',current:2,percent:20,pending:8};
  a.reset(build);
  a.changed(ready);
  a.activity({active:true,files:1});
  t.mock.timers.tick(200);
  assert.deepEqual(seen.at(-1),build);
  assert.deepEqual(other.at(-1),covered);
  for (const phase of ['preview','scanning']) {
    a.reset({...build,phase});
    a.activity({active:true,files:4});
    assert.equal(seen.at(-1).phase,phase);
  }
  a.reset(ready);
  a.activity({active:true,files:1});
  a.reset({...ready,phase:'error',error:'stopped'});
  a.activity({active:false});
  t.mock.timers.tick(1000);
  assert.equal(seen.at(-1).phase,'error');
  b.activity({active:true,files:1});
  b.activity({active:false});
  b.dispose();
  const count=other.length;
  b.reset(ready);
  t.mock.timers.tick(1000);
  assert.equal(other.length,count);
});
const location=(n,id,decl=false)=>({
  uri,range:{start:{line:1,character:n},end:{line:1,character:n+3}},
  data:{symbolId:id},declaration:decl,
});

test('navigation accepts a trusted local compilation database independently of any clangd client',()=>{
  const path=require('node:path');
  let selected='',args=['--compile-commands-dir=build/tool'];
  const folder={uri:{scheme:'file',fsPath:path.resolve('example')}};
  const workspace={isTrusted:true,getConfiguration:(name,root)=>{
    assert.equal(root,folder.uri);
    return {get:key=>name==='clangd' ? (key==='arguments'?args:undefined) : selected};
  }};
  const {navigationDatabase}=load('projectIndex',{workspace},lib);
  const db=dir=>path.resolve(folder.uri.fsPath,dir,'compile_commands.json');
  assert.equal(navigationDatabase(folder),db('build/tool'));
  selected='one/compile_commands.json';
  assert.equal(navigationDatabase(folder),db('one'));
  args=undefined;
  selected='${workspaceFolder}/two';
  assert.equal(navigationDatabase(folder),db('two'));
  for (selected of ['','https://example.com','//server/share','${env:BUILD}']) {
    assert.equal(navigationDatabase(folder),undefined);
  }
  selected='one';
  workspace.isTrusted=false;
  assert.equal(navigationDatabase(folder),undefined);
});

test('build inputs include new configs under build/.vscode, without watching caches or arbitrary JSON',()=>{
  const {isBuildInput}=load('projectIndex',api,lib);
  for (const path of ['compile_commands.json','build\\compile_flags.txt','.vscode/c_cpp_properties.json',
    'firmware/board.uvprojx','.source-onsight/config.json','out/include/generated/autoconf.h','Makefile']) {
    assert(isBuildInput(path),path);
  }
  for (const path of ['package.json','config.json','.source-onsight/cache/a.mk','node_modules/Makefile','main.c']) {
    assert(!isBuildInput(path),path);
  }
});

test('warm compiler locations add missing sites, retaining companion declarations and native alternatives',()=>{
  const first=location(1,'a'), second=location(5,'b'), other=location(9,'c'), decl=location(10,'b',true);
  const hits=[first,second,decl];
  assert.deepEqual(mergeLocations(hits,[second,other,other]),[second,other,first,decl]);
  assert.deepEqual(mergeLocations([], [other]),[other]);
  assert.deepEqual(mergeLocations(hits,[]),hits);
  const shorter={uri,range:{start:second.range.start,end:{line:1,character:6}}};
  assert.deepEqual(mergeLocations(hits,[shorter,other]),[second,other,first,decl]);
});

test('rename checks every file and exact UTF-16 span and refuses extra edits and file operations',()=>{
  const edit=n=>({range:location(n).range,newText:'renamed'});
  const native={changes:{[uri]:[edit(1),edit(5)]}};
  const other={documentChanges:[{textDocument:{uri,version:1},edits:[edit(5),edit(1)]}]};
  assert(agreeEdits(native,other));
  assert(!agreeEdits(native,null));
  assert(!agreeEdits(native,{changes:{[uri]:[edit(1)]}}));
  assert(!agreeEdits(native,{changes:{[uri]:[edit(1),edit(6)]}}));
  assert(!agreeEdits(native,{changes:{[uri]:[edit(1),{...edit(5),newText:'different'}]}}));
  assert(!agreeEdits(native,{changes:{...native.changes,'file:///src/b.cpp':[edit(1)]}}));
  other.documentChanges.push({kind:'create',uri});
  assert(!agreeEdits(native,other));
});

const position=location(1).range.start;
const params={textDocument:{uri},position};
const edit={changes:{[uri]:[{range:location(1).range,newText:'renamed'}]}};

class CancellationTokenSource {
  listeners=new Set();
  token={isCancellationRequested:false,onCancellationRequested:f=>{
    this.listeners.add(f);
    return {dispose:()=>this.listeners.delete(f)};
  }};
  cancel() {
    if (this.token.isCancellationRequested) { return; }
    this.token.isCancellationRequested=true;
    for (const callback of this.listeners) { callback(); }
  }
  dispose() { this.listeners.clear();this.token.disposed=true; }
}

// Exercise the official extension API boundary. The shared client can disappear
// or change identity on restart, and owns its entire document lifecycle.
function shared(options={}) {
  const state={enabled:true,clangdEnabled:true,trusted:true,installed:true,activations:0,
    requests:[],sideEffects:[],messages:[],request:async()=>edit,...options};
  const doc={uri:parse(uri),fileName:'a.cpp',languageId:'cpp',version:1};
  const track=name=>()=>state.sideEffects.push(name);
  const selector=[{scheme:'file',language:'cpp'}];
  const client={
    clientOptions:{documentSelector:selector},
    initializeResult:{capabilities:{positionEncoding:'utf-16'}},
    isRunning:()=>true,
    code2ProtocolConverter:{asTextDocumentIdentifier:d=>({uri:d.uri.toString()}),asPosition:p=>p},
    async sendRequest(method,p,token) {
      state.requests.push(method);
      return state.request(method,p,token);
    },
    sendNotification:track('notification'),start:track('start'),stop:track('stop'),dispose:track('dispose'),
  };
  state.client=client;
  const extension={
    isActive:state.enabled===true,
    exports:{getApi(version) {
      assert.equal(version,1);
      return {languageClient:state.client};
    }},
    async activate() {
      state.activations++;
      this.isActive=true;
      return this.exports;
    },
  };
  const workspace={
    isTrusted:state.trusted,textDocuments:[doc],
    getConfiguration:section=>({get(key,fallback){
      if (key==='path') { state.sideEffects.push('path'); }
      if (section==='source-onsight.clangd' && key==='enabled') { return state.enabled; }
      if (section==='clangd' && key==='enable') { return state.clangdEnabled; }
      return fallback;
    }}),
  };
  const localApi={...api,workspace,CancellationTokenSource,CancellationError:class extends Error {},
    extensions:{getExtension:id=>state.installed && id==='llvm-vs-code-extensions.vscode-clangd'?extension:undefined},
    languages:{match:(filters,d)=>filters.some(f=>f.language===d.languageId)?10:0},
  };
  const childProcess={spawn:track('spawn')};
  const {ClangdVerifier,verificationState}=load('clangd',localApi,{...lib,'node:child_process':childProcess,child_process:childProcess});
  const folder={uri:parse('file:///src')};
  const verifier=new ClangdVerifier(folder,{appendLine:m=>state.messages.push(m)},u=>u.fsPath.startsWith('/src/'),()=>state.enabled===true);
  const rename=(native=async()=>edit)=>verifier.verify('textDocument/rename',{...params,newName:'renamed'},native);
  return {verifier,state,doc,docs:workspace.textDocuments,rename,extension,client,verificationState,folder};
}

test('one opt-in switch, no executable path, no activation when disabled or untrusted',async()=>{
  const settings=require('../package.json').contributes.configuration.properties;
  assert.equal(settings['source-onsight.clangd.enabled'].default,false);
  assert(!('source-onsight.clangd.path' in settings));
  for (const options of [{enabled:false},{enabled:'false'},{enabled:1},{trusted:false}]) {
    const {state,rename}=shared(options);
    assert.equal(await rename(),edit);
    assert.equal(state.activations,0);
    assert.deepEqual(state.requests,[]);
    assert.deepEqual(state.sideEffects,[]);
  }
});

test('the navigation selector only updates the active folder and allows opt-out while offline',async()=>{
  const writes=[];
  const workspace={
    workspaceFile:parse('file:///src.code-workspace'),
    getConfiguration:(section,uri)=>({update:(key,value,scope)=>writes.push([section,uri,key,value,scope])}),
  };
  const {SourceOnsightController}=load('controller',{workspace,ConfigurationTarget:{Workspace:2,WorkspaceFolder:3}});
  const c=Object.create(SourceOnsightController.prototype);
  const folder={uri:parse('file:///src')};
  const root=folder.uri.toString();
  const verification={root,enabled:false,available:true};
  c.projectIndex={mode:{setEnabled:(target,enabled,valid)=>{
    if (valid()) { writes.push([target.uri,enabled]); }
  }}};
  c.panelVerification=()=>({folder,verification});
  c.postState=()=>{};
  const send=(enabled,target=root)=>c.onWebviewMessage({type:'setVerification',enabled,root:target});
  await send(true,root+'/old');
  await send('false');
  await send(false);
  verification.available=false;
  await send(true);
  assert.deepEqual(writes,[]);
  verification.available=true;
  await send(true);
  verification.enabled=true;
  verification.available=false;
  await send(false);
  assert.deepEqual(writes,[
    [folder.uri,true],
    [folder.uri,false],
  ]);
});

test('a non-source or excluded document never redirects the dropdown to a previous source root',async()=>{
  const {verificationState,folder,doc,extension}=shared({enabled:false});
  extension.isActive=true;
  const second={uri:parse('file:///second')};
  const window={activeTextEditor:{document:doc}};
  const workspace={
    workspaceFolders:[folder,second],
    getWorkspaceFolder:uri=>uri===doc.uri ? folder : second,
    getConfiguration(){throw Error('unexpected configuration write');},
  };
  const {SourceOnsightController}=load('controller',{window,workspace},{'./clangd':{verificationState}});
  const c=Object.create(SourceOnsightController.prototype);
  c.projectIndex={mode:{state:verificationState}};
  c.lastEditor=window.activeTextEditor;
  c.isSupportedDocument=d=>d===doc;
  c.postState=()=>{};
  const stale=c.panelVerification().verification;
  assert.equal(stale.available,true);
  assert.equal(stale.root,folder.uri.toString());
  for (const name of ['README.md','excluded.cpp']) {
    const document={uri:parse('file:///second/'+name),languageId:name.endsWith('.cpp')?'cpp':'markdown'};
    c.verificationDocument=document;
    for (const editor of [{document},undefined]) {
      window.activeTextEditor=editor;
      const current=c.panelVerification().verification;
      assert.equal(current.root,second.uri.toString());
      assert.equal(current.available,false);
      assert.match(current.reason,/索引范围/);
      await c.onWebviewMessage({type:'setVerification',enabled:true,root:stale.root});
      await c.onWebviewMessage({type:'setVerification',enabled:true,root:current.root});
    }
  }
});

test('a verification transition preserves manual queries even when automatic tracking is off',async()=>{
  const {SourceOnsightController}=load('controller',{
    workspace:{getConfiguration:()=>({get:()=>false})},CancellationTokenSource,
  },{'./relationBuilder':{availableModesFor:()=>[],defaultModeFor:()=>'references'}});
  for (const timing of ['before','during']) {
    const c=Object.create(SourceOnsightController.prototype);
    const editor={document:{uri:parse(uri)},selection:{active:position}};
    const prior={root:'file:///src',available:false,enabled:true};
    const online={...prior,available:true};
    let mode=timing==='before'?online:prior;
    const calls=[];
    Object.assign(c,{
      followCursor:false,trackingMode:'off',analysisRevision:0,panes:{context:true,relation:false},
      state:{},tab:{},lastVerification:prior,windows:{showState(){}},shortcuts:{},
      projectIndex:{snapshot:()=>({root:prior.root}),semanticEnabled:()=>false},activeEditor:()=>editor,isSupportedDocument:()=>true,
      selectionKey:()=>uri,panelVerification:()=>({verification:mode}),panelStateFields:()=>({}),
      watchVerification(){},invalidateViews(){},scheduleRefresh(){},updateStatusBar(){},resetContextHistory(){},
      service:{
        async resolveEditorSymbol(_editor,_tracking,manual,stale){
          calls.push([manual,stale()]);
          if (timing==='during' && mode===prior) { mode=online; c.postState(); }
          return {symbol:{key:'leaf'},matches:[],matchSymbols:[]};
        },
        async findDeclarationFromReferences(){},
        async getContext(){return {name:'leaf'};},
      },
    });
    await c.runAnalysis(true);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(calls,timing==='before'?[[true,false]]:[[true,false],[true,false]]);
    assert.equal(c.state.status,'ready');
    assert.equal(c.contextState.symbol.key,'leaf');
    assert.deepEqual(c.state.verification,online);
  }
});

test('native rendering precedes a delayed supplement, and opt-out restores the pinned native preview',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {SourceOnsightController}=load('controller',{
    workspace:{getConfiguration:()=>({get:()=>false})},CancellationTokenSource,
  },{'./relationBuilder':{availableModesFor:()=>[],defaultModeFor:()=>'references'}});
  const c=Object.create(SourceOnsightController.prototype);
  const editor={document:{uri:parse(uri)},selection:{active:position}};
  const hits=name=>{
    const symbol={key:name,definition:{uri},entry:{clangd:name==='peer'?'supplement':undefined}};
    return {symbol,matches:[],matchSymbols:[symbol]};
  };
  const pending=Promise.withResolvers();
  const order=[];
  let enabled=true;
  const tab={history:[]};
  Object.assign(c,{
    analysisRevision:0,followCursor:false,trackingMode:'off',panes:{context:true,relation:false},
    state:{},tab,relationTabs:[tab],windows:{visible:true},nativePreviews:new WeakMap(),nativeTrees:new WeakMap(),
    contextHistory:[],contextHistoryIndex:-1,
    projectIndex:{semanticEnabled:()=>enabled,snapshot:()=>({root:'file:///src',generation:1})},
    activeEditor:()=>editor,selectionKey:()=>uri,isSupportedDocument:()=>true,
    panelStateFields:()=>({}),updateStatusBar(){},checkVerification(){},
    postState(){ if (!this.state.loading) { order.push(this.contextState?.symbol.key); } },
    service:{
      async resolveEditorSymbol(){return hits('native');},async findDeclarationFromReferences(){},
      async getContext(symbol){return {symbol,activeView:'definition'};},
      async supplementDefinitions(){order.push('request');return pending.promise;},
    },
  });
  await c.runAnalysis(true);
  assert.deepEqual(order,['native']);
  t.mock.timers.tick(199);
  assert.deepEqual(order,['native']);
  t.mock.timers.tick(1);
  assert.deepEqual(order,['native','request']);
  assert.equal(c.state.loading,false);
  pending.resolve(hits('peer'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,['native','request','peer']);
  c.contextLocked=true;
  enabled=false;
  c.modeChanged();
  assert.equal(c.contextState.symbol.key,'native');
  assert.equal(c.contextLocked,true);
  assert.equal(c.contextHistory[0].symbol.key,'native');
  assert.equal(c.debounceTimer,undefined);
});

test('opting out keeps the selected native declaration view when an alternative disappears',async()=>{
  const {SourceOnsightController}=load('controller');
  const c=Object.create(SourceOnsightController.prototype);
  const native={key:'native',entry:{},definition:{uri}};
  const peer={key:'peer',entry:{clangd:'supplement'},definition:{uri}};
  const matchSymbols=[peer,native];
  const matches=matchSymbols.map((s,index)=>({index,label:s.key}));
  const tab={history:[]};
  Object.assign(c,{
    state:{},tab,relationTabs:[tab],contextHistory:[],contextHistoryIndex:-1,analysisRevision:0,
    nativePreviews:new WeakMap(),projectIndex:{semanticEnabled:()=>false},
    contextState:{symbol:native,matchSymbols,matches,activeMatch:1,context:{availableViews:['declaration']}},
    postState(){},publishSnapshot(){},updateStatusBar(){},panelStateFields(){return {};},
    service:{async getContext(symbol,activeView){return {symbol,activeView,matches,activeMatch:1};}},
  });
  await c.setContextView('declaration');
  c.contextLocked=true;
  tab.preview=c.contextState;
  c.discardDisabledOverlays();
  assert.equal(tab.preview,c.contextState);
  assert.equal(c.contextState.symbol,native);
  assert.equal(c.contextState.view,'declaration');
  assert.deepEqual(c.contextState.matchSymbols,[native]);
  for (const state of [c.contextState,c.contextState.context]) {
    assert.equal(state.activeMatch,0);
    assert.deepEqual(state.matches,[{index:0,label:'native'}]);
  }
  assert.equal(matches[1].index,1);
});

test('a manual supplemental selection restores a locked native tree without its overlay sites',async()=>{
  const {SourceOnsightController}=load('controller',{},{
    './relationBuilder':{availableModesFor:()=>[{value:'callers'}]},
  });
  const c=Object.create(SourceOnsightController.prototype);
  const native={key:'native',entry:{},definition:{uri}};
  const peer={key:'peer',entry:{clangd:'supplement'},definition:{uri}};
  const tree={root:{symbol:native},mode:'callers',depth:2};
  const tab={root:native,tree,history:[],mode:'callers',depth:2};
  let restored;
  Object.assign(c,{
    state:{},tab,relationTabs:[tab],contextHistory:[],analysisRevision:0,treeViews:new WeakMap([[tree,{}]]),
    nativePreviews:new WeakMap(),nativeTrees:new WeakMap(),projectIndex:{semanticEnabled:()=>false},
    contextState:{symbol:native,matchSymbols:[native,peer],matches:[],activeMatch:0,context:{}},
    panes:{relation:true},cancelPendingAnalysis(){},publishSnapshot(){},supplementTree(){},
    service:{async findDeclarationFromReferences(){}},
    builder:{async build(symbol){return {root:{symbol}};},restoreNative(t){restored=t;return true;}},
  });
  await c.selectMatch(1);
  assert.equal(tab.root,peer);
  tab.locked=true;
  c.discardDisabledOverlays();
  assert.equal(tab.locked,true);
  assert.equal(tab.root,native);
  assert.equal(tab.tree,tree);
  assert.equal(restored,tree);
  assert.equal(c.treeViews.has(tree),false);
  assert.equal(tab.history[tab.historyIndex].root,native);
});

test('a view hidden during the debounce retries at the same position when shown again',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {SourceOnsightController}=load('controller',{CancellationTokenSource});
  const c=Object.create(SourceOnsightController.prototype);
  Object.assign(c,{
    panes:{context:true},windows:{visible:true},lastAnalysisKey:'same',
    projectIndex:{semanticEnabled:()=>true,snapshot:()=>({generation:1})},
  });
  let requests=0;
  const schedule=()=>c.deferSupplement(uri,async()=>{requests++;});
  schedule();
  c.windows.visible=false;
  t.mock.timers.tick(200);
  assert.equal(requests,0);
  assert.equal(c.lastAnalysisKey,'');
  c.windows.visible=true;
  c.lastAnalysisKey='same';
  schedule();
  t.mock.timers.tick(200);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests,1);
  assert.equal(c.lastAnalysisKey,'same');
});

test('a pending graph preview cannot restore a compiler-only result after opt-out',async()=>{
  const {SourceOnsightController}=load('controller');
  const c=Object.create(SourceOnsightController.prototype);
  const symbol={entry:{clangd:'supplement'},definition:{uri}};
  const pending=Promise.withResolvers();
  const tab={history:[]};
  Object.assign(c,{
    analysisRevision:1,panes:{context:true,relation:false},contextHistory:[],tab,relationTabs:[tab],
    state:{},projectIndex:{semanticEnabled:()=>false},service:{getContext:()=>pending.promise},
    postState(){},publishSnapshot(){},checkVerification(){},
  });
  const preview=c.rebuildContext(symbol,'definition',[],[symbol],0);
  assert.equal(c.state.loading,true);
  c.modeChanged();
  pending.resolve({symbol,activeView:'definition'});
  await preview;
  assert.equal(c.state.loading,false);
  assert.equal(c.contextState,undefined);
});

test('the saved preference and passive service availability are independent across restarts',()=>{
  const {verificationState,folder,doc,extension,state,client}=shared({enabled:false});
  const read=()=>verificationState(folder,doc);
  const status=()=>{const {enabled,available}=read(); return {enabled,available};};
  assert.equal(verificationState(undefined).enabled,false);
  assert.equal(verificationState(undefined).available,false);
  assert.deepEqual(status(),{enabled:false,available:false});
  state.enabled=true;
  assert.deepEqual(status(),{enabled:true,available:false});
  assert.equal(state.activations,0);
  state.enabled=false;
  extension.isActive=true;
  assert.deepEqual(status(),{enabled:false,available:true});
  state.enabled=true;
  assert.equal(read().root,folder.uri.toString());
  assert.deepEqual(status(),{enabled:true,available:true});
  state.client=undefined;
  assert.deepEqual(status(),{enabled:true,available:false});
  state.client={...client};
  assert.deepEqual(status(),{enabled:true,available:true});
  assert.equal(state.activations,0);
  assert.deepEqual(state.requests,[]);
  assert.deepEqual(state.sideEffects,[]);
  state.enabled='false';
  assert.equal(read().enabled,false);
  const untrusted=shared({trusted:false});
  untrusted.extension.isActive=true;
  const locked=untrusted.verificationState(untrusted.folder,untrusted.doc);
  assert.equal(locked.available,false);
  assert.match(locked.reason,/信任/);
});

test('assembly stays on Norn even when VS Code associates it with C++',async()=>{
  const {verificationState,folder,doc,extension,state,verifier}=shared();
  extension.isActive=true;
  for (const name of ['startup.S','entry.asm']) {
    doc.uri=parse('file:///src/'+name);
    doc.fileName=name;
    const status=verificationState(folder,doc);
    assert.equal(status.enabled,true);
    assert.equal(status.available,false);
    assert.match(status.reason,/汇编/);
    const native=[location(1,'start')];
    const query={...params,textDocument:{uri:doc.uri.toString()}};
    assert.equal(await verifier.verify('textDocument/definition',query,async()=>native),native);
  }
  assert.deepEqual(state.requests,[]);
});

test('read-only requests never wait for clangd, edits use the already running client',async()=>{
  const {state,doc,verifier,rename,client}=shared();
  const hit=location(1,'a'),alternative=location(5,'b');
  const native=async()=>[alternative,hit];
  doc.isDirty=true;
  const textDocument={uri:'file:///canonical/a.cpp'};
  client.code2ProtocolConverter.asTextDocumentIdentifier=()=>textDocument;
  state.request=async()=>new Promise(()=>{});
  for (const method of ['source-onsight/resolve','textDocument/definition','textDocument/references']) {
    const result=await verifier.verify(method,params,native);
    assert.deepEqual(result,[alternative,hit]);
  }
  assert.deepEqual(state.requests,[]);
  state.request=async()=>hit.range;
  const prepare={range:hit.range,placeholder:'old'};
  assert.equal(await verifier.verify('textDocument/prepareRename',params,async()=>prepare),prepare);
  state.request=async(method,p)=>{assert.deepEqual(p,{textDocument,position,newName:'renamed'});return edit;};
  assert.equal(await rename(),edit);
  assert.deepEqual(state.requests,['textDocument/prepareRename','textDocument/rename']);
  assert.equal(state.activations,0);
  verifier.reset();
  state.enabled=false;
  verifier.configure();
  assert.deepEqual(state.sideEffects,[]);
});

test('verification leaves empty lookups, enclosing symbols and relation batches to Norn',async()=>{
  const {state,verifier}=shared({request:async()=>[location(5,'compiler-only')]});
  const rows=[location(1,'native')];
  for (const [method,query,native] of [
    ['source-onsight/resolve',params,[]],
    ['source-onsight/resolve',{...params,enclosing:true},rows],
    ['textDocument/references',params,[]],
    ['si/relation',params,rows],
    ['source-onsight/related',{...params,mode:'references'},rows],
    ['source-onsight/relatedBatch',{requests:[params]},[rows]],
    ['source-onsight/relationBatch',{requests:[params]},[rows]],
  ]) {
    assert.equal(await verifier.verify(method,query,async()=>native),native);
  }
  assert.equal(state.activations,0);
  assert.deepEqual(state.requests,[]);
});

test('a stopped or inactive official client cannot be activated by an edit',async()=>{
  const {state,rename,extension}=shared();
  extension.isActive=false;
  assert.equal(await rename(),null);
  assert.equal(state.activations,0);
  assert.deepEqual(state.requests,[]);
});

test('timeout, parent cancellation and reset cancel only the borrowed request',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const cause of ['timeout','parent','reset']) {
    const {verifier,state}=shared();
    const parent=new CancellationTokenSource();
    const started=Promise.withResolvers();
    const hits=[location(1,'a')];
    state.request=async(_op,_p,token)=>{
      started.resolve(token);
      return new Promise((_,reject)=>token.onCancellationRequested(()=>reject(new Error('cancelled'))));
    };
    const answer=verifier.verify('textDocument/rename',{...params,newName:'renamed'},async()=>edit,parent.token);
    const child=await Promise.race([started.promise,answer.then(()=>assert.fail('no request'))]);
    assert(child && child!==parent.token);
    if (cause==='parent') { parent.cancel(); }
    else if (cause==='reset') { verifier.reset(); }
    else { t.mock.timers.tick(10001); }
    assert.equal(await answer,null,cause);
    assert.equal(child.isCancellationRequested,true,cause);
    assert.equal(child.disposed,true,cause);
    assert.equal(parent.listeners.size,0,cause);
    assert.equal(parent.token.isCancellationRequested,cause==='parent');
    assert.deepEqual(state.sideEffects,[]);
  }
});

test('unavailable shared service preserves navigation, blocks verified edits and can recover',async()=>{
  const hits=[location(1,'a')];
  for (const unavailable of [
    s=>{s.state.installed=false;},
    s=>{s.state.clangdEnabled=false;},
    s=>{s.extension.exports={};},
    s=>{s.state.client=undefined;},
    s=>{s.client.isRunning=()=>false;},
    s=>{s.client.clientOptions.documentSelector=[{language:'c'}];},
    s=>{s.client.initializeResult.capabilities.positionEncoding='utf-8';},
  ]) {
    const s=shared();
    s.extension.isActive=true;
    unavailable(s);
    const status=s.verificationState(s.folder,s.doc);
    assert.equal(status.available,false);
    assert.equal(status.enabled,true);
    assert(status.reason);
    assert.equal(s.state.activations,0);
    assert.deepEqual(await s.verifier.verify('textDocument/definition',params,async()=>hits),hits);
    assert.equal(await s.rename(),null);
    if (!s.state.clangdEnabled) { assert.equal(s.state.activations,0); }
    assert.deepEqual(s.state.requests,[]);
    assert.deepEqual(s.state.sideEffects,[]);
  }
  const s=shared({request:async()=>{throw new Error('client restarting');}});
  assert.equal(await s.rename(),null);
  assert.equal(await s.rename(),null);
  assert.equal(s.verifier.status().failed,true);
  assert.equal(s.state.messages.length,1);
  s.state.client={...s.client,sendRequest:async()=>edit};
  assert.equal(await s.rename(),edit);
  assert.equal(s.verifier.status().failed,false);
  assert.deepEqual(s.state.requests,['textDocument/rename','textDocument/rename']);
  assert.deepEqual(s.state.sideEffects,[]);
});

test('a delayed rename cannot outlive an editor, disk, service or settings change',async()=>{
  const run=async(duringRequest,duringRecheck)=>{
    const s=shared();
    s.state.request=async()=>{duringRequest?.(s);return edit;};
    let calls=0;
    return s.rename(async()=>++calls===2 && duringRecheck ? duringRecheck(s) : edit);
  };
  assert.equal(await run(),edit);
  assert.equal(await run(s=>s.doc.version++),null);
  assert.equal(await run(undefined,()=>null),null);
  assert.equal(await run(s=>s.verifier.reset()),null);
  assert.equal(await run(s=>{s.state.enabled=false;}),null);
  const restart=s=>{s.state.client={...s.client};return edit;};
  assert.equal(await run(restart),null);
  assert.equal(await run(undefined,restart),null);
});

test('clangd rename guards clean dependencies and newly dirty files through the final native check',async()=>{
  const otherUri='file:///src/b.cpp';
  const edits=[{range:location(1).range,newText:'renamed'}];
  const edit={changes:{[uri]:edits,[otherUri]:edits}};
  const run=async(duringPeer,duringRecheck)=>{
    const {state,docs,doc,rename}=shared();
    const other={...doc,uri:parse(otherUri),fileName:'b.cpp',isDirty:false};
    docs.push(other);
    let calls=0;
    state.request=async()=>{
      duringPeer?.(other,docs);
      return edit;
    };
    const result=await rename(async()=>{
      if (++calls===2) { duringRecheck?.(other); }
      return edit;
    });
    assert.deepEqual(state.sideEffects,[]);
    return result;
  };
  const modify=d=>{d.version++;d.isDirty=true;};
  const openDirty=path=>(_other,docs)=>docs.push({uri:parse(path),fileName:'new.cpp',version:2,isDirty:true});
  assert.equal(await run(modify),null);
  assert.equal(await run(undefined,modify),null);
  assert.equal(await run(openDirty('file:///src/new.cpp')),null);
  assert.equal(await run(openDirty('file:///other/new.cpp')),edit);
});

test('relation sibling prefetch preserves DFS order, cycles, duplicate policy and the node limit',async()=>{
  const {RelationBuilder}=load('relationBuilder',{},{
    './core':load('core'),'./internal':load('internal')
  });
  const symbol=name=>({name,key:name,isFunction:true,kindLabel:'function',
    definition:{uri,startLine:1},entry:{data:{name}}});
  const children=Array.from({length:35},(_,n)=>'child_'+n);
  const entries=name=>(name==='root'?children:['root','leaf']).map(n=>({symbol:symbol(n),count:1,sites:[]}));
  const sizes=[],calls=[];
  const service={
    async getCallees(s,_guard,row) {
      if (row) { return row.entries; }
      calls.push(s.name);
      return entries(s.name);
    },
    async prefetch(siblings,mode){
      assert.equal(mode,'callees');
      sizes.push(siblings.length);
      return new Map(siblings.map(s=>[s.key,{entries:entries(s.name)}]));
    }
  };
  let limit=120;
  const config=()=>({maxRelationNodes:limit,excludedSymbols:[]});
  const build=()=>new RelationBuilder(service,config).build(symbol('root'),'callees',2,()=>false);
  const tree=await build();
  assert.deepEqual(sizes,[16,16,3]);
  assert.deepEqual(calls,['root']);
  assert.deepEqual(tree.right.map(node=>node.name),children);
  assert(tree.right.every(n=>n.children[0].cycle && n.children[1].name==='leaf'));
  limit=20;
  const limited=await build();
  assert.equal(limited.totalNodes,20);
  assert(limited.warnings.some(w=>w.includes('截断')));
});
