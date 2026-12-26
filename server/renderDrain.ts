export interface RenderDrainTracker {
  readonly isShuttingDown: boolean;
  readonly activeCount: number;
  begin(jobId: string): boolean;
  has(jobId: string): boolean;
  complete(jobId: string): void;
  beginShutdown(): string[];
  listActiveJobIds(): string[];
}

/**
 * Tracks detached render jobs which continue after the HTTP request returns 202.
 * During shutdown, no new job can be registered; existing jobs remain visible
 * until their render and terminal status persistence have completed.
 */
export function createRenderDrainTracker(): RenderDrainTracker {
  let shuttingDown = false;
  const activeJobIds = new Set<string>();

  return {
    get isShuttingDown() {
      return shuttingDown;
    },
    get activeCount() {
      return activeJobIds.size;
    },
    begin(jobId: string): boolean {
      const normalizedJobId = String(jobId || '').trim();
      if (!normalizedJobId || shuttingDown || activeJobIds.has(normalizedJobId)) {
        return false;
      }
      activeJobIds.add(normalizedJobId);
      return true;
    },
    has(jobId: string): boolean {
      const normalizedJobId = String(jobId || '').trim();
      return Boolean(normalizedJobId) && activeJobIds.has(normalizedJobId);
    },
    complete(jobId: string): void {
      activeJobIds.delete(jobId);
    },
    beginShutdown(): string[] {
      shuttingDown = true;
      return [...activeJobIds];
    },
    listActiveJobIds(): string[] {
      return [...activeJobIds];
    },
  };
}
