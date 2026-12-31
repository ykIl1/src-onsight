// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
'use strict';

// Keep the full name in the model for tooltips, navigation and copying.
// Iterate by code point so a boundary never splits a UTF-16 surrogate pair.
function relationName(name, limit = 64) {
  if (name.length <= limit) { return name; }
  let end = 0;
  for (const ch of name) {
    if (limit-- === 0) { return name.slice(0, end) + '…'; }
    end += ch.length;
  }
  return name;
}

function showSiteLines(graph) {
  return graph?.alwaysShowCallLines === true || graph?.showReadWrite === true;
}

// Each tile owns its own DOM, node IDs, scroll position and expansion state.
function createRelationGraph(tile, tabId, { escapeAttr, escapeHtml, send, openNodeMenu, closeNodeMenu }) {
  const els = {
    alternatives: tile.querySelector('.relation-alternatives'),
    graphScroll: tile.querySelector('.graph-scroll'),
    graphStage: tile.querySelector('.graph-stage'),
    connectors: tile.querySelector('.connectors'),
    tree: tile.querySelector('.tree'),
  };
  const post = message => send({ ...message, fromTab: tabId, fromTree: current.treeId });
  const collapsedNodes = new Set();
  const deferredLoading = new Set();
  let showAlternatives = false;
  let alternativeCount = 0;
  let selectedNodeId = '';
  let firstClick;
  let contextAvailable = true;
  let lastRelationIdentity = '';
  let revealId = '';
  let viewport;
  let layout;
  let current;
  const nodeMap = new Map();
  let connectorFrame = 0;
  let resizeObserver = null;

  function update(relation, canPreview = true) {
    contextAvailable = canPreview;
    const previous = current;
    const newTree = relation.treeId == null || relation.treeId !== previous?.treeId;
    const expanded = deferredLoading.values().next().value;
    deferredLoading.clear();
    current = relation;
    layout = relation.layout;
    const identity = [relation.rootKey, relation.mode, relation.depth].join(':');
    const graph = relation.graph || {};
    if (!previous || graph.spacing !== previous.graph?.spacing) {
      els.tree.style.setProperty('--si-tree-gap', `${Number(graph.spacing) || 20}px`);
    }

    // Rebuilding the same root can assign an old ID to a different branch.
    const reset = identity !== lastRelationIdentity || relation.nodeScope !== previous?.nodeScope;
    if (reset) {
      collapsedNodes.clear();
      showAlternatives = false;
      selectedNodeId = '';
    }
    if (reset || layout !== previous?.layout) {
      lastRelationIdentity = identity;
      els.graphScroll.scrollTo(0, 0);
      revealId = 'root';
    } else if (expanded) {
      revealId = expanded;
    }

    // Each tree ID covers all node data, including badges and declarations.
    if (newTree) {
      nodeMap.clear();
      alternativeCount = 0;
      nodeMap.set(relation.root.id, relation.root);
      if (relation.declaration) {
        nodeMap.set(relation.declaration.id, relation.declaration);
      }
      for (const node of relation.left) {
        indexNodes(node);
      }
      for (const node of relation.right) {
        indexNodes(node);
      }
    }
    if (newTree || expanded || layout !== previous.layout || relation.showLocations !== previous.showLocations ||
        graph.maxNameLength !== previous.graph?.maxNameLength ||
        graph.showNodeIcons !== previous.graph?.showNodeIcons ||
        graph.showNodeFileNames !== previous.graph?.showNodeFileNames ||
        graph.alwaysShowCallLines !== previous.graph?.alwaysShowCallLines ||
        graph.showReadWrite !== previous.graph?.showReadWrite ||
        graph.showReadWriteCounts !== previous.graph?.showReadWriteCounts) {
      const focused = reset ? null : els.tree.querySelector(':focus');
      const focus = focusSelector(focused);
      const oldTop = layout === 'outline' && previous?.layout === 'outline' && focused
        ? visibleOutlineTop(focused) : undefined;
      if (!revealId && layout !== 'outline') { revealId = visibleAnchor(focused); }
      renderRelationTree(relation);
      restoreFocus(focus, oldTop);
    } else {
      if (graph.shadow !== previous.graph?.shadow) {
        els.tree.classList.toggle('has-shadow', graph.shadow === true);
      }
      if (graph.lineStyle !== previous.graph?.lineStyle || graph.arrows !== previous.graph?.arrows ||
          graph.spacing !== previous.graph?.spacing) {
        scheduleConnectors();
      }
    }
  }

  function nameHtml(node) {
    return escapeHtml(relationName(node.name, current.graph?.maxNameLength));
  }

  function titleAttr(node, location = node.locationLabel) {
    return escapeAttr(location ? `${node.name} · ${location}` : node.name);
  }

  function locationHtml(node) {
    if (current.graph?.showNodeFileNames !== true) { return ''; }
    const label = node.locationLabel;
    return label ? `<span class="node-location" title="${escapeAttr(label)}">${escapeHtml(label)}</span>` : '';
  }

  function indexNodes(node) {
    nodeMap.set(node.id, node);
    for (const site of node.sites || []) { if (site.alternative) { alternativeCount++; } }
    for (const child of node.children) {
      indexNodes(child);
    }
  }

  els.alternatives.addEventListener('click', () => {
    showAlternatives = !showAlternatives;
    revealId = 'root';
    renderRelationTree(current);
  });

  function visible(node) {
    return showAlternatives || !node.sites?.length || node.sites.some(site => !site.alternative);
  }

  function renderRelationTree(relation) {
    els.alternatives.hidden = !alternativeCount;
    els.alternatives.setAttribute('aria-expanded', String(showAlternatives));
    els.alternatives.textContent = (showAlternatives ? '▾ 收起' : '▸ 展开') + '其他 Norn 候选（' + alternativeCount + ' 个位置）';
    if (layout === 'outline') {
      els.tree.className = 'tree outline-layout';
      els.tree.innerHTML = renderOutline(relation);
    } else {
      els.tree.className = layout === 'vertical' ? 'tree vertical-layout' : 'tree horizontal-layout';
      els.tree.innerHTML = renderGraph(relation);
    }
    // SVGElement has no HTML hidden property. Keep the previous graph's
    // absolute SVG out of the scrollable area of a smaller outline.
    els.connectors.style.display = layout === 'outline' ? 'none' : '';
    els.tree.classList.toggle('has-shadow', relation.graph?.shadow === true);
    restoreSelection();
    scheduleConnectors();
  }

  // Single-direction queries put all results in "right", even callers.
  // Lay out incoming calls before the root on either axis, including all
  // their descendants. Both layouts use the same branch and connector DOM.
  function renderGraph(relation) {
    const incoming = relation.mode === 'callers' || (relation.mode === 'references' && relation.isFunction);
    const declaration = relation.declaration ? declarationCard(relation.declaration) : '';
    const before = renderForest(incoming ? relation.right : relation.left, 'before');
    const after = declaration + (incoming ? '' : renderForest(relation.right, 'after'));
    const branch = (side, html) => html
      ? `<div class="forest-col" data-parent-id="root" data-side="${side}">${html}</div>` : '';
    return branch('before', before) + rootCard(relation.root) + branch('after', after);
  }

  // A graph branch has a single wrapper. Outline descendants are sibling rows.
  function renderBranch(node) {
    const wrapper = layout !== 'outline' && els.tree.querySelector(`[data-wrap-id="${cssEscape(node.id)}"]`);
    const focus = focusSelector(els.tree.querySelector(':focus'));
    revealId = node.id;
    if (!wrapper) {
      renderRelationTree(current);
    } else {
      wrapper.outerHTML = renderTreeNode(node, wrapper.parentElement.dataset.side);
      restoreSelection();
      scheduleConnectors();
    }
    restoreFocus(focus);
  }

  function renderOutline(relation) {
    const declaration = relation.declaration
      ? outlineRow(relation.declaration, 0, 'declaration-row')
      : '';
    if (relation.mode === 'both') {
      return (
        `<div class="outline-root">${outlineRoot(relation.root)}</div>` +
        `<div class="outline-section-title">调用者</div>${renderOutlineNodes(relation.left, 0)}` +
        `<div class="outline-section-title">被调用</div>${declaration}${renderOutlineNodes(relation.right, 0)}`
      );
    }
    return (
      `<div class="outline-root">${outlineRoot(relation.root)}</div>` +
      declaration +
      renderOutlineNodes(relation.right, 0) +
      renderOutlineNodes(relation.left, 0)
    );
  }

  function renderOutlineNodes(nodes, depth) {
    return nodes.filter(visible).map((node) => {
      const children = collapsedNodes.has(node.id)
        ? ''
        : renderOutlineNodes(node.children, depth + 1);
      return outlineRow(node, depth) + children;
    }).join('');
  }

  function outlineRoot(root) {
    return (
      `<div class="outline-root-row" data-node-id="${escapeAttr(root.id)}" tabindex="0">` +
        iconHtml(root, 'outline-glyph') +
        `<span class="node-main"><span class="outline-name" title="${titleAttr(root)}">${nameHtml(root)}</span>` +
        locationHtml(root) + '</span>' +
        `<span class="outline-kind">${escapeHtml(root.kindLabel)}</span>` +
      '</div>'
    );
  }

  function outlineRow(node, depth, extraClass = '') {
    const collapsed = collapsedNodes.has(node.id);
    const hasChildren = node.children.length > 0;
    const sites = renderNodeSites(node);
    const chevron = hasChildren || node.expandable
      ? `<button class="outline-chevron${collapsed ? ' is-collapsed' : ''}" data-chevron-id="${escapeAttr(node.id)}" type="button" title="${collapsed ? '展开' : '收起'}">${collapsed ? '▸' : '▾'}</button>`
      : '<span class="outline-chevron-placeholder"></span>';
    return (
      `<div class="outline-row ${extraClass}${collapsed ? ' is-collapsed' : ''}" style="--outline-depth:${depth}" data-wrap-id="${escapeAttr(node.id)}" data-node-id="${escapeAttr(node.id)}" tabindex="0">` +
        `<span class="outline-indent"></span>${chevron}` +
        iconHtml(node, 'outline-glyph') +
        '<span class="node-main">' +
          '<span class="outline-heading">' +
            `<span class="outline-name" title="${titleAttr(node, sites.location)}">${nameHtml(node)}</span>` +
            nodeBadges(node) +
          '</span>' +
          sites.html +
          locationHtml(node) +
        '</span>' +
      '</div>'
    );
  }

  function rootCard(root) {
    return (
      `<div class="root-card" data-node-id="${escapeAttr(root.id)}" tabindex="0" role="button" title="${titleAttr(root)}">` +
        `<div class="node-heading root-name">${iconHtml(root, 'root-glyph')}<span>${nameHtml(root)}</span>${nodeBadges(root)}</div>` +
        locationHtml(root) +
      '</div>'
    );
  }

  function declarationCard(node) {
    return (
      `<div class="declaration-card" data-node-id="${escapeAttr(node.id)}" tabindex="0" role="button" title="${titleAttr(node)}">` +
        `<div class="node-heading">${iconHtml(node, 'declaration-glyph')}<span>${nameHtml(node)}</span>` +
          '<span class="mini-badge">声明</span></div>' +
        locationHtml(node) +
      '</div>'
    );
  }

  function renderForest(nodes, side) {
    return nodes.filter(visible).map((node) => renderTreeNode(node, side)).join('');
  }

  function renderTreeNode(node, side) {
    const collapsed = collapsedNodes.has(node.id);
    const hasChildren = node.children.length > 0;
    const loading = deferredLoading.has(node.id);
    let chevron = '';
    if (hasChildren || node.expandable) {
      const glyph = loading ? '…' : collapsed ? '▸' : hasChildren ? '▾' : '+';
      chevron = `<button class="chevron${collapsed ? ' is-collapsed' : ''}${loading ? ' is-loading' : ''}" data-chevron-id="${escapeAttr(node.id)}" type="button" title="${collapsed ? '展开' : hasChildren ? '收起' : '展开'}">${glyph}</button>`;
    }
    const forest = hasChildren && !collapsed ? renderForest(node.children, side) : '';
    const children = forest
      ? `<div class="node-children" data-parent-id="${escapeAttr(node.id)}" data-side="${escapeAttr(side)}">${forest}</div>`
      : '';
    const sites = renderNodeSites(node);
    return (
      `<div class="tree-node${collapsed ? ' is-collapsed' : ''}" data-wrap-id="${escapeAttr(node.id)}">` +
        `<div class="node-card role-${escapeAttr(node.role)}${node.cycle ? ' is-cycle' : ''}" data-node-id="${escapeAttr(node.id)}" tabindex="0" role="button" title="${titleAttr(node, sites.location)}">` +
          '<div class="node-heading">' +
            chevron + iconHtml(node, 'node-glyph') +
            `<span class="node-name">${nameHtml(node)}</span>` + nodeBadges(node) +
          '</div>' +
          sites.html + locationHtml(node) +
        '</div>' +
        children +
      '</div>'
    );
  }

  function siteRoleLabel(node, site) {
    if (site.alternative) { return 'Norn 候选'; }
    if (site.role === 'reference' && !current.isFunction && !node.isFunction) { return '引用'; }
    if (!current.graph?.showReadWrite) { return ''; }
    if (site.role === 'read') { return '读'; }
    if (site.role === 'write') { return '写'; }
    if (site.role === 'address') { return '取址'; }
    return '';
  }

  function renderNodeSites(node) {
    // Number visible positions consecutively, but navigate by the original
    // index so that hiding a candidate cannot redirect a click.
    const sites = [];
    for (const [index, site] of (node.sites || []).entries()) {
      if (showAlternatives || !site.alternative) { sites.push({ index, site }); }
    }
    if (!sites.length) { return { html: '' }; }
    const showLines = showSiteLines(current.graph);
    const sourceFile = node.locationLabel?.replace(/:\d+$/, '');
    const siteLocation = site => {
      const file = site.fileName || sourceFile;
      return file ? `${file}:${site.line}` : `Line ${site.line}`;
    };
    // Without visible lines, keep locations in the tooltip. Explicitly
    // expanded candidates still need individual navigation targets.
    const location = showLines ? undefined : sites.map(({ site }) =>
      (site.alternative ? 'Norn 候选 ' : '') + siteLocation(site)).join(' · ');
    const links = showLines ? sites : sites.filter(({ site }) => site.alternative);
    if (!links.length) { return { location, html: '' }; }
    const rows = links.map(({ site, index }, position) => {
      const role = siteRoleLabel(node, site);
      const label = site.fileName || 'Line';
      const target = siteLocation(site);
      return `<button class="node-site role-${escapeAttr(site.role)}" type="button" data-site-node-id="${escapeAttr(node.id)}" data-site-index="${index}" title="${escapeAttr(target)}">` +
        (links.length > 1 && (layout !== 'outline' || !showLines) ? `<span class="node-site-number">${position + 1}.</span>` : '') +
        (showLines ? `<span class="node-site-label">${escapeHtml(label)}</span><span class="node-site-line">${site.line}</span>` : '') +
        (role ? `<span class="node-site-role">${role}</span>` : '') +
        '</button>';
    });
    return { location, html: `<span class="node-sites">${rows.join('')}</span>` };
  }

  function iconHtml(node, className) {
    if (current.graph?.showNodeIcons !== true) { return ''; }
    return `<span class="${className}" aria-hidden="true">${nodeGlyph(node)}</span>`;
  }

  function nodeGlyph(node) {
    if (node.role === 'definition') {
      return '◆';
    }
    if (node.role === 'declaration') {
      return '◇';
    }
    if (node.role === 'type') {
      return 'T';
    }
    if (node.role === 'instance') {
      return (node.tags || []).some((tag) => tag.indexOf('指针') >= 0) ? '*' : 'S';
    }
    if (node.role === 'member') {
      return '·';
    }
    const kind = node.kindLabel || '';
    if (kind.indexOf('函数式宏') >= 0 || kind.indexOf('宏') >= 0) {
      return 'M';
    }
    if (kind.indexOf('结构体') >= 0) {
      return 'S';
    }
    if (kind.indexOf('联合体') >= 0) {
      return 'U';
    }
    if (kind.indexOf('枚举') >= 0) {
      return 'E';
    }
    if (kind.indexOf('别名') >= 0) {
      return 't';
    }
    if (kind.indexOf('汇编标签') >= 0) {
      return '@';
    }
    if (node.isFunction) {
      return 'ƒ';
    }
    if (node.isVariable) {
      return (node.tags || []).some((tag) => tag.indexOf('指针') >= 0) ? '*' : 'v';
    }
    return '·';
  }

  function nodeBadges(node) {
    const parts = [];
    if (current.graph?.showReadWriteCounts) {
      let reads = node.readCount || 0;
      let writes = node.writeCount || 0;
      if (!showAlternatives && alternativeCount) {
        for (const site of node.sites || []) {
          if (!site.alternative) { continue; }
          if (site.role === 'read') { reads--; }
          if (site.role === 'write') { writes--; }
        }
      }
      if (reads > 0) {
        parts.push(`<span class="count-badge read">读${reads}</span>`);
      }
      if (writes > 0) {
        parts.push(`<span class="count-badge write">写${writes}</span>`);
      }
    }
    if (node.cycle) {
      parts.push('<span class="cycle-badge">循环</span>');
    }
    if (node.role === 'declaration') {
      parts.push('<span class="mini-badge">声明</span>');
    } else if (node.role === 'definition' && node.id !== 'root') {
      parts.push('<span class="mini-badge">定义</span>');
    }
    if (Array.isArray(node.tags)) {
      for (const tag of node.tags) {
        if (tag === '声明' || tag === '定义') {
          continue;
        }
        parts.push(`<span class="tag-badge">${escapeHtml(tag)}</span>`);
      }
    }
    if (parts.length === 0) {
      return '';
    }
    return `<span class="node-badges">${parts.join('')}</span>`;
  }

  function restoreSelection() {
    if (!selectedNodeId) {
      return;
    }
    const node = els.tree.querySelector(`[data-node-id="${cssEscape(selectedNodeId)}"]`);
    if (node) {
      node.classList.add('is-selected');
    } else {
      selectedNodeId = '';
    }
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(value);
    }
    return String(value).replace(/["\\]/g, '\\$&');
  }

  // A display update replaces the DOM, but the same tree keeps its node IDs
  // and the original site indices, even when some candidates are hidden.
  function focusSelector(target) {
    const card = target?.closest('[data-node-id]');
    if (!card) { return ''; }
    const selector = `[data-node-id="${cssEscape(card.dataset.nodeId)}"]`;
    const button = target.closest('button');
    if (!button) { return selector; }
    return selector + (button.dataset.siteIndex !== undefined
      ? ` [data-site-index="${cssEscape(button.dataset.siteIndex)}"]` : ' [data-chevron-id]');
  }

  function visibleOutlineTop(target) {
    const bounds = els.graphScroll.getBoundingClientRect();
    const row = target.getBoundingClientRect();
    if (row.bottom > bounds.top && row.top < bounds.top + els.graphScroll.clientHeight) {
      return Math.max(bounds.top, row.top);
    }
  }

  function restoreFocus(selector, oldTop) {
    // Hiding line links returns keyboard focus to the containing node.
    const target = selector && (els.tree.querySelector(selector) || els.tree.querySelector(selector.split(' ')[0]));
    if (!target) { return; }
    target.focus({ preventScroll: true });
    if (oldTop !== undefined) {
      els.graphScroll.scrollTop += target.getBoundingClientRect().top - oldTop;
    }
    // A rebuilt card starts at the first site. Reveal its focused row
    // without moving the graph or any of the other tiles.
    const list = target.closest('.node-card .node-sites');
    if (list && list.scrollHeight > list.clientHeight) {
      const row = target.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (row.bottom > bounds.bottom) { list.scrollTop += row.bottom - bounds.bottom; }
      else if (row.top < bounds.top) { list.scrollTop -= bounds.top - row.top; }
    }
  }

  /* ------------------------------------------------------------- connectors */

  function visibleAnchor(focused) {
    const bounds = els.graphScroll.getBoundingClientRect();
    const active = focused?.closest('[data-node-id]') || (selectedNodeId && els.tree.querySelector('.is-selected'));
    for (const card of [active, els.tree.querySelector('.root-card')]) {
      if (!card) { continue; }
      const rect = card.getBoundingClientRect();
      if (rect.left < bounds.right && rect.right > bounds.left && rect.top < bounds.bottom && rect.bottom > bounds.top) {
        return card.dataset.nodeId;
      }
    }
    return '';
  }

  // ResizeObserver runs after layout, when a formerly visible card may be
  // hundreds of rows away. Track visibility while panning the old viewport.
  function rememberAnchor() {
    if (viewport && viewport.width === els.graphScroll.clientWidth && viewport.height === els.graphScroll.clientHeight) {
      viewport.anchor = visibleAnchor(els.tree.querySelector(':focus'));
    }
  }

  function scheduleConnectors() {
    window.cancelAnimationFrame(connectorFrame);
    connectorFrame = window.requestAnimationFrame(drawConnectors);
    if (!resizeObserver && typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(scheduleConnectors);
      resizeObserver.observe(els.tree);
      resizeObserver.observe(els.graphScroll);
    }
  }

  function drawConnectors() {
    if (layout === 'outline' || !tile.getClientRects().length) {
      els.connectors.innerHTML = '';
      return;
    }
    const graph = (current && current.graph) || {};
    const lineStyle = graph.lineStyle || 'elbow';
    const arrows = graph.arrows !== false;
    // The stage sizes to its tree (max-content) and the viewport. Its border
    // box excludes the old absolute SVG, even when a branch just shrank.
    const stageRect = els.graphStage.getBoundingClientRect();
    const parts = [];
    if (arrows) {
      parts.push(
        `<defs><marker id="si-arrow-${tabId}" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto">` +
          '<path d="M 0 0 L 8 4 L 0 8 Z" fill="currentColor" stroke="none"/>' +
        '</marker></defs>',
      );
    }
    const marker = arrows ? ` marker-end="url(#si-arrow-${tabId})"` : '';

    // Nested wrappers immediately follow their parent card. Avoid searching
    // the whole tree once per branch when drawing a large graph.
    const root = els.tree.querySelector('.root-card');
    const vertical = layout === 'vertical';
    const x = value => (value - stageRect.left).toFixed(1);
    const y = value => (value - stageRect.top).toFixed(1);
    for (const wrapper of els.tree.querySelectorAll('[data-parent-id]')) {
      const parent = wrapper.dataset.parentId === 'root' ? root : wrapper.previousElementSibling;
      if (!parent) { continue; }
      const before = wrapper.dataset.side === 'before';
      const parentRect = parent.getBoundingClientRect();
      for (const child of wrapper.children) {
        const card = child.classList.contains('tree-node') ? child.firstElementChild : child;
        if (!card) { continue; }
        const childRect = card.getBoundingClientRect();
        if (!childRect.width || !childRect.height) { continue; }
        const first = before ? childRect : parentRect;
        const last = before ? parentRect : childRect;
        const declaration = card.classList.contains('declaration-card');
        // Reference trees for data symbols retain the symbol first. Nested
        // callers there still point at the function they use.
        const reverse = !before && current.mode === 'references' && !declaration;
        const start = vertical
          ? [first.left + first.width / 2, first.bottom] : [first.right, first.top + first.height / 2];
        const end = vertical
          ? [last.left + last.width / 2, last.top] : [last.left, last.top + last.height / 2];
        const [x1, y1] = reverse ? end : start;
        const [x2, y2] = reverse ? start : end;
        // Short callers must clear the tallest sibling before turning toward
        // their callee. Every edge then shares the same horizontal lane.
        const clearY = vertical && before ? Math.max(y1, y2 - (Number(graph.spacing) || 20)) : y1;
        const midX = x((x1 + x2) / 2);
        const midY = y((clearY + y2) / 2);
        let path = `M ${x(x1)} ${y(y1)} `;
        if (clearY > y1 && lineStyle !== 'elbow') { path += `V ${y(clearY)} `; }
        if (lineStyle === 'direct') {
          // Aim at the base of the arrowhead so that several straight lines
          // meeting one callee share a single, legible direction marker.
          if (arrows && !declaration) {
            const tip = reverse ? -8 : 8;
            path += vertical
              ? `L ${x(x2)} ${y(y2 - tip)} V ${y(y2)}`
              : `L ${x(x2 - tip)} ${y(y2)} H ${x(x2)}`;
          } else {
            path += `L ${x(x2)} ${y(y2)}`;
          }
        } else if (lineStyle === 'curve') {
          path += vertical
            ? `C ${x(x1)} ${midY}, ${x(x2)} ${midY}, ${x(x2)} ${y(y2)}`
            : `C ${midX} ${y(y1)}, ${midX} ${y(y2)}, ${x(x2)} ${y(y2)}`;
        } else {
          path += vertical
            ? `V ${midY} H ${x(x2)} V ${y(y2)}`
            : `H ${midX} V ${y(y2)} H ${x(x2)}`;
        }
        parts.push(`<path d="${path}"${declaration ? ' stroke-dasharray="3 3"' : marker}/>`);
        if (!arrows && !declaration) {
          parts.push(`<circle cx="${x(x2)}" cy="${y(y2)}" r="2.2"/>`);
        }
      }
    }
    const { width, height } = stageRect;
    els.connectors.setAttribute('viewBox', `0 0 ${width} ${height}`);
    els.connectors.setAttribute('width', String(width));
    els.connectors.setAttribute('height', String(height));
    els.connectors.innerHTML = parts.join('');
    const { clientWidth, clientHeight } = els.graphScroll;
    const resized = viewport && (viewport.width !== clientWidth || viewport.height !== clientHeight);
    if (!revealId && resized) { revealId = viewport.anchor; }
    if (revealId && root) {
      const anchor = revealId === 'root' ? root : els.tree.querySelector(`[data-node-id="${cssEscape(revealId)}"]`);
      const focused = els.tree.querySelector(':focus');
      if (resized) { restoreFocus(focusSelector(focused)); }
      // Shrinking the SVG can clamp scrollTop/Left. Measure both rectangles
      // after that adjustment, in the same frame of reference.
      const stage = els.graphStage.getBoundingClientRect();
      const rect = (anchor || root).getBoundingClientRect();
      // A list can be taller than its tile. Center the active row instead
      // of scrolling it off the bottom when revealing the node's heading.
      const target = rect.height > clientHeight && focused?.dataset.siteIndex !== undefined &&
        focused.closest('[data-node-id]') === anchor ? focused.getBoundingClientRect() : rect;
      els.graphScroll.scrollTo(
        rect.left - stage.left - Math.max(0, (clientWidth - rect.width) / 2),
        target.top - stage.top - Math.max(0, (clientHeight - target.height) / 2),
      );
      revealId = '';
    }
    viewport = { width: clientWidth, height: clientHeight };
    rememberAnchor();
  }

  function nodeTarget(card, target) {
    const site = target.closest('[data-site-node-id]');
    const nodeId = card.dataset.nodeId;
    return site ? { nodeId, siteIndex: Number(site.dataset.siteIndex) } : { nodeId };
  }

  // A menu, toolbar or another tile can move away after the first click,
  // leaving this graph under the second. Clear stale targets in capture.
  function resetFirstClick(event) {
    if (event.detail <= 1) { firstClick = undefined; }
  }
  window.addEventListener('click', resetFirstClick, true);

  els.tree.addEventListener('click', (event) => {
    // A native double-click sends a second click before dblclick. Preview once.
    if (event.detail > 1) { return; }
    const chevron = event.target.closest('[data-chevron-id]');
    if (chevron) {
      event.preventDefault();
      event.stopPropagation();
      const id = chevron.dataset.chevronId;
      const node = nodeMap.get(id);
      if (!node) {
        return;
      }
      if (node.children.length === 0 && node.expandable) {
        if (deferredLoading.has(id)) { return; }
        deferredLoading.add(id);
        post({ type: 'requestExpand', nodeId: id, levels: 1 });
        renderBranch(node);
        return;
      }
      if (collapsedNodes.has(id)) {
        collapsedNodes.delete(id);
      } else {
        collapsedNodes.add(id);
      }
      renderBranch(node);
      return;
    }
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    selectedNodeId = card.dataset.nodeId || '';
    for (const selected of els.tree.querySelectorAll('.is-selected')) {
      selected.classList.remove('is-selected');
    }
    card.classList.add('is-selected');
    const target = nodeTarget(card, event.target);
    firstClick = { treeId: current.treeId, ...target };
    if (contextAvailable) { post({ type: 'previewNode', ...target }); }
  });

  els.tree.addEventListener('dblclick', (event) => {
    // Expanding a branch can move another node under the pointer between
    // clicks. Navigate only if both clicks hit the same position.
    const first = firstClick;
    firstClick = undefined;
    if (!first || first.treeId !== current.treeId || event.target.closest('[data-chevron-id]')) { return; }
    const card = event.target.closest('[data-node-id]');
    if (!card) { return; }
    const target = nodeTarget(card, event.target);
    if (first.nodeId === target.nodeId && first.siteIndex === target.siteIndex) {
      post({ type: 'openNode', ...target });
    }
  });

  els.tree.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const node = nodeMap.get(card.dataset.nodeId || '');
    if (!node) {
      return;
    }
    selectedNodeId = node.id;
    for (const selected of els.tree.querySelectorAll('.is-selected')) {
      selected.classList.remove('is-selected');
    }
    card.classList.add('is-selected');
    openNodeMenu(node, event.clientX, event.clientY, current.treeId, focusSelector(event.target));
  });

  els.tree.addEventListener('keydown', (event) => {
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    if (event.key === 'Enter') {
      if (event.target.closest('[data-chevron-id]')) { return; }
      event.preventDefault();
      post({ type: 'openNode', ...nodeTarget(card, event.target) });
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      const node = nodeMap.get(card.dataset.nodeId || '');
      const rect = card.getBoundingClientRect();
      if (node) {
        openNodeMenu(node, rect.left + 12, rect.top + 12, current.treeId, focusSelector(event.target));
      }
    }
  });


  function menuAction(button, menuNodeId) {
    if (button.dataset.menuExpand) {
      const node = nodeMap.get(menuNodeId);
      const levels = Number(button.dataset.menuExpand);
      if (node && levels <= 1 && node.children.length > 0) {
        collapsedNodes.delete(menuNodeId);
        renderBranch(node);
      } else {
        collapsedNodes.delete(menuNodeId);
        post({
          type: 'requestExpand',
          nodeId: menuNodeId,
          levels,
        });
        deferredLoading.add(menuNodeId);
      }
    } else {
      post({
        type: 'nodeAction',
        nodeId: menuNodeId,
        action: button.dataset.menuAction,
      });
    }
  }

  els.tree.addEventListener('focusin', rememberAnchor);
  els.graphScroll.addEventListener('scroll', () => { closeNodeMenu(); rememberAnchor(); }, { passive: true });
  return {
    tile,
    menuAction,
    update,
    collapseAll() {
      for (const node of nodeMap.values()) {
        if (node.children.length) { collapsedNodes.add(node.id); }
      }
      revealId = 'root';
      renderRelationTree(current);
    },
    expandAll() {
      collapsedNodes.clear();
      post({ type: 'setDepth', depth: current.maxDepth });
    },
    dispose() {
      window.removeEventListener('click', resetFirstClick, true);
      window.cancelAnimationFrame(connectorFrame);
      resizeObserver?.disconnect();
      tile.remove();
    },
  };
}
