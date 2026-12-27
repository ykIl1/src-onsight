const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {transformSync}=require('esbuild');

// Use the real protocol adapters with a deterministic clock and a borrowed
// language client whose responses can arrive after timeout or cancellation.
const modules=new Map();
function load(name,deps={},clock={}) {
  if (!modules.has(name)) {
    const source=readFileSync(require.resolve('../src/'+name+'.ts'),'utf8');
    const {code}=transformSync(source,{loader:'ts',format:'cjs'});
    modules.set(name,new Function('module','require','setTimeout','clearTimeout','Date',code));
  }
  const mod={};
  modules.get(name)(mod,id=>deps[id]??require(id),clock.start??setTimeout,clock.stop??clearTimeout,clock.Date??Date);
  return mod.exports;
}
class CancellationTokenSource {
  listeners=new Set();
  token={isCancellationRequested:false,onCancellationRequested:fn=>{
    this.listeners.add(fn);
    return {dispose:()=>this.listeners.delete(fn)};
  }};
  cancel() {
    if (this.token.isCancellationRequested) return;
    this.token.isCancellationRequested=true;
    for (const fn of this.listeners) fn();
  }
  dispose(){this.listeners.clear();}
}
function deferred() {
  let resolve;
  const promise=new Promise(done=>{resolve=done;});
  return {promise,resolve};
}
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const source='file:///root/src/main.cpp', encoded='file:///root/src/ma%69n.cpp';
const position={line:5,character:17};
const span=(line,start=4,width=3)=>({start:{line,character:start},end:{line,character:start+width}});
const loc=(line,uri=source)=>({uri,range:span(line)});
const entry=(line,name='foo',id='id-'+line)=>({
  ...loc(line),name,kind:'function',file:'src/main.cpp',line:line+1,endLine:line+1,
  declaration:false,data:{file:'src/main.cpp',name,line:line+1,symbolId:id},
});
const parse=uri=>{
  const u=new URL(uri);
  return {scheme:u.protocol.slice(0,-1),fsPath:decodeURIComponent(u.pathname),
    query:u.search.slice(1),fragment:u.hash.slice(1),toString:()=>u.href};
};
const core=load('core');
function setup() {
  const doc={uri:parse(source),languageId:'cpp',version:1,isClosed:false};
  const requests=[],timers=new Set();
  const state={enabled:true,installed:true,trusted:true,active:true,matched:true,activations:0,lookups:0,
    reads:0,scope:{include:[],exclude:[]},clock:100,reply:async()=>[loc(1)]};
  const client={
    isRunning:()=>true,clientOptions:{documentSelector:[{language:'cpp'}]},
    initializeResult:{capabilities:{positionEncoding:'utf-16'}},
    code2ProtocolConverter:{asTextDocumentIdentifier:()=>({uri:encoded})},
    sendRequest(method,params,token){
      requests.push({method,params,token});
      return state.reply(method,params);
    },
  };
  state.client=client;
  const extension={get isActive(){return state.active;},activate(){state.activations++;},
    exports:{getApi:version=>version===1?{languageClient:state.client}:undefined}};
  const workspace={textDocuments:[doc],get isTrusted(){return state.trusted;},
    asRelativePath:uri=>uri.fsPath.slice('/root/'.length),
    getConfiguration:()=>({get:(_,fallback)=>fallback})};
  const vscode={workspace,Uri:{parse},CancellationTokenSource,CancellationError:class extends Error {},
    extensions:{getExtension(){state.lookups++;return state.installed?extension:undefined;}},
    languages:{match:()=>state.matched?10:0}};
  const clangd=load('clangd',{vscode});
  const clock={
    start:fn=>{timers.add(fn);return fn;},stop:fn=>timers.delete(fn),
    Date:class extends Date {static now(){return state.clock;}},
  };
  const deps={vscode,'./core':core,'./clangd':clangd};
  const {SemanticQueue,inScope}=load('semantic',deps,clock);
  const definitions=load('semanticDefinition',{...deps,'./semanticSymbols':load('semanticSymbols',deps)});
  const belongs=file=>file.scheme==='file' && file.fsPath.startsWith('/root/') && !file.fsPath.includes('/ignored/');
  const queue=new SemanticQueue(()=>state.enabled,belongs,async()=>{state.reads++;return state.scope;});
  const lookup=q=>q.request('textDocument/definition',{textDocument:{uri:q.uri},position:q.position});
  const ask=(key='lookup',{uri=source,point=position,run=lookup,token}={})=>queue.run(uri,point,key,run,token);
  const resolve=(native,word)=>ask('definition',{run:q=>definitions.semanticDefinitions(q,native,word)});
  return {ask,resolve,...definitions,queue,inScope,requests,timers,state,client,doc};
}

test('readers share one request, preserve the official document identifier and serialize unrelated work',async()=>{
  const {ask,requests,state,timers}=setup();
  const first=deferred();
  state.reply=async method=>method==='workspace/symbol'?[loc(2)]:first.promise;
  const a=ask(),b=ask('lookup',{uri:encoded});
  const next=ask('search',{run:q=>q.request('workspace/symbol',{query:'bar'})});
  await turn();
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].params,{textDocument:{uri:encoded},position});
  first.resolve([loc(1)]);
  assert.deepEqual(await Promise.all([a,b,next]),[[loc(1)],[loc(1)],[loc(2)]]);
  assert.deepEqual(requests.map(r=>r.method),['textDocument/definition','workspace/symbol']);
  assert.deepEqual(requests[1].params,{query:'bar'});
  assert.equal(state.reads,1);
  assert.equal(timers.size,0);
});

test('only the final reader cancels a shared request, and a late answer cannot seed its replacement',async()=>{
  const {ask,requests,state}=setup();
  const first=deferred(),a=new CancellationTokenSource(),b=new CancellationTokenSource();
  state.reply=()=>first.promise;
  const p=ask('same',a), q=ask('same',b);
  await turn();
  a.cancel();
  assert.equal(requests[0].token.isCancellationRequested,false);
  b.cancel();
  assert.equal(requests[0].token.isCancellationRequested,true);
  state.reply=async()=>[loc(2)];
  const replacement=ask('same');
  assert.deepEqual(await Promise.all([p,q,replacement]),[undefined,undefined,[loc(2)]]);
  first.resolve([loc(1)]);
  await turn();
  assert.deepEqual(await ask('same'),[loc(2)]);
  assert.equal(requests.length,2);
  assert.equal(a.listeners.size+b.listeners.size,0);
});

test('a saturated queue bounds backlog but still shares a pending lookup and ignores canceled readers',async()=>{
  const {ask,queue,state,requests}=setup();
  const waiting=deferred();
  state.reply=()=>waiting.promise;
  const jobs=Array.from({length:12},(_,n)=>ask('item-'+n));
  const duplicate=ask('item-0');
  const cancelled=new CancellationTokenSource();
  cancelled.cancel();
  assert.equal(await ask('item-0',cancelled),undefined);
  assert.equal(await ask('overflow'),undefined);
  await turn();
  assert.equal(requests.length,1);
  waiting.resolve([loc(1)]);
  assert.deepEqual(await duplicate,[loc(1)]);
  queue.reset();
  await Promise.all(jobs);
});

test('timeout and reset free the serial queue even when the official client ignores cancellation',async()=>{
  for (const stop of ['timeout','reset']) {
    const {ask,state,timers,queue,requests}=setup();
    const blocked=deferred();
    state.reply=()=>blocked.promise;
    const first=ask(), queued=ask('queued');
    await turn();
    state.reply=async()=>[loc(2)];
    if (stop==='timeout') [...timers][0]();
    else queue.reset();
    assert.equal(await first,undefined);
    assert(requests[0].token.isCancellationRequested);
    assert.deepEqual(await queued,stop==='timeout'?[loc(2)]:undefined);
    assert.deepEqual(await ask(),[loc(2)]);
    assert.equal(timers.size,0);
    blocked.resolve([loc(1)]);
  }
});

test('only nonempty bounded replies are reused and the cache respects position, document version, time and reset',async()=>{
  const {ask,state,doc,queue,requests}=setup();
  for (const answer of [[],{uses:[]},{entries:[]},Array(2500).fill(loc(2))]) {
    state.reply=async()=>answer;
    await ask();
  }
  assert.equal(requests.length,4);
  state.reply=async()=>({uses:[{site:loc(3)}]});
  await ask();
  await ask();
  assert.equal(requests.length,5);
  await ask('lookup',{point:{...position,character:18}});
  doc.version++;
  await ask();
  state.clock+=60000;
  await ask();
  queue.reset();
  await ask();
  assert.equal(requests.length,9);
  assert.equal(state.reads,2);
});

test('closed, edited, disabled and replaced clients cannot publish replies from an earlier snapshot',async()=>{
  for (const change of [
    h=>{h.doc.version++;},h=>{h.doc.isClosed=true;},h=>{h.state.enabled=false;},
    h=>{h.state.active=false;},h=>{h.state.client={...h.client};},
  ]) {
    const h=setup();
    const delayed=deferred();
    h.state.reply=()=>delayed.promise;
    const reply=h.ask();
    await turn();
    assert.equal(h.requests.length,1);
    change(h);
    delayed.resolve([loc(1)]);
    assert.equal(await reply,undefined);
  }
});

test('no activation or request when disabled, untrusted, unmanaged or using incompatible position encoding',async()=>{
  for (const block of [
    h=>{h.state.enabled=false;},h=>{h.state.trusted=false;},h=>{h.state.installed=false;},
    h=>{h.state.active=false;},h=>{h.state.matched=false;},h=>{h.doc.isClosed=true;},
    h=>{h.client.initializeResult.capabilities.positionEncoding='utf-8';},
  ]) {
    const h=setup();
    block(h);
    assert.equal(await h.ask(),undefined);
    assert.equal(h.state.activations,0);
    assert.equal(h.requests.length,0);
    if (!h.state.enabled) assert.equal(h.state.lookups,0);
  }
});

test('allow only same-root, in-scope C/C++ targets, with narrower includes and ties matching Norn',async()=>{
  const {ask,state,inScope}=setup();
  const scope=state.scope={include:['src','src/build/keep','src/tie'],exclude:['src/build','src/tie']};
  assert.equal(inScope('src/tie/a.cpp',scope),false);
  assert.equal(inScope('src2/a.cpp',scope),false);
  assert.equal(inScope('src/build/keep/a.cpp',scope),true);
  assert.equal(inScope('anything.cpp',{include:[],exclude:[]}),true);
  const inputs=['file:///root/src/build/keep/a.cpp',source,source+'?v=1',source+'#line',
    'file:///root/src/boot.S','file:///root/src/entry.asm','file:///root/src/build/tmp.cpp',
    'file:///root/src/ignored/a.cpp','file:///another/src/a.h','git:///root/src/a.cpp'];
  const result=await ask('scope',{run:async q=>inputs.filter(q.accept)});
  assert.deepEqual(result,inputs.slice(0,2));
});

test('a URI fragment or query cannot borrow the cache entry of its plain source document',async()=>{
  const {ask,requests}=setup();
  assert.deepEqual(await ask(),[loc(1)]);
  for (const uri of [source+'?revision=1',source+'#other']) {
    assert.equal(await ask('lookup',{uri}),undefined);
  }
  assert.equal(requests.length,1);
});

const params={textDocument:{uri:source},position};
const definition='textDocument/definition',references='textDocument/references';
test('standard reads use only fresh enabled, in-scope results and never issue a request',async()=>{
  const {ask,requests,state,queue}=setup();
  state.reply=async()=>[loc(1),loc(2,'file:///external/code.cpp'),loc(-1),loc(3,'file:///root/src/boot.S')];
  const current=()=>queue.recent(references,params);
  assert.equal(current(),undefined);
  const lookup=()=>ask('refs',{run:q=>q.request(references,{...params,context:{includeDeclaration:false}})});
  await lookup();
  assert.deepEqual(current(),[loc(1)]);
  assert.equal(queue.recent(definition,params),undefined);
  assert.equal(queue.recent(references,{...params,position:{line:5,character:18}}),undefined);
  assert.equal(queue.recent(references,{...params,context:{includeDeclaration:true}}),undefined);
  state.enabled=false;
  assert.equal(current(),undefined);
  state.enabled=true;
  state.clock+=60000;
  assert.equal(current(),undefined);
  assert.equal(requests.length,1);
  await lookup();
  queue.reset();
  assert.equal(current(),undefined);
});

test('canceling an unfinished supplement cannot publish intermediate definition locations',async()=>{
  const {ask,queue}=setup();
  const waiting=deferred(),reader=new CancellationTokenSource();
  const result=ask('partial',{token:reader.token,run:async q=>{
    const found=await q.request(definition,params);
    await waiting.promise;
    return found;
  }});
  await turn();
  assert.equal(queue.recent(definition,params),undefined);
  reader.cancel();
  assert.equal(await result,undefined);
  waiting.resolve();
  await turn();
  assert.equal(queue.recent(definition,params),undefined);
});

test('single definitions and definition links retain the selected UTF-16 location for follow-up reads',async()=>{
  const {ask,queue,state}=setup();
  const target=loc(2);
  for (const response of [target,[{targetUri:target.uri,targetRange:span(2,0,70),targetSelectionRange:target.range}]]) {
    queue.reset();
    state.reply=async()=>response;
    await ask();
    assert.deepEqual(queue.recent(definition,params),[target]);
  }
});

test('an empty Norn candidate set can resolve a macro-generated definition via the document outline',async()=>{
  const {resolve,state,requests}=setup();
  const range=span(9,0,14);
  state.reply=async method=>method==='textDocument/definition'
    ? [{targetUri:source,targetSelectionRange:range,targetRange:span(9,0,30)}, {uri:encoded,range}]
    : [{kind:21,name:'DECLARE_READER',range,selectionRange:range,children:[
      {name:'read_board',kind:12,range,selectionRange:range}]}];
  const result=await resolve([],'read_board');
  assert.deepEqual(requests.map(r=>r.method),['textDocument/definition','textDocument/documentSymbol']);
  assert.equal(result.length,1);
  assert.equal(result[0].clangd,'supplement');
  assert.equal(result[0].kind,'function');
  assert.equal(result[0].name,'read_board');
  assert.deepEqual(result[0].range,range);
});

test('a confirmed overloaded definition wins without dropping Norn alternatives or mutating the native row',async()=>{
  const {resolve,state,mergeDefinitions,requests}=setup();
  const native=[entry(1),entry(2)];
  state.reply=async()=>({uri:encoded,range:span(2,4,2)});
  const peers=await resolve(native,'foo');
  const merged=mergeDefinitions(native,peers);
  assert.equal(requests.length,1);
  assert.equal(merged[0].data,native[1].data);
  assert.equal(merged[0].range,native[1].range);
  assert.equal(merged[0].clangd,'confirmed');
  assert.equal(merged[1],native[0]);
  assert.equal(native[1].clangd,undefined);
  assert.equal(mergeDefinitions(native,[]),native);
});

test('definitions sharing a macro location retain both native identities and prefer the requested name',async()=>{
  const {resolve,mergeDefinitions}=setup();
  const native=[entry(1,'reader','a'),entry(1,'writer','b')];
  const merged=mergeDefinitions(native,await resolve(native,'writer'));
  assert.deepEqual(merged.map(r=>r.data.symbolId),['b','a']);
  assert.equal(merged[0].clangd,'confirmed');
});

test('a single differently named native macro sibling cannot absorb the requested definition',async()=>{
  const {resolve,state,mergeDefinitions}=setup();
  const native=[entry(1,'read_first')];
  const generated=name=>({name,kind:12,range:span(1),selectionRange:span(1)});
  state.reply=async method=>method==='textDocument/definition'?[loc(1)]:[generated('read_first'),generated('read_second')];
  const peers=await resolve(native,'read_second');
  assert.deepEqual(mergeDefinitions(native,peers).map(e=>[e.name,e.clangd]),[
    ['read_second','supplement'],['read_first',undefined],
  ]);
});

test('definition filtering ignores invalid ranges and other folders while resolving a closed-file callable',async()=>{
  const {resolve,state,requests}=setup();
  const uri='file:///root/src/other.cpp';
  const valid=loc(3,uri);
  const target={uri,name:'C::run',kind:6,selectionRange:valid.range,range:span(3,0,20)};
  state.reply=async method=>method==='textDocument/definition'
    ? [null,loc(1,'file:///elsewhere/other.cpp'),loc(-1),{uri,range:span(2,0,0)},
      {uri,range:{start:{line:1,character:0},end:{line:2,character:8}}},valid]
    : [target];
  const hits=await resolve([],'run');
  assert.deepEqual(requests.map(r=>r.method),['textDocument/definition','textDocument/prepareCallHierarchy']);
  assert.equal(hits.length,1);
  assert.equal(hits[0].hierarchy,target);
  assert.equal(hits[0].kind,'function');
  assert.equal(hits[0].data.name,'run');
  assert.equal(hits[0].file,'src/other.cpp');
});
