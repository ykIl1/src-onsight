import * as vscode from 'vscode';
import { LanguageClient, State, type LanguageClientOptions } from 'vscode-languageclient/node';
import { indexExclusions } from './indexExclusions';
import { watchGitHead } from './gitChanges';
import type { IndexStatus } from './indexCoverage';

function readExclusions(folder: vscode.WorkspaceFolder) {
  const config = vscode.workspace.getConfiguration('source-onsight.index', folder.uri);
  return indexExclusions(config.get('excludeDirectories'), config.get('excludeFileSuffixes'), config.get('excludeGeneratedFonts'));
}

export interface Location {
  uri: string;
  range: { start: {line: number; character: number}; end: {line: number; character: number} };
}
export interface Entry extends Location {
  data: { file: string; name: string; line: number };
  name: string; file: string; line: number; endLine: number; kind: string;
  declaration: boolean; type?: string;
  sites?: Location[]; lines?: number[]; viaMacro?: string; through?: string; pointer?: boolean; certain?: boolean;
}
interface Stats { files: number; symbols: number; loading?: boolean; error?: string;
  skipped?:number; limited?:number; ms?:number; parsed?:number; changed?:number; uris?:string[]; names?:string[] }
export interface IndexDelta { uris:Set<string>; names:Set<string> }
function logging() { return vscode.workspace.getConfiguration('source-onsight').get<boolean>('performanceLogging',false); }
interface Scope { include: string[]; exclude: string[] }
const glob = '**/*.{c,h,C,H,cpp,hpp,cxx,hxx,cc,hh,c++,h++,ipp,inl,tcc,ixx,cppm,asm,ASM,s,S,inc,INC}';
const accepted = /\.(?:[cChH]|cc|hh|[ch](?:pp|xx|\+\+)|ipp|inl|tcc|ixx|cppm|[sS]|asm|ASM|inc|INC)$/;
const status = (phase: IndexStatus['phase'], current = 0, total = 0): IndexStatus => ({
  phase, current, total, percent: total ? Math.floor(current * 100 / total) : 0,
  skipped: 0, failed: 0, pending: total - current,
});

class Engine {
  private readonly client: LanguageClient;
  private readonly watcher: vscode.FileSystemWatcher;
  private readonly handles: vscode.Disposable[] = [];
  private readonly started: Promise<void>;
  private pending?: NodeJS.Timeout;
  private edits?: NodeJS.Timeout;
  private settingsTimer?: NodeJS.Timeout;
  private exclusions: ReturnType<typeof indexExclusions>;
  private dirty=new Set<string>();
  private files=new Set<string>();
  private preview=false;
  private progressLabel?: vscode.Disposable;
  private closed = false;
  private ready!: () => void;
  private readonly indexed = new Promise<void>(resolve => { this.ready = resolve; });

  constructor(readonly folder: vscode.WorkspaceFolder, bin: string, private log: vscode.OutputChannel,
              private progress: (s: IndexStatus) => void, private changed: (delta?:IndexDelta) => void) {
    this.exclusions = readExclusions(folder);
    const pattern = new vscode.RelativePattern(folder, glob);
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
    this.client = new LanguageClient('source-onsight.' + folder.index, 'Source Onsight · ' + folder.name,
      { command: bin, args: ['lsp', folder.uri.fsPath], options: {cwd: folder.uri.fsPath} },
      { workspaceFolder: folder, documentSelector: [{scheme:'file', pattern}] as vscode.DocumentSelector as LanguageClientOptions['documentSelector'], outputChannel: log,
        middleware: { provideHover: (document, position, token, next) =>
          vscode.workspace.getConfiguration('source-onsight', document.uri).get<boolean>('hover', false) ? next(document, position, token) : null },
        initializationOptions: () => ({followBuildConfig:true,fastPreview:true,...this.indexOptions()}) });
    this.handles.push(
      this.client.onNotification('si/progress', ({phase,done,total}) => {
        if (!this.preview && phase !== 'done') { this.progress(status('building',done,total)); }
      }),
      this.client.onNotification('source-onsight/preview', (stats: Stats) => {
        this.preview=true;
        this.progressLabel?.dispose();
        this.progressLabel=vscode.window.setStatusBarMessage('$(sync~spin) Source Onsight 快速预览 · 正在核对宏展开');
        log.appendLine(folder.name+' · 快速预览 '+JSON.stringify(stats));
        this.ready();
        this.progress(status('preview',stats.files,stats.files));
        this.changed();
      }),
      this.client.onNotification('source-onsight/changed', (stats: Stats) => {
        if (logging()) { log.appendLine('[perf] index '+stats.ms?.toFixed(1)+'ms parsed='+stats.parsed+' changed='+stats.changed); }
        this.report(stats);
        this.changed(stats.uris && stats.names ? {
          uris:new Set(stats.uris.map(u=>vscode.Uri.parse(u).toString())),names:new Set(stats.names)
        } : undefined);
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
        if (stats.error) { this.progress({...status('error'),error:stats.error}); return; }
        this.report(stats);
        this.changed();
      }),
      this.client.onDidChangeState(e => {
        if (e.newState === State.Stopped) { this.ready(); }
      }),
      vscode.workspace.onDidChangeConfiguration(e=>{
        if (e.affectsConfiguration('source-onsight.index',folder.uri) || e.affectsConfiguration('source-onsight.maxIndexFileSize',folder.uri)) {
          this.exclusions = readExclusions(folder);
          clearTimeout(this.settingsTimer);
          this.settingsTimer = setTimeout(() => {
            void this.sync().catch(err => log.appendLine(String(err)));
          }, 250);
        }
      }),
      vscode.workspace.onDidChangeTextDocument(e=>{
        if (e.contentChanges.length && this.belongs(e.document.uri)) { this.edit(e.document.uri); }
      }),
      vscode.workspace.onDidSaveTextDocument(doc=>{
        if (this.belongs(doc.uri)) { this.dirty.delete(doc.uri.toString()); }
      }),
      vscode.workspace.onDidCloseTextDocument(doc=>this.dirty.delete(doc.uri.toString())),
      ...[this.watcher.onDidChange,this.watcher.onDidCreate,this.watcher.onDidDelete].map(event=>event(uri=>this.queue(uri))));
    this.progress(status('scanning'));
    this.started = this.client.start();
    void this.started.catch(e => {
      this.progress({...status('error'),error:String(e)});
      log.appendLine('Norn 启动失败 ' + String(e));
      this.ready();
    });
  }
  private indexOptions() {
    const bytes=vscode.workspace.getConfiguration('source-onsight',this.folder.uri).get<number>('maxIndexFileSize',0);
    const maxIndexFileSize = Number.isSafeInteger(bytes) && bytes>0 ? Math.max(65536,bytes) : 0;
    return { maxIndexFileSize, indexExclusions: this.exclusions.options };
  }
  ignores(uri: vscode.Uri) {
    return this.exclusions.ignores(vscode.workspace.asRelativePath(uri, false));
  }
  private belongs(uri:vscode.Uri) {
    return uri.scheme==='file' && accepted.test(uri.fsPath) &&
      vscode.workspace.getWorkspaceFolder(uri)?.uri.toString()===this.folder.uri.toString() && !this.ignores(uri);
  }
  private edit(uri:vscode.Uri) {
    this.dirty.add(uri.toString());
    clearTimeout(this.edits);
    this.edits=setTimeout(async ()=>{
      if (this.closed || !this.dirty.size) { return; }
      try {
        await this.wait();
        // VS Code can send the dirty-state event just after the content
        // event. Take the authoritative state at dispatch, including undo.
        const docs=new Map(vscode.workspace.textDocuments.map(doc=>[doc.uri.toString(),doc]));
        const changes=[...this.dirty.keys()].map(uri=>({uri,dirty:docs.get(uri)?.isDirty===true}));
        this.dirty.clear();
        if (changes.length) { await this.client.sendNotification('source-onsight/buffers',{changes}); }
      } catch(e) { this.log.appendLine(String(e)); }
    },400);
  }
  queue(uri:vscode.Uri) {
    if (!this.belongs(uri)) { return; }
    this.files.add(uri.toString());
    clearTimeout(this.pending);
    this.pending=setTimeout(async ()=>{
      if (this.closed) { return; }
      try {
        await this.wait();
        const changes=[...this.files].map(uri=>({uri,type:2}));
        this.files.clear();
        // The native server checks existence and content, including renames.
        if (changes.length) { await this.client.sendNotification('workspace/didChangeWatchedFiles',{changes}); }
      } catch(e) { this.log.appendLine(String(e)); }
    },220);
  }
  private report(stats: Stats) {
    if (stats.error) { throw new Error(stats.error); }
    if (stats.limited) {
      const error='宏展开达到安全上限 '+stats.limited+' 次，部分关系可能不完整，未缓存关系图。';
      this.progress({...status('partial',stats.files,stats.files),error});
      this.log.appendLine(error);
      return;
    }
    const skipped=stats.skipped??0;
    this.progress({...status(skipped?'partial':stats.files?'ready':'empty',stats.files,stats.files+skipped),skipped,pending:0});
  }
  async wait() {
    await this.started;
    await this.indexed;
    if (this.closed || !this.client.isRunning()) { throw new Error('Norn 语言服务已停止'); }
  }
  async ask<T>(method: string, params: unknown): Promise<T> {
    await this.wait();
    const started=performance.now();
    try { return await this.client.sendRequest<T>(method,params as object); }
    finally {
      if (logging()) {
        const p=params as {mode?:string;direction?:string};
        this.log.appendLine('[perf] '+method+' '+(p?.mode??p?.direction??'')+' '+(performance.now()-started).toFixed(1)+'ms');
      }
    }
  }
  async sync(scope?: Scope, force=false) {
    this.progress(status('updating'));
    try {
      this.report(await this.ask<Stats>(scope ? 'si/setScope' : force ? 'source-onsight/rebuild' : 'si/sync', scope ?? this.indexOptions()));
      // A dirty document can re-enter the scope without another edit. Forced
      // rebuilds already restore unsaved buffers in the si/ready handler.
      if (!force) {
        const changes = vscode.workspace.textDocuments.filter(doc => doc.isDirty && this.belongs(doc.uri))
          .map(doc => ({uri:doc.uri.toString(), dirty:true}));
        if (changes.length) { await this.client.sendNotification('source-onsight/buffers',{changes}); }
      }
      this.changed();
    } catch (e) {
      this.progress(this.preview?status('preview'):{...status('error'),error:String(e)});
      throw e;
    }
  }
  async stop() {
    this.closed = true;
    this.progressLabel?.dispose();
    clearTimeout(this.edits);
    clearTimeout(this.settingsTimer);
    this.ready();
    clearTimeout(this.pending);
    this.handles.forEach(h => h.dispose());
    this.watcher.dispose();
    await this.started.catch(() => undefined);
    await this.client.dispose();
  }
}

/** One native Norn process per local folder. All panel and search data comes from it. */
export class ProjectIndex {
  private engines = new Map<string, Engine>();
  private progress = new vscode.EventEmitter<IndexStatus>();
  private updated = new vscode.EventEmitter<IndexDelta|undefined>();
  private git:vscode.Disposable;
  readonly onProgress = this.progress.event;
  readonly onUpdated = this.updated.event;
  indexStatus = status('idle');
  private shutdown?: Promise<void>;
  private readonly folders: vscode.Disposable;
  constructor(private context: vscode.ExtensionContext, private log: vscode.OutputChannel) {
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
      engine = new Engine(folder, bin, this.log, s => {
        this.indexStatus = s;
        this.progress.fire(s);
      }, delta => this.updated.fire(delta));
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
    await Promise.all(folders.map(f => this.get(f).wait()));
  }
  ask<T>(method: string, params: unknown, uri?: string) {
    return this.select(uri ?? (params as {textDocument?:Location})?.textDocument?.uri).ask<T>(method,params);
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
    const engine = this.select(fallback?.document.uri.toString());
    const viewColumn = fallback?.viewColumn;
    const pick = vscode.window.createQuickPick<vscode.QuickPickItem & {entry:Entry}>();
    pick.title = 'Source Onsight · Norn 工程符号 · ' + engine.folder.name;
    pick.placeholder = '输入符号名、缩写或多个词，例如 udi 或 dma uart';
    let token = 0;
    const update = async (query: string) => {
      const id = ++token;
      pick.busy = true;
      try {
        const hits = await engine.ask<Entry[]>('si/search',{query,limit:120});
        if (id === token) {
          pick.items = hits.map(entry => ({entry,label:entry.name,description:entry.kind + (entry.declaration ? ' · 声明' : ''),
            detail:entry.file + ':' + entry.line,alwaysShow:true}));
        }
      } catch(e) { if (id === token) { void vscode.window.showErrorMessage(String(e)); } }
      finally { if (id === token) { pick.busy = false; } }
    };
    let timer:NodeJS.Timeout|undefined;
    pick.onDidChangeValue(query=>{
      token++;
      clearTimeout(timer);
      timer=setTimeout(()=>void update(query),100);
    });
    pick.onDidAccept(async () => {
      const hit = pick.selectedItems[0]?.entry;
      if (!hit) { return; }
      pick.hide();
      const {start,end}=hit.range;
      await vscode.window.showTextDocument(vscode.Uri.parse(hit.uri),{
        viewColumn,selection:new vscode.Range(start.line,start.character,end.line,end.character),preview:false});
    });
    pick.onDidHide(() => { token++; clearTimeout(timer); pick.dispose(); });
    pick.show();
    void update('');
  }
  stop() {
    return this.shutdown ??= Promise.all([...this.engines.values()].map(e => e.stop())).then(() => {});
  }
  dispose() {
    this.git.dispose();
    this.folders.dispose();
    this.progress.dispose();
    this.updated.dispose();
    void this.stop();
  }
}
