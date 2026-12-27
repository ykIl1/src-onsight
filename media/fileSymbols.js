(() => {
  const host = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const q = $('search'), list = $('list'), space = $('space'), status = $('status');
  const kinds={function:'ƒ',prototype:'ƒ',macro:'#',global:'𝑥',field:'·',enum:'E',enum_const:'e',struct:'S',union:'U',
    typedef:'T',class:'C',namespace:'N',parameter:'p',local:'𝑥',use:'↳'};
  const height=22, expanded=new Set(), loading=new Map();
  let roots=[], version=-1, uri, message='', pending=false, timer, frame;
  let shown=[], selected, current=-1, first=0;
  q.value=host.getState()?.query || '';

  const words=()=>q.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  let ws=words(), collapsed=false, count=0;
  const overrides=new Map(), hits=new Set(), branches=new Map();
  function matches(text,ws) {
    const lower=text.toLowerCase();
    return ws.every(w=>{
      if (lower.includes(w)) return true;
      let at=-1;
      for (const c of w) { at=lower.indexOf(c,at+1); if (at<0) return false; }
      return true;
    });
  }
  function fragment(name,ws) {
    const span=document.createElement('span');
    if (!ws.length) { span.textContent=name; return span; }
    const marks=new Set(), lower=name.toLowerCase();
    for (const w of ws) {
      const at=lower.indexOf(w);
      if (at>=0) { for (let i=0;i<w.length;i++) marks.add(at+i); continue; }
      let prev=-1;
      for (const c of w) { prev=lower.indexOf(c,prev+1); if (prev<0) break; marks.add(prev); }
    }
    for (let i=0,j;i<name.length;i=j) {
      j=i+1;
      while (j<name.length&&marks.has(j)===marks.has(i)) j++;
      const text=document.createTextNode(name.slice(i,j));
      if (marks.has(i)) { const b=document.createElement('b'); b.append(text); span.append(b); }
      else span.append(text);
    }
    return span;
  }
  const kids=row=>row.lazy?!row.children||row.children.length>0:!!row.children?.length;

  // Keep matching rows separate from the ancestors needed to display them.
  // Only rebuild this projection on a new query or tree, not for every toggle.
  function filter() {
    hits.clear();
    branches.clear();
    count=0;
    for (const group of roots) {
      if (!ws.length) { count+=group.children.length; continue; }
      const rows=[];
      for (const row of group.children) {
        const own=matches(row.text,ws);
        if (own) hits.add(row);
        const locals=row.children?.filter(c=>matches(c.text,ws));
        if (locals?.length) {
          for (const local of locals) hits.add(local);
          // A matching function keeps its entire subtree, including non-hits.
          branches.set(row,own?row.children:locals);
        }
        if (own||locals?.length) rows.push(row);
      }
      if (rows.length) branches.set(group,rows);
    }
  }
  function rebuild(reveal=false) {
    shown=[];
    current=-1;
    let match=-1, exact=-1;
    function visit(row,depth,parent) {
      const i=shown.length;
      const open=kids(row)&&(ws.length
        ? overrides.get(row.key)??(!collapsed&&(branches.has(row)||expanded.has(row.key)))
        : expanded.has(row.key));
      if (row.key===selected) current=i;
      if (hits.has(row)) {
        if (match<0) match=i;
        if (exact<0&&ws.length===1&&row.text.toLowerCase()===ws[0]) exact=i;
      }
      shown.push({row,depth,parent,open});
      if (open) for (const child of branches.get(row)||row.children||[]) visit(child,depth+1,i);
    }
    for (const group of roots) if (!ws.length||branches.has(group)) visit(group,0,-1);
    if (current<0&&shown.length) {
      current=exact>=0?exact:match>=0?match:0;
      reveal=true;
    }
    selected=shown[current]?.row.key;
    status.textContent=message||(ws.length?hits.size+' 个匹配':count+' 个符号');
    status.title=status.textContent;
    space.style.height=(shown.length*height)+'px';
    if (reveal) revealCurrent();
    paint();
  }
  function revealCurrent() {
    const top=current*height;
    if (top<list.scrollTop) list.scrollTop=Math.max(0,top);
    else if (top+height>list.scrollTop+list.clientHeight) list.scrollTop=top+height-list.clientHeight;
  }
  // Bound DOM work by the viewport even when a short query matches thousands of rows.
  function paint() {
    const nodes=document.createDocumentFragment();
    first=Math.max(0,Math.floor(list.scrollTop/height)-4);
    const end=Math.min(shown.length,Math.ceil((list.scrollTop+list.clientHeight)/height)+4);
    for (let i=first;i<end;i++) {
      const {row,depth,open}=shown[i];
      if (!pending&&open&&row.lazy&&!row.children&&!loading.has(row.key)) {
        loading.set(row.key,row);
        host.postMessage({type:'uses',key:row.key,version});
      }
      const el=document.createElement('div');
      el.id='symbol-'+i;
      el.setAttribute('role','treeitem');
      el.setAttribute('aria-level',depth+1);
      el.setAttribute('aria-selected',i===current);
      if (kids(row)) el.setAttribute('aria-expanded',open);
      el.style.top=(i*height)+'px';
      el.style.paddingLeft=(depth*14+3)+'px';
      el.title=row.text+(row.detail?' · '+row.detail:'');
      const twist=document.createElement('em'), icon=document.createElement('i'), detail=document.createElement('small');
      twist.textContent=kids(row)?(open&&loading.has(row.key)?'…':open?'▾':'▸'):'';
      icon.textContent=depth===0?'':kinds[row.kind]||'◇';
      icon.className=row.kind;
      detail.textContent=row.detail||'';
      el.append(twist,icon,depth===0?document.createTextNode(row.text):fragment(row.text,hits.has(row)?ws:[]),detail);
      if (depth===0) el.classList.add('group');
      el.onclick=e=>{
        if (pending||flushInput()||e.detail===2) return;
        select(i);
        if (e.target===twist&&kids(row)) toggle(shown[i]);
        else activate(shown[i],e);
      };
      el.ondblclick=e=>{ if (!pending&&e.target!==twist&&row.open&&kids(row)) toggle(shown[i]); };
      nodes.append(el);
    }
    space.replaceChildren(nodes);
    if (current>=first&&current<end) list.setAttribute('aria-activedescendant','symbol-'+current);
    else list.removeAttribute('aria-activedescendant');
  }
  function schedule() {
    if (!frame) frame=requestAnimationFrame(()=>{ frame=undefined; paint(); });
  }
  list.addEventListener('scroll',schedule);
  new ResizeObserver(schedule).observe(list);
  function select(i) {
    space.children[current-first]?.setAttribute('aria-selected',false);
    current=i;
    selected=shown[i].row.key;
    revealCurrent();
    const el=space.children[i-first];
    if (!el) { paint(); return; }
    el.setAttribute('aria-selected',true);
    list.setAttribute('aria-activedescendant',el.id);
  }
  function activate(item,e) {
    if (item.row.open) host.postMessage({type:'open',key:item.row.key,version,beside:e.ctrlKey||e.metaKey});
    else toggle(item);
  }
  function toggle({row,open}) {
    if (!kids(row)) return;
    if (ws.length) overrides.set(row.key,!open);
    else if (open) expanded.delete(row.key);
    else expanded.add(row.key);
    message='';
    rebuild(true);
  }
  function resetFilter() {
    overrides.clear();
    collapsed=false;
    selected=undefined;
  }
  function applyInput() {
    clearTimeout(timer);
    timer=undefined;
    ws=words();
    resetFilter();
    if (roots.length&&!pending) message='';
    filter();
    rebuild(true);
  }
  function flushInput() {
    if (timer===undefined) return false;
    applyInput();
    return true;
  }

  window.addEventListener('message',({data:m})=>{
    if (m.type==='focus') { q.focus(); q.select(); return; }
    if (m.type==='collapse') {
      flushInput();
      if (ws.length) { overrides.clear(); collapsed=true; }
      else expanded.clear();
      rebuild(true);
      return;
    }
    if (!Number.isSafeInteger(m.version)||m.version<version) return;
    if (m.type==='supplement'&&m.uri===uri&&m.version===version&&!pending) {
      // Preserve lazy local lookups, open groups and the current selection.
      for (const added of m.rows) {
        const group=roots.find(row=>row.key===added.key);
        if (!group) roots.push(added);
        else {
          group.children.push(...added.children);
          group.detail=added.detail;
        }
      }
      message='';
      if (!flushInput()) { filter(); rebuild(); }
      return;
    }
    if (m.type==='loading'||m.type==='tree'||m.type==='message') {
      const changed=m.uri!==uri;
      if (changed) { expanded.clear(); resetFilter(); list.scrollTop=0; }
      else if (shown[current]?.row.kind==='use') {
        // A refreshed tree contains locals, not their asynchronously loaded sites.
        selected=shown[shown[current].parent].row.key;
      }
      version=m.version;
      uri=m.uri;
      loading.clear();
      pending=m.type==='loading';
      message=pending?'正在加载…':m.text||m.message||'';
      if (pending&&!changed) { status.textContent=message; return; }
      roots=m.rows||[];
      if (m.type==='tree'&&(expanded.size||overrides.size)) {
        const stale=new Set([...expanded,...overrides.keys()]);
        for (const group of roots) {
          stale.delete(group.key);
          for (const row of group.children) {
            stale.delete(row.key);
            for (const local of row.children||[]) stale.delete(local.key);
          }
        }
        for (const key of stale) { expanded.delete(key); overrides.delete(key); }
      }
      if (!flushInput()) { filter(); rebuild(); }
      return;
    }
    if (m.type==='uses'&&m.version===version&&!pending) {
      const row=loading.get(m.key);
      if (!row) return;
      loading.delete(m.key);
      if (m.error!==undefined) {
        expanded.delete(m.key);
        overrides.delete(m.key);
        if (shown.some(s=>s.row===row&&s.open)) message='无法加载 '+row.text+' 的使用位置，重新展开可重试：'+m.error;
      } else row.children=m.rows;
      rebuild();
    }
  });
  q.addEventListener('input',()=>{
    host.setState({query:q.value});
    clearTimeout(timer);
    timer=setTimeout(flushInput,80);
  });
  document.addEventListener('keydown',e=>{
    if (e.isComposing) return;
    if (e.key==='Escape') {
      e.preventDefault();
      q.value='';
      host.setState({query:''});
      applyInput();
      q.focus();
      return;
    }
    if (e.target===q&&['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    if (!['Enter','ArrowLeft','ArrowRight','Home','End','ArrowDown','ArrowUp','PageDown','PageUp'].includes(e.key)) return;
    e.preventDefault();
    flushInput();
    const cur=shown[current];
    if (!cur||pending) return;
    if (e.key==='Enter') { activate(cur,e); return; }
    if (e.key==='ArrowRight') {
      if (!cur.open) toggle(cur);
      else if (shown[current+1]?.parent===current) select(current+1);
      return;
    }
    if (e.key==='ArrowLeft') {
      if (cur.open) toggle(cur);
      else if (cur.parent>=0) select(cur.parent);
      return;
    }
    const page=Math.max(1,Math.floor(list.clientHeight/height));
    const delta={ArrowDown:1,ArrowUp:-1,PageDown:page,PageUp:-page,Home:-shown.length,End:shown.length}[e.key];
    let next=Math.max(0,Math.min(shown.length-1,current+delta));
    if (e.target===q&&ws.length) {
      // In the search box, skip context rows. Tab into the tree to navigate all rows.
      const step=Math.sign(delta);
      let hit=current;
      for (let i=current+step;i>=0&&i<shown.length;i+=step) {
        if (!hits.has(shown[i].row)) continue;
        hit=i;
        if ((i-next)*step>=0) break;
      }
      next=hit;
    }
    select(next);
  });
  host.postMessage({type:'ready'});
})();
