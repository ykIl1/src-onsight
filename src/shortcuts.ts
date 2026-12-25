import * as vscode from 'vscode';
import { parse, type ParseError } from 'jsonc-parser';

const actions = ['search', 'findFileSymbol', 'addBookmark', 'showBookmarks', 'toggleHighlight', 'clearHighlights'] as const;
export type ShortcutLabels = Record<typeof actions[number], string>;
interface Binding { command: string; key: string; mac?: string; linux?: string; win?: string }

export function editShortcut(action: unknown) {
  if (!actions.some(id => id === action)) { return; }
  return vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', `@command:source-onsight.${action}`);
}

function label(key: string): string {
  return key.trim().split(/\s+/).map(chord => chord.split('+').map(part =>
    part.charAt(0).toUpperCase() + part.slice(1)
  ).join('+')).join(' ');
}

/** Show the last user binding for each command. A "-command" rule removes
 * the extension default only, not a replacement earlier in the same file. */
export function shortcutLabels(defaults: Binding[], text: string, platform = process.platform): ShortcutLabels | undefined {
  const errors: ParseError[] = [];
  const rules = parse(text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true, allowEmptyContent: true });
  if (errors.length || (rules !== undefined && !Array.isArray(rules))) { return undefined; }
  const labels = {} as ShortcutLabels;
  for (const action of actions) {
    const id = `source-onsight.${action}`;
    const binding = defaults.find(entry => entry.command === id);
    const os = platform === 'darwin' ? 'mac' : platform === 'linux' ? 'linux' : 'win';
    const key = binding?.[os] ?? binding?.key ?? '';
    let userKey: string | undefined;
    let removed = false;
    for (const rule of rules ?? []) {
      if (typeof rule?.key !== 'string') { continue; }
      if (rule.command === id) { userKey = rule.key; }
      if (rule.command === `-${id}` && rule.key.trim().toLowerCase() === key.toLowerCase()) { removed = true; }
    }
    labels[action] = label(userKey ?? (removed ? '' : key));
  }
  return labels;
}

/** VS Code has no public resolved-keybindings API. On desktop the active
 * profile owns both globalStorage/<extension> and keybindings.json. */
export class ToolbarShortcuts implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;
  private revision = 0;
  labels: ShortcutLabels;

  constructor(context: vscode.ExtensionContext, changed: () => void) {
    const defaults: Binding[] = context.extension.packageJSON.contributes.keybindings;
    this.labels = shortcutLabels(defaults, '[]')!;
    const storage = context.globalStorageUri;
    if (!['file', 'vscode-userdata'].includes(storage.scheme) || !/\/globalStorage\/[^/]+$/i.test(storage.path)) { return; }
    // Desktop can expose the profile as vscode-userdata:. Watch its local
    // directory so atomic saves, deletions and native keybinding edits all fire.
    const profile = vscode.Uri.joinPath(storage.with({ scheme: 'file' }), '..', '..');
    const file = vscode.Uri.joinPath(profile, 'keybindings.json');
    const refresh = async (revision: number) => {
      let text: string;
      try {
        text = new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
      } catch (error) {
        if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) { return; }
        text = '[]';
      }
      if (revision !== this.revision) { return; }
      const next = shortcutLabels(defaults, text);
      if (next && actions.some(id => this.labels[id] !== next[id])) {
        this.labels = next;
        changed();
      }
    };
    const schedule = () => {
      const revision = ++this.revision;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void refresh(revision), 100);
    };
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(profile, 'keybindings.json'));
    this.subscriptions.push(watcher, watcher.onDidCreate(schedule), watcher.onDidChange(schedule), watcher.onDidDelete(schedule));
    void refresh(this.revision);
  }

  dispose() {
    ++this.revision;
    clearTimeout(this.timer);
    this.subscriptions.forEach(item => item.dispose());
  }
}
