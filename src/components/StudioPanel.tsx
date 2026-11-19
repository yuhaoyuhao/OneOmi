import { confirm as confirmDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readAnnotations } from "../lib/annotations";
import { api } from "../lib/api";
import { knowledgeEnsureDocument } from "../lib/knowledgeService";
import type { Library } from "../lib/knowledgeTypes";
import type { AnswerCitation, AnswerSentence } from "../lib/libraryQa";
import { describeDestination, formatUsage, type ModelSettingsView } from "../lib/modelSettings";
import type { ReadingAiStatus, ReadingSource, ReadingSourceOpenOptions } from "../lib/readingAiTypes";
import {
  coverageText, flashcardCard, highlightFromAnnotation, optionLetter, outputLabel, quizCard, resolveCitation,
  STUDIO_COUNT_RANGE, STUDIO_DEFAULT_COUNT, STUDIO_MAX_DOCUMENTS, STUDIO_MAX_HIGHLIGHTS, STUDIO_OUTPUTS, studioMarkdown,
  type CitationContext, type QuizItem, type StudioOutput, type StudioPacket, type StudioSource,
} from "../lib/studio";
import {
  deleteStudioArtifact, readStudioArtifacts, saveStudioArtifact, subscribeStudio, updateStudioArtifact,
  type CardDecision, type QuizAnswer, type StudioArtifact,
} from "../lib/studioArtifacts";
import { createStudyCards, readStudyCards } from "../lib/studyCards";
import "./knowledge.css";
import "./library-qa.css";
import "./studio.css";

export interface StudioPanelProps {
  /** 当前打开、能提取正文的文档；没有时为 null。 */
  currentPath: string | null;
  /** 其他已打开、能提取正文的文档。 */
  openPaths: readonly string[];
  /** 从首页「最近产物」进来时，直接显示这份产物。 */
  artifactId?: string;
  onClose: () => void;
  onOpenSource: (source: ReadingSource, options?: ReadingSourceOpenOptions) => Promise<boolean>;
  onOpenModelSettings?: () => void;
  onOpenKnowledge?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

type ScopeKind = "current" | "open" | "libraries" | "highlights";
type HighlightRange = "current" | "recent";
type Stage = "idle" | "extracting" | "preparing" | "generating";
type View = { kind: "new" } | { kind: "history" } | { kind: "artifact"; id: string };

interface Prepared {
  packet: StudioPacket;
  key: string;
  title: string;
  scope: string;
  highlightSources: Record<string, ReadingSource>;
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message.replace(/^Error:\s*/i, "");
  return String(error ?? "未知错误").replace(/^Error:\s*/i, "");
}

function makeRequestId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return `studio-${id}`;
  } catch { /* 老版本 WebView 没有 randomUUID。 */ }
  return `studio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function safeFileName(name: string): string {
  return (name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim() || "工作室产物").slice(0, 120);
}

function dateLabel(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function StudioPanel({ currentPath, openPaths, artifactId, onClose, onOpenSource, onOpenModelSettings, onOpenKnowledge, onBusyChange }: StudioPanelProps) {
  const documents = useMemo(() => {
    const all = [...(currentPath ? [currentPath] : []), ...openPaths.filter((path) => path !== currentPath)];
    return [...new Set(all)].slice(0, STUDIO_MAX_DOCUMENTS);
  }, [currentPath, openPaths]);
  const [view, setView] = useState<View>(artifactId ? { kind: "artifact", id: artifactId } : { kind: "new" });
  const [output, setOutput] = useState<StudioOutput>("summary");
  const [scopeKind, setScopeKind] = useState<ScopeKind>(currentPath ? "current" : "libraries");
  const [openSelected, setOpenSelected] = useState<string[]>(documents);
  const [libraries, setLibraries] = useState<Library[] | null>(null);
  const [libraryIds, setLibraryIds] = useState<string[]>([]);
  const [highlightRange, setHighlightRange] = useState<HighlightRange>(currentPath ? "current" : "recent");
  const [counts, setCounts] = useState<Record<StudioOutput, number>>({ ...STUDIO_DEFAULT_COUNT });
  const [stage, setStage] = useState<Stage>("idle");
  const [progress, setProgress] = useState("");
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [readingStatus, setReadingStatus] = useState<ReadingAiStatus | null>(null);
  const [libraryStatus, setLibraryStatus] = useState<ReadingAiStatus | null>(null);
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<StudioArtifact[] | null>(null);
  const [unsaved, setUnsaved] = useState<StudioArtifact | null>(null);
  const [canceling, setCanceling] = useState(false);
  const aliveRef = useRef(true);
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const generatingRef = useRef<string | null>(null);

  const busy = stage !== "idle";
  const count = counts[output];

  useEffect(() => { onBusyChange?.(stage === "generating"); }, [onBusyChange, stage]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);

  useEffect(() => {
    aliveRef.current = true;
    api.knowledgeLibraries()
      .then((items) => {
        if (!aliveRef.current) return;
        setLibraries(items);
        setLibraryIds(items.filter((item) => !item.paused).map((item) => item.id));
      })
      .catch((reason) => { if (aliveRef.current) { setLibraries([]); setError(`读取知识库失败：${errorMessage(reason)}`); } });
    const unknown = (reason: unknown): ReadingAiStatus => ({ available: false, provider: { kind: "codex", label: "未知", model: null }, version: null, detail: errorMessage(reason) });
    api.readingAiStatus().then((value) => { if (aliveRef.current) setReadingStatus(value); }).catch((reason) => { if (aliveRef.current) setReadingStatus(unknown(reason)); });
    api.libraryQaStatus().then((value) => { if (aliveRef.current) setLibraryStatus(value); }).catch((reason) => { if (aliveRef.current) setLibraryStatus(unknown(reason)); });
    api.modelSettingsGet().then((value) => { if (aliveRef.current) setModelView(value); }).catch(() => { /* 读不到时按默认说明 */ });
    readStudioArtifacts()
      .then((items) => { if (aliveRef.current) setArtifacts(items); })
      .catch((reason) => { if (aliveRef.current) { setArtifacts([]); setError(`读取产物失败：${errorMessage(reason)}`); } });
    const off = subscribeStudio((items) => { if (aliveRef.current) setArtifacts(items); });
    return () => {
      aliveRef.current = false;
      off();
      abortRef.current?.abort();
      const pending = generatingRef.current;
      if (pending) void api.cancelReadingAi(pending).catch(() => {});
    };
  }, []);

  const task = scopeKind === "libraries" ? "knowledgeCheck" : "reading";
  const status = task === "knowledgeCheck" ? libraryStatus : readingStatus;
  const offline = status !== null && !status.available;
  const requestKey = JSON.stringify({ output, scopeKind, count: output === "summary" ? 0 : count, paths: scopeKind === "current" ? [currentPath] : scopeKind === "open" ? openSelected : [], libraryIds: scopeKind === "libraries" ? libraryIds : [], highlightRange: scopeKind === "highlights" ? highlightRange : null, currentPath: scopeKind === "highlights" && highlightRange === "current" ? currentPath : null });
  const stale = prepared !== null && prepared.key !== requestKey;
  const canGenerate = prepared !== null && !stale && !busy && !offline && status !== null
    && (prepared.packet.evidence.length > 0 || prepared.packet.highlights.length > 0);

  const prepare = useCallback(async () => {
    setError(null);
    setPrepared(null);
    const generation = ++generationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    const key = requestKey;
    const isCurrent = () => aliveRef.current && generation === generationRef.current;
    try {
      let source: StudioSource;
      let scope: string;
      let titleBase: string;
      let highlightSources: Record<string, ReadingSource> = {};
      if (scopeKind === "current" || scopeKind === "open") {
        const paths = scopeKind === "current" ? (currentPath ? [currentPath] : []) : openSelected;
        if (paths.length === 0) throw new Error("请至少选择一篇文档。");
        setStage("extracting");
        for (const [index, path] of paths.entries()) {
          setProgress(`正在提取正文 ${index + 1}/${paths.length}：${basename(path)}`);
          await knowledgeEnsureDocument(path, { signal: controller.signal, priority: true, allowPartial: false });
          if (!isCurrent()) return;
        }
        source = { kind: "documents", paths };
        scope = scopeKind === "current" ? `当前文档 · ${basename(paths[0])}` : `已打开的文档 · ${paths.length} 篇`;
        titleBase = paths.length === 1 ? basename(paths[0]) : `${basename(paths[0])} 等 ${paths.length} 篇`;
      } else if (scopeKind === "libraries") {
        if (libraryIds.length === 0) throw new Error("请至少选择一个知识库。");
        const names = (libraries ?? []).filter((item) => libraryIds.includes(item.id)).map((item) => item.name);
        source = { kind: "libraries", libraryIds };
        scope = `知识库 · ${names.join("、")}`;
        titleBase = names.length === 1 ? names[0] : `${names[0] ?? "知识库"} 等 ${names.length} 个知识库`;
      } else {
        setStage("preparing");
        const annotations = await readAnnotations();
        if (!isCurrent()) return;
        const chosen = highlightRange === "current"
          ? annotations.filter((item) => item.path === currentPath).sort((a, b) => a.start - b.start)
          : annotations.slice().sort((a, b) => b.updatedAt - a.updatedAt);
        if (chosen.length === 0) throw new Error(highlightRange === "current" ? "当前文档还没有划线。" : "还没有划线。");
        const converted = chosen.slice(0, STUDIO_MAX_HIGHLIGHTS).map(highlightFromAnnotation);
        source = { kind: "highlights", items: converted.map((item) => item.input) };
        highlightSources = Object.fromEntries(converted.map((item) => [item.input.id, item.source]));
        scope = `我的划线 · ${converted.length} 条`;
        titleBase = highlightRange === "current" && currentPath ? `${basename(currentPath)} 的划线` : "最近的划线";
      }
      setStage("preparing");
      setProgress("正在本机准备材料…");
      const packet = await api.studioPrepare(makeRequestId(), { output, source, count: output === "summary" ? 0 : count });
      if (!isCurrent()) return;
      setPrepared({ packet, key, title: `${titleBase} · ${outputLabel(output)}`, scope, highlightSources });
    } catch (reason) {
      if (isCurrent()) setError(controller.signal.aborted ? "已取消。" : `准备材料失败：${errorMessage(reason)}`);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (isCurrent()) { setStage("idle"); setProgress(""); }
    }
  }, [count, currentPath, highlightRange, libraries, libraryIds, openSelected, output, requestKey, scopeKind]);

  const generate = useCallback(async () => {
    if (!prepared || !canGenerate) return;
    const { packet } = prepared;
    setError(null);
    setStage("generating");
    setCanceling(false);
    generatingRef.current = packet.requestId;
    try {
      const result = await api.studioGenerate(packet.requestId);
      if (!aliveRef.current) return;
      const { requestId: _requestId, providerInfo, ...stored } = result;
      const provider = `${providerInfo.label}${providerInfo.model ? ` · ${providerInfo.model}` : ""}`;
      const input = { output: packet.output, title: prepared.title, scope: prepared.scope, provider, result: stored, highlightSources: prepared.highlightSources };
      try {
        const artifact = await saveStudioArtifact(input);
        if (!aliveRef.current) return;
        setUnsaved(null);
        setView({ kind: "artifact", id: artifact.id });
      } catch (reason) {
        // 生成成功但没存上：先显示结果，不丢掉这次的用量。
        const now = Date.now();
        setUnsaved({ ...input, id: `unsaved-${packet.requestId}`, createdAt: now, updatedAt: now, quizAnswers: {}, cardDecisions: {} });
        setView({ kind: "artifact", id: `unsaved-${packet.requestId}` });
        setError(`结果没有保存：${errorMessage(reason)}`);
      }
      setPrepared(null);
    } catch (reason) {
      if (aliveRef.current) setError(errorMessage(reason));
    } finally {
      generatingRef.current = null;
      if (aliveRef.current) { setStage("idle"); setCanceling(false); }
    }
  }, [canGenerate, prepared]);

  const cancel = useCallback(async () => {
    if (stage === "extracting" || stage === "preparing") {
      generationRef.current += 1;
      abortRef.current?.abort();
      setStage("idle");
      setProgress("");
      return;
    }
    const requestId = generatingRef.current;
    if (!requestId) return;
    setCanceling(true);
    try { await api.cancelReadingAi(requestId); } catch { /* 请求已结束时取消会失败，忽略。 */ }
  }, [stage]);

  const requestClose = useCallback(async () => {
    await cancel();
    onClose();
  }, [cancel, onClose]);

  const openSource = useCallback(async (source: ReadingSource | null, expectedHash?: string) => {
    if (!source) { setError("这条出处没有记下原文位置。"); return; }
    const opened = await onOpenSource(source, expectedHash ? { focusExpectedHash: expectedHash } : undefined);
    if (!opened && aliveRef.current) setError("未能定位原文：文件可能已被移动或删除。");
  }, [onOpenSource]);

  const removeArtifact = useCallback(async (artifact: StudioArtifact) => {
    const ok = await confirmDialog(`删除「${artifact.title}」？已加入复习的卡片不受影响。`, { title: "删除产物", kind: "warning" });
    if (!ok) return;
    try {
      await deleteStudioArtifact(artifact.id);
      if (view.kind === "artifact" && view.id === artifact.id) setView({ kind: "history" });
    } catch (reason) {
      setError(`删除失败：${errorMessage(reason)}`);
    }
  }, [view]);

  const activeArtifact = view.kind === "artifact"
    ? (unsaved && unsaved.id === view.id ? unsaved : artifacts?.find((item) => item.id === view.id) ?? null)
    : null;
  const destination = describeDestination(modelView, task);
  const readyLibraries = (libraries ?? []).filter((library) => !library.paused);

  return (
    <aside className="omi-reading-assistant omi-studio-panel" role="dialog" aria-label="工作室">
      <header className="omi-reading-assistant-header">
        <div><p className="omi-reading-kicker">STUDIO</p><h2>工作室</h2></div>
        <button type="button" className="omi-reading-close" onClick={() => void requestClose()} aria-label="关闭工作室">×</button>
      </header>
      <div className="omi-studio-tabs" role="tablist" aria-label="工作室视图">
        <button type="button" role="tab" aria-selected={view.kind === "new"} onClick={() => setView({ kind: "new" })} disabled={busy}>新建</button>
        <button type="button" role="tab" aria-selected={view.kind !== "new"} onClick={() => setView({ kind: "history" })} disabled={busy}>产物{artifacts && artifacts.length > 0 ? ` ${artifacts.length}` : ""}</button>
      </div>

      <div className="omi-reading-scroll">
        {error && <div className="omi-reading-error" role="alert">{error}</div>}

        {view.kind === "new" && <>
          <section className="omi-ai-entry-guide" aria-label="工作室说明">
            <strong>先在本机准备材料，再决定是否发送</strong>
            <p>准备材料只在本机进行。你看过范围和用量后，材料才会发给{offline ? "模型" : destination}。</p>
          </section>

          <fieldset className="omi-studio-group" disabled={busy}>
            <legend>生成什么</legend>
            <div className="omi-studio-outputs">
              {STUDIO_OUTPUTS.map((item) => (
                <label key={item.id} className={output === item.id ? "is-selected" : ""}>
                  <input type="radio" name="studio-output" checked={output === item.id} onChange={() => setOutput(item.id)} />
                  <strong>{item.label}</strong><small>{item.detail}</small>
                </label>
              ))}
            </div>
            {output !== "summary" && (
              <label className="omi-studio-count">
                <span>{output === "quiz" ? "题数" : "张数"}</span>
                <input type="number" min={STUDIO_COUNT_RANGE.min} max={STUDIO_COUNT_RANGE.max} value={count}
                  onChange={(event) => {
                    const value = Math.round(Number(event.target.value));
                    if (Number.isFinite(value)) setCounts((current) => ({ ...current, [output]: Math.min(STUDIO_COUNT_RANGE.max, Math.max(STUDIO_COUNT_RANGE.min, value)) }));
                  }} />
              </label>
            )}
          </fieldset>

          <fieldset className="omi-studio-group" disabled={busy}>
            <legend>范围</legend>
            <label className="omi-studio-scope">
              <input type="radio" name="studio-scope" checked={scopeKind === "current"} onChange={() => setScopeKind("current")} disabled={!currentPath} />
              <span>当前文档</span><small>{currentPath ? basename(currentPath) : "没有打开能提取正文的文档"}</small>
            </label>
            <label className="omi-studio-scope">
              <input type="radio" name="studio-scope" checked={scopeKind === "open"} onChange={() => setScopeKind("open")} disabled={documents.length < 2} />
              <span>几篇已打开的文档</span><small>{documents.length < 2 ? "至少打开两篇 PDF、Markdown 或文本" : `已打开 ${documents.length} 篇`}</small>
            </label>
            {scopeKind === "open" && (
              <div className="omi-knowledge-library-checks omi-studio-subchecks">
                {documents.map((path) => (
                  <label key={path}>
                    <input type="checkbox" checked={openSelected.includes(path)} onChange={(event) => setOpenSelected((current) => event.target.checked ? [...current, path] : current.filter((item) => item !== path))} />
                    <span title={path}>{basename(path)}</span>
                  </label>
                ))}
              </div>
            )}
            <label className="omi-studio-scope">
              <input type="radio" name="studio-scope" checked={scopeKind === "libraries"} onChange={() => setScopeKind("libraries")} disabled={libraries !== null && readyLibraries.length === 0} />
              <span>知识库</span><small>{libraries === null ? "正在读取…" : readyLibraries.length === 0 ? "还没有可用的知识库" : `${libraryIds.length} 个已选`}</small>
            </label>
            {scopeKind === "libraries" && libraries && (
              <div className="omi-knowledge-library-checks omi-studio-subchecks">
                {libraries.length === 0 && onOpenKnowledge && <button type="button" className="tool-btn" onClick={onOpenKnowledge}>去添加知识库</button>}
                {libraries.map((library) => (
                  <label key={library.id} className={library.paused ? "is-paused" : ""}>
                    <input type="checkbox" checked={libraryIds.includes(library.id)} disabled={library.paused} onChange={(event) => setLibraryIds((current) => event.target.checked ? [...current, library.id] : current.filter((id) => id !== library.id))} />
                    <span>{library.name}</span>{library.paused && <small>已暂停</small>}
                  </label>
                ))}
              </div>
            )}
            <label className="omi-studio-scope">
              <input type="radio" name="studio-scope" checked={scopeKind === "highlights"} onChange={() => setScopeKind("highlights")} />
              <span>我的划线</span><small>用已有的划线和想法出题、做卡片</small>
            </label>
            {scopeKind === "highlights" && (
              <div className="omi-studio-subchecks omi-studio-range">
                <label><input type="radio" name="studio-highlights" checked={highlightRange === "current"} onChange={() => setHighlightRange("current")} disabled={!currentPath} /><span>当前文档的划线</span></label>
                <label><input type="radio" name="studio-highlights" checked={highlightRange === "recent"} onChange={() => setHighlightRange("recent")} /><span>最近的 {STUDIO_MAX_HIGHLIGHTS} 条划线</span></label>
              </div>
            )}
          </fieldset>

          <div className="omi-reading-actions">
            <button type="button" className="omi-reading-submit" onClick={() => void prepare()} disabled={busy}>
              {stage === "extracting" || stage === "preparing" ? progress || "正在准备…" : prepared ? "重新准备材料" : "准备材料"}
            </button>
            {busy && <button type="button" className="omi-reading-cancel" onClick={() => void cancel()} disabled={canceling}>{canceling ? "正在取消…" : stage === "generating" ? "取消生成" : "取消"}</button>}
          </div>

          {prepared && (
            <section className="omi-knowledge-evidence-box omi-studio-packet" aria-label="拟发送的材料">
              <div className="omi-knowledge-evidence-heading">
                <div>
                  <h3>拟发送的材料</h3>
                  <p>{prepared.scope} · {coverageText(prepared.packet)}</p>
                  <small>输入约 {prepared.packet.estimatedTokens.toLocaleString()} tokens（单次上限 {prepared.packet.budgetTokens.toLocaleString()}{prepared.packet.totalTokens > prepared.packet.estimatedTokens ? `，范围内共约 ${prepared.packet.totalTokens.toLocaleString()}` : ""}）· 输出最多 {prepared.packet.maxOutputTokens.toLocaleString()} tokens</small>
                </div>
              </div>
              {prepared.packet.gaps.length > 0 && <div className="omi-knowledge-coverage-note">{prepared.packet.gaps.map((gap, index) => <span key={`${gap.kind}-${index}`}>{gap.detail}</span>)}</div>}
              {stale && <div className="omi-knowledge-coverage-note" role="status"><span>类型、范围或数量已改动。必须重新准备材料后才能生成。</span></div>}
              {prepared.packet.coverage.length > 1 && (
                <ul className="omi-studio-coverage">
                  {prepared.packet.coverage.map((item) => (
                    <li key={item.path}><span title={item.fileName}>{item.fileName}</span><small>{item.sampledChunks}/{item.chunks} 个片段 · {item.sampledSections}/{item.sections} 个章节</small></li>
                  ))}
                </ul>
              )}
              <details className="omi-studio-materials">
                <summary>查看全部 {prepared.packet.evidence.length + prepared.packet.highlights.length} 条材料</summary>
                <ol>
                  {prepared.packet.evidence.map((evidence, index) => {
                    const ref = resolveCitation({ evidence: prepared.packet.evidence, highlights: [], highlightSources: {} }, { evidenceId: evidence.id, quote: "" });
                    return (
                      <li key={evidence.id}>
                        <div className="omi-library-qa-evidence-head"><span className="omi-library-qa-evidence-index">E{index + 1}</span><span className="omi-library-qa-evidence-label">{ref?.label}</span>
                          <button type="button" className="omi-reading-source-link" onClick={() => void openSource(ref?.source ?? null, evidence.docHash)}>打开原文</button></div>
                        <p>{evidence.text}</p>
                      </li>
                    );
                  })}
                  {prepared.packet.highlights.map((item, index) => (
                    <li key={item.id}>
                      <div className="omi-library-qa-evidence-head"><span className="omi-library-qa-evidence-index">E{prepared.packet.evidence.length + index + 1}</span><span className="omi-library-qa-evidence-label">{item.fileName}</span>
                        <button type="button" className="omi-reading-source-link" onClick={() => void openSource(prepared.highlightSources[item.id] ?? null)}>打开原文</button></div>
                      <p>{item.quote}</p>{item.note && <small className="omi-studio-note">想法：{item.note}</small>}
                    </li>
                  ))}
                </ol>
              </details>
              {offline ? (
                <div className="omi-library-qa-offline" role="status">
                  <strong>没有可用的模型：不能生成。</strong>
                  <span>{status?.detail}</span>
                  {onOpenModelSettings && <button type="button" className="omi-reading-error-action" onClick={onOpenModelSettings}>打开模型设置</button>}
                </div>
              ) : (
                <div className="omi-reading-actions">
                  <button type="button" className="omi-reading-submit" onClick={() => void generate()} disabled={!canGenerate}>
                    {stage === "generating" ? "正在生成…" : `确认发送并生成${outputLabel(prepared.packet.output)}`}
                  </button>
                </div>
              )}
            </section>
          )}
        </>}

        {view.kind === "history" && (
          <section className="omi-studio-history" aria-label="产物">
            {artifacts === null ? <p className="omi-reading-empty">正在读取…</p>
              : artifacts.length === 0 ? <p className="omi-reading-empty">还没有产物。在「新建」里生成摘要、测验或闪卡，结果会存在这里。</p>
              : <ul>{artifacts.map((artifact) => (
                <li key={artifact.id}>
                  <button type="button" className="omi-studio-history-open" onClick={() => setView({ kind: "artifact", id: artifact.id })}>
                    <strong>{artifact.title}</strong>
                    <small>{outputLabel(artifact.output)} · {artifact.scope} · {dateLabel(artifact.createdAt)}</small>
                  </button>
                  <button type="button" className="omi-studio-history-delete" aria-label={`删除 ${artifact.title}`} onClick={() => void removeArtifact(artifact)}>删除</button>
                </li>
              ))}</ul>}
          </section>
        )}

        {view.kind === "artifact" && (activeArtifact
          ? <ArtifactView key={activeArtifact.id} artifact={activeArtifact} saved={activeArtifact !== unsaved} onOpenSource={openSource} onError={setError} />
          : <p className="omi-reading-empty">{artifacts === null ? "正在读取…" : "这份产物已被删除。"}</p>)}
      </div>
    </aside>
  );
}

interface ArtifactViewProps {
  artifact: StudioArtifact;
  /** 没存上的产物：作答结果只留在界面上。 */
  saved: boolean;
  onOpenSource: (source: ReadingSource | null, expectedHash?: string) => Promise<void>;
  onError: (message: string | null) => void;
}

function ArtifactView({ artifact, saved, onOpenSource, onError }: ArtifactViewProps) {
  const { result } = artifact;
  const context: CitationContext = useMemo(() => ({ evidence: result.evidence, highlights: result.highlights, highlightSources: artifact.highlightSources }), [artifact.highlightSources, result.evidence, result.highlights]);
  const [answers, setAnswers] = useState<Record<string, QuizAnswer>>(artifact.quizAnswers);
  const [decisions, setDecisions] = useState<Record<string, CardDecision>>(artifact.cardDecisions);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Set<number>>(() => new Set(Object.keys(artifact.quizAnswers).map(Number)));
  const [edits, setEdits] = useState<Record<string, { front: string; back: string }>>({});
  const [carded, setCarded] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    readStudyCards()
      .then((cards) => { if (alive) setCarded(new Set(cards.map((card) => card.originId).filter((id): id is string => Boolean(id)))); })
      .catch(() => { /* 读不到时按未加入显示，加入时 originId 去重。 */ });
    return () => { alive = false; };
  }, []);

  const persist = useCallback(async (patch: Parameters<typeof updateStudioArtifact>[1]) => {
    if (!saved) return;
    try { await updateStudioArtifact(artifact.id, patch); } catch (reason) { onError(`作答记录没有保存：${errorMessage(reason)}`); }
  }, [artifact.id, onError, saved]);

  const addQuizCard = useCallback(async (index: number, item: QuizItem) => {
    const card = quizCard(context, artifact.id, index, item);
    try {
      await createStudyCards([card]);
      setCarded((current) => new Set(current).add(card.originId ?? ""));
    } catch (reason) {
      onError(`错题没有加入复习：${errorMessage(reason)}`);
    }
  }, [artifact.id, context, onError]);

  const answer = useCallback(async (index: number, item: QuizItem, next: QuizAnswer) => {
    onError(null);
    setAnswers((current) => ({ ...current, [String(index)]: next }));
    setRevealed((current) => new Set(current).add(index));
    await persist({ quizAnswer: { index, answer: next } });
    if (next.outcome === "wrong") await addQuizCard(index, item);
  }, [addQuizCard, onError, persist]);

  const decideCard = useCallback(async (index: number, decision: CardDecision) => {
    onError(null);
    const original = result.flashcards[index];
    const edited = edits[String(index)];
    if (decision === "added") {
      const card = flashcardCard(context, artifact.id, index, { ...original, ...(edited ?? {}) });
      if (!card.front || !card.back) { onError("卡片正反面都不能为空。"); return; }
      setWorking(true);
      try {
        await createStudyCards([card]);
        setCarded((current) => new Set(current).add(card.originId ?? ""));
      } catch (reason) {
        onError(`卡片没有加入复习：${errorMessage(reason)}`);
        return;
      } finally {
        setWorking(false);
      }
    }
    setDecisions((current) => ({ ...current, [String(index)]: decision }));
    setEdits((current) => { const next = { ...current }; delete next[String(index)]; return next; });
    await persist({ cardDecision: { index, decision } });
  }, [artifact.id, context, edits, onError, persist, result.flashcards]);

  const exportMarkdown = useCallback(async () => {
    onError(null);
    try {
      const target = await saveDialog({ title: "导出产物", defaultPath: `${safeFileName(artifact.title)}.md`, filters: [{ name: "Markdown", extensions: ["md", "markdown"] }] });
      if (!target || typeof target !== "string") return;
      await api.saveTextFile(target, studioMarkdown(artifact), null, true);
      setStatus("已导出 Markdown。");
    } catch (reason) {
      const message = errorMessage(reason);
      onError(message.includes("目标已存在") ? "导出失败：目标文件已存在，请换一个文件名。" : `导出失败：${message}`);
    }
  }, [artifact, onError]);

  const answered = Object.values(answers);
  const right = answered.filter((item) => item.outcome === "right").length;
  const added = Object.values(decisions).filter((item) => item === "added").length;

  const cites = (citations: readonly AnswerCitation[]) => citations.length === 0
    ? <span className="omi-library-qa-nocite">无出处</span>
    : citations.map((citation, index) => {
      const ref = resolveCitation(context, citation);
      return ref
        ? <button type="button" key={`${citation.evidenceId}-${index}`} className="omi-library-qa-cite" title={`${ref.label}\n「${citation.quote}」`} aria-label={`出处 E${ref.number}：${ref.label}`} onClick={() => void onOpenSource(ref.source, ref.expectedHash)}>E{ref.number}</button>
        : null;
    });

  const sentence = (item: AnswerSentence, key: string | number) => (
    <span key={key} className={`omi-library-qa-sentence omi-studio-sentence${item.citations.length === 0 ? " is-uncited" : ""}`}><span>{item.text}</span>{cites(item.citations)}</span>
  );

  const sourceList = (citations: readonly AnswerCitation[]) => citations.length === 0
    ? <p className="omi-studio-dim">这一条没有可核对的出处。</p>
    : <ul className="omi-studio-sources">{citations.map((citation, index) => {
      const ref = resolveCitation(context, citation);
      return (
        <li key={`${citation.evidenceId}-${index}`}>
          <q>{citation.quote}</q>
          <small>{ref ? `E${ref.number} · ${ref.label}` : "出处已失效"}</small>
          {ref && <button type="button" className="omi-reading-source-link" onClick={() => void onOpenSource(ref.source, ref.expectedHash)}>打开原文</button>}
        </li>
      );
    })}</ul>;

  return (
    <section className="omi-studio-artifact" aria-label={artifact.title}>
      <header className="omi-studio-artifact-head">
        <div><h3>{artifact.title}</h3><small>{outputLabel(artifact.output)} · {artifact.scope} · {dateLabel(artifact.createdAt)}</small></div>
        <button type="button" className="tool-btn" onClick={() => void exportMarkdown()}>导出 Markdown</button>
      </header>
      {status && <p className="omi-studio-dim" role="status">{status}</p>}

      {result.summary && <>
        {result.summary.oneSentence && <div className="omi-studio-block"><h4>一句话</h4><p className="omi-studio-lead">{sentence(result.summary.oneSentence, "one")}</p></div>}
        {result.summary.paragraph.length > 0 && <div className="omi-studio-block"><h4>一段话</h4><p>{result.summary.paragraph.map((item, index) => sentence(item, index))}</p></div>}
        {result.summary.chapters.length > 0 && <div className="omi-studio-block"><h4>逐章节</h4>
          {result.summary.chapters.map((chapter, index) => (
            <details key={index} className="omi-studio-chapter" open={result.summary!.chapters.length <= 6}>
              <summary>{chapter.title}</summary>
              <p>{chapter.sentences.map((item, sentenceIndex) => sentence(item, sentenceIndex))}</p>
            </details>
          ))}
        </div>}
      </>}

      {result.output === "quiz" && <>
        <p className="omi-studio-dim">已答 {answered.length}/{result.quiz.length} · 答对 {right}。答错的题会自动加入复习。</p>
        <ol className="omi-studio-quiz">
          {result.quiz.map((item, index) => {
            const done = answers[String(index)];
            const isRevealed = revealed.has(index);
            const originId = `quiz:${artifact.id}#${index}`;
            return (
              <li key={index} className={done ? `is-${done.outcome}` : ""}>
                <p className="omi-studio-question">{item.question}</p>
                {item.kind === "choice" ? (
                  <div className="omi-studio-options" role="group" aria-label={`第 ${index + 1} 题选项`}>
                    {item.options.map((option, optionIndex) => {
                      const state = done ? (optionIndex === item.answerIndex ? "is-correct" : optionIndex === done.picked ? "is-picked" : "") : "";
                      return (
                        <button type="button" key={optionIndex} className={state} disabled={Boolean(done)}
                          onClick={() => void answer(index, item, { outcome: optionIndex === item.answerIndex ? "right" : "wrong", picked: optionIndex, text: "" })}>
                          <b>{optionLetter(optionIndex)}</b> {option}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="omi-studio-short">
                    <textarea rows={2} placeholder="写下你的答案（只留在本机）" aria-label={`第 ${index + 1} 题的答案`} value={done?.text ?? drafts[String(index)] ?? ""} disabled={Boolean(done)}
                      onChange={(event) => setDrafts((current) => ({ ...current, [String(index)]: event.target.value }))} />
                    {!isRevealed && <button type="button" className="tool-btn" onClick={() => setRevealed((current) => new Set(current).add(index))}>看答案</button>}
                  </div>
                )}
                {isRevealed && (
                  <div className="omi-studio-reveal">
                    <p><strong>答案：</strong>{item.kind === "choice" && item.answerIndex !== null ? `${optionLetter(item.answerIndex)}. ` : ""}{item.answer}</p>
                    {item.explanation && <p className="omi-studio-dim">{item.explanation}</p>}
                    {sourceList(item.citations)}
                    {item.kind === "short" && !done && (
                      <div className="omi-studio-judge">
                        <span>对照答案，你答对了吗？</span>
                        <button type="button" className="tool-btn" onClick={() => void answer(index, item, { outcome: "right", picked: null, text: drafts[String(index)] ?? "" })}>答对了</button>
                        <button type="button" className="tool-btn" onClick={() => void answer(index, item, { outcome: "wrong", picked: null, text: drafts[String(index)] ?? "" })}>答错了</button>
                      </div>
                    )}
                    {done && <p className={`omi-studio-verdict is-${done.outcome}`}>{done.outcome === "right" ? "答对了。" : carded.has(originId) ? "答错了，已加入复习。" : <>答错了。<button type="button" className="tool-btn" onClick={() => void addQuizCard(index, item)}>加入复习</button></>}</p>}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </>}

      {result.output === "flashcards" && <>
        <p className="omi-studio-dim">共 {result.flashcards.length} 张 · 已加入 {added}。逐张确认后才进入复习；可以先改写再加入。</p>
        <ol className="omi-studio-cards">
          {result.flashcards.map((card, index) => {
            const decision = decisions[String(index)];
            const edit = edits[String(index)];
            return (
              <li key={index} className={decision ? `is-${decision}` : ""}>
                {edit ? <>
                  <label><span>正面</span><textarea rows={2} value={edit.front} onChange={(event) => setEdits((current) => ({ ...current, [String(index)]: { ...edit, front: event.target.value } }))} /></label>
                  <label><span>背面</span><textarea rows={3} value={edit.back} onChange={(event) => setEdits((current) => ({ ...current, [String(index)]: { ...edit, back: event.target.value } }))} /></label>
                </> : <>
                  <p className="omi-studio-question">{card.front}</p>
                  <p>{card.back}</p>
                </>}
                <div className="omi-studio-card-foot">
                  <span className="omi-studio-card-cites">{cites(card.citations)}</span>
                  {decision === "added" ? <span className="omi-studio-verdict is-right">已加入复习</span>
                    : decision === "skipped" ? <><span className="omi-studio-dim">已跳过</span><button type="button" className="tool-btn" onClick={() => void decideCard(index, "added")} disabled={working}>改为加入</button></>
                    : <>
                      {!edit && <button type="button" className="tool-btn" onClick={() => setEdits((current) => ({ ...current, [String(index)]: { front: card.front, back: card.back } }))}>改写</button>}
                      <button type="button" className="tool-btn" onClick={() => void decideCard(index, "skipped")} disabled={working}>跳过</button>
                      <button type="button" className="omi-reading-submit omi-studio-add" onClick={() => void decideCard(index, "added")} disabled={working}>加入复习</button>
                    </>}
                </div>
              </li>
            );
          })}
        </ol>
      </>}

      {result.limitations.length > 0 && <div className="omi-knowledge-result-group"><h3>限制</h3><ul>{result.limitations.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
      {(result.rejectedCitations > 0 || result.rejectedItems > 0) && (
        <p className="omi-library-qa-hint">
          {result.rejectedCitations > 0 ? `已丢弃 ${result.rejectedCitations} 处无法在原文中核对的引用。` : ""}
          {result.rejectedItems > 0 ? `已丢弃 ${result.rejectedItems} 条格式不合格或重复的${result.output === "quiz" ? "题目" : "卡片"}。` : ""}
        </p>
      )}
      <p className="omi-reading-provider-note">由 {artifact.provider} 生成 · {formatUsage(result.usage)}</p>
    </section>
  );
}

export default StudioPanel;
