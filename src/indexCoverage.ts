// Source Onsight adaptation of prvlI (MIT). See licenses/prvlI.txt.
export type FileState = 'pending' | 'current' | 'skipped' | 'failed';
export type IndexPhase = 'idle' | 'disabled' | 'scanning' | 'building' | 'updating'
  | 'pending' | 'preview' | 'ready' | 'partial' | 'empty' | 'error';

export interface IndexStatus {
  phase: IndexPhase;
  total: number;
  current: number;
  skipped: number;
  failed: number;
  pending: number;
  percent: number;
  error?: string;
}

