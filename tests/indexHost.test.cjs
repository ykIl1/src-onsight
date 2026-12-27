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
const parse=s=>({fsPath:s.slice(7),toString:()=>s});
const doc={uri:parse(uri),fileName:'a.cpp',version:1};
const api={
  Uri:{parse},
  workspace:{getConfiguration:()=>({get:key=>key==='enabled'}),isTrusted:true,textDocuments:[doc]},
};
const lib={'vscode-languageclient/node':{ResponseError:Error}};
const {ClangdVerifier,verifyLocations,agreeEdits}=load('clangd',api,lib);
const location=(n,id,decl=false)=>({
  uri,range:{start:{line:1,character:n},end:{line:1,character:n+3}},
  data:{symbolId:id},declaration:decl,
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

test('clangd only narrows agreeing definitions, preserves companion declarations and all project references',()=>{
  const first=location(1,'a'), second=location(5,'b'), other=location(9,'c'), decl=location(10,'b',true);
  const hits=[first,second,decl];
  const verified=verifyLocations(hits,[second],false);
  assert.deepEqual(verified.rows.map(r=>r.data.symbolId),['b','b']);
  assert.equal(verified.rows[0].clangd,'confirmed');
  const mismatch=verifyLocations(hits,[other],false);
  assert(mismatch.disagreement);
  assert.equal(mismatch.rows.length,hits.length);
  assert(mismatch.rows.every(r=>r.clangd==='different'));
  const refs=verifyLocations(hits,[second,other],true);
  assert.deepEqual(refs.rows,[second,first,decl]);
  assert(refs.disagreement);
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

test('a delayed rename cannot outlive an editor or disk change, untrusted workspaces never start the peer',async()=>{
  const params={textDocument:{uri},position:location(1).range.start};
  const edit={changes:{[uri]:[{range:location(1).range,newText:'renamed'}]}};
  const run=async(request,native=async()=>edit)=>{
    const verifier=new ClangdVerifier({}, {appendLine(){}},()=>true);
    verifier.peer={request};
    return verifier.verify('textDocument/rename',params,native);
  };
  assert.equal(await run(async()=>edit),edit);
  assert.equal(await run(async()=>{doc.version++;return edit;}),null);
  let calls=0;
  assert.equal(await run(async()=>edit,async()=>++calls===1?edit:null),null);
  assert.equal(calls,2);
  api.workspace.isTrusted=false;
  try {
    assert.equal(await run(()=>assert.fail('unexpected clangd request')),edit);
  } finally { api.workspace.isTrusted=true; }
});

test('clangd rename guards clean dependencies and newly dirty files through the final native check',async()=>{
  const params={textDocument:{uri},position:location(1).range.start};
  const otherUri='file:///src/b.cpp';
  const edits=[{range:location(1).range,newText:'renamed'}];
  const edit={changes:{[uri]:edits,[otherUri]:edits}};
  const run=async(duringPeer,duringRecheck)=>{
    const other={uri:parse(otherUri),fileName:'b.cpp',version:1,isDirty:false};
    const docs=[doc,other];
    const localApi={...api,workspace:{...api.workspace,textDocuments:docs}};
    const {ClangdVerifier}=load('clangd',localApi,lib);
    const verifier=new ClangdVerifier({}, {appendLine(){}},u=>u.fsPath.startsWith('/src/'));
    let mirrored, calls=0;
    verifier.peer={async request(_method,_params,documents){
      mirrored=documents.map(d=>d.uri.toString());
      duringPeer?.(other,docs);
      return edit;
    }};
    const result=await verifier.verify('textDocument/rename',params,async()=>{
      if (++calls===2) { duringRecheck?.(other); }
      return edit;
    });
    assert.deepEqual(mirrored,[uri]);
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
