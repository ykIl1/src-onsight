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
  classList = new class extends Set {
    contains(name) { return this.has(name); }
    remove(name) { this.delete(name); }
    toggle(name,on=!this.has(name)) { if(on) this.add(name); else this.delete(name); return on; }
  }();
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

function relationTile() {
  const elements = new Map();
  const tile = new Element();
  tile.querySelector = selector => {
    if (!elements.has(selector)) elements.set(selector, new Element());
    return elements.get(selector);
  };
  return tile;
}

function relationGraph() {
  let scheduled;
  const window = {requestAnimationFrame(draw){scheduled=draw;},cancelAnimationFrame(){}};
  const create = new Function('window', graphScript+'\nreturn createRelationGraph;')(window);
  const tile = relationTile();
  const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
  const graph = create(tile,'tab',{escapeHtml:escape,escapeAttr:escape,closeNodeMenu(){}});
  return {graph,tree:tile.querySelector('.tree'),alternatives:tile.querySelector('.relation-alternatives'),draw:()=>scheduled()};
}

test('call graphs transpose the same branches, preserving site links without role labels',()=>{
  const fn=(id,role,...children)=>({id,name:id,role,kindLabel:'函数',isFunction:true,children,
    sites:[{line:18,role:role==='reference'?'reference':'call'}]});
  const base={isFunction:true,root:fn('root','definition'),left:[],graph:{},treeId:1};
  for (const mode of ['both','callers','callees','references']) {
    const {graph,tree}=relationGraph();
    const caller=mode==='references'?'reference':'caller';
    const incoming=[fn('B',caller,fn('A',caller))];
    const outgoing=[fn('D','callee',fn('E','callee'))];
    const view={...base,mode,left:mode==='both'?incoming:[],
      right:mode==='callers'||mode==='references'?incoming:outgoing};
    graph.update({...view,layout:'horizontal'});
    const html=tree.innerHTML;
    assert.match(html,/data-site-index="0".*?>18</);
    assert.doesNotMatch(html,/node-site-role|>调用者?<|>被调用<|>引用</);
    if (mode!=='callees') {
      assert.match(html,/data-parent-id="root" data-side="before".*?data-parent-id="B" data-side="before".*?data-node-id="A".*?data-node-id="root"/);
    }
    if (mode==='both'||mode==='callees') {
      assert.match(html,/data-node-id="root".*?data-parent-id="root" data-side="after".*?data-parent-id="D" data-side="after".*?data-node-id="E"/);
    }
    graph.update({...view,layout:'vertical'});
    assert.equal(tree.innerHTML,html);
    assert.equal(tree.className,'tree vertical-layout');
    graph.collapseAll();
    graph.update({...view,layout:'horizontal'});
    assert.doesNotMatch(tree.innerHTML,/data-node-id="[AE]"/);
  }
});

test('redrawing a card reveals its focused site within the scrollable list',()=>{
  const {graph,tree}=relationGraph();
  const root={id:'root',name:'main',role:'definition',kindLabel:'函数',children:[]};
  const fn={...root,id:'r0',name:'write',role:'callee',sites:Array.from({length:20},(_,i)=>({line:i+1,role:'call'}))};
  const view={root,left:[],right:[fn],treeId:1,layout:'vertical',graph:{}};
  graph.update(view);
  const card=new Element(), oldButton=new Element(), newButton=new Element(), list=new Element();
  card.dataset.nodeId='r0';
  oldButton.dataset.siteIndex='19';
  oldButton.closest=selector=>selector==='button'?oldButton:card;
  list.scrollHeight=400;
  list.clientHeight=50;
  list.getBoundingClientRect=()=>({top:80,bottom:130});
  newButton.getBoundingClientRect=()=>({top:460,bottom:480});
  newButton.closest=selector=>selector==='.node-card .node-sites'?list:null;
  let focused;
  newButton.focus=options=>{focused=options;};
  tree.querySelector=selector=>selector===':focus'?oldButton:
    selector==='[data-node-id="r0"] [data-site-index="19"]'?newButton:null;
  graph.update({...view,graph:{showNodeFileNames:false}});
  assert.deepEqual(focused,{preventScroll:true});
  assert.equal(list.scrollTop,350);
});

test('resizing a tile follows a visible root or focus, but not a node scrolled out of view',()=>{
  const {graph,tree,draw}=relationGraph(), tile=graph.tile;
  const scroll=tile.querySelector('.graph-scroll');
  tile.getClientRects=()=>[{}];
  scroll.clientWidth=900;
  scroll.clientHeight=360;
  scroll.scrollTo=(x,y)=>{
    scroll.scrollLeft=Math.max(0,Math.min(800-scroll.clientWidth,x));
    scroll.scrollTop=Math.max(0,y);
  };
  scroll.getBoundingClientRect=()=>({left:0,top:0,right:scroll.clientWidth,bottom:scroll.clientHeight});
  tile.querySelector('.graph-stage').getBoundingClientRect=()=>
    ({left:-scroll.scrollLeft,top:-scroll.scrollTop,width:800,height:6000});
  const card=(nodeId,x,y)=>{
    const el=new Element();
    el.dataset.nodeId=nodeId;
    el.closest=selector=>selector==='[data-node-id]'?el:null;
    el.focus=()=>{};
    el.getBoundingClientRect=()=>{
      const left=x-scroll.scrollLeft,top=y-scroll.scrollTop;
      return {left,top,width:160,height:60,right:left+160,bottom:top+60};
    };
    return el;
  };
  let root=card('root',600,3000), focused;
  tree.querySelector=selector=>selector==='.root-card'?root:
    selector===':focus'||selector==='[data-node-id="branch"]'?focused:null;
  graph.update(sampleRelation());
  draw();
  scroll.clientWidth=450; // Reopen Context without requesting another tree.
  draw();
  assert(root.getBoundingClientRect().right<=450);
  root=card('root',600,2600); // Shorter lists move the center of the graph.
  scroll.clientHeight=220;
  draw();
  assert.equal(root.getBoundingClientRect().top,80);
  focused=card('branch',0,2600);
  scroll.scrollLeft=0;
  tree.focusin();
  focused=card('branch',0,3800);
  scroll.clientHeight=360;
  draw();
  assert.equal(focused.getBoundingClientRect().top,150);
  scroll.scrollTo(0,0);
  scroll.scroll();
  scroll.clientHeight=220;
  draw();
  assert.equal(scroll.scrollTop,0);
  assert.equal(scroll.scrollLeft,0);
});

test('all line styles point from caller to callee in both graph layouts',()=>{
  const {graph,tree,draw}=relationGraph(), tile=graph.tile;
  const svg=tile.querySelector('.connectors'), scroll=tile.querySelector('.graph-scroll');
  const card=(left,top)=>{
    const el=new Element();
    el.getBoundingClientRect=()=>({left,top,width:20,height:20,right:left+20,bottom:top+20});
    return el;
  };
  const branch=(side,child)=>({dataset:{parentId:'root',side},children:[child]});
  tile.getClientRects=()=>[{}];
  tile.querySelector('.graph-stage').getBoundingClientRect=()=>({left:20,top:40,width:300,height:300});
  scroll.clientWidth=scroll.clientHeight=80;
  tree.querySelector=selector=>selector==='.root-card'?card(120,140):null;
  for (const layout of ['horizontal','vertical']) {
    const vertical=layout==='vertical';
    const before=vertical?card(120,90):card(70,140);
    const after=vertical?card(120,190):card(170,140);
    const decl=card(170,190);
    decl.classList.add('declaration-card');
    tree.querySelectorAll=()=>[branch('before',before),branch('after',after),branch('after',decl)];
    const view={...sampleRelation(),mode:'both',layout};
    for (const lineStyle of ['direct','curve','elbow']) {
      graph.update({...view,graph:{lineStyle}});
      draw();
      const paths=[...svg.innerHTML.matchAll(/<path d="([^"]+)" marker-end=/g)].map(m=>m[1]);
      assert.equal(paths.length,2);
      assert.match(svg.innerHTML,/stroke-dasharray=/);
      const endpoints=path=>{
        const coordinates=path.match(/[\d.]+/g).map(Number);
        const end=path.includes(' C ')&&!vertical?-2:-1;
        return [coordinates[vertical?1:0],coordinates.at(end)];
      };
      assert.deepEqual(paths.map(endpoints),[[70,100],[120,150]]);
      assert.equal(scroll.scrollTop,70);
    }
    graph.update({...view,graph:{arrows:false}});
    draw();
    assert.doesNotMatch(svg.innerHTML,/marker-end/);
    assert.equal(svg.innerHTML.match(/<circle /g).length,2);
  }
});

test('Relation labels node files separately from cross-file navigation in all three layouts',async()=>{
  const {SourceOnsightController}=load('../src/controller.ts',{}, {'./core':load('../src/core.ts',{})});
  const controller=Object.create(SourceOnsightController.prototype);
  const location=(file,startLine)=>({uri:'file:///src/'+encodeURIComponent(file),startLine});
  const host=(id,file)=>({id,name:id,role:'callee',kindLabel:'函数',openLocation:location(file,26),children:[],sites:[]});
  const target=host('child','scope.c');
  target.sites=[{location:location('boot<&".s',1),role:'call'},{location:location('scope.c',30),role:'call'}];
  const project=node=>controller.toNodeView(node,false);
  const child=project(target);
  assert.equal(child.locationLabel,'scope.c');
  assert.equal(child.sites[1].fileName,undefined);
  assert.equal(controller.toNodeView(target,true).locationLabel,'scope.c:27');
  controller.tab={tree:{nodeMap:new Map([[target.id,target]])}};
  const opened=[];
  controller.openLocation=async location=>opened.push(location);
  await controller.openNode(target.id);
  await controller.openNode(target.id,1);
  assert.deepEqual(opened,target.sites.map(site=>site.location));
  const {graph,tree}=relationGraph();
  for (const layout of ['horizontal','vertical','outline']) {
    const view={layout,treeId:1,mode:'both',counts:{callers:1,callees:1},graph:{},showLocations:false,
      root:project(host('root','main.c')),declaration:project(host('decl','main.h')),
      left:[project(host('caller','other.c'))],right:[child]};
    graph.update(view);
    const html=tree.innerHTML;
    assert.equal(html.match(/class="node-location"/g).length,4);
    for (const file of ['main.c','main.h','other.c','scope.c']) assert(html.includes('>'+file+'</span>'));
    assert.match(html,/data-site-index="0".*?>boot&lt;&amp;&quot;\.s<.*?>2<.*?data-site-index="1".*?>Line<.*?>31<.*?>scope\.c</);
    assert.doesNotMatch(html,/×2|count-badge/);
    graph.update({...view,graph:{showNodeFileNames:false}});
    assert.doesNotMatch(tree.innerHTML,/node-location|scope\.c|main\.[ch]|other\.c/);
    assert.match(tree.innerHTML,/data-site-index="0".*?>boot&lt;&amp;&quot;\.s<.*?>2</);
    graph.update({...view,graph:{showNodeFileNames:true}});
    assert.equal(tree.innerHTML,html);
  }
});

test('file name visibility preserves line numbers, read/write totals and collapsed branches',()=>{
  const {graph,tree}=relationGraph();
  const node=id=>({id,name:id,kindLabel:'函数',role:'reference',locationLabel:id+'.c:27',children:[]});
  const view={treeId:1,layout:'horizontal',mode:'references',showLocations:true,root:node('root'),left:[],
    right:[{...node('fn'),readCount:1,sites:[{line:27,role:'read'}],children:[node('nested')]}]};
  graph.update({...view,graph:{showReadWriteCounts:true}});
  graph.collapseAll();
  for (const showNodeFileNames of [false,true]) {
    graph.update({...view,graph:{showReadWriteCounts:true,showNodeFileNames}});
    assert.equal(tree.innerHTML.includes('fn.c:27'),showNodeFileNames);
    assert.match(tree.innerHTML,/>读1</);
    assert.doesNotMatch(tree.innerHTML,/nested/);
  }
});

test('read/write totals follow visible sites and can change without a new tree or losing collapsed branches',()=>{
  const {graph,tree,alternatives}=relationGraph();
  const node=(id)=>({id,name:id,kindLabel:'函数',role:'reference',children:[]});
  const sites=Array.from({length:11},(_,i)=>({line:i+10,role:i===0?'write':'read'}));
  sites.push({line:50,role:'write',alternative:true});
  const parent={...node('fn'),sites,count:12,readCount:10,writeCount:2,children:[node('nested')]};
  const view={treeId:1,mode:'references',root:node('root'),left:[],right:[parent],graph:{}};
  for (const layout of ['horizontal','vertical','outline']) {
    graph.update({...view,layout});
    assert.doesNotMatch(tree.innerHTML,/×|count-badge/);
    assert.match(tree.innerHTML,/>写<.*?>读</);
    graph.collapseAll();
    graph.update({...view,layout,graph:{showReadWriteCounts:true}});
    assert.match(tree.innerHTML,/>读10<.*?>写1</);
    assert.doesNotMatch(tree.innerHTML,/×|nested|Norn 候选/);
    alternatives.click();
    assert.match(tree.innerHTML,/>读10<.*?>写2</);
    assert.match(tree.innerHTML,/data-site-index="11"/);
    alternatives.click();
    graph.update({...view,layout,graph:{showReadWriteCounts:false}});
    assert.doesNotMatch(tree.innerHTML,/×|count-badge|nested/);
    assert.match(tree.innerHTML,/>写<.*?>读</);
  }
});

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
  nodes.get('relation-tile').content = {firstElementChild:{cloneNode:relationTile}};
  window.requestAnimationFrame = window.cancelAnimationFrame = ()=>{};
  window.matchMedia = () => media;
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;
  const sent = [];
  const api = {getState(){},setState(){},postMessage:m=>sent.push(m)};
  new Function('document','window','acquireVsCodeApi',graphScript+'\n'+script)(document,window,()=>api);
  assert.equal(sent.shift().type,'ready');
  return {html, sent, media, document, window, node:document.getElementById, receive:data=>window.message({data}),
    render:context=>window.message({data:{type:'state',state:{context},display:'context'}})};
}

test('pane headers contain the view controls and Relation tabs follow the graph',()=>{
  const {html}=page();
  function position(attribute) {
    const i=html.indexOf(attribute);
    assert(i>=0,attribute);
    return i;
  }
  const id=name=>position(`id="${name}"`);
  assert.doesNotMatch(html,/pane-kicker|id="relation-(title|kind-badge)"/);
  assert(id('context-title')<id('kind-badge') && id('kind-badge')<id('context-file'));
  for (const [pane,controls] of [
    ['context',['context-views','view-definition','view-declaration','view-type']],
    ['relation',['relation-mode','depth-minus','depth-plus','relation-counts','expand-all-button','collapse-all-button']],
  ]) {
    const tools=id(pane+'-tools'), close=position(`data-close-pane="${pane}"`);
    for (const control of controls) assert(tools<id(control) && id(control)<close,control);
    assert(close<id(pane+'-body'));
  }
  const footer=id('relation-footer'), end=html.indexOf('</footer>',footer);
  assert(id('relation-grid')<footer && footer<id('relation-tabs'));
  assert(!html.includes('id="relation-summary"'));
  for (const control of ['relation-tab-list','new-relation-tab','maximize-relation']) {
    assert(id('relation-tabs')<id(control) && id(control)<end,control);
  }
  const hint=position('class="footer-hint"');
  assert(id('relation-tabs')<hint && hint<end);
  for (const layout of ['single','columns','rows']) {
    assert(id('relation-tabs')<position(`data-arrange="${layout}"`));
  }
});

test('Context hides the single view and updates selection as available views change',()=>{
  const p=page(), group=p.node('context-views'), type=p.node('type-name');
  const context={languageId:'c',lines:[{line:0,text:'T x;'}],matches:[],kindLabel:'变量',
    availableViews:['definition'],activeView:'definition',startLine:0,endLine:0,targetStartLine:0,targetEndLine:0};
  p.render(context);
  assert.equal(group.hidden,true);
  const views=['definition','declaration','type'];
  for (const [index,activeView] of views.entries()) {
    p.render({...context,activeView,availableViews:views,typeName:'T'});
    assert.equal(group.hidden,false);
    assert.equal(type.hidden,false);
    assert.match(type.textContent,/T/);
    for (const view of views) {
      const button=p.node('view-'+view);
      assert.equal(button.hidden,false);
      assert.equal(button.classList.has('is-active'),view===activeView);
      assert.equal(button['aria-pressed'],String(view===activeView));
    }
    const next=views[(index+1)%views.length];
    p.node('view-'+next).click();
    assert.deepEqual(p.sent.shift(),{fromTab:undefined,type:'setContextView',view:next});
  }
  p.render({...context,availableViews:['definition','declaration']});
  assert.equal(group.hidden,false);
  assert.equal(p.node('view-type').hidden,true);
  assert.equal(type.hidden,true);
  p.render(context);
  assert.equal(group.hidden,true);
});

test('database activity preserves coverage in every panel and yields to real rebuild progress',()=>{
  for(const mode of [undefined,'both','context','relation']) {
    const p=page(mode), button=p.node('index-button'), label=p.node('index-percent');
    const fill=p.node('index-fill');
    fill.appendChild(new Element());
    fill.appendChild(new Element());
    const status={current:9,total:10,percent:90,skipped:1,failed:0,pending:0};
    const show=(phase,extra={})=>p.receive({type:'indexStatus',status:{...status,phase,...extra}});
    show('partial');
    assert.equal(button.disabled,false);
    show('updating');
    assert.equal(button['aria-busy'],'true');
    assert.equal(button.disabled,true);
    assert.match(button.title,/正在增量更新.*\n正在检查工程文件变化/);
    show('updating',{updateFiles:3});
    assert.match(button.title,/本批涉及 3 个文件\n上次索引覆盖 9\/10（90%）/);
    assert.equal(button['aria-label'],button.title);
    assert.doesNotMatch(button.title,/点击重建/);
    assert.equal(label.textContent,'90%');
    assert.deepEqual(fill.children.map(s=>s.offset),['90%','90%']);
    show('building',{current:3,percent:30,pending:7,skipped:0});
    assert.equal(button['aria-busy'],'true');
    assert.match(button.title,/重建进度 3\/10/);
    assert.doesNotMatch(button.title,/增量|本批/);
    assert.equal(label.textContent,'30%');
    assert.deepEqual(fill.children.map(s=>s.offset),['30%','30%']);
    show('ready',{current:10,percent:100,skipped:0});
    assert.equal(button['aria-busy'],'false');
    assert.equal(button.disabled,false);
    assert.equal(label.textContent,'100%');
    assert.match(button.title,/点击重建/);
  }
});

test('bookmark shortcuts only override editor defaults in supported source files',()=>{
  const binding = id => contributes.keybindings.find(k=>k.command==='source-onsight.'+id);
  assert.equal(binding('addBookmark').key,'ctrl+m');
  assert.equal(binding('showBookmarks').key,'ctrl+n');
  assert.match(binding('showBookmarks').when,/editorTextFocus && resourceExtname/);
  assert.equal(binding('showBookmarks').when,binding('addBookmark').when);
});

test('only one pin action appears beside the native panel menu, with auto-hide off by default',()=>{
  const key='source-onsight.autoHideToolbar';
  const setting=contributes.configuration.properties[key];
  assert.equal(setting.default,false);
  assert.equal(setting.scope,'application');
  const actions=contributes.menus['view/title'].filter(item=>
    item.when.includes('contextRelation') && item.group.startsWith('navigation'));
  assert.deepEqual(actions.map(item=>[item.command,item.when]),[
    ['source-onsight.enableToolbarAutoHide',`view == source-onsight.contextRelation && !config.${key}`],
    ['source-onsight.pinToolbar',`view == source-onsight.contextRelation && config.${key}`],
  ]);
  for (const item of actions) {
    assert(contributes.commands.find(c=>c.command===item.command).icon);
    assert.equal(contributes.menus.commandPalette.find(c=>c.command===item.command).when,item.when.split(' && ')[1]);
  }
});

test('toolbar waits for edge hover, bridges panes and cancels pending timers on pin or close',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const context={languageId:'c',lines:[{line:0,text:'int x;'}],matches:[],
    availableViews:['definition'],activeView:'definition',startLine:0,endLine:0,targetStartLine:0,targetEndLine:0};
  for (const mode of [undefined,'both','context']) {
    const p=page(mode), classes=p.node('app').classList;
    const send=(autoHideToolbar,display='both')=>p.receive({type:'state',display,state:{context,autoHideToolbar}});
    const open=()=>classes.has('toolbar-open');
    const edge=p.node('toolbar-edge'), left=p.node('context-tools'), right=p.node('relation-tools');
    p.receive({type:'state',state:{autoHideToolbar:true}});
    assert(!classes.has('auto-hide'));
    send(false);
    assert(!classes.has('auto-hide'));
    send(true);
    assert.equal(classes.has('auto-hide'),!mode);
    edge.pointerenter({});
    edge.pointerleave();
    t.mock.timers.tick(300);
    assert(!open());
    edge.pointerenter({buttons:1});
    t.mock.timers.tick(300);
    assert(!open());
    edge.pointerenter({});
    t.mock.timers.tick(150);
    assert.equal(open(),!mode);
    if (mode) { continue; }
    edge.pointerleave();
    left.pointerenter({});
    left.pointerleave();
    t.mock.timers.tick(100);
    right.pointerenter({});
    send(true);
    t.mock.timers.tick(300);
    assert(open());
    let blurred=false;
    p.document.activeElement={closest:()=>right,blur:()=>{blurred=true;}};
    p.window.getComputedStyle=()=>({pointerEvents:'none'});
    right.pointerleave();
    t.mock.timers.tick(300);
    assert(!open());
    assert(blurred,'a hidden mouse-focused button must not react to the next key');
    blurred=false;
    p.window.getComputedStyle=()=>({pointerEvents:'auto'});
    right.pointerenter({});
    assert(!open(),'keyboard reveal under a stationary pointer must not latch the overlay');
    right.pointermove();
    assert(open());
    right.pointerleave();
    t.mock.timers.tick(300);
    assert(!blurred,'keyboard focus and open menus stay interactive');
    right.pointermove();
    const tileButton={closest:()=>null,matches:selector=>selector===':focus-visible'};
    p.document.activeElement=tileButton;
    p.node('toolbar-extras').matches=()=>false;
    p.node('app').focusin({target:tileButton});
    assert(!open(),'Tab into a split graph must reveal the focused tile button');
    edge.pointerenter({});
    send(false);
    send(true,'context');
    t.mock.timers.tick(300);
    assert(classes.has('auto-hide') && !open());
    send(true,'none');
    assert(!classes.has('auto-hide'));
    assert.equal(p.sent.length,0);
  }
});

function sampleRelation() {
  return {activeTabId:'a',tabs:[{id:'a',name:'x',modeLabel:'引用',active:true}],
    rootName:'x',root:{id:'root',name:'x',kindLabel:'变量'},treeId:1,layout:'horizontal',graph:{},
    mode:'references',availableModes:[{value:'references',label:'引用'}],depth:1,maxDepth:3,
    counts:{references:0},totalNodes:1,left:[],right:[]};
}

test('a single click opens roots, nodes and exact sites only while Context is closed',()=>{
  for (const layout of ['horizontal','vertical','outline']) {
    const p=page('relation');
    const relation={...sampleRelation(),layout,right:[
      {id:'r0',name:'foo',role:'reference',kindLabel:'函数',expandable:true,children:[],
        sites:[{line:7,role:'read'},{line:9,role:'write'}]},
    ]};
    const show=context=>p.receive({type:'state',display:'relation',state:{relation,panes:{context,relation:true}}});
    show(false);
    assert.match(p.node('relation-hint').textContent,/单击跳转/);
    const tree=p.node('relation-grid').children[0].querySelector('.tree');
    const card=new Element();
    const click=(id,part,detail=1)=>{
      card.dataset.nodeId=id;
      const target={dataset:{siteNodeId:id,siteIndex:'1',chevronId:id},closest:selector=>
        selector==='[data-node-id]'?card:selector===part?target:null};
      tree[detail===3?'dblclick':'click']({target,detail,preventDefault(){},stopPropagation(){}});
    };
    const site='[data-site-node-id]', toggle='[data-chevron-id]';
    const action=(nodeId,type='openNode')=>({nodeId,type,fromTab:'a',fromTree:relation.treeId});
    click('root');
    click('r0');
    for (const detail of [1,2,3]) click('r0',site,detail);
    click('r0',toggle);
    assert.deepEqual(p.sent.splice(0),[action('root'),action('r0'),{...action('r0'),siteIndex:1},
      {...action('r0','requestExpand'),levels:1}]);
    // Same graph ID. A detached Context still receives previews.
    show(true);
    assert.match(p.node('relation-hint').textContent,/双击跳转/);
    click('root');
    click('r0');
    click('r0',site);
    click('r0',site,3);
    click('r0',toggle,3);
    assert.deepEqual(p.sent.splice(0),[action('r0','previewNode'),
      {...action('r0','previewNode'),siteIndex:1},{...action('r0'),siteIndex:1}]);
    show(false);
    click('r0');
    assert.deepEqual(p.sent.splice(0),[action('r0')]);
  }
});

test('all Relation copies follow Context availability when maximizing and detaching panes',()=>{
  const {FloatingViews}=load('../src/floatingViews.ts',{});
  for (const panels of [[],['both'],['relation'],['context'],['both','context'],['both','relation'],['context','relation']]) {
    const windows=new FloatingViews('',()=>{},()=>{},async()=>{});
    const pages=[];
    const webview=display=>{
      const p=page(display);
      if (display==='both'||display==='relation') { pages.push(p); }
      return {postMessage:async message=>{p.receive(message);return true;}};
    };
    for (const display of panels) { windows.panels.set(display,{visible:true,webview:webview(display)}); }
    const dock=webview(windows.dockLayout);
    for (const maximized of [true,false,true]) {
      const state={panes:{context:true,relation:true},maximized,arrangement:'single',relation:sampleRelation()};
      windows.showState(state);
      windows.sendState(dock,state,windows.dockLayout);
      const separate=panels.includes('context')||panels.join()==='relation';
      const jump=maximized && !separate;
      for (const p of pages) {
        assert.match(p.node('relation-hint').textContent,jump?/单击跳转/:/双击跳转/);
        const tree=p.node('relation-grid').children[0].querySelector('.tree');
        const card=new Element();
        card.dataset.nodeId='root';
        const target={closest:selector=>selector==='[data-node-id]'?card:null};
        tree.click({target,detail:1,preventDefault(){},stopPropagation(){}});
        assert.deepEqual(p.sent.splice(0).map(m=>m.type),jump?['openNode']:[]);
      }
    }
  }
});

for (const [id,label,key,type,initial] of [
  ['toggle-node-file-names','显示文件名','showNodeFileNames','setNodeFileNames',true],
  ['toggle-read-write-counts','显示读写次数','showReadWriteCounts','setReadWriteCounts',false],
]) {
  test(`the node menu persists ${key} in both directions and follows external changes`,async()=>{
    const setting=contributes.configuration.properties['source-onsight.'+key];
    assert.equal(setting.default,initial);
    assert.equal(setting.scope,'application');
    const updates=[];
    const vscode={ConfigurationTarget:{Global:1},workspace:{
      getConfiguration(section){return {update(...args){updates.push([section,...args]);}};},
    }};
    const {SourceOnsightController}=load('../src/controller.ts',vscode);
    const controller=Object.create(SourceOnsightController.prototype);
    const p=page();
    const toggle=p.node(id);
    const button=p.html.split('id="'+id+'"')[1].split('</button>')[0];
    assert(button.includes('role="menuitemcheckbox"') && button.includes(label));
    for (const enabled of [initial,!initial]) {
      const relation=sampleRelation();
      relation.root.children=[];
      p.receive({type:'state',display:'relation',state:{relation}});
      const tile=p.node('relation-grid').children[0], tree=tile.querySelector('.tree');
      const card=tile.querySelector('[data-node-id="root"]');
      card.dataset.nodeId='root';
      card.closest=selector=>selector==='[data-node-id]'?card:null;
      let focus;
      card.focus=options=>{focus=options;};
      tree.contextmenu({target:card,preventDefault(){},stopPropagation(){},clientX:20,clientY:20});
      const menu=p.node('node-menu');
      assert.equal(menu.hidden,false);
      assert.equal(toggle['aria-checked'],String(initial));
      if (enabled!==initial) {
        // Another window changed the preference while this menu was open.
        const {root,left,right,...metadata}=relation;
        p.receive({type:'state',display:'relation',state:{relation:{...metadata,graph:{[key]:enabled}}}});
        assert.equal(menu.hidden,false);
        assert.equal(toggle['aria-checked'],String(enabled));
      }
      toggle.click();
      assert(menu.hidden);
      assert.deepEqual(focus,{preventScroll:true});
      assert.deepEqual(p.sent,[{fromTab:'a',type,enabled:!enabled}]);
      await controller.onWebviewMessage(p.sent.shift());
    }
    await controller.onWebviewMessage({type,enabled:'false'});
    assert.deepEqual(updates,[!initial,initial].map(value=>['source-onsight',key,value,1]));
  });
}

test('the bottom bar waits for Relation even when Context has already arrived',()=>{
  const p=page(), pane=p.node('relation-pane');
  const context={languageId:'c',lines:[{line:0,text:'int x;'}],matches:[],kindLabel:'变量',
    availableViews:['definition'],activeView:'definition',startLine:0,endLine:0,targetStartLine:0,targetEndLine:0};
  for (const relation of [undefined,sampleRelation(),undefined]) {
    p.receive({type:'state',display:'both',state:{context,relation,loading:!relation}});
    assert.equal(pane.classList.has('is-pending'),!relation);
    assert.equal(p.node('relation-footer').hidden,!relation);
    p.node('maximize-relation').click();
    assert.deepEqual(p.sent.splice(0),relation?[{type:'maximize',fromTab:'a',tabId:'a'}]:[]);
  }
});

test('an empty locked tab can still be unlocked while Context is visible',()=>{
  const {SourceOnsightController}=load('../src/controller.ts',{},{
    './symbolService':{readConfig:()=>({})},
  });
  const controller=Object.create(SourceOnsightController.prototype);
  controller.tab={id:'a',locked:true};
  controller.relationTabs=[controller.tab];
  const context={languageId:'c',lines:[{line:0,text:'int x;'}],matches:[],kindLabel:'变量',
    availableViews:['definition'],activeView:'definition',startLine:0,endLine:0,targetStartLine:0,targetEndLine:0};
  const p=page();
  p.receive({type:'state',display:'both',state:{...controller.panelStateFields(),context}});
  assert.equal(p.node('relation-lock').hidden,false);
  assert.equal(p.node('relation-lock')['aria-pressed'],'true');
  p.node('relation-lock').click();
  assert.deepEqual(p.sent.shift(),{fromTab:undefined,type:'toggleLock',pane:'relation'});
});

test('keyboard traversal to the bottom bar does not select another tile',()=>{
  const p=page(), relation=sampleRelation();
  relation.tabs.push({id:'b',name:'y',modeLabel:'引用',active:false});
  const other={...relation,activeTabId:'b',treeId:2};
  p.receive({type:'state',state:{relation,arrangement:'columns',otherRelations:[other]}});
  const tile=p.node('relation-grid').children[1];
  const keydown=(key,shiftKey=false)=>tile.keydown({type:'keydown',key,shiftKey,target:{closest:()=>null}});
  keydown('Tab');
  keydown('Shift');
  keydown('Tab',true);
  p.node('maximize-relation').click();
  assert.deepEqual(p.sent.splice(0),[{type:'maximize',fromTab:'a',tabId:'a'}]);
  keydown('Enter');
  assert.deepEqual(p.sent.shift(),{type:'selectRelationTab',fromTab:'a',tabId:'b'});
});

test('the bottom edge reveals Relation tabs in the dock and holds them open while hovered',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const relation=sampleRelation();
  for (const mode of [undefined,'both','relation']) {
    const p=page(mode), edge=p.node('relation-tabs-edge'), tabs=p.node('relation-tabs');
    const classes=p.node('app').classList;
    p.receive({type:'state',display:mode??'relation',state:{relation,autoHideToolbar:true}});
    assert.equal(classes.has('auto-hide'),!mode);
    assert.equal(p.node('relation-counts').textContent,'引用 0 · 节点 1');
    assert.match(p.node('relation-mode').title,/引用 0 · 节点 1/);
    assert.match(p.node('relation-tab-list').innerHTML,/data-tab-id="a"/);
    edge.pointerenter({});
    t.mock.timers.tick(150);
    assert.equal(classes.has('toolbar-open'),!mode);
    edge.pointerleave();
    tabs.pointerenter({});
    t.mock.timers.tick(300);
    assert.equal(classes.has('toolbar-open'),!mode);
    p.node('maximize-relation').click();
    assert.deepEqual(p.sent.shift(),{type:'maximize',fromTab:'a',tabId:'a'});
    tabs.pointerleave();
    t.mock.timers.tick(300);
    assert(!classes.has('toolbar-open'));
  }
});

test('title detection starts only when data is visible in the dock',()=>{
  const {SourceOnsightController}=load('../src/controller.ts',{});
  const c=Object.create(SourceOnsightController.prototype);
  const updates=[];
  Object.assign(c,{
    view:{visible:true},webviewReady:true,panes:{context:true,relation:true},
    windows:{dockLayout:'both'},state:{autoHideToolbar:true},titleHover:{update:v=>updates.push(v)},
  });
  c.updateTitleHover();
  c.state.context={};
  c.updateTitleHover();
  c.windows.dockLayout='relation';
  c.updateTitleHover();
  c.state.relation={};
  c.updateTitleHover();
  c.state.autoHideToolbar=false;
  c.updateTitleHover();
  assert.deepEqual(updates,[undefined,c.view,undefined,c.view,undefined]);
});

test('native title watcher follows the focused dock and drops stale reports', {skip:process.platform!=='win32'},()=>{
  const {EventEmitter}=require('node:events');
  const {PassThrough}=require('node:stream');
  const children=[], messages=[], logs=[];
  const api={window:{state:{focused:true}},env:{}};
  const {PanelTitleHover}=load('../src/panelTitleHover.ts',api,{
    'node:child_process':{spawn(file,args,opts) {
      assert(file.endsWith('bin\\panel-hover.exe'));
      assert.deepEqual(args,[String(process.ppid)]);
      assert(opts.windowsHide);
      const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      children.push(child);
      return child;
    }},
  });
  const watcher=new PanelTitleHover('D:\\ext',{appendLine:text=>logs.push(text)});
  const view={visible:false,webview:{postMessage:m=>messages.push(m)}};
  watcher.update(view);
  view.visible=true;
  api.env.remoteName='ssh-remote';
  watcher.update(view);
  assert.equal(children.length,0);
  api.env.remoteName=undefined;
  watcher.update(view);
  watcher.update(view);
  assert.equal(children.length,1);
  assert.deepEqual(messages.shift(),{type:'resetToolbarHover'});
  children[0].stdout.write('1\r\n1\r\n');
  api.window.state.focused=false;
  watcher.update(view);
  assert(children[0].stdin.writableEnded);
  assert.deepEqual(messages,[{type:'panelTitleHover',inside:true},{type:'panelTitleHover',inside:false}]);
  api.window.state.focused=true;
  watcher.update(view);
  assert.deepEqual(messages.pop(),{type:'resetToolbarHover'});
  children[0].stdout.write('1\n');
  children[0].emit('exit');
  assert.equal(messages.length,2);
  children[1].stdout.write('1\n');
  children[1].emit('error',Error('unavailable'));
  assert.deepEqual(messages.map(m=>m.inside),[true,false,true,false]);
  assert.equal(logs.length,1);
  watcher.update(view);
  assert.equal(children.length,2,'failed helper must not respawn for every render');
  watcher.dispose();
});

test('native title hover bridges into docked controls, ignores quick passes, hidden and floating views',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const context={languageId:'c',lines:[{line:0,text:'int x;'}],matches:[],
    availableViews:['definition'],activeView:'definition',startLine:0,endLine:0,targetStartLine:0,targetEndLine:0};
  for (const mode of [undefined,'both','context']) {
    const p=page(mode);
    const show=enabled=>p.receive({type:'state',display:'context',state:{context,autoHideToolbar:enabled}});
    const title=inside=>p.receive({type:'panelTitleHover',inside});
    const open=()=>p.node('app').classList.contains('toolbar-open');
    show(true);
    title(true);
    t.mock.timers.tick(80);
    title(false);
    t.mock.timers.tick(300);
    assert(!open());
    title(true);
    t.mock.timers.tick(150);
    assert.equal(open(),!mode);
    if (mode) { continue; }
    const bar=p.node('topbar');
    bar.pointerenter({});
    title(false);
    t.mock.timers.tick(300);
    assert(open(),'delayed title leave must not hide the controls');
    bar.pointerleave();
    t.mock.timers.tick(90);
    title(true);
    t.mock.timers.tick(300);
    assert(open(),'returning to the title cancels dismissal');
    title(false);
    t.mock.timers.tick(200);
    assert(!open());
    title(true);
    p.document.hidden=true;
    p.document.visibilitychange();
    t.mock.timers.tick(300);
    assert(!open());
    p.document.hidden=false;
    title(true);
    t.mock.timers.tick(150);
    assert(open());
    p.receive({type:'resetToolbarHover'});
    assert(!open(),'a retained webview must reset even without visibilitychange');
    title(true);
    t.mock.timers.tick(150);
    assert(open());
    show(false);
    title(true);
    t.mock.timers.tick(300);
    assert(!open());
  }
});

test('one panel search per scope, matching shortcuts and commands in every window',async()=>{
  const title = contributes.menus['view/title'];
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
    getWorkspaceFolder:uri=>folders.find(f=>uri.toString()===f.uri.toString() || uri.toString().startsWith(f.uri.toString()+'/'))}};
  const {SourceOnsightController} = load('../src/controller.ts',api);
  const {ProjectIndex} = load('../src/projectIndex.ts',api,{
    'vscode-languageclient/node':{},'./symbolViews':load('../src/symbolViews.ts',api),
  });
  const controller = Object.create(SourceOnsightController.prototype);
  const index = controller.projectIndex = Object.create(ProjectIndex.prototype);
  index.mode={onDidChange:()=>({dispose(){}})};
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

test('a single unlabelled dropdown explains semantic supplementation and enable-only confirmation',()=>{
  const setting=contributes.configuration.properties['source-onsight.clangd.enabled'];
  assert.equal(setting.default,false);
  assert.match(setting.markdownDescription,/\n\n- /);
  assert.match(setting.markdownDescription,/默认关闭.*关闭.*仅使用 Norn.*开启.*异步补充符号、引用与调用关系.*重命名.*仅开启时需要确认，关闭立即生效.*手动开启/s);
  for (const mode of [undefined,'both','context','relation']) {
    const p=page(mode), select=p.node('navigation-mode'), clangd=p.node('verify-clangd');
    const status=p.node('navigation-status');
    assert.match(p.html,/<select id="navigation-mode" aria-label="符号分析模式" aria-describedby="navigation-help" disabled>/);
    assert.match(p.html,/id="navigation-help" role="tooltip" tabindex="-1"/);
    assert.match(p.html,/id="navigation-status".*仅 Norn（默认）.*先显示 Norn.*补充 C\/C\+\+ 符号、引用和调用关系.*重命名.*仅开启时需要确认，关闭立即生效.*手动开启/s);
    assert.doesNotMatch(p.html,/>导航<|校验暂停|value="offline"/);
    assert(p.html.indexOf('id="navigation-mode"') < p.html.indexOf('id="toolbar-extras"'));
    assert.match(p.html,/<option value="norn" selected>仅 Norn<\/option>/);
    assert.match(p.html,/<option [^>]*id="verify-clangd"[^>]*disabled>Norn \+ clangd<\/option>/);
    const send=verification=>p.receive({type:'state',display:mode,state:{verification}});
    const choose=value=>{select.value=value; select.change();};
    const root='file:///first', reason='官方 clangd 服务未就绪';
    const ready={root,enabled:false,available:true};
    assert.equal(select.disabled,true);
    assert.match(status.textContent,/未检测到可用/);
    assert.equal(select.title,undefined);
    assert.equal(select.value,'norn');
    assert.equal(clangd.disabled,true);
    choose('clangd');
    assert.equal(p.sent.length,0);
    for (const compact of [true,false]) {
      p.media.matches=compact;
      p.media.change();
      send({...ready,available:false,reason});
      assert.equal(select.value,'norn');
      assert.equal(clangd.disabled,true);
      assert.equal(status.textContent,reason);
      choose('clangd');
      assert.equal(select.value,'norn');
      assert.equal(p.sent.length,0);
      send(ready);
      assert.equal(select.disabled,false);
      assert.equal(clangd.disabled,false);
      assert.equal(status.textContent,'当前仅使用 Norn。');
      choose('norn');
      choose('clangd');
      assert.equal(select.value,'norn');
      assert.deepEqual(p.sent.splice(0),[{fromTab:undefined,type:'setVerification',enabled:true,root}]);
      send({...ready,enabled:true});
      assert.equal(select.value,'clangd');
      assert.match(status.textContent,/已启用 clangd 语义补充/);
      choose('clangd');
      choose('norn');
      assert.equal(select.value,'clangd');
      assert.deepEqual(p.sent.splice(0),[{fromTab:undefined,type:'setVerification',enabled:false,root}]);
    }
  }
});

test('mode help can be dismissed with or without a native menu and reopens without changing modes',()=>{
  const p=page(), wrap=p.node('navigation-wrap'), select=p.node('navigation-mode');
  p.window.getSelection=()=>({removeAllRanges(){}});
  const dismissed=()=>wrap.classList.contains('dismissed');
  wrap.pointerenter();
  p.document.keydown({key:'Escape'});
  assert(dismissed());
  wrap.pointerleave();
  wrap.pointerenter();
  assert(!dismissed());
  p.receive({type:'state',state:{verification:{root:'file:///project',available:true,enabled:true}}});
  select.keyup({key:'Escape'}); // The native menu consumed keydown.
  assert(dismissed());
  select.focus();
  assert(!dismissed());
  p.document.keydown({key:'Tab'});
  assert(dismissed());
  select.focus();
  assert(!dismissed());
  wrap.pointerleave();
  assert(dismissed());
  assert.equal(select.value,'clangd');
  assert.deepEqual(p.sent,[]);
});

test('a lost service has no third mode and a recovered client needs an explicit opt-in',()=>{
  const p=page(), select=p.node('navigation-mode'), clangd=p.node('verify-clangd');
  const root='file:///new';
  const send=verification=>p.receive({type:'state',state:{verification}});
  const offline={root,enabled:true,available:false,reason:'共享服务暂不可用'};
  send({...offline,root:'file:///previous',available:true});
  send(offline);
  assert.equal(select.disabled,false);
  assert.equal(select.value,'norn');
  assert.equal(clangd.disabled,true);
  assert.equal(p.node('navigation-status').textContent,offline.reason);
  assert.match(p.html,/恢复后需手动开启/);
  for(const value of ['norn','clangd','offline','unknown']) {
    select.value=value;
    select.change();
    assert.equal(select.value,'norn');
  }
  assert.equal(p.sent.length,0);
  send({...offline,enabled:false});
  send({root,enabled:false,available:true});
  assert.equal(select.value,'norn');
  assert.equal(clangd.disabled,false);
  assert.equal(p.sent.length,0);
  select.value='clangd';
  select.change();
  assert.deepEqual(p.sent.splice(0),[{fromTab:undefined,type:'setVerification',enabled:true,root}]);
  assert.equal(select.value,'norn');
  send({root,enabled:true,available:true});
  assert.equal(select.value,'clangd');
  assert.equal(clangd.disabled,false);
  send({enabled:false,available:true});
  assert.equal(select.value,'norn');
  assert(select.disabled && clangd.disabled);
  assert.equal(p.sent.length,0);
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

test('Context shows the clangd source alongside truncation and clears it on a native result',()=>{
  const p=page(), notice=p.node('context-notice');
  const context={languageId:'cpp',lines:[{line:0,text:'int foo;'}],matches:[],
    availableViews:['definition'],activeView:'definition',startLine:0,endLine:0,targetStartLine:0,targetEndLine:0};
  p.render({...context,notice:'clangd 补充'});
  assert.equal(notice.hidden,false);
  assert.equal(notice.textContent,'clangd 补充');
  p.render({...context,notice:'clangd 补充',truncatedBottom:true,totalLines:2});
  assert.match(notice.textContent,/clangd 补充.*下方已省略/);
  p.render(context);
  assert.equal(notice.hidden,true);
  assert.equal(notice.textContent,'');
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

test('other Norn positions remain reachable, retain original indices and reset per root in every layout',()=>{
  for (const layout of ['horizontal','vertical','outline']) {
    const {graph,tree}=relationGraph();
    const toggle=graph.tile.querySelector('.relation-alternatives');
    const node=(id,sites)=>({id,name:id,kindLabel:'函数',sites,role:'caller',children:[]});
    const item=line=>({role:'call',line,alternative:true});
    const view={layout,treeId:1,nodeScope:1,mode:'both',depth:1,counts:{callers:1,callees:1},graph:{},
      root:node('root'),left:[node('fallback',[item(10)])],right:[node('mixed',[item(13),{role:'call',line:24}])]};
    graph.update(view);
    assert.equal(toggle.hidden,false);
    assert.match(toggle.textContent,/2 个位置/);
    assert(!tree.innerHTML.includes('fallback'));
    assert(tree.innerHTML.includes('data-site-index="1"'));
    assert(!tree.innerHTML.includes('data-site-index="0"'));
    toggle.click();
    assert(tree.innerHTML.includes('fallback'));
    assert(tree.innerHTML.includes('data-site-index="0"'));
    assert(tree.innerHTML.includes('data-site-index="1"'));
    graph.update({...view,treeId:2});
    assert(tree.innerHTML.includes('fallback'));
    graph.update({...view,treeId:3,nodeScope:2});
    assert(!tree.innerHTML.includes('fallback'));
    graph.update({...view,treeId:4,left:[],right:[]});
    assert.equal(toggle.hidden,true);
  }
});
