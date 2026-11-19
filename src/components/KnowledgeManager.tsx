import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog, open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import type {
  DocumentStatus,
  DocumentSummary,
  Library,
  LibraryPreview,
  SourceKind,
} from "../lib/knowledgeTypes";
import {
  knowledgeCurrentDocument,
  knowledgePause,
  knowledgeRefresh,
  knowledgeResume,
  knowledgeStart,
  knowledgeSubscribe,
  knowledgeStatus,
  type KnowledgeQueueStatus,
} from "../lib/knowledgeService";
import "./knowledge.css";

export interface KnowledgeManagerProps {
  onClose: () => void;
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message.replace(/^Error:\s*/i, "");
  return String(error ?? "未知错误").replace(/^Error:\s*/i, "");
}

function basename(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

function parseExclusions(input: string): string[] {
  return input.split(/\r?\n|,/u).map((item) => item.trim()).filter(Boolean);
}

function formatStatus(status: DocumentStatus): { label: string; tone: "ready" | "working" | "warning" | "danger" | "muted" } {
  switch (status.kind) {
    case "pending": return { label: "待提取", tone: "working" };
    case "extracting": return { label: status.totalSegments === null ? "提取中" : `提取中 ${status.completedSegments}/${status.totalSegments}`, tone: "working" };
    case "ready": return { label: "已就绪", tone: "ready" };
    case "partial": return { label: `部分完成 · ${status.detail}`, tone: "warning" };
    case "failed": return { label: `失败 · ${status.error}`, tone: "danger" };
    case "unsupported": return { label: status.reason === "format" ? "格式暂不支持" : "文件不可读", tone: "muted" };
    default: {
      const exhaustive: never = status;
      return { label: String(exhaustive), tone: "muted" };
    }
  }
}

function formatScan(library: Library): string {
  const counts = library.scan.counts;
  return `${counts.processedFiles}/${counts.supportedFiles} 个支持文件已处理${counts.failedFiles > 0 ? `，${counts.failedFiles} 个失败` : ""}`;
}

/** 已处理文件占支持文件的百分比，0–100；没有支持的文件时为 0。 */
export function scanPercent(library: Library): number {
  const { processedFiles, supportedFiles } = library.scan.counts;
  if (supportedFiles <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((processedFiles / supportedFiles) * 100)));
}

function scanLabel(library: Library): string {
  switch (library.scan.kind) {
    case "idle": return "未开始";
    case "scanning": return "扫描中";
    case "paused": return library.scan.reason === "limit" ? "因范围限制暂停" : "已暂停";
    case "ready": return "范围已扫描";
    case "failed": return "扫描失败";
    default: {
      const exhaustive: never = library.scan;
      return String(exhaustive);
    }
  }
}

function sourceKindFromInput(value: string): SourceKind {
  if (value === "original" || value === "personalNote" || value === "aiGenerated" || value === "unlabeled") return value;
  return "unlabeled";
}

export function KnowledgeManager({ onClose }: KnowledgeManagerProps) {
  // 知识库是整页：进来时聚焦页面，Esc（焦点在页面里时）回到文件页。
  const pageRef = useRef<HTMLElement>(null);
  useEffect(() => { pageRef.current?.focus({ preventScroll: true }); }, []);
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [documents, setDocuments] = useState<Record<string, DocumentSummary[]>>({});
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const [preview, setPreview] = useState<LibraryPreview | null>(null);
  const [root, setRoot] = useState("");
  const [name, setName] = useState("");
  const [exclusions, setExclusions] = useState("");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [queue, setQueue] = useState<KnowledgeQueueStatus>(knowledgeStatus);
  const refreshRevisionRef = useRef(0);
  const mountedRef = useRef(true);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async ({ showLoading = true }: { showLoading?: boolean } = {}) => {
    const revision = ++refreshRevisionRef.current;
    if (showLoading) setLoading(true);
    setError(null);
    try {
      const nextLibraries = await api.knowledgeLibraries();
      const nextDocuments = await Promise.all(nextLibraries.map(async (library) => [library.id, await api.knowledgeDocuments(library.id)] as const));
      if (!mountedRef.current || revision !== refreshRevisionRef.current) return;
      setLibraries(nextLibraries);
      setDocuments(Object.fromEntries(nextDocuments));
      setSelectedLibraryId((current) => current && nextLibraries.some((item) => item.id === current) ? current : nextLibraries[0]?.id ?? null);
    } catch (reason) {
      if (mountedRef.current && revision === refreshRevisionRef.current) setError(`读取知识库失败：${errorMessage(reason)}`);
    } finally {
      // A quiet refresh can supersede the initial one; whichever finishes last ends loading.
      if (mountedRef.current && revision === refreshRevisionRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    knowledgeStart();
    void refresh();
    const scheduleRefresh = () => {
      if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void refresh({ showLoading: false });
      }, 350);
    };
    const unsubscribe = knowledgeSubscribe((next) => {
      if (!mountedRef.current) return;
      setQueue(next);
      scheduleRefresh();
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [refresh]);

  const selectedLibrary = useMemo(() => libraries.find((library) => library.id === selectedLibraryId) ?? null, [libraries, selectedLibraryId]);
  const selectedDocuments = selectedLibrary ? documents[selectedLibrary.id] ?? [] : [];
  const allDocuments = useMemo(() => Object.values(documents).flat(), [documents]);
  const queuePaused = queue.state === "paused";

  const selectDirectory = useCallback(async () => {
    setError(null);
    try {
      const selected = await openDialog({ directory: true, multiple: false, title: "选择长期知识库目录" });
      if (typeof selected !== "string" || selected.length === 0) return;
      setRoot(selected);
      setName(basename(selected));
      setExclusions("");
      setPreview(null);
      setWorking(true);
      const nextPreview = await api.knowledgePreviewLibrary(selected, []);
      setPreview(nextPreview);
    } catch (reason) {
      setError(`预览目录失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, []);

  const refreshPreview = useCallback(async () => {
    if (!root.trim()) return;
    setWorking(true);
    setError(null);
    try {
      setPreview(await api.knowledgePreviewLibrary(root.trim(), parseExclusions(exclusions)));
    } catch (reason) {
      setError(`更新范围预览失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, [exclusions, root]);

  const addLibrary = useCallback(async () => {
    if (!preview || !root.trim() || !name.trim()) return;
    setWorking(true);
    setError(null);
    setStatus(null);
    try {
      const added = await api.knowledgeAddLibrary(root.trim(), name.trim(), parseExclusions(exclusions));
      setStatus(`已加入“${added.name}”，本机将按队列提取支持文件。`);
      setPreview(null);
      setRoot("");
      setName("");
      setExclusions("");
      knowledgeStart();
      await refresh();
    } catch (reason) {
      setError(`加入知识库失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, [exclusions, name, preview, refresh, root]);

  const toggleLibrary = useCallback(async (library: Library) => {
    setWorking(true);
    setError(null);
    try {
      const nextPaused = !library.paused;
      await api.knowledgeSetLibrary(library.id, nextPaused, library.exclusions);
      if (!nextPaused) {
        await api.knowledgeSyncLibrary(library.id);
        knowledgeStart();
      }
      await knowledgeRefresh();
      await refresh();
    } catch (reason) {
      setError(`更新知识库状态失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, [refresh]);

  const syncLibrary = useCallback(async (library: Library) => {
    setWorking(true);
    setError(null);
    setStatus(null);
    try {
      await api.knowledgeSyncLibrary(library.id);
      knowledgeStart();
      await knowledgeRefresh();
      setStatus(`已重新扫描“${library.name}”，队列会继续处理新增或变化的文件。`);
      await refresh();
    } catch (reason) {
      setError(`重新扫描失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, [refresh]);

  const removeLibrary = useCallback(async (library: Library) => {
    if (!(await confirmDialog(`确定移除知识库“${library.name}”吗？已有检查历史会保留，但之后不会再从这个目录检索。`, { title: "移除知识库", kind: "warning" }))) return;
    setWorking(true);
    setError(null);
    try {
      await api.knowledgeRemoveLibrary(library.id);
      await knowledgeRefresh();
      setStatus(`已移除“${library.name}”。`);
      await refresh();
    } catch (reason) {
      setError(`移除知识库失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, [refresh]);

  const retryDocument = useCallback((document: DocumentSummary) => {
    knowledgeCurrentDocument(document.path);
    knowledgeStart();
    setStatus(`已将“${document.name}”排到队首。`);
  }, []);

  const changeSourceKind = useCallback(async (document: DocumentSummary, value: SourceKind) => {
    setWorking(true);
    setError(null);
    try {
      await api.knowledgeSetDocumentSourceKind(document.id, value);
      await refresh();
    } catch (reason) {
      setError(`保存来源类型失败：${errorMessage(reason)}`);
    } finally {
      setWorking(false);
    }
  }, []);

  const handleQueueToggle = useCallback(() => {
    if (queuePaused) knowledgeResume(); else knowledgePause();
  }, [queuePaused]);

  return (
    <div className="omi-knowledge-backdrop" role="presentation">
      <section ref={pageRef} className="omi-knowledge-dialog" role="region" aria-label="本地知识库" tabIndex={-1} onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
        <header className="omi-knowledge-header">
          <div>
            <p className="omi-knowledge-kicker">LOCAL KNOWLEDGE</p>
            <h1>本地知识库</h1>
            <p>选择目录后，正文只在本机提取和检索；点击检查时才发送必要证据。</p>
          </div>
        </header>

        {error && <div className="omi-knowledge-error" role="alert">{error}</div>}
        {status && <div className="omi-knowledge-status" role="status">{status}</div>}

        <main className="omi-knowledge-content">
          <section className="omi-knowledge-add">
            <div className="omi-knowledge-section-heading"><div><h2>加入目录</h2><p>先选一个长期资料目录。OneOmi 会列出将纳入的文件，确认后只在本机提取。</p></div><button type="button" className="omi-knowledge-primary" onClick={() => void selectDirectory()} disabled={working}>{root ? "重新选择目录" : "选择目录"}</button></div>
            <div className="omi-knowledge-flow" aria-label="知识库添加步骤">
              <span className={root ? "is-done" : "is-current"}>1 选择目录</span>
              <span className={preview ? "is-current" : ""}>2 核对范围</span>
              <span>3 后台提取</span>
            </div>
            {root && <div className="omi-knowledge-root"><span title={root}>{root}</span><label>名称<input value={name} onChange={(event) => setName(event.target.value)} disabled={working} /></label></div>}
            {root && <details className="omi-knowledge-advanced"><summary>高级：排除项</summary><label className="omi-knowledge-exclusions">每行一个相对路径或模式<textarea value={exclusions} onChange={(event) => { setExclusions(event.target.value); setPreview(null); }} disabled={working} rows={2} placeholder="例如：archive/\n*.tmp" /><button type="button" className="tool-btn" onClick={() => void refreshPreview()} disabled={working}>更新范围预览</button></label></details>}
            {preview && <div className="omi-knowledge-preview">
              <div className="omi-knowledge-preview-head"><span>{preview.entries.filter((entry) => entry.included).length} 个文件将纳入</span><span className={preview.limits.truncated ? "is-warning" : ""}>{preview.limits.truncated ? `范围已截断：${preview.limits.reasons.join("、")}` : "范围完整"}</span></div>
              <details className="omi-knowledge-preview-details"><summary>查看文件范围</summary><div className="omi-knowledge-preview-list">{preview.entries.slice(0, 120).map((entry) => <div className={`omi-knowledge-preview-row${entry.included ? "" : " is-excluded"}`} key={entry.relativePath}><span>{entry.included ? "✓" : "–"}</span><span title={entry.relativePath}>{entry.relativePath}</span><small>{entry.format === "unsupported" ? "暂不支持" : entry.reason ?? entry.format}</small></div>)}</div>
              {preview.entries.length > 120 && <p className="omi-knowledge-note">还有 {preview.entries.length - 120} 个文件未展开；实际范围以本次预览的限制报告为准。</p>}</details>
              <button type="button" className="omi-knowledge-primary" onClick={() => void addLibrary()} disabled={working || preview.entries.every((entry) => !entry.included)}>确认加入并开始提取</button>
            </div>}
          </section>

          <section className="omi-knowledge-libraries">
            <div className="omi-knowledge-section-heading"><div><h2>已加入的知识库</h2><p>{libraries.length === 0 ? "还没有长期知识库。" : "暂停只影响后台队列；已有检查历史会保留。"}</p></div><div className="omi-knowledge-queue"><span className={`omi-knowledge-dot ${queue.state === "running" ? "is-running" : queue.state === "paused" ? "is-paused" : ""}`} />{queue.currentPath ? `正在处理：${basename(queue.currentPath)}` : queue.state === "paused" ? "队列已暂停" : "队列空闲"}<button type="button" className="tool-btn" onClick={handleQueueToggle} disabled={working || queue.state === "stopped"}>{queuePaused ? "恢复队列" : "暂停队列"}</button></div></div>
            <div className="omi-knowledge-library-list">
              {loading ? <div className="omi-knowledge-empty">正在读取知识库…</div> : libraries.length === 0 ? <div className="omi-knowledge-empty">选择一个目录开始建立你的本地资料范围。</div> : libraries.map((library) => <article className={`omi-knowledge-library${selectedLibraryId === library.id ? " is-selected" : ""}`} key={library.id}>
                <button type="button" className="omi-knowledge-library-head" onClick={() => setSelectedLibraryId(library.id)}><span className="omi-knowledge-library-name" title={library.root}>{library.name}</span><span className={`omi-knowledge-scan is-${library.scan.kind}`}>{scanLabel(library)}</span></button>
                <p className="omi-knowledge-library-root" title={library.root}>{library.root}</p>
                <div className={`omi-knowledge-progress is-${library.scan.kind}`} role="progressbar" aria-label={`${library.name} 处理进度`} aria-valuemin={0} aria-valuemax={library.scan.counts.supportedFiles} aria-valuenow={library.scan.counts.processedFiles}><span style={{ width: `${scanPercent(library)}%` }} /></div>
                <p className="omi-knowledge-library-count">{formatScan(library)}{library.limits.truncated ? " · 范围有截断" : ""}</p>
                {selectedLibraryId === library.id && <div className="omi-knowledge-library-actions"><button type="button" className="tool-btn" onClick={() => void toggleLibrary(library)} disabled={working}>{library.paused ? "恢复索引" : "暂停索引"}</button><button type="button" className="tool-btn" onClick={() => void syncLibrary(library)} disabled={working}>重新扫描</button><button type="button" className="tool-btn danger" onClick={() => void removeLibrary(library)} disabled={working}>移除</button></div>}
              </article>)}
            </div>
          </section>

          {selectedLibrary && <section className="omi-knowledge-documents"><div className="omi-knowledge-section-heading"><div><h2>{selectedLibrary.name} · 文档状态</h2><p>普通导入文件默认标记为“未标注”，不会从文件名推断出处。</p></div><span className="omi-knowledge-count">{selectedDocuments.length} 个文件</span></div><div className="omi-knowledge-document-list">
            {selectedDocuments.length === 0 ? <div className="omi-knowledge-empty">还没有文档状态记录。加入目录后，处理进度会出现在这里。</div> : selectedDocuments.map((document) => { const current = document.sourceKind; const state = formatStatus(document.status); return <article className="omi-knowledge-document" key={document.id}><div className="omi-knowledge-document-main"><strong title={document.path}>{document.name}</strong><small title={document.path}>{document.path}</small></div><span className={`omi-knowledge-document-status is-${state.tone}`} title={state.label}>{state.label}</span><details className="omi-knowledge-document-more"><summary>来源</summary><select aria-label={`${document.name} 来源类型`} value={current} onChange={(event) => void changeSourceKind(document, sourceKindFromInput(event.target.value))} disabled={working}><option value="unlabeled">未标注</option><option value="original">原始资料</option><option value="personalNote">个人笔记</option><option value="aiGenerated">AI 生成</option></select></details>{(document.status.kind === "failed" || document.status.kind === "partial") && <button type="button" className="tool-btn" onClick={() => retryDocument(document)} disabled={working}>重试</button>}</article>; })}
          </div></section>}
        </main>
        <footer className="omi-knowledge-footer"><span>{allDocuments.length} 个已登记文档 · 每个知识库的暂停意图会随应用保存</span><button type="button" className="tool-btn" onClick={onClose}>回到文件</button></footer>
      </section>
    </div>
  );
}

export default KnowledgeManager;
