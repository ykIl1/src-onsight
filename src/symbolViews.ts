// Source Onsight panels for the Norn symbol protocol. See NOTICE.
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { ProjectIndex, type Entry, type IndexDelta, type Location } from './projectIndex';

type Listed=Pick<Entry,'file'|'line'|'name'|'kind'|'declaration'>;
interface Local extends Location {
  name:string; function:string; functionLine:number; type?:string; kind:'parameter'|'local'; line:number;
}

async function jump(loc:Location, beside=false, column?:vscode.ViewColumn) {
  const {start,end}=loc.range;
  await vscode.window.showTextDocument(vscode.Uri.parse(loc.uri), {
    viewColumn:beside?vscode.ViewColumn.Beside:column??vscode.ViewColumn.Active,
    selection:new vscode.Range(start.line,start.character,end.line,end.character), preview:false
  });
}

class ProjectSymbols implements vscode.WebviewViewProvider {
  private view?:vscode.WebviewView;
  private epoch=0;
  private folder?:string;
  private rows=new Map<number,Listed[]>();
  constructor(private ctx:vscode.ExtensionContext,private index:ProjectIndex,
              private fallback:()=>vscode.TextEditor|undefined) {}
  updated(delta:IndexDelta) {
    if (!this.folder || this.folder===delta.root) { this.refresh(); }
  }
  refresh(invalidate=true) {
    const uri=this.view?.visible ? (vscode.window.activeTextEditor ?? this.fallback())?.document.uri : undefined;
    const root=(uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.find(f=>f.uri.scheme==='file');
    if (!invalidate && (!this.view?.visible || this.folder===root?.uri.toString())) { return; }
    ++this.epoch;
    this.rows.clear();
    if (!this.view?.visible) { return; }
    this.folder=root?.uri.toString();
    this.view.description=root?.name;
    void this.view.webview.postMessage({type:root?'reset':'error',message:'请打开本地工程文件夹'});
  }
  resolveWebviewView(view:vscode.WebviewView) {
    this.view=view;
    const w=view.webview;
    const media=vscode.Uri.joinPath(this.ctx.extensionUri,'media');
    const nonce=randomBytes(18).toString('hex');
    const url=(file:string)=>w.asWebviewUri(vscode.Uri.joinPath(media,file));
    w.options={enableScripts:true,localResourceRoots:[media]};
    const handles=[
      view.onDidChangeVisibility(()=>this.refresh()),
      w.onDidReceiveMessage(async m=>{
        if (m?.type==='ready') { this.refresh(); return; }
        if (!this.folder || !view.visible || !Number.isSafeInteger(m?.page) || m.page<0 || m.page>1000000) { return; }
        const scope=this.folder;
        const page:number=m.page;
        if (m.reset) { ++this.epoch; this.rows.clear(); }
        const token=this.epoch;
        try {
          if (m.type==='open') {
            // Only open locations returned by the active folder's index.
            const row=this.rows.get(page)?.[m.row];
            if (row && Number.isInteger(m.row)) {
              const loc='range' in row && 'uri' in row
                ? row as Listed & Location
                : await this.index.ask<Location>('si/place',row,scope);
              if (loc?.range && token===this.epoch) { await jump(loc,m.beside===true,this.fallback()?.viewColumn); }
            }
            return;
          }
          if (m.type!=='load' || typeof m.query!=='string') { return; }
          const order=m.order==='kind'?'kind':'name';
          const query=m.query.trim().slice(0,512);
          let items:Listed[], total:number, more=false;
          if (query) {
            const hits=await this.index.ask<Listed[]>('si/search',{query,limit:201},scope);
            more=hits.length>200;
            items=hits.slice(0,200); total=items.length;
            if (order==='kind') { items.sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name)); }
          } else {
            ({items,total}=await this.index.ask<{items:Listed[];total:number}>('si/symbols',{offset:page*200,limit:200,order},scope));
          }
          if (token!==this.epoch || !view.visible) { return; }
          this.rows.set(page,items);
          if (this.rows.size>16) { this.rows.delete(this.rows.keys().next().value!); }
          const rows=items.map(({name,kind,file,line,declaration})=>({name,kind,file,line,declaration}));
          void w.postMessage({type:'rows',page,rows,total,more,seq:m.seq});
        } catch(e) {
          if (view.visible && token===this.epoch) { void w.postMessage({type:'error',seq:m.seq,message:String(e)}); }
        }
      })
    ];
    view.onDidDispose(()=>{ for (const handle of handles) { handle.dispose(); } this.view=undefined; this.refresh(); });
    w.html=`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
      <link rel="stylesheet" href="${url('symbols.css')}"></head><body>
      <input id="search" type="search" aria-label="工程符号" placeholder="多个词、首字母或有序字符" autocomplete="off" spellcheck="false">
      <header><span id="status" aria-live="polite"></span><button data-sort="name">Name</button><button data-sort="kind">Kind</button></header>
      <div id="list" role="listbox" aria-label="工程符号结果" tabindex="0"><div id="space"></div></div>
      <script nonce="${nonce}" src="${url('symbols.js')}"></script></body></html>`;
  }
}

const groups:Record<string,string>={
  function:'函数',macro:'宏',struct:'结构体',union:'联合体',enum:'枚举',enum_const:'枚举常量',
  typedef:'类型别名',global:'变量',field:'成员',class:'类',namespace:'命名空间',prototype:'函数声明'
};
interface Row {
  key:string; text:string; kind:string; detail?:string; loc?:Location; local?:Local; children?:Row[];
}

function append<T>(map:Map<string,T[]>, key:string, item:T) {
  const items=map.get(key);
  if (items) { items.push(item); } else { map.set(key,[item]); }
}
function compareStart(a:Location,b:Location) {
  const x=a.range.start, y=b.range.start;
  return x.line-y.line || x.character-y.character;
}
function position(loc:Location) {
  const {line,character}=loc.range.start;
  return (line+1)+':'+(character+1);
}

class FileSymbols implements vscode.WebviewViewProvider {
  private view?:vscode.WebviewView;
  private cache?:Promise<Row[]>;
  private rows=new Map<string,Row>();
  private uri?:string;
  private version=0;
  private posted=-1;
  private ready=false;
  private focusSearch=false;
  constructor(private ctx:vscode.ExtensionContext,private index:ProjectIndex,
              private fallback:()=>vscode.TextEditor|undefined) { this.refresh(false); }
  updated(delta?:IndexDelta) {
    if (!delta || (this.uri && (delta.uris.has(this.uri) || (delta.all &&
      vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(this.uri))?.uri.toString()===delta.root)))) { this.refresh(); }
  }
  refresh(invalidate=true) {
    // The editor can lose focus before the webview even sends its first ready.
    const visible=vscode.window.visibleTextEditors;
    const doc=vscode.window.activeTextEditor?.document ?? this.fallback()?.document ??
      visible.find(e=>e.document.uri.toString()===this.uri)?.document ??
      (visible.length===1?visible[0].document:undefined);
    const uri=doc && this.index.isSupportedDocument(doc)?doc.uri.toString():undefined;
    if (invalidate || this.uri!==uri) {
      this.uri=uri;
      this.version++;
      this.cache=undefined;
      this.rows.clear();
    }
    if (!this.view) { return; }
    this.view.description=uri && doc?vscode.workspace.asRelativePath(doc.uri,false).split(/[\\/]/).pop():undefined;
    if (this.ready && this.view.visible && this.posted!==this.version) {
      this.posted=this.version;
      void this.post(this.view);
    }
  }
  private canPost(view:vscode.WebviewView,version:number) {
    if (this.view!==view || version!==this.version) { return false; }
    // Replay the cached tree on reveal if a reply couldn't reach the hidden page.
    if (!view.visible) { this.posted=-1; return false; }
    return true;
  }
  private async post(view:vscode.WebviewView) {
    const w=view.webview, version=this.version, uri=this.uri;
    if (!uri) { void w.postMessage({type:'message',version,text:'打开工程内的 C、C++ 或汇编文件'}); return; }
    void w.postMessage({type:'loading',uri,version});
    try {
      const roots=await this.roots();
      if (!this.canPost(view,version)) { return; }
      const plain=(r:Row):object=>({key:r.key,text:r.text,kind:r.kind,detail:r.detail,open:!!r.loc,
        lazy:!!r.local,children:r.local?undefined:r.children?.map(plain)});
      void w.postMessage({type:'tree',uri,version,message:roots.length?undefined:'当前文件没有已索引的符号',rows:roots.map(plain)});
    } catch(e) {
      if (!this.canPost(view,version)) { return; }
      this.posted=-1;
      void w.postMessage({type:'message',uri,version,text:String(e)});
    }
  }
  private roots() {
    if (this.cache) { return this.cache; }
    const cache:Promise<Row[]>=this.load(this.uri!).then(roots=>{
      if (this.cache!==cache) { return []; }
      const walk=(r:Row)=>{ this.rows.set(r.key,r); r.children?.forEach(walk); };
      roots.forEach(walk);
      return roots;
    }).catch(e=>{
      if (this.cache!==cache) { return []; }
      this.cache=undefined;
      throw e;
    });
    return this.cache=cache;
  }
  async children(row?:Row):Promise<Row[]> {
    if (!this.uri) { return []; }
    if (!row) { return this.roots(); }
    if (this.rows.get(row.key)!==row) { return []; }
    if (!row.local || row.children) { return row.children??[]; }
    const version=this.version;
    const sites=await this.index.ask<{site:Location;text:string}[]>('source-onsight/localUses',
      {textDocument:{uri:this.uri},position:row.local.range.start});
    if (version!==this.version) { return []; }
    const uses:Row[]=sites.map(({site,text},i)=>({key:row.key+'#'+i,text:text.trim()||row.text,kind:'use',loc:site,
      detail:position(site)}));
    row.children=uses;
    for (const use of uses) { this.rows.set(use.key,use); }
    return uses;
  }
  private async load(uri:string):Promise<Row[]> {
    const version=this.version, params={textDocument:{uri}};
    const show=vscode.workspace.getConfiguration('source-onsight',vscode.Uri.parse(uri)).get<boolean>('fileSymbols.showLocals',true);
    const [entries,locals]=await Promise.all([
      this.index.ask<Entry[]>('source-onsight/fileSymbols',params),
      show?this.index.ask<Local[]>('si/locals',params):[]
    ]);
    if (version!==this.version) { return []; }
    // The index can return the same display name and even the same range twice.
    const occurrences=new Map<string,number>();
    const unique=(row:Row)=>{
      const n=occurrences.get(row.key)??0;
      occurrences.set(row.key,n+1);
      if (n) { row.key+='@'+n; row.detail+=' · #'+(n+1); }
      return row;
    };
    const functions=new Map<string,Row[]>();
    const out=new Map<string,Row[]>();
    for (const entry of entries) {
      const kind=entry.declaration && entry.kind==='function'?'prototype':entry.kind;
      const key=kind+'/'+entry.name+':'+entry.line+':'+entry.range.start.character;
      const row=unique({key,text:entry.name,kind,loc:entry,detail:position(entry)});
      if (kind==='function' && locals.length) { append(functions,entry.data.name+'\n'+entry.line,row); }
      append(out,kind,row);
    }
    // Overloads on one line may arrive out of source order. Only sort the
    // lookup buckets; each local belongs to the nearest preceding definition.
    for (const rows of functions.values()) {
      if (rows.length>1) { rows.sort((a,b)=>compareStart(a.loc!,b.loc!)); }
    }
    for (const local of locals) {
      const candidates=functions.get(local.function+'\n'+local.functionLine);
      if (!candidates) { continue; }
      let lo=0, hi=candidates.length;
      while (lo+1<hi) {
        const mid=Math.floor((lo+hi)/2);
        if (compareStart(candidates[mid].loc!,local)<=0) { lo=mid; } else { hi=mid; }
      }
      const owner=candidates[lo];
      const key=owner.key+'/'+local.name+':'+local.line+':'+local.range.start.character;
      (owner.children??=[]).push(unique({key,text:local.name,kind:local.kind,loc:local,local,
        detail:[local.kind==='local'?'局部':'参数',local.type,position(local)].filter(Boolean).join(' · ')}));
    }
    return [...out].map(([k,rows])=>({key:k,text:groups[k]??k,kind:k,detail:String(rows.length),children:rows}));
  }
  async focus() {
    await vscode.commands.executeCommand('source-onsight.fileSymbols.focus');
    this.refresh(false);
    this.focusSearch=true;
    this.flushFocus();
  }
  private flushFocus() {
    if (this.focusSearch && this.ready && this.view?.visible) {
      this.focusSearch=false;
      void this.view.webview.postMessage({type:'focus'});
    }
  }
  collapse() { void this.view?.webview.postMessage({type:'collapse'}); }
  resolveWebviewView(view:vscode.WebviewView) {
    this.view=view;
    this.ready=false;
    this.posted=-1;
    const w=view.webview;
    const media=vscode.Uri.joinPath(this.ctx.extensionUri,'media');
    const nonce=randomBytes(18).toString('hex');
    const url=(file:string)=>w.asWebviewUri(vscode.Uri.joinPath(media,file));
    w.options={enableScripts:true,localResourceRoots:[media]};
    const handles=[
      view.onDidChangeVisibility(()=>{
        if (this.view===view && view.visible) { this.refresh(false); this.flushFocus(); }
      }),
      w.onDidReceiveMessage(async m=>{
        if (this.view!==view) { return; }
        if (m?.type==='ready') {
          this.ready=true;
          this.posted=-1;
          this.refresh(false);
          this.flushFocus();
          return;
        }
        const version=this.version;
        if (!this.ready || m?.version!==version || typeof m.key!=='string' || !this.canPost(view,version)) { return; }
        const row=this.rows.get(m.key);
        if (!row) { return; }
        try {
          if (m.type==='open' && row.loc) { await jump(row.loc,m.beside===true,this.fallback()?.viewColumn); }
          if (m.type==='uses' && row.local) {
            const rows=await this.children(row);
            if (this.canPost(view,version)) {
              void w.postMessage({type:'uses',version,key:row.key,rows:rows.map(({key,text,kind,detail})=>({key,text,kind,detail,open:true}))});
            }
          }
        } catch(e) {
          if (!this.canPost(view,version)) { return; }
          if (m.type==='uses') { void w.postMessage({type:'uses',version,key:row.key,error:String(e)}); }
          else { void vscode.window.showErrorMessage(String(e)); }
        }
      })
    ];
    view.onDidDispose(()=>{
      for (const handle of handles) { handle.dispose(); }
      if (this.view===view) {
        this.view=undefined;
        this.ready=false;
        this.refresh();
      }
    });
    w.html=`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
      <link rel="stylesheet" href="${url('symbols.css')}"></head><body>
      <input id="search" type="search" aria-label="文件符号" placeholder="过滤当前文件的符号与局部变量" autocomplete="off" spellcheck="false">
      <header><span id="status" aria-live="polite"></span></header>
      <div id="list" class="tree" role="tree" aria-label="文件符号" tabindex="0"><div id="space" role="presentation"></div></div>
      <script nonce="${nonce}" src="${url('fileSymbols.js')}"></script></body></html>`;
  }
}

export function registerSymbolViews(ctx:vscode.ExtensionContext,index:ProjectIndex,fallback:()=>vscode.TextEditor|undefined) {
  const project=new ProjectSymbols(ctx,index,fallback);
  const file=new FileSymbols(ctx,index,fallback);
  const refresh=()=>{ project.refresh(); file.refresh(); };
  const sourceChanged=()=>{ project.refresh(false); file.refresh(false); };
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider('source-onsight.projectSymbols',project,{webviewOptions:{retainContextWhenHidden:true}}),
    vscode.window.registerWebviewViewProvider('source-onsight.fileSymbols',file,{webviewOptions:{retainContextWhenHidden:true}}),
    vscode.window.onDidChangeActiveTextEditor(sourceChanged),
    vscode.window.onDidChangeVisibleTextEditors(()=>{ if (!vscode.window.activeTextEditor) { file.refresh(false); } }),
    vscode.workspace.onDidCloseTextDocument(()=>{ if (!vscode.window.activeTextEditor) { sourceChanged(); } }),
    vscode.workspace.onDidChangeConfiguration(e=>{ if (e.affectsConfiguration('source-onsight.fileSymbols')) { file.refresh(); } }),
    index.onUpdated(delta=>{
      project.updated(delta);
      file.updated(delta);
    }),
    vscode.commands.registerCommand('source-onsight.refreshSymbols',refresh),
    vscode.commands.registerCommand('source-onsight.showProjectSymbols',()=>vscode.commands.executeCommand('source-onsight.projectSymbols.focus')),
    vscode.commands.registerCommand('source-onsight.showFileSymbols',()=>vscode.commands.executeCommand('source-onsight.fileSymbols.focus')),
    vscode.commands.registerCommand('source-onsight.jumpSymbol',jump),
    vscode.commands.registerCommand('source-onsight.findFileSymbol',()=>file.focus()),
    vscode.commands.registerCommand('source-onsight.collapseFileSymbols',()=>file.collapse()),
    ...(ctx.extensionMode===vscode.ExtensionMode.Test?[vscode.commands.registerCommand('source-onsight.__symbolRows',async (path:string[]=[])=>{
      let rows=await file.children();
      for (const name of path) { const row=rows.find(r=>r.text===name); if (!row) { return []; } rows=await file.children(row); }
      return rows.map(r=>({text:r.text,description:r.detail,loc:r.loc}));
    })]:[])
  );
}
