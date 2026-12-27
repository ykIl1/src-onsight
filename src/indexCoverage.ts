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
  /** Paths entering this batch, not a denominator for index coverage. */
  updateFiles?: number;
}

export interface IndexActivity { active: boolean; files?: number | null }

// Allow a back-to-back batch to reach the native 150 ms threshold before
// clearing the ring. The timer never delays publication of the index itself.
const settleMs = 180;

// Norn announces only work that actually runs for >= 150 ms. Keep the last
// published coverage while it runs, including skipped files. Let consecutive
// slow batches share one animation and let their final stats arrive first.
export class IndexFeedback {
  private coverage?: IndexStatus;
  private displayed?: IndexStatus;
  private settle?: NodeJS.Timeout;
  private disposed = false;

  constructor(private readonly emit: (s: IndexStatus) => void) {}

  private show(s: IndexStatus) {
    const old = this.displayed;
    if (this.disposed || (old && old.phase === s.phase && old.current === s.current &&
        old.total === s.total && old.percent === s.percent && old.skipped === s.skipped &&
        old.failed === s.failed && old.pending === s.pending && old.error === s.error &&
        old.updateFiles === s.updateFiles)) { return; }
    this.displayed = s;
    this.emit(s);
  }

  // Builds, previews, errors and client restarts take priority immediately.
  reset(s: IndexStatus) {
    clearTimeout(this.settle);
    this.settle = undefined;
    this.coverage = s;
    this.show(s);
  }

  changed(s: IndexStatus) {
    const phase = this.coverage?.phase;
    if (this.disposed || phase === 'building' || phase === 'scanning' || phase === 'preview') { return; }
    if (s.phase === 'error') { this.reset(s); return; }
    this.coverage = s;
    if (this.displayed?.phase !== 'updating') { this.show(s); }
  }

  activity({active, files}: IndexActivity) {
    const previous = this.displayed;
    if (this.disposed || !previous || ['building', 'scanning', 'preview', 'disabled', 'idle'].includes(previous.phase)) { return; }
    if (active) {
      clearTimeout(this.settle);
      this.settle = undefined;
      this.show({...previous, phase: 'updating', updateFiles: files ?? undefined});
    } else if (previous.phase === 'updating' && !this.settle) {
      this.settle = setTimeout(() => {
        this.settle = undefined;
        if (this.coverage) { this.show(this.coverage); }
      }, settleMs);
    }
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.settle);
  }
}

