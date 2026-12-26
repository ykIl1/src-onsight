// Source Onsight adapter. Context display and configuration adapted from prvlI (MIT).
import * as vscode from 'vscode';
import { fileNameFromUri, locationKey } from './core';
import { ContextSnapshots } from './contextSnapshots';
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
function isLocal(s: HostSymbol) { return ['local','parameter'].includes(s.entry.kind); }
function toSymbol(e: Entry): HostSymbol {
  const definition=location(e);
  const isLabel=e.kind==='function' && /\.(s|asm)$/i.test(e.file);
  const tags:string[]=[];
  if (e.viaMacro) { tags.push('宏 ' + e.viaMacro); }
  if (e.through) { tags.push('经 ' + e.through); }
  if (e.pointer) { tags.push('函数指针'); }
  if (e.certain===false) { tags.push('候选'); }
  if (e.declaration) { tags.push('声明'); }
  const kindLabel=isLabel ? '汇编标签' : labels[e.kind] ?? e.kind;
  return {entry:e,key:locationKey(definition)+'|'+e.data.name,definition,name:e.name,
    kindId:e.kind,cKind:e.kind,kindLabel,isLabel,tags,
    isFunction:e.kind==='function',isVariable:['local','parameter','field','global'].includes(e.kind),
    isContainer:['class','enum','struct','union','namespace'].includes(e.kind),
    isTypedef:e.kind==='typedef',isMacro:e.kind==='macro',isEnum:e.kind.startsWith('enum'),
    isPrototype:e.declaration,isDefinition:!e.declaration,baseType:e.type,
    detail:e.file+':'+e.line,languageId:isLabel?'asm':/\.(c|h)$/.test(e.file)?'c':'cpp',
    fullRange:{startLine:e.line-1,endLine:Math.max(e.line,e.endLine??0)-1}};
}
function check(stale:()=>boolean) { if (stale()) { throw new AnalysisCancelledError(); } }
interface Use { owner?: Entry; site:Location; text:string; call?:boolean }
function roleAt(text:string, at:number, end:number):HostNodeSite['role'] {
  if (/^\s*(?:\+\+|--|(?:>>|<<|[-+*/%&|^])?=(?!=))/.test(text.slice(end)) || /(?:\+\+|--)\s*$/.test(text.slice(0,at))) { return 'write'; }
  if (/(?:^|[^&])&\s*$/.test(text.slice(0,at))) { return 'address'; }
  return 'read';
}

export class SymbolService {
  private snapshots = new ContextSnapshots();
  private declarations = new Map<string, HostSymbol[]>();
  constructor(private index: ProjectIndex) {}
  clearCaches() { this.declarations.clear(); this.snapshots.releaseClosed(); }
  releaseDocument(document:vscode.TextDocument) { this.snapshots.release(document); }
  private async resolve(l: SourceLocation, enclosing=false) {
    const found=await this.index.ask<Entry[] | null>('source-onsight/resolve',{...pos(l),enclosing});
    if (!Array.isArray(found)) { return []; }
    const matches=found.map(toSymbol);
    const decl=matches.find(s=>s.entry.declaration);
    for (const s of matches) {
      if (!s.entry.declaration && decl) { s.declaration=decl.definition; }
      if (this.declarations.size>500) { this.declarations.clear(); }
      this.declarations.set(s.key,matches);
    }
    return matches;
  }
  async resolveEditorSymbol(editor:Pick<vscode.TextEditor,'document'|'selection'>, tracking:TrackingMode, manual:boolean, stale:()=>boolean) {
    const {document,selection}=editor;
    const p=selection.active;
    const point={uri:document.uri.toString(),startLine:p.line,startCharacter:p.character,endLine:p.line,endCharacter:p.character};
    const word=document.getWordRangeAtPosition(p,/\b[a-zA-Z_][a-zA-Z_0-9]*\b/);
    let matches=await this.resolve(point,tracking==='enclosing' && !manual);
    check(stale);
    if (!matches.length && !word) { matches=await this.resolve(point,true); }
    if (!matches.length) {
      if (!word) { throw new NoSymbolError(); }
      throw new NoDefinitionError(document.getText(word));
    }
    const defs=matches.filter(s=>!s.entry.declaration);
    const matchSymbols=defs.length?defs:matches;
    return {symbol:matchSymbols[0],matchSymbols,matches:matchSymbols.map((s,index)=>({
      index,label:s.name,kindLabel:s.kindLabel,detail:s.detail}))};
  }
  async refreshRoot(s:HostSymbol) {
    const current=await this.resolve(s.definition);
    const exact=current.find(m=>m.entry.data.name===s.entry.data.name && m.entry.kind===s.entry.kind);
    if (exact) { return exact; }
    if (isLocal(s)) { return s; }
    const hits=await this.index.ask<Entry[]>('si/search',{query:s.entry.data.name,limit:100},s.definition.uri);
    const closest=hits.filter(e=>e.file===s.entry.file && e.kind===s.entry.kind && e.data.name===s.entry.data.name)
      .sort((a,b)=>Math.abs(a.line-s.entry.line)-Math.abs(b.line-s.entry.line))[0];
    return closest ? toSymbol(closest) : s;
  }
  async findDeclarationFromReferences(s:HostSymbol,stale:()=>boolean) {
    if (isLocal(s) || s.declaration) { return; }
    const rows=this.declarations.get(s.key) ?? await this.resolve(s.definition);
    check(stale);
    const d=rows.find(r=>r.entry.declaration && r.key!==s.key);
    if (d) { s.declaration=d.definition; }
  }
  private filters() {
    const {excludedSymbols,excludeMacros,maxReferences}=readConfig();
    return {excludedSymbols,excludeMacros,siteLimit:maxReferences+1};
  }
  private related<T>(s:HostSymbol,mode:string,limit=readConfig().maxReferences+1,membersOnly=false) {
    return this.index.ask<T[]>('source-onsight/related',{...pos(s.definition),item:isLocal(s)?undefined:s.entry.data,mode,limit,membersOnly,...(mode==="references"?this.filters():{})});
  }
  private async relation(s:HostSymbol,direction:string) {
    const answer=await this.index.ask<{entries?:Entry[]}>('si/relation',{...pos(s.definition),
      item:isLocal(s)?undefined:s.entry.data,direction,sites:true,...(direction==="callers"?this.filters():{})});
    return answer?.entries ?? [];
  }
  async getReferences(s:HostSymbol,stale:()=>boolean,mode:'callers'|'references') {
    const config=readConfig();
    const items:HostReference[]=[];
    if (mode==='callers' && !isLocal(s)) {
      const callers=await this.relation(s,'callers');
      check(stale);
      for (const e of callers) {
        const caller=toSymbol(e);
        if (config.excludeMacros && e.viaMacro) { continue; }
        for (const site of e.sites??[]) {
          items.push({location:location(site),role:'call',lineText:'',caller,callerName:caller.name});
        }
      }
    } else {
      const uses=await this.related<Use>(s,'references');
      check(stale);
      for (const u of uses) {
        const caller=u.owner?toSymbol(u.owner):undefined;
        const l=location(u.site);
        const role=u.call?'call':s.isVariable?roleAt(u.text,l.startCharacter,l.endCharacter):'reference';
        items.push({location:l,role,lineText:u.text,caller,callerName:caller?.name??fileNameFromUri(l.uri)});
      }
    }
    const excluded=new Set(config.excludedSymbols);
    const valid=items.filter(i=>!excluded.has(i.callerName) && !(config.excludeMacros && i.caller?.isMacro));
    if (config.sortReferencesByFile) {
      valid.sort((a,b)=>a.location.uri.localeCompare(b.location.uri)||a.location.startLine-b.location.startLine);
    }
    return {items:valid.slice(0,config.maxReferences),truncated:valid.length>config.maxReferences};
  }
  async getCallees(s:HostSymbol,stale:()=>boolean) {
    const entries=await this.relation(s,'callees');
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
            targets=await this.relation(macro,'callees');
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
      symbol:toSymbol(e),count:e.lines?.length||1,siteName:e.viaMacro||e.through||e.data.name,
      sites:(e.sites??[]).map(site=>({location:location(site),role:'call' as const}))}));
  }
  async getType(s:HostSymbol,stale:()=>boolean) {
    const locations=await this.index.ask<Location[]>('textDocument/typeDefinition',pos(s.definition));
    check(stale);
    if (!locations?.length) { return undefined; }
    const matches=await this.resolve(location(locations[0]));
    return matches.find(sym=>sym.isContainer||sym.isTypedef);
  }
  async getMembers(s:HostSymbol,stale:()=>boolean) {
    const type=s.isVariable?await this.getType(s,stale):s;
    check(stale);
    if (!type) { return []; }
    const members=await this.related<Entry>(type,'members');
    check(stale);
    return members.map(toSymbol);
  }
  async getDerived(s:HostSymbol,stale:()=>boolean) {
    const list=await this.related<Entry>(s,'derived');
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
      if (!byName.has(field.name)) { byName.set(field.name,field); }
    }
    const refs=await this.related<Use>(s,'references',readConfig().maxReferences+1,true);
    const groups=new Map<string,{member:string;field?:HostSymbol;operator:string;sites:HostNodeSite[]}>();
    const max=readConfig().maxReferences;
    for (const ref of refs.slice(0,max)) {
      const l=location(ref.site);
      const m=/^\s*(->|\.)\s*([a-zA-Z_]\w*)/.exec(ref.text.slice(l.endCharacter));
      if (!m) { continue; }
      const [,operator,member]=m;
      const key=operator+member;
      const end=l.endCharacter+m[0].length;
      const start=end-member.length;
      if (!groups.has(key)) { groups.set(key,{member,operator,field:byName.get(member),sites:[]}); }
      groups.get(key)!.sites.push({location:{...l,startCharacter:start,endCharacter:end},role:roleAt(ref.text,start,end)});
    }
    return {items:[...groups.values()],truncated:refs.length>max};
  }
  async getDeclarationSites(s:HostSymbol) {
    const hits=this.declarations.get(s.key) ?? await this.resolve(s.definition);
    return hits.map(symbol=>({symbol,role:symbol.entry.declaration?'declaration':'definition'}));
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
  return {
    maxReferences: clampNumber(config.get<number>('maxReferences'), 300, 20, 2000),
    maxRelationNodes: clampNumber(config.get<number>('maxRelationNodes'), 500, 50, 5000),
    sortReferencesByFile: config.get<boolean>('sortReferencesByFile') ?? true,
    excludeMacros: config.get<boolean>('excludeMacros') ?? false,
    excludedSymbols: config.get<string[]>('excludedSymbols') ?? [],
    showLocations: config.get<boolean>('showLocations') ?? false,
    expandDuplicateBranches: config.get<boolean>('expandDuplicateBranches') ?? false,
    contextLineNumbers: config.get<boolean>('contextLineNumbers') ?? true,
    relationMaxNameLength: clampNumber(config.get<number>('relationMaxNameLength'), 64, 1, Number.MAX_SAFE_INTEGER),
    relationLineStyle: readLineStyle(config.get<string>('relationLineStyle')),
    relationSpacing: clampNumber(config.get<number>('relationSpacing'), 40, 18, 120),
    relationArrows: config.get<boolean>('relationArrows') ?? true,
    relationNodeShadow: config.get<boolean>('relationNodeShadow') ?? true,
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
