// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { PaneLayout, ToolbarCommandMessage } from './protocol';

export function getWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  floating?: PaneLayout,
): string {
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'media', 'webview.js'),
  );
  const graphUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'media', 'relationGraph.js'),
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'media', 'webview.css'),
  );
  const nonce = crypto.randomBytes(24).toString('base64');
  const shortcut = (command: Exclude<ToolbarCommandMessage['type'], 'openSettings'>) =>
    `data-vscode-context='{"webviewSection":"sourceOnsightShortcut","sourceOnsightCommand":"${command}","preventDefaultContextMenuItems":true}'`;
  const refreshIcon = `<svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2">
    <path d="M13.2 6.2A5.5 5.5 0 1 0 13 10.5"/><path d="M13.2 2.8v3.4H9.8"/>
  </svg>`;

  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';"
  />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Source Onsight Context &amp; Relation</title>
</head>
<body data-display="${floating ?? 'both'}" data-host="${floating ?? 'both'}" data-floating="${Boolean(floating)}">
  <div class="app-shell" id="app">
    <div class="loading-bar" id="loading-bar" aria-hidden="true"></div>
    <div class="toolbar-edge" id="toolbar-edge" aria-hidden="true"></div>

    <header class="topbar" id="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke-linecap="round">
            <ellipse cx="11" cy="17" rx="9" ry="3.6" stroke="#D6E4FF" stroke-width="2.2"/>
            <path d="M19.4 3 11 17" stroke="#7CE85A" stroke-width="2.8"/>
          </svg>
        </span>
        <span class="brand-title">Source Onsight</span>
        <div class="pane-switches" role="group" aria-label="显示或关闭窗口">
          <button class="tool-button" type="button" data-toggle-pane="context" aria-controls="context-pane">Context</button>
          <button class="tool-button" type="button" data-toggle-pane="relation" aria-controls="relation-pane">Relation</button>
        </div>
      </div>
      <div class="symbol-nav" role="group" aria-label="符号、书签与高亮">
        <button class="tool-button" id="symbol-search" type="button" ${shortcut('search')} title="在整个工程中搜索符号&#10;也可在资源管理器 → Project Symbols 中搜索" aria-label="在整个工程中搜索符号">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <circle cx="6.5" cy="6.5" r="4.8"/><path d="m10 10 4.4 4.4"/>
          </svg>
          <span>工程符号</span><kbd hidden></kbd>
        </button>
        <button class="tool-button" id="file-symbol-search" type="button" ${shortcut('findFileSymbol')} title="在当前文件中搜索符号和局部变量&#10;打开资源管理器 → File Symbols 搜索框" aria-label="在当前文件中搜索符号和局部变量">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 14.5H2V1.5h7L12.5 5v1M9 1.5V5h3.5"/><circle cx="9.5" cy="10" r="3"/><path d="m11.7 12.2 2.8 2.8"/>
          </svg>
          <span>文件符号</span><kbd hidden></kbd>
        </button>
        <button class="tool-button" id="add-bookmark-button" type="button" ${shortcut('addBookmark')} title="添加当前行书签，也可选择已有书签跳转" aria-label="添加当前行书签">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
            <path d="M7.5 1.5h-5v13L7 11l4.5 3.5V9M11.5 1v6M8.5 4h6"/>
          </svg>
          <span>添加书签</span><kbd hidden></kbd>
        </button>
        <button class="tool-button" id="bookmarks-button" type="button" ${shortcut('showBookmarks')} title="查看所有书签并跳转" aria-label="查看所有书签">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round">
            <path d="M3.5 1.5h9v13L8 11l-4.5 3.5z"/>
          </svg>
          <span>查看书签</span><kbd hidden></kbd>
        </button>
        <button class="tool-button" id="highlight-button" type="button" ${shortcut('toggleHighlight')} title="在编辑器中将光标放在符号上，点击高亮，再次点击取消" aria-label="高亮或取消高亮当前符号">
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
            <path d="m4.5 8 6.8-6.8 3.5 3.5L8 11.5 4.5 8ZM5 8.5 2.5 11v1h3l2-2M1.5 14.5h9"/>
          </svg>
          <span>高亮</span><kbd hidden></kbd>
        </button>
      </div>
      <div class="topbar-right">
        <span class="tracking-state" id="tracking-state" title="自动符号跟踪"></span>
        <div class="provider-state" id="provider-state" title="当前符号"></div>
        <div class="select-wrap navigation-mode" id="navigation-wrap">
          <select id="navigation-mode" aria-label="符号分析模式" aria-describedby="navigation-help" disabled>
            <option value="norn" selected>仅 Norn</option>
            <option id="verify-clangd" value="clangd" disabled>Norn + clangd</option>
          </select>
          <div id="navigation-help" role="tooltip" tabindex="-1">
            <strong id="navigation-status"></strong>
            <div><b>仅 Norn（默认）</b>：用内置索引解析符号、引用和调用关系。</div>
            <div><b>Norn + clangd</b>：先显示 Norn 结果，再由官方扩展补充 C/C++ 符号、引用和调用关系。C/C++ 重命名需双方结果一致。</div>
            <div>仅开启时需要确认，关闭立即生效，不会停止官方服务。服务中断后回到仅 Norn，恢复后需手动开启。</div>
          </div>
        </div>
        <button class="tool-button" id="follow-button" type="button" title="跟随编辑器光标" aria-label="跟随编辑器光标" aria-pressed="true">
          <span class="tool-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2">
              <path d="M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z"/>
              <circle cx="8" cy="8" r="2.1"/>
            </svg>
          </span>
          <span class="follow-label">跟随</span>
        </button>
        <button class="tool-button icon-only" id="toolbar-more" type="button" popovertarget="toolbar-extras" title="更多操作" aria-label="更多操作" hidden>
          <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="3" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="13" cy="8" r="1.2"/>
          </svg>
        </button>
      </div>
      <div id="toolbar-extras" role="group" aria-label="索引、窗口和设置">
        <button class="tool-button" id="index-button" type="button" title="重建 Norn 符号索引" aria-label="重建 Norn 符号索引">
          <span class="tool-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="20" height="20">
              <defs>
                <linearGradient id="index-fill" x1="0" y1="100%" x2="0" y2="0">
                  <stop offset="0%" stop-color="#119849"/>
                  <stop offset="0%" stop-color="#e33939"/>
                </linearGradient>
              </defs>
              <path fill="url(#index-fill)" d="M2.5 4a7.5 3 0 0 1 15 0v12a7.5 3 0 0 1-15 0z"/>
              <path fill="none" stroke="white" stroke-opacity=".85" d="M3 4q7 5 14 0M3 10q7 5 14 0"/>
            </svg>
          </span>
          <span class="more-label">重建索引</span>
          <span id="index-percent" aria-hidden="true">0%</span>
        </button>
        <button class="tool-button" id="dock-button" type="button" title="返回底部面板">${floating ? '停靠' : '全部停靠'}</button>
        <button class="tool-button" data-detach="both" type="button" title="在独立窗口打开 Source Onsight">${floating ? 'Source Onsight' : '弹出'} ↗</button>
        <button class="tool-button icon-only" id="settings-button" type="button" title="打开 Source Onsight 设置" aria-label="打开 Source Onsight 设置">
          <span class="tool-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" fill-rule="evenodd">
              <path d="M10 1H14L14.5 4L16 4.6L18.4 2.8L21.2 5.6L19.4 8L20 9.5L23 10V14L20 14.5L19.4 16L21.2 18.4L18.4 21.2L16 19.4L14.5 20L14 23H10L9.5 20L8 19.4L5.6 21.2L2.8 18.4L4.6 16L4 14.5L1 14V10L4 9.5L4.6 8L2.8 5.6L5.6 2.8L8 4.6L9.5 4ZM12 7.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9Z"/>
            </svg>
          </span>
          <span class="more-label">设置</span>
        </button>
      </div>
    </header>

    <main class="split" id="split">
      <section class="pane context-pane" id="context-pane" aria-label="Context 窗口">
        <div class="pane-tools" id="context-tools">
          <div class="pane-head">
            <div class="pane-heading">
              <span class="pane-title" id="context-title">上下文</span>
              <span class="symbol-badge" id="kind-badge" hidden></span>
              <span class="context-file" id="context-file" hidden></span>
            </div>
            <div class="pane-head-meta">
              <div class="segmented" id="context-views" role="group" aria-label="Context 内容" hidden>
                <button class="seg-button" id="view-definition" data-context-view="definition" type="button">定义</button>
                <button class="seg-button" id="view-declaration" data-context-view="declaration" type="button">声明</button>
                <button class="seg-button" id="view-type" data-context-view="type" type="button">类型</button>
              </div>
              <span class="match-nav" id="match-nav" hidden>
                <button class="icon-button tiny" id="match-prev" type="button" title="上一个匹配">‹</button>
                <span id="match-label">1 / 1</span>
                <button class="icon-button tiny" id="match-next" type="button" title="下一个匹配">›</button>
              </span>
              <button class="icon-button pane-more" id="context-more" type="button" popovertarget="context-actions" title="更多 Context 操作" aria-label="更多 Context 操作" hidden>…</button>
              <div class="pane-actions" id="context-actions" role="group" aria-label="Context 操作">
                <button class="tool-button" data-detach="context" type="button" title="在独立窗口打开 Context" aria-label="弹出 Context">弹出 ↗</button>
                <button class="icon-button" id="context-back" type="button" title="Context 后退">
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M9.8 3.2 5 8l4.8 4.8"/></svg>
                </button>
                <button class="icon-button" id="context-forward" type="button" title="Context 前进">
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="m6.2 3.2 4.8 4.8-4.8 4.8"/></svg>
                </button>
                <button class="icon-button" id="context-lock" type="button" title="锁定 Context">
                  <svg class="icon-lock" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2">
                    <rect x="3.4" y="7" width="9.2" height="6.2" rx="1.3"/><path d="M5.3 7V5.3a2.7 2.7 0 0 1 5.4 0V7"/>
                  </svg>
                </button>
                <button class="icon-button" id="open-context-button" type="button" title="打开当前定义">
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2">
                    <path d="M6.2 3.2H3.4v9.4h9.4V9.8"/><path d="M9.2 2.9h4v4M13 3.1 7.8 8.3"/>
                  </svg>
                </button>
              </div>
              <button class="icon-button pane-close" data-close-pane="context" type="button" title="关闭 Context" aria-label="关闭 Context">×</button>
            </div>
          </div>
        </div>
        <div class="context-body" id="context-body">
          <div class="placeholder" id="context-placeholder"></div>
          <div class="code-scroll" id="code-scroll" hidden>
            <div class="code-notice" id="context-notice" hidden></div>
            <div class="code-table" id="code-table" role="table" aria-label="定义代码"></div>
          </div>
        </div>
        <footer class="pane-footer" id="context-footer" hidden>
          <span class="footer-summary" id="context-summary"></span>
          <span class="type-name" id="type-name" hidden></span>
          <span class="footer-spacer"></span>
          <button class="text-button" id="copy-context-button" type="button" title="复制符号名称">复制名称</button>
          <button class="text-button" id="goto-button" type="button">打开定义</button>
        </footer>
      </section>

      <div class="splitter" id="splitter" role="separator" aria-orientation="vertical" tabindex="0" title="拖动调整宽度">
        <span class="splitter-grip"></span>
      </div>

      <section class="pane relation-pane" id="relation-pane" aria-label="Relation 窗口">
        <div class="pane-tools" id="relation-tools">
          <div class="pane-head relation-head">
            <div class="relation-options">
              <label class="select-wrap" title="关系类型">
                <span class="option-label">关系</span>
                <select id="relation-mode" aria-label="关系类型"></select>
              </label>
              <div class="depth-control" title="自动展开层级">
                <span class="option-label">层级</span>
                <button class="icon-button tiny" id="depth-minus" type="button" aria-label="减少层级">−</button>
                <span class="depth-value" id="depth-value">1</span>
                <button class="icon-button tiny" id="depth-plus" type="button" aria-label="增加层级">+</button>
              </div>
              <div class="relation-counts" id="relation-counts"></div>
              <button class="text-button compact" id="expand-all-button" type="button" title="展开当前已加载的全部节点">展开</button>
              <button class="text-button compact" id="collapse-all-button" type="button" title="收起全部节点">收起</button>
            </div>
            <div class="pane-head-meta">
              <button class="icon-button pane-more" id="relation-more" type="button" popovertarget="relation-actions" title="更多 Relation 操作" aria-label="更多 Relation 操作" hidden>…</button>
              <div class="pane-actions" id="relation-actions" role="group" aria-label="Relation 操作">
                <button class="tool-button" data-detach="relation" type="button" title="在独立窗口打开 Relation" aria-label="弹出 Relation">弹出 ↗</button>
                <button class="icon-button" id="relation-back" type="button" title="Relation 后退">
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M9.8 3.2 5 8l4.8 4.8"/></svg>
                </button>
                <button class="icon-button" id="relation-forward" type="button" title="Relation 前进">
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="m6.2 3.2 4.8 4.8-4.8 4.8"/></svg>
                </button>
                <button class="icon-button" id="relation-lock" type="button" title="锁定 Relation">
                  <svg class="icon-lock" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2">
                    <rect x="3.4" y="7" width="9.2" height="6.2" rx="1.3"/><path d="M5.3 7V5.3a2.7 2.7 0 0 1 5.4 0V7"/>
                  </svg>
                </button>
                <button class="tool-button relation-refresh" id="relation-refresh-button" type="button">${refreshIcon}刷新</button>
                <div class="layout-group" role="group" aria-label="布局">
                  <button class="icon-button layout-button" id="layout-horizontal" type="button" title="同级竖排（左右展开）">
                    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="6.2" width="3.2" height="3.6" rx=".8"/><rect x="10.8" y="2.2" width="3.2" height="3.6" rx=".8"/><rect x="10.8" y="10.2" width="3.2" height="3.6" rx=".8"/><path d="M5.2 8h2.8V4h2.8M8 8v4h2.8"/></svg>
                  </button>
                  <button class="icon-button layout-button" id="layout-vertical" type="button" title="同级横排（上下展开）">
                    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="6.2" y="2" width="3.6" height="3.2" rx=".8"/><rect x="2.2" y="10.8" width="3.6" height="3.2" rx=".8"/><rect x="10.2" y="10.8" width="3.6" height="3.2" rx=".8"/><path d="M8 5.2v2.8H4v2.8M8 8h4v2.8"/></svg>
                  </button>
                  <button class="icon-button layout-button" id="layout-outline" type="button" title="轮廓列表">
                    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3 4h1M6 4h7M5 8h1M8 8h5M5 12h1M8 12h5"/></svg>
                  </button>
                </div>
              </div>
              <button class="icon-button pane-close" data-close-pane="relation" type="button" title="关闭 Relation，保留所有标签" aria-label="关闭 Relation">×</button>
            </div>
          </div>
        </div>
        <div class="relation-body" id="relation-body">
          <div class="placeholder" id="relation-placeholder"></div>
          <div id="relation-grid"></div>
          <template id="relation-tile">
            <section class="relation-tile">
              <div class="tile-toolbar">
                <button class="tile-name" type="button"></button>
                <button class="icon-button tile-lock" type="button"></button>
                <button class="tool-button relation-refresh" type="button">${refreshIcon}刷新</button>
                <button class="icon-button tile-max" type="button" title="最大化此视图" aria-label="最大化此视图">⛶</button>
              </div>
              <button class="relation-alternatives" type="button" hidden aria-expanded="false"
                title="保留 Norn 的其他候选和超出首屏的位置。展开可查看、跳转或继续分析。"></button>
              <div class="graph-scroll">
                <div class="graph-stage">
                  <svg class="connectors" aria-hidden="true"></svg>
                  <div class="tree"></div>
                </div>
              </div>
            </section>
          </template>
          <div class="relation-warnings" id="relation-warnings" hidden></div>
        </div>
        <footer id="relation-footer" hidden>
          <div class="pane-tools relation-tabs" id="relation-tabs">
            <div class="relation-tab-list" id="relation-tab-list" role="tablist" aria-label="Relation 视图"></div>
            <button class="relation-tab-add" id="new-relation-tab" type="button" title="新建 Relation 视图" aria-label="新建 Relation 视图">+</button>
            <span class="footer-hint" id="relation-hint"></span>
            <div class="segmented arrangement" role="group" aria-label="视图排列方式">
              <button class="seg-button" data-arrange="single" type="button" title="只显示活动视图">单视图</button>
              <button class="seg-button" data-arrange="columns" type="button" title="左右并排显示所有视图">左右</button>
              <button class="seg-button" data-arrange="rows" type="button" title="上下排列显示所有视图">上下</button>
            </div>
            <button class="icon-button" id="maximize-relation" type="button" title="最大化当前视图">⛶</button>
          </div>
        </footer>
        <div class="toolbar-edge" id="relation-tabs-edge" aria-hidden="true"></div>
      </section>
    </main>

    <div id="closed-note" hidden>窗口已关闭。点击顶栏的 Context 或 Relation 可单独打开。</div>
    <div id="detached-note">
      <div>已弹出。点击下方按钮打开或找回独立窗口，也可用 Alt+Tab 切换。</div>
      <button class="tool-button" data-detach="both" type="button">Source Onsight ↗</button>
      <button class="tool-button" data-detach="context" type="button">Context ↗</button>
      <button class="tool-button" data-detach="relation" type="button">Relation ↗</button>
    </div>
    <div class="empty-state" id="empty-state">
      <div class="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 48 48" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.4">
          <rect x="5" y="9" width="16" height="12" rx="2"/>
          <rect x="27" y="4" width="16" height="9" rx="2"/>
          <rect x="27" y="17" width="16" height="9" rx="2"/>
          <rect x="27" y="30" width="16" height="9" rx="2"/>
          <path d="M21 15h3v-6h3M24 15v-2.5h3M24 15v19.5h3"/>
        </svg>
      </div>
      <div class="empty-title" id="empty-title">把光标放在函数或变量上</div>
      <div class="empty-copy" id="empty-copy">
        点击编辑器中的符号，或按 <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>I</kbd>。
        Context 自动显示定义/声明，Relation 生成可调层级的调用树。
      </div>
      <div class="empty-actions">
        <button class="primary-button" id="empty-refresh" type="button">分析当前符号</button>
        <button class="secondary-button" id="empty-follow" type="button">开启光标跟随</button>
      </div>
      <div class="empty-note" id="empty-note"></div>
    </div>
  </div>

  <div class="node-menu" id="node-menu" hidden role="menu">
    <div class="node-menu-title" id="node-menu-title"></div>
    <button class="menu-item" id="toggle-node-icons" type="button" role="menuitemcheckbox" aria-checked="false">
      <span class="menu-icon" aria-hidden="true"></span><span>显示节点图标</span>
    </button>
    <button class="menu-item" id="toggle-node-file-names" type="button" role="menuitemcheckbox" aria-checked="false">
      <span class="menu-icon" aria-hidden="true"></span><span>显示文件名</span>
    </button>
    <button class="menu-item" id="toggle-always-show-call-lines" type="button" role="menuitemcheckbox" aria-checked="false">
      <span class="menu-icon" aria-hidden="true"></span><span>显示行号</span>
    </button>
    <button class="menu-item" id="toggle-read-write" type="button" role="menuitemcheckbox" aria-checked="false">
      <span class="menu-icon" aria-hidden="true"></span><span>显示读写</span>
    </button>
    <button class="menu-item" id="toggle-read-write-counts" type="button" role="menuitemcheckbox" aria-checked="false">
      <span class="menu-icon" aria-hidden="true"></span><span>显示读写次数</span>
    </button>
    <div class="node-menu-items" id="node-menu-items"></div>
  </div>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>
  <script nonce="${nonce}">
    (function () {
      function reportError(title, detail) {
        try {
          var existing = document.getElementById('boot-error');
          if (!existing) {
            existing = document.createElement('div');
            existing.id = 'boot-error';
            existing.className = 'boot-error';
            document.body.appendChild(existing);
          }
          existing.textContent = title + (detail ? '\\n' + detail : '');
        } catch (_) {
          // Nothing else we can do if the DOM is unavailable.
        }
      }
      window.addEventListener('error', function (event) {
        var target = event.target;
        if (target && target.tagName === 'SCRIPT') {
          reportError('Source Onsight webview script failed to load', target.src);
        } else {
          reportError(
            'Source Onsight webview error',
            (event.message || '') + (event.filename ? ' (' + event.filename + ':' + event.lineno + ')' : '')
          );
        }
      }, true);
      window.addEventListener('unhandledrejection', function (event) {
        reportError('Source Onsight webview promise rejection', String(event.reason));
      });
    })();
  </script>
  <script nonce="${nonce}" src="${graphUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
