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
  throw Error('View timed out '+ JSON.stringify({debug:data?.debug,err:data?.state.error,notice:data?.state.notice,status:data?.state.status,mode:data?.state.relation?.mode}));
}
async function show(file,line,col) {
  const uri=v.Uri.joinPath(v.workspace.workspaceFolders[0].uri,file);
  const editor=await v.window.showTextDocument(uri,{preview:false});
  editor.selection=new v.Selection(line-1,col-1,line-1,col-1);
  return editor;
}
async function suite(){
  const ext=v.extensions.getExtension('source-onsight-local.source-onsight');
  assert(ext);
  await ext.activate();
  log('activated '+ext.extensionPath);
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
  try {
    await relationConfig.update('relationMaxNameLength',5,v.ConfigurationTarget.Workspace);
    const locked=await until(d=>d.state.relation?.graph.maxNameLength===5);
    assert.equal(locked.state.relation.treeId,treeId);
    assert.equal(locked.state.relation.right[0].name,'uart_dma_init');
    assert(locked.state.relation.locked);
    await relationConfig.update('showLocations',true,v.ConfigurationTarget.Workspace);
    const locations=await until(d=>d.state.relation?.showLocations);
    assert.notEqual(locations.state.relation.treeId,treeId);
    assert.equal(locations.state.relation.nodeScope,nodeScope);
    assert.match(locations.state.relation.right[0].locationLabel,/scope\.c:27$/);
    assert.equal(locations.state.relation.graph.maxNameLength,5);
    assert(locations.state.relation.locked);
  } finally {
    await relationConfig.update('showLocations',undefined,v.ConfigurationTarget.Workspace);
    await relationConfig.update('relationMaxNameLength',undefined,v.ConfigurationTarget.Workspace);
  }
  await until(d=>d.state.relation?.graph.maxNameLength===64);
  log('Relation name length updates without replacing a locked tree OK');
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
