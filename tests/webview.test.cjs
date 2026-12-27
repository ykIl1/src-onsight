const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {transformSync} = require('esbuild');
const {contributes} = require('../package.json');
const read = file => readFileSync(require.resolve(file),'utf8');
const script = read('../media/webview.js');
const graphScript = read('../media/relationGraph.js');

function load(file, vscode, deps={}) {
  const mod = {};
  const {code} = transformSync(read(file), {loader:'ts',format:'cjs'});
  new Function('module','require',code)(mod, id => id === 'vscode' ? vscode : deps[id] ?? (id.startsWith('.') ? {} : require(id)));
  return mod.exports;
}

const {getWebviewHtml} = load('../src/webview.ts', {Uri:{joinPath:(...parts)=>parts.join('/')}});
const {shortcutLabels} = load('../src/shortcuts.ts',{});
const shortcuts = shortcutLabels(contributes.keybindings,'[]');

// Run the actual page script with the IDs from the extension's HTML.
class Element {
  classList = {toggle(){},remove(){}};
  style = {setProperty(){},removeProperty(){}};
  dataset = {};
  children = [];
  clientHeight = 280;
  offsetHeight = 0;
  scrollTop = 0;
  appendChild(child) { this.children.push(child); }
  scrollTo(x,y) { this.scrollTop=y; }
  addEventListener(type, listener) { this[type] = listener; }
  setAttribute(name, value) { this[name] = String(value); }
  getBoundingClientRect() { return {height:20}; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

function relationGraph() {
  const window = {requestAnimationFrame(){},cancelAnimationFrame(){}};
  const create = new Function('window', graphScript+'\nreturn createRelationGraph;')(window);
  const elements = new Map();
  const tile = {querySelector(selector) {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  }};
  const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
  const graph = create(tile,'tab',{escapeHtml:escape,escapeAttr:escape,closeNodeMenu(){}});
  return {graph,tree:tile.querySelector('.tree')};
}

test('Relation applies the character limit after 64, in every layout and on metadata-only changes',()=>{
  const setting = contributes.configuration.properties['source-onsight.relationMaxNameLength'];
  assert.equal(setting.default,64);
  assert.equal(setting.minimum,1);
  const full = 'f'.repeat(62)+'中😀';
  const node = (id,name) => ({id,name,role:'callee',kindLabel:'函数',children:[]});
  for (const layout of ['horizontal','vertical','outline']) {
    const {graph,tree} = relationGraph();
    const relation = {layout,treeId:1,mode:'both',depth:1,counts:{callers:1,callees:1},graph:{},
      root:node('root',full),declaration:node('decl',full+'D'),
      left:[node('left',full+'L')],right:[node('right','foo<&"')]};
    graph.update(relation);
    assert(tree.innerHTML.includes('>'+full+'</span>'));
    assert.equal(tree.innerHTML.split('>'+full+'…</span>').length-1,2);
    assert(tree.innerHTML.includes('title="'+full+'L"'));
    assert(tree.innerHTML.includes('foo&lt;&amp;&quot;'));
    graph.update({...relation,graph:{maxNameLength:3}});
    assert(tree.innerHTML.includes('>fff…</span>'));
    assert(tree.innerHTML.includes('>foo…</span>'));
    assert.equal(relation.left[0].name,full+'L');
    graph.update({...relation,graph:{maxNameLength:65}});
    assert(tree.innerHTML.includes('>'+full+'L</span>'));
  }
});

test('Relation avoids rebuilding nodes for line styles, hides collapsed subtrees and refreshes changed badges',()=>{
  const {graph,tree} = relationGraph();
  const root={id:'root',name:'root',kindLabel:'函数',role:'callee',children:[]};
  const leaf={...root,id:'leaf',name:'child'};
  const parent={...root,id:'parent',name:'parent',children:[leaf]};
  const view={treeId:1,nodeScope:1,layout:'horizontal',mode:'callees',root,graph:{},left:[],right:[parent]};
  graph.update(view);
  assert(tree.innerHTML.includes('>child</span>'));
  let renders=0, html=tree.innerHTML;
  Object.defineProperty(tree,'innerHTML',{get:()=>html,set:value=>{html=value;renders++;}});
  graph.update({...view,graph:{lineStyle:'curve',spacing:100}});
  assert.equal(renders,0);
  graph.collapseAll();
  assert(!tree.innerHTML.includes('>child</span>'));
  graph.update({...view,treeId:2,right:[{...parent,tags:['函数指针']}]});
  assert(tree.innerHTML.includes('函数指针'));
  assert(!tree.innerHTML.includes('>child</span>'));
  graph.menuAction({dataset:{menuExpand:'1'}},'parent');
  assert(tree.innerHTML.includes('>child</span>'));
  graph.collapseAll();
  graph.update({...view,treeId:3,nodeScope:2,right:[{...parent,name:'replacement'}]});
  assert(tree.innerHTML.includes('>replacement</span>'));
  assert(tree.innerHTML.includes('>child</span>'));
});

test('delayed Relation actions cannot target reused node IDs after a refresh',async()=>{
  const {SourceOnsightController}=load('../src/controller.ts',{});
  const controller=Object.create(SourceOnsightController.prototype);
  controller.tab={id:'a'};
  controller.state={relation:{treeId:2}};
  const opened=[];
  controller.openNode=async id=>opened.push(id);
  const click={type:'openNode',fromTab:'a',nodeId:'r0'};
  await controller.onWebviewMessage({...click,fromTree:1});
  assert.deepEqual(opened,[]);
  await controller.onWebviewMessage({...click,fromTree:2});
  assert.deepEqual(opened,['r0']);
});

test('one expansion shares its node budget and only publishes a complete, current result',async()=>{
  const {RelationBuilder}=load('../src/relationBuilder.ts',{},{
    './core':load('../src/core.ts',{}),'./internal':load('../src/internal.ts',{}),
  });
  const symbol=name=>({name,key:name,isFunction:true,kindLabel:'函数',
    definition:{uri:'file:///a.c',startLine:1},entry:{data:{name}}});
  const edges={root:['branch'],branch:['a','b'],a:['one','root'],b:['two']};
  let fail=false, reads=0, limit=20;
  const calls=[];
  const builder=new RelationBuilder({async getCallees(s) {
    calls.push(s.name);
    if (s.name==='b' && fail) throw Error('unavailable');
    return edges[s.name].map(name=>({symbol:symbol(name),count:1,sites:[]}));
  }},()=>{ reads++; return {maxRelationNodes:limit,excludedSymbols:[]}; });
  const tree=await builder.build(symbol('root'),'callees',2,()=>false);
  const branch=tree.right[0];
  assert.equal(tree.nodeMap.size,4);
  fail=true;
  await assert.rejects(builder.expandNode(tree,branch.id,2,()=>false),/unavailable/);
  assert.equal(tree.nodeMap.size,4);
  assert.equal(branch.children[0].children.length,0);
  fail=false;
  calls.length=0;
  await builder.expandNode(tree,branch.id,2,()=>calls.includes('a'));
  assert.deepEqual(calls,['a']);
  assert.equal(tree.nodeMap.size,4);
  calls.length=reads=0;
  await builder.expandNode(tree,branch.id,2,()=>false);
  assert.deepEqual(calls,['a','b']);
  assert.equal(reads,1);
  assert.equal(tree.nodeMap.size,7);
  assert.equal(tree.totalNodes,7);
  assert(branch.children[0].children[1].cycle);
  assert.equal(branch.children[1].children[0].parent,branch.children[1]);
  limit=5;
  const limited=await builder.build(symbol('root'),'callees',2,()=>false);
  await builder.expandNode(limited,limited.right[0].id,2,()=>false);
  assert.equal(limited.nodeMap.size,5);
  assert(limited.warnings.some(w=>w.includes('上限')));
});

function page(mode) {
  const html = getWebviewHtml({asWebviewUri:s=>s},'ext',mode);
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
  const document = new Element(), window = new Element(), media = new Element();
  document.getElementById = id => nodes.get(id);
  const buttons = [];
  for (const [,id,data,title] of html.matchAll(/<button [^>]*id="([^"]+)"[^>]*data-vscode-context='([^']+)' title="([^"]+)"/g)) {
    const button = nodes.get(id), badge = new Element();
    button.dataset.vscodeContext = data;
    button.title = title.replace('&#10;','\n');
    button.querySelector = name => name==='kbd' ? badge : null;
    buttons.push(button);
  }
  document.querySelectorAll = selector => selector==='.symbol-nav button' ? buttons : [];
  document.createElement = () => new Element();
  document.body = new Element();
  document.body.dataset.host = mode ?? 'both';
  document.body.dataset.floating = String(Boolean(mode));
  window.matchMedia = () => media;
  const sent = [];
  const api = {getState(){},setState(){},postMessage:m=>sent.push(m)};
  new Function('document','window','acquireVsCodeApi',script)(document,window,()=>api);
  assert.equal(sent.shift().type,'ready');
  return {html, sent, media, node:document.getElementById, receive:data=>window.message({data}),
    render:context=>window.message({data:{type:'state',state:{context},display:'context'}})};
}

test('bookmark shortcuts only override editor defaults in supported source files',()=>{
  const binding = id => contributes.keybindings.find(k=>k.command==='source-onsight.'+id);
  assert.equal(binding('addBookmark').key,'ctrl+m');
  assert.equal(binding('showBookmarks').key,'ctrl+n');
  assert.match(binding('showBookmarks').when,/editorTextFocus && resourceExtname/);
  assert.equal(binding('showBookmarks').when,binding('addBookmark').when);
});

test('one panel search per scope, matching shortcuts and commands in every window',async()=>{
  const title = contributes.menus['view/title'];
  assert(!title.some(item=>item.when.includes('contextRelation') && item.group.startsWith('navigation')));
  assert(title.some(item=>item.command==='source-onsight.findFileSymbol' && item.when.includes('fileSymbols')));
  const calls = [];
  const {SourceOnsightController} = load('../src/controller.ts',{commands:{executeCommand:id=>calls.push(id)}});
  const controller = Object.create(SourceOnsightController.prototype);
  controller.tab = {id:'new'};
  const {editShortcut} = load('../src/shortcuts.ts',{commands:{executeCommand:(...args)=>calls.push(args)}});
  assert(contributes.menus['webview/context'].some(m=>m.command==='source-onsight.editShortcut' &&
    m.when==='webviewSection == sourceOnsightShortcut'));
  editShortcut('notAnAction');
  assert.equal(calls.length,0);
  for (const mode of [undefined,'both','context','relation']) {
    const p = page(mode);
    p.receive({type:'state',display:mode,state:{shortcuts}});
    for (const [id, command, hint, label] of [
      ['symbol-search','search',/整个工程.*\n.*资源管理器 → Project Symbols/,'工程符号'],
      ['file-symbol-search','findFileSymbol',/当前文件.*\n.*资源管理器 → File Symbols/,'文件符号'],
      ['add-bookmark-button','addBookmark',/添加当前行书签/,'添加书签'],
      ['bookmarks-button','showBookmarks',/查看所有书签/,'查看书签'],
      ['highlight-button','toggleHighlight',/高亮.*取消.*F8.*\n清除全部高亮.*Alt\+Shift\+H/,'高亮'],
    ]) {
      const key = contributes.keybindings.find(k=>k.command==='source-onsight.'+command);
      const shortcut = process.platform==='darwin' ? key.mac ?? key.key : key.key;
      const buttons = [...p.html.matchAll(new RegExp(`<button [^>]*id="${id}"[^>]*title="([^"]+)"[^>]*>(.*?)</button>`, 'gs'))];
      assert.equal(buttons.length,1);
      const button=p.node(id);
      assert.match(button.title,hint);
      assert(button.title.toLowerCase().includes(shortcut));
      assert(buttons[0][2].includes(label));
      assert.equal(button.querySelector('kbd').textContent.toLowerCase(),shortcut);
      const menu=JSON.parse(button.dataset.vscodeContext);
      assert.equal(menu.webviewSection,'sourceOnsightShortcut');
      editShortcut(menu.sourceOnsightCommand);
      assert.deepEqual(calls.splice(0),[['workbench.action.openGlobalKeybindings','@command:source-onsight.'+command]]);
      button.click();
      await controller.onWebviewMessage({...p.sent.shift(),fromTab:'old'});
      assert.deepEqual(calls.splice(0),['source-onsight.'+command]);
    }
    assert.equal(p.sent.length,0);
  }
});

test('shortcut badges and hints follow JSONC changes, unbind, and reset without recreating the page',()=>{
  const changed=shortcutLabels(contributes.keybindings,`\uFEFF[
    // VS Code can put the removal after the new key.
    {"command":"source-onsight.showBookmarks","key":"alt+j"},
    {"command":"source-onsight.showBookmarks","key":"ctrl+k ctrl+j"},
    {"command":"-source-onsight.showBookmarks","key":"ctrl+n"},
    {"command":"-source-onsight.addBookmark","key":"ctrl+m"},
    {"command":"source-onsight.clearHighlights","key":"shift+f8"},
  ]`);
  assert.equal(shortcutLabels(contributes.keybindings,'[{"key":'),undefined);
  assert.equal(shortcutLabels(contributes.keybindings,'[]','darwin').search,'Cmd+Alt+T');
  for (const mode of [undefined,'both','context','relation']) {
    const p=page(mode);
    const send=keys=>p.receive({type:'state',display:mode,state:{shortcuts:keys}});
    const view=p.node('bookmarks-button'), add=p.node('add-bookmark-button'), highlight=p.node('highlight-button');
    send(shortcuts);
    send(changed);
    assert.equal(view.querySelector('kbd').textContent,'Ctrl+K Ctrl+J');
    assert.match(view.title,/Ctrl\+K Ctrl\+J/);
    assert(!view.title.includes('Ctrl+N'));
    assert.equal(add.querySelector('kbd').hidden,true);
    assert.match(add.title,/未绑定快捷键/);
    assert.match(highlight.title,/清除全部高亮：Shift\+F8/);
    send(shortcuts);
    assert.equal(view.querySelector('kbd').textContent,'Ctrl+N');
    assert.equal(add.querySelector('kbd').hidden,false);
    assert.match(highlight.title,/清除全部高亮：.*Alt\+Shift\+H/);
  }
});

test('highlight uses the source cursor in a floating window and toggles the same symbol off',()=>{
  const commands = {}, status = [];
  let disposed = 0;
  const api = {
    commands:{registerCommand:(id,fn)=>{commands[id]=fn;}},
    window:{visibleTextEditors:[],createTextEditorDecorationType:()=>({dispose(){disposed++;}}),
      setStatusBarMessage:s=>status.push(s),onDidChangeVisibleTextEditors(){},onDidChangeTextEditorVisibleRanges(){}},
    workspace:{onDidChangeTextDocument(){}},DecorationRangeBehavior:{},
  };
  const {registerHighlights} = load('../src/highlights.ts',api);
  const source = {selection:{isSingleLine:true,isEmpty:true,active:{}},
    document:{getWordRangeAtPosition:()=>({}),getText:()=>'counter'}};
  registerHighlights({subscriptions:[]},()=>source);
  const toggle = commands['source-onsight.toggleHighlight'];
  toggle();
  toggle();
  assert.equal(disposed,1);
  api.window.activeTextEditor = {selection:{isSingleLine:true,isEmpty:false},document:{getText:()=>'other'}};
  toggle();
  commands['source-onsight.clearHighlights']();
  assert.equal(disposed,2);
  assert.deepEqual(status,['已高亮：counter','已取消高亮：counter','已高亮：other','已清除所有符号高亮']);
});

test('floating search and rebuild select the same engine, active editor takes precedence',async()=>{
  const calls = [];
  const folders = ['first','second'].map(name=>({name,uri:{scheme:'file',toString:()=>`file:///${name}`}}));
  const window = {setStatusBarMessage(){},createQuickPick:()=>({
    onDidChangeValue(){},onDidAccept(){},onDidHide(){},show(){}
  })};
  const api = {window,Uri:{parse:s=>s},workspace:{workspaceFolders:folders,
    getWorkspaceFolder:uri=>folders.find(f=>uri.toString().startsWith(f.uri.toString()+'/'))}};
  const {SourceOnsightController} = load('../src/controller.ts',api);
  const {ProjectIndex} = load('../src/projectIndex.ts',api,{'vscode-languageclient/node':{}});
  const controller = Object.create(SourceOnsightController.prototype);
  const index = controller.projectIndex = Object.create(ProjectIndex.prototype);
  index.engines = new Map(folders.map(folder=>[folder.uri.toString(),{
    folder,ignores:()=>false,ask:async method=>{calls.push([folder.name,method]);return [];},
    sync:async (scope,force)=>calls.push([folder.name,'sync',force]),
  }]));
  index.indexStatus = {phase:'ready'};
  controller.panes = {context:true};
  controller.windows = {visible:true};
  controller.tab = {};
  controller.lastEditor = {document:{fileName:'main.c',uri:{scheme:'file',toString:()=>'file:///second/main.c'}},viewColumn:2};
  await controller.search();
  await controller.rebuildIndex();
  window.activeTextEditor = {document:{uri:'file:///first/main.c'}};
  await controller.search();
  await controller.rebuildIndex();
  window.activeTextEditor = undefined;
  controller.lastEditor.document.isClosed = true;
  await controller.search();
  assert.deepEqual(calls,[['second','si/search'],['second','sync',true],
    ['first','si/search'],['first','sync',true],['first','si/search']]);
});

test('both bookmark pickers jump back to the source column from a floating view',async()=>{
  const commands = {}, opened = [];
  let picker;
  const api = {
    commands:{registerCommand:(id,fn)=>{commands[id]=fn;},executeCommand(){}},
    Uri:{parse:s=>s,joinPath:()=>''}, Range:class {}, ThemeIcon:class {}, DecorationRangeBehavior:{},
    window:{visibleTextEditors:[],createTextEditorDecorationType(){},onDidChangeVisibleTextEditors(){},
      createQuickPick:()=>picker={
        selectedItems:[],activeItems:[],show(){},hide(){this.onHide();},dispose(){},
        onDidHide(fn){this.onHide=fn;},onDidAccept(fn){this.accept=fn;},onDidChangeValue(){},onDidTriggerItemButton(){},
      },
      showTextDocument:async(doc,opts)=>opened.push([doc.uri,opts.viewColumn]),
    },
    workspace:{asRelativePath:s=>s,openTextDocument:async uri=>({uri,lineCount:10}),
      onDidChangeTextDocument(){},onDidRenameFiles(){},onDidDeleteFiles(){}},
  };
  const {registerBookmarks} = load('../src/bookmarks.ts',api,{
    './bookmarkModel':load('../src/bookmarkModel.ts',api),'./core':{fileNameFromUri:s=>s},
  });
  const source = {document:{uri:'file:///main.c'},viewColumn:2,selection:{active:{line:3}}};
  registerBookmarks({subscriptions:[],workspaceState:{get:()=>[{uri:'file:///other.c',line:1}]}},()=>source);
  for (const key of ['addBookmark','showBookmarks']) {
    commands['source-onsight.'+key]();
    const adding=key==='addBookmark';
    assert.equal(picker.items.length,adding?2:1);
    if (adding) assert.deepEqual(picker.items[0].mark,{uri:'file:///main.c',line:3});
    picker.selectedItems=[picker.items.at(-1)];
    picker.accept();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(opened.shift(),['file:///other.c',2]);
  }
});

test('overlapping and independent floating windows advertise and perform the right docking action',async()=>{
  for (const other of ['both','relation']) {
    const pages = {};
    const api = {Uri:{joinPath:()=>''},window:{createWebviewPanel:type=>{
      const mode = type.split('.').pop();
      const p = pages[mode] = page(mode);
      return {visible:true,webview:{
        postMessage:async message=>{p.receive(message);return true;},
        onDidReceiveMessage:fn=>{p.send=fn;},
      },onDidChangeViewState(){},onDidDispose(){},dispose(){p.closed=true;}};
    }}};
    const {FloatingViews} = load('../src/floatingViews.ts',api,{'./webview':{getWebviewHtml:()=>''}});
    const windows = new FloatingViews('',()=>{},()=>{},async()=>{});
    windows.newWindowColumn = async()=>3;
    await windows.open(other);
    await windows.open('context');
    windows.showState({panes:{context:true,relation:true}});
    const p = pages.context, all = other==='both';
    assert.equal(p.node('dock-button').textContent,all?'全部停靠':'停靠');
    p.node('dock-button').click();
    p.send(p.sent.shift());
    assert(p.closed);
    assert.equal(Boolean(pages[other].closed),all);
    assert.equal(windows.dockLayout,all?'both':'context');
  }
});

test('engine switch follows its root, gates unavailable clangd and waits for host confirmation in every layout',()=>{
  for (const mode of [undefined,'both','context','relation']) {
    const p=page(mode), norn=p.node('engine-norn'), clangd=p.node('engine-clangd');
    assert.match(p.html,/aria-label="当前引擎"/);
    assert(p.html.indexOf('id="engine-clangd"') < p.html.indexOf('id="toolbar-extras"'));
    assert.match(p.html,/<button [^>]*id="engine-clangd"[^>]*disabled[^>]*>clangd<\/button>/);
    const send=engine=>p.receive({type:'state',display:mode,state:{engine}});
    const selected=shared=>{
      assert.equal(norn['aria-pressed'],String(!shared));
      assert.equal(clangd['aria-pressed'],String(shared));
    };
    const root='file:///first', second='file:///second', reason='官方 clangd 服务未就绪';
    const active={root,current:'norn',enabled:false,available:true};
    selected(false);
    assert.equal(clangd.disabled,true);
    clangd.click();
    norn.click();
    assert.equal(p.sent.length,0);
    for (const compact of [true,false]) {
      p.media.matches=compact;
      p.media.change();
      send({...active,available:false,reason});
      selected(false);
      assert.equal(clangd.disabled,true);
      assert.equal(clangd.title,reason);
      clangd.click();
      assert.equal(p.sent.length,0);
      send(active);
      assert.equal(clangd.disabled,false);
      assert.match(clangd.title,/Norn.*clangd/);
      clangd.click();
      selected(false);
      assert.deepEqual(p.sent.splice(0),[{fromTab:undefined,type:'setEngine',engine:'clangd',root}]);
      send({...active,enabled:true,current:'clangd'});
      selected(true);
      clangd.click();
      norn.click();
      assert.deepEqual(p.sent.splice(0),[{fromTab:undefined,type:'setEngine',engine:'norn',root}]);
      send({...active,root:second,enabled:true,available:false,reason});
      selected(false);
      assert.equal(clangd.disabled,true);
      clangd.click();
      norn.click();
      assert.deepEqual(p.sent.splice(0),[{fromTab:undefined,type:'setEngine',engine:'norn',root:second}]);
    }
  }
});

test('narrow layout moves the same controls into More and restores them on resize',()=>{
  const p = page('both');
  for (const compact of [true,false,true]) {
    p.media.matches = compact;
    p.media.change();
    assert.equal(p.node('toolbar-more').hidden,!compact);
    assert.equal(p.node('toolbar-extras').popover,compact?'auto':null);
    p.node('settings-button').click();
    assert.equal(p.sent.shift().type,'openSettings');
  }
});

test('Context colors access chains without changing methods, strings, comments or escaped code',()=>{
  for (const languageId of ['c','cpp']) {
    const p = page();
    const lines = [
      'int result = info->param[i].priority + values[i] . length;',
      'p -> run (true); path.string(); p->byte; // a->comment',
      '/* p->hidden',
      'x.fake */ const char *s = "<b>p->fake</b>";',
    ].map((text,line)=>({text,line}));
    p.render({languageId, lines, matches:[], availableViews:['definition'], activeView:'definition',
      symbolName:'result', startLine:0, endLine:3, targetStartLine:0, targetEndLine:0});
    const html = p.node('code-table').innerHTML;
    assert.deepEqual([...html.matchAll(/class="tok-field">(\w+)</g)].map(m=>m[1]),['param','priority','length','byte']);
    assert.match(html,/class="tok-type">int</);
    assert.match(html,/class="tok-function">run</);
    assert.match(html,/class="tok-function">string</);
    assert.match(html,/class="tok-constant">true</);
    assert.match(html,/&lt;b&gt;p-&gt;fake&lt;\/b&gt;/);
    assert.match(html,/class="symbol-hit">result</);
  }
});

test('trailing C++ return types are not member access',()=>{
  const p = page();
  const lines = ['auto f() -> int;', 'auto g = []() -> bool { return ptr->valid; };',
    'auto h() -> std::string;', 'auto get() -> Result;', 'auto x = getPtr()->field;']
    .map((text,line)=>({text,line}));
  p.render({languageId:'cpp', lines, matches:[], availableViews:['definition'], activeView:'definition',
    startLine:0, endLine:lines.length-1, targetStartLine:0, targetEndLine:0});
  const html = p.node('code-table').innerHTML;
  assert.deepEqual([...html.matchAll(/class="tok-field">(\w+)</g)].map(m=>m[1]),['valid','field']);
  for (const type of ['int','bool','std','Result']) assert(html.includes(`class="tok-type">${type}</`));
});
