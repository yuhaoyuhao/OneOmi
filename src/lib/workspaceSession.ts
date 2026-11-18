import { api } from "./api";
import type { ReadingKind, ReadingRecord } from "./readingProgress";
import { isLeftPaneTab, isRightPaneTab, type LeftPaneTab, type RightPaneTab } from "./workspaceLayout";

/** The durable state used to reopen the user's last reading workspace. */
export const WORKSPACE_SESSION_FILE = "workspace-session.json";
export const WORKSPACE_SESSION_VERSION = 1 as const;
export const WORKSPACE_SESSION_DEBOUNCE_MS = 500;
export const WORKSPACE_SESSION_MAX_TABS = 50;

export interface WorkspaceTab {
  /** Absolute local path. The file is validated again before reopening. */
  path: string;
  /** Optional display metadata; the path remains the identity. */
  title?: string;
  /** Last visible page for paged viewers. */
  page?: number;
  pageCount?: number;
  /** Optional copy of the existing reading-progress entry for this tab. */
  reading?: ReadingRecord;
}

export interface WorkspaceLayout {
  sidebarVisible: boolean;
  sidebarWidth: number;
  chatWidth: number;
  readingAiWidth: number;
  focusMode: boolean;
  showReaderNotes: boolean;
  readerPanelOpen: boolean;
  /** 三栏布局（2.0 H5）。旧文件没有这三项；缺失时右栏按 showReaderNotes 推断。 */
  rightPaneOpen?: boolean;
  rightPaneTab?: RightPaneTab;
  leftPaneTab?: LeftPaneTab;
}

export interface WorkspaceSession {
  version: typeof WORKSPACE_SESSION_VERSION;
  tabs: WorkspaceTab[];
  activePath: string | null;
  layout: WorkspaceLayout;
  /** Last successful write. */
  savedAt: number;
}

export interface WorkspaceSessionPatch {
  tabs?: WorkspaceTab[];
  activePath?: string | null;
  layout?: Partial<WorkspaceLayout>;
}

export interface WorkspaceSessionTransport {
  readAppData: (name: string) => Promise<{
    name?: string;
    content: string | null;
    fingerprint?: string;
    exists: boolean;
  }>;
  writeAppData: (
    name: string,
    content: string,
    expectedFingerprint?: string | null,
  ) => Promise<{ fingerprint?: string }>;
}

export interface WorkspaceSessionLoad {
  session: WorkspaceSession;
  /** A read or parse error is reported without replacing the on-disk file. */
  error: string | null;
  /** False means a save must be refused until the caller explicitly resets. */
  writable: boolean;
  /** True for a transport failure that can be retried during this run. */
  retryable: boolean;
}

export interface WorkspaceSessionStore {
  load: () => Promise<WorkspaceSessionLoad>;
  save: (patch: WorkspaceSessionPatch) => Promise<void>;
  flush: () => Promise<void>;
  reset: () => Promise<void>;
  snapshot: () => WorkspaceSession;
  readonly error: string | null;
  readonly writable: boolean;
}

export const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayout = {
  sidebarVisible: true,
  sidebarWidth: 230,
  chatWidth: 360,
  readingAiWidth: 440,
  focusMode: false,
  showReaderNotes: false,
  readerPanelOpen: false,
};

export function emptyWorkspaceSession(): WorkspaceSession {
  return {
    version: WORKSPACE_SESSION_VERSION,
    tabs: [],
    activePath: null,
    layout: { ...DEFAULT_WORKSPACE_LAYOUT },
    savedAt: 0,
  };
}

function describe(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? "未知错误");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function finite(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return Math.min(max, Math.max(min, Math.round(finite(value, fallback))));
}

function normalizeTab(value: unknown): WorkspaceTab | null {
  if (!isObject(value) || typeof value.path !== "string" || !value.path.trim()) return null;
  const path = value.path.trim();
  const title = typeof value.title === "string" && value.title.trim() ? value.title.trim() : undefined;
  const page = Number.isFinite(Number(value.page)) && Number(value.page) > 0
    ? Math.floor(Number(value.page))
    : undefined;
  const pageCount = Number.isFinite(Number(value.pageCount)) && Number(value.pageCount) > 0
    ? Math.floor(Number(value.pageCount))
    : undefined;
  const reading = normalizeReading(value.reading, path);
  return {
    path,
    ...(title ? { title } : {}),
    ...(page === undefined ? {} : { page }),
    ...(pageCount === undefined ? {} : { pageCount }),
    ...(reading ? { reading } : {}),
  };
}

function normalizeReading(value: unknown, path: string): ReadingRecord | undefined {
  if (!isObject(value)) return undefined;
  const progress = Number(value.progress);
  const at = Number(value.at);
  if (!Number.isFinite(progress) || !Number.isFinite(at)) return undefined;
  const kinds: ReadingKind[] = ["markdown", "pdf", "text", "document", "other"];
  const kind = kinds.includes(value.kind as ReadingKind) ? value.kind as ReadingKind : "other";
  const title = typeof value.title === "string" && value.title.trim()
    ? value.title.trim()
    : path.split(/[\\/]/).pop() || path;
  const page = Number.isFinite(Number(value.page)) && Number(value.page) > 0
    ? Math.floor(Number(value.page))
    : undefined;
  const pageCount = Number.isFinite(Number(value.pageCount)) && Number(value.pageCount) > 0
    ? Math.floor(Number(value.pageCount))
    : undefined;
  const anchorOffset = Number.isFinite(Number(value.anchorOffset))
    ? Math.min(1, Math.max(0, Number(value.anchorOffset)))
    : undefined;
  const anchorText = typeof value.anchorText === "string" && value.anchorText.trim()
    ? value.anchorText.trim().slice(0, 160)
    : undefined;
  return {
    path,
    title,
    kind,
    progress: Math.min(1, Math.max(0, progress)),
    ...(page === undefined ? {} : { page }),
    ...(pageCount === undefined ? {} : { pageCount }),
    ...(anchorText ? { anchorText } : {}),
    ...(anchorOffset === undefined ? {} : { anchorOffset }),
    at,
  };
}

export function normalizeWorkspaceLayout(value: unknown): WorkspaceLayout {
  const source = isObject(value) ? value : {};
  return {
    sidebarVisible: typeof source.sidebarVisible === "boolean"
      ? source.sidebarVisible
      : DEFAULT_WORKSPACE_LAYOUT.sidebarVisible,
    sidebarWidth: clamp(source.sidebarWidth, 180, 380, DEFAULT_WORKSPACE_LAYOUT.sidebarWidth),
    chatWidth: clamp(source.chatWidth, 280, 620, DEFAULT_WORKSPACE_LAYOUT.chatWidth),
    readingAiWidth: clamp(source.readingAiWidth, 320, 760, DEFAULT_WORKSPACE_LAYOUT.readingAiWidth),
    focusMode: source.focusMode === true,
    showReaderNotes: source.showReaderNotes === true,
    readerPanelOpen: source.readerPanelOpen === true,
    ...(typeof source.rightPaneOpen === "boolean" ? { rightPaneOpen: source.rightPaneOpen } : {}),
    ...(isRightPaneTab(source.rightPaneTab) ? { rightPaneTab: source.rightPaneTab } : {}),
    ...(isLeftPaneTab(source.leftPaneTab) ? { leftPaneTab: source.leftPaneTab } : {}),
  };
}

function normalizeTabs(value: unknown): WorkspaceTab[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: WorkspaceTab[] = [];
  for (const item of value) {
    const tab = normalizeTab(item);
    if (!tab || seen.has(tab.path)) continue;
    seen.add(tab.path);
    result.push(tab);
    if (result.length >= WORKSPACE_SESSION_MAX_TABS) break;
  }
  return result;
}

function assertPersistedTabs(value: unknown): void {
  if (!Array.isArray(value)) throw new Error(`${WORKSPACE_SESSION_FILE} 的 tabs 必须是数组；为避免覆盖已有工作现场，已停止写入。`);
  for (const item of value) {
    if (!normalizeTab(item)) {
      throw new Error(`${WORKSPACE_SESSION_FILE} 含有无效标签；为避免覆盖已有工作现场，已停止写入。`);
    }
  }
}

/**
 * Parse a saved session. Invalid persisted data throws deliberately: callers
 * must see the error and the store will refuse to overwrite the original file.
 */
export function parseWorkspaceSession(raw: string | null | undefined): WorkspaceSession {
  if (raw === null || raw === undefined) return emptyWorkspaceSession();
  if (!raw.trim()) throw new Error(`${WORKSPACE_SESSION_FILE} 存在但内容为空；为避免覆盖已有工作现场，已停止写入。`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${WORKSPACE_SESSION_FILE} 不是有效 JSON：${describe(error)}`);
  }
  if (!isObject(parsed) || parsed.version !== WORKSPACE_SESSION_VERSION) {
    throw new Error(`${WORKSPACE_SESSION_FILE} 版本不受支持；为避免覆盖已有工作现场，已停止写入。`);
  }
  assertPersistedTabs(parsed.tabs);
  const tabs = normalizeTabs(parsed.tabs);
  const requestedActive = typeof parsed.activePath === "string" && parsed.activePath.trim()
    ? parsed.activePath.trim()
    : null;
  const activePath = parsed.activePath === null
    ? null
    : requestedActive && tabs.some((tab) => tab.path === requestedActive)
      ? requestedActive
      : tabs[0]?.path ?? null;
  const savedAt = Math.max(0, finite(parsed.savedAt, 0));
  return {
    version: WORKSPACE_SESSION_VERSION,
    tabs,
    activePath,
    layout: normalizeWorkspaceLayout(parsed.layout),
    savedAt,
  };
}

function applyPatch(current: WorkspaceSession, patch: WorkspaceSessionPatch): WorkspaceSession {
  const tabs = patch.tabs === undefined ? current.tabs : normalizeTabs(patch.tabs);
  const requestedActive = patch.activePath === undefined ? current.activePath : patch.activePath;
  const activePath = requestedActive === null
    ? null
    : typeof requestedActive === "string" && tabs.some((tab) => tab.path === requestedActive)
      ? requestedActive
      : tabs[0]?.path ?? null;
  return {
    ...current,
    tabs,
    activePath,
    layout: patch.layout === undefined
      ? current.layout
      : normalizeWorkspaceLayout({ ...current.layout, ...patch.layout }),
  };
}

/**
 * Drop tabs that no longer exist. This is intentionally a separate operation
 * from parsing: probing paths is I/O and must never happen while reading the
 * app-data file. The original saved session is left unchanged.
 */
export async function filterExistingWorkspaceTabs(
  session: WorkspaceSession,
  exists: (path: string) => Promise<boolean> | boolean,
): Promise<WorkspaceSession> {
  const tabs: WorkspaceTab[] = [];
  for (const tab of session.tabs) {
    try {
      if (await exists(tab.path)) tabs.push(tab);
    } catch {
      // A path that cannot be checked is unsafe to reopen automatically.
    }
  }
  const activePath = session.activePath === null
    ? null
    : tabs.some((tab) => tab.path === session.activePath)
      ? session.activePath
      : tabs[0]?.path ?? null;
  return { ...session, tabs, activePath };
}

export function createWorkspaceSessionStore(
  transport: WorkspaceSessionTransport = api,
  debounceMs = WORKSPACE_SESSION_DEBOUNCE_MS,
  onError?: (message: string) => void,
): WorkspaceSessionStore {
  let current = emptyWorkspaceSession();
  let loaded = false;
  let canWrite = false;
  let currentError: string | null = null;
  let retryable = false;
  let fingerprint: string | null = null;
  let loadPromise: Promise<WorkspaceSessionLoad> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: WorkspaceSession | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  const reportError = (error: unknown): string => {
    const message = describe(error);
    currentError = message;
    try { onError?.(message); } catch { /* UI notification must not break persistence. */ }
    return message;
  };

  const load = async (): Promise<WorkspaceSessionLoad> => {
    if (loaded) return { session: current, error: currentError, writable: canWrite, retryable };
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        const result = await transport.readAppData(WORKSPACE_SESSION_FILE);
        if (result.exists && !result.fingerprint) {
          throw new Error(`${WORKSPACE_SESSION_FILE} 缺少文件指纹；为避免并发覆盖，已停止写入。`);
        }
        current = parseWorkspaceSession(result.exists ? result.content : null);
        fingerprint = result.fingerprint ?? null;
        loaded = true;
        canWrite = true;
        currentError = null;
        retryable = false;
      } catch (error) {
        const message = reportError(error);
        retryable = !loaded;
        // Keep the in-memory default only as a display fallback. It is marked
        // unwritable, so a failed read can never be followed by an empty write.
        canWrite = false;
        if (
          message.includes("版本不受支持")
          || message.includes("不是有效 JSON")
          || message.includes("存在但内容为空")
          || message.includes("tabs 必须是数组")
          || message.includes("无效标签")
          || message.includes("缺少文件指纹")
        ) {
          loaded = true;
          retryable = false;
        }
      } finally {
        loadPromise = null;
      }
      return { session: current, error: currentError, writable: canWrite, retryable };
    })();
    return loadPromise;
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void flush().catch(() => undefined); }, Math.max(0, debounceMs));
  };

  const save = async (patch: WorkspaceSessionPatch): Promise<void> => {
    const result = await load();
    if (!result.writable) throw new Error(result.error ?? `${WORKSPACE_SESSION_FILE} 不可写`);
    current = applyPatch(current, patch);
    pending = { ...current, tabs: current.tabs.map((tab) => ({ ...tab })), layout: { ...current.layout } };
    schedule();
  };

  const flush = async (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const next = pending;
    if (!next) return writeChain;
    pending = null;
    writeChain = writeChain.catch(() => undefined).then(async () => {
      try {
        const result = await transport.writeAppData(
          WORKSPACE_SESSION_FILE,
          JSON.stringify({ ...next, savedAt: Date.now() }, null, 2),
          fingerprint,
        );
        fingerprint = result.fingerprint ?? fingerprint;
        if (!pending) current = { ...current, savedAt: Date.now() };
        currentError = null;
      } catch (error) {
        reportError(error);
        // Preserve the desired state for an explicit retry. Do not silently
        // discard a layout or tab update after a CAS/write failure.
        pending = pending ?? next;
        throw error;
      }
    });
    return writeChain;
  };

  const reset = async (): Promise<void> => {
    const result = await load();
    if (!result.writable) throw new Error(result.error ?? `${WORKSPACE_SESSION_FILE} 不可写`);
    current = emptyWorkspaceSession();
    pending = current;
    await flush();
  };

  return {
    load,
    save,
    flush,
    reset,
    snapshot: () => ({ ...current, tabs: current.tabs.map((tab) => ({ ...tab })), layout: { ...current.layout } }),
    get error() { return currentError; },
    get writable() { return canWrite; },
  };
}

