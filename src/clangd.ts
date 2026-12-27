// Optional, private LSP connection. Registering another VS Code provider would
// feed results back into the extension and obscure their source.
import * as vscode from 'vscode';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, isAbsolute } from 'node:path';
import { createMessageConnection, ResponseError, type MessageConnection, type Range, type TextEdit, type WorkspaceEdit } from 'vscode-languageclient/node';
import type { Entry, Location } from './projectIndex';

type Params = {textDocument:{uri:string}; position:{line:number;character:number}; enclosing?:boolean};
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

async function deadline<T>(job:Promise<T>) {
  let timer:NodeJS.Timeout|undefined;
  try {
    return await Promise.race([job,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('clangd 请求超时')),10000);
    })]);
  } finally { clearTimeout(timer); }
}

class Peer {
  private readonly process:ChildProcessWithoutNullStreams;
  private readonly rpc:MessageConnection;
  private readonly ready:Promise<void>;
  private readonly open=new Map<string,{document:vscode.TextDocument;version:number}>();
  private closed=false;

  constructor(path:string, folder:vscode.WorkspaceFolder, database?:string) {
    if (!isAbsolute(path)) { throw new Error('请在用户设置中指定 clangd 可执行文件的绝对路径'); }
    this.process=spawn(path,['-j=2','--log=error'],{cwd:folder.uri.fsPath,windowsHide:true});
    this.process.stderr.resume();
    this.rpc=createMessageConnection(this.process.stdout,this.process.stdin);
    this.process.on('error',()=>this.dispose());
    this.rpc.onClose(()=>this.dispose());
    this.rpc.listen();
    this.ready=this.initialize(folder.uri.toString(),database);
  }

  private async initialize(rootUri:string, compilationDatabasePath?:string) {
    const init=await this.rpc.sendRequest<{offsetEncoding?:string;capabilities:{positionEncoding?:string}}>('initialize',{
      processId:process.pid,rootUri,capabilities:{
        general:{positionEncodings:['utf-16']},offsetEncoding:['utf-16'],textDocument:{rename:{prepareSupport:true}},
      },initializationOptions:{compilationDatabasePath},
    });
    if ((init.capabilities.positionEncoding??init.offsetEncoding??'utf-16')!=='utf-16') {
      throw new Error('clangd 位置编码不一致');
    }
    await this.rpc.sendNotification('initialized',{});
  }

  async request(method:string, params:Params, documents:vscode.TextDocument[], token?:vscode.CancellationToken) {
    await this.ready;
    if (this.closed) { throw new Error('clangd 已停止'); }
    if (token?.isCancellationRequested) { throw new vscode.CancellationError(); }
    // Queue a complete document sync and its query without yielding to a
    // different version of the same document in another concurrent request.
    const writes:Promise<void>[]=[];
    const wanted=new Set(documents);
    for (const [uri,{document}] of this.open) {
      if (!wanted.has(document)) {
        this.open.delete(uri);
        writes.push(this.rpc.sendNotification('textDocument/didClose',{textDocument:{uri}}));
      }
    }
    for (const document of documents) {
      const uri=document.uri.toString(), version=document.version;
      const prev=this.open.get(uri);
      if (prev?.version===version) { continue; }
      if (!prev) {
        writes.push(this.rpc.sendNotification('textDocument/didOpen',{
          textDocument:{uri,version,languageId:document.languageId,text:document.getText()},
        }));
      } else {
        writes.push(this.rpc.sendNotification('textDocument/didChange',{
          textDocument:{uri,version},contentChanges:[{text:document.getText()}],
        }));
      }
      this.open.set(uri,{document,version});
    }
    const result=this.rpc.sendRequest(method,params,...(token?[token]:[]));
    const [,answer]=await Promise.all([Promise.all(writes),result]);
    return answer;
  }

  dispose() {
    if (this.closed) { return; }
    this.closed=true;
    this.rpc.dispose();
    this.open.clear();
    if (this.process.exitCode===null) { this.process.kill(); }
  }
}

const isRename=(method:string)=>method==='textDocument/prepareRename'||method==='textDocument/rename';

export class ClangdVerifier {
  private peer?:Peer;
  private enabled=false;
  private path='';
  private database?:string;
  private failed=false;
  private epoch=0;
  private checked=0;
  private disagreements=0;
  constructor(private folder:vscode.WorkspaceFolder, private log:vscode.OutputChannel,
              private includes:(uri:vscode.Uri)=>boolean) { this.configure(); }
  configure() {
    this.reset();
    const settings=vscode.workspace.getConfiguration('source-onsight.clangd',this.folder.uri);
    this.enabled=vscode.workspace.isTrusted && settings.get<boolean>('enabled',false);
    this.path=settings.get('path','');
  }
  setInputs(inputs:string[]) {
    const file=inputs.find(uri=>/\/compile_(commands\.json|flags\.txt)$/i.test(uri));
    const directory=file?dirname(vscode.Uri.parse(file).fsPath):undefined;
    if (this.database!==directory) { this.database=directory; this.reset(); }
  }
  reset() {
    this.peer?.dispose();
    this.peer=undefined;
    this.epoch++;
    this.failed=false;
  }
  status() {
    return {enabled:this.enabled,checked:this.checked,disagreements:this.disagreements,failed:this.failed};
  }
  async verify<T>(method:string, params:unknown, native:()=>Promise<T>, token?:vscode.CancellationToken):Promise<T> {
    const p=params as Params;
    const rename=isRename(method);
    if (!this.enabled || !p?.textDocument?.uri || !p.position || p.enclosing ||
        !(rename || method==='source-onsight/resolve' || method==='textDocument/definition' || method==='textDocument/references')) {
      return native();
    }
    const targetUri=vscode.Uri.parse(p.textDocument.uri);
    if (/\.(?:s|asm)$/i.test(targetUri.fsPath)) { return native(); }
    const eligible=(doc:vscode.TextDocument)=>this.includes(doc.uri) && !/\.(?:s|asm)$/i.test(doc.fileName);
    const docs=vscode.workspace.textDocuments.filter(eligible);
    const target=docs.find(d=>d.uri.toString()===targetUri.toString());
    if (!target) { return rename ? null as T : native(); }
    // Only mirror the queried document and unsaved dependencies. Avoid
    // parsing every read-only file ever opened by the preview pane.
    const documents=docs.filter(d=>d===target || d.isDirty);
    const epoch=this.epoch;
    // A clean file can gain a reference while clangd is working. Its change
    // may still be queued in the language client at the final native check.
    const versions=new Map((rename ? docs : documents).map(d=>[d,d.version]));
    const changed=()=>{
      if (epoch!==this.epoch || token?.isCancellationRequested) { return true; }
      for (const [d,version] of versions) {
        if (d.isClosed || d.version!==version) { return true; }
      }
      return rename && vscode.workspace.textDocuments.some(d=>d.isDirty && !versions.has(d) && eligible(d));
    };
    const result=await native();
    const fallback=()=>rename ? null as T : result;
    if (!result || this.failed || changed() || (Array.isArray(result) && !result.length)) { return fallback(); }
    try {
      this.peer??=new Peer(this.path,this.folder,this.database);
      const op=method==='source-onsight/resolve'?'textDocument/definition':method;
      const answer=await deadline(this.peer.request(op,p,documents,token));
      if (changed()) { return fallback(); }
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
          if (!changed() && fresh && agreeEdits(fresh as WorkspaceEdit,answer as WorkspaceEdit)) { return fresh; }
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
        this.log.appendLine('clangd 校验失败，保留 Norn 导航并停止重命名。'+String(err));
        // A rejected operation is a valid semantic response, not a server failure.
        if (!(err instanceof ResponseError)) {
          this.reset();
          this.failed=true;
        }
      }
      return fallback();
    }
  }
}
