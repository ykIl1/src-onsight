// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import { fileNameFromUri, locationsEqual, normalizeUriForComparison } from './core';
import type {
  RelationCounts,
  RelationMode,
  RelationModeOption,
} from './protocol';
import type {
  BuildTreeOptions,
  HostNode,
  HostNodeSite,
  HostReference,
  HostRelationTree,
  HostSymbol,
  WorkspaceAnalyzerConfig,
} from './internal';
import { relationModeLabel } from './internal';
import type { Direction, RelationRow, SymbolService } from './symbolService';

interface BuildState {
  nodeMap: Map<string, HostNode>;
  nodeCount: number;
  truncated: boolean;
  warnings: Set<string>;
  expandedSymbols: Set<string>;
  options: BuildTreeOptions;
}

export function availableModesFor(symbol: HostSymbol): RelationModeOption[] {
  if (symbol.isLabel) {
    return [
      { value: 'references', label: '引用（所有使用）', hint: '所有引用位置' },
      { value: 'callers', label: '调用者', hint: '直接调用此标签的位置，跳转见引用' },
      { value: 'callees', label: '被调用', hint: '当前标签调用的符号' },
      { value: 'both', label: '双向' },
      { value: 'declarations', label: '声明', hint: '标签定义与导出声明' },
    ];
  }
  if (symbol.isFunction) {
    return [
      {
        value: 'references',
        label: '引用（所有使用）',
        hint: '调用、函数指针赋值/中断向量注册、取址等所有位置',
      },
      { value: 'callers', label: '调用者', hint: '包含宏、回调及函数指针候选' },
      { value: 'callees', label: '被调用', hint: '当前函数的直接及间接调用' },
      { value: 'both', label: '双向', hint: '同时显示调用者与被调用者' },
      { value: 'declarations', label: '声明/定义', hint: '函数原型与定义位置' },
    ];
  }
  if (symbol.isMacro) {
    return [
      { value: 'callers', label: '调用者', hint: '宏的调用或使用位置' },
      { value: 'callees', label: '被调用', hint: '宏展开后调用的函数' },
      { value: 'both', label: '双向' },
      { value: 'references', label: '引用（所有使用）', hint: '宏被使用的位置（不含 #define 本身）' },
      { value: 'declarations', label: '定义', hint: '#define 定义位置' },
    ];
  }
  if (symbol.isEnum && !symbol.isContainer) {
    return [
      { value: 'references', label: '引用（所有使用）', hint: '枚举常量的使用位置' },
      { value: 'declarations', label: '声明', hint: '枚举常量在枚举中的位置' },
    ];
  }
  if (symbol.isContainer) {
    if (symbol.isEnum) {
      return [
        { value: 'contains', label: '成员（Contents）', hint: '枚举常量列表' },
        { value: 'references', label: '引用（所有使用）', hint: '类型与成员的使用位置' },
        { value: 'declarations', label: '声明', hint: '前置声明与定义位置' },
      ];
    }
    return [
      { value: 'contains', label: '成员（Contents）', hint: '结构体/联合体字段列表' },
      { value: 'references', label: '引用（所有使用）', hint: '类型的使用位置' },
      { value: 'instances', label: '变量实例', hint: '工程内按声明类型索引的全局变量' },
      { value: 'derived', label: '派生类型', hint: '直接继承此类型的类' },
      { value: 'declarations', label: '声明', hint: '前置声明与定义位置' },
    ];
  }
  if (symbol.isTypedef) {
    return [
      { value: 'type', label: '目标类型', hint: 'typedef 指向的结构体/基础类型' },
      { value: 'references', label: '引用（所有使用）', hint: '类型别名的使用位置' },
      { value: 'contains', label: '成员（Contents）', hint: '目标结构体的成员' },
      { value: 'instances', label: '变量实例', hint: '使用此别名声明的变量' },
    ];
  }
  if (symbol.isVariable) {
    const modes: RelationModeOption[] = [
      { value: 'references', label: '引用（所有使用）', hint: '读取、写入、取址和成员访问位置' },
      { value: 'type', label: '类型', hint: '变量的结构体/typedef 类型' },
    ];
    if (symbol.cKind !== 'field') {
      modes.push(
        { value: 'memberAccess', label: '成员访问', hint: '该变量实际访问的字段（区分 . 和 ->）' },
        { value: 'contains', label: '类型成员', hint: '类型声明的全部字段' },
      );
    }
    modes.push({ value: 'declarations', label: '声明', hint: 'extern 声明与定义位置' });
    return modes;
  }
  return [{ value: 'references', label: '引用', hint: '所有引用位置' }];
}

/**
 * Source Onsight "View Relationship" defaults:
 *   For Types: Contents, For Functions: References,
 *   For Variables/Constants: References, For Files: None.
 */
export function defaultModeFor(symbol: HostSymbol): RelationMode {
  if (symbol.isContainer) {
    return 'contains';
  }
  if (symbol.isTypedef) {
    return 'type';
  }
  return 'references';
}

export class RelationBuilder {
  constructor(
    private readonly service: SymbolService,
    private readonly getConfig: () => WorkspaceAnalyzerConfig,
  ) {}

  async build(
    root: HostSymbol,
    mode: RelationMode,
    depth: number,
    isStale: () => boolean,
  ): Promise<HostRelationTree> {
    const config = this.getConfig();
    const state: BuildState = {
      nodeMap: new Map(),
      nodeCount: 0,
      truncated: false,
      warnings: new Set(),
      expandedSymbols: new Set(),
      options: {
        mode,
        depth,
        expandDuplicateBranches: config.expandDuplicateBranches,
        excludeMacros: config.excludeMacros,
        excludedSymbols: config.excludedSymbols,
        maxNodes: config.maxRelationNodes,
      },
    };

    const rootNode = this.createNode(
      'root',
      'definition',
      root.name,
      root.kindLabel,
      root,
      root.definition,
      undefined,
      0,
      state,
    );
    rootNode.expandable = false;

    let declaration: HostNode | undefined;
    // The declarations tree already contains the prototype as a child.
    if (mode !== 'declarations' && root.declaration && !locationsEqual(root.declaration, root.definition)) {
      declaration = this.createNode(
        'decl',
        'declaration',
        root.name,
        root.kindLabel,
        root,
        root.declaration,
        undefined,
        0,
        state,
      );
      declaration.expandable = false;
      declaration.tags = ['声明'];
    }

    const ancestors = new Set<string>([root.key]);
    let left: HostNode[] = [];
    let right: HostNode[] = [];
    if (mode === 'callers' || mode === 'references') {
      right = await this.buildCallerChildren(
        root,
        depth,
        ancestors,
        'r',
        rootNode,
        state,
        isStale,
        mode,
      );
    } else if (mode === 'callees') {
      right = await this.buildCalleeChildren(
        root,
        depth,
        ancestors,
        'r',
        rootNode,
        state,
        isStale,
      );
    } else if (mode === 'both') {
      left = await this.buildCallerChildren(
        root,
        depth,
        ancestors,
        'l',
        rootNode,
        state,
        isStale,
        'callers',
      );
      right = await this.buildCalleeChildren(
        root,
        depth,
        ancestors,
        'r',
        rootNode,
        state,
        isStale,
      );
    } else if (mode === 'contains') {
      right = await this.buildContainsChildren(
        root,
        depth,
        ancestors,
        'r',
        rootNode,
        state,
        isStale,
      );
    } else if (mode === 'derived') {
      right = await this.buildDerivedChildren(
        root,
        depth,
        ancestors,
        'r',
        rootNode,
        state,
        isStale,
      );
    } else if (mode === 'type') {
      right = await this.buildTypeChildren(
        root,
        depth,
        ancestors,
        'r',
        rootNode,
        state,
        isStale,
      );
    } else if (mode === 'instances') {
      right = await this.buildInstanceChildren(root, rootNode, state);
    } else if (mode === 'memberAccess') {
      right = await this.buildMemberUseChildren(root, rootNode, state);
    } else if (mode === 'declarations') {
      right = await this.buildDeclarationChildren(root, rootNode, state);
    }

    if (right.length === 0 && left.length === 0) {
      state.warnings.add('未找到符合当前关系类型的节点。');
    }
    if (state.truncated) {
      state.warnings.add(
        `关系节点超过 ${state.options.maxNodes} 个，已截断。可减少层级或使用 Call Graph 过滤。`,
      );
    }

    const counts = countTree(left, right, state.nodeMap);
    return {
      root: rootNode,
      declaration,
      left,
      right,
      counts,
      warnings: [...state.warnings],
      nodeMap: state.nodeMap,
      mode,
      depth,
      totalNodes: state.nodeMap.size,
    };
  }

  async expandNode(
    tree: HostRelationTree,
    nodeId: string,
    levels: number,
    isStale: () => boolean,
  ): Promise<HostRelationTree> {
    const node = tree.nodeMap.get(nodeId);
    if (!node || !node.symbol || node.cycle) {
      return tree;
    }
    // One expansion can reach hundreds of loaded branches. Scan the tree
    // once, and keep new nodes private until the entire request succeeds.
    const state = this.stateForExpansion(tree);
    const changes: { node: HostNode; children: HostNode[]; expandable: boolean }[] = [];
    const visit = async (parent: HostNode, remaining: number): Promise<void> => {
      if (!parent.symbol || parent.cycle || isStale()) { return; }
      if (parent.children.length) {
        if (remaining > 1) {
          for (const child of parent.children) {
            if (isStale() || state.truncated) { break; }
            await visit(child, remaining - 1);
          }
        }
        return;
      }
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        return;
      }
      const mode = this.modeForNode(tree, parent);
      const children = await this.expansionChildren(parent, mode, remaining, state, isStale);
      if (children.length) { state.expandedSymbols.add(parent.symbol.key); }
      changes.push({ node: parent, children, expandable: children.length > 0 || hasExpansionPotential(parent.symbol, mode) });
    };
    await visit(node, levels);
    if (isStale()) { return tree; }
    for (const {node, children, expandable} of changes) {
      node.children = children;
      node.expandable = expandable;
    }
    for (const [id, child] of state.nodeMap) { tree.nodeMap.set(id, child); }
    tree.counts = countTree(tree.left, tree.right, tree.nodeMap);
    tree.totalNodes = tree.nodeMap.size;
    if (state.truncated) {
      state.warnings.add('关系节点已达到上限，部分分支未展开。');
    }
    tree.warnings = [...state.warnings];
    return tree;
  }

  // Render just the enriched layer privately. Keep existing node IDs and
  // descendants, so a late result never collapses an expanded branch.
  async supplement(tree:HostRelationTree,parent:HostNode,direction:Direction,row:RelationRow,stale:()=>boolean) {
    if (!parent.symbol || parent.cycle || stale()) { return false; }
    const left=parent===tree.root && tree.mode==='both' && direction==='callers';
    const previous=parent===tree.root ? (left?tree.left:tree.right) : parent.children;
    const state=this.stateForExpansion(tree);
    let slots=Math.max(0,state.options.maxNodes-tree.nodeMap.size);
    // Apply the global budget after matching identities, so a new row that
    // sorts before an expanded branch cannot evict that branch.
    state.nodeCount=0;
    const args=[parent.symbol,1,collectAncestorKeys(parent),'pending-',parent,state,stale] as const;
    const fresh=direction==='callees' ? await this.buildCalleeChildren(...args,row)
      : await this.buildCallerChildren(...args,direction,row);
    if (stale() || !fresh.length) { return false; }
    const identity=(node:HostNode)=>JSON.stringify([node.symbol?.key ?? normalizeUriForComparison(node.openLocation.uri),
      node.siteName,node.symbol?.entry.through,node.symbol?.entry.viaMacro,node.symbol?.entry.pointer]);
    const prior=new Map<string,HostNode[]>();
    for (const node of previous) {
      const id=identity(node);
      const group=prior.get(id);
      if (group) { group.push(node); } else { prior.set(id,[node]); }
    }
    tree.nativeWarnings ??= tree.warnings;
    const layers=tree.nativeLayers ??= new Map<string,HostNode[]>();
    const branch=parent===tree.root ? (left?'left':'right') : parent.id;
    if (!layers.has(branch)) { layers.set(branch,previous); }
    const native=new Map(layers.get(branch)!.map(node=>[node.id,node]));
    let next=0;
    const layer:HostNode[]=[];
    for (const node of fresh) {
      const old=prior.get(identity(node))?.shift();
      if (old) {
        node.id=old.id;
        const original=native.get(old.id);
        if (original) {
          // The new sites belong to this edge, not to the identity used
          // for pinning, navigating to or expanding the native symbol.
          node.symbol=original.symbol;
          node.openLocation=original.openLocation;
          if (original.sites.length) {
            // The webview can still dispatch a click on a native site by
            // index while the background update is being delivered.
            const key=({location:l}:HostNodeSite)=>normalizeUriForComparison(l.uri)+'#'+l.startLine+':'+l.startCharacter;
            const known=new Set(original.sites.map(key));
            const extra=node.sites.filter(site=>!known.has(key(site)))
              .slice(0,Math.max(0,node.sites.length-original.sites.length));
            const visibility=new Map(node.sites.map(site=>[key(site),!!site.alternative]));
            node.sites=original.sites.map(site=>{
              const alternative=visibility.get(key(site));
              return alternative===undefined || alternative===!!site.alternative ? site :
                {...site,alternative:alternative || undefined};
            }).concat(extra);
            node.count=original.count+extra.length;
            node.readCount=original.readCount+extra.filter(site=>site.role==='read').length;
            node.writeCount=original.writeCount+extra.filter(site=>site.role==='write').length;
          }
        }
        node.children=old.children;
        for (const child of node.children) { child.parent=node; }
      } else {
        if (!slots) { state.truncated=true; continue; }
        slots--;
        do { node.id=parent.id+'-semantic-'+direction+'-'+next++; } while (tree.nodeMap.has(node.id));
      }
      layer.push(node);
      tree.nodeMap.set(node.id,node);
    }
    // Never fold a previously visible edge if its replacement could not
    // fit in the graph. Leave expanded native branches reachable too.
    for (const node of layer) {
      if ((state.truncated || node.children.length) && node.sites.some(s=>s.alternative)) {
        node.sites=node.sites.map(s=>s.alternative ? {...s,alternative:undefined} : s);
      }
    }
    // The per-symbol cap can omit a native row from the fresh candidates.
    // Preserve all previously displayed rows, including unexpanded leaves.
    for (const group of prior.values()) { layer.push(...group); }
    if (parent!==tree.root) { parent.children=layer; parent.expandable=true; }
    else if (left) { tree.left=layer; }
    else { tree.right=layer; }
    state.warnings.delete('未找到符合当前关系类型的节点。');
    if (state.truncated) { state.warnings.add('关系节点已达到上限，部分分支未展开。'); }
    tree.warnings=[...state.warnings];
    tree.totalNodes=tree.nodeMap.size;
    tree.counts=countTree(tree.left,tree.right,tree.nodeMap);
    return true;
  }

  restoreNative(tree:HostRelationTree) {
    const layers=tree.nativeLayers;
    if (!layers) { return false; }
    // Roll back only supplemented layers. Keep subsequent native expansions
    // by matching stable node IDs, including in a cloned or locked tab.
    const nodes=new Map([[tree.root.id,tree.root]]);
    if (tree.declaration) { nodes.set(tree.declaration.id,tree.declaration); }
    const visit=(group:HostNode[],parent:HostNode)=>{
      for (const node of group) {
        nodes.set(node.id,node);
        node.parent=parent;
        node.children=layers.get(node.id) ?? tree.nodeMap.get(node.id)?.children ?? node.children;
        visit(node.children,node);
      }
    };
    tree.left=layers.get('left') ?? tree.left;
    tree.right=layers.get('right') ?? tree.right;
    visit(tree.left,tree.root);
    visit(tree.right,tree.root);
    tree.nodeMap=nodes;
    tree.totalNodes=nodes.size;
    tree.counts=countTree(tree.left,tree.right,nodes);
    tree.warnings=tree.nativeWarnings ?? [];
    delete tree.nativeLayers;
    delete tree.nativeWarnings;
    return true;
  }

  private expansionChildren(
    node: HostNode, effectiveMode: RelationMode, levels: number, state: BuildState, isStale: () => boolean,
  ): Promise<HostNode[]> {
    const ancestors = collectAncestorKeys(node);
    const args = [node.symbol!, levels, ancestors, `${node.id}-c`, node, state, isStale] as const;
    if (effectiveMode === 'contains' || node.role === 'member' || node.role === 'type') {
      return this.buildContainsChildren(...args);
    }
    if (effectiveMode === 'callees' || node.role === 'callee') {
      return this.buildCalleeChildren(...args);
    }
    if (effectiveMode === 'derived' || node.role === 'derived') {
      return this.buildDerivedChildren(...args);
    }
    return this.buildCallerChildren(...args, effectiveMode === 'references' ? 'references' : 'callers');
  }

  private stateForExpansion(tree: HostRelationTree): BuildState {
    const config = this.getConfig();
    return {
      nodeMap: new Map(),
      nodeCount: tree.nodeMap.size,
      truncated: false,
      warnings: new Set(tree.warnings),
      expandedSymbols: new Set(
        [...tree.nodeMap.values()]
          .filter((node) => node.children.length > 0 && node.symbol)
          .map((node) => node.symbol!.key),
      ),
      options: {
        mode: tree.mode,
        depth: tree.depth,
        expandDuplicateBranches: config.expandDuplicateBranches,
        excludeMacros: config.excludeMacros,
        excludedSymbols: config.excludedSymbols,
        maxNodes: config.maxRelationNodes,
      },
    };
  }

  private modeForNode(tree: HostRelationTree, node: HostNode): RelationMode {
    if (tree.mode !== 'both') {
      return tree.mode;
    }
    if (node.role === 'callee') {
      return 'callees';
    }
    if (node.role === 'caller' || node.role === 'reference' || node.role === 'global') {
      return 'callers';
    }
    return tree.mode;
  }

  /** Prefetch bounded windows of siblings, keeping DFS ordering, node limits
   * and cycle detection identical to individual calls. Cache only one window
   * per active depth, never share answers across builds or index updates. */
  private siblings<T>(
    items:T[], pick:(item:T)=>HostSymbol|undefined, mode:'references'|'callers'|'callees',
    ancestors:Set<string>, state:BuildState, stale:()=>boolean,
  ) {
    let end=0, cache:Map<string,RelationRow>|undefined;
    return async (index:number, symbol:HostSymbol) => {
      if (index>=end) {
        const room=Math.max(0,state.options.maxNodes-state.nodeCount);
        end=Math.min(items.length,index+Math.min(16,room));
        const targets=new Map<string,HostSymbol>();
        for (let i=index;i<end;i++) {
          const target=pick(items[i]);
          if (!target || ancestors.has(target.key) || state.options.excludedSymbols.includes(target.name)) { continue; }
          if (!state.options.expandDuplicateBranches && state.expandedSymbols.has(target.key)) { continue; }
          targets.set(target.key,target);
        }
        cache=targets.size>1 && this.service.prefetch
          ? await this.service.prefetch([...targets.values()],mode,stale) : undefined;
      }
      return cache?.get(symbol.key);
    };
  }

  private async buildCallerChildren(
    symbol: HostSymbol,
    levels: number,
    ancestors: Set<string>,
    prefix: string,
    parent: HostNode,
    state: BuildState,
    isStale: () => boolean,
    mode: 'callers' | 'references',
    prefetched?: RelationRow,
  ): Promise<HostNode[]> {
    if (levels <= 0 || state.nodeCount >= state.options.maxNodes) {
      state.truncated = state.truncated || state.nodeCount >= state.options.maxNodes;
      return [];
    }
    const { items, alternatives, original, truncated } = await this.service.getReferences(symbol, isStale, mode, prefetched);
    if (truncated) {
      state.warnings.add('部分引用已截断，可调整 maxReferences 查看更多位置。');
    }
    let groups = groupReferences(alternatives?.length ? items.concat(alternatives) : items);
    // A context-only group must not consume an existing branch's node
    // budget. Deeper initial trees also spend that budget on descendants.
    if (original && (levels>1 || state.nodeCount+groups.length>state.options.maxNodes)) {
      groups=groupReferences(original);
    }
    const siblings = this.siblings(groups,group=>group.caller,mode,ancestors,state,isStale);
    const nodes: HostNode[] = [];
    let index = 0;
    for (const group of groups) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const id = `${prefix}${index}`;
      index += 1;
      const caller = group.caller;
      const openLocation = (group.sites.find(site=>!site.alternative) ?? group.sites[0])?.location
        ?? caller?.definition
        ?? group.references[0].location;
      const node = this.createNode(
        id,
        caller
          ? (mode === 'callers' && group.calls > 0 ? 'caller' : 'reference')
          : 'global',
        caller?.name ?? (group.fileLabel || '文件作用域'),
        caller?.kindLabel ?? '文件作用域',
        caller,
        openLocation,
        parent,
        parent.depth + 1,
        state,
        group.references.length,
      );
      if (group.references.some(r=>r.clangd)) {
        const tag=group.references.some(r=>r.clangd==='supplement') ? 'clangd 补充' : 'clangd 确认';
        node.tags=Array.from(new Set([...(node.tags ?? []),tag]));
        if (!caller) { node.kindLabel='引用位置'; }
      }
      node.readCount = group.reads;
      node.writeCount = group.writes;
      node.sites = group.sites;
      node.siteName = caller?.entry.viaMacro || caller?.entry.through || symbol.entry.data.name;
      if (caller) {
        const cycle = ancestors.has(caller.key);
        node.cycle = cycle;
        // A macro reference is grouped by its owner (function/global
        // variable), but expanding that owner's callers would be misleading;
        // double-clicking the group already opens the macro use itself.
        node.expandable = !cycle && !(symbol.isMacro && mode === 'references');
        if (node.expandable && !cycle && levels > 1) {
          const duplicated = !state.options.expandDuplicateBranches &&
            state.expandedSymbols.has(caller.key);
          if (!duplicated) {
            const row=await siblings(index-1,caller);
            state.expandedSymbols.add(caller.key);
            node.children = await this.buildCallerChildren(
              caller,
              levels - 1,
              new Set([...ancestors, caller.key]),
              `${id}-`,
              node,
              state,
              isStale,
              mode,
              row,
            );
          }
        }
      }
      nodes.push(node);
    }
    return nodes;
  }

  private async buildCalleeChildren(
    symbol: HostSymbol,
    levels: number,
    ancestors: Set<string>,
    prefix: string,
    parent: HostNode,
    state: BuildState,
    isStale: () => boolean,
    prefetched?: RelationRow,
  ): Promise<HostNode[]> {
    if (levels <= 0 || state.nodeCount >= state.options.maxNodes) {
      state.truncated = state.truncated || state.nodeCount >= state.options.maxNodes;
      return [];
    }
    const callees = await this.service.getCallees(symbol, isStale, prefetched);
    const siblings = this.siblings(callees,entry=>entry.symbol,'callees',ancestors,state,isStale);
    const nodes: HostNode[] = [];
    let index = 0;
    for (const [offset,entry] of callees.entries()) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const target = entry.symbol;
      if (state.options.excludedSymbols.includes(target.name)) {
        continue;
      }
      const id = `${prefix}${index}`;
      index += 1;
      const node = this.createNode(
        id,
        'callee',
        target.name,
        target.kindLabel,
        target,
        target.definition,
        parent,
        parent.depth + 1,
        state,
        entry.count,
      );
      node.sites = entry.sites;
      node.siteName = entry.siteName;
      const cycle = ancestors.has(target.key);
      node.cycle = cycle;
      node.expandable = target.isFunction && !cycle;
      if (!cycle && levels > 1) {
        const duplicated = !state.options.expandDuplicateBranches &&
          state.expandedSymbols.has(target.key);
        if (!duplicated) {
          const row=await siblings(offset,target);
          state.expandedSymbols.add(target.key);
          node.children = await this.buildCalleeChildren(
            target,
            levels - 1,
            new Set([...ancestors, target.key]),
            `${id}-`,
            node,
            state,
            isStale,
            row,
          );
        }
      }
      nodes.push(node);
    }
    return nodes;
  }

  private async buildContainsChildren(
    symbol: HostSymbol,
    levels: number,
    ancestors: Set<string>,
    prefix: string,
    parent: HostNode,
    state: BuildState,
    isStale: () => boolean,
  ): Promise<HostNode[]> {
    if (levels <= 0 || state.nodeCount >= state.options.maxNodes) {
      return [];
    }
    const members = await this.service.getMembers(symbol, isStale);
    const nodes: HostNode[] = [];
    let index = 0;
    for (const member of members) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const id = `${prefix}${index}`;
      index += 1;
      const node = this.createNode(
        id,
        'member',
        member.name,
        member.kindLabel,
        member,
        member.definition,
        parent,
        parent.depth + 1,
        state,
      );
      if (member.isContainer) {
        const cycle = ancestors.has(member.key);
        node.cycle = cycle;
        node.expandable = !cycle;
        if (!cycle && levels > 1) {
          node.children = await this.buildContainsChildren(
            member,
            levels - 1,
            new Set([...ancestors, member.key]),
            `${id}-`,
            node,
            state,
            isStale,
          );
        }
      }
      nodes.push(node);
    }
    return nodes;
  }

  private async buildTypeChildren(
    symbol: HostSymbol,
    levels: number,
    ancestors: Set<string>,
    prefix: string,
    parent: HostNode,
    state: BuildState,
    isStale: () => boolean,
  ): Promise<HostNode[]> {
    const typeSymbol = await this.service.getType(symbol, isStale);
    if (!typeSymbol || state.nodeCount >= state.options.maxNodes) {
      state.warnings.add('未能解析变量的基类型。');
      return [];
    }
    const node = this.createNode(
      `${prefix}0`,
      'type',
      typeSymbol.name,
      typeSymbol.kindLabel,
      typeSymbol,
      typeSymbol.definition,
      parent,
      parent.depth + 1,
      state,
    );
    node.expandable = typeSymbol.isContainer;
    if (typeSymbol.isContainer && levels > 1) {
      node.children = await this.buildContainsChildren(
        typeSymbol,
        levels - 1,
        new Set([...ancestors, typeSymbol.key]),
        `${node.id}-c`,
        node,
        state,
        isStale,
      );
    }
    return [node];
  }

  private async buildDerivedChildren(
    symbol: HostSymbol,
    levels: number,
    ancestors: Set<string>,
    prefix: string,
    parent: HostNode,
    state: BuildState,
    isStale: () => boolean,
  ): Promise<HostNode[]> {
    if (levels <= 0 || state.nodeCount >= state.options.maxNodes) {
      return [];
    }
    const derived = await this.service.getDerived(symbol, isStale);
    if (derived.length === 0) {
      state.warnings.add('Norn 未返回派生类型/实现关系。');
    }
    const nodes: HostNode[] = [];
    for (let index = 0; index < derived.length; index += 1) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const entry = derived[index];
      const node = this.createNode(
        `${prefix}${index}`,
        'derived',
        entry.name,
        entry.kindLabel,
        entry,
        entry.definition,
        parent,
        parent.depth + 1,
        state,
      );
      const cycle = ancestors.has(entry.key);
      node.cycle = cycle;
      node.expandable = entry.isContainer && !cycle;
      if (!cycle && levels > 1) {
        node.children = await this.buildDerivedChildren(
          entry,
          levels - 1,
          new Set([...ancestors, entry.key]),
          `${node.id}-`,
          node,
          state,
          isStale,
        );
      }
      nodes.push(node);
    }
    return nodes;
  }

  private async buildInstanceChildren(
    symbol: HostSymbol,
    parent: HostNode,
    state: BuildState,
  ): Promise<HostNode[]> {
    const instances = await this.service.getInstances(symbol);
    if (instances.length === 0) {
      state.warnings.add('未找到该类型的变量实例。');
      return [];
    }
    const nodes: HostNode[] = [];
    for (let index = 0; index < instances.length; index += 1) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const entry = instances[index];
      const node = this.createNode(
        `i${index}`,
        'instance',
        entry.symbol.name,
        entry.symbol.kindLabel,
        entry.symbol,
        entry.symbol.definition,
        parent,
        parent.depth + 1,
        state,
      );
      node.tags = [
        '全局实例',
        ...(entry.isField ? ['字段'] : []),
        ...(entry.symbol.tags ?? []).filter((tag) => tag !== '指针' && tag !== '指针实例'),
      ];
      node.expandable = false;
      nodes.push(node);
    }
    return nodes;
  }

  private async buildMemberUseChildren(
    symbol: HostSymbol,
    parent: HostNode,
    state: BuildState,
  ): Promise<HostNode[]> {
    const { items: uses, truncated } = await this.service.getMemberUses(symbol);
    if (truncated) {
      state.warnings.add(`成员访问已截断，最多显示 ${this.getConfig().maxReferences} 个有效位置。可调整 maxReferences。`);
    }
    if (uses.length === 0) {
      state.warnings.add('未找到该变量的成员访问（. / ->）。');
      return [];
    }
    const nodes: HostNode[] = [];
    for (let index = 0; index < uses.length; index += 1) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const entry = uses[index];
      const openLocation = entry.sites[0]?.location ?? entry.field?.definition;
      if (!openLocation) {
        continue;
      }
      const node = this.createNode(
        `m${index}`,
        'member',
        entry.member,
        `${entry.operator === '->' ? '指针访问' : '值访问'} · ${entry.field?.kindLabel ?? '字段'}`,
        entry.field,
        openLocation,
        parent,
        parent.depth + 1,
        state,
        entry.sites.length,
      );
      node.sites = entry.sites.map((site) => ({
        location: site.location,
        role: site.role,
      }));
      node.siteName = entry.member;
      node.readCount = entry.sites.filter((site) => site.role === 'read').length;
      node.writeCount = entry.sites.filter((site) => site.role === 'write').length;
      node.tags = [entry.operator === '->' ? '->' : '.', ...(entry.field?.tags ?? [])];
      node.expandable = false;
      nodes.push(node);
    }
    return nodes;
  }

  private async buildDeclarationChildren(
    symbol: HostSymbol,
    parent: HostNode,
    state: BuildState,
  ): Promise<HostNode[]> {
    const entries = (await this.service.getDeclarationSites(symbol))
      .map(entry => ({ ...entry, location: entry.symbol.definition }));
    if (entries.length === 0) {
      entries.push({ symbol, role: symbol.isPrototype ? 'declaration' : 'definition', location: symbol.definition });
    }
    // A pinned symbol may still know its prototype after a partial lookup.
    const declaration = symbol.declaration;
    if (declaration && !entries.some(entry => locationsEqual(entry.location, declaration))) {
      entries.push({ symbol, role: 'declaration', location: declaration });
    }
    const nodes: HostNode[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      if (state.nodeCount >= state.options.maxNodes) {
        state.truncated = true;
        break;
      }
      const entry = entries[index];
      const label = entry.role === 'definition' ? '定义' : '声明';
      const node = this.createNode(
        `d${index}`,
        entry.role,
        entry.symbol.name,
        `${entry.symbol.kindLabel} · ${label}`,
        entry.symbol,
        entry.location,
        parent,
        parent.depth + 1,
        state,
      );
      node.tags = [label];
      nodes.push(node);
    }
    return nodes;
  }

  private createNode(
    id: string,
    role: HostNode['role'],
    name: string,
    kindLabel: string,
    symbol: HostSymbol | undefined,
    openLocation: HostNode['openLocation'],
    parent: HostNode | undefined,
    depth: number,
    state: BuildState,
    count = 1,
  ): HostNode {
    const node: HostNode = {
      id,
      role,
      name,
      kindLabel,
      symbol,
      openLocation,
      count,
      readCount: 0,
      writeCount: 0,
      sites: [],
      children: [],
      expandable: false,
      cycle: false,
      tags: symbol?.tags ? [...symbol.tags] : undefined,
      depth,
      parent,
    };
    state.nodeMap.set(id, node);
    state.nodeCount += 1;
    return node;
  }
}

interface ReferenceGroup {
  priority: number;
  caller?: HostSymbol;
  /** Used when the reference has no recognized enclosing symbol. */
  fileLabel?: string;
  references: HostReference[];
  sites: HostNodeSite[];
  calls: number;
  reads: number;
  writes: number;
}

function groupReferences(references: HostReference[]): ReferenceGroup[] {
  const groups = new Map<string, ReferenceGroup>();
  for (const reference of references) {
    // Source Onsight shows every reference. If the enclosing function could
    // not be recognized (ISR macros, file-scope vector tables, ...), keep the
    // use sites instead of dropping them.
    const caller = reference.caller;
    const key = caller
      ? [
          normalizeUriForComparison(caller.definition.uri),
          caller.isFunction ? 'function' : 'symbol',
          caller.key,
          ...(caller.tags ?? []),
        ].join('|')
      : `file-scope|${normalizeUriForComparison(reference.location.uri)}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        caller,
        fileLabel: caller ? undefined : fileNameFromUri(reference.location.uri),
        references: [],
        priority: 2,
        sites: [],
        calls: 0,
        reads: 0,
        writes: 0,
      };
      groups.set(key, group);
    }
    group.priority = Math.min(group.priority, reference.clangd ? 0 : reference.alternative ? 2 : 1);
    group.references.push(reference);
    group.sites.push({
      location: reference.location,
      ...(reference.alternative && {alternative:true}),
      role: reference.role === 'declaration'
        ? 'reference'
        : reference.role,
    });
    if (reference.role === 'call') {
      group.calls += 1;
    } else if (reference.role === 'read') {
      group.reads += 1;
    } else if (reference.role === 'write') {
      group.writes += 1;
    }
  }
  for (const group of groups.values()) {
    group.sites.sort((a, b) => {
      if (a.location.uri !== b.location.uri) {
        return a.location.uri.localeCompare(b.location.uri);
      }
      if (a.location.startLine !== b.location.startLine) {
        return a.location.startLine - b.location.startLine;
      }
      return a.location.startCharacter - b.location.startCharacter;
    });
  }
  return [...groups.values()].sort((a, b) => {
    if (a.priority!==b.priority) { return a.priority-b.priority; }
    const nameA = a.caller?.name ?? a.fileLabel ?? '';
    const nameB = b.caller?.name ?? b.fileLabel ?? '';
    const byName = nameA.localeCompare(nameB);
    if (byName !== 0) {
      return byName;
    }
    return normalizeUriForComparison(a.caller?.definition.uri ?? a.references[0]?.location.uri ?? '')
      .localeCompare(normalizeUriForComparison(b.caller?.definition.uri ?? b.references[0]?.location.uri ?? ''));
  });
}

function countTree(
  left: HostNode[],
  right: HostNode[],
  nodeMap: Map<string, HostNode>,
): RelationCounts {
  let callers = 0;
  let callees = 0;
  let references = 0;
  let members = 0;
  let instances = 0;
  let declarations = 0;
  const roots = [...left, ...right];
  for (const node of roots) {
    if (node.role === 'caller') {
      callers += 1;
    } else if (node.role === 'callee') {
      callees += 1;
    } else if (node.role === 'member') {
      members += 1;
    } else if (node.role === 'instance') {
      instances += 1;
    } else if (node.role === 'declaration' || node.role === 'definition') {
      declarations += 1;
    } else if (node.role === 'reference' || node.role === 'global') {
      references += 1;
    }
  }
  return {
    callers,
    callees,
    references,
    members,
    instances,
    declarations,
    total: nodeMap.size,
  };
}

function collectAncestorKeys(node: HostNode): Set<string> {
  const keys = new Set<string>();
  let current: HostNode | undefined = node;
  while (current) {
    if (current.symbol) {
      keys.add(current.symbol.key);
    }
    current = current.parent;
  }
  return keys;
}

function hasExpansionPotential(symbol: HostSymbol, mode: RelationMode): boolean {
  if (mode === 'instances' || mode === 'memberAccess' || mode === 'declarations') {
    return false;
  }
  if (mode === 'contains' || mode === 'type' || mode === 'derived') {
    return symbol.isContainer || symbol.isTypedef === true;
  }
  return symbol.isFunction || symbol.isLabel === true;
}
