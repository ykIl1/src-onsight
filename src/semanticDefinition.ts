import * as vscode from 'vscode';
import type { CallHierarchyItem, LocationLink } from 'vscode-languageclient/node';
import type { Entry, Location } from './projectIndex';
import type { SemanticQuery } from './semantic';
import { asSymbolLocation, normalizeUriForComparison } from './core';
import { documentSymbols } from './semanticSymbols';

const startKey=(hit:Location)=>normalizeUriForComparison(hit.uri)+'#'+hit.range.start.line+':'+hit.range.start.character;
const matches=(e:Entry,word?:string)=>!word || e.data.name===word || (word==='operator' && e.data.name.startsWith('operator'));
const local=(e:Entry)=>e.kind==='local' || e.kind==='parameter';

// clangd's definition request at a definition can intentionally toggle to
// the declaration. Never interpret this toggle as a new relation root.
function pinnedBinding(native:Entry[],uri:string,position:SemanticQuery['position'],word?:string) {
  if (native.some(local)) { return []; }
  const hits=native.filter(e=>{
    const {start,end}=e.range;
    return !e.declaration && matches(e,word) && start.line===position.line && start.character<=position.character &&
      position.character<end.character && normalizeUriForComparison(e.uri)===normalizeUriForComparison(uri);
  });
  if (!hits.length) { return; }
  // A workspace-wide name lookup may put an inactive overload or even a
  // different architecture first. Only a single spelled definition wins.
  const [hit]=hits;
  return hits.length===1 && hit!==native[0] && hit.kind==='function' && word===hit.data.name &&
    hit.range.end.line===position.line && hit.range.end.character-hit.range.start.character===word.length
    ? [hit] : [];
}

// clangd can report a declaration and definition as one symbol. A matching
// name alone cannot distinguish overloads, class members or static linkage.
// Require both anchors before using a new body with native relationships.
// VS Code may evict a previously parsed source buffer. For plain C
// external linkage only, clangd's USR identifies the function by name.
// Check that the sole indexed target is still a spelled, non-static body.
// Do not open a document, activate a service or scan the project.
async function externalCBody(query:SemanticQuery,loc:Location,name:string) {
  if (!query.uri.endsWith('.c') || !loc.uri.endsWith('.c') || !/^[A-Za-z_]\w*$/.test(name) ||
      loc.range.end.character-loc.range.start.character!==name.length ||
      !vscode.workspace.textDocuments.some(d=>d.uri.toString()===query.uri && d.languageId==='c')) { return false; }
  const uri=vscode.Uri.parse(loc.uri);
  try {
    const stat=await vscode.workspace.fs.stat(uri);
    if (query.stale() || stat.type!==vscode.FileType.File || !Number.isSafeInteger(stat.size) ||
        stat.size<1 || stat.size>1024*1024) { return false; }
    const bytes=await vscode.workspace.fs.readFile(uri);
    if (query.stale() || bytes.byteLength!==stat.size ||
        vscode.workspace.textDocuments.some(d=>normalizeUriForComparison(d.uri.toString())===normalizeUriForComparison(loc.uri))) { return false; }
    const lines=new TextDecoder('utf-8',{fatal:true}).decode(bytes).split(/\r\n?|\n/);
    const {line,character}=loc.range.start;
    if (!lines[line] || character>lines[line].length || (character && !/\s|\*/.test(lines[line][character-1]))) { return false; }
    const from=Math.max(0,line-32);
    const prefix=lines.slice(from,line).concat(lines[line].slice(0,character)).join('\n');
    if (prefix.length>4096) { return false; }
    const plain=prefix.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|^[ \t]*#.*$/gm,' ');
    const boundary=Math.max(plain.lastIndexOf(';'),plain.lastIndexOf('}'));
    if (from && boundary<0) { return false; }
    if (new RegExp('\\bstatic\\b[^;{}]*\\b'+name+'\\s*\\(').test(plain)) { return false; }
    const header=plain.slice(boundary+1).trim();
    if (!header || /\b(?:static|typedef|return|if|while|switch)\b/.test(header) || !/^[\w\s*]+$/.test(header)) { return false; }
    const text=lines.slice(line,line+64).join('\n').slice(character,character+4096);
    return spellsBody(text,name);
  } catch { return false; }
}

interface SymbolInfo { usr?:string; id?:string; name?:string; declarationRange?:Location; definitionRange?:Location }
async function implementation(query:SemanticQuery,prototype:Entry,locations:Location[]) {
  const info=await query.request<SymbolInfo[]|null>('textDocument/symbolInfo',
    {textDocument:{uri:query.uri},position:query.position}).catch(()=>undefined);
  if (!Array.isArray(info) || info.length!==1 || info[0]?.name!==prototype.data.name) { return; }
  const decl=asSymbolLocation(info[0].declarationRange), def=asSymbolLocation(info[0].definitionRange);
  if (!decl || !query.accept(decl.uri) || startKey(decl)!==startKey(prototype)) { return; }
  if (def && query.accept(def.uri)) { return startKey(def); }
  // For another translation unit clangd may have a definition in its
  // index but no definitionRange in the current AST. Confirm the same
  // symbol ID and definition in the other buffer without opening it.
  const [loc]=locations;
  if (info[0].definitionRange || !info[0].id || locations.length!==1 || query.stale()) { return; }
  const key=normalizeUriForComparison(loc.uri);
  if (key===normalizeUriForComparison(query.uri)) { return; }
  const target=vscode.workspace.textDocuments.find(d=>!d.isClosed && normalizeUriForComparison(d.uri.toString())===key);
  if (!target) {
    const name=prototype.data.name;
    if (info[0].usr==='c:@F@'+name && await externalCBody(query,loc,name)) { return startKey(loc); }
    return;
  }
  const other=await query.request<SymbolInfo[]|null>('textDocument/symbolInfo',
    {textDocument:{uri:loc.uri},position:loc.range.start},target).catch(()=>undefined);
  if (!Array.isArray(other) || other.length!==1 || other[0]?.id!==info[0].id || other[0].name!==info[0].name) { return; }
  const body=asSymbolLocation(other[0].definitionRange);
  if (body && query.accept(body.uri)) { return startKey(body); }
}

// An unbound overload can only be offered as an alternative when the
// current buffer contains a definition, not just a declaration.
function hasBody(match:Entry,doc:vscode.TextDocument) {
  const {line,character}=match.range.start;
  if (doc.isClosed || line>=doc.lineCount || character>doc.lineAt(line).text.length) { return false; }
  const start=new vscode.Position(line,character);
  const text=doc.getText(new vscode.Range(start,doc.positionAt(doc.offsetAt(start)+4096)));
  return spellsBody(text,match.data.name);
}

function spellsBody(text:string,name:string) {
  if (!text.startsWith(name)) { return false; }
  const suffix=text.slice(name.length).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,' ').trimStart();
  return /^\([^;{}]*\)[^;{}]*\{/.test(suffix);
}

export async function semanticDefinitions(query:SemanticQuery, native:Entry[], word?:string) {
  const pinned=pinnedBinding(native,query.uri,query.position,word);
  if (pinned!==undefined) {
    query.retainLocations?.('textDocument/definition',[]);
    return pinned;
  }
  const point={textDocument:{uri:query.uri},position:query.position};
  const response=await query.request<Location|Array<Location|LocationLink>|null>('textDocument/definition',point);
  if (!response || query.stale()) {
    query.retainLocations?.('textDocument/definition',[]);
    return [];
  }
  const rows:Location[]=[];
  const seen=new Set<string>();
  const results=Array.isArray(response)?response:[response];
  for (const item of results) {
    const loc=asSymbolLocation(item);
    if (!loc || !query.accept(loc.uri)) { continue; }
    const key=startKey(loc);
    if (!seen.has(key)) { rows.push(loc); seen.add(key); }
    if (rows.length>=16) { break; }
  }
  const named=native.filter(e=>matches(e,word));
  // A spelling match without a matching location cannot disprove an
  // existing definition. For punctuation the native match may just be
  // the enclosing function, not the operator at the cursor.
  const bound=!!word && named.some(e=>!e.declaration);
  const cpp=bound && named.some(e=>e.kind==='function') &&
    vscode.workspace.textDocuments.find(d=>d.languageId==='cpp' && d.uri.toString()===query.uri);
  const ambiguous=named.filter(e=>e.declaration && e.kind==='function').length>1;
  const prototype=named.length===1 && named[0].declaration && named[0].kind==='function' ? named[0] : undefined;
  let body:string|null|undefined;
  let outline:Map<string,Entry>|undefined;
  let hierarchy:CallHierarchyItem[]|undefined;
  const peers:Entry[]=[];
  for (const loc of rows) {
    if (query.stale()) { return []; }
    const key=startKey(loc);
    const same=native.filter(e=>startKey(e)===key);
    const known=same.find(e=>matches(e,word));
    if (known) {
      // A build may select a conditional header stub. Keep the concrete
      // external C implementation first, with the stub still selectable.
      const first=native[0];
      if (first!==known && first.kind==='function' && first.data.name===known.data.name && !first.declaration &&
          (known.declaration || (first.file.endsWith('.c') && /\.h$/i.test(known.file) &&
            (known.kind==='function' || known.kind==='macro')))) { continue; }
      peers.push({...known,clangd:'confirmed'});
      continue;
    }
    const here=normalizeUriForComparison(loc.uri)===normalizeUriForComparison(query.uri);
    if (ambiguous) { continue; }
    if (bound && (!here || !cpp)) { continue; }
    if (prototype) {
      if (results.length!==1) { continue; }
      if (body===undefined) { body=await implementation(query,prototype,rows) ?? null; }
      if (body!==key || query.stale()) { continue; }
      const line=loc.range.start.line+1;
      const file=vscode.workspace.asRelativePath(vscode.Uri.parse(loc.uri),false);
      peers.push({...loc,name:prototype.name,file,line,endLine:line,kind:'function',clangd:'supplement',
        data:{file,line,name:prototype.data.name},declaration:false});
      continue;
    }
    if (here) {
      if (!outline) {
        outline=new Map();
        for (const e of await documentSymbols(query).catch(()=>[])) {
          if (matches(e,word)) { outline.set(startKey(e),e); }
        }
      }
      const match=outline.get(key);
      if (bound) {
        // A missing overload may be offered as an alternative, never
        // substituted for the existing definition on name alone.
        if (match?.kind==='function' && !match.declaration && named.some(e=>e.name===match.name)
            && cpp && hasBody(match,cpp)) { peers.push(match); }
        continue;
      }
      if (match) { peers.push(match); continue; }
    }
    // A definition in a closed file has no document outline. Ask for the
    // callable identity at the original use, without opening that file.
    hierarchy ??= await query.request<CallHierarchyItem[]|null>('textDocument/prepareCallHierarchy',point)
      .then(items=>Array.isArray(items)?items:[]).catch(()=>[]);
    const item=hierarchy.find(h=>h?.selectionRange && h.uri && query.accept(h.uri) &&
      typeof h.name==='string' && (!word || h.name.split('::').pop()===word || word==='operator' && h.name.startsWith('operator')) &&
      startKey({uri:h.uri,range:h.selectionRange})===key);
    // Several functions generated by one macro can share a location.
    // A differently named native candidate is not confirmation.
    if (native.length && !item) { continue; }
    const name=item?.name || word;
    if (!name) { continue; }
    const line=loc.range.start.line+1;
    const file=vscode.workspace.asRelativePath(vscode.Uri.parse(loc.uri),false);
    const kind=item && [6,9,12,25].includes(item.kind)?'function':'symbol';
    peers.push({...loc,name,file,line,endLine:line,kind,clangd:'supplement',hierarchy:item,
      data:{file,line,name:name.split('::').pop() || name},declaration:false});
  }
  query.retainLocations?.('textDocument/definition',peers.filter(e=>!alternate(native,e)));
  return peers;
}

const alternate=(native:Entry[],e:Entry)=>e.clangd==='supplement' &&
  native.some(n=>!n.declaration && n.data.name===e.data.name);

export function mergeDefinitions(native:Entry[],peer:Entry[]) {
  if (!peer.length || native.some(local)) { return native; }
  const identity=(e:Entry)=>JSON.stringify([startKey(e),e.data.name,e.data.symbolId]);
  const matches=new Set(peer.map(identity));
  return [...peer.filter(e=>!alternate(native,e)),...native.filter(n=>!matches.has(identity(n))),
    ...peer.filter(e=>alternate(native,e))];
}
