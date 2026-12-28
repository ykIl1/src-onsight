// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import * as vscode from 'vscode';
import { SourceOnsightController } from './controller';
import { registerSymbolViews } from './symbolViews';
import { registerBookmarks } from './bookmarks';
import { registerHighlights } from './highlights';
import { editShortcut } from './shortcuts';
import { registerUpdates } from './updates';
let current: SourceOnsightController | undefined;

const VIEW_ID = 'source-onsight.contextRelation';

export function activate(context: vscode.ExtensionContext): void {
  const testing=context.extensionMode===vscode.ExtensionMode.Test && process.env.SOURCE_ONSIGHT_TEST==='1';
  const confirmations:boolean[]=[];
  const controller = current = new SourceOnsightController(context,
    testing ? async()=>confirmations.shift()===true : undefined);
  const navigationFallback = () => controller.navigationFallback;
  registerSymbolViews(context, controller.engine, navigationFallback);
  registerBookmarks(context, navigationFallback);
  registerHighlights(context, navigationFallback);
  registerUpdates(context);

  const register = (command: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, handler),
    );
  };

  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider(VIEW_ID, controller, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  register('source-onsight.open', async () => {
    await controller.openPanel(undefined, true);
  });
  const setToolbarAutoHide = (enabled: boolean) => vscode.workspace
    .getConfiguration('source-onsight').update('autoHideToolbar', enabled, vscode.ConfigurationTarget.Global);
  register('source-onsight.enableToolbarAutoHide', () => setToolbarAutoHide(true));
  register('source-onsight.pinToolbar', () => setToolbarAutoHide(false));
  register('source-onsight.detach', () => controller.detach('both'));
  register('source-onsight.detachContext', () => controller.detach('context'));
  register('source-onsight.detachRelation', () => controller.detach('relation'));
  register('source-onsight.dock', () => controller.dock());
  register('source-onsight.singleRelation', () => controller.arrange('single'));
  register('source-onsight.splitRelationColumns', () => controller.arrange('columns'));
  register('source-onsight.splitRelationRows', () => controller.arrange('rows'));
  register('source-onsight.maximizeRelation', () => controller.toggleMaximize());
  register('source-onsight.selectRelationTab', async (tabId) => {
    const id = typeof tabId === 'string' ? tabId : await controller.pickRelationTab();
    if (id) { await controller.selectRelationTab(id); }
  });
  register('source-onsight.refresh', async () => {
    await controller.refresh(true);
  });
  register('source-onsight.toggleFollow', async () => {
    await controller.toggleFollow();
  });
  register('source-onsight.goToDefinition', async () => {
    await controller.goToDefinition();
  });
  register('source-onsight.clear', async () => {
    await controller.clear();
  });
  register('source-onsight.focusContext', async () => {
    await controller.focusPane('context');
  });
  register('source-onsight.focusRelation', async () => {
    await controller.focusPane('relation');
  });
  register('source-onsight.closeContext', () => controller.setPaneVisible('context', false));
  register('source-onsight.closeRelation', () => controller.setPaneVisible('relation', false));
  register('source-onsight.excludeDirectory', () => controller.excludeDirectory());
  register('source-onsight.search', () => controller.search());
  register('source-onsight.editShortcut', menu =>
    editShortcut((menu as { sourceOnsightCommand?: unknown } | undefined)?.sourceOnsightCommand));
  register('source-onsight.editClearHighlightsShortcut', () => editShortcut('clearHighlights'));
  register('source-onsight.openSettings', async () => {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      '@ext:source-onsight-local.source-onsight',
    );
  });
  register('source-onsight.toggleContextLock', async () => {
    await controller.toggleLock('context');
  });
  register('source-onsight.toggleRelationLock', async () => {
    await controller.toggleLock('relation');
  });
  register('source-onsight.relationCallers', async () => {
    await controller.setRelationMode('callers');
  });
  register('source-onsight.relationCallees', async () => {
    await controller.setRelationMode('callees');
  });
  register('source-onsight.relationReferences', async () => {
    await controller.setRelationMode('references');
  });
  register('source-onsight.relationBoth', async () => {
    await controller.setRelationMode('both');
  });
  register('source-onsight.relationContains', async () => {
    await controller.setRelationMode('contains');
  });
  register('source-onsight.relationType', async () => {
    await controller.setRelationMode('type');
  });
  register('source-onsight.relationInstances', async () => {
    await controller.setRelationMode('instances');
  });
  register('source-onsight.relationMemberAccess', async () => {
    await controller.setRelationMode('memberAccess');
  });
  register('source-onsight.relationDeclarations', async () => {
    await controller.setRelationMode('declarations');
  });
  register('source-onsight.syncIndex', () => controller.engine.sync());
  register('source-onsight.rebuildIndex', async () => {
    await controller.rebuildIndex();
  });
  register('source-onsight.increaseDepth', async () => {
    await controller.adjustDepth(1);
  });
  register('source-onsight.decreaseDepth', async () => {
    await controller.adjustDepth(-1);
  });
  register('source-onsight.newRelationWindow', async () => {
    await controller.newRelationTab();
  });
  register('source-onsight.closeRelationWindow', async () => {
    await controller.closeActiveRelationTab();
  });
  register('source-onsight.nextRelationView', async () => {
    await controller.cycleLayout();
  });
  register('source-onsight.copyRelationTree', async () => {
    await controller.copyRelationTree();
  });
  register('source-onsight.openUserGuide', async () => {
    const guide = vscode.Uri.joinPath(context.extensionUri, 'README.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', guide);
    } catch {
      await vscode.commands.executeCommand('vscode.open', guide);
    }
  });

  void controller.startBackgroundIndex();

  if (testing) {
    register('source-onsight.__confirmClangd', answer => {
      if (typeof answer==='boolean') { confirmations.push(answer); }
      return confirmations.length;
    });
    register('source-onsight.__query', (method, params) => controller.engine.ask(String(method), params));
    register('source-onsight.__getState', () => controller.getStateForTests());
    register('source-onsight.__setVerification', (enabled,root) => {
      if (typeof enabled==='boolean' && typeof root==='string') {
        return controller.onWebviewMessage({type:'setVerification',enabled,root});
      }
    });
    register('source-onsight.__tileAction', (type, fromTab) => {
      if ((type === 'refresh' || type === 'toggleLock') && typeof fromTab === 'string') {
        return controller.onWebviewMessage({ type, pane: 'relation', fromTab });
      }
    });
    register(
      'source-onsight.__previewNode',
      (nodeId: unknown, siteIndex: unknown) => controller.previewNodeForTests(
        String(nodeId),
        typeof siteIndex === 'number' ? siteIndex : undefined,
      ),
    );
  }
}

export async function deactivate(): Promise<void> { await current?.stop(); current = undefined; }
