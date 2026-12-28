import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import * as vscode from 'vscode';
import type { HostMessage } from './protocol';

/** Only the visible dock in the focused local editor needs a native hit test. */
export class PanelTitleHover implements vscode.Disposable {
  private child?: ChildProcess;
  private target?: vscode.Webview;
  private inside = false;
  private failed = false;

  constructor(private readonly extensionPath: string, private readonly log: vscode.OutputChannel) {}

  update(view: vscode.WebviewView | undefined): void {
    const target = view?.visible && vscode.window.state.focused ? view.webview : undefined;
    if (target === this.target || this.failed || process.platform !== 'win32' || vscode.env.remoteName) { return; }
    if (view?.visible && view.webview === this.target) { this.notify(false); }
    this.dispose();
    if (!target) { return; }

    this.target = target;
    // A retained iframe can miss both pointerleave and visibilitychange
    // when the user switches panels. Start each attachment from rest.
    void target.postMessage({type:'resetToolbarHover'} satisfies HostMessage);
    const child = this.child = spawn(join(this.extensionPath, 'bin', 'panel-hover.exe'), [String(process.ppid)], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      if (child === this.child && (line === '1' || line === '0')) { this.notify(line === '1'); }
    });
    const unavailable = () => {
      if (child !== this.child) { return; }
      this.failed = true;
      this.notify(false);
      this.dispose();
      this.log.appendLine('Windows 面板标题栏检测不可用，仍可悬停在面板上沿展开工具栏。');
    };
    child.once('error', unavailable);
    child.once('exit', unavailable);
    child.stdin.on('error', unavailable);
    lines.on('error', unavailable);
  }

  private notify(inside: boolean): void {
    if (inside === this.inside) { return; }
    this.inside = inside;
    const message: HostMessage = { type: 'panelTitleHover', inside };
    void this.target?.postMessage(message);
  }

  dispose(): void {
    const child = this.child;
    this.child = undefined;
    child?.stdin?.end();
    this.inside = false;
    this.target = undefined;
  }
}
