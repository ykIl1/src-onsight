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

test('a local or parameter cannot acquire references from another file or before its declaration',async()=>{
  const {queryRelations,query,replies}=setup();
  const local=symbol(item('j',3));
  const valid=loc(4,1);
  replies.references=[loc(2,12),loc(3,0),loc(3,4),loc(6,2,other),valid];
  for (const kind of ['local','parameter']) {
    local.entry.kind=kind;
    const {uses}=await queryRelations(local,'references',query,config);
    assert.deepEqual(uses.map(u=>u.site),[valid]);
  }
});

test('references skip the definition and linked prototype even when token lengths disagree',async()=>{
  const {queryRelations,query,replies}=setup();
  const s=symbol();
  s.declaration={uri:other,startLine:3,startCharacter:4};
  const site=loc(2,16);
  replies.references=[{uri:file,range:span(0,4,1)},loc(3,4,other),site,{uri:file,range:span(2,16,1)}];
  const {uses}=await queryRelations(s,'references',query,config);
  assert.deepEqual(uses.map(u=>u.site),[site]);
});

test('new local uses stay grouped under their native owner and never escape that function',()=>{
  const {mergeRelations}=setup();
  const root=symbol(item('j',3));
  root.entry.kind='local';
  const owner={...symbol().entry,kind:'function',line:1,endLine:7};
  const original={site:loc(4,11),text:'j',owner};
  const extra={site:loc(6,14),text:'j',clangd:'supplement'};
  const native={uses:[original]};
  const peer={uses:[extra,{...extra,site:loc(7,1)},{...extra,site:loc(5,0,other)}]};
  const merged=mergeRelations(native,peer,'references',20,root);
  assert.deepEqual(merged.uses,[{...extra,owner},original]);
  assert.equal(extra.owner,undefined);
  const noOwner={uses:[{...original,owner:undefined}]};
  assert.equal(mergeRelations(noOwner,peer,'references',20,root),noOwner);
});

test('a lone same-name function in another file cannot redirect calls, a linked prototype can',async()=>{
  const {queryRelations,query,replies,requests}=setup(['int hub() { f(); }']);
  const s=symbol(), prototype=item('hub',8,other);
  replies.prepareCallHierarchy=[prototype];
  for (const direction of ['callers','callees']) {
    assert.deepEqual(await queryRelations(s,direction,query,config),{});
  }
  assert.deepEqual(requests.map(([method])=>method),Array(2).fill('textDocument/prepareCallHierarchy'));
  s.declaration={uri:other,startLine:8,startCharacter:4};
  replies.incomingCalls=[];
  await queryRelations(s,'callers',query,config);
  assert.deepEqual(requests.at(-1),['callHierarchy/incomingCalls',{item:prototype}]);
  replies.prepareCallHierarchy=[prototype,hub];
  await queryRelations(s,'callers',query,config);
  assert.deepEqual(requests.at(-1),['callHierarchy/incomingCalls',{item:hub}]);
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

test('shorter operator ranges do not duplicate references or calls and new locations still merge',()=>{
  const {mergeRelations}=setup();
  const a={uri:file,range:span(2,9,9)}, b={uri:file,range:span(2,9,8)}, c=loc(2,24);
  const native={uses:[{site:a,text:'operator+'}]};
  assert.equal(mergeRelations(native,{uses:[{site:b}]},'references'),native);
  for (const direction of ['callers','callees']) {
    const entry={...symbol().entry,sites:[a]};
    const result=mergeRelations({entries:[entry]},{entries:[{...entry,sites:[b,c]}]},direction);
    assert.equal(result.entries.length,1);
    assert.deepEqual(result.entries[0].sites,[a,c]);
    assert.deepEqual(entry.sites,[a]);
  }
});

test('semantic pages retain every displaced native site as a selectable alternative after sorting',async()=>{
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
    const {items,alternatives,truncated}=await service.getReferences(symbol(),()=>false,mode,merged);
    assert.equal(truncated,false); // folded positions are still accessible
    assert.deepEqual(items.map(i=>i.location.startLine),[0,2,3,...nativeSites.slice(0,17).map(s=>s.range.start.line)]);
    assert.deepEqual(alternatives.map(i=>i.location.startLine),[27,28]);
    assert(alternatives.every(i=>i.alternative));
    assert.deepEqual([...items,...alternatives].filter(i=>!i.clangd).map(i=>i.location.startLine),
      nativeSites.map(s=>s.range.start.line));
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

test('mixed edges keep native root identities and site indices while showing and removing new sites',async()=>{
  const {RelationBuilder}=load('relationBuilder',{'./core':core,'./internal':load('internal')});
  const location=line=>({uri:file,startLine:line,startCharacter:1,endLine:line,endCharacter:4});
  const make=(name,line)=>({key:name,name,isFunction:true,kindLabel:'function',definition:location(line),
    entry:{data:{name,symbolId:name}}});
  const root=make('root',0), owner=make('owner',1);
  const marked={...owner,tags:['clangd 补充'],entry:{...owner.entry,clangd:'supplement'}};
  for (const direction of ['references','callers','callees']) {
    const role=direction==='references'?'read':'call';
    const site=line=>({location:location(line),role});
    const sites=row=>row ? [site(2),site(5),site(8)] : [site(5),site(8)];
    const service={
      async getReferences(_s,_stale,_mode,row){
        return {items:sites(row).map(s=>({...s,caller:row?marked:owner,callerName:owner.name}))};
      },
      async getCallees(_s,_stale,row){
        return [{symbol:row?marked:owner,sites:sites(row),count:sites(row).length,siteName:owner.name}];
      },
    };
    const builder=new RelationBuilder(service,()=>config);
    const tree=await builder.build(root,direction,1,()=>false);
    const old=tree.right[0];
    for(let i=0;i<2;i++){
      await builder.supplement(tree,tree.root,direction,{},()=>false);
      const node=tree.right[0];
      assert.equal(node.id,old.id);
      assert.equal(node.symbol,owner);
      assert(node.tags.includes('clangd 补充'));
      assert.equal(node.openLocation,old.openLocation);
      assert.deepEqual(node.sites.map(s=>s.location.startLine),[5,8,2]);
      assert.equal(node.count,3);
      assert.equal(node.readCount,direction==='references'?3:0);
    }
    assert(builder.restoreNative(tree));
    assert.equal(tree.right[0],old);
    assert.deepEqual(old.sites.map(s=>s.location.startLine),[5,8]);
    assert.equal(old.tags,undefined);
    assert.equal(old.count,2);
  }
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

test('virtual method declarations are not new uses of an override',async()=>{
  const inline='struct C { virtual int go() { return hub(); } };';
  const after='void test(){ log("virtual"); hub(); }';
  const {queryRelations,query,replies}=setup(['','virtual int hub(void) = 0;','obj.hub();',inline,after]);
  const calls=[loc(2,4),loc(3,inline.indexOf('hub')),loc(4,after.indexOf('hub'))];
  replies.references=[loc(1,12),...calls];
  const {uses}=await queryRelations(symbol(),'references',query,config);
  assert.deepEqual(uses.map(u=>u.site),calls);
});

function relationService(maxReferences=20,sortReferencesByFile=true,index={}) {
  const {mergeRelations}=setup();
  const vscode={Uri:{parse:u=>({toString:()=>u})},workspace:{
    getConfiguration:()=>({get:k=>({maxReferences,sortReferencesByFile})[k]}),
  }};
  const {SymbolService}=load('symbolService',{vscode,'./core':core,'./semanticDefinition':{},
    './semanticRelations':{mergeRelations},'./contextSnapshots':{ContextSnapshots:class{}},'./projectIndex':{}});
  return {mergeRelations,service:new SymbolService(index)};
}

const fn=(name,line,sites)=>({...symbol(item(name,line)).entry,kind:'function',file:'main.cpp',
  line:line+1,endLine:line+2,sites,declaration:false});

test('an enclosing lookup preserves prototype locations and never redirects one prototype to another',async()=>{
  const body=fn('send',10);
  body.data.symbolId='send';
  const prototype=file=>({...body,declaration:true,file,uri:'file:///root/'+file});
  const entries=[body,prototype('a.h'),prototype('b.h')];
  const {service}=relationService(20,true,{ask:async(_,params)=>params.enclosing?[body]:entries});
  const pos={uri:file,startLine:10,startCharacter:4};
  const [root,,second]=await service.resolve(pos);
  await service.resolve(pos,true);
  const sites=await service.getDeclarationSites(root);
  assert.deepEqual(sites.map(s=>s.symbol.definition.uri),entries.map(e=>e.uri));
  await service.findDeclarationFromReferences(second,()=>false);
  assert.equal(second.declaration,undefined);
});

function variableUses(text,name,line=0) {
  return [...text.matchAll(/\b[A-Za-z_]\w*\b/g)].filter(m=>m[0]===name).map(m=>({
    text,site:{uri:file,range:span(line,m.index,name.length)},
  }));
}

test('field references distinguish the destination, sizeof and logging sites on the same lines',async()=>{
  const {RelationBuilder}=load('relationBuilder',{'./core':core,'./internal':load('internal')});
  const name='language_support', field='gSysGlobalExParamTable.gtParamOther.'+name;
  const owner=fn('bt_parse_profile',1080);
  const uses=[
    ...variableUses(`memset(${field}, 0xFF, sizeof(${field}));`,name,1090),
    ...variableUses(`${field}[k] = p->b[k]-'0';`,name,1093),
    ...variableUses(`TTI_BIN(${field}, sizeof(${field}));`,name,1097),
  ].map((u,i)=>({...u,owner,role:i===0||i===2?'write':'read'}));
  const {service}=relationService(20,true,{ask:async()=>uses});
  const root={key:name,name,isVariable:true,kindLabel:'字段',definition:{uri:file,startLine:0,startCharacter:0},
    entry:{kind:'field',data:{name}}};
  const tree=await new RelationBuilder(service,()=>config).build(root,'references',1,()=>false);
  const [node]=tree.right;
  assert.equal(node.name,owner.name);
  assert.deepEqual(node.sites.map(s=>[s.location.startLine+1,s.role]),[
    [1091,'write'],[1091,'read'],[1094,'write'],[1098,'read'],[1098,'read'],
  ]);
  assert.deepEqual(node.sites.map(s=>s.location.startCharacter),uses.map(u=>u.site.range.start.character));
  assert.deepEqual([node.readCount,node.writeCount],[3,2]);
});

test('member access uses the field as the target and preserves UTF-16 columns',async()=>{
  const text='/* 😀 */ memset(&p->buf[i], 0, n); p->buf[j] += p->buf[k];';
  const fields=variableUses(text,'buf',3);
  const receivers=variableUses(text,'p',2).map((u,i)=>({...u,text:'p',role:'read',
    member:{name:'buf',operator:'->',site:fields[i].site,role:i===2?'read':'write'}}));
  const {service}=relationService(20,true,{ask:async(_method,params)=>
    params.membersOnly ? receivers : []});
  const field={name:'Pkt::buf',entry:{data:{name:'buf'}}};
  service.getMembers=async()=>[field];
  const {items}=await service.getMemberUses({isVariable:true,definition:{uri:file},entry:{kind:'parameter'}});
  assert.equal(items[0].member,'buf');
  assert.equal(items[0].field,field);
  assert.equal(items[0].operator,'->');
  assert(items[0].sites.every(s=>s.location.startLine===3));
  assert.deepEqual(items[0].sites.map(s=>s.role),['write','write','read']);
  assert.deepEqual(items[0].sites.map(s=>s.location.startCharacter),fields.map(u=>u.site.range.start.character));
});

test('reference roles come from the engine even when text is absent or misleading',async()=>{
  const {service}=relationService();
  const uses=[
    {site:loc(0,0),text:'buf = 1',role:'read'},
    {site:loc(1,0),text:'',role:'write'},
    {site:loc(2,0),text:'buf',role:'address'},
    {site:loc(3,0),text:'buf++'},
    {site:loc(4,0),text:'buf()',call:true,role:'read'},
  ];
  const roles=async isVariable=>(await service.getReferences({isVariable},()=>false,'references',{uses})).items.map(i=>i.role);
  assert.deepEqual(await roles(true),['read','write','address','reference','call']);
  assert.deepEqual(await roles(false),['reference','reference','reference','reference','call']);
});

test('clangd-only variable sites use one Norn lookup after deduplication, without mutating cached rows',async()=>{
  const s={...symbol(),isFunction:false,isVariable:true,key:'hub',definition:{uri:file,startLine:0,startCharacter:4}};
  const native={site:loc(1,0),text:'hub',role:'write'};
  const extra=[loc(2,0),loc(3,0,other)];
  const peer={uses:[native.site,...extra].map(site=>({site,clangd:'supplement',text:'hub++'}))};
  const calls=[];
  const {service}=relationService(20,true,{
    semantic:async()=>peer,
    async ask(method,params){
      if(method==='source-onsight/related') return [native];
      calls.push([method,params]);
      return ['address',null];
    },
  });
  const row=await service.supplementRelations(s,'references',()=>false);
  assert.deepEqual(calls,[['source-onsight/referenceRoles',{sites:extra}]]);
  const result=await service.getReferences(s,()=>false,'references',row);
  assert.deepEqual(result.items.map(r=>r.role),['write','address','reference']);
  assert(peer.uses.every(use=>use.role===undefined));
});

test('Norn and the semantic overlay share the selected build page without losing any original sites',async()=>{
  for (const sorted of [false,true]) for (const mode of ['references','callers']) {
    const {service,mergeRelations}=relationService(20,sorted);
    const row=sites=>mode==='references'?{uses:sites.map(site=>({site,text:''}))}:{entries:[fn('owner',0,sites)]};
    const page=Array.from({length:21},(_,i)=>loc(30-i,1));
    const display=source=>service.getReferences(symbol(),()=>false,mode,source);
    const lines=refs=>refs.map(r=>r.location.startLine);
    const old=lines((await display(row(page))).items);
    const current=row(page.concat([45,46].map(i=>({...loc(i,1),compileContext:'extra'}))));
    const saved=structuredClone(current);
    const off=await display(current);
    assert.equal(off.items.length,20);
    assert.equal(off.alternatives.length,2);
    assert(off.items.every(r=>!r.clangd));
    assert(old.every(i=>lines(off.items.concat(off.alternatives)).includes(i)));
    for(const n of [45,46])assert(lines(off.items).includes(n));
    const on=await display(mergeRelations(current,row([loc(45,1),loc(50,1)]),mode,20));
    assert.equal(on.items.length,20);
    assert.equal(on.items[0].clangd,'confirmed');
    const all=lines(on.items.concat(on.alternatives));
    assert.equal(new Set(all).size,23);
    assert(old.concat([45,46,50]).every(i=>all.includes(i)));
    assert.deepEqual(current,saved);
  }
});

test('header retry requires a unique exact body, ignores unsupported files and bounds speculative reads',async()=>{
  const {query,requests,retryInSource}=setup();
  const s=symbol(),bad={name:'hub',definitionRange:loc(3,4)},hit={name:'hub',definitionRange:loc(0,4)};
  const probes=[loc(7,3),loc(8,3),loc(9,3)];
  const lookups=[];
  let info,expired=false;
  query.atUse=site=>({...query,uri:other,position:site.range.start,stale:()=>expired,
    request:async m=>{lookups.push(m);return m.endsWith('/symbolInfo')?info:[loc(8,3,other)]}});
  const retry=()=>retryInSource(s,'references',query,config,probes);
  for (info of [[bad],[hit,bad],[{...hit,name:'wrong'}],[{...hit,definitionRange:loc(0,4,other)}],null]) {
    lookups.length=0;
    assert.deepEqual(await retry(),{});
    assert.deepEqual(lookups,['textDocument/symbolInfo','textDocument/symbolInfo']);
  }
  info=[hit];lookups.length=0;
  assert.equal((await retry()).uses.length,1);
  assert.deepEqual(lookups,['textDocument/symbolInfo','textDocument/references']);
  expired=true;
  assert.deepEqual(await retry(),{});
  assert.deepEqual(requests,[]);
});

test('late confirmations preserve the full semantic page and the native owner at the shared site',async()=>{
  for (const sorted of [false,true]) for (const mode of ['references','callers']) {
    const {service,mergeRelations}=relationService(20,sorted);
    const row=sites=>mode==='references'?{uses:sites.map(site=>({site,text:''}))}:{entries:[fn('owner',0,sites)]};
    const display=r=>service.getReferences(symbol(),()=>false,mode,r);
    const page=Array.from({length:21},(_,i)=>loc(i,1));
    const peer=row(Array.from({length:21},(_,i)=>loc(30+i,1)));
    const previous=await display(mergeRelations(row(page),peer,mode,20));
    const next=row(page.concat([50,35].map(i=>({...loc(i,1),compileContext:'extra'}))));
    const enriched=await display(mergeRelations(next,peer,mode,20));
    const positions=items=>items.map(ref=>ref.location.startLine).sort((a,b)=>a-b);
    assert.deepEqual(positions(enriched.items),positions(previous.items));
    assert.equal(enriched.items.find(ref=>ref.location.startLine===35).clangd,'confirmed');
    assert(positions(enriched.alternatives).includes(50));
    const hit=await display(mergeRelations(next,row([loc(50,1)]),mode,20));
    assert.equal(hit.items[0].clangd,'confirmed');
    assert.equal(hit.items[0].location.startLine,50);
  }
});

test('a compiled use at the limit+1 sentinel is promoted without adding a second page',async()=>{
  const {service}=relationService(20);
  const uses=Array.from({length:21},(_,i)=>({site:loc(i,1),text:''}));
  uses[20].site.compileContext='listed';
  const {items,original,alternatives}=await service.getReferences(symbol(),()=>false,'references',{uses});
  assert.equal(items.length,20);
  assert.equal(items[19].location.startLine,20);
  assert.equal(alternatives[0].location.startLine,19);
  assert.equal(original[19].location.startLine,19);
  assert(!original[19].alternative);
});

test('a semantic confirmation reveals a folded Norn site, restoration folds it again, and the budget protects the old page',async()=>{
  const {RelationBuilder}=load('relationBuilder',{'./core':core,'./internal':load('internal')});
  const location=line=>({uri:file,startLine:line,startCharacter:1,endLine:line,endCharacter:4});
  const make=(name,line)=>({key:name,name,isFunction:true,kindLabel:'function',definition:location(line),entry:{data:{name}}});
  const root=make('root',0),a=make('a',1),b=make('b',2);
  const hit=(caller,n)=>({caller,callerName:caller.name,location:location(n),role:'call'});
  const first=hit(a,7),second=hit(b,8);
  const service={getReferences:async(_s,_stale,_mode,row)=>row ? {
    items:[{...first,clangd:'confirmed'},second],
  } : {items:[second],alternatives:[{...first,alternative:true}],original:[first]}};
  for(const maxRelationNodes of [2,3]){
    const builder=new RelationBuilder(service,()=>({...config,maxRelationNodes}));
    const tree=await builder.build(root,'callers',1,()=>false);
    const find=()=>tree.right.find(n=>n.symbol===a);
    const native=find();
    assert.equal(!!native.sites[0].alternative,maxRelationNodes===3);
    await builder.supplement(tree,tree.root,'callers',{},()=>false);
    assert(!find().sites[0].alternative);
    assert(builder.restoreNative(tree));
    assert.equal(find(),native);
    assert.equal(!!find().sites[0].alternative,maxRelationNodes===3);
  }
});

test('full native pages plus the limit sentinel preserve exact native visibility and allow late hits in both modes',async()=>{
  for (const sorted of [false,true]) for (const mode of ['references','callers']) {
    const {service,mergeRelations}=relationService(20,sorted);
    const row=(sites,clangd)=>mode==='references'?{uses:sites.map(site=>({site,text:'',clangd}))}:
      {entries:[{...fn('owner',0,sites),clangd}]};
    const native=row(Array.from({length:21},(_,i)=>loc(30-i,1)));
    const before=structuredClone(native);
    const peer=row([loc(18,1),loc(50,1),loc(51,1),loc(51,1)],'supplement');
    const display=r=>service.getReferences(symbol(),()=>false,mode,r);
    const original=(await display(native)).items.map(r=>r.location.startLine);
    const {items,alternatives,truncated}=await display(mergeRelations(native,peer,mode,20));
    assert(truncated);
    assert.equal(items.length,20);
    assert.deepEqual(items.slice(0,3).map(r=>r.location.startLine),[18,50,51]);
    assert.equal(alternatives.length,2);
    const all=items.concat(alternatives).map(r=>r.location.startLine);
    assert(original.every(n=>all.includes(n)));
    assert.equal(new Set(all).size,22);
    assert.deepEqual(native,before);
  }
});

test('a competing overload is folded at the proven site only, keeping macros, pointers and other calls',async()=>{
  const {mergeRelations,service}=relationService();
  const use=loc(10,2),unrelated=loc(10,12);
  const a=fn('f',1,[use,unrelated]),b=fn('f',3,[use]);
  const otherName=fn('g',5,[use]);
  const native={entries:[a,b,otherName,{...a,through:'indirect'},{...a,viaMacro:'WRAP'},{...a,pointer:true}]};
  const previous=structuredClone(native);
  const merged=mergeRelations(native,{entries:[{...b,sites:[loc(10,2)]}]},'callees');
  const groups=await service.getCallees(symbol(),()=>false,merged);
  assert.deepEqual(groups.map(g=>g.sites.map(s=>!!s.alternative)),
    [[true,false],[false],[false],[false,false],[false,false],[false,false]]);
  assert.deepEqual(native,previous);
  assert.equal(mergeRelations(native,{entries:[a,b]},'callees'),native);
  const duplicate=id=>({...b,data:{...b.data,symbolId:id}});
  const ambiguous={entries:[a,duplicate('x'),duplicate('y')]};
  assert.equal(mergeRelations(ambiguous,{entries:[b]},'callees'),ambiguous);
});

test('a corrected incoming owner preserves the old binding and never hides other uses of that caller',async()=>{
  const {mergeRelations,service}=relationService();
  const a=fn('first',1,[loc(8,3),loc(10,2)]),b={...fn('second',7,[loc(8,3)]),clangd:'supplement'};
  const row=mergeRelations({entries:[a]},{entries:[b]},'callers',20);
  const {items,alternatives}=await service.getReferences(symbol(),()=>false,'callers',row);
  const hits=refs=>refs.map(r=>[r.callerName,r.location.startLine]);
  assert.deepEqual(hits(items),[['second',8],['first',10]]);
  assert.deepEqual(hits(alternatives),[['first',8]]);
  assert.equal(alternatives[0].caller.entry.data,a.data);
  assert.equal(a.sites.length,2);
});

test('ambiguous hierarchy anchors never select the first generated overload by spelling',async()=>{
  const {queryRelations,query,replies,requests}=setup();
  replies.prepareCallHierarchy=[hub,{...hub,data:'different'}];
  assert.deepEqual(await queryRelations(symbol(),'callees',query,config),{});
  assert.deepEqual(requests.map(r=>r[0]),['textDocument/prepareCallHierarchy']);
});

test('the overlay keeps native site indices across repeated updates and opt-out, including at the graph limit',async()=>{
  const {RelationBuilder}=load('relationBuilder',{'./core':core,'./internal':load('internal')});
  const location=line=>({uri:file,startLine:line,startCharacter:1,endLine:line,endCharacter:4});
  const make=(name,line)=>({key:name,name,isFunction:true,kindLabel:'function',definition:location(line),entry:{data:{name}}});
  const root=make('root',0),first=make('first',1),second=make('second',4);
  const ref=(caller,line)=>({caller,callerName:caller.name,location:location(line),role:'call'});
  const original=[ref(first,8),ref(first,9)];
  const service={getReferences:async(_s,_stale,_mode,row)=>row ? {
    items:[{...ref(second,8),clangd:'supplement'},ref(first,9)],
    alternatives:[{...ref(first,8),alternative:true}],
  } : {items:original}};
  for (const maxRelationNodes of [2,3]) {
    const builder=new RelationBuilder(service,()=>({...config,maxRelationNodes}));
    const tree=await builder.build(root,'callers',1,()=>false);
    const old=tree.right[0];
    for(let pass=0;pass<2;pass++) {
      await builder.supplement(tree,tree.root,'callers',{},()=>false);
      const same=tree.nodeMap.get(old.id);
      assert.equal(same.symbol,first);
      assert.deepEqual(same.sites.map(s=>s.location.startLine),[8,9]);
      assert.deepEqual(same.sites.map(s=>!!s.alternative),[maxRelationNodes===3,false]);
      assert.equal(tree.nodeMap.size,maxRelationNodes);
      assert.equal(old.sites[0].alternative,undefined);
    }
    assert(builder.restoreNative(tree));
    assert.equal(tree.nodeMap.size,2);
    assert.equal(tree.right[0],old);
    assert.equal(old.sites[0].alternative,undefined);
  }
});
