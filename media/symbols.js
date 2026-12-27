(() => {
  const host = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const q = $('search'), list = $('list'), space = $('space'), status = $('status');
  const size = 200, height = 23, pages = new Map(), loading = new Set();
  const saved = host.getState();
  let seq=0, count=0, selected=0, frame=0, timer, order=saved?.order || 'name';
  let words=[], painted;
  q.value=saved?.query || '';
  const kinds={function:'ƒ',macro:'#',global:'𝑥',field:'·',enum:'E',struct:'S',typedef:'T',class:'C',namespace:'N'};
  function request(page,reset=false) {
    if (pages.has(page)||loading.has(page)) return;
    loading.add(page);
    host.postMessage({type:'load',page,reset,order,seq,query:q.value});
  }
  function reset(delay=false) {
    clearTimeout(timer);
    // Invalidate old pages immediately. A keypress or scroll during debounce
    // must not open a stale result or fetch a page with the wrong query.
    seq++; count=0; selected=0; pages.clear(); loading.clear();
    painted=undefined;
    status.textContent='正在查询…';
    space.replaceChildren(); space.style.height='0'; list.scrollTop=0;
    const load=()=>{
      words=q.value.trim().slice(0,512).toLowerCase().split(/\s+/).filter(Boolean);
      host.setState({query:q.value,order});
      for (const b of document.querySelectorAll('button')) b.setAttribute('aria-pressed',b.dataset.sort===order);
      request(0,true);
    };
    if (delay) timer=setTimeout(load,120);
    else load();
  }
  function open(i,beside) {
    const page=Math.floor(i/size), row=i%size;
    if (pages.get(page)?.[row]) host.postMessage({type:'open',page,row,beside,seq});
  }
  function fragment(name) {
    const span=document.createElement('span');
    if (!words.length) { span.textContent=name; return span; }
    const marks=new Set();
    const lower=name.toLowerCase();
    for (const word of words) {
      const at=lower.indexOf(word);
      if (at>=0) { for (let i=0;i<word.length;i++) marks.add(at+i); }
      else {
        let prev=-1;
        for (const c of word) { prev=lower.indexOf(c,prev+1); if (prev<0) break; marks.add(prev); }
      }
    }
    for(let i=0,j;i<name.length;i=j) {
      j=i+1;
      while(j<name.length&&marks.has(j)===marks.has(i)) j++;
      const text=document.createTextNode(name.slice(i,j));
      if (marks.has(i)) { const b=document.createElement('b'); b.append(text); span.append(b); }
      else span.append(text);
    }
    return span;
  }
  // Keep the scroll track within Chromium's pixel limit on very large projects.
  function scale() {
    return Math.max(1,(count*height-list.clientHeight)/Math.max(1,15000000-list.clientHeight));
  }
  function render() {
    frame=0;
    const ratio=scale(), top=list.scrollTop*ratio;
    const start=Math.max(0,Math.floor(top/height)-3);
    const end=Math.min(count,Math.ceil((top+list.clientHeight)/height)+3);
    // At normal scale the browser moves existing rows between row boundaries.
    // Scaled lists need fractional corrections on every scroll.
    if (ratio===1 && painted?.start===start && painted.end===end && painted.selected===selected) return;
    painted=ratio===1 ? {start,end,selected} : undefined;
    const nodes=document.createDocumentFragment();
    for (let i=start;i<end;i++) {
      const page=Math.floor(i/size);
      if (!pages.has(page)) { request(page); continue; }
      const item=pages.get(page)[i%size];
      if (!item) continue;
      const row=document.createElement('div');
      row.setAttribute('role','option'); row.setAttribute('aria-selected',i===selected);
      row.style.top=(i*height-top+list.scrollTop)+'px';
      const source=item.clangd?'clangd · ':'';
      row.title=source+item.name+' · '+item.kind+(item.declaration?' · 声明':'')+'\n'+item.file+':'+item.line;
      const icon=document.createElement('i'), loc=document.createElement('small');
      icon.textContent=kinds[item.kind]||'◇';
      icon.className=item.kind;
      loc.textContent=source+item.file.split(/[\\/]/).pop()+':'+item.line;
      row.append(icon,fragment(item.name),loc);
      row.onclick=e=>{ selected=i; schedule(); open(i,e.ctrlKey||e.metaKey); };
      nodes.append(row);
    }
    space.replaceChildren(nodes);
  }
  function schedule() { if (!frame) frame=requestAnimationFrame(render); }
  window.addEventListener('message',({data:m})=>{
    if (m.type==='reset') { reset(); return; }
    if (m.seq!==undefined && m.seq!==seq) return;
    if (m.type==='error') { status.textContent=m.message; status.title=m.message; return; }
    if (m.type!=='rows') return;
    painted=undefined;
    loading.delete(m.page); pages.set(m.page,m.rows);
    if (pages.size>16) pages.delete(pages.keys().next().value);
    count=m.total;
    status.textContent=count.toLocaleString()+(m.more?'+':'')+(q.value.trim()?' 个匹配':' 个符号');
    space.style.height=Math.min(15000000,count*height)+'px';
    schedule();
  });
  q.addEventListener('input',()=>reset(true));
  for (const button of document.querySelectorAll('button')) button.onclick=()=>{ order=button.dataset.sort; reset(); q.focus(); };
  document.addEventListener('keydown',e=>{
    if (e.isComposing) return;
    if (e.key==='Escape') { q.value=''; reset(); q.focus(); return; }
    if (e.key==='Enter' && e.target.tagName!=='BUTTON') { e.preventDefault(); open(selected,e.ctrlKey||e.metaKey); return; }
    const page=Math.max(1,Math.floor(list.clientHeight/height));
    const delta={ArrowDown:1,ArrowUp:-1,PageDown:page,PageUp:-page}[e.key];
    if (!delta || !count) return;
    e.preventDefault();
    selected=Math.max(0,Math.min(count-1,selected+delta));
    const top=selected*height, current=list.scrollTop*scale();
    list.scrollTop=Math.min(top,Math.max(current,top+height-list.clientHeight))/scale();
    schedule();
  });
  list.addEventListener('scroll',schedule);
  new ResizeObserver(schedule).observe(list);
  host.postMessage({type:'ready'});
})();
