import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import {
  readReadingAnalyses,
  saveAnalysisToCard,
  saveReadingAnalysis,
  validateResponse,
  sameSourcePage,
} from "../lib/readingAi";
import type {
  ReadingAiLaunch,
  ReadingAiResponse,
  ReadingAiTask,
  ReadingAnalysis,
  ReadingClaim,
  ReadingSource,
  UnderstandingCheck,
} from "../lib/readingAiTypes";
import { describeAnswerSource, describeDestination, type ModelSettingsView } from "../lib/modelSettings";
import { useReadingPresets } from "../lib/readingPresets";
import "./reading-assistant.css";

export interface ReadingAssistantProps {
  launch: ReadingAiLaunch;
  onClose: () => void;
  onOpenSource: (source: ReadingSource) => Promise<boolean>;
  /** Route the check tab to the v2 evidence-backed panel. */
  onCheckRequested?: (launch: ReadingAiLaunch) => void;
  /** Let the host protect native close/navigation while a prompt is dirty. */
  onDraftChange?: (dirty: boolean) => void;
  /** Let the host protect native close/navigation while an AI request runs. */
  onBusyChange?: (busy: boolean) => void;
  /** Open the model settings when no model is ready. */
  onOpenModelSettings?: () => void;
  /** 打开预设动作的编辑面板。 */
  onEditPresets?: () => void;
}

type AssistantMode = "ask" | "check";

interface StoredAnalysis extends ReadingAnalysis {
  saved?: boolean;
}

// Rust gives the request up to 240 seconds. Keep the panel alive slightly
// longer so a slow but valid response can finish before we suggest cancelling.
const REQUEST_TIMEOUT_MS = 250_000;

function fileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

function errorMessage(error: unknown): string {
  const text = String((error as { message?: unknown })?.message ?? error ?? "未知错误");
  return text.replace(/^Error:\s*/i, "").trim() || "未知错误";
}

function makeRequestId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return `reading-${id}`;
  } catch {
    // Older WebViews may not expose randomUUID.
  }
  return `reading-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function sourceKey(source: ReadingSource): string {
  return `${source.annotationId || source.path}:${source.pdf?.documentHash ?? ""}:${source.pdf?.page ?? ""}:${source.pdf?.textSource ?? ""}:${source.start}:${source.end}`;
}

function sourceLabel(source: ReadingSource): string {
  return `${fileName(source.path)}${source.pdf ? ` · 第 ${source.pdf.page} 页${source.pdf.textSource === "ocr" ? " · OCR 识别" : ""}` : ""}`;
}

function displayTime(timestamp: number): string {
  if (!timestamp) return "未知时间";
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type EvidenceAnchor = { source: ReadingSource; exact: boolean };

/**
 * 把一条引用定位到已提交选区里的子范围；重复出现时不猜。
 *
 * 🔴 只在 **quote（已提交的选区）** 里找精确定位：模块注释写的是
 *    「引用不在已提交选区中就失败」，而 prefix/suffix 只是选区外的上下文 ——
 *    在那里命中的引用不能被当成对选区原文的精确引用，
 *    否则「已打开这条出处」会把用户带到一段他没选过的文字上。
 *    落到上下文里的引用仍可点开，只是回到整个选区，并标注「回到选区」。
 */
function evidenceAnchor(source: ReadingSource, evidence: string): EvidenceAnchor {
  const needle = evidence.trim();
  if (!needle) return { source, exact: false };
  const candidates = [
    { text: source.quote, start: source.start },
    { text: source.prefix, start: source.start - source.prefix.length },
    { text: source.suffix, start: source.end },
  ].filter((candidate) => candidate.text.length > 0);
  const matches: Array<{ text: string; start: number; offset: number; inQuote: boolean }> = [];
  for (const candidate of candidates) {
    let from = 0;
    while (from <= candidate.text.length) {
      const offset = candidate.text.indexOf(needle, from);
      if (offset < 0) break;
      matches.push({ ...candidate, offset, inQuote: candidate.text === source.quote });
      from = offset + Math.max(1, needle.length);
    }
  }
  // 选区里恰好命中一次才算精确；上下文命中、或选区里出现多次，都退回选区。
  const inQuoteMatches = matches.filter((match) => match.inQuote);
  if (inQuoteMatches.length !== 1) return { source, exact: false };
  const match = inQuoteMatches[0];
  const contextBefore = match.text.slice(Math.max(0, match.offset - 64), match.offset);
  const contextAfter = match.text.slice(match.offset + needle.length, match.offset + needle.length + 64);
  return {
    exact: true,
    source: {
      ...source,
      quote: needle,
      start: match.start + match.offset,
      end: match.start + match.offset + needle.length,
      prefix: contextBefore,
      suffix: contextAfter,
    },
  };
}

/**
 * 🔴 前端这一侧的引用校验（收紧版）。
 *    readingAi 的 assertEvidenceReferences 只做「是不是三段锚点的子串」判断，
 *    于是「。」「的」这种一个字的引用照样通过 —— 全文命中几百处，
 *    「定位出处」根本无从谈起，模块注释承诺的强度并没有兑现。
 *    这里补一条硬规则：平凡引用直接判失败，而不是原样展示成可点击的出处。
 */
function assertUsableCitations(response: ReadingAiResponse): void {
  const trivial = /^[\p{P}\p{S}\s]+$/u;
  const offenders: string[] = [];
  const check = (list: ReadonlyArray<{ evidence?: readonly string[] }> | undefined) => {
    for (const item of list ?? []) {
      for (const raw of item.evidence ?? []) {
        const text = raw.trim();
        if (text.replace(/\s/g, "").length < 2 || trivial.test(text)) offenders.push(text);
      }
    }
  };
  check(response.result?.claims);
  check(response.result?.checks);
  if (offenders.length === 0) return;
  throw new Error(`引用「${offenders[0]}」太短，无法定位到原文；请让回答引用选区里连续的一段原文。`);
}

function claimTitle(kind: ReadingClaim["kind"]): string {
  if (kind === "source") return "原文明确";
  if (kind === "interpretation") return "AI 解释";
  return "额外推断";
}

function checkTitle(kind: UnderstandingCheck["kind"]): string {
  if (kind === "correct") return "理解正确";
  if (kind === "missing") return "遗漏了什么";
  if (kind === "misread") return "可能误读";
  return "材料不足";
}

export function ReadingAssistant({
  launch,
  onClose,
  onOpenSource,
  onCheckRequested,
  onDraftChange,
  onBusyChange,
  onOpenModelSettings,
  onEditPresets,
}: ReadingAssistantProps) {
  const { presets } = useReadingPresets();
  const panelRef = useRef<HTMLElement>(null);
  const launchKeyRef = useRef(sourceKey(launch.source));
  const requestGenerationRef = useRef(0);
  const activeRequestRef = useRef<string | null>(null);
  const timeoutRef = useRef<number | null>(null);
  const lastSubmittedRef = useRef<{ ask: string; check: string }>({
    ask: "",
    check: launch.understanding ?? "",
  });

  const [mode, setMode] = useState<AssistantMode>(launch.mode);
  const [question, setQuestion] = useState(launch.mode === "ask" ? launch.question ?? "" : "");
  const [understanding, setUnderstanding] = useState(launch.understanding ?? "");
  // 每次加一就发送一次当前问题：预设动作先写入问题，再在同一次渲染后发送。
  const [autoSubmitNonce, setAutoSubmitNonce] = useState(launch.mode === "ask" && launch.autoSubmit && launch.question?.trim() ? 1 : 0);
  const handledAutoSubmitRef = useRef(0);
  const [showContext, setShowContext] = useState(false);
  const [history, setHistory] = useState<ReadingAnalysis[]>([]);
  const [analysis, setAnalysis] = useState<StoredAnalysis | null>(null);
  const [pendingSave, setPendingSave] = useState<StoredAnalysis | null>(null);
  const [busy, setBusy] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [savingCard, setSavingCard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [draftEpoch, setDraftEpoch] = useState(0);
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [needsModelSetup, setNeedsModelSetup] = useState(false);

  // 只读本地设置文件，用来写清「发给谁」；不会调用模型。
  useEffect(() => {
    let alive = true;
    Promise.resolve()
      .then(() => api.modelSettingsGet())
      .then((view) => { if (alive) setModelView(view); })
      .catch(() => { /* 读不到时按默认 Codex 说明 */ });
    return () => { alive = false; };
  }, []);

  const source = launch.source;
  const sourceId = sourceKey(source);
  const launchAnalysisId = launch.analysisId;
  const response = analysis?.response ?? null;
  const resultTask = analysis?.task ?? null;
  const resultSource = resultTask?.source ?? source;
  const responseSource = resultSource;
  const resultMode = resultTask?.mode ?? mode;
  const resultUnderstanding = resultTask?.mode === "check" ? resultTask.understanding : "";
  const draftDirty = useMemo(() => {
    // draftEpoch is bumped after a successful model response. The input stays
    // visible, while close protection now reflects what was actually sent.
    void draftEpoch;
    // Submitted values are trimmed, so trailing whitespace alone is not a draft.
    return question.trim() !== lastSubmittedRef.current.ask.trim()
      || understanding.trim() !== lastSubmittedRef.current.check.trim();
  }, [draftEpoch, mode, question, understanding]);
  const protectedDraft = draftDirty || pendingSave !== null;
  const hostBusy = busy || canceling || savingCard;

  useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>("textarea, input, button")?.focus();
    return () => {
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      requestGenerationRef.current += 1;
      const requestId = activeRequestRef.current;
      activeRequestRef.current = null;
      if (requestId) void api.cancelReadingAi(requestId).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    onDraftChange?.(protectedDraft);
  }, [onDraftChange, protectedDraft]);

  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);

  useEffect(() => {
    onBusyChange?.(hostBusy);
  }, [hostBusy, onBusyChange]);

  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  // The host uses a stable key for every new launch. Keep the user's draft if
  // the same source object is recreated by a parent render.
  useEffect(() => {
    if (launchKeyRef.current === sourceId) return;
    launchKeyRef.current = sourceId;
    lastSubmittedRef.current = { ask: "", check: launch.understanding ?? "" };
    setMode(launch.mode);
    setQuestion(launch.mode === "ask" ? launch.question ?? "" : "");
    setUnderstanding(launch.understanding ?? "");
    setAnalysis(null);
    setPendingSave(null);
    setError(null);
    setSaveError(null);
    setStatusMessage(null);
    setDraftEpoch((value) => value + 1);
  }, [launch.mode, launch.question, launch.understanding, sourceId]);

  useEffect(() => {
    let alive = true;
    const readHistory = async () => {
      setLoadingHistory(true);
      try {
        // The service indexes by annotation id. Without one, read the typed
        // document and filter locally so another file's history never leaks
        // into this source panel.
        setHistoryError(null);
        const raw = await readReadingAnalyses(source.annotationId);
        const scoped = raw.filter((item) => {
          const itemSource = item.task.source;
          if (source.annotationId) {
            return itemSource.annotationId === source.annotationId
              || (!itemSource.annotationId && sameSourcePage(itemSource, source) && itemSource.quote === source.quote)
              || item.cardId === source.annotationId;
          }
          // A source without an annotation id must never render another
          // document's history, even if an older service returns all records.
          return sameSourcePage(itemSource, source) && itemSource.quote === source.quote;
        });
        const sorted = scoped.sort((a, b) => b.createdAt - a.createdAt);
        if (alive) {
          setHistory(sorted);
          if (launchAnalysisId) {
            const selected = sorted.find((item) => item.id === launchAnalysisId);
            if (selected) {
              setAnalysis({ ...selected, saved: true });
              setPendingSave(null);
              setError(null);
              setSaveError(null);
              setStatusMessage("已打开指定的历史分析；当前输入保持不变。");
            } else {
              setAnalysis(null);
              setStatusMessage("未找到这条历史分析；它可能已被删除或不属于当前出处。");
            }
          }
        }
      } catch (reason) {
        if (alive) setHistoryError(`历史分析读取失败：${errorMessage(reason)}。已保留当前已读记录，可稍后重试。`);
      } finally {
        if (alive) setLoadingHistory(false);
      }
    };
    void readHistory();
    return () => { alive = false; };
  }, [launchAnalysisId, sourceId, source.annotationId, source.path, source.quote]);

  const requestClose = useCallback(async () => {
    if (hostBusy) {
      setError(savingCard ? "正在保存，请稍候再关闭。" : "正在等待阅读 AI 返回，请先取消请求后再关闭。");
      return;
    }
    if (protectedDraft) {
      const pendingMessage = pendingSave
        ? "分析结果尚未保存到本地，确定放弃未保存结果吗？"
        : "当前输入尚未发送，确定放弃吗？";
      const confirmed = await confirmDialog(pendingMessage, {
        title: pendingSave ? "放弃未保存分析" : "放弃阅读 AI 草稿",
        kind: "warning",
      });
      if (!confirmed) return;
    }
    onClose();
  }, [hostBusy, onClose, pendingSave, protectedDraft, savingCard]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Esc during IME composition cancels the candidate, not the panel.
      if (event.key !== "Escape" || event.isComposing) return;
      if (!panelRef.current?.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      void requestClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [requestClose]);

  const navigateSource = useCallback(async (target: ReadingSource, successMessage = "已打开出处；请结合正文中的定位提示核对，引用依据是发送时的摘录。") => {
    if (hostBusy) return;
    try {
      const opened = await onOpenSource(target);
      if (!opened) {
        setError("未能定位原文：文件可能已被移动或删除。");
        return;
      }
      setError(null);
      setStatusMessage(successMessage);
    } catch (reason) {
      setError(`未能定位原文：${errorMessage(reason)}`);
    }
  }, [hostBusy, onOpenSource]);

  const selectHistory = useCallback(async (item: ReadingAnalysis) => {
    if (busy) return;
    if (pendingSave) {
      const confirmed = await confirmDialog("当前分析还没有保存到本地，切换历史会放弃这份结果，确定继续吗？", {
        title: "放弃未保存分析",
        kind: "warning",
      });
      if (!confirmed) return;
    }
    setAnalysis({ ...item, saved: true });
    setPendingSave(null);
    setError(null);
    setSaveError(null);
    setStatusMessage("已打开历史分析。原文和你的理解保持不变。");
  }, [busy, pendingSave]);

  const makeTask = useCallback((requestId: string): ReadingAiTask | null => {
    if (mode === "ask") {
      const value = question.trim();
      if (!value) {
        setError("请先写下想问的问题。");
        return null;
      }
      return { requestId, source, mode: "ask", question: value };
    }
    const value = understanding.trim();
    if (!value) {
      setError("请先写下你的理解，再进行检查。");
      return null;
    }
    return { requestId, source, mode: "check", understanding: value };
  }, [mode, question, source, understanding]);

  const clearTimeoutTimer = useCallback(() => {
    if (timeoutRef.current !== null) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const cancel = useCallback(async () => {
    if (!busy || canceling) return;
    const requestId = activeRequestRef.current;
    requestGenerationRef.current += 1;
    clearTimeoutTimer();
    setCanceling(true);
    setError(null);
    if (!requestId) {
      activeRequestRef.current = null;
      setBusy(false);
      setTimedOut(false);
      setCanceling(false);
      setStatusMessage("已取消本次请求。输入仍保留，可以修改后重试。");
      return;
    }
    try {
      await api.cancelReadingAi(requestId);
      activeRequestRef.current = null;
      setBusy(false);
      setTimedOut(false);
      setStatusMessage("已取消本次请求。输入仍保留，可以修改后重试。");
    } catch (reason) {
      // Keep the request marked busy: the backend may still be running, and
      // the user must be able to retry cancellation without a false success.
      activeRequestRef.current = requestId;
      setBusy(true);
      setError(`取消请求失败：${errorMessage(reason)}。请再次点击取消请求。`);
    } finally {
      setCanceling(false);
    }
  }, [busy, canceling, clearTimeoutTimer]);

  const saveAnalysis = useCallback(async (next: StoredAnalysis): Promise<boolean> => {
    try {
      const saved = await saveReadingAnalysis(next.task, next.response);
      const normalized = { ...saved, saved: true };
      setAnalysis(normalized);
      setPendingSave(null);
      setSaveError(null);
      setHistory((items) => [normalized, ...items.filter((item) => item.id !== normalized.id)]);
      return true;
    } catch (reason) {
      // The model response remains visible; retrying persistence must not call
      // the model again or duplicate the request.
      setPendingSave(next);
      setSaveError(`保存分析失败：${errorMessage(reason)}。可以直接重试保存。`);
      return false;
    }
  }, []);

  const submit = useCallback(async () => {
    if (busy) return;
    setError(null);
    setNeedsModelSetup(false);
    setSaveError(null);
    setStatusMessage(null);
    const requestId = makeRequestId();
    const task = makeTask(requestId);
    if (!task) return;
    if (pendingSave) {
      const confirmed = await confirmDialog("当前分析还没有保存到本地，重新发送会放弃这份结果，确定继续吗？", {
        title: "放弃未保存分析",
        kind: "warning",
      });
      if (!confirmed) return;
    }

    const generation = ++requestGenerationRef.current;
    activeRequestRef.current = requestId;
    setBusy(true);
    setTimedOut(false);
    timeoutRef.current = window.setTimeout(() => {
      if (requestGenerationRef.current !== generation) return;
      setTimedOut(true);
      setStatusMessage("请求时间较长，仍在等待模型；你可以取消并稍后重试。 ");
    }, REQUEST_TIMEOUT_MS);

    try {
      const status = await api.readingAiStatus();
      if (requestGenerationRef.current !== generation) return;
      if (!status.available) {
        setError(`阅读 AI 当前不可用（${status.provider.label}）：${status.detail || "请在模型设置里检查接入方式。"}`);
        setNeedsModelSetup(true);
        return;
      }

      const raw = await api.runReadingAi(task);
      if (requestGenerationRef.current !== generation) return;
      const checked = validateResponse(task, raw);
      // 🔴 前端再收紧一次：readingAi 只查「是不是锚点子串」，
      //    平凡引用（一个字、纯标点）在它那里能过，在这里被拦下。
      assertUsableCitations(checked);
      lastSubmittedRef.current[task.mode] = task.mode === "ask" ? task.question : task.understanding;
      setDraftEpoch((value) => value + 1);
      const next: StoredAnalysis = {
        id: `${requestId}-analysis`,
        task,
        response: checked,
        createdAt: Date.now(),
      };
      setAnalysis(next);
      await saveAnalysis(next);
      if (requestGenerationRef.current === generation) {
        setStatusMessage("分析完成。回答中的引用可以定位回原文。");
      }
    } catch (reason) {
      if (requestGenerationRef.current === generation) {
        setError(`阅读 AI 请求失败：${errorMessage(reason)}。输入已保留，可直接重试。`);
      }
    } finally {
      clearTimeoutTimer();
      if (requestGenerationRef.current === generation) {
        activeRequestRef.current = null;
        setBusy(false);
        setTimedOut(false);
      }
    }
  }, [busy, clearTimeoutTimer, makeTask, pendingSave, saveAnalysis]);

  useEffect(() => {
    if (autoSubmitNonce === handledAutoSubmitRef.current) return;
    handledAutoSubmitRef.current = autoSubmitNonce;
    void submit();
  }, [autoSubmitNonce, submit]);

  const runPreset = useCallback((prompt: string) => {
    if (busy) return;
    setMode("ask");
    setQuestion(prompt);
    setAutoSubmitNonce((value) => value + 1);
  }, [busy]);

  const retrySave = useCallback(async () => {
    if (!pendingSave || busy) return;
    setSaveError(null);
    await saveAnalysis(pendingSave);
  }, [busy, pendingSave, saveAnalysis]);

  const saveCard = useCallback(async () => {
    if (!analysis || savingCard || pendingSave) return;
    setSavingCard(true);
    setSaveError(null);
    try {
      const card = await saveAnalysisToCard(analysis.id);
      // The user may have opened another history item while this was saving.
      setAnalysis((current) => current?.id === analysis.id ? { ...current, cardId: card.id } : current);
      setHistory((items) => items.map((item) => item.id === analysis.id ? { ...item, cardId: card.id } : item));
      setStatusMessage("已保存到思考卡片；不会覆盖你的理解或已有笔记。 ");
    } catch (reason) {
      setSaveError(`保存到思考卡片失败：${errorMessage(reason)}。可以重试，不会重新调用 AI。`);
    } finally {
      setSavingCard(false);
    }
  }, [analysis, pendingSave, savingCard]);

  const openEvidence = useCallback((evidence: string) => {
    const anchor = evidenceAnchor(responseSource, evidence);
    void navigateSource(anchor.source, anchor.exact
      ? "已打开这条出处；请结合正文中的定位提示核对。"
      : "这条出处在摘录中不唯一，已回到原文选区。请结合上下文核对。");
  }, [navigateSource, responseSource]);

  const claimsByKind = useMemo(() => {
    const groups = new Map<ReadingClaim["kind"], ReadingClaim[]>();
    for (const claim of response ? response.result.claims : []) {
      const group = groups.get(claim.kind) ?? [];
      group.push(claim);
      groups.set(claim.kind, group);
    }
    return groups;
  }, [response]);

  const requestLabel = mode === "ask" ? "发送问答" : "检查我的理解";

  return (
    <aside className="omi-reading-assistant" ref={panelRef} role="dialog" aria-label="阅读 AI 助手">
      <header className="omi-reading-assistant-header">
        <div>
          <p className="omi-reading-kicker">READING AI</p>
          <h2>把这段内容读懂</h2>
        </div>
        <button className="omi-reading-close" type="button" onClick={() => void requestClose()} aria-label="关闭阅读 AI">×</button>
      </header>

      <div className="omi-reading-tabs" role="tablist" aria-label="阅读 AI 模式">
        <button type="button" role="tab" aria-selected={mode === "ask"} className={mode === "ask" ? "is-active" : ""} onClick={() => { if (!busy) setMode("ask"); }}>解释这段</button>
        <button type="button" role="tab" aria-selected={mode === "check"} className={mode === "check" ? "is-active" : ""} onClick={() => { if (busy) return; if (onCheckRequested) { onCheckRequested({ source, mode: "check", scope: "selection", understanding: understanding || launch.understanding || "" }); return; } setMode("check"); }}>检查理解</button>
      </div>

      <div className="omi-reading-scroll">
        <section className="omi-reading-source" aria-label="本次引用来源">
          <div className="omi-reading-source-head">
            <div>
              <span className="omi-reading-source-file" title={source.path}>{sourceLabel(source)}</span>
              {source.heading && <span className="omi-reading-source-heading">{source.heading}</span>}
            </div>
            <button type="button" className="omi-reading-source-link" onClick={() => void navigateSource(source)} disabled={hostBusy}>回到原文</button>
          </div>
          <blockquote>{source.quote}</blockquote>
          <p className="omi-reading-disclaimer">点击发送后，会把这里展示的文件名、标题、摘录与输入提交给{describeDestination(modelView, "reading")}；不会修改原文。</p>
          {source.pdf?.textSource === "ocr" && <p className="omi-reading-disclaimer">这段文字由本机 OCR 识别，可能有错字或阅读顺序偏差，请先对照扫描页核对。</p>}
          <button type="button" className="omi-reading-context-toggle" onClick={() => setShowContext((value) => !value)} aria-expanded={showContext}>
            {showContext ? "收起发送范围" : "查看完整发送范围"}<span aria-hidden="true">{showContext ? "⌃" : "⌄"}</span>
          </button>
          {showContext && <div className="omi-reading-context" aria-label="透明发送范围">
            <div><b>前文</b><p>{source.prefix || "（没有发送前文）"}</p></div>
            <div><b>选中摘录</b><p>{source.quote}</p></div>
            <div><b>后文</b><p>{source.suffix || "（没有发送后文）"}</p></div>
          </div>}
        </section>

        {mode === "ask" && (presets.length > 0 || onEditPresets) && (
          <div className="omi-reading-presets" role="group" aria-label="预设动作">
            {presets.map((preset) => (
              <button type="button" key={preset.id} className="omi-reading-preset" title={preset.prompt} onClick={() => runPreset(preset.prompt)} disabled={hostBusy}>{preset.label}</button>
            ))}
            {onEditPresets && <button type="button" className="omi-reading-preset is-quiet" onClick={onEditPresets} disabled={hostBusy}>编辑动作</button>}
          </div>
        )}

        {mode === "ask" ? (
          <label className="omi-reading-input-label" htmlFor="reading-ai-question">
            <span>我想问</span>
            <textarea id="reading-ai-question" aria-label="我的问题" value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="解释这段的关键意思与适用条件" disabled={busy} rows={3} />
          </label>
        ) : (
          <label className="omi-reading-input-label" htmlFor="reading-ai-understanding">
            <span>我的理解</span>
            <textarea id="reading-ai-understanding" aria-label="我的理解" value={understanding} onChange={(event) => setUnderstanding(event.target.value)} placeholder="用自己的话写下你理解的意思…" disabled={busy} rows={4} />
            <small>原话会单独保留，AI 只会检查你的理解，不会替你改写。</small>
          </label>
        )}

        <div className="omi-reading-actions">
          <button type="button" className="omi-reading-submit" onClick={() => void submit()} disabled={busy}>{busy ? (timedOut ? "等待中…" : "正在分析…") : requestLabel}</button>
          {busy && <button type="button" className="omi-reading-cancel" onClick={() => void cancel()}>取消请求</button>}
        </div>

        {error && <div className="omi-reading-error" role="alert">{error}{needsModelSetup && onOpenModelSettings && <button type="button" className="omi-reading-error-action" onClick={onOpenModelSettings}>打开模型设置</button>}</div>}
        {statusMessage && !error && <div className="omi-reading-status">{statusMessage}</div>}

        {mode === "check" && understanding.trim() && !analysis && <section className="omi-reading-my-understanding">
          <h3>我的理解</h3>
          <p>{understanding}</p>
        </section>}

        {response && analysis && <section className="omi-reading-result" aria-label="阅读 AI 结果">
          <div className="omi-reading-result-head"><span>本次结果</span><time>{displayTime(analysis.createdAt)}</time></div>
          <div className="omi-reading-result-source"><span>回答依据 · {sourceLabel(resultSource)}</span><blockquote>{resultSource.quote}</blockquote></div>
          <div className="omi-reading-answer">{response.result.answer}</div>
          {(["source", "interpretation", "inference"] as ReadingClaim["kind"][]).map((kind) => {
            const claims = claimsByKind.get(kind) ?? [];
            if (claims.length === 0) return null;
            return <div className="omi-reading-claim-group" key={kind}><h3>{claimTitle(kind)}</h3>{claims.map((claim, index) => <article key={`${kind}-${index}`} className="omi-reading-claim"><p>{claim.text}</p>{claim.evidence?.map((evidence, evidenceIndex) => { const anchor = evidenceAnchor(responseSource, evidence); return <button type="button" className="omi-reading-evidence" key={`${evidenceIndex}-${evidence}`} onClick={() => openEvidence(evidence)} title={anchor.exact ? "精准定位这条出处" : "出处在当前摘录中不唯一，回到原文选区核对"}>出处：{evidence}{anchor.exact ? "" : "（回到选区）"}</button>; })}</article>)}</div>;
          })}
          {resultMode === "check" && <section className="omi-reading-my-understanding omi-reading-result-understanding"><h3>当时的我的理解</h3><p>{resultUnderstanding}</p></section>}
          {resultMode === "check" && response.result.checks.length > 0 && <div className="omi-reading-checks"><h3>理解检查</h3>{response.result.checks.map((check, index) => <article className={`omi-reading-check is-${check.kind}`} key={`${check.kind}-${index}`}><strong>{checkTitle(check.kind)}</strong><p>{check.text}</p>{check.suggestion && <small>{check.suggestion}</small>}{check.evidence?.map((evidence, evidenceIndex) => { const anchor = evidenceAnchor(responseSource, evidence); return <button type="button" className="omi-reading-evidence" key={`${evidenceIndex}-${evidence}`} onClick={() => openEvidence(evidence)} title={anchor.exact ? "精准定位这条出处" : "出处在当前摘录中不唯一，回到原文选区核对"}>出处：{evidence}{anchor.exact ? "" : "（回到选区）"}</button>; })}</article>)}</div>}
          {response.result.questions?.length > 0 && <div className="omi-reading-extra"><h3>还可以追问</h3><ul>{response.result.questions.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
          {response.result.limitations?.length > 0 && <div className="omi-reading-extra"><h3>材料边界</h3><ul>{response.result.limitations.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}
          <p className="omi-reading-verification-note">出处可定位，不代表观点已被外部核验。</p>
          <p className="omi-reading-provider-note">{describeAnswerSource(response.providerInfo, response.usage)}</p>
          <div className="omi-reading-result-actions">
            <button type="button" onClick={() => void saveCard()} disabled={savingCard || Boolean(analysis.cardId) || pendingSave !== null}>{analysis.cardId ? "已保存为思考卡片" : pendingSave ? "先保存分析" : savingCard ? "正在保存…" : "保存到思考卡片"}</button>
            {pendingSave && <button type="button" onClick={() => void retrySave()} disabled={busy}>重试保存分析</button>}
          </div>
          {saveError && <div className="omi-reading-save-error" role="status">{saveError}</div>}
        </section>}

        <section className="omi-reading-history" aria-label="历史分析">
          <div className="omi-reading-history-head"><h3>这段的历史分析</h3>{loadingHistory && <span>读取中…</span>}</div>
          {historyError && <p className="omi-reading-history-error" role="status">{historyError}</p>}
          {history.length === 0 && !loadingHistory && !historyError && !launchAnalysisId ? <p className="omi-reading-empty">还没有历史分析。完成一次问答或理解检查后会保存在这里。</p> : history.map((item) => <button type="button" className={`omi-reading-history-item${analysis?.id === item.id ? " is-active" : ""}`} key={item.id} onClick={() => void selectHistory(item)}><span>{item.task.mode === "ask" ? "解释这段" : "检查理解"}</span><time>{displayTime(item.createdAt)}</time><small>{item.task.mode === "ask" ? item.task.question : item.task.understanding}</small></button>)}
        </section>
      </div>
    </aside>
  );
}

export default ReadingAssistant;
