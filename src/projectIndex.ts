import * as vscode from 'vscode';
import * as path from 'node:path';
import { availableParallelism } from 'node:os';
import { LanguageClient, State, type LanguageClientOptions } from 'vscode-languageclient/node';
import { indexExclusions } from './indexExclusions';
import { watchGitHead } from './gitChanges';
import { ClangdVerifier, mergeLocations } from './clangd';
import { ClangdMode, type ConfirmEnable } from './clangdMode';
import { SemanticQueue, type SemanticQuery, type Scope } from './semantic';
import { showProjectSearch } from './symbolViews';
import type { CallHierarchyItem } from 'vscode-languageclient/node';
import { IndexFeedback, type IndexActivity, type IndexStatus } from './indexCoverage';

function readExclusions(folder: vscode.WorkspaceFolder) {
  const config = vscode.workspace.getConfiguration('source-onsight.index', folder.uri);
  return indexExclusions(config.get('excludeDirectories'), config.get('excludeFileSuffixes'), config.get('excludeGeneratedFonts'));
}

export interface Location {
  uri: string;
  range: { start: {line: number; character: number}; end: {line: number; character: number} };
  // Only present on Norn's bounded relation pages, never persisted.
  compileContext?: 'listed' | 'extra';
}
export interface Entry extends Location {
  clangd?:'confirmed'|'different'|'supplement';
  hierarchy?:CallHierarchyItem;
  data: { file: string; name: string; line: number; symbolId?:string };
  name: string; file: string; line: number; endLine: number; kind: string;
  declaration: boolean; type?: string;
  sites?: Location[]; lines?: number[]; viaMacro?: string; through?: string; pointer?: boolean; certain?: boolean;
}
interface Stats { files: number; symbols: number; loading?: boolean; error?: string;
  generation?:number; versions?:Record<string,number>; extraInputs?:string[]; includeNames?:string[];
  skipped?:number; limited?:number; ms?:number; parsed?:number; changed?:number; uris?:string[]; names?:string[] }
export interface IndexDelta {
  root: string;
  generation: number;
  versions: ReadonlyMap<string, number>;
  all: boolean;
  uris: Set<string>;
  names: Set<string>;
}
function logging() { return vscode.workspace.getConfiguration('source-onsight').get<boolean>('performanceLogging',false); }
const glob = '**/*.{c,h,C,H,cpp,hpp,cxx,hxx,cc,hh,c++,h++,ipp,inl,tcc,ixx,cppm,asm,ASM,s,S,inc,INC}';
const accepted = /\.(?:[cChH]|cc|hh|[ch](?:pp|xx|\+\+)|ipp|inl|tcc|ixx|cppm|[sS]|asm|ASM|inc|INC)$/;
function inputKey(uri:vscode.Uri) {
  return process.platform==='win32' ? uri.fsPath.toLowerCase() : uri.fsPath;
}

// Treat an explicitly selected build directory as data, even without a
// language client. No compiler invocation, environment or shell expansion.
export function navigationDatabase(folder:vscode.WorkspaceFolder) {
  if (!vscode.workspace.isTrusted || folder.uri.scheme!=='file') { return; }
  const selected=vscode.workspace.getConfiguration('source-onsight.index',folder.uri).get<unknown>('compilationDatabase');
  let value=typeof selected==='string'?selected.trim():'';
  if (!value) {
    const args=vscode.workspace.getConfiguration('clangd',folder.uri).get<unknown>('arguments');
    if (!Array.isArray(args)) { return; }
    for (const [i,arg] of args.entries()) {
      if (typeof arg!=='string') { continue; }
      if (arg.startsWith('--compile-commands-dir=')) { value=arg.slice('--compile-commands-dir='.length); }
      if (arg==='--compile-commands-dir' && typeof args[i+1]==='string') { value=args[i+1]; }
    }
  }
  if (!value || /[\0\r\n]/.test(value)) { return; }
  const local=value.replaceAll('${workspaceFolder}',()=>folder.uri.fsPath);
  if (local.includes('${') || /^[\\/]{2}/.test(local) || /^[a-z][a-z0-9+.-]+:/i.test(local)) { return; }
  const target=path.resolve(folder.uri.fsPath,local);
  if (/^[\\/]{2}/.test(target)) { return; }
  return path.basename(target)==='compile_commands.json'?target:path.join(target,'compile_commands.json');
}

// Keep new build descriptions discoverable before they reach the native
// manifest. Existing config inputs can live in otherwise excluded folders.
export function isBuildInput(path: string): boolean {
  const parts=path.replace(/\\/g,'/').toLowerCase().split('/');
  const name=parts.pop();
  if (name==='config.json' && parts.length===1 && parts[0]==='.source-onsight') { return true; }
  if (name==='autoconf.h' && parts.slice(-2).join('/')==='include/generated') { return true; }
  if (!name || parts.length>3 || parts.some(d=>d==='node_modules' || d==='target' || (d.startsWith('.') && d!=='.vscode'))) { return false; }
  return ['.cproject','.config','c_cpp_properties.json','compile_commands.json','compile_flags.txt',
    'platformio.ini','cmakelists.txt','makefile','gnumakefile'].includes(name) || /\.(?:uvprojx?|ewp|vcxproj|mk)$/.test(name);
}
const status = (phase: IndexStatus['phase'], current = 0, total = 0): IndexStatus => ({
  phase, current, total, percent: total ? Math.floor(current * 100 / total) : 0,
  skipped: 0, failed: 0, pending: total - current,
});

class Engine {
  private readonly client: LanguageClient;
  private readonly feedback: IndexFeedback;
  private readonly clangd: ClangdVerifier;
  readonly semantic: SemanticQueue;
  private readonly watcher: vscode.FileSystemWatcher;
  private readonly handles: vscode.Disposable[] = [];
  private readonly started: Promise<void>;
  private pending?: NodeJS.Timeout;
  private edits?: NodeJS.Timeout;
  private settingsTimer?: NodeJS.Timeout;
  private database?:string;
  private databaseWatcher?:vscode.FileSystemWatcher;
  private exclusions: ReturnType<typeof indexExclusions>;
  private dirty=new Set<string>();
  private files=new Set<string>();
  private extraInputs=new Set<string>();
  private needsSync=false;
  private flushing?:Promise<void>;
  private syncingFiles?:Promise<void>;
  private rebuilding?:Promise<void>;
  generation=0;
  private includeNames=new Set<string>();
  private versions=new Map<string,number>();
  private preview=false;
  private progressLabel?: vscode.Disposable;
  private closed = false;
  private ready!: () => void;
  private readonly indexed = new Promise<void>(resolve => { this.ready = resolve; });

  constructor(readonly folder: vscode.WorkspaceFolder, bin: string, private log: vscode.OutputChannel,
              progress: (s: IndexStatus) => void, private changed: (delta:IndexDelta) => void, mode:ClangdMode) {
    this.feedback = new IndexFeedback(progress);
    this.exclusions = readExclusions(folder);
    this.watchDatabase();
    const enabled=()=>mode.isEnabled(folder);
    this.clangd = new ClangdVerifier(folder,log,uri=>this.belongs(uri),enabled);
    this.semantic = new SemanticQueue(enabled,uri=>this.belongs(uri),()=>this.ask<Scope>('si/scope',{}));
    this.handles.push(mode.onDidChange(()=>{
      this.semantic.reset();
      this.clangd.configure();
    }));
    const pattern = new vscode.RelativePattern(folder, glob);
    // One subscription per root, including nonstandard names such as *.def and
    // extensionless includes. queue() filters before scheduling any work.
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder,'**/*'));
    const roots = vscode.workspace.workspaceFolders?.filter(f=>f.uri.scheme==='file').length ?? 1;
    const args = ['lsp', folder.uri.fsPath];
    if (roots>1) { args.unshift('--threads',String(Math.max(1,Math.floor(availableParallelism()/roots)))); }
    this.client = new LanguageClient('source-onsight.' + folder.index, 'Source Onsight · ' + folder.name,
      { command: bin, args, options: {cwd: folder.uri.fsPath} },
      { workspaceFolder: folder, documentSelector: [{scheme:'file', pattern}] as vscode.DocumentSelector as LanguageClientOptions['documentSelector'], outputChannel: log,
        middleware: {
          // LanguageClient has already flushed its pending full didChange here.
          // Commit all pending versions before a cross-file query. A second
          // document may just have gained a new reference to the target.
          sendRequest: async (type, params, token, next) => {
            const method=typeof type==='string'?type:type.method;
            const uri=(params as {textDocument?:{uri?:string}})?.textDocument?.uri;
            if (/^source-onsight\/(resolve|related|relatedBatch|relationBatch|localUses|fileSymbols|contextSites)$/.test(method)
                || /^si\/(context|relation|references|assignments|locals|symbols|search)$/.test(method)
                || (uri && /^textDocument\/(definition|declaration|typeDefinition|implementation|references|rename|prepareRename)$/.test(method))) {
              if (method==='textDocument/prepareRename' || method==='textDocument/rename') {
                await this.flushFiles();
              }
              await this.flush();
            }
            if (method==='textDocument/definition' || method==='textDocument/references') {
              const native=await next(type,params,token);
              const recent=this.semantic.recent(method,params);
              if (recent && (Array.isArray(native) || native===null)) { return mergeLocations((native ?? []) as Location[],recent) as typeof native; }
              return native;
            }
            return this.clangd.verify(method,params,()=>next(type,params,token),token);
          },
          provideHover: (document, position, token, next) =>
          vscode.workspace.getConfiguration('source-onsight', document.uri).get<boolean>('hover', false) ? next(document, position, token) : null },
        initializationOptions: () => ({followBuildConfig:true,fastPreview:true,...this.indexOptions()}) });
    this.handles.push(
      this.client.onNotification('si/progress', ({phase,done,total}) => {
        if (!this.preview && phase !== 'done') { this.feedback.reset(status('building',done,total)); }
      }),
      this.client.onNotification('source-onsight/indexActivity', (activity:IndexActivity) => this.feedback.activity(activity)),
      this.client.onNotification('source-onsight/preview', (stats: Stats) => {
        this.preview=true;
        this.progressLabel?.dispose();
        this.progressLabel=vscode.window.setStatusBarMessage('$(sync~spin) Source Onsight 快速预览 · 正在核对宏展开');
        log.appendLine(folder.name+' · 快速预览 '+JSON.stringify(stats));
        this.ready();
        this.feedback.reset(status('preview',stats.files,stats.files));
        this.publish(stats);
      }),
      this.client.onNotification('source-onsight/changed', (stats: Stats) => {
        if (this.stale(stats)) { return; }
        if (logging()) { log.appendLine('[perf] index '+stats.ms?.toFixed(1)+'ms parsed='+stats.parsed+' changed='+stats.changed); }
        this.feedback.changed(this.coverage(stats));
        this.publish(stats);
      }),
      this.client.onNotification('si/ready', (stats: Stats) => {
        this.preview=false;
        this.progressLabel?.dispose();
        this.progressLabel=undefined;
        for (const doc of vscode.workspace.textDocuments) {
          if (doc.isDirty && this.belongs(doc.uri)) { this.edit(doc.uri); }
        }
        log.appendLine(folder.name + ' · Norn 已就绪 ' + JSON.stringify(stats));
        this.ready();
        this.feedback.reset(this.coverage(stats));
        if (stats.error) { return; }
        this.publish(stats);
      }),
      this.client.onDidChangeState(e => {
        if (e.newState === State.Starting) {
          this.generation=0;
          this.versions.clear();
          this.feedback.reset(status('scanning'));
        }
        if (e.newState === State.Stopped) {
          this.preview=false;
          this.progressLabel?.dispose();
          this.progressLabel=undefined;
          this.feedback.reset({...status('error'),error:'Norn 语言服务已停止'});
          this.ready();
        }
      }),
      vscode.workspace.onDidChangeConfiguration(e=>{
        if (e.affectsConfiguration('source-onsight',folder.uri) || e.affectsConfiguration('clangd',folder.uri)) {
          this.semantic.reset();
        }
        if (e.affectsConfiguration('source-onsight.index',folder.uri) || e.affectsConfiguration('source-onsight.maxIndexFileSize',folder.uri) ||
            e.affectsConfiguration('clangd.arguments',folder.uri)) {
          this.exclusions = readExclusions(folder);
          this.watchDatabase();
          this.scheduleSettings();
        }
      }),
      vscode.workspace.onDidChangeTextDocument(e=>{
        if (e.contentChanges.length && this.belongs(e.document.uri)) { this.edit(e.document.uri); }
      }),
      vscode.workspace.onDidSaveTextDocument(doc=>{
        if (this.belongs(doc.uri)) { this.dirty.delete(doc.uri.toString()); }
      }),
      vscode.workspace.onDidCloseTextDocument(doc=>{
        this.dirty.delete(doc.uri.toString());
        if (this.belongs(doc.uri)) { this.semantic.reset(); }
      }),
      ...[this.watcher.onDidChange,this.watcher.onDidCreate,this.watcher.onDidDelete].map(event=>event(uri=>this.queue(uri))));
    this.feedback.reset(status('scanning'));
    this.started = this.client.start();
    void this.started.catch(e => {
      this.feedback.reset({...status('error'),error:String(e)});
      log.appendLine('Norn 启动失败 ' + String(e));
      this.ready();
    });
  }
  private scheduleSettings() {
    this.semantic.reset();
    clearTimeout(this.settingsTimer);
    this.settingsTimer=setTimeout(()=>{
      if (!this.closed) { void this.sync().catch(err=>this.log.appendLine(String(err))); }
    },250);
  }
  private watchDatabase() {
    const file=navigationDatabase(this.folder);
    if (file===this.database) { return; }
    this.databaseWatcher?.dispose();
    this.database=file;
    if (!file) { return; }
    const watcher=this.databaseWatcher=vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(path.dirname(file),'compile_commands.json'));
    for (const event of [watcher.onDidCreate,watcher.onDidChange,watcher.onDidDelete]) {
      event(()=>this.scheduleSettings());
    }
  }
  private indexOptions() {
    const bytes=vscode.workspace.getConfiguration('source-onsight',this.folder.uri).get<number>('maxIndexFileSize',0);
    const maxIndexFileSize = Number.isSafeInteger(bytes) && bytes>0 ? Math.max(65536,bytes) : 0;
    return { maxIndexFileSize, indexExclusions: this.exclusions.options, navigationDatabase:this.database ?? null };
  }
  ignores(uri: vscode.Uri) {
    return this.exclusions.ignores(vscode.workspace.asRelativePath(uri, false));
  }
  private belongs(uri:vscode.Uri) {
    return uri.scheme==='file' && accepted.test(uri.fsPath) &&
      vscode.workspace.getWorkspaceFolder(uri)?.uri.toString()===this.folder.uri.toString() && !this.ignores(uri);
  }
  private edit(uri:vscode.Uri) {
    this.semantic.reset();
    this.dirty.add(uri.toString());
    clearTimeout(this.edits);
    this.edits=setTimeout(async ()=>{
      if (this.closed || !this.dirty.size) { return; }
      try {
        await this.wait();
        await this.flush();
      } catch(e) { this.log.appendLine(String(e)); }
    },400);
  }
  private async flush() {
    while (this.flushing) { await this.flushing; }
    if (this.closed || !this.dirty.size) { return; }
    // A dirty-state event may follow a text event. Read both at dispatch,
    // including when undo restores the on-disk content.
    const changes=vscode.workspace.textDocuments.filter(doc=>this.dirty.has(doc.uri.toString()))
      .map(doc=>({uri:doc.uri.toString(),dirty:doc.isDirty,version:doc.version}));
    for (const {uri} of changes) { this.dirty.delete(uri); }
    if (!changes.length) { return; }
    this.flushing=this.client.sendNotification('source-onsight/buffers',{changes});
    try { await this.flushing; }
    catch (error) {
      for (const {uri} of changes) { this.dirty.add(uri); }
      throw error;
    } finally { this.flushing=undefined; }
  }
  indexedVersion(uri:string) { return this.versions.get(uri); }
  private stale(stats:Stats) {
    return this.closed || (stats.generation!==undefined && stats.generation<this.generation);
  }
  private publish(stats:Stats) {
    if (this.stale(stats)) { return; }
    this.semantic.reset();
    if (stats.generation!==undefined) { this.generation=stats.generation; }
    if (stats.versions) {
      this.versions=new Map(Object.entries(stats.versions).map(([u,v])=>[vscode.Uri.parse(u).toString(),v]));
    }
    // Remember previously indexed inputs too, so recreating a deleted
    // header can make it discoverable again.
    for (const u of stats.extraInputs ?? []) { this.extraInputs.add(inputKey(vscode.Uri.parse(u))); }
    if (stats.includeNames) { this.includeNames=new Set(stats.includeNames.map(n=>n.toLowerCase())); }
    this.changed({
      root:this.folder.uri.toString(),generation:this.generation,versions:this.versions,
      all:!stats.uris || !stats.names,uris:new Set(stats.uris?.map(u=>vscode.Uri.parse(u).toString())),
      names:new Set(stats.names),
    });
  }
  queue(uri:vscode.Uri) {
    if (this.closed || uri.scheme!=='file') { return; }
    const extra=this.extraInputs.has(inputKey(uri));
    const relative=vscode.workspace.asRelativePath(uri,false);
    const generated=this.includeNames.size>0 && this.includeNames.has(relative.split(/[\\/]/).pop()!.toLowerCase())
      && !this.ignores(uri) && !/^\.source-onsight[\\/]cache[\\/]/i.test(relative);
    const build=extra || generated || isBuildInput(relative);
    if (build) {
      if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString()!==this.folder.uri.toString()) { return; }
      this.needsSync=true;
    } else if (this.belongs(uri)) { this.files.add(uri.toString()); }
    else { return; }
    this.semantic.reset();
    clearTimeout(this.pending);
    this.pending=setTimeout(async ()=>{
      if (this.closed) { return; }
      try {
        await this.wait();
        await this.flushFiles();
      } catch(e) { this.log.appendLine(String(e)); }
    },220);
  }
  private async flushFiles() {
    while (this.syncingFiles) { await this.syncingFiles; }
    if (this.closed || (!this.files.size && !this.needsSync)) { return; }
    const changes=[...this.files].map(uri=>({uri,type:2}));
    this.files.clear();
    // A configuration sync checks every source as well, including removals.
    this.syncingFiles=this.needsSync ? this.sync() :
      this.client.sendNotification('workspace/didChangeWatchedFiles',{changes});
    this.needsSync=false;
    try { await this.syncingFiles; }
    catch (error) {
      this.needsSync=true;
      throw error;
    } finally { this.syncingFiles=undefined; }
  }
  private coverage(stats: Stats): IndexStatus {
    if (stats.error) { return {...status('error'),error:stats.error}; }
    if (stats.limited) {
      const error='宏展开达到安全上限 '+stats.limited+' 次，部分关系可能不完整，未缓存关系图。';
      this.log.appendLine(error);
      return {...status('partial',stats.files,stats.files),error};
    }
    const skipped=stats.skipped??0;
    return {...status(skipped?'partial':stats.files?'ready':'empty',stats.files,stats.files+skipped),skipped,pending:0};
  }
  async wait() {
    await this.started;
    await this.indexed;
    if (this.closed || !this.client.isRunning()) { throw new Error('Norn 语言服务已停止'); }
  }
  async ask<T>(method: string, params: unknown, token?:vscode.CancellationToken): Promise<T> {
    await this.wait();
    const started=performance.now();
    try {
      const result=await this.client.sendRequest<T>(method,params as object,token);
      if (method==='si/status' && result) { Object.assign(result,{clangd:this.clangd.status()}); }
      return result;
    }
    finally {
      if (logging()) {
        const p=params as {mode?:string;direction?:string};
        this.log.appendLine('[perf] '+method+' '+(p?.mode??p?.direction??'')+' '+(performance.now()-started).toFixed(1)+'ms');
      }
    }
  }
  sync(scope?:Scope, force=false) {
    if (!force) { return this.runSync(scope,false); }
    // Repeated rebuild commands should share the first build's progress.
    return this.rebuilding ??= this.runSync(undefined,true).finally(()=>{this.rebuilding=undefined;});
  }
  private async runSync(scope:Scope|undefined, force:boolean) {
    this.clangd.reset();
    this.semantic.reset();
    if (force && !this.preview) { this.feedback.reset(status('building')); }
    try {
      const stats=await this.ask<Stats>(scope ? 'si/setScope' : force ? 'source-onsight/rebuild' : 'si/sync', scope ?? this.indexOptions());
      if (stats.error) { throw new Error(stats.error); }
      if (!this.stale(stats)) {
        if (force) { this.feedback.reset(this.coverage(stats)); }
        else { this.feedback.changed(this.coverage(stats)); }
      }
      // A dirty document can re-enter the scope without another edit. Forced
      // rebuilds already restore unsaved buffers in the si/ready handler.
      if (!force) {
        const changes = vscode.workspace.textDocuments.filter(doc => doc.isDirty && this.belongs(doc.uri))
          .map(doc => ({uri:doc.uri.toString(), dirty:true, version:doc.version}));
        if (changes.length) { await this.client.sendNotification('source-onsight/buffers',{changes}); }
      }
      this.publish(stats);
    } catch (e) {
      const failure={...status('error'),error:String(e)};
      if (force && !this.preview) { this.feedback.reset(failure); }
      else { this.feedback.changed(failure); }
      throw e;
    }
  }
  async stop() {
    this.closed = true;
    this.feedback.dispose();
    this.semantic.reset();
    this.clangd.reset();
    this.progressLabel?.dispose();
    clearTimeout(this.edits);
    clearTimeout(this.settingsTimer);
    this.ready();
    clearTimeout(this.pending);
    this.handles.forEach(h => h.dispose());
    this.watcher.dispose();
    this.databaseWatcher?.dispose();
    await this.started.catch(() => undefined);
    await this.client.dispose();
  }
}

/** One native Norn process per local folder. Optional read-only overlays use the shared client. */
export class ProjectIndex {
  readonly mode:ClangdMode;
  get onSemanticChange() { return this.mode.onDidChange; }
  private engines = new Map<string, Engine>();
  private progress = new vscode.EventEmitter<IndexStatus>();
  private updated = new vscode.EventEmitter<IndexDelta>();
  private byFolder = new Map<string,IndexStatus>();
  private activeFolder?:string;
  private readonly editorListener:vscode.Disposable;
  private git:vscode.Disposable;
  readonly onProgress = this.progress.event;
  readonly onUpdated = this.updated.event;
  indexStatus = status('idle');
  private shutdown?: Promise<void>;
  private readonly folders: vscode.Disposable;
  constructor(private context: vscode.ExtensionContext, private log: vscode.OutputChannel,
              confirmEnable?:ConfirmEnable) {
    this.mode=new ClangdMode(log,confirmEnable,context.workspaceState,
      context.extensionMode===vscode.ExtensionMode.Test ? ()=>true : undefined);
    const select=(editor?:vscode.TextEditor)=>{
      const root=editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
      if (!root || root.uri.scheme!=='file') { return; }
      this.activeFolder=root.uri.toString();
      this.indexStatus=this.byFolder.get(this.activeFolder) ?? status('idle');
      this.progress.fire(this.indexStatus);
    };
    select(vscode.window.activeTextEditor);
    this.editorListener=vscode.window.onDidChangeActiveTextEditor(select);
    this.git=watchGitHead(
      ()=>{ for (const engine of this.engines.values()) { void engine.sync().catch(e=>log.appendLine(String(e))); } },
      text=>log.appendLine(text),uris=>{
        for (const uri of uris) {
          const folder=vscode.workspace.getWorkspaceFolder(uri);
          if (folder) { this.engines.get(folder.uri.toString())?.queue(uri); }
        }
      });
    this.folders = vscode.workspace.onDidChangeWorkspaceFolders(e => {
      for (const folder of e.removed) {
        const key = folder.uri.toString();
        void this.engines.get(key)?.stop();
        this.engines.delete(key);
        this.byFolder.delete(key);
        if (this.activeFolder===key) { this.activeFolder=undefined; }
      }
      if (!this.activeFolder) {
        this.activeFolder=vscode.workspace.workspaceFolders?.find(f=>f.uri.scheme==='file')?.uri.toString();
        this.indexStatus=this.byFolder.get(this.activeFolder ?? '') ?? status('idle');
        this.progress.fire(this.indexStatus);
      }
      void this.ensureIndexed().catch(err => log.appendLine(String(err)));
    });
  }
  isSupportedDocument(doc: vscode.TextDocument) {
    if (doc.uri.scheme !== 'file' || !accepted.test(doc.fileName)) { return false; }
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (!folder) { return false; }
    const engine = this.engines.get(folder.uri.toString());
    return !(engine ? engine.ignores(doc.uri) : readExclusions(folder).ignores(vscode.workspace.asRelativePath(doc.uri, false)));
  }
  private get(folder: vscode.WorkspaceFolder) {
    const key = folder.uri.toString();
    let engine = this.engines.get(key);
    if (!engine) {
      if (this.shutdown) { throw new Error('Source Onsight 已停止'); }
      const bin = this.context.asAbsolutePath('bin/source-onsight-engine.exe');
      this.activeFolder ??= key;
      engine = new Engine(folder, bin, this.log, s => {
        this.byFolder.set(key,s);
        if (this.activeFolder!==key) { return; }
        this.indexStatus = s;
        this.progress.fire(s);
      }, delta => this.updated.fire(delta),this.mode);
      this.engines.set(key,engine);
    }
    return engine;
  }
  private select(uri?: string) {
    const target = uri ? vscode.Uri.parse(uri) : vscode.window.activeTextEditor?.document.uri;
    const folder = (target && vscode.workspace.getWorkspaceFolder(target)) ?? (uri ? undefined : vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === 'file'));
    if (!folder || folder.uri.scheme !== 'file') { throw new Error('请打开本地工程文件夹，以便 Norn 建立索引。'); }
    return this.get(folder);
  }
  async ensureIndexed() {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
    folders.sort((a,b)=>Number(b.uri.toString()===this.activeFolder)-Number(a.uri.toString()===this.activeFolder));
    // Explicit user queries still start the selected folder immediately.
    const worker=async()=>{
      while (!this.shutdown && folders.length) {
        const folder=folders.shift()!;
        if (vscode.workspace.workspaceFolders?.some(f=>f.uri.toString()===folder.uri.toString())) {
          await this.get(folder).wait().catch(err=>this.log.appendLine(String(err)));
        }
      }
    };
    await Promise.all([worker(),worker()]);
  }
  snapshot(uri:string) {
    const engine=this.select(uri);
    return {root:engine.folder.uri.toString(),generation:engine.generation,version:engine.indexedVersion(uri)};
  }
  ask<T>(method: string, params: unknown, uri?: string, token?:vscode.CancellationToken) {
    return this.select(uri ?? (params as {textDocument?:Location})?.textDocument?.uri).ask<T>(method,params,token);
  }
  semanticEnabled(uri:string) {
    const folder=vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(uri));
    return !!folder && this.mode.isEnabled(folder);
  }
  async semantic<T>(uri:string,position:Location['range']['start'],key:string,
                    run:(query:SemanticQuery)=>Promise<T>,token?:vscode.CancellationToken):Promise<T|undefined> {
    if (this.shutdown || !this.semanticEnabled(uri)) { return; }
    return this.select(uri).semantic.run(uri,position,key,run,token);
  }
  async sync() { await this.select().sync(); }
  async rebuild(fallback?: vscode.TextEditor) {
    await this.select(fallback?.document.uri.toString()).sync(undefined,true);
  }
  async configureScope() {
    const engine = this.select();
    const scope = await engine.ask<Scope>('si/scope',{});
    const add = '$(add) 添加排除目录';
    const settings = '$(settings-gear) 编辑排除目录和文件后缀';
    const choice = await vscode.window.showQuickPick([add,settings,...scope.exclude],{title:'Norn · ' + engine.folder.name,placeHolder:'编辑设置，或选择旧工程配置中的排除目录以移除它'});
    if (!choice) { return; }
    if (choice === settings) {
      await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:source-onsight-local.source-onsight source-onsight.index');
      return;
    }
    if (choice === add) {
      const picked = await vscode.window.showOpenDialog({defaultUri:engine.folder.uri,canSelectFolders:true,canSelectFiles:false,canSelectMany:true});
      if (!picked?.length) { return; }
      const config = vscode.workspace.getConfiguration('source-onsight.index', engine.folder.uri);
      const directories = new Set(config.get<string[]>('excludeDirectories', []));
      for (const uri of picked) {
        if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== engine.folder.uri.toString() ||
          uri.toString() === engine.folder.uri.toString()) { throw new Error('请选择当前工程的子目录。'); }
        directories.add('./' + vscode.workspace.asRelativePath(uri,false).replace(/\\/g,'/'));
      }
      const target = vscode.workspace.workspaceFile ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
      await config.update('excludeDirectories', [...directories], target);
      return;
    }
    await engine.sync({include:scope.include,exclude:scope.exclude.filter(p => p !== choice)});
  }
  async search(fallback?: vscode.TextEditor) {
    return showProjectSearch(this,this.select(fallback?.document.uri.toString()).folder,fallback);
  }
  stop() {
    return this.shutdown ??= Promise.all([...this.engines.values()].map(e => e.stop())).then(() => {});
  }
  dispose() {
    this.mode.dispose();
    this.git.dispose();
    this.folders.dispose();
    this.editorListener.dispose();
    this.progress.dispose();
    this.updated.dispose();
    void this.stop();
  }
}
