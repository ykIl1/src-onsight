import * as vscode from 'vscode';
import type {
  CallHierarchyIncomingCall, CallHierarchyItem, CallHierarchyOutgoingCall, Range,
} from 'vscode-languageclient/node';
import { asSymbolLocation, fileNameFromUri, normalizeUriForComparison as uriKey } from './core';
import type { HostSymbol, WorkspaceAnalyzerConfig } from './internal';
import type { Entry, Location } from './projectIndex';
import type { SemanticQuery } from './semantic';
import type { RelationRow } from './symbolService';

type Direction = 'references' | 'callers' | 'callees';
type Use = NonNullable<RelationRow['uses']>[number];
// Operators and macro uses can have different token lengths in the two
// providers. A use is anchored by its start; keep the native range on ties.
const siteKey = ({uri,range:{start}}:Location) => uriKey(uri)+'#'+start.line+':'+start.character;
const declarationKey = (s:HostSymbol) => s.declaration &&
  uriKey(s.declaration.uri)+'#'+s.declaration.startLine+':'+s.declaration.startCharacter;
const identifier = (name:string) => name.split('::').pop()!.trim();
// Distinct macro-generated functions can share a start position.
const targetKey = (entry:Entry) => siteKey(entry)+'#'+identifier(entry.data.name);
const yieldTurn = () => new Promise<void>(resume=>setImmediate(resume));
const callable = (item:CallHierarchyItem) =>
  // LSP SymbolKind.Method, Constructor, Function and Operator.
  item.kind===6 || item.kind===9 || item.kind===12 || item.kind===25;
const valid = (r:Range) => r?.start && r.end && Number.isSafeInteger(r.start.line) && r.start.line>=0 &&
  Number.isSafeInteger(r.start.character) && r.start.character>=0 && r.start.line===r.end.line &&
  Number.isSafeInteger(r.end.character) && r.start.character<r.end.character;
const accepted = (query:SemanticQuery,uri:string) => typeof uri==='string' && /^file:\/\//i.test(uri) && query.accept(uri);
const usable = (query:SemanticQuery,item:CallHierarchyItem) => item && typeof item.name==='string' &&
  item.name.length && valid(item.selectionRange) && accepted(query,item.uri);
const point = (query:SemanticQuery) => ({textDocument:{uri:query.uri},position:query.position});

function asEntry(item:CallHierarchyItem):Entry {
  const {name,uri,selectionRange:range}=item;
  const file=vscode.workspace.asRelativePath(vscode.Uri.parse(uri),false);
  const line=range.start.line+1;
  return {uri,range,name,file,line,endLine:(item.range?.end?.line ?? range.end.line)+1,
    kind:callable(item)?'function':'global',declaration:false,data:{name:identifier(name),file,line},
    hierarchy:item,clangd:'supplement'};
}

async function prepare(s:HostSymbol,query:SemanticQuery) {
  const cached=s.entry.hierarchy;
  if (cached && usable(query,cached) && identifier(cached.name)===identifier(s.entry.data.name) &&
      siteKey({uri:cached.uri,range:cached.selectionRange})===siteKey(s.entry)) { return cached; }
  const items=await query.request<CallHierarchyItem[] | null>('textDocument/prepareCallHierarchy',point(query));
  if (query.stale() || !Array.isArray(items)) { return; }
  const candidates=items.filter(item=>usable(query,item));
  const sameName=(item:CallHierarchyItem)=>identifier(item.name)===identifier(s.entry.data.name);
  const key=(item:CallHierarchyItem)=>siteKey({uri:item.uri,range:item.selectionRange});
  const definition=siteKey(s.entry), declaration=declarationKey(s);
  // A unique name match can still be a static in an unrelated source file.
  // A known prototype is an alternate anchor for the same native definition.
  const exact=candidates.filter(item=>sameName(item) && key(item)===definition);
  if (exact.length) { return exact.length===1 ? exact[0] : undefined; }
  const linked=declaration ? candidates.filter(item=>sameName(item) && key(item)===declaration) : [];
  return linked.length===1 ? linked[0] : undefined;
}

function lineText(doc:vscode.TextDocument | undefined, line:number) {
  return doc && !doc.isClosed && line<doc.lineCount ? doc.lineAt(line).text : '';
}

async function references(s:HostSymbol,query:SemanticQuery,config:WorkspaceAnalyzerConfig):Promise<RelationRow> {
  const rows=await query.request<Location[] | null>('textDocument/references',
    {...point(query),context:{includeDeclaration:false}});
  if (query.stale() || !Array.isArray(rows) || !rows.length) { return {}; }
  const excluded=new Set(config.excludedSymbols);
  // An LSP Location has no owner. If the user filters owners, don't silently
  // reintroduce positions filtered out of Norn's results as file-scope uses.
  const filtered=excluded.size>0 || config.excludeMacros;
  const owners=new Map<string,Entry>();
  let scanned=0;
  if (filtered) {
    const item=await prepare(s,query);
    if (!item || query.stale()) { return {}; }
    const calls=await query.request<CallHierarchyIncomingCall[] | null>('callHierarchy/incomingCalls',{item});
    if (query.stale() || !Array.isArray(calls)) { return {}; }
    for (const edge of calls) {
      if (++scanned%256===0) { await yieldTurn(); if (query.stale()) { return {}; } }
      const from=edge?.from;
      if (!usable(query,from) || !Array.isArray(edge.fromRanges) ||
          (config.excludeMacros && from.kind===15) ||
          excluded.has(from.name) || excluded.has(identifier(from.name))) { continue; }
      const owner=asEntry(from);
      for (const range of edge.fromRanges) {
        if (++scanned%256===0) { await yieldTurn(); if (query.stale()) { return {}; } }
        if (valid(range)) { owners.set(siteKey({uri:from.uri,range}),owner); }
        if (owners.size>=4*config.maxReferences) { break; }
      }
      if (owners.size>=4*config.maxReferences) { break; }
    }
  }
  const open=new Map(vscode.workspace.textDocuments.map(d=>[uriKey(d.uri.toString()),d]));
  const seen=new Set<string>([siteKey(s.entry)]);
  const declaration=declarationKey(s);
  if (declaration) { seen.add(declaration); }
  const local=s.entry.kind==='local' || s.entry.kind==='parameter';
  const localFile=local ? uriKey(s.entry.uri) : undefined;
  const uses:Use[]=[];
  for (const site of rows) {
    if (++scanned%256===0) { await yieldTurn(); if (query.stale()) { return {}; } }
    if (!valid(site?.range) || !accepted(query,site.uri)) { continue; }
    if (local) {
      const {start}=site.range, {end}=s.entry.range;
      if (uriKey(site.uri)!==localFile || start.line<end.line ||
          (start.line===end.line && start.character<end.character)) { continue; }
    }
    const key=siteKey(site);
    const owner=owners.get(key);
    if (seen.has(key) || (filtered && !owner) || (excluded.size && excluded.has(fileNameFromUri(site.uri)))) { continue; }
    seen.add(key);
    // Don't open hundreds of source files just to classify references.
    const text=lineText(open.get(uriKey(site.uri)),site.range.start.line);
    // clangd may include a base class's virtual declarations with an
    // override. They are not uses of the derived method.
    if (s.isFunction && /\bvirtual\b[^;{}()"']*$/.test(text.slice(0,site.range.start.character)) &&
        /^\s*\([^;{}]*\)[^;{}]*;/.test(text.slice(site.range.end.character))) { continue; }
    uses.push({site,owner,text,clangd:'supplement'});
    if (uses.length>config.maxReferences) { break; }
  }
  return {uses};
}

// clangd's call hierarchy is based on references, including taking a
// function's address. Require a call expression at the reported position.
// Leave unrecognized spellings in the references view.
function isCall(target:CallHierarchyItem,range:Range,line:(n:number)=>string) {
  const {start,end}=range;
  const text=line(start.line);
  if (end.character>text.length) { return false; }
  const token=text.slice(start.character,end.character);
  const name=identifier(target.name);
  const op=/^operator\s*(\W+)$/.exec(name)?.[1];
  if (op && (token===op || (token==='[' && op==='[]') || (token==='(' && op==='()'))) { return true; }
  if (token!==name && !(op && token==='operator')) { return false; }
  const skipTrivia=(text:string)=>text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,' ').trimStart();
  let rest=skipTrivia(text.slice(end.character,end.character+512));
  for (let i=1;i<=2 && !rest;i++) {
    rest=skipTrivia(line(start.line+i).slice(0,512));
  }
  if (op && token==='operator' && rest.startsWith(op)) { rest=rest.slice(op.length).trimStart(); }
  if (rest[0]==='<') {
    let depth=1, i=1;
    for (;i<rest.length && depth;i++) {
      if (rest[i]==='<') { depth++; }
      if (rest[i]==='>') { depth--; }
    }
    rest=rest.slice(i).trimStart();
  }
  return rest.startsWith('(') || (target.kind===9 && rest.startsWith('{'));
}

interface Candidate {
  symbol:CallHierarchyItem;
  target:CallHierarchyItem;
  uri:string;
  ranges:Range[];
  sites:Location[];
}

async function checkCalls(candidates:Candidate[],query:SemanticQuery) {
  const byFile=new Map<string,Candidate[]>();
  for (const edge of candidates) {
    const key=uriKey(edge.uri);
    const group=byFile.get(key);
    if (group) { group.push(edge); } else { byFile.set(key,[edge]); }
  }
  const open=new Map(vscode.workspace.textDocuments.map(d=>[uriKey(d.uri.toString()),d]));
  // Bound supplemental I/O independently of the potentially unbounded
  // incomingCalls response. Never open, synchronize or focus a document.
  let bytesLeft=8*1024*1024, closed=0;
  const groups=[...byFile].filter(([key])=>open.has(key) || closed++ < 64);
  const checkFile=async ([key,group]:[string,Candidate[]])=>{
    const doc=open.get(key);
    let line=(n:number)=>lineText(doc,n);
    if (!doc) {
      if (bytesLeft<=0) { return; }
      try {
        const uri=vscode.Uri.parse(group[0].uri);
        const stat=await vscode.workspace.fs.stat(uri);
        if (query.stale() || stat.type!==vscode.FileType.File || !Number.isSafeInteger(stat.size) ||
            stat.size<=0 || stat.size>Math.min(bytesLeft,1024*1024)) { return; }
        bytesLeft-=stat.size;
        const contents=await vscode.workspace.fs.readFile(uri);
        if (query.stale() || contents.byteLength!==stat.size) { return; }
        const lines=new TextDecoder('utf-8',{fatal:true}).decode(contents).split(/\r\n?|\n/);
        line=n=>lines[n] ?? '';
      } catch { return; }
    }
    let scanned=0;
    for (const edge of group) {
      for (const range of edge.ranges) {
        if (++scanned%256===0) { await yieldTurn(); if (query.stale()) { return; } }
        if (valid(range) && isCall(edge.target,range,line)) { edge.sites.push({uri:edge.uri,range}); }
      }
    }
  };
  for (let i=0;i<groups.length && !query.stale();i+=4) {
    await Promise.all(groups.slice(i,i+4).map(checkFile));
  }
}

// A header can borrow an incompatible command (e.g. an assembler's).
// Probe at most two source units, never infer identity from the name.
export async function retryInSource(s:HostSymbol,direction:Direction,query:SemanticQuery,
                                    config:WorkspaceAnalyzerConfig,sites:Location[]):Promise<RelationRow> {
  const name=s.entry.data.name;
  const candidates:SemanticQuery[]=[];
  let cold:Location|undefined;
  for (const site of sites) {
    if (query.stale()) { return {}; }
    if (!valid(site?.range) || !accepted(query,site.uri)) { continue; }
    const use=query.atUse?.(site,name);
    if (use) { candidates.push(use); }
    else if (site.compileContext==='listed') { cold ??= site; }
    if (candidates.length===2) { break; }
  }
  for (let i=0;i<2 && !query.stale();i++) {
    const use=candidates[i] ?? (cold && await query.loadUse?.(cold,name));
    if (!use) { break; }
    if (!candidates[i]) { cold=undefined; }
    const info=await use.request<{name:string;definitionRange?:Location;declarationRange?:Location}[]>(
      'textDocument/symbolInfo',point(use)).catch(()=>undefined);
    if (use.stale() || !Array.isArray(info) || info.length!==1 || info[0]?.name!==name) { continue; }
    const def=asSymbolLocation(info[0].definitionRange);
    if (!def || !accepted(use,def.uri) || siteKey(def)!==siteKey(s.entry) ||
        def.range.end.character!==s.entry.range.end.character) { continue; }
    // clangd's call hierarchy can be anchored on a separate prototype.
    // Accept only the one paired with this definition in the source AST.
    const decl=asSymbolLocation(info[0].declarationRange);
    const declaration=decl && accepted(use,decl.uri) ? {
      uri:decl.uri,startLine:decl.range.start.line,startCharacter:decl.range.start.character,
      endLine:decl.range.end.line,endCharacter:decl.range.end.character,
    } : undefined;
    const result=await queryRelations({...s,entry:{...s.entry,hierarchy:undefined},declaration},direction,use,config);
    if (!use.stale() && (result.uses?.length || result.entries?.length)) { return result; }
  }
  return {};
}

/** Resolve one explicitly requested relation level, never its descendants. */
export async function queryRelations(s:HostSymbol,direction:Direction,query:SemanticQuery,
                                     config:WorkspaceAnalyzerConfig):Promise<RelationRow> {
  if (query.stale() || s.isLabel || (config.excludeMacros && s.isMacro)) { return {}; }
  if (direction==='references') { return references(s,query,config); }
  if (!s.isFunction) { return {}; }
  const item=await prepare(s,query);
  if (query.stale() || !item || !callable(item)) { return {}; }
  const incoming=direction==='callers';
  const method=incoming?'callHierarchy/incomingCalls':'callHierarchy/outgoingCalls';
  const edges=await query.request<(CallHierarchyIncomingCall | CallHierarchyOutgoingCall)[] | null>(method,{item});
  if (query.stale() || !Array.isArray(edges)) { return {}; }
  const excluded=new Set(config.excludedSymbols);
  const candidates:Candidate[]=[];
  let budget=4*(incoming?config.maxReferences:config.maxRelationNodes), scanned=0;
  for (const edge of edges) {
    if (++scanned%256===0) { await yieldTurn(); if (query.stale()) { return {}; } }
    if (!edge || !Array.isArray(edge.fromRanges) || !edge.fromRanges.length) { continue; }
    const symbol='from' in edge?edge.from:edge.to;
    if (!usable(query,symbol) || !callable(symbol) || excluded.has(symbol.name) || excluded.has(identifier(symbol.name))) { continue; }
    // Validate and deduplicate before applying the visible site limit.
    const ranges=edge.fromRanges.slice(0,Math.min(budget,4*config.maxReferences));
    candidates.push({symbol,target:incoming?item:symbol,uri:incoming?symbol.uri:item.uri,ranges,sites:[]});
    budget-=ranges.length;
    if (budget<=0) { break; }
  }
  await checkCalls(candidates,query);
  if (query.stale()) { return {}; }
  const entries:Entry[]=[];
  const seen=new Set<string>();
  let left=config.maxReferences+1;
  for (const edge of candidates) {
    if (++scanned%256===0) { await yieldTurn(); if (query.stale()) { return {}; } }
    if (!edge.sites.length) { continue; }
    const entry=asEntry(edge.symbol);
    const key=targetKey(entry);
    const sites:Location[]=[];
    for (const site of edge.sites) {
      const id=key+'#'+siteKey(site);
      if (seen.has(id)) { continue; }
      seen.add(id);
      sites.push(site);
      if (sites.length===(incoming?left:config.maxReferences)) { break; }
    }
    if (!sites.length) { continue; }
    entries.push({...entry,sites});
    left-=sites.length;
    if ((incoming && left<=0) || entries.length>config.maxRelationNodes) { break; }
  }
  return {entries};
}

// Peer results are bounded at collection. Keep the native page intact until
// SymbolService has applied exclusions and the user's native sort order.
// The map belongs to this overlay only, never to a cached Norn/clangd object.
export function mergeRelations(native:RelationRow,peer:RelationRow,direction:Direction,
                               maxReferences=Infinity,root?:HostSymbol):RelationRow {
  const ranking:NonNullable<RelationRow['ranking']>=new Map();
  // A late native site can now confirm a hit that used to be a supplement.
  // When the semantic page is full, keep those hits in the peer's original
  // order so the new confirmation cannot evict a previously visible hit.
  const ranked=(row:RelationRow):RelationRow=>{
    if (direction==='callees' || ranking.size<=maxReferences ||
        ![...ranking].some(([site,rank])=>rank==='confirmed' && site.compileContext==='extra')) {
      return row;
    }
    const sites=peer.uses?.map(use=>use.site) ?? peer.entries?.flatMap(entry=>entry.sites ?? []) ?? [];
    const order=new Map(sites.map((site,i)=>[siteKey(site),i]));
    const peerOrder=new Map<Location,number>();
    for (const site of ranking.keys()) {
      const i=order.get(siteKey(site));
      if (i!==undefined) { peerOrder.set(site,i); }
    }
    return {...row,peerOrder};
  };
  if (direction==='references') {
    if (!peer.uses?.length) { return native; }
    let candidates=peer.uses;
    if (root && (root.entry.kind==='local' || root.entry.kind==='parameter')) {
      // A local's declaration range alone does not delimit its binding.
      const file=uriKey(root.entry.uri), line=root.entry.range.start.line+1;
      const owner=native.uses?.find(u=>u.owner?.kind==='function' && uriKey(u.owner.uri)===file &&
        u.owner.line<=line && u.owner.endLine>=line)?.owner;
      if (!owner) { return native; }
      candidates=candidates.filter(u=>uriKey(u.site.uri)===file && u.site.range.start.line<owner.endLine &&
        (!u.owner || targetKey(u.owner)===targetKey(owner))).map(u=>({...u,owner}));
    }
    const bySite=new Map(candidates.map(use=>[siteKey(use.site),use]));
    const owners=new Map<string,Entry>();
    const original=native.uses ?? [];
    const confirmed:Use[]=[],remaining:Use[]=[];
    for (const use of original) {
      if (bySite.delete(siteKey(use.site))) {
        ranking.set(use.site,'confirmed');
        confirmed.push(use);
      } else { remaining.push(use); }
      if (use.owner) { owners.set(targetKey(use.owner),use.owner); }
    }
    if (!bySite.size && confirmed.every((use,i)=>original[i]===use)) { return native; }
    // At overflow, preserve source order until the native page is known.
    const overflowing=original.length>maxReferences;
    const uses=overflowing ? original.slice() : confirmed;
    let added=0;
    for (const use of bySite.values()) {
      const owner=use.owner && owners.get(targetKey(use.owner));
      uses.push(owner?{...use,owner}:use);
      ranking.set(use.site,'supplement');
      if (++added>maxReferences) { break; }
    }
    return ranked({...native,uses:overflowing ? uses : uses.concat(remaining),ranking});
  }
  if (!peer.entries?.length) { return native; }
  const entries=[...native.entries ?? []];
  const indices=new Map<string,number>();
  const seen=new Map<string,Set<string>>();
  // An alternative requires positive, unique evidence at this exact call
  // site. Absence from a partial clangd response is never negative evidence.
  const targets=new Map<string,string|null>();
  const ambiguous=new Set<string>();
  const nativeIds=new Map<string,string>();
  for (const entry of entries) {
    if (!entry.data.symbolId || entry.viaMacro || entry.through || entry.pointer) { continue; }
    const key=targetKey(entry);
    if (nativeIds.has(key) && nativeIds.get(key)!==entry.data.symbolId) { ambiguous.add(key); }
    nativeIds.set(key,entry.data.symbolId);
  }
  const incoming=direction==='callers';
  const direct=(e:Entry)=>!e.viaMacro && !e.through && !e.pointer && e.kind==='function' && !e.declaration;
  const evidenceKey=(e:Entry,site:Location)=>incoming ? siteKey(site) : siteKey(site)+'#'+identifier(e.data.name);
  for (const entry of peer.entries) {
    if (!direct(entry)) { continue; }
    const key=targetKey(entry);
    for (const site of entry.sites ?? []) {
      const id=evidenceKey(entry,site);
      targets.set(id,ambiguous.has(key) || (targets.has(id) && targets.get(id)!==key) ? null : key);
    }
  }
  let changed=false;
  for (const [i,entry] of entries.entries()) {
    const key=targetKey(entry);
    if (!entry.viaMacro && !entry.through && !entry.pointer && !ambiguous.has(key)) { indices.set(key,i); }
    const sites=seen.get(key) ?? new Set<string>();
    const rankable=direct(entry) && !ambiguous.has(key);
    let copied:Location[]|undefined;
    for (const [j,site] of (entry.sites ?? []).entries()) {
      sites.add(siteKey(site));
      if (!rankable) { continue; }
      const target=targets.get(evidenceKey(entry,site));
      if (!target) { continue; }
      if (target===key) {
        ranking.set(site,'confirmed');
        // Without the context page this was a peer addition. Retain its
        // priority even if no other addition is left after deduplication.
        if (site.compileContext==='extra') { changed=true; }
      }
      else {
        // A single Location object can be shared by several overloads.
        // Only this particular edge should move to the alternatives.
        copied ??= entry.sites!.slice();
        copied[j]={...site};
        ranking.set(copied[j],'alternative');
        changed=true;
      }
    }
    if (copied) { entries[i]={...entry,sites:copied}; }
    seen.set(key,sites);
  }
  const additions=new Map<string,Location[]>();
  for (const entry of peer.entries) {
    const key=targetKey(entry);
    const known=seen.get(key) ?? new Set<string>();
    for (const site of entry.sites ?? []) {
      const id=siteKey(site);
      if (known.has(id)) { continue; }
      known.add(id);
      seen.set(key,known);
      let sites=additions.get(key);
      if (!sites) {
        const i=indices.get(key) ?? entries.length;
        const prior=entries[i];
        sites=prior?.sites?.slice() ?? [];
        entries[i]={...(prior ?? entry),sites,hierarchy:entry.hierarchy,clangd:'supplement'};
        additions.set(key,sites);
      }
      sites.push(site);
      ranking.set(site,'supplement');
    }
  }
  return additions.size || changed ? ranked({...native,entries,ranking}) : native;
}
