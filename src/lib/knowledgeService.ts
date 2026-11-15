import type {
  Document,
  DocumentSummary,
  ExtractionIssue,
  ExtractionUpsert,
  Library,
} from "./knowledgeTypes";
import { api } from "./api";
import {
  extractDocument,
  ExtractionAbortedError,
  ExtractionPausedError,
  type ExtractDocumentOptions,
  type ExtractionProgress,
  type ExtractionTransport,
} from "./documentExtraction";

/**
 * The native worker owns durable documents and the SQLite transaction. The
 * front-end service only supplies this typed boundary; it never serializes an
 * unvalidated `unknown` payload into the store.
 */
export interface KnowledgeStoreTransport {
  knowledgeEnsureDocument(path: string): Promise<Document | null>;
  knowledgePendingDocuments(): Promise<DocumentSummary[]>;
  knowledgeReadDocument(id: string): Promise<Document | null>;
  knowledgeUpsertDocument(upsert: ExtractionUpsert): Promise<void>;
  knowledgeFailDocument(documentId: string, documentHash: string, error: string): Promise<void>;
  knowledgeLibraries(): Promise<Library[]>;
  knowledgeDocuments(libraryId: string): Promise<DocumentSummary[]>;
  knowledgeSyncLibrary?(libraryId: string): Promise<Library>;
}

const nativeTransport: KnowledgeStoreTransport = {
  async knowledgeEnsureDocument(path): Promise<Document | null> {
    const summary = await api.knowledgeEnsureDocument(path);
    return api.knowledgeReadDocument(summary.id);
  },
  knowledgePendingDocuments: () => api.knowledgePendingDocuments(),
  knowledgeReadDocument: (id) => api.knowledgeReadDocument(id),
  async knowledgeUpsertDocument(upsert): Promise<void> {
    await api.knowledgeUpsertDocument(upsert);
  },
  async knowledgeFailDocument(documentId, documentHash, error): Promise<void> {
    await api.knowledgeFailDocument(documentId, documentHash, error);
  },
  knowledgeLibraries: () => api.knowledgeLibraries(),
  knowledgeDocuments: (libraryId) => api.knowledgeDocuments(libraryId),
  knowledgeSyncLibrary: (libraryId) => api.knowledgeSyncLibrary(libraryId),
};

export interface KnowledgeEnsureOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ExtractionProgress) => void;
  /** Explicitly opt into the last persisted snapshot while extraction runs. */
  allowPartial?: boolean;
  /** Move this document to the head of the global queue. */
  priority?: boolean;
}

export interface KnowledgeQueueStatus {
  state: "stopped" | "running" | "paused";
  currentPath: string | null;
  currentDocumentId: string | null;
  currentProgress: ExtractionProgress | null;
  pendingPaths: string[];
  pauseRequested: boolean;
}

export class KnowledgeNotReadyError extends Error {
  readonly code = "notready";
  readonly documentId: string | null;

  constructor(message: string, documentId: string | null = null) {
    super(message);
    this.name = "KnowledgeNotReadyError";
    this.documentId = documentId;
  }
}

interface QueueJob {
  path: string;
  documentId: string | null;
  waiters: Set<Waiter>;
  progressListeners: Set<(progress: ExtractionProgress) => void>;
  controller: AbortController | null;
  cancelled: boolean;
  explicit: boolean;
  pausedByLibrary: boolean;
  abortReason: "library" | null;
}

interface Waiter {
  resolve: (document: Document) => void;
  reject: (error: unknown) => void;
}

export interface KnowledgeServiceOptions {
  store: KnowledgeStoreTransport;
  extraction?: ExtractionTransport;
  autoStart?: boolean;
  /** Set to 0 in deterministic tests; the app refreshes pending native work every 30s. */
  syncIntervalMs?: number;
}

function cloneStatus(status: KnowledgeQueueStatus): KnowledgeQueueStatus {
  return {
    ...status,
    pendingPaths: [...status.pendingPaths],
    currentProgress: status.currentProgress ? { ...status.currentProgress } : null,
  };
}

function isDocumentReady(document: Document | null): document is Document {
  return document?.status.kind === "ready";
}

function isPartialReadable(document: Document): boolean {
  return document.status.kind === "pending" || document.status.kind === "extracting" || document.status.kind === "partial";
}

/**
 * 🔴 续跑时把已落库的页级问题交给提取层合并。native 用本次 upsert 的 issues
 * 重算全部页状态，只带本次运行的 issues 会把本轮还没重提取的历史 partial 页
 * 写成 ready，之后 readyPages 就会跳过它们，缺口永久丢失。
 */
function resumeIssuesFor(existing: Document | null): ExtractionIssue[] {
  const issues: ExtractionIssue[] = [];
  for (const page of existing?.pages ?? []) {
    const status = page.status;
    if (status.kind === "ready" || status.kind === "pending") continue;
    if (status.kind === "failed") {
      issues.push({ kind: "pageFailed", page: page.page, detail: status.error, retryable: status.retryable });
      continue;
    }
    issues.push({
      kind: status.reason === "lowConfidence"
        ? "lowConfidence"
        : status.reason === "layout"
          ? "layout"
          : status.reason === "truncated"
            ? "truncated"
            : "ocrUnavailable",
      page: page.page,
      detail: status.detail,
      retryable: true,
    });
  }
  return issues;
}

function windowHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export class KnowledgeService {
  private readonly store: KnowledgeStoreTransport;
  private readonly extraction?: ExtractionTransport;
  private readonly autoStart: boolean;
  private readonly syncIntervalMs: number;
  private readonly jobs = new Map<string, QueueJob>();
  private readonly pendingOrder: string[] = [];
  private readonly failureCounts = new Map<string, number>();
  private libraryPaths = new Set<string>();
  private readonly listeners = new Set<(status: KnowledgeQueueStatus) => void>();
  private current: QueueJob | null = null;
  private drainPromise: Promise<void> | null = null;
  private drainEpoch = 0;
  private started = false;
  private pauseRequested = false;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private onVisible: (() => void) | null = null;
  private syncPromise: Promise<void> | null = null;
  private statusValue: KnowledgeQueueStatus = {
    state: "stopped",
    currentPath: null,
    currentDocumentId: null,
    currentProgress: null,
    pendingPaths: [],
    pauseRequested: false,
  };

  constructor(options: KnowledgeServiceOptions) {
    this.store = options.store;
    this.extraction = options.extraction;
    this.autoStart = options.autoStart ?? true;
    this.syncIntervalMs = options.syncIntervalMs ?? 30_000;
  }

  status(): KnowledgeQueueStatus {
    return cloneStatus(this.statusValue);
  }

  subscribe(listener: (status: KnowledgeQueueStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.status());
    return () => this.listeners.delete(listener);
  }

  start(): void {
    const wasStarted = this.started;
    this.started = true;
    if (!wasStarted) {
      this.pauseRequested = false;
      this.publish({ state: "running", pauseRequested: false });
      void this.syncPending().catch(() => undefined).finally(() => { void this.drain(); });
      if (this.syncIntervalMs > 0 && this.syncTimer === null) {
        const sync = () => {
          void this.syncPending().catch(() => undefined).finally(() => { if (this.started) void this.drain(); });
        };
        // 窗口不可见（最小化、被隐藏）时不做周期同步：每轮同步都要遍历目录并写库，
        // 没人看的时候是纯粹的空转。回到前台时立即补一次。
        this.syncTimer = setInterval(() => { if (!windowHidden()) sync(); }, this.syncIntervalMs);
        if (typeof document !== "undefined") {
          this.onVisible = () => { if (this.started && !windowHidden()) sync(); };
          document.addEventListener("visibilitychange", this.onVisible);
        }
      }
    } else {
      // Re-opening the manager calls start() again. Preserve an explicit
      // queue pause; only resume() is allowed to clear that intent.
      this.publish({ state: this.pauseRequested ? "paused" : "running", pauseRequested: this.pauseRequested });
      if (!this.pauseRequested) void this.drain();
    }
  }

  resume(): void {
    this.pauseRequested = false;
    this.start();
  }

  /** Reconcile persisted library pause/exclusion membership immediately. */
  async refresh(): Promise<void> {
    // 🔴 同步已经在跑时就复用正在跑的那一次，等它结束后再让队列继续，
    // 不要把一次更早的同步结果当作本次刷新的结果直接返回。
    const running = this.syncPromise;
    await (running ?? this.syncPending());
    if (this.started) void this.drain();
  }

  stop(): void {
    this.started = false;
    this.pauseRequested = false;
    if (this.onVisible !== null) {
      document.removeEventListener("visibilitychange", this.onVisible);
      this.onVisible = null;
    }
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    const current = this.current;
    if (current) {
      current.cancelled = true;
      current.controller?.abort();
      if (this.statusValue.currentProgress) {
        this.notifyProgress(current, { ...this.statusValue.currentProgress, kind: "cancelled" });
      }
    }
    this.drainEpoch += 1;
    this.current = null;
    this.drainPromise = null;
    for (const job of this.jobs.values()) {
      job.waiters.forEach((waiter) => waiter.reject(new ExtractionAbortedError("知识库队列已停止")));
      job.waiters.clear();
      job.progressListeners.clear();
    }
    // 🔴 在途任务必须移出队列：不移除的话 start() 会复用同一个 QueueJob 并
    // 分配新 controller，而旧 runJob 的 finally 又会把它清空，之后 stop()
    // 再也停不下这次提取。队列重建由 syncPending 负责。
    this.jobs.clear();
    this.pendingOrder.length = 0;
    this.publish({ state: "stopped", pauseRequested: false });
  }

  pause(): void {
    this.pauseRequested = true;
    this.publish({ state: "paused", pauseRequested: true });
    this.current?.controller?.abort();
  }

  prioritize(path: string): void {
    const job = this.jobs.get(path);
    if (!job || this.current === job) return;
    const index = this.pendingOrder.indexOf(path);
    if (index > 0) {
      this.pendingOrder.splice(index, 1);
      this.pendingOrder.unshift(path);
    }
    this.rebuildPendingPaths();
    this.publish({});
    if (this.autoStart && !this.started) this.start();
  }

  /** Bring a source requested by the current panel to the queue head. */
  currentDocument(path: string): void {
    const job = this.jobs.get(path) ?? this.createJob(path, null, true);
    job.explicit = true;
    job.pausedByLibrary = false;
    this.failureCounts.delete(path);
    this.prioritize(path);
  }

  async ensureDocument(path: string, options: KnowledgeEnsureOptions = {}): Promise<Document> {
    if (options.signal?.aborted) throw new ExtractionAbortedError();
    const currentDocument = await this.store.knowledgeEnsureDocument(path);
    if (options.signal?.aborted) throw new ExtractionAbortedError();
    const current = this.current;
    // 🔴 最后一个 waiter 取消时 current 已被置为 cancelled 并移出 jobs。
    // 这时再把新 waiter 挂上去，旧 runJob 会直接 return，Promise 永久挂起，
    // 所以必须跳过它并新建任务。
    if (current?.path === path && !current.cancelled) {
      current.explicit = true;
      current.pausedByLibrary = false;
      this.failureCounts.delete(path);
      if (options.allowPartial && currentDocument && isPartialReadable(currentDocument)) return currentDocument;
      return this.waitForJob(current, options);
    }
    const existing = currentDocument;
    const queued = this.jobs.get(path);
    if (queued?.cancelled) {
      this.jobs.delete(path);
      this.removePendingPath(path);
    }
    if (isDocumentReady(existing) && !queued) return existing;
    const job = this.jobs.get(path) ?? this.createJob(path, existing?.id ?? null, true);
    job.explicit = true;
    job.pausedByLibrary = false;
    this.failureCounts.delete(path);
    if (options.priority) this.prioritize(path);
    if (options.allowPartial && existing && isPartialReadable(existing)) return existing;
    return this.waitForJob(job, options);
  }

  async pendingDocuments(): Promise<DocumentSummary[]> {
    return this.store.knowledgePendingDocuments();
  }

  async readDocument(id: string): Promise<Document | null> {
    return this.store.knowledgeReadDocument(id);
  }

  async upsertDocument(upsert: ExtractionUpsert): Promise<void> {
    return this.store.knowledgeUpsertDocument(upsert);
  }

  async failDocument(documentId: string, documentHash: string, error: string): Promise<void> {
    return this.store.knowledgeFailDocument(documentId, documentHash, error);
  }

  async libraries(): Promise<Library[]> {
    return this.store.knowledgeLibraries();
  }

  async documents(libraryId: string): Promise<DocumentSummary[]> {
    return this.store.knowledgeDocuments(libraryId);
  }

  private createJob(path: string, documentId: string | null, explicit = false): QueueJob {
    const job: QueueJob = {
      path,
      documentId,
      waiters: new Set(),
      progressListeners: new Set(),
      controller: null,
      cancelled: false,
      explicit,
      pausedByLibrary: false,
      abortReason: null,
    };
    this.jobs.set(path, job);
    this.pendingOrder.push(path);
    this.publish({});
    return job;
  }

  private waitForJob(job: QueueJob, options: KnowledgeEnsureOptions): Promise<Document> {
    if (options.signal?.aborted) return Promise.reject(new ExtractionAbortedError());
    return new Promise<Document>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject };
      job.waiters.add(waiter);
      if (options.onProgress) job.progressListeners.add(options.onProgress);
      const abort = (): void => {
        job.waiters.delete(waiter);
        if (options.onProgress) job.progressListeners.delete(options.onProgress);
        reject(new ExtractionAbortedError());
        if (job.waiters.size === 0) {
          if (this.current === job) {
            job.cancelled = true;
            job.controller?.abort();
          }
          this.jobs.delete(job.path);
          this.removePendingPath(job.path);
          this.publish({});
        }
      };
      if (options.signal) options.signal.addEventListener("abort", abort, { once: true });
      const cleanup = (): void => {
        if (options.signal) options.signal.removeEventListener("abort", abort);
        if (options.onProgress) job.progressListeners.delete(options.onProgress);
      };
      const originalResolve = waiter.resolve;
      const originalReject = waiter.reject;
      waiter.resolve = (document): void => { cleanup(); originalResolve(document); };
      waiter.reject = (error): void => { cleanup(); originalReject(error); };
      if (this.autoStart && !this.pauseRequested) this.start();
    });
  }

  private rebuildPendingPaths(firstPath?: string): void {
    const paths = this.pendingOrder.filter((path) => this.jobs.get(path) !== this.current);
    if (firstPath) {
      const index = paths.indexOf(firstPath);
      if (index > 0) {
        paths.splice(index, 1);
        paths.unshift(firstPath);
      }
    }
    this.statusValue.pendingPaths = paths;
  }

  private removePendingPath(path: string): void {
    const index = this.pendingOrder.indexOf(path);
    if (index >= 0) this.pendingOrder.splice(index, 1);
  }

  private publish(patch: Partial<KnowledgeQueueStatus>): void {
    this.statusValue = {
      ...this.statusValue,
      ...patch,
      currentPath: this.current?.path ?? null,
      currentDocumentId: this.current?.documentId ?? null,
      pendingPaths: this.statusValue.pendingPaths,
      pauseRequested: this.pauseRequested,
    };
    this.rebuildPendingPaths();
    this.statusValue.state = this.started ? (this.pauseRequested ? "paused" : "running") : "stopped";
    const snapshot = this.status();
    this.listeners.forEach((listener) => listener(snapshot));
  }

  private notifyProgress(job: QueueJob, next: ExtractionProgress): void {
    this.statusValue.currentProgress = next;
    this.statusValue.currentDocumentId = job.documentId;
    job.progressListeners.forEach((listener) => listener(next));
    this.publish({ currentProgress: next });
  }

  private async syncPending(): Promise<void> {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = (async () => {
      const libraries = await this.store.knowledgeLibraries();
      const memberPaths = new Set<string>();
      const previousLibraryPaths = this.libraryPaths;
      const pausedPaths = new Set<string>();
      const runningPaths = new Set<string>();
      const activePaths = new Set<string>();
      let inventoryComplete = true;
      for (const library of libraries) {
        if (!library.paused) {
          try {
            await this.store.knowledgeSyncLibrary?.(library.id);
          } catch {
            // A transient directory scan failure must not prevent other
            // libraries from contributing their already-persisted pending work.
          }
        }
        // 🔴 读单个库的文档列表同样要隔离：这里抛出一次，整轮同步就中止，
        // 后面的库再也不会贡献待处理文档，与上面的注释意图相反。
        let documents: DocumentSummary[] = [];
        try {
          documents = await this.store.knowledgeDocuments(library.id);
        } catch (error) {
          inventoryComplete = false;
          console.warn(`知识库 ${library.id} 的文档列表读取失败，本轮跳过：${String(error)}`);
        }
        for (const summary of documents) {
          memberPaths.add(summary.path);
          if (library.paused) pausedPaths.add(summary.path);
          else runningPaths.add(summary.path);
          if (summary.status.kind === "pending"
          || summary.status.kind === "extracting"
          || (summary.status.kind === "partial" && summary.status.retryable)
          || (summary.status.kind === "failed" && summary.status.retryable)) {
            activePaths.add(summary.path);
            if (!library.paused) this.enqueuePending(summary);
          }
        }
      }
      // A temporary/current source can be pending without belonging to a
      // library. Keep discovering those alongside library documents.
      let standalonePending: DocumentSummary[] = [];
      try {
        standalonePending = await this.store.knowledgePendingDocuments();
      } catch (error) {
        inventoryComplete = false;
        console.warn(`独立文档列表读取失败，本轮保留已有队列：${String(error)}`);
      }
      standalonePending.forEach((summary) => {
        if (!memberPaths.has(summary.path) && !previousLibraryPaths.has(summary.path)) {
          activePaths.add(summary.path);
          this.enqueuePending(summary);
        }
      });
      this.libraryPaths = inventoryComplete ? memberPaths : new Set([...previousLibraryPaths, ...memberPaths]);
      for (const path of runningPaths) pausedPaths.delete(path);
      // A failed inventory is not evidence that an existing job was removed.
      if (!inventoryComplete) this.jobs.forEach((job) => {
        activePaths.add(job.path);
        if (job.pausedByLibrary && !runningPaths.has(job.path)) pausedPaths.add(job.path);
      });
      this.reconcileJobs(activePaths, pausedPaths);
      this.publish({});
    })().finally(() => { this.syncPromise = null; });
    return this.syncPromise;
  }

  private enqueuePending(summary: DocumentSummary): void {
    if ((this.failureCounts.get(summary.path) ?? 0) >= 3) return;
    const existing = this.jobs.get(summary.path);
    if (existing) {
      existing.documentId ??= summary.id;
      return;
    }
    this.createJob(summary.path, summary.id, false);
  }

  private reconcileJobs(activePaths: Set<string>, pausedPaths: Set<string>): void {
    for (const job of [...this.jobs.values()]) {
      if (job.explicit) {
        job.pausedByLibrary = false;
        continue;
      }
      if (pausedPaths.has(job.path)) {
        job.pausedByLibrary = true;
        if (this.current === job) {
          job.abortReason = "library";
          job.controller?.abort();
        }
        continue;
      }
      job.pausedByLibrary = false;
      if (!activePaths.has(job.path)) {
        if (this.current === job) {
          job.cancelled = true;
          job.controller?.abort();
        }
        this.jobs.delete(job.path);
        this.removePendingPath(job.path);
      }
    }
  }

  private async drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    const epoch = ++this.drainEpoch;
    const work = (async () => {
      while (this.started && !this.pauseRequested) {
        const nextPath = this.pendingOrder.find((path) => {
          const job = this.jobs.get(path);
          return job !== undefined && job !== this.current && !job.pausedByLibrary;
        });
        const next = nextPath ? this.jobs.get(nextPath) : undefined;
        if (!next) break;
        if (!next.explicit && (this.failureCounts.get(next.path) ?? 0) >= 3) {
          this.jobs.delete(next.path);
          this.removePendingPath(next.path);
          continue;
        }
        this.current = next;
        this.current.controller = new AbortController();
        this.current.abortReason = null;
        this.current.cancelled = false;
        this.publish({});
        await this.runJob(next);
        if (this.drainEpoch !== epoch) return;
        this.current = null;
        this.publish({ currentProgress: null });
      }
    })();
    const settled = work.finally(() => {
      if (this.drainEpoch === epoch) {
        this.current = null;
        this.drainPromise = null;
        this.publish({});
      }
    });
    this.drainPromise = settled;
    return settled;
  }

  private async runJob(job: QueueJob): Promise<void> {
    let ensured: Document | null = null;
    let keepWaiters = false;
    try {
      ensured = await this.store.knowledgeEnsureDocument(job.path);
      job.documentId = ensured?.id ?? job.documentId;
      this.publish({});
      const existing = ensured?.id ? await this.store.knowledgeReadDocument(ensured.id) : ensured;
      const extractionOptions: ExtractDocumentOptions = {
        documentId: job.documentId ?? ensured?.id ?? undefined,
        documentHash: ensured?.hash,
        transport: this.extraction,
        signal: job.controller?.signal,
        existing,
        resumeIssues: resumeIssuesFor(existing),
        collectResult: false,
        shouldPause: () => this.pauseRequested || job.pausedByLibrary,
        onProgress: (next) => this.notifyProgress(job, next),
        onUpsert: (upsert) => this.store.knowledgeUpsertDocument(upsert),
      };
      const result = await extractDocument(job.path, extractionOptions);
      if (!this.started || job.cancelled) return;
      const stored = await this.store.knowledgeReadDocument(result.document.id);
      if (!stored) throw new Error("提取结果未能从知识库读回，请重试");
      const completed = stored;
      if (completed.status.kind === "partial" && completed.status.retryable) {
        this.failureCounts.set(job.path, (this.failureCounts.get(job.path) ?? 0) + 1);
      } else {
        this.failureCounts.delete(job.path);
      }
      this.jobs.delete(job.path);
      this.removePendingPath(job.path);
      job.waiters.forEach((waiter) => waiter.resolve(completed));
      job.waiters.clear();
    } catch (error) {
      if (error instanceof ExtractionPausedError || (error instanceof ExtractionAbortedError && (this.pauseRequested || job.pausedByLibrary || job.abortReason === "library"))) {
        // Page-level upserts already persisted every completed page. Keep the
        // job queued so resume continues from those pages.
        if (this.statusValue.currentProgress) {
          this.notifyProgress(job, { ...this.statusValue.currentProgress, kind: "paused" });
        }
        this.publish({ state: "paused", pauseRequested: true });
        keepWaiters = true;
        return;
      }
      if (error instanceof ExtractionAbortedError && (!this.started || job.cancelled)) return;
      if (error instanceof ExtractionAbortedError) return;
      if (!this.started || job.cancelled) return;
      const message = error instanceof Error ? error.message : String(error);
      this.failureCounts.set(job.path, (this.failureCounts.get(job.path) ?? 0) + 1);
      try {
        if (ensured?.id) await this.store.knowledgeFailDocument(ensured.id, ensured.hash, message);
      } catch {
        // Preserve the original extraction error for callers. The native store
        // can surface its own retry state on the next pending scan.
      }
      this.jobs.delete(job.path);
      this.removePendingPath(job.path);
      job.waiters.forEach((waiter) => waiter.reject(error));
      job.waiters.clear();
      this.notifyProgress(job, {
        path: job.path,
        documentId: job.documentId ?? ensured?.id ?? "",
        documentHash: ensured?.hash ?? "",
        extractionVersion: "",
        format: ensured?.format ?? "unsupported",
        kind: "failed",
        processedPages: 0,
        totalPages: null,
        currentPage: null,
        issueCount: 1,
      });
    } finally {
      job.controller = null;
      // 🔴 runJob 的每条退出路径都必须 settle 等待者，成功/失败路径之外直接
      // return 会让调用方的 Promise 永久挂起。暂停是唯一保留等待者的路径，
      // 恢复后同一次调用要继续等到文档就绪。
      if (!keepWaiters && job.waiters.size > 0) {
        const abortError = new ExtractionAbortedError("知识库提取已取消");
        job.waiters.forEach((waiter) => waiter.reject(abortError));
        job.waiters.clear();
      }
    }
  }
}

const globalService = new KnowledgeService({ store: nativeTransport });

export function knowledgeService(): KnowledgeService {
  return globalService;
}

export function knowledgeStart(): void {
  globalService.start();
}

export function knowledgeStop(): void {
  globalService.stop();
}

export function knowledgePause(): void {
  globalService.pause();
}

export function knowledgeResume(): void {
  globalService.resume();
}

export function knowledgeRefresh(): Promise<void> {
  return globalService.refresh();
}

export function knowledgeCurrentDocument(path: string): void {
  globalService.currentDocument(path);
}

export function knowledgeSubscribe(listener: (status: KnowledgeQueueStatus) => void): () => void {
  return globalService.subscribe(listener);
}

export function knowledgeStatus(): KnowledgeQueueStatus {
  return globalService.status();
}

export function knowledgeEnsureDocument(path: string, options?: KnowledgeEnsureOptions): Promise<Document> {
  return globalService.ensureDocument(path, options);
}

export function knowledgePendingDocuments(): Promise<DocumentSummary[]> {
  return globalService.pendingDocuments();
}

export function knowledgeReadDocument(id: string): Promise<Document | null> {
  return globalService.readDocument(id);
}

export function knowledgeUpsertDocument(upsert: ExtractionUpsert): Promise<void> {
  return globalService.upsertDocument(upsert);
}

export function knowledgeFailDocument(documentId: string, documentHash: string, error: string): Promise<void> {
  return globalService.failDocument(documentId, documentHash, error);
}

export function knowledgeLibraries(): Promise<Library[]> {
  return globalService.libraries();
}

export function knowledgeDocuments(libraryId: string): Promise<DocumentSummary[]> {
  return globalService.documents(libraryId);
}
