/**
 * 上次阅读进度。
 *
 * 存的是"读到哪了"，不是一个可以回退的编辑位置 —— 记错了删一条就好，
 * 但错记会让用户跳到奇怪的地方，所以规则宁可保守：
 * 🔴 只记可复现的比例（0~1），不记像素值。不同窗口尺寸、字号设置下
 *    像素位置不可比，比例才可复现。
 * 🔴 写盘必须串行。TextEditor 与 PdfViewer 可能同时在写这一个文件，
 *    两边各自"读全量 → 改一条 → 写全量"会互相覆盖，丢掉对方的记录。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { basename } from "./paths";

export type ReadingKind = "markdown" | "pdf" | "text" | "document" | "other";

/**
 * 🔴 扩展名知识只在这里定义一处。曾经散落在 TextEditor 的
 *    ["md","markdown","mdown","mkdn"]、这里的 kindOfExtension、和 App 的
 *    isPdfExtension 三处，导致 .mdown 被判成 other、侧边栏图标显示成「≡」
 *    而不是「M↓」。TextEditor 的 MARKDOWN_EXTENSIONS 与此保持一致。
 */
export const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkdn", "mdx"]);

export function isMarkdownPath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return MARKDOWN_EXTENSIONS.has(ext);
}

export function isPdfPath(path: string): boolean {
  return path.split(".").pop()?.toLowerCase() === "pdf";
}

/** 从路径取文件名，列表展示与进度记录共用。 */
export function fileNameOf(path: string): string {
  return basename(path) || path;
}

export interface ReadingRecord {
  path: string;
  /** 文件名，只用于列表展示；完整路径已有 path */
  title: string;
  kind: ReadingKind;
  /** 0~1，按可滚动范围算 */
  progress: number;
  /** PDF 记页码，比比例更准；MD 不需要 */
  page?: number;
  pageCount?: number;
  /**
   * 可复现的段落锚点：块首文字 + 块内偏移（0~1）。
   * 比例在字号/栏宽变化后会漂，锚点让「上次读到哪一段」仍然对得上。
   */
  anchorText?: string;
  anchorOffset?: number;
  /** 最后阅读时间（毫秒），列表按它倒序 */
  at: number;
}

export const PROGRESS_FILE = "reading-progress.json";
export const PROGRESS_LIMIT = 20;
/** 滚动是高频事件，这个间隔内只记一次，兼顾准确与不刷盘 */
export const PROGRESS_DEBOUNCE_MS = 800;
/** 低于这个比例不入库：刚打开划两下就退出，不值得占一条记录 */
export const PROGRESS_MIN = 0.02;

export interface Store {
  records: ReadingRecord[];
}

const EMPTY: Store = { records: [] };

/** title 可以缺（下面会用文件名补上），所以这里不要求它存在。 */
function isRecord(value: unknown): value is ReadingRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<ReadingRecord>;
  return (
    typeof r.path === "string" &&
    r.path.length > 0 &&
    typeof r.progress === "number" &&
    Number.isFinite(r.progress) &&
    typeof r.at === "number" &&
    Number.isFinite(r.at)
  );
}

/** 文件被手改坏时只保留结构合法的条目，而不是整份丢弃。导出供测试直接校验。 */
export function parseStore(content: string | null): Store {
  if (!content) return EMPTY;
  const raw = JSON.parse(content) as unknown;
  const list = Array.isArray(raw) ? raw : (raw as Partial<Store>)?.records;
  if (!Array.isArray(list)) return EMPTY;
  // 🔴 同一个 path 出现多次时保留**较新**（at 更大）的那条。手写文件很容易
  //    重复 append，先遇到的未必是新的 —— 早先的实现按输入顺序去重，
  //    会把最新进度换成旧进度，而旧进度会被当成「上次读到哪」。
  const byPath = new Map<string, ReadingRecord>();
  for (const item of list) {
    if (!isRecord(item)) continue;
    const existing = byPath.get(item.path);
    if (existing && existing.at >= item.at) continue;
    byPath.set(item.path, {
      path: item.path,
      title: item.title || fileNameOf(item.path),
      kind: (item.kind ?? "other") as ReadingKind,
      progress: Math.min(1, Math.max(0, item.progress)),
      ...(typeof item.page === "number" ? { page: item.page } : {}),
      ...(typeof item.pageCount === "number" ? { pageCount: item.pageCount } : {}),
      ...(typeof item.anchorText === "string" && item.anchorText.trim()
        ? { anchorText: item.anchorText.trim().slice(0, 160) }
        : {}),
      ...(typeof item.anchorOffset === "number" && Number.isFinite(item.anchorOffset)
        ? { anchorOffset: Math.min(1, Math.max(0, item.anchorOffset)) }
        : {}),
      at: item.at,
    });
  }
  return {
    records: [...byPath.values()].sort((a, b) => b.at - a.at).slice(0, PROGRESS_LIMIT),
  };
}

/** 存盘按时间倒序、超出上限就淘汰最旧的。导出供测试直接校验。 */
export function upsert(store: Store, record: ReadingRecord): Store {
  const records = store.records.filter((item) => item.path !== record.path);
  records.unshift(record);
  return { records: records.sort((a, b) => b.at - a.at).slice(0, PROGRESS_LIMIT) };
}

/** Seed only the reopened tab's saved position; never replace a newer reading record. */
export async function restoreWorkspaceReading(record: ReadingRecord): Promise<void> {
  const stored = await load();
  if (isLoadFailed()) throw new Error(loadError ?? "读取阅读记录失败");
  const validated = parseStore(JSON.stringify({ records: [record] })).records[0];
  if (!validated) return;
  const existing = stored.records.find(item => item.path === validated.path);
  if (existing && existing.at >= validated.at) return;
  cache = upsert(stored, validated);
  emit();
}

/* ── 模块级单例状态 ──────────────────────────────────────────────
 * 应用里 TextEditor 与 PdfViewer 各自持有这个 hook 的实例，它们写的是
 * 同一个文件。权威副本与写队列放在模块级，两个实例才不会各写各的、
 * 互相把对方的记录冲掉。 */

let cache: Store | null = null;
let writeChain: Promise<unknown> = Promise.resolve();
let loadPromise: Promise<Store> | null = null;
let lastRetryAt = Number.NEGATIVE_INFINITY;
const READ_RETRY_BACKOFF_MS = 5_000;
const listeners = new Set<(records: ReadingRecord[]) => void>();
const errorListeners = new Set<(error: string | null) => void>();
const flushers = new Set<() => void>();

export async function flushReadingProgress(): Promise<ReadingRecord[]> {
  await load();
  for (const flush of flushers) flush();
  await writeChain;
  return cache?.records ?? [];
}

/** 通知所有 hook 实例。TextEditor 记一条进度，侧边栏的列表要立刻跟上。 */
function emit(): void {
  const records = cache?.records ?? [];
  for (const listener of listeners) listener(records);
}

function emitError(error: string | null): void {
  for (const listener of errorListeners) listener(error);
}

function reportError(error: unknown): void {
  loadError = describe(error);
  emitError(loadError);
}

function enqueueWrite(next: Store): Promise<unknown> {
  cache = next;
  emit();
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => api.writeAppData(PROGRESS_FILE, JSON.stringify(next, null, 2)))
    .then(() => {
      loadError = null;
      emitError(null);
    });
  return writeChain;
}

/**
 * 🔴 读失败**不能**当成"没有记录"。
 *    早先的实现 catch 之后把 cache 置成空，于是下一次 record() 就把磁盘上
 *    全部历史覆写成一条 —— 用户既没收到任何提示，旧记录也找不回来了。
 *    现在读失败会置 loadFailed：读不出来就不写，让磁盘上的内容原样留着。
 */
let loadError: string | null = null;

function describe(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "未知错误");
}

async function load(): Promise<Store> {
  if (cache && !isLoadFailed()) return cache;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const result = await api.readAppData(PROGRESS_FILE);
      if (result.exists && (!result.content || result.content.trim() === "")) {
        throw new Error("reading-progress.json 存在但内容为空；为避免覆盖已有阅读记录，已停止写入。请检查或恢复该文件。");
      }
      cache = parseStore(result.exists ? result.content : null);
      loadError = null;
      lastRetryAt = 0;
      emitError(null);
    } catch (error) {
      loadError = describe(error);
      // 🔴 关键：留一个**空但非 null** 的哨兵，让后续 record() 知道读失败过，
      //    从而拒绝写入。绝不能把它当成"真的没有记录"。
      cache = { records: [], failed: true } as Store & { failed?: boolean };
      emitError(loadError);
    }
    emit();
    return cache as Store;
  })().finally(() => {
    // A transient read failure must be retryable during the same run. Keep the
    // failed cache sentinel for write protection, but do not memoize the
    // rejected read forever.
    loadPromise = null;
  });
  return loadPromise;
}

/** 读失败时为 true —— 此时任何写入都必须被拒绝。 */
function isLoadFailed(): boolean {
  return Boolean(cache && (cache as { failed?: boolean }).failed);
}

export interface ProgressInput {
  path: string;
  title: string;
  kind: ReadingKind;
  progress: number;
  page?: number;
  pageCount?: number;
  anchorText?: string;
  anchorOffset?: number;
}

export interface ReadingProgressApi {
  records: ReadingRecord[];
  ready: boolean;
  /** 读取/写入失败时的提示。为 null 表示一切正常。
   *  🔴 存在这个字段不是为了"报错好看"，而是为了让"读不出来"这件事
   *    对用户可见 —— 静默失败会让人以为记录丢了，或更糟：以为记上了。 */
  error: string | null;
  /** 记录阅读位置；内部已做节流，连续调用不会刷盘 */
  record: (input: ProgressInput) => void;
  /** 立刻落盘当前待写的那条（离开文档、切换文档时用） */
  flush: (path: string) => void;
  /** 单条移除（不会动文件本身） */
  remove: (path: string) => void;
  clear: () => void;
}

export function useReadingProgress(): ReadingProgressApi {
  const [records, setRecords] = useState<ReadingRecord[]>(cache?.records ?? []);
  const [ready, setReady] = useState(cache !== null);
  const [error, setError] = useState<string | null>(loadError);
  const pendingRef = useRef<Map<string, ProgressInput>>(new Map());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const flushPending = () => { for (const path of [...pendingRef.current.keys()]) commit(path); };
    flushers.add(flushPending);
    listeners.add(setRecords);
    errorListeners.add(setError);
    void load().then((store) => {
      setRecords(store.records);
      setError(loadError);
      setReady(true);
    });
    return () => {
      flushers.delete(flushPending);
      listeners.delete(setRecords);
      errorListeners.delete(setError);
      // 关闭前把每条待写的都落盘，否则最后一段永远读不到
      for (const path of [...timersRef.current.keys()]) commit(path);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function commit(path: string): void {
    const timer = timersRef.current.get(path);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(path);
    }
    const pending = pendingRef.current.get(path);
    if (!pending) return;
    if (pending.progress < PROGRESS_MIN) {
      pendingRef.current.delete(path);
      return;
    }
    // Do not treat an in-flight read as an empty store. Keep the pending
    // record until the read resolves, then commit against the loaded history.
    if (cache === null) {
      void load().then(() => commit(path));
      return;
    }
    // 🔴 读失败时拒绝写入：否则会用一条记录覆盖掉磁盘上全部历史。
    //    用户会「只是看了会儿文档」，回来发现整个列表没了。
    if (isLoadFailed()) return;
    pendingRef.current.delete(path);
    enqueueWrite(upsert(cache ?? EMPTY, { ...pending, at: Date.now() }))
      .catch((err: unknown) => reportError(err));
  }

  const retryAfterReadFailure = useCallback((force = false): Promise<Store> | null => {
    if (!isLoadFailed()) return null;
    if (loadPromise) return loadPromise;
    if (!force && Date.now() - lastRetryAt < READ_RETRY_BACKOFF_MS) return null;
    lastRetryAt = Date.now();
    return load();
  }, []);

  const record = useCallback((input: ProgressInput) => {
    pendingRef.current.set(input.path, input);
    const existing = timersRef.current.get(input.path);
    if (existing) clearTimeout(existing);
    timersRef.current.set(input.path, setTimeout(() => commit(input.path), PROGRESS_DEBOUNCE_MS));
    const retry = retryAfterReadFailure();
    if (retry) {
      void retry.then(() => {
        if (isLoadFailed()) return;
        for (const path of [...pendingRef.current.keys()]) commit(path);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryAfterReadFailure]);

  const flush = useCallback((path: string) => {
    commit(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const remove = useCallback((path: string) => {
    const timer = timersRef.current.get(path);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(path);
    }
    pendingRef.current.delete(path);
    const writeRemoval = () => {
      if (isLoadFailed()) {
        reportError("读取阅读记录失败，未执行单条删除；请稍后重试删除。");
        return;
      }
      const next: Store = { records: (cache ?? EMPTY).records.filter((item) => item.path !== path) };
      void enqueueWrite(next).catch((err: unknown) => reportError(err));
    };
    if (cache === null) {
      void load().then(writeRemoval);
      return;
    }
    if (isLoadFailed()) {
      // Removing a specific item is an explicit user command. Retry now even
      // when the scroll-driven retry backoff is still active; if it succeeds,
      // complete this deletion without requiring a second click.
      const retry = retryAfterReadFailure(true);
      if (retry) void retry.then(writeRemoval);
      else writeRemoval();
      return;
    }
    writeRemoval();
  }, [retryAfterReadFailure]);

  const clear = useCallback(() => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
    pendingRef.current.clear();
    // Clearing is an explicit user request to delete the whole index, so it is
    // safe to perform even when the previous read failed. If a read is still
    // in flight, wait for it first so the old result cannot race and overwrite
    // the just-cleared list.
    const clearStore = () => void enqueueWrite({ records: [] }).catch((err: unknown) => reportError(err));
    if (loadPromise) {
      void loadPromise.then(clearStore);
      return;
    }
    if (cache === null) {
      void load().then(clearStore);
      return;
    }
    clearStore();
  }, []);

  return { records, ready, error, record, flush, remove, clear };
}

/** 列表里显示的进度；读满时给"已读完"，与"刚好读到最后一行"区分开。 */
export function progressLabel(record: ReadingRecord): string {
  if (record.pageCount && record.page) return `第 ${record.page}/${record.pageCount} 页`;
  const percent = Math.round(record.progress * 100);
  if (percent >= 99) return "已读完";
  if (percent <= 0) return "刚打开";
  return `${percent}%`;
}

export function kindOfExtension(extension: string): ReadingKind {
  const ext = extension.replace(/^\./, "").toLowerCase();
  // 🔴 判断「是不是 Markdown」必须走同一个集合，不能各写一份扩展名列表，
  //    否则 kind 会与 TextEditor 的实际渲染方式不一致（图标、排序都会错）。
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (ext === "pdf") return "pdf";
  if (["txt", "text", "log"].includes(ext)) return "text";
  if (["docx", "pptx", "xlsx", "csv", "tsv", "epub"].includes(ext)) return "document";
  return "other";
}

export function relativeTime(at: number, now = Date.now()): string {
  const diff = Math.max(0, now - at);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return "刚刚";
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
  return new Date(at).toLocaleDateString("zh-CN");
}
