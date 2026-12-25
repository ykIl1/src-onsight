// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import * as vscode from 'vscode';
import type { Disposable, Event, Uri } from 'vscode';

interface GitChange {
  readonly uri: Uri;
  readonly originalUri?: Uri;
  readonly renameUri?: Uri;
}

export interface GitRepository {
  readonly state: {
    readonly HEAD?: { name?: string; commit?: string };
    readonly onDidChange: Event<void>;
  };
  diffWith?(ref: string): Promise<readonly GitChange[]>;
}

export function watchRepositoryHead(
  repo: GitRepository,
  rescan: () => void,
  log: (text: string) => void,
  onChanges: (files: readonly Uri[]) => void,
): Disposable {
  let disposed = false;
  let commit = repo.state.HEAD?.commit;
  let name = repo.state.HEAD?.name;
  let pending = Promise.resolve();

  const listener = repo.state.onDidChange(() => {
    const { commit: next, name: nextName } = repo.state.HEAD ?? {};
    const previous = commit;
    const sameName = name === nextName;
    commit = next;
    name = nextName;
    if (previous === next && (next || sameName)) { return; }

    // Serialize adjacent HEAD pairs per repository, even if another checkout
    // finishes before the first diff. Only paths, never old contents, are sent.
    pending = pending.then(async () => {
      if (disposed) { return; }
      if (!previous || !next || !repo.diffWith) {
        rescan();
        return;
      }

      // vscode.git diffBetween uses A...B (merge base), which misses changes
      // removed by switching branches or going backwards. Compare trees A..B.
      const changes = await repo.diffWith(`${previous}..${next}`);
      if (disposed) { return; }
      const files = new Map<string, Uri>();
      for (const { uri, originalUri, renameUri } of changes) {
        for (const path of [originalUri, uri, renameUri]) {
          if (path) { files.set(path.toString(), path); }
        }
      }
      if (files.size) { onChanges([...files.values()]); }
    }).catch(error => {
      if (disposed) { return; }
      log(`Git HEAD diff failed: ${String(error)}`);
      rescan();
    });
  });
  return {
    dispose() {
      disposed = true;
      listener.dispose();
    },
  };
}

interface GitExtension {
  getAPI(version: 1): {
    repositories: readonly GitRepository[];
    onDidOpenRepository: vscode.Event<GitRepository>;
    onDidCloseRepository: vscode.Event<GitRepository>;
  };
}

/** Git's own API also handles linked worktrees, where .git is not a directory. */
export function watchGitHead(
  rescan: () => void,
  log: (text: string) => void,
  onChanges: (files: readonly vscode.Uri[]) => void,
): vscode.Disposable {
  const listeners = new Map<GitRepository, vscode.Disposable>();
  const subscriptions: vscode.Disposable[] = [];
  let disposed = false;
  function observe(repo: GitRepository): void {
    if (disposed || listeners.has(repo)) { return; }
    listeners.set(repo, watchRepositoryHead(repo, rescan, log, onChanges));
  }
  void (async () => {
    const git = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!git) { throw new Error('vscode.git not found'); }
    const extension = await git.activate();
    if (disposed) { return; }
    const api = extension.getAPI(1);
    api.repositories.forEach(observe);
    subscriptions.push(api.onDidOpenRepository(observe));
    subscriptions.push(api.onDidCloseRepository(repo => {
      listeners.get(repo)?.dispose();
      listeners.delete(repo);
    }));
  })().catch(error => {
    if (disposed) { return; }
    log(`Git HEAD listener unavailable: ${String(error)}`);
    rescan();
  });
  return new vscode.Disposable(() => {
    disposed = true;
    subscriptions.forEach(listener => listener.dispose());
    listeners.forEach(listener => listener.dispose());
    listeners.clear();
  });
}
