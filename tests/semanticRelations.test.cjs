const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {transformSync}=require('esbuild');

function load(name,dependencies={}) {
  const source=readFileSync(require.resolve('../src/'+name+'.ts'),'utf8');
  const mod={exports:{}};
  const {code}=transformSync(source,{loader:'ts',format:'cjs'});
  new Function('module','require',code)(mod,id=>dependencies[id]??require(id));
  return mod.exports;
}
const file='file:///root/main.cpp', other='file:///root/other.cpp';
const span=(line,start,len=3)=>({start:{line,character:start},end:{line,character:start+len}});
const loc=(line,start,uri=file)=>({uri,range:span(line,start)});
const item=(name,line,uri=file,kind=12)=>({
  name,kind,uri,data:'opaque-'+line,range:span(line,0,name.length+12),selectionRange:span(line,4,name.length),
});
const hub=item('hub',0);
const symbol=(target=hub)=>({isFunction:true,entry:{name:target.name,uri:target.uri,range:target.selectionRange,
  data:{name:target.name,file:'main.cpp',line:target.selectionRange.start.line+1}}});
const config={maxReferences:300,maxRelationNodes:500,excludedSymbols:[],excludeMacros:false};
const core=load('core');
function setup(lines=[],disk={}) {
  const uri=s=>({toString:()=>s});
  const reads=[], requests=[];
  const workspace={
    textDocuments:[{uri:uri(file),lineCount:lines.length,lineAt:n=>({text:lines[n]})}],
    asRelativePath:u=>u.toString().slice('file:///root/'.length),
    fs:{
      async stat(u){return {size:disk[u.toString()]?.length,type:1};},
      async readFile(u){const src=u.toString(); reads.push(src); return Buffer.from(disk[src]);},
    },
  };
  const module=load('semanticRelations',{vscode:{workspace,Uri:{parse:uri},FileType:{File:1}},'./core':core});
  const replies={prepareCallHierarchy:[hub]};
  const query={uri:file,position:hub.selectionRange.start,accept:u=>u.startsWith('file:///root/'),stale:()=>false,
    async request(method,params) {
      requests.push([method,params]);
      const result=replies[method.split('/')[1]];
      return typeof result==='function'?result():result;
    }};
  return {...module,reads,requests,replies,query,workspace};
}

test('reference additions are unique by UTF-16 range, in scope and bounded without opening files',async()=>{
  const line='// 😀 hub hub';
  const {queryRelations,query,requests,reads,replies}=setup(['',line]);
  const a=loc(1,line.indexOf('hub')), b=loc(1,line.lastIndexOf('hub'));
  replies.references=[null,loc(0,4),loc(8,2,'file:///excluded/a.cpp'),a,a,b,loc(2,0,other),loc(3,0,other)];
  const {uses}=await queryRelations(symbol(),'references',query,{...config,maxReferences:2});
  assert.deepEqual(uses.map(u=>u.site),[a,b,loc(2,0,other)]);
  assert(uses.every(u=>u.clangd==='supplement'));
  assert.equal(uses[0].text,line);
  assert.equal(uses[2].text,'');
  assert.deepEqual(reads,[]);
  assert.deepEqual(requests,[['textDocument/references',{textDocument:{uri:file},position:query.position,
    context:{includeDeclaration:false}}]]);
});

test('supplemental references respect excluded owners before truncation',async()=>{
  const {queryRelations,query,replies}=setup();
  const hidden=item('ignore',1), shown=item('show',2);
  replies.references=[loc(1,12),loc(2,12),loc(3,12)];
  replies.incomingCalls=[{from:hidden,fromRanges:[span(1,12)]},{from:shown,fromRanges:[span(2,12)]}];
  const {uses}=await queryRelations(symbol(),'references',query,{...config,excludedSymbols:['ignore']});
  assert.deepEqual(uses.map(u=>[u.site,u.owner.name]),[[loc(2,12),'show']]);
});

test('reference merge prioritizes agreement, preserves Norn metadata and avoids equivalent repaints',()=>{
  const {mergeRelations}=setup();
  const a={site:loc(2,7),text:'native',call:true}, b={site:loc(3,7),text:'other'};
  const peer={site:loc(2,7,'file:///root/ma%69n.cpp'),text:'',clangd:'supplement'};
  const extra={site:loc(1,7),text:'',clangd:'supplement'};
  const native={uses:[a,b]};
  assert.equal(mergeRelations(native,{uses:[peer]},'references'),native);
  const merged=mergeRelations({uses:[b,a]},{uses:[peer,extra,extra]},'references');
  assert.deepEqual(merged.uses,[a,extra,b]);
  assert.equal(merged.uses[0],a);
  assert.deepEqual(native.uses,[a,b]);
  const owner=symbol().entry;
  const withOwner=mergeRelations({uses:[{...a,owner}]},{uses:[{...extra,owner:{...owner,clangd:'supplement'}}]},'references');
  assert.equal(withOwner.uses[0].owner,owner);
  assert.equal(withOwner.uses[0].clangd,'supplement');
});

test('incoming edges use caller documents once, exclude address and pointer binding, retain true invocations',async()=>{
  const a='int f() { auto p=&hub; return hub(1); }', b='int g() { return hub; }';
  const c='int h() { auto p=&hub; return p(1); }';
  const {queryRelations,query,replies,requests,reads}=setup([],{[other]:[a,b,c].join('\r\n')});
  const hit=span(0,a.lastIndexOf('hub'));
  replies.incomingCalls=[
    {from:item('f',0,other),fromRanges:[span(0,a.indexOf('hub')),hit]},
    {from:item('g',1,other),fromRanges:[span(1,b.indexOf('hub'))]},
    {from:item('h',2,other),fromRanges:[span(2,c.indexOf('hub'))]},
    {from:item('skip',0,'file:///outside/a.cpp'),fromRanges:[hit]},
  ];
  const {entries}=await queryRelations(symbol(),'callers',query,config);
  assert.deepEqual(reads,[other]);
  assert.deepEqual(entries.map(e=>[e.name,e.clangd,e.sites]),[['f','supplement',[{uri:other,range:hit}]]]);
  assert.deepEqual(entries[0].hierarchy,replies.incomingCalls[0].from);
  assert.deepEqual(requests.map(r=>r[0]),['textDocument/prepareCallHierarchy','callHierarchy/incomingCalls']);
  assert.deepEqual(requests[1][1],{item:hub});
});

test('outgoing edges use the root buffer, recognize overloaded operators and templates, never recurse',async()=>{
  const line='int hub() { auto p = &f; return a + b + f<int>(0); }';
  const {queryRelations,query,replies,requests,reads}=setup([line]);
  const s=symbol();
  s.entry.hierarchy=hub;
  const plus=span(0,line.indexOf('+'),1), call=span(0,line.indexOf('f<int>'),1);
  replies.outgoingCalls=[
    {to:item('f',0,other),fromRanges:[span(0,line.indexOf('&f')+1,1),call]},
    {to:item('operator+',1,other),fromRanges:[plus]},
    {to:item('a',2,other,13),fromRanges:[span(0,line.indexOf('a + b'),1)]},
  ];
  const {entries}=await queryRelations(s,'callees',query,config);
  assert.deepEqual(entries.map(e=>[e.name,e.uri,e.sites]),[
    ['f',other,[{uri:file,range:call}]],['operator+',other,[{uri:file,range:plus}]],
  ]);
  assert.deepEqual(reads,[]);
  assert.deepEqual(requests,[['callHierarchy/outgoingCalls',{item:hub}]]);
});

test('relation merge is immutable and keeps distinct native edges to the same target',()=>{
  const {mergeRelations}=setup();
  const direct={...symbol().entry,sites:[loc(2,0)]};
  const macro={...direct,viaMacro:'MACRO',sites:[loc(4,0)]};
  const native={entries:[direct,macro]};
  const peer={...direct,sites:[loc(2,0),loc(4,0)],clangd:'supplement'};
  assert.equal(mergeRelations(native,{entries:[peer]},'callees'),native);
  peer.sites.push(loc(5,0),loc(5,0));
  const {entries}=mergeRelations(native,{entries:[peer,peer]},'callees');
  assert.equal(entries.length,2);
  assert.equal(entries[0].data,direct.data);
  assert.equal(entries[1],macro);
  assert.equal(entries[0].clangd,'supplement');
  assert.deepEqual(entries[0].sites,[loc(2,0),loc(5,0)]);
  assert.deepEqual(direct.sites,[loc(2,0)]);
  // Two different functions emitted by the same macro share a location.
  const generated={...peer,name:'generated',data:{...peer.data,name:'generated'}};
  assert.equal(mergeRelations(native,{entries:[generated]},'callees').entries.length,3);
});

test('a supplemental truncation marker cannot evict native references or call sites after file sorting',async()=>{
  const {mergeRelations}=setup();
  const vscode={
    Uri:{parse:u=>({toString:()=>u})},
    workspace:{getConfiguration:()=>({get:key=>key==='maxReferences'?20:undefined})},
  };
  const {SymbolService}=load('symbolService',{vscode,'./core':core,'./semanticDefinition':{},
    './semanticRelations':{mergeRelations},'./contextSnapshots':{ContextSnapshots:class{}},'./projectIndex':{}});
  const service=new SymbolService({});
  const nativeSites=Array.from({length:19},(_,i)=>loc(10+i,1));
  const compilerSites=[loc(3,1),loc(0,1),loc(2,1)];
  for (const mode of ['references','callers']) {
    const row=(sites,clangd)=>mode==='references' ? {uses:sites.map(site=>({site,clangd,text:''}))}
      : {entries:[{...symbol().entry,kind:'function',file:'main.cpp',line:1,endLine:30,clangd,sites}]};
    const native=row(nativeSites), peer=row(compilerSites,'supplement');
    const merged=mergeRelations(native,peer,mode,20);
    const {items,truncated}=await service.getReferences(symbol(),()=>false,mode,merged);
    assert(truncated);
    assert.deepEqual(items.map(i=>i.location.startLine),[3,...nativeSites.map(s=>s.range.start.line)]);
    const full=mergeRelations(native,peer,mode,19);
    const all=mode==='references'?full.uses.map(u=>u.site):full.entries.flatMap(e=>e.sites);
    assert.deepEqual(all,[...nativeSites,compilerSites[0]]);
  }
});

test('cancelled or unrelated hierarchy results do not generate file reads or speculative requests',async()=>{
  const {queryRelations,query,requests,replies,reads}=setup();
  replies.prepareCallHierarchy=[item('different',2)];
  assert.deepEqual(await queryRelations(symbol(),'callers',query,config),{});
  assert.equal(requests.length,1);
  replies.prepareCallHierarchy=[hub];
  replies.incomingCalls=()=>{
    query.stale=()=>true;
    return [{from:item('g',1,other),fromRanges:[span(1,12)]}];
  };
  assert.deepEqual(await queryRelations(symbol(),'callers',query,config),{});
  assert.deepEqual(await queryRelations(symbol(),'references',query,config),{});
  assert.deepEqual(reads,[]);
  assert.equal(requests.length,3);
});

test('call sites are unique before truncation and stale disk reads never reach the graph',async()=>{
  const src='int f() { return hub(1)+hub(2)+hub(3); }';
  const {queryRelations,query,replies,workspace}=setup([],{[other]:src});
  const ranges=[...src.matchAll(/hub/g)].map(m=>span(0,m.index));
  replies.incomingCalls=[{from:item('f',0,other),fromRanges:[ranges[0],ranges[0],ranges[1],ranges[2]]}];
  const get=()=>queryRelations(symbol(),'callers',query,{...config,maxReferences:2});
  const {entries}=await get();
  assert.deepEqual(entries[0].sites.map(s=>s.range),ranges);
  workspace.fs.readFile=async()=>{query.stale=()=>true;return Buffer.from(src);};
  assert.deepEqual(await get(),{});
});

test('unreadable and oversized call sources are skipped and file fan-out is bounded',async()=>{
  const src='int f(){return hub(1);}';
  const paths=Array.from({length:80},(_,n)=>'file:///root/f'+n+'.cpp');
  const disk=Object.fromEntries(paths.map(path=>[path,src]));
  disk[paths[0]]=' '.repeat(1024*1024+1);
  delete disk[paths[1]];
  const {queryRelations,query,replies,reads}=setup([],disk);
  replies.incomingCalls=paths.map(path=>({from:item('f',0,path),fromRanges:[span(0,src.indexOf('hub'))]}));
  const {entries}=await queryRelations(symbol(),'callers',query,config);
  assert(!reads.includes(paths[0]));
  assert(reads.length<=64);
  assert(entries.length>0 && entries.length<=64);
  assert(entries.every(e=>!paths.slice(0,2).includes(e.uri)));
});

test('a large response lets the event loop deliver cancellation before enrichment finishes',async()=>{
  const {queryRelations,query,replies}=setup();
  replies.references=Array.from({length:1000},(_,i)=>loc(i+1,5));
  setImmediate(()=>{query.stale=()=>true;});
  const result=await queryRelations(symbol(),'references',query,{...config,maxReferences:1000});
  assert.deepEqual(result,{});
});

test('enrichment keeps expanded native branches at the node cap and fills only available slots',async()=>{
  const {RelationBuilder}=load('relationBuilder',{'./core':core,'./internal':load('internal')});
  const location=line=>({uri:file,startLine:line,startCharacter:0,endLine:line,endCharacter:1});
  const sym=(name,i)=>({key:name,name,isFunction:true,kindLabel:'function',
    definition:location(i),entry:{data:{name}}});
  const root=sym('root',0), z=sym('Z',1), y=sym('Y',2), a=sym('A',3);
  const ref=caller=>({caller,location:caller.definition,role:'call',callerName:caller.name});
  const service={getReferences:async(s,_stale,_mode,row)=>({
    items:row?.refs ?? (s===root?[ref(z)]:[ref(y)]),
  })};
  for (const maxRelationNodes of [3,4]) {
    const builder=new RelationBuilder(service,()=>({...config,maxRelationNodes}));
    const tree=await builder.build(root,'callers',2,()=>false);
    const previous=tree.right[0], child=previous.children[0];
    assert.equal(previous.name,'Z');
    assert.equal(child.name,'Y');
    // A sorts before Z in the view. The order is not an eviction policy.
    await builder.supplement(tree,tree.root,'callers',{refs:[ref(z),ref(a)]},()=>false);
    const current=tree.right.find(n=>n.name==='Z');
    assert(current);
    assert.equal(current.id,previous.id);
    assert.equal(current.children[0],child);
    assert.equal(child.parent,current);
    assert.equal(tree.nodeMap.get(current.id),current);
    assert.equal(tree.nodeMap.get(child.id),child);
    assert.equal(tree.right.some(n=>n.name==='A'),maxRelationNodes===4);
    assert.equal(tree.nodeMap.size,maxRelationNodes);
    assert.equal(tree.totalNodes,maxRelationNodes);
    for (const graph of [structuredClone(tree),tree]) {
      assert(builder.restoreNative(graph));
      assert.deepEqual(graph.right.map(n=>n.name),['Z']);
      assert.equal(graph.right[0].children[0].name,'Y');
      assert.equal(graph.right[0].children[0].parent,graph.right[0]);
      assert.equal(graph.nodeMap.size,3);
      assert.equal(graph.totalNodes,3);
      assert.equal(builder.restoreNative(graph),false);
    }
  }
  const full=new RelationBuilder({
    getReferences:async(_s,_stale,_mode,row)=>({items:row?.refs ?? [ref(z),ref(y)]}),
  },()=>({...config,maxRelationNodes:3}));
  const tree=await full.build(root,'callers',1,()=>false);
  const identities=tree.right.map(node=>[node.id,node.name]);
  const refs=[z,y,a,sym('B',4),sym('C',5)].map(ref);
  await full.supplement(tree,tree.root,'callers',{refs},()=>false);
  // Even unexpanded native leaves must survive when the first full page
  // of incoming entries happens to contain only new supplemental callers.
  assert.deepEqual(tree.right.map(node=>[node.id,node.name]),identities);
  assert.equal(tree.nodeMap.size,3);
  assert.equal(tree.totalNodes,3);
});
