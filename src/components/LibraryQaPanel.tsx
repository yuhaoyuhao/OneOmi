import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import type { Evidence, Library } from "../lib/knowledgeTypes";
import type { ReadingAiStatus, ReadingSource, ReadingSourceOpenOptions } from "../lib/readingAiTypes";
import { describeAnswerSource, describeDestination, type ModelSettingsView } from "../lib/modelSettings";
import { sourceFromEvidence } from "../lib/evidenceSource";
import { citationNumber, citedSentenceCount, evidenceLabel, type LibraryAnswer, type LibraryQaPacket } from "../lib/libraryQa";
import "./knowledge.css";
import "./library-qa.css";

export interface LibraryQaPanelProps {
  onClose: () => void;
  onOpenSource: (source: ReadingSource, options?: ReadingSourceOpenOptions) => Promise<boolean>;
  onOpenModelSettings?: () => void;
  onOpenKnowledge?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

type Stage = "idle" | "retrieving" | "asking";

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message.replace(/^Error:\s*/i, "");
  return String(error ?? "未知错误").replace(/^Error:\s*/i, "");
}

function makeRequestId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return `library-qa-${id}`;
  } catch { /* 老版本 WebView 没有 randomUUID。 */ }
  return `library-qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

function libraryStateLabel(library: Library): string {
  if (library.paused) return "已暂停";
  if (library.scan.kind === "ready") return "可检索";
  if (library.scan.kind === "failed") return "索引失败";
  return "索引未完成";
}

export function LibraryQaPanel({ onClose, onOpenSource, onOpenModelSettings, onOpenKnowledge, onBusyChange }: LibraryQaPanelProps) {
  const [libraries, setLibraries] = useState<Library[] | null>(null);
  const [libraryIds, setLibraryIds] = useState<string[]>([]);
  const [question, setQuestion] = useState("");
  const [status, setStatus] = useState<ReadingAiStatus | null>(null);
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [packet, setPacket] = useState<LibraryQaPacket | null>(null);
  const [packetLibraryIds, setPacketLibraryIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [answer, setAnswer] = useState<LibraryAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [cancelledRequestId, setCancelledRequestId] = useState<string | null>(null);
  const askingRef = useRef<string | null>(null);
  const aliveRef = useRef(true);

  const busy = stage !== "idle";

  useEffect(() => { onBusyChange?.(stage === "asking"); }, [onBusyChange, stage]);
  // 卸载时撤销忙碌状态，否则宿主会一直以为有请求在跑。
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);

  // 只读本地：知识库清单、模型配置与可用性。都不联网。
  useEffect(() => {
    aliveRef.current = true;
    api.knowledgeLibraries()
      .then((items) => {
        if (!aliveRef.current) return;
        setLibraries(items);
        setLibraryIds(items.filter((item) => !item.paused).map((item) => item.id));
      })
      .catch((reason) => { if (aliveRef.current) { setLibraries([]); setError(`读取知识库失败：${errorMessage(reason)}`); } });
    api.libraryQaStatus()
      .then((value) => { if (aliveRef.current) setStatus(value); })
      .catch((reason) => { if (aliveRef.current) setStatus({ available: false, provider: { kind: "codex", label: "未知", model: null }, version: null, detail: errorMessage(reason) }); });
    api.modelSettingsGet()
      .then((view) => { if (aliveRef.current) setModelView(view); })
      .catch(() => { /* 读不到时按默认说明 */ });
    return () => {
      aliveRef.current = false;
      const pending = askingRef.current;
      if (pending) void api.cancelReadingAi(pending).catch(() => {});
    };
  }, []);

  const offline = status !== null && !status.available;
  const stale = packet !== null && (packet.question !== question.trim() || !sameIds(packetLibraryIds, libraryIds));
  const selectedEvidence = useMemo(() => packet?.evidence.filter((item) => selected.has(item.id)) ?? [], [packet, selected]);
  const evidenceById = useMemo(() => new Map((answer?.evidence ?? []).map((item) => [item.id, item])), [answer]);
  const canAsk = packet !== null && !stale && !busy && !offline && status !== null
    && selectedEvidence.length > 0 && cancelledRequestId !== packet.requestId;

  const retrieve = useCallback(async () => {
    const text = question.trim();
    if (!text) { setError("请先写下问题。"); return; }
    if (libraryIds.length === 0) { setError("请至少选择一个知识库。"); return; }
    setError(null);
    setAnswer(null);
    setStage("retrieving");
    const scope = [...libraryIds];
    try {
      const next = await api.libraryQaRetrieve(makeRequestId(), { question: text, libraryIds: scope, maxEvidence: 0 });
      if (!aliveRef.current) return;
      setPacket(next);
      setPacketLibraryIds(scope);
      setSelected(new Set(next.evidence.map((item) => item.id)));
    } catch (reason) {
      if (aliveRef.current) setError(`检索失败：${errorMessage(reason)}`);
    } finally {
      if (aliveRef.current) setStage("idle");
    }
  }, [libraryIds, question]);

  const ask = useCallback(async () => {
    if (!packet || !canAsk) return;
    const requestId = packet.requestId;
    setError(null);
    setAnswer(null);
    setStage("asking");
    askingRef.current = requestId;
    try {
      const next = await api.libraryQaAsk({ requestId, selectedEvidenceIds: selectedEvidence.map((item) => item.id) });
      if (aliveRef.current) setAnswer(next);
    } catch (reason) {
      if (aliveRef.current) setError(errorMessage(reason));
    } finally {
      askingRef.current = null;
      if (aliveRef.current) { setStage("idle"); setCanceling(false); }
    }
  }, [canAsk, packet, selectedEvidence]);

  const cancel = useCallback(async () => {
    const requestId = askingRef.current;
    if (!requestId) return;
    setCanceling(true);
    setCancelledRequestId(requestId);
    try { await api.cancelReadingAi(requestId); } catch { /* 请求已结束时取消会失败，忽略。 */ }
  }, []);

  const requestClose = useCallback(async () => {
    await cancel();
    onClose();
  }, [cancel, onClose]);

  const openEvidence = useCallback(async (evidence: Evidence, quote?: string) => {
    const opened = await onOpenSource(sourceFromEvidence(evidence, quote), { focusExpectedHash: evidence.docHash });
    if (!opened && aliveRef.current) setError("未能定位原文：文件可能已被移动或删除。");
  }, [onOpenSource]);

  const toggleEvidence = (id: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  };

  const destination = describeDestination(modelView, "knowledgeCheck");
  const readyLibraries = (libraries ?? []).filter((library) => !library.paused);

  return (
    <aside className="omi-reading-assistant omi-library-qa-panel" role="dialog" aria-label="全库问答">
      <header className="omi-reading-assistant-header">
        <div><p className="omi-reading-kicker">LIBRARY Q&amp;A</p><h2>全库问答</h2></div>
        <button type="button" className="omi-reading-close" onClick={() => void requestClose()} aria-label="关闭全库问答">×</button>
      </header>

      <div className="omi-reading-scroll">
        <section className="omi-ai-entry-guide" aria-label="全库问答说明">
          <strong>先在本机找证据，再决定是否发送</strong>
          <p>检索只在本机进行。你确认证据后，只有勾选的片段会发给{offline ? "模型" : destination}。</p>
        </section>

        <section className="omi-knowledge-scope-box" aria-label="问答范围">
          <div className="omi-knowledge-scope-heading"><div><h3>问答范围</h3><p>只在勾选的知识库里找证据。</p></div><span>{libraryIds.length} 个知识库</span></div>
          <div className="omi-knowledge-library-checks">
            {libraries === null ? <small>正在读取知识库…</small>
              : libraries.length === 0 ? <div className="omi-library-qa-empty"><small>还没有加入知识库。</small>{onOpenKnowledge && <button type="button" className="tool-btn" onClick={onOpenKnowledge}>去添加知识库</button>}</div>
              : libraries.map((library) => (
                <label key={library.id} className={library.paused ? "is-paused" : ""}>
                  <input type="checkbox" checked={libraryIds.includes(library.id)} onChange={(event) => setLibraryIds((current) => event.target.checked ? [...current, library.id] : current.filter((id) => id !== library.id))} disabled={busy || library.paused} />
                  <span>{library.name}</span><small>{libraryStateLabel(library)}</small>
                </label>
              ))}
          </div>
        </section>

        <label className="omi-reading-input-label" htmlFor="library-qa-question">
          <span>问题</span>
          <textarea id="library-qa-question" value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="例如：这些资料里，项目延期的主要原因是什么？" disabled={busy} rows={3}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void retrieve(); } }} />
        </label>

        <div className="omi-reading-actions">
          <button type="button" className="omi-reading-submit" onClick={() => void retrieve()} disabled={busy || !question.trim() || readyLibraries.length === 0}>
            {stage === "retrieving" ? "正在本机检索…" : packet ? "重新检索证据" : "检索证据"}
          </button>
          {stage === "asking" && <button type="button" className="omi-reading-cancel" onClick={() => void cancel()} disabled={canceling}>{canceling ? "正在取消…" : "取消发送"}</button>}
        </div>

        {error && <div className="omi-reading-error" role="alert">{error}</div>}

        {packet && (
          <section className="omi-knowledge-evidence-box omi-library-qa-evidence" aria-label="检索到的证据">
            <div className="omi-knowledge-evidence-heading">
              <div>
                <h3>{offline ? "本机检索到的证据" : "拟发送的证据"}</h3>
                <p>{packet.evidence.length} 条候选 · 已勾选 {selectedEvidence.length} 条 · 索引文档 {packet.indexedDocuments} 篇 · {packet.semantic ? "关键词 + 语义检索" : "仅关键词检索"}</p>
                {!offline && <small>证据输入估算约 {packet.estimatedTokens.toLocaleString()} tokens。取消勾选的片段不会发送。</small>}
              </div>
            </div>
            {packet.gaps.length > 0 && <div className="omi-knowledge-coverage-note">{packet.gaps.map((gap, index) => <span key={`${gap.kind}-${index}`}>{gap.detail}</span>)}</div>}
            {stale && <div className="omi-knowledge-coverage-note" role="status"><span>问题或范围已改动。必须重新检索后才能发送。</span></div>}
            {packet.evidence.length === 0
              ? <p className="omi-reading-empty">没有找到相关片段。可以换个说法，或检查知识库是否已完成索引。</p>
              : <ol className="omi-library-qa-evidence-list">
                {packet.evidence.map((evidence, index) => (
                  <li key={evidence.id} className={selected.has(evidence.id) ? "" : "is-excluded"}>
                    <div className="omi-library-qa-evidence-head">
                      {!offline && <input type="checkbox" aria-label={`发送证据 ${index + 1}`} checked={selected.has(evidence.id)} onChange={(event) => toggleEvidence(evidence.id, event.target.checked)} disabled={busy} />}
                      <span className="omi-library-qa-evidence-index">E{index + 1}</span>
                      <span className="omi-library-qa-evidence-label" title={evidence.fileName}>{evidenceLabel(evidence)}</span>
                      <button type="button" className="omi-reading-source-link" onClick={() => void openEvidence(evidence)}>打开原文</button>
                    </div>
                    <p>{evidence.text}</p>
                  </li>
                ))}
              </ol>}

            {offline ? (
              <div className="omi-library-qa-offline" role="status">
                <strong>没有可用的模型：只列出证据片段。</strong>
                <span>{status?.detail}</span>
                {onOpenModelSettings && <button type="button" className="omi-reading-error-action" onClick={onOpenModelSettings}>打开模型设置</button>}
              </div>
            ) : packet.evidence.length > 0 && (
              <div className="omi-reading-actions">
                <button type="button" className="omi-reading-submit" onClick={() => void ask()} disabled={!canAsk}>
                  {stage === "asking" ? "等待回答…" : `确认发送 ${selectedEvidence.length} 条证据`}
                </button>
                {cancelledRequestId === packet.requestId && !busy && <small className="omi-library-qa-hint">已取消。重新检索后可以再次发送。</small>}
              </div>
            )}
          </section>
        )}

        {answer && (
          <section className="omi-knowledge-result omi-library-qa-answer" aria-label="回答">
            <div className="omi-knowledge-result-head"><span>回答</span><span>{citedSentenceCount(answer)}/{answer.sentences.length} 句有出处</span></div>
            {answer.sentences.map((sentence, index) => (
              <p key={index} className={`omi-library-qa-sentence${sentence.citations.length === 0 ? " is-uncited" : ""}`}>
                <span>{sentence.text}</span>
                {sentence.citations.length === 0
                  ? <span className="omi-library-qa-nocite">无出处</span>
                  : sentence.citations.map((citation, citeIndex) => {
                    const evidence = evidenceById.get(citation.evidenceId);
                    const number = citationNumber(packet && packet.requestId === answer.requestId ? packet.evidence : answer.evidence, citation);
                    return evidence
                      ? <button type="button" key={`${citation.evidenceId}-${citeIndex}`} className="omi-library-qa-cite" title={`${evidenceLabel(evidence)}\n「${citation.quote}」`} aria-label={`出处 E${number}：${evidenceLabel(evidence)}`} onClick={() => void openEvidence(evidence, citation.quote)}>E{number}</button>
                      : null;
                  })}
              </p>
            ))}
            {answer.limitations.length > 0 && <div className="omi-knowledge-result-group"><h3>限制</h3><ul>{answer.limitations.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
            {answer.rejectedCitations > 0 && <p className="omi-library-qa-hint">已丢弃 {answer.rejectedCitations} 处无法在原文中核对的引用。</p>}
            <p className="omi-reading-provider-note">{describeAnswerSource(answer.providerInfo, answer.usage)}</p>
          </section>
        )}
      </div>
    </aside>
  );
}
