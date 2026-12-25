import * as vscode from 'vscode';
import {latest, repository, installUpdate, Update} from './release';

const DAY = 24 * 60 * 60 * 1000;
const command = 'source-onsight.checkForUpdates';
const configuration = () => vscode.workspace.getConfiguration('source-onsight.updates');

// A workspace must never be able to redirect an extension update.
function setting<T>(key: string, fallback: T) {
  const value = configuration().inspect<T>(key);
  return value?.globalValue ?? value?.defaultValue ?? fallback;
}

export function registerUpdates(context: vscode.ExtensionContext) {
  let checking = false;
  let disposed = false;
  let pendingVersion = '';
  let request: AbortController | undefined;
  const installed = context.extension.packageJSON.version as string;
  const source = () => setting('repository', '').trim() || context.extension.packageJSON.sourceOnsightReleaseRepository || '';
  const reload = async () => {
    if (await vscode.window.showInformationMessage('Source Onsight ' + pendingVersion + ' 已安装，重载窗口后生效。', '重载窗口') === '重载窗口') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
  };

  async function check(manual: boolean) {
    if (disposed || (!manual && !setting('autoCheck',true))) { return; }
    if (checking) {
      if (manual) { vscode.window.setStatusBarMessage('Source Onsight 正在检查或安装更新。', 4000); }
      return;
    }
    if (pendingVersion) { if (manual) { await reload(); } return; }
    let interactive = manual;
    checking = true;
    try {
      let raw = source();
      if (!raw && manual) {
        raw = await vscode.window.showInputBox({title:'Source Onsight · GitHub 更新来源',
          prompt:'请输入你信任的公开发布仓库。插件会从该仓库下载并安装可执行代码。',
          placeHolder:'owner/source-onsight',
          validateInput: v => { try { repository(v); } catch { return '请输入 owner/repo 或完整的 GitHub 仓库地址'; } }});
        if (raw) { await configuration().update('repository',repository(raw),vscode.ConfigurationTarget.Global); }
      }
      if (!raw || disposed) { return; }
      const repo = repository(raw);
      const key = 'updateCheck:' + repo;
      if (!manual) {
        const age = Date.now() - context.globalState.get<number>(key,0);
        if (age >= 0 && age < DAY) { return; }
      }
      if (process.platform !== 'win32' || process.arch !== 'x64' || vscode.env.remoteName) {
        if (manual) { void vscode.window.showInformationMessage('当前仅支持 Windows x64 本地窗口升级。'); }
        return;
      }
      const load = async (): Promise<Update|undefined> => {
        request = new AbortController();
        const timer = setTimeout(()=>request?.abort(), 30000);
        try { return await latest(repo, installed, request.signal); }
        finally { clearTimeout(timer); }
      };
      const update = manual ? await vscode.window.withProgress({
        location:vscode.ProgressLocation.Notification,title:'Source Onsight 正在检查 GitHub Releases…'},load) : await load();
      await context.globalState.update(key,Date.now());
      if (disposed) { return; }
      if (!update) {
        if (manual) { void vscode.window.showInformationMessage('Source Onsight ' + installed + ' 已是最新稳定版。'); }
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        'Source Onsight 可升级 ' + installed + ' → ' + update.version + '，来源 github.com/' + repo,
        '立即升级','查看发布说明','稍后');
      if (disposed) { return; }
      if (choice === '查看发布说明') { await vscode.env.openExternal(vscode.Uri.parse(update.page)); return; }
      if (choice !== '立即升级' || repository(source()) !== repo) { return; }
      interactive = true;
      await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,
        title:'Source Onsight 正在下载并校验 ' + update.version, cancellable:true}, async (progress,token) => {
          const controller = request = new AbortController();
          const cancel = token.onCancellationRequested(() => controller.abort());
          const timeout = setTimeout(()=>controller.abort(),120000);
          try {
            await installUpdate(update, context.extension.id, vscode.version, controller.signal, file => {
              clearTimeout(timeout);
              cancel.dispose();
              progress.report({message:'正在安装，请等待 VS Code 完成'});
              return vscode.commands.executeCommand('workbench.extensions.installExtension',vscode.Uri.file(file));
            });
            pendingVersion = update.version;
          } finally { clearTimeout(timeout); cancel.dispose(); }
        });
      if (!disposed) { await reload(); }
    } catch (error) {
      if (disposed) { return; }
      const message = request?.signal.aborted ? '操作已取消或超时。' : (error instanceof Error ? error.message : String(error));
      if (interactive) { void vscode.window.showErrorMessage('Source Onsight 更新失败。' + message); }
      else { console.warn('Source Onsight 更新检查失败', message); }
    } finally { checking = false; request = undefined; }
  }

  const first = setTimeout(() => void check(false), 15000);
  const repeat = setInterval(() => void check(false), DAY);
  context.subscriptions.push(
    vscode.commands.registerCommand(command,()=>check(true)),
    {dispose() { disposed = true; clearTimeout(first); clearInterval(repeat); request?.abort(); }}
  );
}
