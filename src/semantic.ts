import * as vscode from 'vscode';
import { officialExtension, runningClient } from './clangd';
import { asSymbolLocation, normalizeUriForComparison, RELATION_QUERY_SETTINGS } from './core';
import type { Location } from './projectIndex';

type Point = Location['range']['start'];
export interface SemanticQuery {
  uri:string;
  position:Point;
  accept(uri:string):boolean;
  stale():boolean;
  request<T>(method:string,params:unknown,target?:vscode.TextDocument):Promise<T>;
  atUse?(site:Location,name:string):SemanticQuery|undefined;
  loadUse?(site:Location,name:string):Promise<SemanticQuery|undefined>;
  // A provider may reuse only locations accepted by the semantic adapter.
  retainLocations?(method:string,locations:Location[]):void;
}

export interface Scope { include:string[]; exclude:string[] }

// si/scope returns normalized rules. A more specific include can bring a
// subfolder back into scope. On ties Norn gives exclusions precedence.
export function inScope(path:string,scope:Scope) {
  const longest=(rules:string[])=>rules.reduce((n,r)=>
    !r || path===r || path.startsWith(r+'/') ? Math.max(n,r.length) : n,-1);
  const inc=longest(scope.include), exc=longest(scope.exclude);
  return inc<0 && exc<0 ? !scope.include.length : inc>exc;
}

type Job = {
  source:vscode.CancellationTokenSource;
  result:Promise<unknown>;
  readers:number;
};
const cacheable=(value:unknown)=>{
  if (!value) { return false; }
  if (Array.isArray(value)) { return value.length>0 && value.length<=2000; }
  const row=value as {uses?:unknown[];entries?:unknown[]};
  return (row.uses?.length ?? row.entries?.length ?? 0)>0;
};

// One short, cancellable background job at a time per Norn root. Norn's
// middleware, including rename verification, never queues behind these jobs.
export class SemanticQueue {
  private tail=Promise.resolve();
  private pending=new Map<string,Job>();
  private cache=new Map<string,{value:unknown;until:number}>();
  private locations=new Map<string,{rows:Location[];until:number}>();
  private generation=0;
  private scope?:Promise<Scope>;
  constructor(private enabled:()=>boolean, private belongs:(uri:vscode.Uri)=>boolean,
              private readScope:()=>Promise<Scope>) {}

  // Index resyncs already reset the queue. A display preference must not
  // cancel the pending clangd supplement for a tree that stays on screen.
  resetForConfiguration(event:vscode.ConfigurationChangeEvent,folder:vscode.Uri) {
    if (event.affectsConfiguration('clangd',folder) || event.affectsConfiguration('source-onsight.clangd',folder) ||
        RELATION_QUERY_SETTINGS.some(key=>event.affectsConfiguration(`source-onsight.${key}`,folder))) {
      this.reset();
    }
  }

  reset() {
    this.generation++;
    this.cache.clear();
    this.locations.clear();
    this.scope=undefined;
    for (const job of this.pending.values()) { job.source.cancel(); }
    this.pending.clear();
  }

  // Standard definition/reference providers return a single response.
  // Only consume a recent background result. Never initiate a blocking read.
  recent(method:string,params:unknown) {
    const p=params as {textDocument?:{uri:string};position?:Point;context?:{includeDeclaration?:boolean}};
    if (!this.locations.size || !p?.textDocument?.uri || !p.position || p.context?.includeDeclaration || !this.enabled()) { return; }
    const key=JSON.stringify([method,vscode.Uri.parse(p.textDocument.uri).toString(),p.position.line,p.position.character]);
    const row=this.locations.get(key);
    return row && row.until>Date.now() ? row.rows : undefined;
  }

  async run<T>(uri:string,position:Point,key:string,run:(query:SemanticQuery)=>Promise<T>,
               token?:vscode.CancellationToken):Promise<T|undefined> {
    if (token?.isCancellationRequested || !this.enabled()) { return; }
    const sourceUri=vscode.Uri.parse(uri);
    if (sourceUri.scheme!=='file' || sourceUri.query || sourceUri.fragment) { return; }
    const normalized=normalizeUriForComparison(uri);
    const doc=vscode.workspace.textDocuments.find(d=>!d.isClosed && normalizeUriForComparison(d.uri.toString())===normalized);
    if (!doc || doc.uri.scheme!=='file' || doc.uri.query || doc.uri.fragment || !this.belongs(doc.uri)) { return; }
    const version=doc.version;
    const id=JSON.stringify([normalized,version,position.line,position.character,key]);
    const hit=this.cache.get(id);
    if (hit && hit.until>Date.now()) { return hit.value as T; }
    let job=this.pending.get(id);
    if (!job || job.source.token.isCancellationRequested) {
      if (this.pending.size>=12) { return; }
      const generation=this.generation;
      const source=new vscode.CancellationTokenSource();
      const stale=()=>source.token.isCancellationRequested || generation!==this.generation ||
        doc.isClosed || doc.version!==version || !this.enabled();
      const result=this.tail.then(async()=>{
        if (stale()) { return; }
        const {client,current}=runningClient(officialExtension(doc.uri),doc);
        const expired=()=>stale() || !current();
        let timer:NodeJS.Timeout|undefined;
        const stopped=new Promise<undefined>(resolve=>{
          source.token.onCancellationRequested(()=>resolve(undefined));
          timer=setTimeout(()=>source.cancel(),1800);
        });
        const work=async()=>{
          const scope=await (this.scope ??= this.readScope().catch(error=>{this.scope=undefined;throw error;}));
          const allowed=new Map<string,boolean>();
          const accept=(s:string)=>{
            if (!allowed.has(s)) {
              const file=vscode.Uri.parse(s);
              allowed.set(s,!file.query && !file.fragment && !/\.(asm|s)$/i.test(file.fsPath) &&
                this.belongs(file) && inScope(vscode.workspace.asRelativePath(file,false).replace(/\\/g,'/'),scope));
            }
            return allowed.get(s)!;
          };
          if (expired() || !accept(uri)) { return; }
          const textDocument=client.code2ProtocolConverter.asTextDocumentIdentifier(doc);
          const collected=new Map<string,Location[]>();
          const request=async<R>(method:string,params:unknown,target=doc,probe=false)=>{
            if (expired()) { throw new vscode.CancellationError(); }
            const p=params as {textDocument?:{uri:string}};
            // A cross-file symbol identity check is allowed only on a
            // synchronized, already open buffer owned by the same client.
            let identifier=textDocument;
            const targetVersion=target.version;
            if (target!==doc) {
              if ((!probe && method!=='textDocument/symbolInfo') || target.isClosed || !accept(target.uri.toString()) ||
                  runningClient(officialExtension(target.uri),target).client!==client) {
                throw new vscode.CancellationError();
              }
              identifier=client.code2ProtocolConverter.asTextDocumentIdentifier(target);
            }
            const answer=await client.sendRequest<R>(method,p.textDocument?{...p,textDocument:identifier}:p,source.token);
            if (expired() || target.isClosed || target.version!==targetVersion) { throw new vscode.CancellationError(); }
            if (!probe && (method==='textDocument/definition' || method==='textDocument/references')) {
              const items=Array.isArray(answer)?answer:[answer];
              if (items.length<=2000) {
                const rows=items.map(asSymbolLocation).filter((r):r is Location=>!!r && accept(r.uri));
                if (rows.length) { collected.set(method,rows); }
              }
            }
            return answer;
          };
          const retainLocations=(method:string,hits:Location[])=>{
            if (hits.length && !collected.has(method)) { return; }
            // Store plain protocol locations, never an Entry or hierarchy.
            const rows=hits.map(({uri,range})=>({uri,range}));
            collected.set(method,rows);
          };
          // A probe shares the original deadline and cancellation. It may
          // only address a source buffer already synchronized by this client.
          // Never cache its definition as a result at the header position.
          let sources:Map<string,vscode.TextDocument>|undefined;
          const atUse=(site:Location,name:string):SemanticQuery|undefined=>{
            if (expired() || !accept(site.uri)) { return; }
            sources ??= new Map(vscode.workspace.textDocuments.filter(d=>!d.isClosed &&
              (d.languageId==='c' || d.languageId==='cpp')).map(d=>[normalizeUriForComparison(d.uri.toString()),d]));
            const target=sources.get(normalizeUriForComparison(site.uri));
            const {start,end}=site.range;
            if (!target || target===doc || target.isClosed || start.line>=target.lineCount ||
                start.line!==end.line || end.character-start.character!==name.length) { return; }
            const text=target.lineAt(start.line).text;
            if (text.slice(start.character,end.character)!==name ||
                /\w/.test(text[start.character-1] ?? '') || /\w/.test(text[end.character] ?? '')) { return; }
            const version=target.version;
            const stale=()=>expired() || target.isClosed || target.version!==version;
            return {uri:target.uri.toString(),position:start,accept,stale,request:<R>(method:string,params:unknown)=>
              stale()?Promise.reject(new vscode.CancellationError()):request<R>(method,params,target,true)};
          };
          const loadUse=async(site:Location,name:string)=>{
            // Cold header navigation: at most one small, listed TU, and
            // only via VS Code. Never show an editor or send didOpen.
            if (expired() || site.compileContext!=='listed' || !accept(site.uri)) { return; }
            const uri=vscode.Uri.parse(site.uri);
            if (uri.scheme!=='file' || uri.authority || !/\.(?:c|cpp|cc|cxx|c\+\+|ixx|cppm)$/i.test(uri.fsPath) ||
                runningClient(officialExtension(uri)).client!==client) { return; }
            const stat=await vscode.workspace.fs.stat(uri);
            if (expired() || stat.type!==vscode.FileType.File || !Number.isSafeInteger(stat.size) ||
                stat.size<1 || stat.size>1024*1024) { return; }
            await vscode.workspace.openTextDocument(uri);
            sources=undefined;
            return atUse(site,name);
          };
          const value=await run({uri,position,accept,stale:expired,request,retainLocations,atUse,loadUse});
          if (expired()) { return; }
          for (const [method,rows] of collected) {
            const key=JSON.stringify([method,doc.uri.toString(),position.line,position.character]);
            if (!rows.length) { this.locations.delete(key); continue; }
            if (this.locations.size>=16) { this.locations.delete(this.locations.keys().next().value!); }
            this.locations.set(key,{rows,until:Date.now()+4000});
          }
          if (cacheable(value)) {
            if (this.cache.size>=24) { this.cache.delete(this.cache.keys().next().value!); }
            this.cache.set(id,{value,until:Date.now()+4000});
          }
          return value;
        };
        try { return await Promise.race([work(),stopped]); }
        finally { clearTimeout(timer); }
      }).catch(()=>undefined).finally(()=>{
        if (this.pending.get(id)?.source===source) { this.pending.delete(id); }
        source.dispose();
      });
      job={source,result,readers:0};
      this.pending.set(id,job);
      this.tail=result.then(()=>{});
    }
    const active=job;
    active.readers++;
    let released=false;
    const release=()=>{
      if (released) { return; }
      released=true;
      if (--active.readers===0 && this.pending.get(id)===active) { active.source.cancel(); }
    };
    const relay=token?.onCancellationRequested(release);
    try {
      const value=await active.result;
      return token?.isCancellationRequested || !this.enabled() ? undefined : value as T;
    } finally { relay?.dispose(); release(); }
  }
}
