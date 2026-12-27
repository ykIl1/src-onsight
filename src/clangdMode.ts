import * as vscode from 'vscode';
import { officialExtension, runningClient, verificationState } from './clangd';
import type { VerificationState } from './protocol';

const section='source-onsight.clangd';
const approvalKey='source-onsight.clangd.approvals';
type Folder=vscode.WorkspaceFolder;
type Client=ReturnType<typeof runningClient>['client'];
export type ConfirmEnable=(scope:string)=>Thenable<boolean>;
type Scope={id:string; target:vscode.ConfigurationTarget; label:string; folder?:Folder};
type Values=Map<string,boolean|undefined>;
const root=(folder:Folder)=>folder.uri.toString();
const localFolders=()=>vscode.workspace.workspaceFolders?.filter(f=>f.uri.scheme==='file') ?? [];
const config=(scope:Scope)=>vscode.workspace.getConfiguration(section,scope.folder?.uri);
function scopes():Scope[] {
  const target=vscode.ConfigurationTarget;
  const result:Scope[]=[{id:'user',target:target.Global,label:'用户设置（所有工作区）'}];
  if (vscode.workspace.workspaceFolders?.length || vscode.workspace.workspaceFile) {
    result.push({id:'workspace',target:target.Workspace,label:'当前工作区'});
  }
  if (vscode.workspace.workspaceFile) {
    for (const folder of localFolders()) {
      result.push({id:root(folder),target:target.WorkspaceFolder,label:'文件夹 '+folder.name,folder});
    }
  }
  return result;
}
function read(scope:Scope) {
  const value=config(scope).inspect<boolean>('enabled');
  return scope.id==='user' ? value?.globalValue : scope.id==='workspace' ? value?.workspaceValue : value?.workspaceFolderValue;
}
function source(values:Values, folder:Folder) {
  const id=root(folder);
  return values.get(id)!==undefined ? id : values.get('workspace')!==undefined ? 'workspace' : 'user';
}
function available(folder:Folder) {
  try { return runningClient(officialExtension(folder.uri)).client; }
  catch { return undefined; }
}
const ask:ConfirmEnable=async scope=>{
  const detail='Norn 先显示查询结果，再复用官方扩展的 clangd 服务，按需补充 C/C++ 符号、引用和调用关系。重命名需双方结果一致。服务中断时会关闭当前工程的开关，恢复后需手动开启。';
  return await vscode.window.showWarningMessage(`为${scope}启用 clangd 语义补充？`,{modal:true,detail},'启用')==='启用';
};

// The persisted preference is not permission to use an arbitrary future
// LanguageClient. Approval binds each root to one running shared client.
export class ClangdMode implements vscode.Disposable {
  private readonly changes=new vscode.EventEmitter<void>();
  readonly onDidChange=this.changes.event;
  private readonly listeners:vscode.Disposable[]=[];
  private readonly active=new Map<string,{folder:Folder;client:Client;watch?:vscode.Disposable}>();
  private readonly saved:Values=new Map();
  private readonly approval:Record<string,string|false>;
  private disposed=false;
  private timer?:NodeJS.Timeout;
  private queue=Promise.resolve();

  constructor(private log:vscode.OutputChannel, private confirmEnable:ConfirmEnable=ask, private memory?:vscode.Memento,
              private ownsSettings:()=>boolean=()=>vscode.window.state.focused) {
    this.approval={...memory?.get<Record<string,string|false>>(approvalKey)};
    for (const scope of scopes()) { this.saved.set(scope.id,read(scope)); }
    this.listeners.push(
      vscode.workspace.onDidChangeConfiguration(event=>{
        if (event.affectsConfiguration('clangd.enable')) { this.check(); }
        if (event.affectsConfiguration(section+'.enabled')) {
          const focused=this.ownsSettings();
          void this.schedule(()=>this.settingsChanged(focused));
        }
      }),
      vscode.window.onDidChangeWindowState(event=>{
        if (event.focused) { void this.schedule(async()=>this.reconcile()); }
      }),
      vscode.extensions.onDidChange(()=>this.check()),
      vscode.workspace.onDidChangeWorkspaceFolders(event=>{
        for (const folder of event.removed) {
          this.detach(folder);
          this.remember(folder,undefined);
          this.saved.delete(root(folder));
        }
        for (const scope of scopes()) {
          if (!this.saved.has(scope.id)) { this.saved.set(scope.id,read(scope)); }
        }
        void this.schedule(()=>this.initialize(event.added.filter(f=>f.uri.scheme==='file')));
      }),
    );
    void this.schedule(()=>this.initialize(localFolders()));
  }

  private schedule(job:()=>Promise<void>) {
    this.queue=this.queue.then(()=>this.disposed ? undefined : job()).catch(error=>{
      this.log.appendLine('clangd 设置更新失败 '+String(error));
      if (!this.disposed) { void vscode.window.showWarningMessage('无法更新 clangd 设置，请检查工作区设置。'); }
    });
    return this.queue;
  }

  private remember(folder:Folder, decision:string|false|undefined) {
    const key=root(folder);
    if (this.approval[key]===decision) { return; }
    if (decision===undefined) { delete this.approval[key]; } else { this.approval[key]=decision; }
    if (this.memory) {
      void Promise.resolve(this.memory.update(approvalKey,{...this.approval})).catch(e=>this.log.appendLine(String(e)));
    }
  }

  private async initialize(folders:readonly Folder[]) {
    const decisions=new Map<string,Client|false>();
    for (const folder of folders) {
      if (this.disposed) { return; }
      const key=root(folder), scope=source(this.saved,folder);
      if (this.saved.get(scope)!==true) { this.remember(folder,undefined); continue; }
      if (this.approval[key]===false) { continue; }
      const client=available(folder);
      // A checked-in or inherited setting still needs consent. Ask only
      // once per scope, even if many roots inherit the same preference.
      if (client && this.approval[key]!==scope && !decisions.has(scope)) {
        if (!this.ownsSettings()) { continue; }
        const label=scope===key ? '文件夹 '+folder.name : scope==='user' ? '当前工作区（继承用户设置）' : '当前工作区';
        decisions.set(scope,await this.confirmEnable(label) ? client : false);
      }
      if (this.disposed || !localFolders().some(f=>root(f)===key)) { continue; }
      if (!client || available(folder)!==client || (this.approval[key]!==scope && decisions.get(scope)!==client)) {
        this.remember(folder,false);
        continue;
      }
      if (vscode.workspace.getConfiguration(section,folder.uri).get<boolean>('enabled',false)!==true) { continue; }
      this.attach(folder,client);
      this.changes.fire();
    }
  }

  private attach(folder:Folder, client:Client) {
    this.detach(folder);
    this.remember(folder,source(this.saved,folder));
    const watch=(client as Client & {onDidChangeState?:vscode.Event<unknown>}).onDidChangeState?.(()=>this.check());
    this.active.set(root(folder),{folder,client,watch});
    // Also handle silent replacements while the webview is hidden.
    this.timer ??= setInterval(()=>this.check(),1500);
  }

  private detach(folder:Folder) {
    const session=this.active.get(root(folder));
    if (!session) { return; }
    this.active.delete(root(folder));
    session.watch?.dispose();
    if (!this.active.size) { clearInterval(this.timer); this.timer=undefined; }
  }

  private check() {
    for (const {folder} of this.active.values()) { this.isEnabled(folder); }
  }

  private permitted(folder:Folder) {
    const scope=source(this.saved,folder);
    return this.saved.get(scope)===true && this.approval[root(folder)]===scope;
  }

  private reconcile() {
    let changed=false;
    for (const {folder} of this.active.values()) {
      if (this.permitted(folder)) { continue; }
      this.detach(folder);
      this.remember(folder,undefined);
      changed=true;
    }
    if (changed) { this.changes.fire(); }
  }

  isEnabled(folder:Folder):boolean {
    const session=this.active.get(root(folder));
    if (!session || this.disposed) { return false; }
    if (available(folder)===session.client) { return this.permitted(folder); }
    this.detach(folder);
    this.remember(folder,false);
    queueMicrotask(()=>{ if (!this.disposed) { this.changes.fire(); } });
    // Never change user settings or another folder's inherited preference
    // because this root lost the service.
    if (!this.ownsSettings()) { return false; }
    void this.schedule(async()=>{
      const id=source(this.saved,folder);
      if (!this.ownsSettings() || this.active.has(root(folder)) ||
          id!==(vscode.workspace.workspaceFile ? root(folder) : 'workspace')) { return; }
      const scope=scopes().find(s=>s.id===id);
      if (scope && read(scope)===true) { await this.write(scope,false); }
    });
    return false;
  }

  state(folder?:Folder,document?:vscode.TextDocument,inScope=true):VerificationState {
    const status=verificationState(folder,document,inScope);
    return {...status,enabled:!!folder && this.isEnabled(folder) && status.available};
  }

  private async write(scope:Scope,value:boolean|undefined) {
    try {
      if (read(scope)!==value) { await config(scope).update('enabled',value,scope.target); }
    } catch (error) {
      // A rejected write must not grant permission, or make future explicit
      // requests fail the stale-value check against a value never restored.
      this.saved.set(scope.id,read(scope));
      this.reconcile();
      throw error;
    }
    if (!scope.folder || localFolders().some(f=>root(f)===scope.id)) { this.saved.set(scope.id,value); }
  }

  private async change(scope:Scope,value:boolean|undefined,origin:'panel'|'settings'|'background',valid:()=>boolean=()=>true) {
    const before=this.saved.get(scope.id);
    const after=new Map(this.saved).set(scope.id,value);
    const folders=localFolders().filter(f=>source(this.saved,f)===scope.id || source(after,f)===scope.id);
    // Resetting an override can expose a true preference at a parent scope.
    const enabled=value ?? folders.some(f=>after.get(source(after,f))===true);
    if (!valid()) { return; }
    if (!enabled) {
      // Native Settings has already saved the opt-out. Never restore the
      // old true value, even briefly, in this or another window.
      if (origin==='panel') {
        if (read(scope)!==before) { return; }
        await this.write(scope,value);
        if (this.disposed) { return; }
      } else {
        this.saved.set(scope.id,value);
      }
      for (const folder of folders) {
        this.detach(folder);
        this.remember(folder,undefined);
      }
      this.changes.fire();
      return;
    }
    // Only the window handling the opt-in may restore the previous
    // setting and ask for permission. Other windows must never opt in.
    if (origin==='background') {
      this.saved.set(scope.id,value);
      this.changes.fire();
      return;
    }
    if (origin==='settings') { await this.write(scope,before); }
    const affected=folders.map(folder=>({folder,client:available(folder)}));
    if (affected.some(f=>!f.client) || (!affected.length && !localFolders().some(available))) {
      void vscode.window.showWarningMessage('请在受信任的工程中打开 C/C++ 文件，等待官方 clangd 服务就绪后再开启。');
      return;
    }
    if (!await this.confirmEnable(scope.label) || this.disposed || !valid() ||
        read(scope)!==before || !scopes().some(s=>s.id===scope.id) ||
        affected.some(f=>!localFolders().some(current=>root(current)===root(f.folder)) ||
          available(f.folder)!==f.client)) { return; }
    await this.write(scope,value);
    if (this.disposed || read(scope)!==value) { return; }
    const roots=new Set(localFolders().map(root));
    const remaining=affected.filter(f=>roots.has(root(f.folder)));
    // The service can stop while VS Code writes settings. Never bind that
    // consent to a replacement client or leave a fresh opt-in on disk.
    if (remaining.some(f=>available(f.folder)!==f.client)) {
      await this.write(scope,before);
      return;
    }
    for (const {folder,client} of remaining) {
      if (client) { this.attach(folder,client); }
    }
    this.changes.fire();
  }

  private async settingsChanged(focused:boolean) {
    // Serialized events observe our own writes as already accepted, never
    // as new requests. Only an opt-in needs a rollback before prompting.
    for (const scope of scopes()) {
      const value=read(scope), previous=this.saved.get(scope.id);
      if (value===previous || this.disposed) { continue; }
      const owner=focused && this.ownsSettings();
      if (value===undefined || typeof value==='boolean') {
        await this.change(scope,value,owner?'settings':'background');
      } else if (owner) { await this.write(scope,previous); }
    }
  }

  setEnabled(folder:Folder,enabled:boolean,valid:()=>boolean=()=>true):Promise<void> {
    return this.schedule(async()=>{
      if (enabled===this.isEnabled(folder) || !localFolders().some(f=>root(f)===root(folder))) { return; }
      const id=vscode.workspace.workspaceFile ? root(folder) : 'workspace';
      const scope=scopes().find(s=>s.id===id);
      if (scope) { await this.change(scope,enabled,'panel',valid); }
    });
  }

  dispose() {
    this.disposed=true;
    clearInterval(this.timer);
    for (const {watch} of this.active.values()) { watch?.dispose(); }
    this.active.clear();
    for (const listener of this.listeners) { listener.dispose(); }
    this.changes.dispose();
  }
}
