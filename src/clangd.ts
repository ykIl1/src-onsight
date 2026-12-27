// Use vscode-clangd's public v1 API. The extension owns its connection,
// document synchronization, compiler options and process lifecycle.
import * as vscode from 'vscode';
import type { BaseLanguageClient, Range, TextEdit, WorkspaceEdit } from 'vscode-languageclient/node';
import type { Entry, Location } from './projectIndex';
import type { VerificationState } from './protocol';

type Params = {
  textDocument:{uri:string}; position:{line:number;character:number}; enclosing?:boolean;
  context?:{includeDeclaration:boolean}; newName?:string;
};
type Edit = {uri:string; edits:TextEdit[]};

function uriKey(uri:string) {
  return vscode.Uri.parse(uri).toString();
}
function span(range:Range) {
  const {start,end}=range;
  return [start.line,start.character,end.line,end.character].join(':');
}
function prepareSpan(value:unknown) {
  const range=(value as {range?:Range})?.range ?? value as Range;
  return range?.start && range?.end ? span(range) : undefined;
}
const locationKey=(loc:Location)=>uriKey(loc.uri)+'#'+span(loc.range);
function edits(value:WorkspaceEdit | null):string[] {
  if (!value || (value.changes && value.documentChanges)) { return []; }
  const all:Edit[]=Object.entries(value.changes??{}).map(([uri,edits])=>({uri,edits}));
  for (const change of value.documentChanges??[]) {
    if (!('textDocument' in change)) { return []; }
    all.push({uri:change.textDocument.uri,edits:change.edits});
  }
  return all.flatMap(({uri,edits})=>edits.map(e=>JSON.stringify([uriKey(uri),span(e.range),e.newText]))).sort();
}

export function agreeEdits(native:WorkspaceEdit, peer:WorkspaceEdit | null) {
  const a=edits(native), b=edits(peer);
  return a.length>0 && a.length===b.length && a.every((edit,i)=>edit===b[i]);
}

// Do not widen the project's scope, silently discard assembly references,
// or merge two independently produced workspace edits.
export function verifyLocations(native:Entry[], peer:Location[], references:boolean) {
  const known=new Set(peer.map(locationKey));
  const confirmed=native.filter(hit=>known.has(locationKey(hit)));
  const other=native.filter(hit=>!known.has(locationKey(hit)));
  if (references) {
    const disagreement=other.length>0 || new Set(confirmed.map(locationKey)).size!==known.size;
    return {rows:[...confirmed,...other],disagreement};
  }
  if (!confirmed.length) { return {rows:native.map(hit=>({...hit,clangd:'different'})),disagreement:true}; }
  const ids=new Set(confirmed.map(hit=>hit.data?.symbolId).filter(Boolean));
  const companions=other.filter(hit=>hit.data?.symbolId && ids.has(hit.data.symbolId));
  return {rows:[...confirmed.map(hit=>({...hit,clangd:'confirmed'})),...companions],disagreement:false};
}

async function deadline<T>(job:PromiseLike<T>, cancel?:()=>void) {
  let timer:NodeJS.Timeout|undefined;
  try {
    return await Promise.race([job,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{ reject(new Error('clangd 请求超时')); cancel?.(); },10000);
    })]);
  } finally { clearTimeout(timer); }
}

// https://github.com/clangd/vscode-clangd/blob/master/api/vscode-clangd.d.ts
// Keep the integration optional and use only the public client methods.
const extensionId='llvm-vs-code-extensions.vscode-clangd';
type Client = Pick<BaseLanguageClient,'isRunning'|'sendRequest'|'clientOptions'|'initializeResult'|'code2ProtocolConverter'>;
interface ClangdExtension {
  getApi(version:1): {languageClient?:Client};
}

const isAssembly=(uri:vscode.Uri)=>/\.(?:s|asm)$/i.test(uri.fsPath);
const optedIn=(uri:vscode.Uri)=>vscode.workspace.getConfiguration('source-onsight.clangd',uri).get<boolean>('enabled',false)===true;

function officialExtension(uri:vscode.Uri) {
  if (!vscode.workspace.isTrusted) { throw new Error('请先信任当前工作区。'); }
  const extension=vscode.extensions.getExtension<ClangdExtension>(extensionId);
  if (!extension || vscode.workspace.getConfiguration('clangd',uri).get<boolean>('enable',true)!==true) {
    throw new Error('请安装并启用官方 clangd 扩展。');
  }
  return extension;
}

function runningClient(extension:vscode.Extension<ClangdExtension>, target?:vscode.TextDocument) {
  if (!extension.isActive) { throw new Error('请打开 C/C++ 文件，等待官方 clangd 服务启动。'); }
  const api=extension.exports;
  if (typeof api?.getApi!=='function') { throw new Error('请更新官方 clangd 扩展以使用共享接口。'); }
  const client=api.getApi(1).languageClient;
  if (!client?.isRunning()) { throw new Error('官方 clangd 服务尚未就绪。'); }
  const selector=client.clientOptions.documentSelector;
  if (target && selector && !vscode.languages.match(selector as vscode.DocumentSelector,target)) {
    throw new Error('官方 clangd 服务未接管此文档。');
  }
  const init=client.initializeResult as {offsetEncoding?:string;capabilities?:{positionEncoding?:string}}|undefined;
  if ((init?.capabilities?.positionEncoding??init?.offsetEncoding??'utf-16')!=='utf-16') {
    throw new Error('clangd 位置编码不一致。');
  }
  // The official extension replaces its LanguageClient on restart. Never
  // reuse an old client or apply a response that crossed this boundary.
  const current=()=>extension.isActive && api.getApi(1).languageClient===client && client.isRunning();
  return {client,current};
}

// Reading toolbar state never activates another extension or starts a server.
export function verificationState(folder?:vscode.WorkspaceFolder, doc?:vscode.TextDocument, inScope=true):VerificationState {
  const root=folder?.uri.toString();
  const enabled=!!folder && optedIn(folder.uri);
  try {
    if (!folder) { throw new Error('请打开本地工程中的 C/C++ 文件。'); }
    if (!inScope) { throw new Error('当前文档不在 Norn 的源码索引范围内。'); }
    if (doc && isAssembly(doc.uri)) { throw new Error('汇编文件使用 Norn。'); }
    runningClient(officialExtension(doc?.uri??folder.uri),doc);
    return {root,enabled,available:true};
  } catch (error) {
    return {root,enabled,available:false,reason:error instanceof Error ? error.message : String(error)};
  }
}

const isRename=(method:string)=>method==='textDocument/prepareRename'||method==='textDocument/rename';

export class ClangdVerifier {
  private enabled=false;
  private failure?:string;
  private readonly pending=new Set<vscode.CancellationTokenSource>();
  private epoch=0;
  private checked=0;
  private disagreements=0;
  constructor(private folder:vscode.WorkspaceFolder, private log:vscode.OutputChannel,
              private includes:(uri:vscode.Uri)=>boolean) { this.configure(); }
  configure() {
    this.reset();
    this.enabled=vscode.workspace.isTrusted && optedIn(this.folder.uri);
  }
  reset() {
    this.epoch++;
    for (const source of this.pending) { source.cancel(); }
    this.failure=undefined;
  }
  status() {
    return {enabled:this.enabled,checked:this.checked,disagreements:this.disagreements,failed:!!this.failure};
  }
  async verify<T>(method:string, params:unknown, native:()=>Promise<T>, token?:vscode.CancellationToken):Promise<T> {
    const p=params as Params;
    const rename=isRename(method);
    if (!this.enabled || !p?.textDocument?.uri || !p.position || p.enclosing ||
        !(rename || method==='source-onsight/resolve' || method==='textDocument/definition' || method==='textDocument/references')) {
      return native();
    }
    const targetUri=vscode.Uri.parse(p.textDocument.uri);
    if (isAssembly(targetUri)) { return native(); }
    const eligible=(doc:vscode.TextDocument)=>this.includes(doc.uri) && !isAssembly(doc.uri);
    const docs=vscode.workspace.textDocuments.filter(eligible);
    const target=docs.find(d=>d.uri.toString()===targetUri.toString());
    if (!target) { return rename ? null as T : native(); }
    // A clean header can change while a lookup is pending. Even for
    // navigation, never let a stale response discard other candidates.
    const epoch=this.epoch;
    const versions=new Map(docs.map(d=>[d,d.version]));
    const changed=()=>{
      if (epoch!==this.epoch || token?.isCancellationRequested) { return true; }
      for (const [d,version] of versions) {
        if (d.isClosed || d.version!==version) { return true; }
      }
      return vscode.workspace.textDocuments.some(d=>d.isDirty && !versions.has(d) && eligible(d));
    };
    const result=await native();
    const fallback=()=>rename ? null as T : result;
    if (!result || changed() || (Array.isArray(result) && !result.length)) { return fallback(); }
    try {
      const extension=officialExtension(target.uri);
      if (!extension.isActive) { await deadline(extension.activate()); }
      const {client,current}=runningClient(extension,target);
      if (changed() || !current()) { return fallback(); }
      const op=method==='source-onsight/resolve'?'textDocument/definition':method;
      const request={
        textDocument:client.code2ProtocolConverter.asTextDocumentIdentifier(target),position:p.position,
        ...(op==='textDocument/references'?{context:p.context??{includeDeclaration:false}}:{}),
        ...(op==='textDocument/rename'?{newName:p.newName}:{}),
      };
      const source=new vscode.CancellationTokenSource();
      this.pending.add(source);
      const relay=token?.onCancellationRequested(()=>source.cancel());
      let answer:unknown;
      try {
        answer=await deadline(client.sendRequest(op,request,source.token),()=>source.cancel());
      } finally {
        this.pending.delete(source);
        relay?.dispose();
        source.dispose();
      }
      if (changed() || !current()) { return fallback(); }
      this.failure=undefined;
      this.checked++;
      if (rename) {
        const agrees=method==='textDocument/rename'
          ? agreeEdits(result as WorkspaceEdit,answer as WorkspaceEdit)
          : prepareSpan(result) && prepareSpan(result)===prepareSpan(answer);
        if (agrees && method==='textDocument/prepareRename') { return result; }
        if (agrees) {
          // Recheck disk hashes after waiting for the compiler. A rename
          // must never apply edits to files changed during a slow request.
          const fresh=await native();
          if (!changed() && current() && fresh && agreeEdits(fresh as WorkspaceEdit,answer as WorkspaceEdit)) { return fresh; }
        }
        this.disagreements++;
        this.log.appendLine('Norn 与 clangd 的重命名范围不一致，已停止编辑。');
        return fallback();
      }
      if (!Array.isArray(result) || !answer) { return result; }
      const locations=Array.isArray(answer)?answer:[answer];
      if (!locations.length) { return result; }
      const references=op==='textDocument/references';
      const {rows,disagreement}=verifyLocations(result,locations,references);
      if (disagreement) {
        this.disagreements++;
        this.log.appendLine(references?'引用范围存在差异，优先显示两边一致的位置。':'clangd 未确认 Norn 的定义，保留原候选。');
      }
      return rows as T;
    } catch (err) {
      if (!changed()) {
        // The extension can become available again without a settings
        // change. Retry on the next query and suppress repeated diagnostics.
        const reason=String(err);
        if (this.failure!==reason) {
          this.log.appendLine('共享 clangd 校验不可用，保留 Norn 导航并暂停需要校验的重命名。'+reason);
        }
        this.failure=reason;
      }
      return fallback();
    }
  }
}
