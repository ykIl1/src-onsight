const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {transformSync}=require('esbuild');
const read=file=>readFileSync(require.resolve(file),'utf8');
const script=read('../media/fileSymbols.js');
const extension=transformSync(read('../src/symbolViews.ts'),{loader:'ts',format:'cjs'}).code;
const symbolSource=transformSync(read('../src/semanticSymbols.ts'),{loader:'ts',format:'cjs'}).code;
const core=transformSync(read('../src/core.ts'),{loader:'ts',format:'cjs'}).code;

// Exercise the real page script with deterministic input timers and a small viewport.
class Element {
  style={}; classList={add(){}}; attrs={}; children=[]; scrollTop=0; clientHeight=220;
  append(...children) { this.children.push(...children); }
  replaceChildren(fragment) { this.children=fragment?.children??[]; }
  addEventListener(type,fn) { this[type]=fn; }
  setAttribute(name,value) { this.attrs[name]=String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  focus() { this.focused=true; }
  select() { this.selected=true; }
}
function page(query='') {
  const search=new Element(), list=new Element(), space=new Element(), status=new Element();
  const window=new Element(), document=Object.assign(new Element(),{
    getElementById:id=>({search,list,space,status})[id],createElement:()=>new Element(),
    createTextNode:text=>text,createDocumentFragment:()=>new Element()
  });
  let timer;
  const sent=[];
  const host={postMessage:m=>sent.push(m),getState:()=>({query}),setState:s=>{query=s.query;}};
  new Function('window','document','acquireVsCodeApi','setTimeout','clearTimeout','ResizeObserver','requestAnimationFrame',script)(
    window,document,()=>host,fn=>timer=fn,()=>{timer=undefined;},class {observe(){}},fn=>fn());
  assert.deepEqual(sent.shift(),{type:'ready'});
  return {search,list,status,sent,
    send:data=>window.message({data:structuredClone(data)}),
    input:text=>{search.value=text; search.input();},tick:()=>timer?.(),
    key:(key,target=list,mods={})=>document.keydown({key,target,preventDefault(){},...mods}),
    rows:()=>space.children,selected:()=>space.children.find(el=>el.attrs['aria-selected']==='true')
  };
}
const local=(key,text)=>({kind:'local',key,text,open:true,lazy:true});
const fn=(key,text,children)=>({kind:'function',key,text,open:true,children});
const tree=(version=1,children=[
  fn('a','alpha'),fn('b','nested',[local('x1','buffer_size'),local('x2','buffer_size')])
])=>({type:'tree',uri:'file:///main.c',version,rows:[{key:'function',text:'函数',kind:'function',children}]});

test('focus, immediate Enter and immediate navigation use real local hits, never the old selection',()=>{
  const p=page('alpha');
  p.send(tree());
  p.send({type:'focus'});
  assert(p.search.focused&&p.search.selected);
  assert.equal(p.selected().title,'alpha');
  p.input('size buf');
  p.key('Enter',p.search,{ctrlKey:true});
  assert.deepEqual(p.sent.pop(),{type:'open',key:'x1',version:1,beside:true});
  assert.equal(p.status.textContent,'2 个匹配');
  p.input('bfs');
  p.key('ArrowDown',p.search);
  p.tick();
  p.key('Enter',p.search);
  assert.equal(p.sent.pop().key,'x2');
  p.input('absent');
  p.key('Enter',p.search);
  assert.equal(p.sent.length,0);
  assert.equal(p.rows().length,0);
  p.input('nested');
  p.key('Enter',p.search,{isComposing:true});
  assert.equal(p.sent.length,0);
  p.key('Escape',p.search);
  p.tick();
  assert.equal(p.search.value,'');
  assert.equal(p.status.textContent,'2 个符号');
});

test('filter opens matching locals even under matching functions; folding and tree keys remain independent',()=>{
  const p=page();
  p.send(tree(1,[fn('f','index_x',[local('x','x'),local('other','other')])]));
  p.key('ArrowRight'); // Preserve the unfiltered group expansion.
  p.input('x');
  p.tick();
  assert.equal(p.selected().title,'x');
  assert.equal(p.status.textContent,'2 个匹配');
  p.key('ArrowLeft',p.search);
  assert.equal(p.selected().title,'x');
  p.key('ArrowLeft');
  assert.equal(p.selected().title,'index_x');
  p.key('ArrowLeft');
  assert.equal(p.rows().length,2);
  p.key('ArrowLeft');
  p.key('ArrowLeft');
  assert.equal(p.rows().length,1);
  p.key('ArrowRight');
  p.key('ArrowRight');
  p.key('ArrowRight');
  p.key('ArrowRight');
  assert.equal(p.selected().title,'x');
  p.send({type:'collapse'});
  assert.equal(p.rows().length,1);
  assert.equal(p.status.textContent,'2 个匹配');
  p.key('Escape');
  assert.equal(p.rows().length,2);
  const item=p.rows()[1];
  item.onclick({target:item.children[0]});
  assert.equal(p.rows().length,4);
  p.rows()[3].onclick({metaKey:true});
  assert.deepEqual(p.sent.pop(),{type:'open',key:'other',version:1,beside:true});
});

test('search arrows step through hits across functions while tree arrows can visit their parents',()=>{
  const p=page('buf');
  p.send(tree(1,[fn('a','first',[local('x','buffer')]),fn('b','second',[local('y','buffer')])]));
  p.key('ArrowDown',p.search);
  p.key('Enter',p.search);
  assert.equal(p.sent.pop().key,'y');
  p.key('ArrowUp');
  assert.equal(p.selected().title,'second');
  p.key('ArrowUp',p.search);
  assert.equal(p.selected().title,'buffer');
});

test('lazy failure releases the spinner, Right waits for children and stale replies cannot replace the tree',()=>{
  const p=page('buf');
  p.send(tree());
  p.key('ArrowRight');
  p.key('ArrowRight');
  const request={type:'uses',version:1,key:'x1'};
  assert.deepEqual(p.sent,[request]);
  assert.equal(p.selected(),p.rows()[2]);
  p.send({...request,error:'offline'});
  assert.match(p.status.textContent,/offline/);
  assert.equal(p.selected().attrs['aria-expanded'],'false');
  p.key('ArrowRight');
  assert.equal(p.sent.length,2);
  p.send({type:'loading',uri:tree().uri,version:2});
  p.key('Enter');
  p.send({...request,error:'late error'});
  p.send(tree(2));
  assert.equal(p.sent.length,3);
  assert.deepEqual(p.sent.at(-1),{...request,version:2});
  p.send({...request,rows:[]});
  p.send({type:'message',version:1,text:'stale'});
  p.send(tree(1,[]));
  p.send({...request,version:2,rows:[fn('use1','x + x'),fn('use2','x + x')]});
  assert.equal(p.status.textContent,'2 个匹配');
  p.key('ArrowRight');
  p.key('ArrowDown');
  p.key('Enter');
  assert.equal(p.sent.at(-1).key,'use2');
  p.send({type:'message',version:3,text:'no editor'});
  p.send(tree(2));
  assert.equal(p.status.textContent,'no editor');
  assert.equal(p.rows().length,0);
});

test('refresh retains the selected site’s owner and defers use requests under a folded group',()=>{
  const p=page('buf');
  p.send(tree());
  p.key('ArrowDown');
  p.key('ArrowRight');
  p.send({type:'uses',version:1,key:'x2',rows:[{key:'site',text:'read',kind:'use',open:true}]});
  p.key('ArrowRight');
  assert.equal(p.selected().title,'read');
  p.send(tree(2));
  assert.equal(p.selected(),p.rows()[3]);
  assert.deepEqual(p.sent.at(-1),{type:'uses',key:'x2',version:2});
  p.key('Home');
  p.key('ArrowLeft');
  p.send(tree(3));
  assert.equal(p.rows().length,1);
  assert.equal(p.sent.length,2);
  p.key('ArrowRight');
  assert.deepEqual(p.sent.at(-1),{type:'uses',key:'x2',version:3});
});

test('large filtered trees render only the viewport and keep keyboard targets visible',()=>{
  const p=page('sym');
  p.send(tree(1,Array.from({length:10000},(_,i)=>fn('k'+i,'symbol'+i))));
  assert.equal(p.status.textContent,'10000 个匹配');
  assert(p.rows().length<30);
  p.key('End');
  assert.equal(p.selected().title,'symbol9999');
  assert(p.list.scrollTop>200000);
  p.key('PageUp');
  p.key('Enter');
  assert.equal(p.sent.at(-1).key,'k9989');
  assert(p.rows().length<30);
});

const settle=()=>new Promise(resolve=>setImmediate(resolve));
function deferred() {
  let resolve,reject;
  const promise=new Promise((res,rej)=>{resolve=res; reject=rej;});
  return {promise,resolve,reject};
}
const editor=uri=>({document:{uri}});
const uri='file:///main.c';
const loc=(character,line=1)=>({uri,range:{start:{line:line-1,character},end:{line:line-1,character:character+1}}});
const entry=(character=0)=>({...loc(character),name:'f',kind:'function',line:1,data:{name:'f'}});
const variable=character=>({...loc(character),function:'f',functionLine:1,name:'x',kind:'local',line:1});
function provider(ask,semantic) {
  const events={}, commands={}, views={}, sent=[], opened=[], errors=[];
  const timers=new Map();
  const setTimer=(fn,delay)=>{const id={};timers.set(id,{fn,delay});return id;};
  const tick=async delay=>{
    for (const [id,t] of timers) {
      if (t.delay!==delay) continue;
      timers.delete(id);void t.fn();
    }
    await settle();
  };
  const on=name=>fn=>{events[name]=fn; return {dispose(){delete events[name];}};};
  const active=editor(uri);
  const window={activeTextEditor:active,visibleTextEditors:[active],
    onDidChangeActiveTextEditor:on('active'),onDidChangeVisibleTextEditors:on('visible'),
    registerWebviewViewProvider:(name,p)=>{views[name]=p;},
    showTextDocument:(uri,opts)=>opened.push({uri,...opts}),showErrorMessage:s=>errors.push(s)};
  const api={window,ExtensionMode:{Test:1},ViewColumn:{Active:1,Beside:2},Range:class {constructor(...args){this.args=args;}},
    Uri:{parse:s=>s,joinPath:(...parts)=>parts.join('/')},
    commands:{registerCommand:(id,fn)=>{commands[id]=fn;},executeCommand:async id=>assert.equal(id,'source-onsight.fileSymbols.focus')},
    workspace:{getWorkspaceFolder:()=>({uri:'file:///'}),asRelativePath:s=>s,onDidChangeConfiguration:on('config'),onDidCloseTextDocument:on('close'),
      getConfiguration:()=>({get:()=>api.locals!==false})}};
  api.enabled=!!semantic;
  api.CancellationTokenSource=class{
    token={isCancellationRequested:false};
    cancel(){this.token.isCancellationRequested=true;}
    dispose(){}
  };
  const mod={}, helpers={}, symbols={};
  new Function('module',core)(helpers);
  new Function('module','require',symbolSource)(symbols,name=>name==='vscode'?api:helpers.exports);
  new Function('module','require','setTimeout','clearTimeout',extension)(
    mod,name=>name==='vscode'?api:name==='./semanticSymbols'?symbols.exports:require(name),
    setTimer,id=>timers.delete(id));
  const index={isSupportedDocument:doc=>doc.uri.endsWith('.c'),onUpdated:on('update'),ask,
    onSemanticChange:on('mode'),semanticEnabled:()=>api.enabled,semantic};
  mod.exports.registerSymbolViews({extensionUri:'ext',extensionMode:1,subscriptions:[]},
    index,()=>api.fallback);
  const view={visible:true,onDidChangeVisibility:on('visibility'),onDidDispose:on('dispose'),
    webview:{asWebviewUri:s=>s,onDidReceiveMessage:on('receive'),postMessage:async m=>{sent.push(m);return true;}}};
  views['source-onsight.fileSymbols'].resolveWebviewView(view);
  return {events,view,views,window,api,sent,opened,errors,index,tick,symbols:symbols.exports,showSearch:mod.exports.showProjectSearch,
    cmd:(name,...args)=>commands['source-onsight.'+name](...args),
    ready:async()=>{await events.receive({type:'ready'}); await settle();}};
}

test('first focus waits for ready and visibility; updates follow the still-visible editor without redundant reloads',async()=>{
  let loads=0;
  const h=provider(async m=>{if (m==='si/locals') return []; loads++; return [entry()];});
  h.window.activeTextEditor=undefined;
  h.events.active(undefined);
  await h.cmd('findFileSymbol');
  assert.deepEqual(h.sent,[]);
  await h.ready();
  assert.equal(h.sent.filter(m=>m.type==='focus').length,1);
  assert.equal(h.view.description,'main.c');
  assert.match(h.view.webview.html,/id="search".*文件符号/);
  h.view.visible=false;
  await h.cmd('findFileSymbol');
  h.events.update({uris:new Set(['file:///other.c'])});
  assert.equal(h.sent.filter(m=>m.type==='focus').length,1);
  h.view.visible=true;
  h.events.visibility();
  assert.equal(h.sent.filter(m=>m.type==='focus').length,2);
  assert.equal(loads,1);
  h.events.update({uris:new Set([uri])});
  await settle();
  assert.equal(loads,2);
  assert.equal(h.sent.at(-1).type,'tree');
  h.window.visibleTextEditors=[];
  h.events.visible([]);
  assert.equal(h.view.description,undefined);
  assert.equal(h.sent.at(-1).type,'message');
  assert(h.sent.at(-1).version>h.sent.at(-2).version);
});

test('Project Symbols reuses rows during scroll and discards old pages before the input delay',()=>{
  const search=new Element(), list=new Element(), space=new Element(), status=new Element();
  const window=new Element(), document=Object.assign(new Element(),{
    getElementById:id=>({search,list,space,status})[id],createElement:()=>new Element(),
    createTextNode:text=>text,createDocumentFragment:()=>new Element(),querySelectorAll:()=>[]
  });
  const sent=[];
  let tick;
  const api={postMessage:m=>sent.push(m),getState(){},setState(){}};
  new Function('window','document','acquireVsCodeApi','setTimeout','clearTimeout','ResizeObserver','requestAnimationFrame',
    read('../media/symbols.js'))(window,document,()=>api,fn=>tick=fn,()=>{tick=undefined;},class {observe(){}},fn=>fn());
  const enter=()=>document.keydown({key:'Enter',target:search,preventDefault(){}});
  const rows=(seq,name)=>window.message({data:{type:'rows',page:0,seq,total:1,rows:[{name,file:'foo.c',line:1,kind:'function'}]}});
  assert.equal(sent.shift().type,'ready');
  window.message({data:{type:'reset'}});
  const first=sent.shift();
  rows(first.seq,'alpha');
  const original=space.children[0];
  list.scroll();
  assert.equal(space.children[0],original);
  assert.equal(original.children[1].textContent,'alpha');
  search.value='beta';
  search.input();
  rows(first.seq,'alpha');
  enter();
  assert.equal(sent.length,0);
  assert.equal(space.children.length,0);
  tick();
  const next=sent.shift();
  assert.equal(next.query,'beta');
  rows(next.seq,'beta');
  rows(first.seq,'alpha');
  assert.match(space.children[0].title,/^beta/);
  enter();
  assert.equal(sent.shift().type,'open');
});

test('Project Symbols in Explorer uses the same source folder and column when a floating view has focus',async()=>{
  const scopes=[];
  const h=provider(async (method,params,scope)=>{
    if (method!=='si/search') return [];
    scopes.push(scope);
    return [entry()];
  });
  h.window.activeTextEditor=undefined;
  h.api.fallback={...editor(uri),viewColumn:3};
  const first={uri:'file:///first',name:'first'}, second={uri:'file:///second',name:'second'};
  h.api.workspace.workspaceFolders=[first,second];
  h.api.workspace.getWorkspaceFolder=s=>s===uri?second:first;
  let receive;
  const project={visible:true,onDidChangeVisibility(){},onDidDispose(){},webview:{
    asWebviewUri:s=>s,onDidReceiveMessage:fn=>{receive=fn;},postMessage(){},
  }};
  h.views['source-onsight.projectSymbols'].resolveWebviewView(project);
  await receive({type:'ready'});
  assert.equal(project.description,'second');
  await receive({type:'load',page:0,query:'f'});
  assert.deepEqual(scopes,[second.uri]);
  await receive({type:'open',page:0,row:0});
  assert.equal(h.opened[0].viewColumn,3);
  h.window.activeTextEditor=editor('file:///first/main.c');
  h.events.active(h.window.activeTextEditor);
  assert.equal(project.description,'first');
  await receive({type:'open',page:0,row:0});
  assert.equal(h.opened.length,1,'changing projects must invalidate old results');
});

test('floating file search prefers the last source over a different visible split',async()=>{
  const h=provider(async (method,params)=>{
    if (method==='si/locals') return [];
    return [{...entry(),uri:params.textDocument.uri}];
  });
  await h.ready();
  h.window.activeTextEditor=undefined;
  h.window.visibleTextEditors=[editor('file:///other.c')];
  h.api.fallback={...editor(uri),viewColumn:3};
  h.events.visible();
  await h.cmd('findFileSymbol');
  assert.equal(h.view.description,'main.c');
  assert.equal(h.sent.at(-1).type,'focus');
  const tree=h.sent.find(m=>m.type==='tree');
  await h.events.receive({type:'open',version:tree.version,key:tree.rows[0].children[0].key});
  assert.equal(h.opened[0].uri,uri);
  assert.equal(h.opened[0].viewColumn,3);
  h.api.fallback=undefined;
  h.events.close();
  assert.equal(h.view.description,'other.c');
});

test('out-of-order loads and errors are discarded; a failed current tree can be refreshed',async()=>{
  const old=deferred(), stale=deferred(), bad=deferred();
  const loads=[old.promise,stale.promise,bad.promise,[entry()]];
  const h=provider(async method=>method==='si/locals'?[]:loads.shift());
  await h.ready();
  h.cmd('refreshSymbols');
  h.cmd('refreshSymbols');
  old.resolve([entry()]);
  stale.reject(Error('obsolete'));
  bad.reject(Error('current'));
  await settle();
  assert.equal(h.sent.filter(m=>m.type==='tree').length,0);
  assert.deepEqual(h.sent.filter(m=>m.type==='message').map(m=>m.text),['Error: current']);
  h.cmd('refreshSymbols');
  await settle();
  assert.equal(h.sent.at(-1).type,'tree');
  assert.deepEqual(h.errors,[]);
});

test('hiding during a lazy load replays the tree on reveal, but disposal suppresses late responses',async()=>{
  const pending=deferred();
  const h=provider(async method=>method==='si/locals'?[variable(1)]:method==='source-onsight/fileSymbols'?[entry()]:pending.promise);
  await h.ready();
  const {rows,version}=h.sent.at(-1);
  const request={type:'uses',key:rows[0].children[0].children[0].key,version};
  const result=h.events.receive(request);
  h.view.visible=false;
  pending.resolve([]);
  await result;
  assert.equal(h.sent.filter(m=>m.type==='uses').length,0);
  h.view.visible=true;
  h.events.visibility();
  await settle();
  assert.equal(h.sent.filter(m=>m.type==='tree').length,2);
  const cached=h.events.receive(request);
  h.events.dispose();
  await cached;
  assert.equal(h.sent.filter(m=>m.type==='uses').length,0);
});

test('duplicates, overloads, same-line uses, retry and stale operations retain separate row identities',async()=>{
  const delayed=deferred();
  let asks=0;
  const h=provider(async (method,params)=>{
    if (method==='source-onsight/fileSymbols') return [entry(20),entry(),{...entry(),declaration:true},{...entry(),declaration:true}];
    if (method==='si/locals') return [variable(5),variable(10),variable(25)];
    if (params.position.character===5) return delayed.promise;
    assert.equal(params.position.character,10);
    if (!asks++) throw Error('retry');
    return [12,14].map(c=>({site:loc(c),text:'x+x'}));
  });
  await h.ready();
  const {rows,version}=h.sent.at(-1);
  assert.deepEqual(rows.map(r=>r.text),['函数','函数声明']);
  assert.notEqual(rows[1].children[0].key,rows[1].children[1].key);
  assert.notEqual(rows[1].children[0].detail,rows[1].children[1].detail);
  const [second,first]=rows[0].children;
  assert.equal(first.children.length,2);
  assert.equal(second.children.length,1);
  const [x,y]=first.children;
  assert.notEqual(x.key,y.key);
  assert.notEqual(x.detail,y.detail);
  const request={type:'uses',key:y.key,version};
  await h.events.receive(request);
  assert.match(h.sent.at(-1).error,/retry/);
  await h.events.receive(request);
  const uses=h.sent.at(-1).rows;
  assert.notEqual(uses[0].key,uses[1].key);
  await h.events.receive({type:'open',version,key:uses[1].key,beside:true});
  assert.deepEqual(h.opened[0].selection.args,[0,14,0,15]);
  assert.equal(h.opened[0].viewColumn,2);
  const late=h.events.receive({...request,key:x.key});
  h.api.locals=false;
  h.events.config({affectsConfiguration:()=>true});
  delayed.reject(Error('stale'));
  await late;
  await settle();
  assert.equal(h.sent.at(-1).type,'tree');
  assert.equal(h.sent.at(-1).rows[0].children[0].children,undefined);
  await h.events.receive({type:'open',version,key:y.key});
  await h.events.receive({type:'open',version:h.sent.at(-1).version,key:y.key});
  assert.equal(h.opened.length,1);
  assert.deepEqual(h.errors,[]);
});

const outline=(name,character,kind=12)=>({
  name,kind,selectionRange:loc(character).range,range:loc(character).range,
});
const info=(name,character,file=uri)=>({name,kind:12,location:{...loc(character),uri:file}});
const queryFor=(request,file=uri)=>({request,uri:file,stale:()=>false,accept:s=>s===file});

test('clangd symbol conversion flattens macro children, filters scope and preserves overloads',async()=>{
  const {documentSymbols,workspaceSymbols,mergeSymbols}=provider().symbols;
  const first=entry(1),second=entry(5);
  const rows=await documentSymbols(queryFor(async (method,params)=>{
    assert.equal(method,'textDocument/documentSymbol');
    assert.deepEqual(params,{textDocument:{uri}});
    return [
      {...outline('MACRO',1,21),children:[{...outline('generated',1),tags:[18,19]}]},
      {...outline('C::f',1),selectionRange:{...loc(1).range,end:{line:0,character:12}}},
      {...outline('f',10),tags:[18]},
      info('outside',14,'file:///outside.c'),info('legacy',17),
      outline('invalid',-1),null,
    ];
  }));
  assert.deepEqual(rows.map(r=>r.name),['generated','C::f','f','legacy']);
  assert.equal(rows[0].declaration,false);
  assert.equal(rows[2].declaration,true);
  assert.equal(rows[2].data.name,'f');
  assert.equal(rows[2].clangd,'supplement');
  const merged=mergeSymbols([first,second],[...rows,...rows],20);
  assert.deepEqual(merged.map(e=>[e.name,e.range.start.character]),[['f',1],['f',5],['generated',1],['f',10],['legacy',17]]);
  assert.equal(merged[0],first);
  assert.equal(mergeSymbols([first,second],rows,3).length,3);
  const list=await workspaceSymbols(queryFor(async (method,params)=>{
    assert.equal(method,'workspace/symbol');
    assert.deepEqual(params,{query:'gen'});
    return [{...info('generated',3),containerName:'Device::'},info('excluded',6,'file:///outside.c'),{name:'missing',kind:12}];
  }),' gen ');
  assert.deepEqual(list.map(e=>e.name),['Device::generated']);
  const scoped=await documentSymbols(queryFor(()=>[
    {...outline('Device',2,5),children:[{...outline('MACRO',3,21),children:[outline('generated',3)]}]},
  ]));
  assert.equal(scoped[1].name,'Device::generated');
  assert.equal(scoped[1].data.name,'generated');
  assert.deepEqual(await workspaceSymbols(queryFor(()=>assert.fail('no whole-index request')),'  '),[]);
  assert.deepEqual(await documentSymbols({...queryFor(()=>[outline('new',1)]),stale:()=>true}),[]);
});

test('symbol merge rejects false macro heads and platform rewrites while preserving generated siblings',async()=>{
  const {api,symbols:{documentSymbols,workspaceSymbols,mergeSymbols}}=provider();
  const lines=['CASE(name) {','static CASE(other) {','void arch_enable(int n) {',
    'int REAL(int n) {','ALIAS(base, alias);','DECLARE(first, second)'];
  api.workspace.textDocuments=[{uri,lineCount:lines.length,lineAt:n=>({text:lines[n]})}];
  function named(name,line,col=0) {
    return {...entry(),...loc(col,line+1),line:line+1,name,data:{name}};
  }
  const native=[named('test_name',0),named('wrapper_name',0),named('test_other',1),
    named('wrapper_other',1),named('arch_enable',2,5),named('first',5)];
  const candidates=[named('CASE',0),named('CASE',1,7),named('other_enable',2,5),named('REAL',3,4),
    named('alias',4,12),named('second',5),named('expanded_sibling',0)];
  const outline=await documentSymbols(queryFor(()=>candidates.map(item=>({
    name:item.name,kind:12,selectionRange:item.range,range:item.range,
  }))));
  const search=await workspaceSymbols(queryFor(()=>candidates.map(item=>({
    name:item.name,kind:12,location:item,
  }))),'e');
  for (const rows of [outline,search]) {
    const merged=mergeSymbols(native,rows,10);
    assert.deepEqual(merged.slice(0,native.length),native);
    assert.deepEqual(merged.slice(native.length).map(e=>e.data.name),['REAL','alias','second','expanded_sibling']);
  }
  // Don't guess from capitalization alone or use stale text for a closed file.
  api.workspace.textDocuments[0].isClosed=true;
  assert.equal(mergeSymbols(native,search,100).length,native.length+candidates.length);
});

test('a C storage attribute is not an extra function on a confirmed data declaration',()=>{
  const {api,symbols:{mergeSymbols}}=provider();
  const lines=['#define ATTR SECTION(bank)','ATTR static size_t bytes;','#define IMPL int generated(void) {return 0;}',
    'IMPL static int other;','ALIAS(base, name);'];
  const doc={uri,languageId:'c',lineCount:lines.length,lineAt:n=>({text:lines[n]})};
  api.workspace.textDocuments=[doc];
  const named=(line,source,name,kind='function')=>({
    ...loc(lines[line].indexOf(source),line+1),name,kind,data:{name},
  });
  const native=[named(0,'ATTR','ATTR','macro'),named(1,'bytes','bytes','global'),
    named(2,'IMPL','IMPL','macro'),named(3,'other','other','global')];
  const peer=[named(1,'ATTR','SECTION'),named(3,'IMPL','generated'),named(4,'name','name')];
  assert.deepEqual(mergeSymbols(native,peer,20).slice(native.length),peer.slice(1));
  assert.ok(mergeSymbols(native.slice(1),peer,20).includes(peer[0]));
  doc.languageId='cpp';
  assert.ok(mergeSymbols(native,peer,20).includes(peer[0]));
});

test('File Symbols publishes Norn immediately, then adds only new symbols without resetting a local use',async()=>{
  const peer=deferred();
  let calls=0;
  const h=provider(async method=>method==='si/locals'?[variable(1)]:[entry()],async (file,_,key,run)=>{
    calls++;
    assert.equal(key,'documentSymbol');
    return run(queryFor(()=>peer.promise,file));
  });
  await h.ready();
  assert.equal(calls,0);
  const native=h.sent.at(-1);
  assert.equal(native.type,'tree');
  assert.equal(native.rows[0].detail,'1');
  await h.tick(200);
  assert.equal(calls,1);
  assert.equal(h.sent.at(-1),native);
  peer.resolve([outline('f',0),outline('generated',12),outline('member',17,8)]);
  await settle();
  const patch=h.sent.at(-1);
  assert.equal(patch.type,'supplement');
  assert.deepEqual(patch.rows.map(g=>g.detail),['2','1']);
  assert.deepEqual(patch.rows[0].children.map(r=>r.text),['generated']);
  const row=patch.rows[0].children[0];
  assert.match(row.detail,/clangd/);
  await h.events.receive({type:'open',version:native.version,key:row.key});
  assert.deepEqual(h.opened.at(-1).selection.args,[0,12,0,13]);
  assert.deepEqual((await h.cmd('__symbolRows',['函数'])).map(r=>r.text),['f','generated']);
  const p=page('x');
  p.send(native);
  p.key('ArrowRight');
  const uses=p.sent.shift();
  assert.equal(uses.type,'uses');
  p.send(patch);
  assert.equal(p.sent.length,0,'pending local should not be requested again');
  p.send({...uses,rows:[fn('site','x = 1')]});
  p.key('ArrowRight');
  assert.equal(p.selected().title,'x = 1');
  p.input('generated');
  p.key('Enter',p.search);
  assert.equal(p.sent.at(-1).key,row.key);
  h.api.enabled=false;
  h.events.mode();
  await settle();
  assert.deepEqual((await h.cmd('__symbolRows',['函数'])).map(r=>r.text),['f']);
  await h.events.receive({type:'open',version:native.version,key:row.key});
  assert.equal(h.opened.length,1);
});

test('editor edits, hidden views and mode changes discard late file symbols',async()=>{
  for (const cause of ['edit','mode','hide','dispose','error']) {
    const peer=deferred();
    let token;
    const h=provider(async()=>[],async (file,_,key,run,t)=>{
      token=t;
      return run(queryFor(()=>peer.promise,file));
    });
    await h.ready();
    const native=h.sent.at(-1);
    await h.tick(200);
    if (cause==='edit') h.window.activeTextEditor.document.version=2;
    if (cause==='mode') { h.api.enabled=false;h.events.mode(); }
    if (cause==='dispose') h.events.dispose();
    if (cause==='hide') { h.view.visible=false;h.events.visibility(); }
    if (cause==='error') peer.reject(Error('busy'));
    else peer.resolve([outline('stale',6)]);
    await settle();
    assert.equal(h.sent.some(m=>m.type==='supplement'),false,cause);
    assert.equal(h.errors.length,0);
    if (cause==='error') assert.equal(h.sent.at(-1),native);
    if (['mode','hide','dispose'].includes(cause)) assert.equal(token.isCancellationRequested,true,cause);
  }
});

test('Project Symbols appends to the live query and drops superseded requests',async()=>{
  const first=deferred(),calls=[];
  const h=provider(async (method,params)=>params.query==='empty'?[]:[entry()],
    async (file,_,key,run,token)=>{
      calls.push({key,token});
      return run(queryFor(()=>calls.length===1?first.promise:[info('f',0),info('fresh',7)],file));
    });
  let receive;
  const posted=[];
  const view={visible:true,onDidChangeVisibility(){},onDidDispose(){},webview:{
    asWebviewUri:s=>s,onDidReceiveMessage:fn=>{receive=fn;},postMessage:m=>posted.push(m),
  }};
  h.views['source-onsight.projectSymbols'].resolveWebviewView(view);
  await receive({type:'ready'});
  const load=(query,seq)=>receive({type:'load',reset:true,page:0,query,seq});
  await load('old',1);
  assert.equal(posted.at(-1).rows[0].name,'f');
  assert.equal(calls.length,0);
  await h.tick(200);
  await load('fresh',2);
  assert.equal(calls[0].token.isCancellationRequested,true);
  first.resolve([info('stale',5)]);
  await h.tick(200);
  assert.equal(calls[1].key,'workspace/symbol:fresh');
  assert.deepEqual(posted.at(-1).rows.map(e=>e.name),['f','fresh']);
  assert.equal(posted.at(-1).rows[1].clangd,'supplement');
  await receive({type:'open',page:0,row:1,seq:1});
  assert.equal(h.opened.length,0);
  await receive({type:'open',page:0,row:1,seq:2});
  assert.deepEqual(h.opened.at(-1).selection.args,[0,7,0,8]);
  await load('empty',3);
  assert.equal(posted.at(-1).rows.length,0);
  await h.tick(200);
  assert.equal(posted.at(-1).rows.length,2);
  assert.equal(posted.filter(m=>m.seq===1).length,1);
});

test('switching files keeps unfiltered project pages and never triggers a workspace-wide clangd scan',async()=>{
  let calls=0;
  const h=provider(async()=>({items:[entry()],total:1}),async()=>{ calls++;return []; });
  const posted=[];
  let receive;
  const view={visible:true,onDidChangeVisibility(){},onDidDispose(){},webview:{
    asWebviewUri:s=>s,onDidReceiveMessage:fn=>{receive=fn;},postMessage:m=>posted.push(m),
  }};
  h.views['source-onsight.projectSymbols'].resolveWebviewView(view);
  await receive({type:'ready'});
  await receive({type:'load',reset:true,page:0,query:'',seq:1});
  h.window.activeTextEditor=editor('file:///other.c');
  h.events.active();
  await h.tick(200);
  assert.equal(calls,0);
  assert.deepEqual(posted.map(m=>m.type),['reset','rows']);
});

test('the quick picker shows Norn first, keeps selection and releases pending clangd work',async()=>{
  const peer=deferred(),tokens=[];
  const h=provider(async()=>[entry()],async (file,_,key,run,token)=>{
    tokens.push(token);
    return run(queryFor(()=>tokens.length===1?[info('generated',10)]:peer.promise,file));
  });
  const pick={show(){},dispose(){},hide(){this.hideEvent();},value:'',activeItems:[],
    onDidChangeValue(fn){ this.change=fn; },onDidAccept(fn){ this.accept=fn; },onDidHide(fn){ this.hideEvent=fn; }};
  h.window.createQuickPick=()=>pick;
  h.showSearch(h.index,{uri:'file:///',name:'root'});
  await settle();
  await h.tick(200);
  assert.equal(tokens.length,0);
  pick.change('gen');
  await h.tick(100);
  assert.equal(pick.items.length,1);
  assert.equal(pick.busy,false);
  const selected=pick.items[0];
  pick.activeItems=[selected];
  await h.tick(200);
  assert.equal(pick.items.length,2);
  assert.equal(pick.activeItems[0],selected);
  assert.match(pick.items[1].description,/clangd/);
  pick.selectedItems=[pick.items[1]];
  h.api.enabled=false;
  h.events.mode();
  assert.equal(pick.items.length,1);
  await pick.accept();
  assert.equal(h.opened.length,0,'disabled service must not open a stale semantic result');
  h.api.enabled=true;
  pick.change('other');
  await h.tick(100);
  await h.tick(200);
  pick.hide();
  assert.equal(tokens[1].isCancellationRequested,true);
  peer.resolve([info('late',7)]);
  await settle();
  assert.equal(pick.items.length,1);
});
