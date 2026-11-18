import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import type { Evidence } from "../lib/knowledgeTypes";
import type { ReadingAiLaunch, ReadingAiStatus, ReadingSource, ReadingSourceOpenOptions } from "../lib/readingAiTypes";
import { describeAnswerSource, describeDestination, type ModelSettingsView } from "../lib/modelSettings";
import { sourceFromEvidence } from "../lib/evidenceSource";
import { citationNumber, citedSentenceCount, evidenceLabel, type AnswerCitation, type LibraryQaPacket } from "../lib/libraryQa";
import { historyForPrompt, loadDocChat, saveDocChat, SELECTION_EVIDENCE_ID, type DocChatContext, type DocChatTurn } from "../lib/docChat";
import { knowledgeEnsureDocument } from "../lib/knowledgeService";
import { useReadingPresets } from "../lib/readingPresets";
import "./knowledge.css";
import "./library-qa.css";
import "./reading-assistant.css";
import "./doc-chat.css";

export interface DocChatPanelProps {
  /** `source.path` 是对话所属的文档；`source.quote` 非空时作为引用的选区。 */
  launch: ReadingAiLaunch;
  onClose: () => void;
  onOpenSource: (source: ReadingSource, options?: ReadingSourceOpenOptions) => Promise<boolean>;
  onOpenModelSettings?: () => void;
  onEditPresets?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

type Stage = "idle" | "extracting" | "retrieving" | "confirm" | "asking";

interface Pending {
  question: string;
  selection: ReadingSource | null;
  packet: LibraryQaPacket | null;
}

const QUOTE_PREVIEW = 120;

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message.replace(/^Error:\s*/i, "");
  return String(error ?? "未知错误").replace(/^Error:\s*/i, "");
}

function makeRequestId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return `doc-chat-${id}`;
  } catch { /* 老版本 WebView 没有 randomUUID。 */ }
  return `doc-chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > QUOTE_PREVIEW ? `${flat.slice(0, QUOTE_PREVIEW)}…` : flat;
}

export function DocChatPanel({ launch, onClose, onOpenSource, onOpenModelSettings, onEditPresets, onBusyChange }: DocChatPanelProps) {
  const path = launch.source.path;
  const { presets } = useReadingPresets();
  const [turns, setTurns] = useState<DocChatTurn[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [selection, setSelection] = useState<ReadingSource | null>(launch.source.quote ? launch.source : null);
  const [question, setQuestion] = useState(launch.mode === "ask" ? launch.question ?? "" : "");
  const [status, setStatus] = useState<ReadingAiStatus | null>(null);
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [pending, setPending] = useState<Pending | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [offlinePacket, setOfflinePacket] = useState<LibraryQaPacket | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const aliveRef = useRef(true);
  const askingRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const autoSubmittedRef = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const turnsRef = useRef<DocChatTurn[] | null>(null);
  turnsRef.current = turns;

  const busy = stage !== "idle" && stage !== "confirm";
  const offline = status !== null && !status.available;

  useEffect(() => { onBusyChange?.(stage === "asking"); }, [onBusyChange, stage]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);

  // 只读本地：对话记录、模型配置与可用性。都不联网。
  useEffect(() => {
    aliveRef.current = true;
    loadDocChat(path)
      .then((items) => { if (aliveRef.current) setTurns(items); })
      .catch((reason) => {
        if (!aliveRef.current) return;
        setTurns([]);
        setLoadError(`读取对话记录失败：${errorMessage(reason)}。本次对话不会保存，原文件保持不变。`);
      });
    api.readingAiStatus()
      .then((value) => { if (aliveRef.current) setStatus(value); })
      .catch((reason) => { if (aliveRef.current) setStatus({ available: false, provider: { kind: "codex", label: "未知", model: null }, version: null, detail: errorMessage(reason) }); });
    api.modelSettingsGet()
      .then((view) => { if (aliveRef.current) setModelView(view); })
      .catch(() => { /* 读不到时按默认说明 */ });
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
      const asking = askingRef.current;
      if (asking) void api.cancelReadingAi(asking).catch(() => {});
    };
  }, [path]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [turns?.length, pending, stage]);

  const finishTurn = useCallback(async (turn: DocChatTurn) => {
    const next = [...(turnsRef.current ?? []), turn];
    turnsRef.current = next;
    setTurns(next);
    if (loadError) return;
    try {
      const kept = await saveDocChat(path, next);
      if (aliveRef.current && kept.length !== next.length) { turnsRef.current = kept; setTurns(kept); }
      if (aliveRef.current) setSaveError(null);
    } catch (reason) {
      if (aliveRef.current) setSaveError(`对话记录保存失败：${errorMessage(reason)}`);
    }
  }, [loadError, path]);

  const askModel = useCallback(async (text: string, context: DocChatContext, packet: LibraryQaPacket | null, turnSelection: ReadingSource | null) => {
    const generation = ++generationRef.current;
    const requestId = packet?.requestId ?? makeRequestId();
    setError(null);
    setStage("asking");
    setPending({ question: text, selection: turnSelection, packet });
    askingRef.current = requestId;
    try {
      const answer = await api.docChatAsk({ requestId, question: text, history: historyForPrompt(turnsRef.current ?? []), context });
      if (!aliveRef.current || generation !== generationRef.current) return;
      setQuestion("");
      setPending(null);
      await finishTurn({ id: requestId, createdAt: Date.now(), question: text, selection: turnSelection, answer });
    } catch (reason) {
      if (aliveRef.current && generation === generationRef.current) {
        setError(errorMessage(reason));
        setPending(null);
      }
    } finally {
      if (askingRef.current === requestId) askingRef.current = null;
      if (aliveRef.current && generation === generationRef.current) { setStage("idle"); setCanceling(false); }
    }
  }, [finishTurn]);

  const send = useCallback(async (override?: string) => {
    const text = (override ?? question).trim();
    if (!text || busy || turns === null || status === null) return;
    if (override !== undefined) setQuestion(override);
    setError(null);
    setOfflinePacket(null);
    if (selection) {
      if (offline) { setError("没有可用的模型，无法回答这段选区的问题。"); return; }
      await askModel(text, { kind: "selection", source: selection }, null, selection);
      return;
    }
    const generation = ++generationRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setPending({ question: text, selection: null, packet: null });
    setStage("extracting");
    try {
      await knowledgeEnsureDocument(path, { signal: controller.signal, priority: true, allowPartial: false });
      if (!aliveRef.current || generation !== generationRef.current) return;
      setStage("retrieving");
      const packet = await api.docChatRetrieve(makeRequestId(), { question: text, path, maxEvidence: 0 });
      if (!aliveRef.current || generation !== generationRef.current) return;
      if (offline) {
        setOfflinePacket(packet);
        setPending(null);
        setStage("idle");
        return;
      }
      setPending({ question: text, selection: null, packet });
      setSelected(new Set(packet.evidence.map((item) => item.id)));
      setStage("confirm");
    } catch (reason) {
      if (!aliveRef.current || generation !== generationRef.current) return;
      setError(controller.signal.aborted ? "已取消。" : `检索失败：${errorMessage(reason)}`);
      setPending(null);
      setStage("idle");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [askModel, busy, offline, path, question, selection, status, turns]);

  // 预设动作：面板打开、记录与模型状态就绪后自动发送一次。
  useEffect(() => {
    if (autoSubmittedRef.current || !launch.autoSubmit || !launch.question || turns === null || status === null) return;
    autoSubmittedRef.current = true;
    void send(launch.question);
  }, [launch.autoSubmit, launch.question, send, status, turns]);

  const confirmSend = useCallback(async () => {
    if (!pending?.packet || stage !== "confirm") return;
    const ids = pending.packet.evidence.filter((item) => selected.has(item.id)).map((item) => item.id);
    if (ids.length === 0) return;
    await askModel(pending.question, { kind: "passages", selectedEvidenceIds: ids }, pending.packet, null);
  }, [askModel, pending, selected, stage]);

  const cancel = useCallback(async () => {
    if (stage === "confirm") {
      generationRef.current += 1;
      setPending(null);
      setStage("idle");
      return;
    }
    if (stage === "extracting" || stage === "retrieving") {
      generationRef.current += 1;
      abortRef.current?.abort();
      setPending(null);
      setStage("idle");
      setError("已取消。");
      return;
    }
    const requestId = askingRef.current;
    if (!requestId) return;
    setCanceling(true);
    try { await api.cancelReadingAi(requestId); } catch { /* 请求已结束时取消会失败，忽略。 */ }
  }, [stage]);

  const requestClose = useCallback(async () => {
    if (stage !== "idle") await cancel();
    onClose();
  }, [cancel, onClose, stage]);

  const clearHistory = useCallback(async () => {
    if (!turns || turns.length === 0 || busy || loadError) return;
    const ok = await confirmDialog(`清空「${fileName(path)}」的 ${turns.length} 轮对话？清空后不能恢复。`, { title: "清空对话", kind: "warning", okLabel: "清空", cancelLabel: "保留" });
    if (!ok || !aliveRef.current) return;
    try {
      await saveDocChat(path, []);
      if (aliveRef.current) { turnsRef.current = []; setTurns([]); setSaveError(null); }
    } catch (reason) {
      if (aliveRef.current) setSaveError(`清空失败：${errorMessage(reason)}`);
    }
  }, [busy, loadError, path, turns]);

  const openEvidence = useCallback(async (evidence: Evidence, quote?: string) => {
    const opened = await onOpenSource(sourceFromEvidence(evidence, quote), { focusExpectedHash: evidence.docHash });
    if (!opened && aliveRef.current) setError("未能定位原文：文件可能已被移动或删除。");
  }, [onOpenSource]);

  const openSelection = useCallback(async (source: ReadingSource) => {
    const opened = await onOpenSource(source);
    if (!opened && aliveRef.current) setError("未能定位原文：文件可能已被移动或修改。");
  }, [onOpenSource]);

  const toggleEvidence = (id: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  };

  const selectedCount = useMemo(() => pending?.packet?.evidence.filter((item) => selected.has(item.id)).length ?? 0, [pending, selected]);
  const destination = describeDestination(modelView, "reading");
  const ready = turns !== null && status !== null;

  const renderCitation = (turn: DocChatTurn, citation: AnswerCitation, key: string) => {
    if (citation.evidenceId === SELECTION_EVIDENCE_ID) {
      if (!turn.selection) return null;
      const source = turn.selection;
      return <button type="button" key={key} className="omi-library-qa-cite" title={`选区\n「${citation.quote}」`} aria-label="出处：选区" onClick={() => void openSelection(source)}>选区</button>;
    }
    const evidence = turn.answer.evidence.find((item) => item.id === citation.evidenceId);
    if (!evidence) return null;
    const number = citationNumber(turn.answer.evidence, citation);
    return <button type="button" key={key} className="omi-library-qa-cite" title={`${evidenceLabel(evidence)}\n「${citation.quote}」`} aria-label={`出处 E${number}：${evidenceLabel(evidence)}`} onClick={() => void openEvidence(evidence, citation.quote)}>E{number}</button>;
  };

  const renderQuestion = (text: string, source: ReadingSource | null) => (
    <div className="omi-doc-chat-question">
      {source && <button type="button" className="omi-doc-chat-quote" onClick={() => void openSelection(source)} title="回到选区">「{preview(source.quote)}」</button>}
      <p>{text}</p>
    </div>
  );

  return (
    <aside className="omi-reading-assistant omi-doc-chat-panel" role="dialog" aria-label="文档对话">
      <header className="omi-reading-assistant-header">
        <div><p className="omi-reading-kicker">DOCUMENT CHAT</p><h2 title={path}>{fileName(path)}</h2></div>
        <div className="omi-doc-chat-header-actions">
          <button type="button" className="tool-btn" onClick={() => void clearHistory()} disabled={!turns?.length || busy || loadError !== null}>清空对话</button>
          <button type="button" className="omi-reading-close" onClick={() => void requestClose()} aria-label="关闭文档对话">×</button>
        </div>
      </header>

      <div className="omi-reading-scroll">
        <section className="omi-ai-entry-guide" aria-label="文档对话说明">
          <strong>只和这篇文档对话</strong>
          <p>引用选区时，只发送选区及其前后文。不引用选区时，先在本机检索这篇文档，你确认后才把片段发给{offline ? "模型" : destination}。</p>
        </section>

        {loadError && <div className="omi-reading-error" role="alert">{loadError}</div>}
        {offline && (
          <div className="omi-library-qa-offline" role="status">
            <strong>没有可用的模型：只能检索并列出相关片段。</strong>
            <span>{status?.detail}</span>
            {onOpenModelSettings && <button type="button" className="omi-reading-error-action" onClick={onOpenModelSettings}>打开模型设置</button>}
          </div>
        )}

        {turns === null ? <p className="omi-reading-empty">正在读取对话记录…</p>
          : turns.length === 0 && !pending && <p className="omi-reading-empty">还没有对话。可以问这篇文档的任何问题，或先在原文里选中一段再问。</p>}

        <ol className="omi-doc-chat-turns">
          {(turns ?? []).map((turn) => (
            <li key={turn.id} className="omi-doc-chat-turn">
              {renderQuestion(turn.question, turn.selection)}
              <section className="omi-knowledge-result omi-library-qa-answer" aria-label="回答">
                <div className="omi-knowledge-result-head"><span>回答</span><span>{citedSentenceCount(turn.answer)}/{turn.answer.sentences.length} 句有出处</span></div>
                {turn.answer.sentences.map((sentence, index) => (
                  <p key={index} className={`omi-library-qa-sentence${sentence.citations.length === 0 ? " is-uncited" : ""}`}>
                    <span>{sentence.text}</span>
                    {sentence.citations.length === 0
                      ? <span className="omi-library-qa-nocite">无出处</span>
                      : sentence.citations.map((citation, citeIndex) => renderCitation(turn, citation, `${citation.evidenceId}-${citeIndex}`))}
                  </p>
                ))}
                {turn.answer.limitations.length > 0 && <div className="omi-knowledge-result-group"><h3>限制</h3><ul>{turn.answer.limitations.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
                {turn.answer.rejectedCitations > 0 && <p className="omi-library-qa-hint">已丢弃 {turn.answer.rejectedCitations} 处无法在原文中核对的引用。</p>}
                {turn.answer.evidence.length > 0 && (
                  <details className="omi-doc-chat-sent">
                    <summary>发送了 {turn.answer.evidence.length} 段原文</summary>
                    <ol className="omi-library-qa-evidence-list">
                      {turn.answer.evidence.map((evidence, index) => (
                        <li key={evidence.id}>
                          <div className="omi-library-qa-evidence-head">
                            <span className="omi-library-qa-evidence-index">E{index + 1}</span>
                            <span className="omi-library-qa-evidence-label">{evidenceLabel(evidence)}</span>
                            <button type="button" className="omi-reading-source-link" onClick={() => void openEvidence(evidence)}>打开原文</button>
                          </div>
                          <p>{evidence.text}</p>
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
                <p className="omi-reading-provider-note">{describeAnswerSource(turn.answer.providerInfo, turn.answer.usage)}</p>
              </section>
            </li>
          ))}

          {pending && (
            <li className="omi-doc-chat-turn is-pending">
              {renderQuestion(pending.question, pending.selection)}
              {stage === "extracting" && <p className="omi-reading-empty" role="status">正在提取这篇文档的正文…</p>}
              {stage === "retrieving" && <p className="omi-reading-empty" role="status">正在本机检索这篇文档…</p>}
              {stage === "asking" && <p className="omi-reading-empty" role="status">正在等待回答…</p>}
              {stage === "confirm" && pending.packet && (
                <section className="omi-knowledge-evidence-box omi-library-qa-evidence" aria-label="拟发送的片段">
                  <div className="omi-knowledge-evidence-heading"><div>
                    <h3>拟发送的片段</h3>
                    <p>{pending.packet.evidence.length} 段候选 · 已勾选 {selectedCount} 段 · {pending.packet.semantic ? "关键词 + 语义检索" : "仅关键词检索"}</p>
                    <small>证据输入估算约 {pending.packet.estimatedTokens.toLocaleString()} tokens。取消勾选的片段不会发送。</small>
                  </div></div>
                  {pending.packet.gaps.length > 0 && <div className="omi-knowledge-coverage-note">{pending.packet.gaps.map((gap, index) => <span key={`${gap.kind}-${index}`}>{gap.detail}</span>)}</div>}
                  {pending.packet.evidence.length === 0
                    ? <p className="omi-reading-empty">这篇文档里没有找到相关片段。可以换个说法，或选中一段原文再问。</p>
                    : <ol className="omi-library-qa-evidence-list">
                      {pending.packet.evidence.map((evidence, index) => (
                        <li key={evidence.id} className={selected.has(evidence.id) ? "" : "is-excluded"}>
                          <div className="omi-library-qa-evidence-head">
                            <input type="checkbox" aria-label={`发送片段 ${index + 1}`} checked={selected.has(evidence.id)} onChange={(event) => toggleEvidence(evidence.id, event.target.checked)} />
                            <span className="omi-library-qa-evidence-index">E{index + 1}</span>
                            <span className="omi-library-qa-evidence-label">{evidenceLabel(evidence)}</span>
                            <button type="button" className="omi-reading-source-link" onClick={() => void openEvidence(evidence)}>打开原文</button>
                          </div>
                          <p>{evidence.text}</p>
                        </li>
                      ))}
                    </ol>}
                  <div className="omi-reading-actions">
                    {pending.packet.evidence.length > 0 && <button type="button" className="omi-reading-submit" onClick={() => void confirmSend()} disabled={selectedCount === 0}>确认发送 {selectedCount} 段</button>}
                    <button type="button" className="omi-reading-cancel" onClick={() => void cancel()}>不发送</button>
                  </div>
                </section>
              )}
            </li>
          )}
        </ol>

        {offlinePacket && (
          <section className="omi-knowledge-evidence-box omi-library-qa-evidence" aria-label="本机检索到的片段">
            <div className="omi-knowledge-evidence-heading"><div><h3>本机检索到的片段</h3><p>问题：{offlinePacket.question}</p></div></div>
            {offlinePacket.evidence.length === 0
              ? <p className="omi-reading-empty">这篇文档里没有找到相关片段。</p>
              : <ol className="omi-library-qa-evidence-list">
                {offlinePacket.evidence.map((evidence, index) => (
                  <li key={evidence.id}>
                    <div className="omi-library-qa-evidence-head">
                      <span className="omi-library-qa-evidence-index">E{index + 1}</span>
                      <span className="omi-library-qa-evidence-label">{evidenceLabel(evidence)}</span>
                      <button type="button" className="omi-reading-source-link" onClick={() => void openEvidence(evidence)}>打开原文</button>
                    </div>
                    <p>{evidence.text}</p>
                  </li>
                ))}
              </ol>}
          </section>
        )}

        {error && <div className="omi-reading-error" role="alert">{error}</div>}
        {saveError && <div className="omi-reading-error" role="alert">{saveError}</div>}
        <div ref={endRef} />
      </div>

      <footer className="omi-doc-chat-composer">
        {selection && (
          <div className="omi-doc-chat-selection">
            <span className="omi-doc-chat-selection-label">引用选区</span>
            <button type="button" className="omi-doc-chat-quote" onClick={() => void openSelection(selection)} title="回到选区">「{preview(selection.quote)}」</button>
            <button type="button" className="omi-doc-chat-selection-remove" onClick={() => setSelection(null)} disabled={busy} aria-label="不引用选区，改为检索全文">×</button>
          </div>
        )}
        {selection && presets.length > 0 && (
          <div className="omi-reading-presets" aria-label="预设动作">
            {presets.map((preset) => (
              <button type="button" key={preset.id} className="omi-reading-preset" onClick={() => void send(preset.prompt)} disabled={!ready || busy || stage === "confirm" || offline} title={preset.prompt}>{preset.label}</button>
            ))}
            {onEditPresets && <button type="button" className="omi-reading-preset is-quiet" onClick={onEditPresets}>编辑动作</button>}
          </div>
        )}
        <label className="omi-reading-input-label" htmlFor="doc-chat-question">
          <span>{selection ? "问这段选区" : "问这篇文档"}</span>
          <textarea id="doc-chat-question" value={question} onChange={(event) => setQuestion(event.target.value)} rows={3} disabled={busy || stage === "confirm"}
            placeholder={selection ? "例如：这段话的前提是什么？" : "例如：作者的主要结论是什么？"}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); } }} />
        </label>
        <div className="omi-reading-actions">
          <button type="button" className="omi-reading-submit" onClick={() => void send()} disabled={!ready || busy || stage === "confirm" || !question.trim() || (offline && selection !== null)}>
            {selection ? "发送" : offline ? "检索片段" : "检索并预览"}
          </button>
          {busy && <button type="button" className="omi-reading-cancel" onClick={() => void cancel()} disabled={canceling}>{canceling ? "正在取消…" : "取消"}</button>}
        </div>
      </footer>
    </aside>
  );
}
