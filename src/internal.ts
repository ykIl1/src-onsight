// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
import type { Entry } from './projectIndex';
import type {
  ContextLine,
  ContextMatchView,
  ContextViewKind,
  RelationCounts,
  RelationMode,
  RelationRole,
  SourceLocation,
} from './protocol';

/** Internal, non-serializable rich symbol model. */
export interface HostSymbol {
  /** Original Norn item for queries when clangd found the body of a prototype. */
  nativeDeclaration?: HostSymbol;
  key: string;
  name: string;
  kindId: string;
  kindLabel: string;
  isFunction: boolean;
  isVariable: boolean;
  isContainer: boolean;
  isMacro: boolean;
  languageId: string;
  definition: SourceLocation;
  declaration?: SourceLocation;
  fullRange?: {
    startLine: number;
    endLine: number;
  };
  detail?: string;
  /** C symbol kind from the project index. */
  cKind?: string;
  indexKey?: string;
  isPointer?: boolean;
  isArray?: boolean;
  isStructLike?: boolean;
  isEnum?: boolean;
  isTypedef?: boolean;
  isLabel?: boolean;
  isPrototype?: boolean;
  isDefinition?: boolean;
  isMacroFunctionLike?: boolean;
  storage?: string;
  typeText?: string;
  baseType?: string;
  pointerLevel?: number;
  tags?: string[];
  /** Norn entry or a transient read-only clangd result. */
  entry: Entry;
}

export type HostReferenceRole = 'call' | 'read' | 'write' | 'address' | 'reference' | 'declaration';

export interface HostReference {
  location: SourceLocation;
  role: HostReferenceRole;
  lineText: string;
  caller?: HostSymbol;
  callerName: string;
  clangd?:'supplement'|'confirmed';
  alternative?:boolean;
}

export interface HostNodeSite {
  location: SourceLocation;
  role: Exclude<HostReferenceRole, 'declaration'>;
  alternative?:boolean;
}

export interface HostNode {
  id: string;
  role: RelationRole;
  name: string;
  kindLabel: string;
  symbol?: HostSymbol;
  openLocation: SourceLocation;
  count: number;
  readCount: number;
  writeCount: number;
  /** Distinct use/call sites grouped into this node, sorted by line. */
  sites: HostNodeSite[];
  children: HostNode[];
  expandable: boolean;
  cycle: boolean;
  /** Short attribute chips such as 指针 / 数组 / 声明 / 值实例. */
  tags?: string[];
  /** Symbol name to highlight when previewing a use/call site. */
  siteName?: string;
  depth: number;
  parent?: HostNode;
}

export interface HostRelationTree {
  root: HostNode;
  declaration?: HostNode;
  left: HostNode[];
  right: HostNode[];
  counts: RelationCounts;
  warnings: string[];
  nodeMap: Map<string, HostNode>;
  /** Only layers touched by clangd, for synchronous restoration on opt-out. */
  nativeLayers?: Map<string,HostNode[]>;
  nativeWarnings?: string[];
  mode: RelationMode;
  depth: number;
  /** Total nodes before truncation. */
  totalNodes: number;
}

export interface ContextFocus {
  /** Document location used to center the context window. */
  location: SourceLocation;
  /** Symbol highlighted at that location (the relation root). */
  targetName: string;
  /** Exact word range of the highlighted symbol; defaults to location. */
  targetLocation?: SourceLocation;
}

export interface HostContext {
  contentId: number;
  symbol: HostSymbol;
  targetName: string;
  /** Actual document shown by the context window. */
  fileUri: string;
  /** Set when the context was opened from a relation use/call site. */
  focusLocation?: SourceLocation;
  matches: ContextMatchView[];
  activeMatch: number;
  activeView: ContextViewKind;
  availableViews: ContextViewKind[];
  lines: ContextLine[];
  startLine: number;
  endLine: number;
  targetStartLine: number;
  targetEndLine: number;
  targetStartCharacter: number;
  targetEndCharacter: number;
  truncatedTop: boolean;
  truncatedBottom: boolean;
  totalLines: number;
  languageId: string;
  typeSymbol?: HostSymbol;
  notice?: string;
}

export interface ContextHistoryEntry {
  symbol: HostSymbol;
  view: ContextViewKind;
}

export interface RelationHistoryEntry {
  root: HostSymbol;
  mode: RelationMode;
  depth: number;
}

export interface WorkspaceAnalyzerConfig {
  maxReferences: number;
  maxRelationNodes: number;
  sortReferencesByFile: boolean;
  excludeMacros: boolean;
  excludedSymbols: string[];
  showLocations: boolean;
  showNodeIcons: boolean;
  showNodeFileNames: boolean;
  alwaysShowCallLines: boolean;
  showReadWrite: boolean;
  showReadWriteCounts: boolean;
  expandDuplicateBranches: boolean;
  contextLineNumbers: boolean;
  relationMaxNameLength: number;
  relationLineStyle: 'elbow' | 'curve' | 'direct';
  relationSpacing: number;
  relationArrows: boolean;
  relationNodeShadow: boolean;
}

export interface BuildTreeOptions {
  mode: RelationMode;
  depth: number;
  expandDuplicateBranches: boolean;
  excludeMacros: boolean;
  excludedSymbols: string[];
  maxNodes: number;
}

export function relationModeLabel(mode: RelationMode): string {
  switch (mode) {
    case 'callers':
      return '调用者';
    case 'callees':
      return '被调用';
    case 'both':
      return '调用者 / 被调用';
    case 'contains':
      return '成员';
    case 'type':
      return '类型';
    case 'derived':
      return '派生类型';
    case 'instances':
      return '变量实例';
    case 'memberAccess':
      return '成员访问';
    case 'declarations':
      return '声明 / 定义';
    default:
      return '引用';
  }
}
