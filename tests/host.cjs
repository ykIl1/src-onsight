const v = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const log = s=>fs.appendFileSync(process.env.SOURCE_ONSIGHT_LOG, s+'\n');
const cmd = (k,...args) => v.commands.executeCommand('source-onsight.'+k,...args);
const wait = ms => new Promise(r=>setTimeout(r,ms));
const get = () => cmd('__getState');
async function until(f) {
  let data;
  for (let n=0;n<100;n++){
    data=await get();
    if(f(data)) return data;
    await wait(100);
  }
  throw Error('View timed out '+ JSON.stringify({debug:data?.debug,ctx:data?.state.context?.symbolName,rows:data?.state.relation?.right?.slice(0,2),verification:data?.state.verification,err:data?.state.error,notice:data?.state.notice,status:data?.state.status,mode:data?.state.relation?.mode}));
}
async function show(file,line,col) {
  const uri=v.Uri.joinPath(v.workspace.workspaceFolders[0].uri,file);
  const editor=await v.window.showTextDocument(uri,{preview:false});
  editor.selection=new v.Selection(line-1,col-1,line-1,col-1);
  return editor;
}
async function testIndexUpdates(){
  const root=v.workspace.workspaceFolders[0].uri.fsPath;
  const fixture=path.dirname(process.env.SOURCE_ONSIGHT_LOG);
  assert.match(path.basename(fixture),/^source-onsight-host-[a-f0-9]{32}$/);
  assert.equal(path.resolve(root).toLowerCase(),path.resolve(fixture,'sample').toLowerCase());
  const status=()=>cmd('__query','si/status',{});
  const waitFor=async (predicate,label)=>{
    for (let i=0;i<100;i++) {
      if (await predicate()) return;
      await wait(100);
    }
    assert.fail(label);
  };
  const has=async name=>(await cmd('__query','si/search',{query:name})).some(hit=>hit.name===name);
  assert(await has('switch_disabled'));
  assert(await has('board_before'));
  assert((await status()).extraInputs.some(u=>u.endsWith('/board.def')));
  // Each input independently has to cause reindexing, even without an
  // ordinary C/C++ file change or an explicit manual sync.
  fs.writeFileSync(path.join(root,'board.def'),'int board_after;\n');
  await waitFor(()=>has('board_after'),'included nonstandard header stayed stale');
  assert(!await has('board_before'));
  assert((await status()).includeNames.includes('later.def'));
  fs.writeFileSync(path.join(root,'later.def'),'int created_after_open;\n');
  await waitFor(()=>has('created_after_open'),'generated header creation stayed stale');
  fs.writeFileSync(path.join(root,'compile_flags.txt'),'-DSWITCH_BUILD=1\n');
  await waitFor(()=>has('switch_enabled'),'compiler flags stayed stale');
  assert(!await has('switch_disabled'));
  log('Native manifest, nonstandard headers and compiler configuration watcher OK');

  const editor=await show('probe.cpp',9,26);
  await until(d=>!d.state.loading && d.debug?.name==='init' && d.debug.definition.startLine===6);
  const uri=editor.document.uri.toString();
  const change=async qualifier=>{
    const before=editor.document.lineAt(8).text;
    const colon=before.indexOf('::init');
    const start=before.lastIndexOf(' ',colon)+1;
    assert(['net','io'].includes(before.slice(start,colon)));
    assert(await editor.edit(b=>b.replace(new v.Range(8,start,8,colon),qualifier)));
    const col=editor.document.lineAt(8).text.indexOf('::init')+3;
    editor.selection=new v.Selection(8,col,8,col);
  };
  const check=async (expected,locked)=>{
    const line=expected==='io'?7:6;
    await until(d=>!d.state.loading && d.state.context?.targetStartLine===line &&
      d.debug?.definition.startLine===(locked??line) && d.debug.name==='init');
    const defs=await cmd('__query','textDocument/definition',{textDocument:{uri},position:editor.selection.active});
    assert.deepEqual(defs.map(d=>d.range.start.line),[line]);
    const now=await status();
    const doc=Object.entries(now.versions).find(([key])=>v.Uri.parse(key).toString()===uri);
    assert.equal(doc?.[1],editor.document.version);
    return now.generation;
  };
  let generation=(await status()).generation;
  for (const name of ['io','net','io']) {
    await change(name);
    const next=await check(name);
    assert(next>generation);
    generation=next;
  }
  await cmd('toggleRelationLock');
  await change('net');
  await check('net',7);
  await cmd('toggleRelationLock');
  await change('io');
  await change('net');
  await change('io');
  await check('io');
  await v.commands.executeCommand('workbench.action.files.revert');
  assert(!editor.document.isDirty && editor.document.lineAt(8).text.includes('net::init()'));
  if (editor.document.getText(editor.document.getWordRangeAtPosition(editor.selection.active))!=='init') {
    // Revert may put the caret at EOF if it replaced the whole document.
    editor.selection=new v.Selection(8,25,8,25);
  }
  await check('net');
  log('Dirty document versions, automatic cursor rebinding, pinned relation and rapid edits OK');

  const provider=await show('provider.c',1,6);
  const caller={textDocument:{uri:v.Uri.joinPath(v.workspace.workspaceFolders[0].uri,'client.c').toString()},
    position:{line:0,character:32}};
  // Ask in another file immediately. The changed target has no time to pass
  // the normal edit debounce, and no caller selection event can help here.
  assert(await provider.edit(b=>b.insert(new v.Position(0,0),'\n'.repeat(9))));
  const defs=await cmd('__query','textDocument/definition',caller);
  assert.deepEqual(defs.map(row=>row.range.start),[{line:9,character:4}]);
  await v.commands.executeCommand('workbench.action.files.revert');
  const client=await show('client.c',1,6);
  const rename={textDocument:{uri:provider.document.uri.toString()},position:{line:0,character:5},newName:'moved'};
  assert(await cmd('__query','textDocument/rename',rename));
  assert(await client.edit(b=>b.insert(new v.Position(1,0),'int another(void) { return other_target(); }\n')));
  assert.equal(await cmd('__query','textDocument/rename',rename),null);
  await v.commands.executeCommand('workbench.action.files.revert');
  log('Cross-file navigation flushes changes and rename rejects stale edits OK');

  await show('batch.c',4,8);
  await until(d=>!d.state.loading && d.debug?.name==='tree_root');
  await cmd('relationCallees');
  await cmd('increaseDepth');
  const out=await until(d=>!d.state.loading && d.debug?.mode==='callees' && d.debug.depth===2);
  assert.deepEqual(out.state.relation.right.map(n=>[n.name,n.children[0].name]).sort(),[['branch_a','leaf'],['branch_b','leaf']]);
  await show('batch.c',1,7);
  await cmd('refresh');
  const incoming=await until(d=>!d.state.loading && d.debug?.name==='leaf' && d.debug.mode==='references');
  assert.deepEqual(incoming.state.relation.right.map(n=>[n.name,n.children[0].name]).sort(),[['branch_a','tree_root'],['branch_b','tree_root']]);
  await cmd('decreaseDepth');
  log('Multi-level relation batches for callees and references OK');

  // A watcher update goes through the real language client, not a command.
  // Fast machines may finish before either the animation or our first poll.
  const base=(await until(d=>d.state.indexStatus?.phase==='ready')).state.indexStatus;
  const batch=path.join(root,'activity.c');
  const large=Array.from({length:40000},(_,i)=>`int activity_${i}(int x){return x+${i};}\n`).join('');
  fs.writeFileSync(batch,large,{flag:'wx'});
  let seen=false;
  try {
    await until(({state:{indexStatus:s}})=>{
      assert(['ready','updating'].includes(s.phase),JSON.stringify(s));
      if (s.phase==='updating') {
        seen=true;
        assert.equal(s.updateFiles,1);
        assert.equal(s.current,base.current);
        assert.equal(s.percent,base.percent);
      }
      return s.phase==='ready' && s.current===base.current+1;
    });
    const before=(await status()).generation;
    await Promise.all([cmd('rebuildIndex'),cmd('rebuildIndex')]);
    assert.equal((await status()).generation,before+1,'overlapping rebuild commands must share one build');
    await until(d=>d.state.indexStatus.phase==='ready' && d.state.indexStatus.current===base.current+1);
  } finally {
    fs.unlinkSync(batch);
  }
  await until(d=>d.state.indexStatus.phase==='ready' && d.state.indexStatus.current===base.current);
  log('Watcher activity, coverage and single-flight rebuild OK (animation observed: '+seen+')');
}
async function testClangd(){
  const config=v.workspace.getConfiguration('source-onsight.clangd');
  const status=async()=>(await cmd('__query','si/status',{})).clangd;
  assert.equal((await status()).enabled,false);
  assert.equal((await status()).checked,0);
  assert.equal(config.get('path'),undefined);
  const official=v.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd');
  const sharing=!!process.env.SOURCE_ONSIGHT_TEST_CLANGD;
  assert.equal(!!official,sharing,'Unexpected extensions in the isolated host');
  const editor=await show('batch.c',2,30);
  const target={textDocument:{uri:editor.document.uri.toString()},position:{line:1,character:29}};
  const ask=async(method,opts={})=>cmd('__query',method,{...target,...opts});
  const api=official && await official.activate();
  const client=()=>api?.getApi(1).languageClient;
  await cmd('focusContext');
  const root=v.workspace.getWorkspaceFolder(editor.document.uri).uri.toString();
  const ready=(await until(d=>d.webviewReady && d.state.verification?.root===root &&
    d.state.verification.available===sharing)).state.verification;
  assert.equal(ready.enabled,false);
  const initial=client();
  if (sharing) { assert(initial?.isRunning(),'Official clangd client did not start'); }
  try {
    await cmd('__setVerification',true,root+'/stale');
    assert.equal((await status()).enabled,false,'stale root changed configuration');
    if (!sharing) {
      await cmd('__setVerification',true,root);
      assert.equal((await status()).enabled,false,'unavailable service enabled by stale click');
      assert(ready.reason);
      assert.equal((await ask('source-onsight/resolve'))[0].name,'leaf');
      assert(await ask('textDocument/prepareRename'));
      assert(await ask('textDocument/rename',{newName:'renamed_leaf'}));
      log('Unavailable option blocked, Norn navigation and rename work independently');
      return;
    }
    const setting=()=>v.workspace.getConfiguration('source-onsight.clangd',editor.document.uri).get('enabled');
    await cmd('__confirmClangd',false);
    await cmd('__setVerification',true,root);
    assert.equal(setting(),false,'panel ignored cancellation');
    await cmd('__confirmClangd',true);
    await cmd('__setVerification',true,root);
    await until(d=>d.state.verification?.enabled && d.state.verification.available);
    assert.equal(setting(),true);
    const before=await status();
    assert(before.enabled);
    const resolved=await ask('source-onsight/resolve');
    assert.equal(resolved[0].name,'leaf');
    assert.deepEqual((await ask('textDocument/definition')).map(row=>row.range.start.line),[0]);
    const refs=await ask('textDocument/references',{context:{includeDeclaration:false}});
    assert.deepEqual(refs.map(row=>row.range.start.line).sort(),[1,2]);
    assert(await ask('textDocument/prepareRename'));
    const edit=await ask('textDocument/rename',{newName:'renamed_leaf'});
    assert.equal(Object.values(edit?.changes??{}).flat().length,3,JSON.stringify({edit,clangd:await status()}));
    assert(await editor.edit(b=>b.insert(new v.Position(0,0),'// 😀\n')));
    target.position.line++;
    const moved=await ask('source-onsight/resolve');
    assert.equal(moved[0].name,'leaf');
    assert.equal(moved[0]?.range.start.line,1);
    const after=await status();
    assert(after.checked>=before.checked+2 && !after.failed,JSON.stringify(after));
    assert.equal(client(),initial);
    log('Shared clangd definitions, references, rename verification and unsaved document OK '+JSON.stringify(after));
    await cmd('focusRelation');
    await show('semantic.cpp',8,5);
    await cmd('refresh');
    await until(d=>d.debug?.name==='start_clock' && d.debug.definition.startLine===7);
    await cmd('relationCallers');
    await until(d=>d.debug?.mode==='callers' && d.state.relation?.right.some(n=>n.name==='read_clock'));
    await cmd('refresh');
    await wait(600);
    const checked=await get();
    assert.equal(checked.debug.definition.startLine,7);
    assert(checked.state.relation.right.some(n=>n.name==='read_clock'));
    log('Implementation stays selected and keeps its native caller after clangd settles');
    const sem=await show('semantic.cpp',3,1);
    const col=sem.document.lineAt(2).text.indexOf('+');
    sem.selection=new v.Selection(2,col,2,col);
    const at={textDocument:{uri:sem.document.uri.toString()},position:{line:2,character:col}};
    assert.deepEqual(await cmd('__query','source-onsight/resolve',at),[]);
    await cmd('refresh');
    const supplemented=await until(d=>d.debug?.name==='operator+' && d.state.relation?.right.some(n=>n.tags?.includes('clangd 补充')));
    assert.equal(supplemented.debug.definition.startLine,1);
    assert.equal(supplemented.state.context?.targetStartLine,1);
    await cmd('relationCallers');
    await until(d=>d.debug?.mode==='callers' && d.state.relation?.right.some(n=>n.name==='measure' && n.tags?.includes('clangd 补充')));
    await cmd('relationCallees');
    await until(d=>d.debug?.mode==='callees' && d.state.relation?.right.some(n=>n.name==='adjust' && n.tags?.includes('clangd 补充')));
    log('Shared clangd filled missing operator definition, references, incoming and outgoing calls');
    await cmd('showFileSymbols');
    let symbols=[];
    for (let n=0;n<50;n++) {
      symbols=await cmd('__symbolRows',['函数']);
      if (symbols.some(s=>s.text==='read_board' && s.loc?.range.start.line===4 && s.description?.includes('clangd'))) { break; }
      await wait(100);
    }
    assert(symbols.some(s=>s.text==='read_board' && s.loc?.range.start.line===4 && s.description?.includes('clangd')),JSON.stringify(symbols));
    log('Macro-generated file symbol filled by shared documentSymbol');
    await cmd('focusContext');
    await v.commands.executeCommand('clangd.shutdown');
    await until(d=>!d.state.verification?.enabled && !d.state.verification?.available && !setting() &&
      d.debug?.name!=='operator+' && d.state.context?.symbolName!=='operator+');
    assert.equal((await status()).enabled,false);
    await v.commands.executeCommand('clangd.restart');
    await until(d=>!d.state.verification?.enabled && d.state.verification?.available);
    const replacement=client();
    assert(replacement && replacement!==initial && replacement.isRunning());
    assert.equal((await status()).enabled,false,'restart must require explicit opt-in');
    await show('batch.c',3,30);
    await cmd('__confirmClangd',true);
    await config.update('enabled',true,v.ConfigurationTarget.Workspace);
    await until(d=>d.state.verification?.enabled && setting());
    await config.update('enabled',false,v.ConfigurationTarget.Workspace);
    await until(d=>!d.state.verification?.enabled && !setting());
    assert.equal((await status()).enabled,false);
    await cmd('__confirmClangd',true);
    await cmd('__setVerification',true,root);
    await until(d=>d.state.verification?.enabled && setting());
    await cmd('__setVerification',false,root);
    await until(d=>d.state.verification && !d.state.verification.enabled && d.state.verification.available);
    assert.equal(setting(),false);
    assert.equal((await status()).enabled,false);
    assert.equal((await ask('source-onsight/resolve'))[0]?.clangd,undefined);
    assert.equal(client(),replacement);
    assert(replacement.isRunning());
    log('Explicit re-enable after restart, enable-only confirmation, direct disable and service ownership OK');
  } finally {
    await config.update('enabled',undefined,v.ConfigurationTarget.Workspace);
    if (editor.document.isDirty) { await v.commands.executeCommand('workbench.action.files.revert'); }
  }
}
async function suite(){
  const ext=v.extensions.getExtension('source-onsight-local.source-onsight');
  assert(ext);
  await ext.activate();
  log('activated '+ext.extensionPath);
  // Other providers alter the global hover and navigation tests. Run
  // shared-client checks in their own profile, using Norn's direct requests.
  if (process.env.SOURCE_ONSIGHT_TEST_CLANGD) {
    await testClangd();
    log('PASS');
    return;
  }
  const ed=await show('scope.c',9,12);
  const stats=await cmd('__query','si/status',{});
  log('engine '+JSON.stringify(stats));
  assert(stats.files>=5);
  const hits=await cmd('__query','si/search',{query:'udi'});
  assert(hits.some(h=>h.name==='uart_dma_init'));
  const rows=await cmd('__symbolRows',['函数','nested']);
  assert.deepEqual(rows.map(r=>r.text),['x','x']);
  assert.match(rows[0].description,/参数/);
  assert.match(rows[1].description,/局部/);
  const uses=await cmd('__symbolRows',['函数','nested','x']);
  assert.deepEqual(uses.map(u=>u.loc.range.start.line),[3,8]);
  const listing=await cmd('__query','si/symbols',{offset:0,limit:3,order:'kind'});
  assert.equal(listing.items.length,3);
  assert(listing.total>3);
  await cmd('showProjectSymbols');
  await cmd('showFileSymbols');
  log('Project Symbols + File Symbols, parameters, nested locals and uses OK');
  const defs=await v.commands.executeCommand('vscode.executeDefinitionProvider',ed.document.uri,ed.selection.active);
  assert(defs.some(d=>(d.range??d.targetRange).start.line===2));
  log('Norn fuzzy symbols and F12 OK');
  const back=ed.selection;
  const fn=await show('scope.c',27,9);
  const hovers=()=>v.commands.executeCommand('vscode.executeHoverProvider',fn.document.uri,fn.selection.active);
  const hoverConfig=v.workspace.getConfiguration('source-onsight',fn.document.uri);
  assert.equal(hoverConfig.get('hover'),false);
  assert.equal((await hovers()).length,0,'hover must be disabled by default');
  try {
    await hoverConfig.update('hover',true,v.ConfigurationTarget.Workspace);
    assert((await hovers()).length>0,'enabled hover missing');
  } finally {
    await hoverConfig.update('hover',undefined,v.ConfigurationTarget.Workspace);
  }
  assert.equal((await hovers()).length,0,'hover still shown after reset');
  log('Hover disabled by default and toggles live OK');
  await v.window.showTextDocument(ed.document,{selection:back});
  await cmd('open');
  let r=await until(d=>d.debug?.name==='x' && d.state.context && !d.state.loading);
  await until(d=>d.webviewReady);
  log('webview loaded');
  assert.equal(r.debug.definition.startLine,2);
  assert.equal(r.state.context.targetStartLine,2);
  assert.equal(r.state.relation.right[0].name,'nested');
  assert.deepEqual(r.state.relation.right[0].sites.map(s=>s.line),[4,9]);
  assert.deepEqual(r.state.relation.right[0].sites.map(s=>s.role),['read','read']);
  assert.equal(r.state.relation.right[0].readCount,2);
  log('scope + context + reference sites OK');
  await show('boot.s',1,3);
  await cmd('refresh');
  await until(d=>d.debug?.name==='start_here'&&!d.state.loading);
  await cmd('relationBoth');
  r=await until(d=>d.debug?.mode==='both'&&!d.state.loading);
  assert.deepEqual(r.state.relation.right.map(n=>n.name),['uart_dma_init']);
  await cmd('toggleRelationLock');
  const relationConfig=v.workspace.getConfiguration('source-onsight');
  const treeId=r.state.relation.treeId;
  const nodeScope=r.state.relation.nodeScope;
  assert.equal(typeof nodeScope,'number');
  assert.equal(r.state.relation.graph.maxNameLength,64);
  assert.equal(r.state.relation.graph.spacing,20);
  assert.equal(r.state.relation.graph.shadow,false);
  assert.equal(r.state.relation.graph.showNodeIcons,false);
  assert.equal(r.state.relation.graph.showReadWrite,false);
  assert.equal(r.state.relation.graph.showReadWriteCounts,false);
  assert.equal(r.state.relation.graph.showNodeFileNames,false);
  assert.equal(r.state.relation.graph.alwaysShowCallLines,false);
  assert.equal(r.state.relation.root.locationLabel,'boot.s');
  assert.equal(r.state.relation.right[0].locationLabel,'scope.c');
  assert.equal(r.state.relation.right[0].sites[0].fileName,'boot.s');
  assert.equal(r.state.autoHideToolbar,false);
  try {
    for (const [command,enabled] of [['enableToolbarAutoHide',true],['pinToolbar',false]]) {
      await cmd(command);
      const updated=await until(d=>d.state.autoHideToolbar===enabled);
      assert.equal(v.workspace.getConfiguration('source-onsight').get('autoHideToolbar'),enabled);
      assert.equal(updated.state.relation.treeId,treeId);
      assert(updated.state.relation.locked);
    }
  } finally {
    await relationConfig.update('autoHideToolbar',undefined,v.ConfigurationTarget.Global);
  }
  log('Toolbar pin commands update the dock without replacing a locked tree OK');
  try {
    await relationConfig.update('relationMaxNameLength',5,v.ConfigurationTarget.Workspace);
    const locked=await until(d=>d.state.relation?.graph.maxNameLength===5);
    assert.equal(locked.state.relation.treeId,treeId);
    assert.equal(locked.state.relation.right[0].name,'uart_dma_init');
    assert(locked.state.relation.locked);
    // Exercise settings changed outside the node menu. Wait for the paired
    // write as well as the published graph, even on a locked tab.
    const changeDisplay=async (setting,value,{lines,labels,counts})=>{
      await relationConfig.update(setting,value,v.ConfigurationTarget.Global);
      const updated=await until(d=>{
        const prefs=v.workspace.getConfiguration('source-onsight');
        const graph=d.state.relation?.graph;
        return graph?.alwaysShowCallLines===lines && graph.showReadWrite===labels && graph.showReadWriteCounts===counts &&
          prefs.get('alwaysShowCallLines')===lines && prefs.get('showReadWrite')===labels && prefs.get('showReadWriteCounts')===counts;
      });
      assert.equal(updated.state.relation.treeId,treeId);
      assert(updated.state.relation.locked);
      assert.equal(updated.state.relation.graph.showNodeFileNames,false);
      assert.equal(updated.state.relation.right[0].sites[0].fileName,'boot.s');
    };
    await changeDisplay('showReadWrite',true,{lines:true,labels:true,counts:false});
    await changeDisplay('showReadWriteCounts',true,{lines:true,labels:true,counts:true});
    await changeDisplay('alwaysShowCallLines',false,{lines:false,labels:false,counts:true});
    await changeDisplay('alwaysShowCallLines',true,{lines:true,labels:false,counts:true});
    await changeDisplay('showReadWrite',true,{lines:true,labels:true,counts:true});
    await changeDisplay('showReadWrite',false,{lines:true,labels:false,counts:true});
    await relationConfig.update('showNodeFileNames',true,v.ConfigurationTarget.Global);
    const files=await until(d=>d.state.relation?.graph.showNodeFileNames);
    assert.equal(files.state.relation.treeId,treeId);
    assert(files.state.relation.graph.showReadWriteCounts && files.state.relation.locked);
    await relationConfig.update('showNodeIcons',true,v.ConfigurationTarget.Global);
    const icons=await until(d=>d.state.relation?.graph.showNodeIcons);
    assert.equal(icons.state.relation.treeId,treeId);
    assert(icons.state.relation.locked && icons.state.relation.graph.showReadWriteCounts);
    assert.equal(icons.state.relation.graph.showNodeFileNames,true);
    await relationConfig.update('showLocations',true,v.ConfigurationTarget.Workspace);
    const locations=await until(d=>d.state.relation?.showLocations);
    assert.notEqual(locations.state.relation.treeId,treeId);
    assert.equal(locations.state.relation.nodeScope,nodeScope);
    assert.match(locations.state.relation.right[0].locationLabel,/scope\.c:27$/);
    assert.equal(locations.state.relation.graph.showNodeIcons,true);
    assert.equal(locations.state.relation.graph.showNodeFileNames,true);
    assert.equal(locations.state.relation.graph.alwaysShowCallLines,true);
    assert.equal(locations.state.relation.graph.showReadWrite,false);
    assert.equal(locations.state.relation.graph.showReadWriteCounts,true);
    assert.equal(locations.state.relation.graph.maxNameLength,5);
    assert(locations.state.relation.locked);
  } finally {
    await relationConfig.update('showNodeIcons',undefined,v.ConfigurationTarget.Global);
    await relationConfig.update('showReadWrite',undefined,v.ConfigurationTarget.Global);
    await relationConfig.update('showReadWriteCounts',undefined,v.ConfigurationTarget.Global);
    await relationConfig.update('showNodeFileNames',undefined,v.ConfigurationTarget.Global);
    await relationConfig.update('alwaysShowCallLines',undefined,v.ConfigurationTarget.Global);
    await relationConfig.update('showLocations',undefined,v.ConfigurationTarget.Workspace);
    await relationConfig.update('relationMaxNameLength',undefined,v.ConfigurationTarget.Workspace);
  }
  await until(d=>d.state.relation?.graph.maxNameLength===64 && d.state.relation.graph.showNodeIcons===false &&
    d.state.relation.graph.showReadWrite===false && d.state.relation.graph.showReadWriteCounts===false &&
    d.state.relation.graph.showNodeFileNames===false && d.state.relation.graph.alwaysShowCallLines===false);
  log('Relation display options update without replacing a locked tree OK');
  await show('scope.c',27,9);
  await wait(800);
  assert.equal((await get()).debug.name,'start_here');
  await cmd('toggleRelationLock');
  await cmd('refresh');
  await until(d=>d.debug?.name==='uart_dma_init'&&!d.state.loading);
  await cmd('relationCallers');
  r=await until(d=>d.debug?.mode==='callers'&&!d.state.loading);
  const caller=r.state.relation.right.find(n=>n.name==='start_here');
  assert(caller && caller.sites[0].line===2);
  await cmd('__previewNode',caller.id,0);
  r=await until(d=>d.state.context?.targetStartLine===1);
  assert.equal(r.state.context.fileName,'boot.s');
  await cmd('newRelationWindow');
  await cmd('splitRelationColumns');
  await until(d=>d.state.relation?.tabs.length>=2 && d.state.arrangement==='columns');
  await cmd('singleRelation');
  await cmd('closeRelationWindow');
  log('assembly ↔ C, preview, lock and split tabs OK');
  await show('a.c',30,8);
  await cmd('refresh');
  await until(d=>d.debug?.name==='via_table'&&!d.state.loading);
  await cmd('relationCallees');
  r=await until(d=>d.debug?.mode==='callees'&&!d.state.loading);
  assert(r.state.relation.right.some(n=>n.name==='hit' && n.tags.some(t=>t.includes('run'))));
  log('callback chain OK');
  await show('a.c',25,10);
  await cmd('refresh');
  await until(d=>d.debug?.name==='via_macro'&&!d.state.loading);
  await cmd('relationCallees');
  r=await until(d=>d.debug?.mode==='callees'&&!d.state.loading);
  assert(r.state.relation.right.some(n=>n.name==='hit' && n.tags.some(t=>t.includes('ROUTE'))));
  await show('a.c',28,9);
  await cmd('refresh');
  r=await until(d=>d.debug?.name==='Ops'&&!d.state.loading);
  assert(r.state.relation.right.some(n=>n.name==='run'));
  await show('a.c',29,19);
  await cmd('refresh');
  await until(d=>d.debug?.name==='driver'&&!d.state.loading);
  await cmd('relationMemberAccess');
  r=await until(d=>d.debug?.mode==='memberAccess'&&!d.state.loading);
  assert(r.state.relation.right.some(n=>n.name==='run'));
  log('macro, struct members and member uses OK');
  await cmd('toggleHighlight');
  await cmd('clearHighlights');
  await cmd('toggleBookmark');
  await cmd('showBookmarks');
  const list=await cmd('__bookmarkPicker');
  assert.equal(list.adding,false);
  assert.equal(list.items.length,1);
  await v.commands.executeCommand('workbench.action.closeQuickOpen');
  await cmd('addBookmark');
  const add=await cmd('__bookmarkPicker');
  assert.equal(add.adding,true);
  assert.deepEqual(add.items.slice(1),list.items);
  await v.commands.executeCommand('workbench.action.closeQuickOpen');
  await cmd('toggleBookmark');
  log('highlights + distinct add and list bookmark pickers OK');
  const mem=await show('scope.c',1,1);
  const marker='in_memory_only';
  const dirty=async()=> (await cmd('__query','si/search',{query:marker})).some(e=>e.name===marker);
  await mem.edit(edit=>edit.insert(new v.Position(0,0),'int in_memory_only(void) { return 1; }\n'));
  await wait(1100);
  assert(mem.document.isDirty,'fixture must be dirty');
  assert(await dirty(),'live edit absent from symbol search');
  // Exercise the settings event across the real extension host and LSP,
  // including a file that re-enters the index while still unsaved.
  const config=v.workspace.getConfiguration('source-onsight.index',mem.document.uri);
  const setSuffixes=value=>config.update('excludeFileSuffixes',value,v.ConfigurationTarget.Workspace);
  const waitForMarker=async expected=>{
    for(let i=0;i<80;i++){
      if(await dirty()===expected) return;
      await wait(100);
    }
    assert.fail('Expected dirty symbol to be '+(expected?'restored':'excluded'));
  };
  try {
    await setSuffixes(['*.C']);
    await waitForMarker(false);
    assert.deepEqual(await cmd('__symbolRows'),[]);
    await setSuffixes([]);
    await waitForMarker(true);
    assert(mem.document.isDirty);
    log('Workspace suffix changes, exclusion and live dirty-buffer restoration OK');
  } finally {
    await setSuffixes(undefined);
  }
  await v.commands.executeCommand('workbench.action.files.revert');
  await wait(1100);
  assert(!await dirty(),'reverted edit still visible');
  await cmd('rebuildIndex');
  assert(!await dirty());
  log('Unsaved edit, discard and manual rebuild OK');
  await testIndexUpdates();
  await testClangd();
  // Only write the disposable --user-data-dir created by host.ps1.
  const fixture=path.dirname(process.env.SOURCE_ONSIGHT_LOG);
  assert.match(path.basename(fixture),/^source-onsight-host-[a-f0-9]{32}$/);
  const keys=path.join(fixture,'user','User','keybindings.json');
  assert.equal((await get()).state.shortcuts.showBookmarks,'Ctrl+N');
  fs.writeFileSync(keys,'[{"key":"ctrl+k ctrl+j","command":"source-onsight.showBookmarks"}]',{flag:'wx'});
  try {
    await until(d=>d.state.shortcuts?.showBookmarks==='Ctrl+K Ctrl+J');
    fs.writeFileSync(keys,'[{"key":"ctrl+n","command":"-source-onsight.showBookmarks"}]');
    await until(d=>d.state.shortcuts?.showBookmarks==='');
  } finally {
    fs.unlinkSync(keys);
  }
  await until(d=>d.state.shortcuts?.showBookmarks==='Ctrl+N');
  const before=v.window.tabGroups.activeTabGroup.activeTab;
  await cmd('editShortcut',{webview:'source-onsight.contextRelation',sourceOnsightCommand:'showBookmarks'});
  await until(()=>v.window.tabGroups.activeTabGroup.activeTab!==before);
  log('Shortcut change, unbind, reset and native keybindings editor OK');
  log('PASS');
}
exports.run=async()=>{try{await suite()}catch(e){log(e.stack);throw e}};
