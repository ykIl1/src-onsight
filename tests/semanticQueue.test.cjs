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
  const vscode={workspace,FileType:{File:1},Uri:{parse},CancellationTokenSource,
    Position:class {constructor(line,character){Object.assign(this,{line,character});}},
    Range:class {constructor(start,end){Object.assign(this,{start,end});}},CancellationError:class extends Error {},
    extensions:{getExtension(){state.lookups++;return state.installed?extension:undefined;}},
    languages:{match:()=>state.matched?10:0}};
  const clangd=load('clangd',{vscode,'./core':core});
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
  return {ask,resolve,...definitions,queue,inScope,requests,timers,state,client,doc,workspace,vscode,definitions};
}

test('header recovery borrows only the same client and never publishes source coordinates for the original request',async()=>{
  const {ask,queue,workspace,state,requests,client}=setup();
  const unit='file:///root/src/unit.c';
  const target={uri:parse(unit),languageId:'c',version:2,lineCount:2,lineAt:()=>({text:'    foo();'})};
  workspace.textDocuments.push(target);
  client.code2ProtocolConverter.asTextDocumentIdentifier=d=>({uri:d.uri.toString()});
  const accepted=loc(1,unit);
  const anchor={textDocument:{uri:source},position};
  const run=async q=>{
    assert.equal(q.atUse(loc(1,'file:///root/ignored/a.c'),'foo'),undefined);
    assert.equal(q.atUse(accepted,'bar'),undefined);
    const other=q.atUse(accepted,'foo');
    assert.equal(other.uri,unit);
    const reply=await other.request('textDocument/references',{textDocument:{uri:source},position:other.position});
    target.version++;
    assert(other.stale());
    await assert.rejects(other.request('textDocument/references',anchor));
    return reply;
  };
  assert.equal((await ask('header',{run})).length,1);
  assert.equal(requests.length,1);
  assert.equal(requests[0].params.textDocument.uri,unit);
  assert.equal(queue.recent('textDocument/references',anchor),undefined);
  state.enabled=false;
  assert.equal(await ask('disabled',{run}),undefined);
  assert.equal(requests.length,1);
  assert.equal(state.activations,0);
});

test('cold probes only load one eligible small local source and reject responses across a client restart',async()=>{
  const {ask,workspace,state,requests}=setup();
  const unit='file:///root/src/driver.c';
  const hit={...loc(1,unit),compileContext:'listed'};
  let size=1048577,opens=0;
  workspace.fs={stat:async()=>({type:1,size})};
  workspace.openTextDocument=async uri=>{
    opens++;
    workspace.textDocuments.push({uri,languageId:'c',version:1,lineCount:2,lineAt:()=>({text:'    foo();'})});
  };
  const run=async q=>{
    assert.equal(await q.loadUse(hit,'foo'),undefined);
    size=150;
    for (const uri of ['file:///root/ignored/x.c','file:///root/test.S','file:///outside.c','file:///root/test.hpp']) {
      assert.equal(await q.loadUse({...hit,uri},'foo'),undefined);
    }
    assert.equal(await q.loadUse(loc(1,unit),'foo'),undefined);
    const probe=await q.loadUse(hit,'foo');
    assert.equal(probe.uri,unit);
    state.client={...state.client};
    await assert.rejects(probe.request('textDocument/symbolInfo',{textDocument:{uri:unit}}));
  };
  let done=false;
  await ask('cold',{run:async q=>{await run(q);done=true;}});
  assert(done);
  assert.equal(opens,1);
  assert.equal(requests.length,0);
});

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

test('toggling read/write totals preserves a pending supplement unless query settings also change',async()=>{
  for (const change of [undefined,'source-onsight.maxReferences','source-onsight.excludedSymbols','source-onsight.clangd.enabled','clangd.enable']) {
    const {ask,state,queue,requests}=setup();
    const blocked=deferred(),folder=parse('file:///root');
    state.reply=()=>blocked.promise;
    const work=ask('relations:references',{run:q=>q.request('textDocument/references',{textDocument:{uri:q.uri},position:q.position})});
    await turn();
    assert.equal(requests.length,1);
    const settings=['source-onsight.showReadWriteCounts',change].filter(Boolean);
    queue.resetForConfiguration({affectsConfiguration:(key,scope)=>
      scope===folder && settings.some(setting=>setting===key || setting.startsWith(key+'.'))},folder);
    assert.equal(requests[0].token.isCancellationRequested,Boolean(change));
    blocked.resolve([loc(4)]);
    assert.deepEqual(await work,change?undefined:[loc(4)]);
  }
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

test('an implementation under the cursor cannot toggle to its prototype or leak into F12',async()=>{
  const {state,resolve,requests,queue}=setup();
  state.reply=async()=>[loc(50,'file:///root/src/ksched.h')];
  const current={...entry(position.line,'z_sched_init'),range:span(position.line,15,12)};
  assert.deepEqual(await resolve([current],'z_sched_init'),[]);
  assert.equal(requests.length,0);
  assert.equal(queue.recent(definition,params),undefined);
});

test('a known implementation wins over an uncorroborated same-name candidate at a use',async()=>{
  const {state,resolve,requests,queue}=setup();
  state.reply=async()=>[loc(50,'file:///root/src/ksched.h'),loc(50,'file:///root/src/unrelated.cpp')];
  assert.deepEqual(await resolve([entry(3,'z_sched_init')],'z_sched_init'),[]);
  assert.equal(requests.length,1);
  assert.equal(queue.recent(definition,params),undefined);
});

test('a local or parameter cannot be rebound to a same-name field or a shadow in another scope',async()=>{
  for (const kind of ['local','parameter']) {
    const {resolve,state,requests,mergeDefinitions,queue}=setup();
    const local={...entry(2,'j'),kind};
    state.reply=async()=>[loc(89,'file:///root/src/w1_gpio.c'),loc(54)];
    assert.deepEqual(await resolve([local],'j'),[]);
    assert.equal(requests.length,0);
    assert.deepEqual(mergeDefinitions([local],[entry(54,'j')]),[local]);
    assert.equal(queue.recent(definition,params),undefined);
  }
});

test('only corroborated locations are published for the standard definition provider',async()=>{
  const {resolve,queue,state}=setup();
  state.reply=async()=>[loc(40,'file:///root/src/fake.h'),loc(2)];
  const peers=await resolve([entry(1),entry(2)],'foo');
  assert.deepEqual(peers.map(p=>p.data.symbolId),['id-2']);
  assert.deepEqual(queue.recent(definition,params),[loc(2)]);
});

test('an implementation found for a lone prototype retains its native references and calls',async()=>{
  const {state,doc,queue,vscode,definitions}=setup();
  const target='file:///root/src/body.cpp', prototype=entry(2);
  prototype.declaration=true;
  const saved=JSON.stringify(prototype);
  let info={name:'foo',declarationRange:loc(2),definitionRange:loc(0,target)};
  doc.getWordRangeAtPosition=()=>span(5,17);
  doc.getText=()=> 'foo';
  const deps={vscode,'./core':core,'./referenceRole':load('referenceRole'),'./contextSnapshots':{ContextSnapshots:class {}},
    './semanticDefinition':definitions,'./semanticRelations':load('semanticRelations',{vscode,'./core':core})};
  const {SymbolService}=load('symbolService',deps);
  const lookups=[];
  const service=new SymbolService({
    semantic:queue.run.bind(queue),
    async ask(method,options) {
      if(method==='source-onsight/resolve')return [prototype];
      lookups.push(options);
      return method==='si/relation'?{entries:[{...entry(3,'caller'),sites:[loc(10)]}]}:
        [{site:loc(10),text:'    foo(1);'}];
    },
  });
  const stale=()=>false;
  const native=await service.resolveEditorSymbol({document:doc,selection:{active:position}},'symbol',true,stale);
  state.reply=async method=>method===definition?[loc(0,target)]:
    method==='textDocument/symbolInfo'?[info]:[loc(10),loc(12)];
  const overlay=()=>service.supplementDefinitions(doc,position,native.matchSymbols,stale);
  const found=await overlay();
  assert.equal(found.symbol.definition.uri,target);
  assert.equal(found.symbol.declaration.uri,source);
  assert.deepEqual(found.matchSymbols.slice(1),native.matchSymbols);
  const anchor={uri:source,startLine:5,startCharacter:17,endLine:5,endCharacter:17};
  const row=await service.supplementRelations(found.symbol,'references',stale,anchor);
  assert.deepEqual(row.uses.map(u=>u.site.range.start.line),[10,12]);
  assert.equal((await service.getReferences(found.symbol,stale,'callers')).items[0].callerName,'caller');
  assert(lookups.every(p=>p.item===prototype.data && p.textDocument.uri===source));
  assert.equal(JSON.stringify(prototype),saved);
  for (const invalid of [{...info,name:'unrelated'},{...info,definitionRange:loc(1,target)},
    {...info,declarationRange:loc(0,target)},undefined]) {
    info=invalid;
    queue.reset();
    assert.equal(await overlay(),undefined);
    assert.equal(queue.recent(definition,params),undefined);
  }
});

test('a confirmed C header fallback remains selectable without displacing the external implementation',async()=>{
  const {resolve,state,mergeDefinitions}=setup();
  const implementation={...entry(2),file:'src/clock.c',uri:'file:///root/src/clock.c'};
  const stub={...entry(4),file:'src/clock.h',uri:'file:///root/src/clock.h'};
  state.reply=async()=>[loc(4,stub.uri)];
  for (const kind of ['function','macro']) {
    const native=[implementation,{...stub,kind}];
    assert.deepEqual(mergeDefinitions(native,await resolve(native,'foo')),native);
  }
});

test('a rejected suggestion revokes a previously cached F12 result at the same position',async()=>{
  const {state,queue,ask,resolve}=setup();
  const foreign=loc(40,'file:///root/src/fake.h');
  state.reply=async()=>[foreign];
  await ask('earlier');
  assert.deepEqual(queue.recent(definition,params),[foreign]);
  assert.deepEqual(await resolve([entry(2)],'foo'),[]);
  assert.equal(queue.recent(definition,params),undefined);
});

test('a different class, overload or static implementation cannot inherit a prototype by spelling',async()=>{
  for (const [name,other] of [['Clock::foo',loc(2)],['foo',loc(3)],['foo',loc(0,'file:///root/src/other.c')]]) {
    const {state,resolve,queue,requests}=setup();
    const proto={...entry(1),name,declaration:true};
    state.reply=async method=>method===definition?[other]:[{name:'foo',declarationRange:other,definitionRange:other}];
    assert.deepEqual(await resolve([proto],'foo'),[]);
    assert.deepEqual(requests.map(r=>r.method),[definition,'textDocument/symbolInfo']);
    assert.equal(queue.recent(definition,params),undefined);
  }
});

test('a cross-file implementation needs the same clangd ID in a live, unchanged target buffer',async()=>{
  for (const condition of ['ok','unopened','changed','other-id','only-declaration','closed']) {
    const {workspace,resolve,requests,client,state,queue}=setup();
    const uri='file:///root/src/body.cpp',target={uri:parse(uri),languageId:'cpp',version:3,isClosed:false};
    const proto={...entry(1),declaration:true};
    if (condition!=='unopened') workspace.textDocuments.push(target);
    client.code2ProtocolConverter.asTextDocumentIdentifier=d=>({uri:d===target?uri:encoded});
    state.reply=async (method,p)=>{
      if (method===definition) return [loc(3,uri)];
      if (p.textDocument.uri===encoded) return [{name:'foo',id:'id',declarationRange:loc(1)}];
      if (condition==='changed') target.version++;
      if (condition==='closed') target.isClosed=true;
      return [{name:'foo',id:condition==='other-id'?'other':'id',
        definitionRange:condition==='only-declaration'?undefined:loc(3,uri)}];
    };
    const peers=await resolve([proto],'foo');
    if (condition==='ok') {
      assert.equal(peers[0].uri,uri);
      assert.deepEqual(requests[2].params,{textDocument:{uri},position:loc(3).range.start});
      assert.deepEqual(queue.recent(definition,params),[loc(3,uri)]);
    } else {
      assert.deepEqual(peers,[],condition);
      assert.equal(queue.recent(definition,params),undefined,condition);
    }
    assert.equal(requests.length,condition==='unopened'?2:3);
  }
});

test('an evicted C target needs matching external linkage and a bounded spelled body',async()=>{
  const cases=[
    ['void foo(int n) /* ok */\n{ (void)n; }',true],
    ['void foo(int n);',false],['static\nvoid foo(int n) {}',false],
    ['void notfoo(int n) {}',false],['static void foo(int n);\nvoid foo(int n) {}',false,'earlier-static'],
    ['void foo(int n) {}',false,'as-cpp'],['void foo(int n) {}',false,'ambiguous'],
    ['void foo_other(int n) {}',false],['void foo(int n) {}',false,'other-id'],
    ['void foo(int n) {}',false,'too-large'],['void foo(int n) {}',false,'changed'],
  ];
  for (const [body,expected,scenario] of cases) {
    const {doc,workspace,state,ask,definitions,queue}=setup();
    const uri='file:///root/src/start.c',target='file:///root/src/impl.c';
    doc.uri=parse(uri);doc.languageId=scenario==='as-cpp'?'cpp':'c';
    const lines=body.split('\n'),line=lines.findLastIndex(s=>s.includes('foo'));
    const site={uri:target,range:span(line,lines[line].indexOf('foo'))};
    const proto={...entry(1),uri:'file:///root/src/api.h',name:'foo',declaration:true};
    let reads=0;
    workspace.fs={
      stat:async()=>({type:1,size:scenario==='too-large'?1024*1024+1:body.length}),
      readFile:async()=>{reads++;return Buffer.from(scenario==='changed'?body+' ':body);},
    };
    state.reply=async method=>method===definition?
      (scenario==='ambiguous'?[site,loc(7,'file:///external/lib.c')]:[site]):[{name:'foo',id:'id',declarationRange:proto,
      usr:scenario==='other-id'?'c:other.c@F@foo':'c:@F@foo'}];
    const peers=await ask('lookup',{uri,run:q=>definitions.semanticDefinitions(q,[proto],'foo')});
    assert.equal(peers.length,expected?1:0,body);
    assert.equal(reads,['too-large','other-id','as-cpp','ambiguous'].includes(scenario)?0:1);
    assert.equal(!!queue.recent(definition,{textDocument:{uri},position}),expected);
  }
});

test('an unsupported symbolInfo request or a known prototype cannot displace a native body',async()=>{
  const {state,resolve,queue}=setup();
  const proto={...entry(1),declaration:true};
  state.reply=async method=>{
    if (method===definition) return [loc(3)];
    throw new Error('unsupported');
  };
  assert.deepEqual(await resolve([proto],'foo'),[]);
  queue.reset();
  state.reply=async()=>[loc(1)];
  assert.deepEqual(await resolve([entry(2),proto],'foo'),[]);
  assert.equal(queue.recent(definition,params),undefined);
});

test('an unmatched overload cannot claim one of several same-name declarations',async()=>{
  const {requests,resolve}=setup();
  const declarations=[entry(3),entry(4)].map(e=>({...e,declaration:true}));
  assert.deepEqual(await resolve(declarations,'foo'),[]);
  assert.equal(requests.length,1);
});

test('a verified missing C++ overload is only appended and cannot redirect references or F12',async()=>{
  const {workspace,doc,state,queue,resolve,mergeDefinitions}=setup();
  const line='int foo(double value) {return 2;}';
  Object.assign(doc,{lineCount:2,lineAt:()=>({text:line}),offsetAt:()=>4,positionAt:()=>({line:1,character:line.length}),
    getText:()=>line.slice(4)});
  assert.equal(workspace.textDocuments[0],doc);
  state.reply=async method=>method===definition ? [loc(1)] :
    [{name:'foo',kind:12,range:span(1,0,line.length),selectionRange:span(1)}];
  const known=entry(3);
  const peers=await resolve([known],'foo');
  const merged=mergeDefinitions([known],peers);
  assert.equal(merged.length,2);
  assert.equal(merged[0],known);
  assert.equal(merged[1].clangd,'supplement');
  assert.equal(queue.recent(definition,params),undefined);
});

test('a single function definition at the caret wins over inactive variants without a declaration toggle',async()=>{
  const {resolve,requests,mergeDefinitions,queue}=setup();
  const wrong=entry(2), here={...entry(position.line),range:span(position.line,16,3)};
  const native=[wrong,here];
  const selected=await resolve(native,'foo');
  assert.deepEqual(mergeDefinitions(native,selected),[here,wrong]);
  assert.deepEqual(native,[wrong,here]);
  assert.equal(requests.length,0);
  assert.equal(queue.recent(definition,params),undefined);
  for (const other of [{...here,data:{...here.data,symbolId:'second'}},{...here,kind:'macro'},
                       {...here,kind:'parameter'},{...here,kind:'local'}]) {
    assert.deepEqual(await setup().resolve([...native,other],'foo'),[]);
  }
  assert.deepEqual(await setup().resolve([wrong,{...here,range:span(position.line,15,12)}],'foo'),[]);
});
