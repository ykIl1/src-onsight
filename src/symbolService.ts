// Source Onsight adapter. Context display and configuration adapted from prvlI (MIT).
import * as vscode from 'vscode';
import { fileNameFromUri, locationKey } from './core';
import { ContextSnapshots } from './contextSnapshots';
import { mergeDefinitions, semanticDefinitions } from './semanticDefinition';
import { mergeRelations, queryRelations, retryInSource } from './semanticRelations';
import { ProjectIndex, type Entry, type Location } from './projectIndex';
import type { SourceLocation, ContextMatchView, ContextViewKind, TrackingMode } from './protocol';
import type { HostSymbol, HostReference, HostNodeSite, HostContext, ContextFocus, WorkspaceAnalyzerConfig } from './internal';

const labels: Record<string,string> = {local:'局部变量',parameter:'参数',global:'全局变量',function:'函数',
  macro:'宏',typedef:'类型别名',struct:'结构体',union:'联合体',enum:'枚举',enum_const:'枚举常量',
  field:'字段',class:'类',namespace:'命名空间',file:'文件'};
function location(l: Location): SourceLocation {
  const {start,end}=l.range;
  return {uri:vscode.Uri.parse(l.uri).toString(),startLine:start.line,endLine:end.line,
    startCharacter:start.character,endCharacter:end.character};
}
function pos(l: SourceLocation) {
  return {textDocument:{uri:l.uri},position:{line:l.startLine,character:l.startCharacter}};
}
const supplemental=(s:HostSymbol)=>s.entry.clangd==='supplement' && !s.entry.data.symbolId && !s.nativeDeclaration;
export type Direction='references'|'callers'|'callees';
function isLocal(s: HostSymbol) { return ['local','parameter'].includes(s.entry.kind); }
function toSymbol(e: Entry): HostSymbol {
  const definition=location(e);
  const isLabel=e.kind==='function' && /\.(s|asm)$/i.test(e.file);
  const tags:string[]=[];
  if (e.viaMacro) { tags.push('宏 ' + e.viaMacro); }
  if (e.through) { tags.push('经 ' + e.through); }
  if (e.pointer) { tags.push('函数指针'); }
  if (e.certain===false) { tags.push('候选'); }
  if (e.clangd) { tags.push(e.clangd==='confirmed'?'clangd 确认':'clangd 补充'); }
  if (e.declaration) { tags.push('声明'); }
  const kindLabel=isLabel ? '汇编标签' : labels[e.kind] ?? e.kind;
  // Keep distinct presentation keys for separate roots and source locations,
  // even when a declaration and its definition share the semantic ID.
  return {entry:e,key:locationKey(definition)+'|'+e.data.name,definition,name:e.name,
    kindId:e.kind,cKind:e.kind,kindLabel,isLabel,tags,
    isFunction:e.kind==='function',isVariable:['local','parameter','field','global'].includes(e.kind),
    isContainer:['class','enum','struct','union','namespace'].includes(e.kind),
    isTypedef:e.kind==='typedef',isMacro:e.kind==='macro',isEnum:e.kind.startsWith('enum'),
    isPrototype:e.declaration,isDefinition:!e.declaration,baseType:e.type,
    detail:e.file+':'+e.line,languageId:isLabel?'asm':/\.(c|h)$/.test(e.file)?'c':'cpp',
    fullRange:{startLine:e.line-1,endLine:Math.max(e.line,e.endLine??0)-1}};
}
type QueryGuard = (()=>boolean) & {token?:vscode.CancellationToken};
function check(stale:()=>boolean) { if (stale()) { throw new AnalysisCancelledError(); } }
type AccessRole = 'read' | 'write' | 'address';
interface Use {
  owner?: Entry;
  site: Location;
  text: string;
  call?: boolean;
  clangd?: 'supplement';
  role?: AccessRole;
  member?: { name:string; operator:'.'|'->'; site:Location; role?:AccessRole };
}
export type RelationRow = {
  entries?:Entry[];
  uses?:Use[];
  ranking?:Map<Location,'confirmed'|'supplement'|'alternative'>;
  peerOrder?:Map<Location,number>;
};

export class SymbolService {
  private snapshots = new ContextSnapshots();
  private declarations = new Map<string, HostSymbol[]>();
  constructor(private index: ProjectIndex) {}
  clearCaches() { this.declarations.clear(); this.snapshots.releaseClosed(); }
  releaseDocument(document:vscode.TextDocument) { this.snapshots.release(document); }
  private async resolve(l: SourceLocation, enclosing=false, stale?: QueryGuard) {
    const found=await this.index.ask<Entry[] | null>('source-onsight/resolve',{...pos(l),enclosing},l.uri,stale?.token);
    if (stale) { check(stale); }
    if (!Array.isArray(found)) { return []; }
    const matches=found.map(toSymbol);
    const entities=new Map<string,HostSymbol[]>();
    for (const s of matches) {
      const id=s.entry.data.symbolId;
      if (!id) { continue; }
      const same=entities.get(id);
      if (same) { same.push(s); } else { entities.set(id,[s]); }
    }
    for (const s of matches) {
      const rows=s.entry.data.symbolId ? entities.get(s.entry.data.symbolId)! : matches;
      const decl=rows.find(d=>d.entry.declaration);
      if (!s.entry.declaration && decl) { s.declaration=decl.definition; }
      // Enclosing-symbol queries can return just the function body.
      // Only cache the complete list from an exact symbol lookup.
      if (!enclosing) {
        if (this.declarations.size>500) { this.declarations.clear(); }
        this.declarations.set(s.key,rows);
      }
    }
    return matches;
  }
  async resolveEditorSymbol(editor:Pick<vscode.TextEditor,'document'|'selection'>, tracking:TrackingMode, manual:boolean, stale:()=>boolean) {
    const {document,selection}=editor;
    const p=selection.active;
    const point={uri:document.uri.toString(),startLine:p.line,startCharacter:p.character,endLine:p.line,endCharacter:p.character};
    const word=document.getWordRangeAtPosition(p,/\b[a-zA-Z_][a-zA-Z_0-9]*\b/);
    let matches=await this.resolve(point,tracking==='enclosing' && !manual,stale);
    check(stale);
    if (!matches.length && !word) { matches=await this.resolve(point,true,stale); }
    if (!matches.length) {
      if (!word) { throw new NoSymbolError(); }
      throw new NoDefinitionError(document.getText(word));
    }
    const defs=matches.filter(s=>!s.entry.declaration);
    const matchSymbols=defs.length?defs:matches;
    return {symbol:matchSymbols[0],matchSymbols,matches:matchSymbols.map((s,index)=>({
      index,label:s.name,kindLabel:s.kindLabel,detail:s.detail}))};
  }
  async supplementDefinitions(doc:vscode.TextDocument,position:vscode.Position,native:HostSymbol[],stale:QueryGuard) {
    const range=doc.getWordRangeAtPosition(position,/\b[a-zA-Z_][a-zA-Z_0-9]*\b/);
    const entries=native.map(s=>s.entry);
    const key='definition:'+JSON.stringify(native.map(s=>s.key));
    const peers=await this.index.semantic(doc.uri.toString(),position,key,
      query=>semanticDefinitions(query,entries,range && doc.getText(range)),stale.token);
    if (!peers?.length || stale()) { return; }
    const merged=mergeDefinitions(entries,peers);
    const matchSymbols=merged.map(e=>{
      const symbol=toSymbol(e);
      const existing=native.find(s=>s.key===symbol.key);
      if (existing) { return existing; }
      const prototypes=native.filter(n=>n.entry.data.name===e.data.name);
      if (e.kind==='function' && !e.declaration && prototypes.length===1 &&
          prototypes[0].isFunction && prototypes[0].entry.declaration) {
        symbol.nativeDeclaration=prototypes[0];
        symbol.declaration=prototypes[0].definition;
      }
      return symbol;
    });
    return {symbol:matchSymbols[0],matchSymbols,confirmedUse:peers.includes(merged[0]) && !!merged[0].clangd,
      matches:matchSymbols.map((s,index)=>({index,label:s.name,kindLabel:s.kindLabel,detail:s.detail}))};
  }
  async supplementRelations(s:HostSymbol,direction:Direction,stale:QueryGuard,anchor?:SourceLocation) {
    const target=isLocal(s) ? s.definition : anchor ?? s.definition;
    const config=readConfig();
    const peer=await this.index.semantic(target.uri,pos(target).position,'relations:'+direction+':'+s.key,
      async query=>{
        let row=await queryRelations(s,direction,query,config);
        if (!row.entries?.length && !row.uses?.length && !stale() && !query.stale() && query.atUse &&
            direction!=='callees' && !anchor && s.isFunction && !s.isPrototype && s.entry.data.symbolId &&
            !s.entry.viaMacro && !s.entry.through && !s.entry.pointer &&
            /\.(?:h|hh|hpp|hxx|h\+\+|ipp|inl|tcc)$/i.test(s.entry.file) && /^[a-zA-Z_]\w*$/.test(s.entry.data.name)) {
          const sites=await this.index.ask<Location[]>('source-onsight/contextSites',
            {...pos(s.definition),item:s.entry.data,...this.filters()},s.definition.uri,stale.token);
          if (!stale() && Array.isArray(sites)) { row=await retryInSource(s,direction,query,config,sites); }
        }
        if (direction==='references') {
          // Lexical ownership is checked again during merging. Standard
          // reads must never expose unverified local or filtered uses.
          query.retainLocations?.('textDocument/references',isLocal(s) ? [] : row.uses?.map(u=>u.site) ?? []);
        }
        return row;
      },stale.token);
    if (stale() || !(peer?.entries?.length || peer?.uses?.length)) { return; }
    const native:RelationRow=direction==='references'
      ? {uses:await this.related<Use>(s,direction,undefined,false,stale)}
      : {entries:await this.relation(s,direction,stale)};
    if (stale()) { return; }
    const merged=mergeRelations(native,peer,direction,config.maxReferences,s);
    if (merged===native) { return; }
    // clangd returns bare Locations. Look up only the surviving additions in
    // Norn, without modifying either provider's cached rows or opening files.
    if (s.isVariable && merged.uses) {
      const sites=merged.uses.filter(u=>u.clangd==='supplement').map(u=>u.site);
      if (sites.length) {
        const roles=await this.index.ask<(AccessRole|null)[]>('source-onsight/referenceRoles',
          {sites},s.definition.uri,stale.token).catch(()=>undefined);
        if (stale()) { return; }
        if (roles?.length===sites.length) {
          let i=0;
          return {...merged,uses:merged.uses.map(u=>u.clangd==='supplement' ? {...u,role:roles[i++] ?? undefined} : u)};
        }
      }
    }
    return merged;
  }
  async refreshRoot(s:HostSymbol) {
    const current=await this.resolve(s.definition);
    const same=(entry:Entry)=>s.entry.data.symbolId
      ? entry.data.symbolId===s.entry.data.symbolId && entry.declaration===s.entry.declaration
      : entry.data.name===s.entry.data.name && entry.kind===s.entry.kind;
    const exact=current.find(m=>same(m.entry));
    if (exact) { return exact; }
    if (isLocal(s)) { return s; }
    const hits=await this.index.ask<Entry[]>('si/search',{query:s.entry.data.name,limit:100},s.definition.uri);
    const closest=hits.filter(e=>e.file===s.entry.file && same(e))
      .sort((a,b)=>Math.abs(a.line-s.entry.line)-Math.abs(b.line-s.entry.line))[0];
    return closest ? toSymbol(closest) : s;
  }
  async findDeclarationFromReferences(s:HostSymbol,stale:()=>boolean) {
    if (isLocal(s) || s.isPrototype || s.declaration || supplemental(s)) { return; }
    const rows=this.declarations.get(s.key) ?? await this.resolve(s.definition,false,stale);
    check(stale);
    const d=rows.find(r=>r.entry.declaration && (!s.entry.data.symbolId || s.entry.data.symbolId===r.entry.data.symbolId));
    if (d) { s.declaration=d.definition; }
  }
  private filters() {
    const {excludedSymbols,excludeMacros,maxReferences}=readConfig();
    return {excludedSymbols,excludeMacros,siteLimit:maxReferences+1,compileContext:true};
  }
  private relatedParams(s:HostSymbol,mode:string,limit=readConfig().maxReferences+1,membersOnly=false) {
    s=s.nativeDeclaration ?? s;
    return {...pos(s.definition),item:isLocal(s)?undefined:s.entry.data,mode,limit,membersOnly,...(mode==="references"?this.filters():{})};
  }
  private related<T>(s:HostSymbol,mode:string,limit?:number,membersOnly=false,stale?:QueryGuard) {
    if (supplemental(s)) { return Promise.resolve<T[]>([]); }
    return this.index.ask<T[]>('source-onsight/related',this.relatedParams(s,mode,limit,membersOnly),s.definition.uri,stale?.token);
  }
  private relationParams(s:HostSymbol,direction:string) {
    s=s.nativeDeclaration ?? s;
    return {...pos(s.definition),item:isLocal(s)?undefined:s.entry.data,direction,sites:true,
      ...(direction==="callers"?this.filters():{})};
  }
  private async relation(s:HostSymbol,direction:string,stale:QueryGuard) {
    if (supplemental(s)) { return []; }
    const answer=await this.index.ask<RelationRow>('si/relation',this.relationParams(s,direction),s.definition.uri,stale.token);
    return answer?.entries ?? [];
  }
  async prefetch(symbols:HostSymbol[],mode:'callers'|'callees'|'references',stale:QueryGuard) {
    check(stale);
    const rows=new Map<string,RelationRow>();
    symbols=symbols.filter(s=>!supplemental(s));
    if (!symbols.length) { return rows; }
    const uri=symbols[0].definition.uri;
    if (mode==='references') {
      const requests=symbols.map(s=>this.relatedParams(s,mode));
      const answers=await this.index.ask<Use[][]>('source-onsight/relatedBatch',{requests},uri,stale.token);
      check(stale);
      symbols.forEach((s,i)=>rows.set(s.key,{uses:answers[i]}));
    } else {
      const requests=symbols.map(s=>this.relationParams(s,mode));
      const answers=await this.index.ask<RelationRow[]>('source-onsight/relationBatch',{requests},uri,stale.token);
      check(stale);
      symbols.forEach((s,i)=>rows.set(s.key,answers[i]));
    }
    return rows;
  }
  async getReferences(s:HostSymbol,stale:QueryGuard,mode:'callers'|'references',row?:RelationRow) {
    const config=readConfig();
    const items:HostReference[]=[], additions:HostReference[]=[];
    const contextual=new Set<HostReference>(), overflow:HostReference[]=[];
    const order=row?.peerOrder && new Map<HostReference,number>();
    const push=(ref:HostReference,site:Location)=>{
      const rank=row?.ranking?.get(site);
      order?.set(ref,row?.peerOrder?.get(site) ?? Infinity);
      if (rank==='alternative') { ref.alternative=true; }
      else if (rank) { ref.clangd=rank; }
      if (site.compileContext) { contextual.add(ref); }
      (rank==='supplement'?additions:site.compileContext==='extra'?overflow:items).push(ref);
    };
    if (mode==='callers' && !isLocal(s)) {
      const callers=row?.entries ?? await this.relation(s,'callers',stale);
      check(stale);
      for (const e of callers) {
        const caller=toSymbol(e);
        if (config.excludeMacros && e.viaMacro) { continue; }
        for (const site of e.sites??[]) {
          push({location:location(site),role:'call',lineText:'',caller,callerName:caller.name},site);
        }
      }
    } else {
      const uses=row?.uses ?? await this.related<Use>(s,'references',undefined,false,stale);
      check(stale);
      for (const u of uses) {
        const caller=u.owner?toSymbol(u.owner):undefined;
        const l=location(u.site);
        const role=u.call?'call':s.isVariable ? u.role ?? 'reference' : 'reference';
        push({location:l,role,lineText:u.text,caller,clangd:u.clangd,callerName:caller?.name??fileNameFromUri(l.uri)},u.site);
      }
    }
    const excluded=new Set(config.excludedSymbols);
    const allowed=(i:HostReference)=>!excluded.has(i.callerName) && !(config.excludeMacros && i.caller?.isMacro);
    const valid=items.filter(allowed), limit=config.maxReferences;
    const byFile=(a:HostReference,b:HostReference)=>a.location.uri.localeCompare(b.location.uri)||a.location.startLine-b.location.startLine;
    if (config.sortReferencesByFile) { valid.sort(byFile); }
    const native=valid.slice(0,limit);
    const promote=overflow.length>0 || (valid.length>limit && contextual.has(valid[limit]) &&
      native.some(r=>!contextual.has(r)));
    if (!row?.ranking && !promote) { return {items:native,truncated:valid.length>limit}; }
    // Keep every previously displayed position reachable. Use the exact
    // native page (including its tie order), not the unsorted limit+1 rows.
    const extra=additions.filter(allowed);
    const candidates=overflow.filter(allowed);
    if (config.sortReferencesByFile) { candidates.sort(byFile); }
    const confirmed=valid.filter(r=>r.clangd==='confirmed');
    const peers=candidates.filter(r=>r.clangd==='confirmed').concat(extra);
    if (order && confirmed.length+peers.length>limit) {
      peers.sort((a,b)=>order.get(a)!-order.get(b)!);
    }
    const active=(r:HostReference)=>contextual.has(r) && !r.clangd && !r.alternative;
    const listed=promote ? valid.filter(active).concat(candidates.filter(active)) : [];
    const others=native.filter(r=>!r.clangd && !r.alternative && !(promote && active(r)));
    const preferred=confirmed.concat(peers,listed,others).slice(0,limit);
    const visible=new Set(preferred);
    // Keep both the old page and the native context page reachable if a
    // later semantic overlay displaces one of the newly promoted sites.
    const retained=new Set(native.concat(candidates));
    if (promote) {
      // A listed row at the limit+1 sentinel can make it onto the
      // context page even when it didn't make the original sorted page.
      for (const ref of valid) { if (contextual.has(ref) || ref.clangd==='confirmed') { retained.add(ref); } }
    }
    const alternatives=[...retained].filter(r=>!visible.has(r));
    for (const ref of alternatives) { ref.alternative=true; }
    if (config.sortReferencesByFile) {
      preferred.sort((a,b)=>Number(!!b.clangd)-Number(!!a.clangd)||byFile(a,b));
    }
    const original=promote && !row?.ranking
      ? native.map(r=>r.alternative?{...r,alternative:undefined}:r) : undefined;
    return {items:preferred,alternatives,original,truncated:valid.length>limit || candidates.length>0 || extra.some(r=>!visible.has(r))};
  }
  async getCallees(s:HostSymbol,stale:QueryGuard,row?:RelationRow) {
    const entries=row?.entries ?? await this.relation(s,'callees',stale);
    check(stale);
    const exclude=readConfig().excludeMacros;
    // Norn reports the macro itself as the immediate callee, but walks
    // through the macro on incoming requests. Follow its native outgoing
    // edges and retain the originating call site for the reverse view.
    const expanded:Entry[]=[];
    const children = new Map<string,Entry[]>();
    let budget = 8000;
    const walk = async (edge:Entry, source:Entry, path:string[], seen:Set<string>):Promise<void> => {
      check(stale);
      if (--budget<0 || expanded.length>=2000) { return; }
      if (edge.kind==='macro') {
        if (exclude) { return; }
        const macro=toSymbol(edge);
        if (seen.has(macro.key)) { return; }
        if (path.length<6 && children.size<128) {
          let targets=children.get(macro.key);
          if (!targets) {
            targets=await this.relation(macro,'callees',stale);
            check(stale);
            children.set(macro.key,targets);
          }
          if (targets.length) {
            const visited=new Set([...seen,macro.key]);
            for (const t of targets) {
              if (budget<=0 || expanded.length>=2000) { break; }
              await walk(t,source,[...path,edge.data.name],visited);
            }
            return;
          }
        }
      }
      if (exclude && edge.viaMacro) { return; }
      expanded.push(path.length ? {...edge,sites:source.sites,lines:source.lines,viaMacro:path.join(' → '),
        certain:source.certain!==false && edge.certain!==false} : edge);
    };
    for (const e of entries) { await walk(e,e,[],new Set()); }
    return expanded.map(e=>({
      symbol:toSymbol(e),count:e.sites?.length||e.lines?.length||1,siteName:e.viaMacro||e.through||e.data.name,
      sites:(e.sites??[]).map(site=>({location:location(site),role:'call' as const,
        alternative:row?.ranking?.get(site)==='alternative' || undefined}))}));
  }
  async getType(s:HostSymbol,stale:QueryGuard) {
    if (supplemental(s)) { return; }
    const locations=await this.index.ask<Location[]>('textDocument/typeDefinition',pos(s.definition),s.definition.uri,stale.token);
    check(stale);
    if (!locations?.length) { return undefined; }
    const matches=await this.resolve(location(locations[0]),false,stale);
    return matches.find(sym=>sym.isContainer||sym.isTypedef);
  }
  async getMembers(s:HostSymbol,stale:()=>boolean) {
    const type=s.isVariable?await this.getType(s,stale):s;
    check(stale);
    if (!type) { return []; }
    const members=await this.related<Entry>(type,'members',undefined,false,stale);
    check(stale);
    return members.map(toSymbol);
  }
  async getDerived(s:HostSymbol,stale:()=>boolean) {
    const list=await this.related<Entry>(s,'derived',undefined,false,stale);
    check(stale);
    return list.map(toSymbol);
  }
  async getInstances(s:HostSymbol) {
    const list=await this.related<Entry>(s,'instances');
    return list.map(e=>({symbol:toSymbol(e),isField:e.kind==='field'}));
  }
  async getMemberUses(s:HostSymbol) {
    const fields=await this.getMembers(s,()=>false);
    const byName=new Map<string,HostSymbol>();
    for (const field of fields) {
      const name=field.entry.data.name;
      if (!byName.has(name)) { byName.set(name,field); }
    }
    const refs=await this.related<Use>(s,'references',readConfig().maxReferences+1,true);
    const groups=new Map<string,{member:string;field?:HostSymbol;operator:string;sites:HostNodeSite[]}>();
    const max=readConfig().maxReferences;
    for (const ref of refs.slice(0,max)) {
      if (!ref.member) { continue; }
      const {name:member,operator,site,role}=ref.member;
      const key=operator+member;
      if (!groups.has(key)) { groups.set(key,{member,operator,field:byName.get(member),sites:[]}); }
      groups.get(key)!.sites.push({location:location(site),role:role ?? 'reference'});
    }
    return {items:[...groups.values()],truncated:refs.length>max};
  }
  async getDeclarationSites(s:HostSymbol): Promise<{symbol:HostSymbol;role:'declaration'|'definition'}[]> {
    const hits=s.nativeDeclaration?[s,s.nativeDeclaration]:supplemental(s)?[s]:this.declarations.get(s.key) ?? await this.resolve(s.definition);
    return hits.filter(m=>!s.entry.data.symbolId || m.entry.data.symbolId===s.entry.data.symbolId)
      .map(symbol=>({symbol,role:symbol.entry.declaration?'declaration':'definition'}));
  }

  async getContext(
    symbol: HostSymbol,
    view: ContextViewKind,
    matchSymbols: HostSymbol[],
    matches: ContextMatchView[],
    activeMatch: number,
    isStale: () => boolean,
    focus?: ContextFocus,
  ): Promise<HostContext> {
    const typeSymbol = symbol.isVariable ? await this.getType(symbol, isStale) : undefined;
    let displaySymbol = symbol;
    let location = focus?.location ?? symbol.definition;
    if (!focus && view === 'declaration' && symbol.declaration) {
      location = symbol.declaration;
    } else if (!focus && view === 'type' && typeSymbol) {
      displaySymbol = typeSymbol;
      location = typeSymbol.definition;
    }

    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(location.uri));
    const targetLocation = focus?.targetLocation ?? location;
    const targetName = focus?.targetName ?? displaySymbol.name;
    check(isStale);
    const aligned = targetLocation;
    // Source Onsight-style context is a scrollable view of the whole file. The
    // initial scroll position is the target line, but the user can freely
    // scroll to any other line in the same file.
    const startLine = 0;
    const endLine = Math.max(0, document.lineCount - 1);
    const snapshot = this.snapshots.get(document);

    const availableViews: ContextViewKind[] = ['definition'];
    if (symbol.declaration) {
      availableViews.push('declaration');
    }
    if (typeSymbol) {
      availableViews.push('type');
    }

    return {
      symbol,
      targetName,
      focusLocation: focus?.location,
      notice:displaySymbol.entry.clangd==='supplement'?'clangd 补充':undefined,
      fileUri: location.uri,
      matches,
      activeMatch,
      activeView: availableViews.includes(view) ? view : 'definition',
      availableViews,
      lines: snapshot.lines,
      contentId: snapshot.id,
      startLine,
      endLine,
      targetStartLine: aligned.startLine,
      targetEndLine: aligned.endLine,
      targetStartCharacter: aligned.startCharacter,
      targetEndCharacter: aligned.endCharacter,
      truncatedTop: false,
      truncatedBottom: false,
      totalLines: document.lineCount,
      languageId: document.languageId,
      typeSymbol,
    };
  }
}
export class NoSymbolError extends Error {
  constructor(message = '当前光标未位于函数名或变量名上。') {
    super(message);
    this.name = 'NoSymbolError';
  }
}

export class NoDefinitionError extends Error {
  constructor(public readonly word: string) {
    super(`未找到 “${word}” 的定义。`);
    this.name = 'NoDefinitionError';
  }
}

export class AnalysisCancelledError extends Error {
  constructor() {
    super('Analysis cancelled');
    this.name = 'AnalysisCancelledError';
  }
}
export function readConfig(): WorkspaceAnalyzerConfig {
  const config = vscode.workspace.getConfiguration('source-onsight');
  const showReadWrite = config.get<boolean>('showReadWrite') === true;
  return {
    maxReferences: clampNumber(config.get<number>('maxReferences'), 300, 20, 2000),
    maxRelationNodes: clampNumber(config.get<number>('maxRelationNodes'), 500, 50, 5000),
    sortReferencesByFile: config.get<boolean>('sortReferencesByFile') ?? true,
    excludeMacros: config.get<boolean>('excludeMacros') ?? false,
    excludedSymbols: config.get<string[]>('excludedSymbols') ?? [],
    showLocations: config.get<boolean>('showLocations') ?? false,
    showNodeIcons: config.get<boolean>('showNodeIcons') ?? false,
    showNodeFileNames: config.get<boolean>('showNodeFileNames') ?? false,
    alwaysShowCallLines: showReadWrite || config.get<boolean>('alwaysShowCallLines') === true,
    showReadWrite,
    showReadWriteCounts: config.get<boolean>('showReadWriteCounts') ?? false,
    expandDuplicateBranches: config.get<boolean>('expandDuplicateBranches') ?? false,
    contextLineNumbers: config.get<boolean>('contextLineNumbers') ?? true,
    relationMaxNameLength: clampNumber(config.get<number>('relationMaxNameLength'), 64, 1, Number.MAX_SAFE_INTEGER),
    relationLineStyle: readLineStyle(config.get<string>('relationLineStyle')),
    relationSpacing: clampNumber(config.get<number>('relationSpacing'), 20, 18, 120),
    relationArrows: config.get<boolean>('relationArrows') ?? true,
    relationNodeShadow: config.get<boolean>('relationNodeShadow') ?? false,
  };
}

function readLineStyle(value: unknown): 'elbow' | 'curve' | 'direct' {
  if (value === 'curve' || value === 'direct') {
    return value;
  }
  return 'elbow';
}

function clampNumber(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}
