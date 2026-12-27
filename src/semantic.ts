import * as vscode from 'vscode';
import { officialExtension, runningClient } from './clangd';
import { asSymbolLocation, normalizeUriForComparison } from './core';
import type { Location } from './projectIndex';

type Point = Location['range']['start'];
export interface SemanticQuery {
  uri:string;
  position:Point;
  accept(uri:string):boolean;
  stale():boolean;
  request<T>(method:string,params:unknown,target?:vscode.TextDocument):Promise<T>;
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
          const request=async<R>(method:string,params:unknown,target=doc)=>{
            if (expired()) { throw new vscode.CancellationError(); }
            const p=params as {textDocument?:{uri:string}};
            // A cross-file symbol identity check is allowed only on a
            // synchronized, already open buffer owned by the same client.
            let identifier=textDocument;
            const targetVersion=target.version;
            if (target!==doc) {
              if (method!=='textDocument/symbolInfo' || target.isClosed || !accept(target.uri.toString()) ||
                  runningClient(officialExtension(target.uri),target).client!==client) {
                throw new vscode.CancellationError();
              }
              identifier=client.code2ProtocolConverter.asTextDocumentIdentifier(target);
            }
            const answer=await client.sendRequest<R>(method,p.textDocument?{...p,textDocument:identifier}:p,source.token);
            if (expired() || target.isClosed || target.version!==targetVersion) { throw new vscode.CancellationError(); }
            if (method==='textDocument/definition' || method==='textDocument/references') {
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
          const value=await run({uri,position,accept,stale:expired,request,retainLocations});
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
