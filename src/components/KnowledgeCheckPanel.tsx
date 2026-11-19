import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import type {
  CheckTask,
  CheckResponse,
  CheckAssemblyPreview,
  Document,
  DeepBatch,
  DeepJob,
  DeepBudget,
  DeepJobStatus,
  DeepAttempt,
  Evidence,
  Library,
  RetrievalPacket,
  RetrievalMode,
  SourceVersion,
  CoverageGap,
} from "../lib/knowledgeTypes";
import {
  knowledgeEnsureDocument,
  type KnowledgeQueueStatus,
  knowledgeSubscribe,
} from "../lib/knowledgeService";
import {
  deleteKnowledgeCheck,
  makeKnowledgeCheckRecord,
  readKnowledgeChecks,
  runKnowledgeCheck,
  saveKnowledgeCheck,
  validateKnowledgeCheck,
  type KnowledgeCheckRecord,
} from "../lib/knowledgeChecks";
import { createDeepJob, readDeepJobs, saveDeepJob } from "../lib/knowledgeDeepJobs";
import { readCheckRevisionsForCheck, saveCheckRevision, setCheckRevisionCard, type KnowledgeCheckRevision } from "../lib/checkRevisions";
import { exportKnowledgeChecksMarkdown } from "../lib/checkExport";
import type { ReadingAiLaunch, ReadingSource, ReadingSourceOpenOptions } from "../lib/readingAiTypes";
import { describeDestination, type ModelSettingsView } from "../lib/modelSettings";
import { sourceFromEvidence } from "../lib/evidenceSource";
import { cardFromCheck } from "../lib/cardSources";
import { createStudyCards, readStudyCards } from "../lib/studyCards";
import type { UnderstandingCheckV2 } from "../lib/knowledgeTypes";
import "./knowledge.css";

export interface KnowledgeCheckPanelProps {
  launch: ReadingAiLaunch;
  onClose: () => void;
  onOpenSource: (source: ReadingSource, options?: ReadingSourceOpenOptions) => Promise<boolean>;
  onDraftChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
}

type PanelStage = "idle" | "extracting" | "retrieving" | "checking" | "saving" | "deepPreparing" | "deepRunning";

const SELECTION_BUDGET = { firstRoundInputTokens: 8_000, cumulativeInputTokens: 16_000, maxAppCalls: 2 as const };
const DOCUMENT_BUDGET = { firstRoundInputTokens: 16_000, cumulativeInputTokens: 32_000, maxAppCalls: 2 as const };
const CROSS_CHAPTER_SECTION_ID = "__cross_chapter__";
const CROSS_CHAPTER_ESTIMATE = 6_144;
const DEEP_PROMPT_OVERHEAD = 4_096;

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message.replace(/^Error:\s*/i, "");
  return String(error ?? "未知错误").replace(/^Error:\s*/i, "");
}

function makeRequestId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return `knowledge-${id}`;
  } catch { /* 老版本 WebView 没有 randomUUID。 */ }
  return `knowledge-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

function fileName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

function scopeForLaunch(launch: ReadingAiLaunch): RetrievalMode {
  if (launch.scope === "document") return "document";
  if (launch.scope === "selection") return "selection";
  return launch.source.quote ? "selection" : "document";
}

function sourceForMode(source: ReadingSource, mode: RetrievalMode): ReadingSource {
  if (mode === "selection") return { ...source };
  return { ...source, quote: "", start: 0, end: 0, prefix: "", suffix: "" };
}

function budgetForMode(mode: RetrievalMode) {
  return mode === "selection" ? SELECTION_BUDGET : DOCUMENT_BUDGET;
}

function preparationKey(mode: RetrievalMode, source: ReadingSource, understanding: string, libraryIds: string[]): string {
  const current = sourceForMode(source, mode);
  return JSON.stringify({ mode, source: { path: current.path, quote: current.quote, start: current.start, end: current.end, prefix: current.prefix, suffix: current.suffix, heading: current.heading, pdf: current.pdf ?? null, annotationId: current.annotationId ?? null }, libraryIds: [...libraryIds].sort(), understanding: understanding.trim() });
}

function sourceVersionFor(document: Document): SourceVersion {
  return { documentHash: document.hash, extractionVersion: document.extractionVersion };
}

function gapText(gap: CoverageGap | RetrievalPacket["gaps"][number]): string {
  switch (gap.kind) {
    case "noIndex": return `知识库尚未就绪：${gap.detail}`;
    case "noMatch": return `没有找到匹配材料：${gap.detail}`;
    case "notExtracted": return `${gap.documentId} 尚未完成提取：${gap.detail}`;
    case "unsupported": return `${gap.documentId} 暂不支持：${gap.detail}`;
    case "excluded": return `范围排除了 ${gap.path}：${gap.detail}`;
    case "budget": return `输入预算限制：${gap.detail}`;
    case "versionMismatch": return `来源版本已变化：${gap.detail}`;
    case "notRetrieved": return `尚未检索：${gap.detail}`;
    case "outsideFocus": return `本章以外的范围：${gap.detail}`;
    default: {
      const exhaustive: never = gap;
      return String(exhaustive);
    }
  }
}

function statusText(stage: PanelStage, progress: string): string {
  switch (stage) {
    case "idle": return progress;
    case "extracting": return progress || "正在确认全文提取状态…";
    case "retrieving": return "正在本机检索定义、条件、限制和反例…";
    case "checking": return "正在检查你的理解…";
    case "saving": return "正在保存本次证据快照…";
    case "deepPreparing": return progress || "正在准备按章任务…";
    case "deepRunning": return progress || "正在按章检查…";
    default: {
      const exhaustive: never = stage;
      return String(exhaustive);
    }
  }
}

function displayTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function usageText(response: CheckResponse): string {
  if (!response.usage) return "实际用量：未知（接口没有返回完整 usage）";
  return `实际用量：输入 ${response.usage.inputTokens.toLocaleString()} · 输出 ${response.usage.outputTokens.toLocaleString()} · 总计 ${response.usage.totalTokens.toLocaleString()}`;
}

function sourceLabel(evidence: Evidence): string {
  return `${evidence.fileName}${evidence.section ? ` · ${evidence.section}` : ""}${evidence.page ? ` · 第 ${evidence.page} 页` : ""}`;
}

function evidenceRoleLabel(role: Evidence["role"]): string {
  const labels: Record<Evidence["role"], string> = { currentClaim: "当前论点", definition: "定义", condition: "前提条件", limitation: "限制", counterexample: "反例", authorConclusion: "作者结论", supplement: "补充资料" };
  return labels[role];
}

function sourceKindLabel(kind: Evidence["sourceKind"]): string {
  const labels: Record<Evidence["sourceKind"], string> = { original: "原始资料", personalNote: "个人笔记", aiGenerated: "AI 生成", unlabeled: "未标注" };
  return labels[kind];
}

function coverageStatusLabel(status: "complete" | "partial" | "notReady"): string {
  if (status === "complete") return "完整";
  if (status === "partial") return "材料未完整处理";
  return "尚未就绪";
}

function sourceIdsFromPacket(packet: RetrievalPacket): string[] {
  return packet.evidence.map((evidence) => evidence.id);
}

function deepBatches(document: Document): DeepBatch[] {
  const chunkSectionIds = new Set(document.chunks.filter((chunk) => chunk.text.trim().length > 0).map((chunk) => chunk.sectionId).filter((sectionId): sectionId is string => sectionId !== null));
  const extractedSections = document.sections.filter((section) => {
    const text = section.renderedText.replace(/\s+/gu, " ").trim();
    const heading = section.heading.replace(/\s+/gu, " ").trim();
    return text.length > 0 && text !== heading && (chunkSectionIds.size === 0 || chunkSectionIds.has(section.id));
  });
  const sections = extractedSections.length > 0
    ? extractedSections
    : document.sections.length === 0 ? [{ id: document.chunks[0]?.sectionId ?? "document", heading: "全文", headingPath: ["全文"], pageNumbers: [], extractionVersion: document.extractionVersion ?? "", status: { kind: "ready" as const }, renderedText: document.chunks.map((chunk) => chunk.text).join(""), renderedTextUtf16Length: 0, range: { start: 0, end: 0 } }] : [];
  if (sections.length === 0) return [];
  const batches = sections.map((section, index) => ({
    id: `batch-${index + 1}-${section.id}`,
    index,
    sectionId: section.id,
    evidenceIds: [],
    task: null,
    attempts: [],
    status: { kind: "pending" as const },
  }));
  batches.push({ id: "batch-cross-chapter", index: batches.length, sectionId: CROSS_CHAPTER_SECTION_ID, evidenceIds: [], task: null, attempts: [], status: { kind: "pending" as const } });
  return batches;
}

function deepEstimate(document: Document, batches: DeepBatch[]): number {
  const sections = new Map(document.sections.map((section) => [section.id, section]));
  return batches.reduce((sum, batch) => sum + deepBatchEstimate(document, batch, sections), 0);
}

function deepBatchEstimate(document: Document, batch: DeepBatch, sections = new Map(document.sections.map((section) => [section.id, section]))): number {
  if (batch.sectionId === CROSS_CHAPTER_SECTION_ID) return CROSS_CHAPTER_ESTIMATE;
  const section = sections.get(batch.sectionId);
  const chunkChars = document.chunks.filter((chunk) => chunk.sectionId === batch.sectionId).reduce((total, chunk) => total + chunk.text.length, 0);
  const text = chunkChars > 0 ? document.chunks.filter((chunk) => chunk.sectionId === batch.sectionId).map((chunk) => chunk.text).join(" ") : section?.renderedText ?? "";
  let ascii = 0;
  let nonAscii = 0;
  for (const character of text) {
    if (character.codePointAt(0)! <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1_024, Math.ceil(ascii / 4 + nonAscii * 2) + DEEP_PROMPT_OVERHEAD);
}

function responseAppCalls(response: CheckResponse): number {
  return response.rounds.filter((round) => round.status.kind === "completed" || round.status.kind === "failed").length;
}

function clampBudgetInput(text: string, minimum: number): number {
  return Math.max(minimum, Number(text) || minimum);
}

function deepAttemptedCalls(job: DeepJob): number {
  return job.batches.reduce((sum, batch) => sum + batch.attempts.reduce((batchSum, attempt) => batchSum + (attempt.actualCalls ?? attempt.reservedCalls), 0), 0);
}

function isRetryableDeepError(message: string): boolean {
  // A source/scope version change invalidates every prepared packet. Retrying
  // the old batch would spend calls against stale evidence; the user must
  // prepare a new job. Transport, persistence, and transient retrieval errors
  // keep the completed batches and remain resumable.
  return !/(文档版本已变化|知识库范围版本已变化|当前文档版本已变化|scopeVersionHash|documentHash|extractionVersion|版本不匹配|当前文档仍是 partial|需要完整提取|focusSectionId)/u.test(message);
}

export function KnowledgeCheckPanel({ launch, onClose, onOpenSource, onDraftChange, onBusyChange }: KnowledgeCheckPanelProps) {
  const mode = scopeForLaunch(launch);
  const initialUnderstanding = launch.understanding ?? "";
  const [understanding, setUnderstanding] = useState(initialUnderstanding);
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [libraryIds, setLibraryIds] = useState<string[]>([]);
  const [stage, setStage] = useState<PanelStage>("idle");
  const [progress, setProgress] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<KnowledgeCheckRecord[]>([]);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [task, setTask] = useState<CheckTask | null>(null);
  const [assembly, setAssembly] = useState<CheckAssemblyPreview | null>(null);
  const [previewCandidates, setPreviewCandidates] = useState<RetrievalPacket | null>(null);
  const [preparedKey, setPreparedKey] = useState<string | null>(null);
  const [preparedConsumed, setPreparedConsumed] = useState(false);
  const [packet, setPacket] = useState<RetrievalPacket | null>(null);
  const [selectedEvidenceIds, setSelectedEvidenceIds] = useState<string[]>([]);
  const [record, setRecord] = useState<KnowledgeCheckRecord | null>(null);
  const [pendingSave, setPendingSave] = useState<KnowledgeCheckRecord | null>(null);
  const [savedUnderstanding, setSavedUnderstanding] = useState<string | null>(null);
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);

  // 只读本地设置文件，用来写清证据「发给谁」；不会调用模型。
  useEffect(() => {
    let alive = true;
    Promise.resolve()
      .then(() => api.modelSettingsGet())
      .then((view) => { if (alive) setModelView(view); })
      .catch(() => { /* 读不到时按默认 Codex 说明 */ });
    return () => { alive = false; };
  }, []);
  const [allowPartial, setAllowPartial] = useState(false);
  const [partialDocument, setPartialDocument] = useState<Document | null>(null);
  const [showEvidence, setShowEvidence] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [queue, setQueue] = useState<KnowledgeQueueStatus | null>(null);
  const [deepPlan, setDeepPlan] = useState<{ document: Document; scopeVersionHash: string; batches: DeepBatch[]; estimatedTokens: number; inputKey: string } | null>(null);
  const [deepBudget, setDeepBudget] = useState<DeepBudget | null>(null);
  // Raw text while the budget field is being edited; clamped on blur or start.
  const [budgetDraft, setBudgetDraft] = useState<string | null>(null);
  const [deepJob, setDeepJob] = useState<DeepJob | null>(null);
  const [revisionText, setRevisionText] = useState("");
  const [revisions, setRevisions] = useState<KnowledgeCheckRevision[]>([]);
  const [revisionBusy, setRevisionBusy] = useState(false);
  const [revisionNotice, setRevisionNotice] = useState<string | null>(null);
  const [revisionCardId, setRevisionCardId] = useState<string | null>(null);
  const [includeAbsolutePaths, setIncludeAbsolutePaths] = useState(false);
  const deepJobRef = useRef<DeepJob | null>(null);
  const autoStartRef = useRef(false);
  const deepCancelRequestedRef = useRef(false);
  const generationRef = useRef(0);
  const activeRequestRef = useRef<{ id: string; controller: AbortController } | null>(null);

  const revisionDraftRef = useRef<Parameters<typeof saveCheckRevision>[0] | null>(null);
  const busy = stage !== "idle" || canceling || revisionBusy;
  const revisionDirty = revisionText.trim().length > 0 && !revisions.some((item) => item.text === revisionText.trim());
  const dirty = revisionDirty || pendingSave !== null || (understanding !== initialUnderstanding && understanding.trim() !== (savedUnderstanding ?? record?.originalUnderstanding ?? record?.task.understanding ?? ""));
  const currentPreparationKey = preparationKey(mode, launch.source, understanding, libraryIds);
  const result = record?.response ?? null;
  const evidenceById = useMemo(() => new Map((packet ?? result?.packet)?.evidence.map((evidence) => [evidence.id, evidence]) ?? []), [packet, result]);
  // 2.0 B12：有偏差的检查点一键转成复习卡片。originId 已存在的显示「已加入复习」。
  const [cardedChecks, setCardedChecks] = useState<Set<string>>(new Set());
  const [cardBusy, setCardBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    readStudyCards()
      .then((cards) => { if (alive) setCardedChecks(new Set(cards.map((card) => card.originId).filter((id): id is string => Boolean(id?.startsWith("check:"))))); })
      .catch(() => { /* 读不到时按钮仍可用，重复的 originId 由存储层跳过 */ });
    return () => { alive = false; };
  }, [record?.id]);
  const addCheckCard = useCallback(async (check: UnderstandingCheckV2, originId: string) => {
    const card = cardFromCheck(check, originId, evidenceById);
    if (!card) return;
    setCardBusy(true);
    try {
      const { created } = await createStudyCards([card]);
      setCardedChecks((current) => new Set(current).add(originId));
      setRevisionNotice(created.length ? "已加入复习：正面是检查指出的问题，背面是原文出处。" : "这一条已经在复习里。");
    } catch (reason) {
      setRevisionNotice(`加入复习失败：${errorMessage(reason)}`);
    } finally {
      setCardBusy(false);
    }
  }, [evidenceById]);

  useEffect(() => {
    if (!preparedKey || preparedKey === currentPreparationKey) return;
    setPreparedKey(null);
    setTask(null);
    setAssembly(null);
    setPacket(null);
    setPreviewCandidates(null);
    setSelectedEvidenceIds([]);
    // 🔴 不要顺手把结果和修订草稿清掉：用户可能刚在结果下写了修订，
    //    改一下“我的理解”只应让证据失效，不应静默丢弃未保存的文字。
    if (!pendingSave && !revisionDirty) setRecord(null);
    setStatusMessage("理解内容、模式或知识库范围已变化，本次准备的证据已失效。请重新准备证据。");
  }, [currentPreparationKey, pendingSave, preparedKey, revisionDirty]);

  useEffect(() => {
    onDraftChange?.(dirty);
  }, [dirty, onDraftChange]);
  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [nextLibraries, nextHistory, nextDeepJobs] = await Promise.all([api.knowledgeLibraries(), readKnowledgeChecks(), readDeepJobs()]);
        if (!alive) return;
        setLibraries(nextLibraries);
        setHistory(nextHistory);
        const resumable = nextDeepJobs.find((item) => item.source.path === launch.source.path && (item.status.kind === "paused" || item.status.kind === "running" || item.status.kind === "queued"));
        if (resumable) { setDeepJob(resumable); deepJobRef.current = resumable; setDeepBudget(resumable.budget); }
        setLibraryIds([]);
        if (launch.knowledgeAnalysisId) {
          const selected = nextHistory.find((item) => item.id === launch.knowledgeAnalysisId);
          if (selected) {
            const originalUnderstanding = selected.originalUnderstanding ?? selected.task.understanding;
            setRecord(selected);
            setTask(selected.task);
            setSavedUnderstanding(originalUnderstanding);
            setLibraryIds([...selected.task.libraryIds]);
            setPreparedKey(preparationKey(selected.task.mode, selected.task.source, originalUnderstanding, selected.task.libraryIds));
            setPreparedConsumed(true);
            setPacket(selected.response.packet);
            setAssembly(null);
            setSelectedEvidenceIds(selected.task.selectedEvidenceIds);
            setUnderstanding(originalUnderstanding);
            setStatusMessage("已打开指定的历史检查；当前输入保持不变。");
          } else {
            setStatusMessage("未找到指定的历史检查；它可能已被删除或来源版本已不同。");
          }
        }
      } catch (reason) {
        if (alive) setError(`读取检查历史失败：${errorMessage(reason)}`);
      }
    };
    void load();
    const unsubscribe = knowledgeSubscribe(setQueue);
    return () => { alive = false; unsubscribe(); };
  }, [launch.knowledgeAnalysisId, launch.source.path, mode]);

  const deepInputKey = JSON.stringify({ understanding: understanding.trim(), libraryIds: [...libraryIds].sort() });
  useEffect(() => {
    if (deepPlan && deepPlan.inputKey !== deepInputKey) {
      setDeepPlan(null);
      setDeepBudget(null);
      setStatusMessage("理解内容或知识库范围已变化，旧的按章计划已失效；请重新准备。");
    }
  }, [deepInputKey, deepPlan]);

  const saveRecord = useCallback(async (next: KnowledgeCheckRecord): Promise<boolean> => {
    try {
      const saved = await saveKnowledgeCheck(next);
      setRecord(saved);
      setPendingSave(null);
      setHistory((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
      setStatusMessage("检查已保存到本地历史；原话、反馈和证据快照分开保留。");
      return true;
    } catch (reason) {
      setPendingSave(next);
      setError(`保存检查失败：${errorMessage(reason)}。结果仍在面板中，可以重试保存。`);
      return false;
    }
  }, []);

  useEffect(() => {
    let alive = true;
    if (!record) {
      setRevisions([]);
      setRevisionText("");
      setRevisionCardId(null);
      revisionDraftRef.current = null;
      return () => { alive = false; };
    }
    void readCheckRevisionsForCheck(record.id).then((items) => {
      if (!alive) return;
      const sorted = items.slice().sort((left, right) => right.createdAt - left.createdAt);
      setRevisions(sorted);
      setRevisionText(sorted[0]?.text ?? "");
      setRevisionCardId(sorted.find((item) => item.isCard)?.id ?? null);
    }).catch((reason) => {
      if (alive) setRevisionNotice(`读取修订失败：${errorMessage(reason)}`);
    });
    return () => { alive = false; };
  }, [record?.id]);

  const saveRevision = useCallback(async (asCard: boolean, existing?: KnowledgeCheckRevision) => {
    if (!record || revisionBusy) return;
    const text = revisionText.trim();
    if (!text) {
      setRevisionNotice("请先写下自己的修订，再保存。");
      return;
    }
    setRevisionBusy(true);
    setRevisionNotice(null);
    try {
      const same = existing ?? revisions.find((revision) => revision.text === text);
      if (!same && (revisionDraftRef.current?.text !== text || revisionDraftRef.current.checkId !== record.id)) {
        revisionDraftRef.current = {
          id: `${record.id}-revision-${makeRequestId()}`,
          checkId: record.id,
          createdAt: Date.now(),
          text,
          isCard: asCard,
          source: record.task.source,
          sourceDocumentHash: record.task.sourceVersion.documentHash,
        };
      }
      const draft = revisionDraftRef.current;
      if (!same && !draft) throw new Error("修订草稿不可用，请重试");
      let saved: KnowledgeCheckRevision;
      if (same) saved = same;
      else if (draft) saved = await saveCheckRevision(draft);
      else throw new Error("修订草稿不可用，请重试");
      if (asCard && !saved.isCard) saved = await setCheckRevisionCard(saved.id, true) ?? saved;
      setRevisions((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
      if (saved.isCard) setRevisionCardId(saved.id);
      setRevisionText(saved.text);
      setRevisionNotice(asCard ? "已保存为思考卡片。" : "修订已保存。");
    } catch (reason) {
      setRevisionNotice(`保存修订失败：${errorMessage(reason)}。文字仍在面板中。`);
    } finally {
      setRevisionBusy(false);
    }
  }, [record, revisionBusy, revisionText, revisions]);

  const exportCurrentCheck = useCallback(async () => {
    if (!record || revisionBusy) return;
    setRevisionBusy(true);
    setRevisionNotice(null);
    try {
      const selected = await saveDialog({
        title: "导出理解检查",
        defaultPath: "理解检查.md",
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      });
      if (!selected || typeof selected !== "string") return;
      const markdown = exportKnowledgeChecksMarkdown([record], new Map([[record.id, revisions]]), { includeAbsolutePaths });
      await api.saveTextFile(selected, markdown, null, true);
      setRevisionNotice(includeAbsolutePaths ? "已导出包含本机路径的 Markdown。" : "已导出不含本机绝对路径的 Markdown。");
    } catch (reason) {
      setRevisionNotice(`导出失败：${errorMessage(reason)}`);
    } finally {
      setRevisionBusy(false);
    }
  }, [includeAbsolutePaths, record, revisionBusy, revisions]);

  const adoptDeepJob = useCallback((next: DeepJob) => {
    deepJobRef.current = next;
    setDeepJob(next);
  }, []);

  const prepareDeep = useCallback(async () => {
    if (busy || mode !== "document") return;
    const requestId = makeRequestId();
    const controller = new AbortController();
    const generation = ++generationRef.current;
    activeRequestRef.current = { id: requestId, controller };
    deepCancelRequestedRef.current = false;
    setError(null);
    setStatusMessage(null);
    setStage("deepPreparing");
    try {
      const document = await knowledgeEnsureDocument(launch.source.path, { signal: controller.signal, priority: true, allowPartial: false, onProgress: (next) => setProgress(next.kind === "page" ? `正在准备第 ${next.currentPage ?? next.processedPages} 页…` : "正在确认全文提取状态…") });
      if (generation !== generationRef.current) return;
      if (document.status.kind !== "ready") throw new Error(document.status.kind === "partial" ? `当前文档仍是 partial：${document.status.detail}` : "按章任务需要完整提取的当前文档");
      if (libraryIds.length > 0) {
        const selectedLibraries = await api.knowledgeLibraries();
        if (generation !== generationRef.current) return;
        setLibraries(selectedLibraries);
        const selected = selectedLibraries.filter((library) => libraryIds.includes(library.id));
        const documents = (await Promise.all(selected.map((library) => api.knowledgeDocuments(library.id)))).flat();
        const unfinished = selected.some((library) => library.scan.kind !== "ready")
          || documents.some((item) => item.active !== false && item.status.kind !== "ready");
        if (unfinished) {
          throw new Error("按章检查需要所选知识库完成索引；请等待索引队列结束后重新准备任务");
        }
      }
      const scopeVersionHash = await api.knowledgeScope(launch.source.path, libraryIds);
      if (generation !== generationRef.current || controller.signal.aborted || deepCancelRequestedRef.current) return;
      const batches = deepBatches(document);
      if (batches.length === 0) throw new Error("当前文档没有可按章检查的正文小节");
      const estimatedTokens = deepEstimate(document, batches);
      const budget: DeepBudget = { maxInputTokens: Math.max(estimatedTokens * 2, 16_000), maxAppCalls: batches.length * 2, maxBatches: batches.length };
      setDeepPlan({ document, scopeVersionHash, batches, estimatedTokens, inputKey: JSON.stringify({ understanding: understanding.trim(), libraryIds: [...libraryIds].sort() }) });
      setDeepBudget(budget);
      setBudgetDraft(null);
      setStatusMessage(`已准备 ${batches.length} 个章节批次，预计总输入约 ${estimatedTokens.toLocaleString()} tokens。确认后才会开始调用检查。`);
    } catch (reason) {
      if (generation === generationRef.current) setError(`准备按章任务失败：${errorMessage(reason)}`);
    } finally {
      if (generation === generationRef.current) { activeRequestRef.current = null; setStage("idle"); setProgress(""); }
    }
  }, [busy, understanding, launch.source.path, libraryIds, mode]);

  const runDeepJob = useCallback(async (initialJob: DeepJob) => {
    if (busy) return;
    if (revisionDirty) {
      setError("有未保存的修订，请先保存或清空后再开始按章检查。");
      return;
    }
    const controller = new AbortController();
    const generation = ++generationRef.current;
    const controlRequestId = `${initialJob.id}-control-${Date.now()}`;
    activeRequestRef.current = { id: controlRequestId, controller };
    deepCancelRequestedRef.current = false;
    setStage("deepRunning");
    setError(null);
    let job: DeepJob = { ...initialJob, status: { kind: "running", startedAt: Date.now() } };
    adoptDeepJob(job);
    let aiStartedForFailure = false;
    const isLive = (): boolean => generation === generationRef.current && !controller.signal.aborted && !deepCancelRequestedRef.current;
    const saveLive = async (next: DeepJob): Promise<boolean> => {
      if (!isLive()) return false;
      await saveDeepJob(next);
      if (!isLive()) return false;
      adoptDeepJob(next);
      return true;
    };
    try {
      for (const batch of job.batches.slice().sort((left, right) => left.index - right.index)) {
        if (!isLive()) return;
        if (batch.status.kind !== "pending") continue;
        aiStartedForFailure = false;
        const attemptedCalls = deepAttemptedCalls(job);
        const attemptedBatches = job.batches.filter((item) => item.attempts.length > 0).length;
        if (attemptedCalls + 2 > job.budget.maxAppCalls || (batch.attempts.length === 0 && attemptedBatches >= job.budget.maxBatches)) {
          job = { ...job, status: { kind: "paused", pausedAt: Date.now(), reason: "budget" } };
          await saveLive(job);
          setStatusMessage("按章任务已达到总调用预算，已保留进度。");
          return;
        }
        const document = await knowledgeEnsureDocument(launch.source.path, { signal: controller.signal, priority: true, allowPartial: false });
        if (!isLive()) return;
        if (document.hash !== job.sourceVersion.documentHash || document.extractionVersion !== job.sourceVersion.extractionVersion) throw new Error("当前文档版本已变化，按章任务已暂停；请重新准备任务");
        const currentScope = await api.knowledgeScope(launch.source.path, job.libraryIds);
        if (!isLive()) return;
        if (currentScope !== job.scopeVersionHash) throw new Error("知识库范围版本已变化，按章任务已暂停；请重新准备任务");
        const usedInputEstimate = job.batches.reduce((sum, item) => sum + item.attempts.reduce((attemptSum, attempt) => attemptSum + attempt.estimatedInputTokens, 0), 0);
        const remainingInputEstimate = job.budget.maxInputTokens - usedInputEstimate;
        if (remainingInputEstimate < deepBatchEstimate(document, batch)) {
          job = { ...job, status: { kind: "paused", pausedAt: Date.now(), reason: "budget" } };
          await saveLive(job);
          setStatusMessage("按章任务已达到整项输入预算，已保留未尝试章节。");
          return;
        }
        const isCrossChapter = batch.sectionId === CROSS_CHAPTER_SECTION_ID;
        const section = isCrossChapter ? undefined : document.sections.find((item) => item.id === batch.sectionId);
        const sectionHeading = isCrossChapter ? "跨章核对" : section?.headingPath.join(" / ") ?? batch.sectionId;
        const source = { ...sourceForMode(launch.source, "document"), heading: sectionHeading };
        const requestId = `${job.id}-${batch.id}-${batch.attempts.length + 1}`;
        const batchFirstBudget = Math.min(16_000, deepBatchEstimate(document, batch), remainingInputEstimate);
        const batchCumulativeBudget = Math.min(batchFirstBudget * 2, remainingInputEstimate);
        activeRequestRef.current = { id: requestId, controller };
        const attempt: DeepAttempt = { id: `${requestId}-attempt`, requestId, reservedCalls: 2, actualCalls: null, estimatedInputTokens: batchCumulativeBudget, status: "reserved", startedAt: Date.now(), finishedAt: null };
        const runningBatch: DeepBatch = { ...batch, task: null, attempts: [...batch.attempts, attempt], status: { kind: "running", startedAt: Date.now() } };
        job = { ...job, status: { kind: "running", startedAt: job.status.kind === "running" ? job.status.startedAt : Date.now() }, batches: job.batches.map((item) => item.id === batch.id ? runningBatch : item) };
        if (!await saveLive(job)) return;
        setProgress(`第 ${batch.index + 1}/${job.batches.length} 章：${sectionHeading}`);
        const retrieval = await api.knowledgeRetrieve({
          contractVersion: 1,
          requestId,
          mode: "document",
          ...(isCrossChapter ? {} : { focusSectionId: batch.sectionId }),
          source,
          sourceVersion: job.sourceVersion,
          understanding: job.understanding,
          libraryIds: [...job.libraryIds],
          scopeVersionHash: job.scopeVersionHash,
          budget: { firstRoundInputTokens: batchFirstBudget, cumulativeInputTokens: batchCumulativeBudget, maxAppCalls: 2 },
          retrieval: { method: "hybrid", maxCandidates: 100, maxEvidence: 32 },
        });
        if (!isLive()) return;
        const evidenceIds = sourceIdsFromPacket(retrieval);
        if (retrieval.estimatedTokens > remainingInputEstimate) {
          const failedAttempt: DeepAttempt = { ...attempt, estimatedInputTokens: 0, actualCalls: 0, status: "failed", finishedAt: Date.now() };
          const reservedBatch: DeepBatch = { ...runningBatch, task: null, evidenceIds, attempts: [...runningBatch.attempts.slice(0, -1), failedAttempt], status: { kind: "pending" } };
          job = { ...job, batches: job.batches.map((item) => item.id === batch.id ? reservedBatch : item), status: { kind: "paused", pausedAt: Date.now(), reason: "budget" } };
          await saveLive(job);
          setStatusMessage("本章实际证据估算超过剩余预算，已暂停并保守计入该次尝试。");
          return;
        }
        const crossChapterInstruction = "\n\n请优先核对跨章节的定义、适用条件、例外、限制与相互冲突，并分别引用涉及章节；不要把单章结果当作整本结论。";
        // 按章批次同样要走预览指纹：后端把它当作必填项，缺了就整条
        // TOCTOU 防护被跳过。这里用和后端一致的装配逻辑取一次指纹。
        let previewFingerprint: string;
        try {
          const preview = await api.previewKnowledgeCheck({
            contractVersion: 2,
            requestId,
            mode: "document",
            ...(isCrossChapter ? {} : { focusSectionId: batch.sectionId }),
            source,
            sourceVersion: job.sourceVersion,
            understanding: `${job.understanding}${isCrossChapter ? crossChapterInstruction : ""}`,
            libraryIds: [...job.libraryIds],
            scopeVersionHash: job.scopeVersionHash,
            packet: retrieval,
            selectedEvidenceIds: evidenceIds,
            budget: { firstRoundInputTokens: batchFirstBudget, cumulativeInputTokens: batchCumulativeBudget, maxAppCalls: 2 },
          } as CheckTask);
          previewFingerprint = preview.fingerprint;
        } catch (reason) {
          const failedAttempt: DeepAttempt = { ...attempt, estimatedInputTokens: 0, actualCalls: 0, status: "failed", finishedAt: Date.now() };
          const pausedBatch: DeepBatch = { ...runningBatch, task: null, evidenceIds, attempts: [...runningBatch.attempts.slice(0, -1), failedAttempt], status: { kind: "pending" } };
          job = { ...job, batches: job.batches.map((item) => item.id === batch.id ? pausedBatch : item), status: { kind: "paused", pausedAt: Date.now(), reason: "budget" } };
          await saveLive(job);
          setStatusMessage(`本章证据预览失败：${errorMessage(reason)}`);
          return;
        }
        const nextTask: CheckTask = {
          contractVersion: 2,
          requestId,
          mode: "document",
          ...(isCrossChapter ? {} : { focusSectionId: batch.sectionId }),
          source,
          sourceVersion: job.sourceVersion,
          understanding: `${job.understanding}${isCrossChapter ? crossChapterInstruction : ""}`,
          libraryIds: [...job.libraryIds],
          scopeVersionHash: job.scopeVersionHash,
          packet: retrieval,
          selectedEvidenceIds: evidenceIds,
          budget: { firstRoundInputTokens: batchFirstBudget, cumulativeInputTokens: batchCumulativeBudget, maxAppCalls: 2 },
          previewFingerprint,
        };
        const taskBatch: DeepBatch = { ...runningBatch, task: nextTask, evidenceIds };
        job = { ...job, batches: job.batches.map((item) => item.id === batch.id ? taskBatch : item) };
        if (!await saveLive(job)) return;
        aiStartedForFailure = true;
        const response = validateKnowledgeCheck(nextTask, await runKnowledgeCheck(nextTask));
        if (!isLive()) return;
        const actualInputEstimate = response.rounds.reduce((sum, round) => sum + round.estimatedInputTokens, 0);
        const completedAttempt: DeepAttempt = { ...attempt, estimatedInputTokens: actualInputEstimate || retrieval.estimatedTokens, actualCalls: responseAppCalls(response), status: "completed", finishedAt: Date.now() };
        const batchComplete = response.status.kind === "complete" || (
          !isCrossChapter && response.status.gaps.length > 0 &&
          [...response.status.gaps, ...response.gaps].every((gap) => gap.kind === "outsideFocus" && gap.sectionId === batch.sectionId)
        );
        const completedBatch: DeepBatch = batchComplete
          ? { ...taskBatch, attempts: [...taskBatch.attempts.slice(0, -1), completedAttempt], status: { kind: "completed", finishedAt: Date.now(), response } }
          : { ...taskBatch, attempts: [...taskBatch.attempts.slice(0, -1), completedAttempt], status: { kind: "failed", finishedAt: Date.now(), error: "本章结果覆盖不完整，不能标记为已完成", retryable: true } };
        job = { ...job, batches: job.batches.map((item) => item.id === batch.id ? completedBatch : item) };
        if (!await saveLive(job)) return;
        const nextRecord = makeKnowledgeCheckRecord(nextTask, response, Date.now(), job.understanding);
        setRecord(nextRecord);
        if (!await saveRecord(nextRecord)) {
          // pendingSave holds one unsaved result; the next batch's save would clear it.
          job = { ...job, status: { kind: "paused", pausedAt: Date.now(), reason: "user" } };
          await saveLive(job);
          return;
        }
        if (!isLive()) return;
      }
      if (!isLive()) return;
      const hasPending = job.batches.some((item) => item.status.kind === "pending");
      const hasFailed = job.batches.some((item) => item.status.kind === "failed");
      const finalStatus: DeepJobStatus = hasPending
        ? { kind: "paused", pausedAt: Date.now(), reason: "budget" }
        : hasFailed
          ? { kind: "paused", pausedAt: Date.now(), reason: "user" }
          : { kind: "completed", finishedAt: Date.now() };
      job = { ...job, status: finalStatus };
      if (!await saveLive(job)) return;
      setStatusMessage(finalStatus.kind === "completed" ? "按章检查已完成；每章结果仍按原文证据保存。" : finalStatus.kind === "paused" && hasFailed ? "部分章节检查失败；已保存完成章节和失败账本，可恢复重试失败章节。" : "按章检查已暂停，已保存已完成章节和失败尝试。 ");
    } catch (reason) {
      if (isLive()) {
        const failureMessage = errorMessage(reason);
        const retryable = isRetryableDeepError(failureMessage);
        const running = job.batches.find((item) => item.status.kind === "running");
        const failedBatches = running ? job.batches.map((item) => {
          if (item.id !== running.id) return item;
          const attempts = item.attempts.map((attemptItem, attemptIndex) => attemptIndex === item.attempts.length - 1
            ? { ...attemptItem, status: "failed" as const, actualCalls: aiStartedForFailure ? null : 0, estimatedInputTokens: aiStartedForFailure ? attemptItem.estimatedInputTokens : 0, finishedAt: Date.now() }
            : attemptItem);
          return { ...item, attempts, status: { kind: "failed" as const, finishedAt: Date.now(), error: failureMessage, retryable } };
        }) : job.batches;
        const failedJob: DeepJob = retryable
          ? { ...job, batches: failedBatches, status: { kind: "paused", pausedAt: Date.now(), reason: "user" } }
          : { ...job, batches: failedBatches, status: { kind: "failed", failedAt: Date.now(), error: failureMessage, retryable: false } };
        await saveDeepJob(failedJob).catch(() => undefined);
        adoptDeepJob(failedJob);
        setError(`按章检查失败：${failureMessage}${retryable ? "；已保存进度，可恢复重试失败章节" : "；来源版本已变化，请重新准备任务"}`);
      }
    } finally {
      if (generation === generationRef.current) { activeRequestRef.current = null; setStage("idle"); setProgress(""); }
    }
  }, [adoptDeepJob, busy, launch.source, libraryIds, revisionDirty, saveRecord]);

  const startDeep = useCallback(async () => {
    if (!deepPlan || !deepBudget || busy) return;
    if (revisionDirty) {
      setError("有未保存的修订，请先保存或清空后再开始按章检查。");
      return;
    }
    setError(null);
    const budget = budgetDraft === null ? deepBudget : { ...deepBudget, maxInputTokens: clampBudgetInput(budgetDraft, deepPlan.estimatedTokens) };
    setDeepBudget(budget);
    setBudgetDraft(null);
    try {
      const job = await createDeepJob({
        id: `deep-${makeRequestId()}`,
        source: sourceForMode(launch.source, "document"),
        sourceVersion: sourceVersionFor(deepPlan.document),
        understanding: understanding.trim(),
        libraryIds: [...libraryIds],
        scopeVersionHash: deepPlan.scopeVersionHash,
        budget,
        batches: deepPlan.batches,
      });
      adoptDeepJob(job);
      setSavedUnderstanding(job.understanding);
      setDeepPlan(null);
      setStatusMessage("按章任务已启动；每章的失败或取消尝试都会计入总预算。");
      void runDeepJob(job);
    } catch (reason) {
      setError(`保存按章任务失败：${errorMessage(reason)}`);
    }
  }, [adoptDeepJob, budgetDraft, busy, deepBudget, deepPlan, understanding, launch.source, libraryIds, revisionDirty, runDeepJob]);

  const resumeDeep = useCallback(() => {
    if (!deepJob || busy || pendingSave || (deepJob.status.kind !== "paused" && deepJob.status.kind !== "queued")) return;
    setStatusMessage("正在校验来源版本和知识库范围，然后继续未完成章节…");
    const resumable = { ...deepJob, batches: deepJob.batches.map((batch) => batch.status.kind === "failed" && batch.status.retryable ? { ...batch, status: { kind: "pending" as const } } : batch) };
    void runDeepJob(resumable);
  }, [busy, deepJob, pendingSave, runDeepJob]);

  const finishDeep = useCallback(async () => {
    if (!deepJob || busy || deepJob.status.kind === "completed" || deepJob.status.kind === "cancelled") return;
    const next: DeepJob = { ...deepJob, status: { kind: "cancelled", cancelledAt: Date.now() } };
    try {
      await saveDeepJob(next);
      adoptDeepJob(next);
      setStatusMessage("按章任务已结束；已完成章节仍保留在历史中。");
    } catch (reason) {
      setError(`结束按章任务失败：${errorMessage(reason)}。任务状态未改变，可以重试。`);
    }
  }, [adoptDeepJob, busy, deepJob]);

  const cancel = useCallback(async () => {
    const active = activeRequestRef.current;
    if (!active || canceling) return;
    const runningDeepJob = deepJobRef.current && stage === "deepRunning" && deepJobRef.current.status.kind === "running" ? deepJobRef.current : null;
    if (runningDeepJob) deepCancelRequestedRef.current = true;
    generationRef.current += 1;
    active.controller.abort();
    setCanceling(true);
    setError(null);
    let cancelled = false;
    try {
      await api.cancelReadingAi(active.id);
      cancelled = true;
      if (runningDeepJob) {
        const batches = runningDeepJob.batches.map((batch) => batch.status.kind === "running"
          ? { ...batch, attempts: batch.attempts.map((attempt, index) => index === batch.attempts.length - 1 ? { ...attempt, status: "cancelled" as const, actualCalls: null, finishedAt: Date.now() } : attempt), status: { kind: "pending" as const } }
          : batch);
        const paused: DeepJob = { ...runningDeepJob, batches, status: { kind: "paused", pausedAt: Date.now(), reason: "user" } };
        await saveDeepJob(paused);
        adoptDeepJob(paused);
        setStatusMessage("按章任务已暂停；已取消的尝试仍计入预算，恢复时会重试未完成章节。");
      } else {
        setStatusMessage("已取消本次检查。你的原话仍保留，可以修改后重试。");
      }
    } catch (reason) {
      setError(`取消检查失败：${errorMessage(reason)}。请稍后再次取消。`);
    } finally {
      if (cancelled) {
        activeRequestRef.current = null;
        setStage("idle");
        setProgress("");
      } else {
        activeRequestRef.current = active;
        setStage(runningDeepJob ? "deepRunning" : "checking");
      }
      setCanceling(false);
    }
  }, [adoptDeepJob, canceling, stage]);

  const prepareEvidence = useCallback(async () => {
    if (busy || pendingSave) {
      autoStartRef.current = false;
      return;
    }
    if (revisionDirty) {
      autoStartRef.current = false;
      setError("有未保存的修订，请先保存或清空后再准备证据。");
      return;
    }
    const value = understanding.trim();
    if (!value) {
      autoStartRef.current = false;
      setError("请先写下你的理解，再准备证据。");
      return;
    }
    setError(null);
    setStatusMessage(null);
    setRecord(null);
    setPendingSave(null);
    setPacket(null);
    setPreviewCandidates(null);
    setTask(null);
    setAssembly(null);
    setPreparedKey(null);
    setPreparedConsumed(false);
    setSelectedEvidenceIds([]);
    setPartialDocument(null);
    const requestId = makeRequestId();
    const controller = new AbortController();
    const generation = ++generationRef.current;
    activeRequestRef.current = { id: requestId, controller };
    try {
      setStage("extracting");
      const document = await knowledgeEnsureDocument(launch.source.path, {
        signal: controller.signal,
        priority: true,
        allowPartial,
        onProgress: (next) => setProgress(next.kind === "page" ? `正在提取第 ${next.currentPage ?? next.processedPages} 页…` : next.kind === "failed" ? "全文提取失败" : "正在确认全文提取状态…"),
      });
      if (generation !== generationRef.current) return;
      if (document.status.kind === "failed" || document.status.kind === "unsupported") {
        throw new Error(document.status.kind === "failed" ? document.status.error : "当前文件格式暂不支持全文检查");
      }
      if (document.status.kind === "partial" && !allowPartial) {
        autoStartRef.current = false;
        setPartialDocument(document);
        setStatusMessage("当前文件只有部分材料已处理。选择“只用已处理材料”后才会继续，结果会明确标为 partial。");
        return;
      }
      const currentModeSource = sourceForMode(launch.source, mode);
      const scopeVersionHash = await api.knowledgeScope(launch.source.path, libraryIds);
      if (generation !== generationRef.current) return;
      const budget = budgetForMode(mode);
      const retrievalRequest = {
        contractVersion: 1 as const,
        requestId,
        mode,
        source: currentModeSource,
        sourceVersion: sourceVersionFor(document),
        understanding: value,
        libraryIds: [...libraryIds],
        scopeVersionHash,
        budget,
        retrieval: { method: "hybrid" as const, maxCandidates: mode === "selection" ? 80 : 160, maxEvidence: mode === "selection" ? 24 : 48 },
      };
      setStage("retrieving");
      const nextPacket = await api.knowledgeRetrieve(retrievalRequest);
      if (generation !== generationRef.current) return;
      const nextEvidenceIds = sourceIdsFromPacket(nextPacket);
      const draftTask: CheckTask = {
        contractVersion: 2,
        requestId,
        mode,
        source: currentModeSource,
        sourceVersion: sourceVersionFor(document),
        understanding: value,
        libraryIds: [...libraryIds],
        scopeVersionHash,
        packet: nextPacket,
        selectedEvidenceIds: nextEvidenceIds,
        budget,
      };
      const preview = await api.previewKnowledgeCheck(draftTask);
      if (generation !== generationRef.current) return;
      const visibleEvidenceIds = preview.selectedEvidenceIds;
      if (!preview.canCall) throw new Error("当前证据按预算无法完成最终装配，请缩小资料范围或调整已确认的预算");
      setPreviewCandidates(nextPacket);
      setPacket(nextPacket);
      setSelectedEvidenceIds(visibleEvidenceIds);
      setAssembly(preview);
      const nextTask: CheckTask = { ...draftTask, previewFingerprint: preview.fingerprint };
      setTask(nextTask);
      setPreparedKey(preparationKey(mode, launch.source, value, libraryIds));
      setStatusMessage("证据准备完成。请核对本次拟发送的证据和预算，再点击“开始检查”。");
    } catch (reason) {
      autoStartRef.current = false;
      if (generation === generationRef.current && !(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(`准备证据失败：${errorMessage(reason)}。你的原话仍保留，可以重试。`);
      }
    } finally {
      if (generation === generationRef.current) {
        activeRequestRef.current = null;
        setStage("idle");
        setProgress("");
      }
    }
  }, [allowPartial, busy, launch.source, libraryIds, mode, pendingSave, revisionDirty, understanding]);

  const startCheck = useCallback(async () => {
    if (busy) return;
    if (revisionDirty) {
      setError("有未保存的修订，请先保存或清空后再开始检查。");
      return;
    }
    const prepared = task;
    if (!prepared || !packet || preparedConsumed || preparedKey !== currentPreparationKey) {
      setError("本次证据准备已失效，请先重新准备证据。");
      return;
    }
    setError(null);
    setPreparedConsumed(true);
    setStatusMessage("开始检查；后端会再次核对来源版本、知识库范围和证据装配。");
    setRecord(null);
    setPendingSave(null);
    const controller = new AbortController();
    const generation = ++generationRef.current;
    activeRequestRef.current = { id: prepared.requestId, controller };
    try {
      setStage("checking");
      const response = await runKnowledgeCheck(prepared);
      if (generation !== generationRef.current) return;
      const checked = validateKnowledgeCheck(prepared, response);
      setPacket(checked.packet);
      setAssembly(null);
      setSelectedEvidenceIds(sourceIdsFromPacket(checked.packet));
      const nextRecord = makeKnowledgeCheckRecord(prepared, checked, Date.now(), prepared.understanding);
      setRecord(nextRecord);
      setStage("saving");
      if (await saveRecord(nextRecord)) setSavedUnderstanding(prepared.understanding);
    } catch (reason) {
      if (generation === generationRef.current && !(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(`理解检查失败：${errorMessage(reason)}。原话和已准备证据仍保留，可以重试。`);
      }
    } finally {
      if (generation === generationRef.current) {
        activeRequestRef.current = null;
        setStage("idle");
        setProgress("");
      }
    }
  }, [busy, currentPreparationKey, packet, preparedConsumed, preparedKey, revisionDirty, saveRecord, task]);

  useEffect(() => {
    if (!autoStartRef.current || !task || !packet || preparedConsumed || preparedKey !== currentPreparationKey) return;
    autoStartRef.current = false;
    void startCheck();
  }, [currentPreparationKey, packet, preparedConsumed, preparedKey, startCheck, task]);

  const retrySave = useCallback(async () => {
    if (!pendingSave || busy) return;
    setError(null);
    setStage("saving");
    try {
      if (await saveRecord(pendingSave)) setSavedUnderstanding(pendingSave.originalUnderstanding ?? pendingSave.task.understanding);
    } finally { setStage("idle"); }
  }, [busy, pendingSave, saveRecord]);

  const requestClose = useCallback(async () => {
    if (busy) {
      setError("检查仍在进行，请先取消或等待完成。");
      return;
    }
    if (dirty && !(await confirmDialog(pendingSave ? "本次结果还没有保存，确定放弃吗？" : "当前理解还没有发送，确定放弃吗？", { title: "保留当前输入？", kind: "warning" }))) return;
    onClose();
  }, [busy, dirty, onClose, pendingSave]);

  const openEvidence = useCallback(async (evidence: Evidence, exactQuote?: string) => {
    if (busy) return;
    const opened = await onOpenSource(sourceFromEvidence(evidence, exactQuote), { focusExpectedHash: evidence.docHash });
    if (!opened) setError("未能定位原文：文件可能已被移动或删除。");
  }, [busy, onOpenSource]);

  const selectHistory = useCallback(async (next: KnowledgeCheckRecord) => {
    if (busy) return;
    if (dirty && !(await confirmDialog("当前输入或结果还没有保存，切换历史会放弃它，确定继续吗？", { title: "切换历史检查", kind: "warning" }))) return;
    const originalUnderstanding = next.originalUnderstanding ?? next.task.understanding;
    setRecord(next);
    setPendingSave(null);
    setTask(next.task);
    setSavedUnderstanding(originalUnderstanding);
    setLibraryIds([...next.task.libraryIds]);
    setPreparedKey(preparationKey(next.task.mode, next.task.source, originalUnderstanding, next.task.libraryIds));
    setPacket(next.response.packet);
    setAssembly(null);
    setSelectedEvidenceIds(next.task.selectedEvidenceIds);
    // 历史记录没有可重放的预览指纹；标记为已消费，避免“开始检查”
    // 拿旧 task 调后端后必定被指纹校验拒绝。要重跑请重新准备证据。
    setPreparedConsumed(true);
    setUnderstanding(originalUnderstanding);
    setError(null);
    setStatusMessage("已打开历史检查；原文版本和知识库范围来自当时的快照。重新检查请先准备证据。");
  }, [busy, dirty]);

  const removeHistory = useCallback(async (next: KnowledgeCheckRecord) => {
    if (busy) return;
    const dropsCurrentRevision = record?.id === next.id && revisionDirty;
    const message = dropsCurrentRevision
      ? "删除当前检查会同时丢弃尚未保存的修订文字。确定删除吗？已单独保存的修订仍会保留。"
      : "删除这条本地历史检查？AI 反馈和证据快照会删除；你单独保存的修订仍会保留。";
    if (!(await confirmDialog(message, { title: "删除历史检查", kind: "warning" }))) return;
    try {
      if (!await deleteKnowledgeCheck(next.id)) return;
      setHistory((current) => current.filter((item) => item.id !== next.id));
      if (record?.id === next.id) {
        setRecord(null);
        if (pendingSave?.id === next.id) setPendingSave(null);
        setTask(null);
        setAssembly(null);
        setPacket(null);
        setPreviewCandidates(null);
        setSelectedEvidenceIds([]);
        setPreparedKey(null);
        setPreparedConsumed(false);
        setSavedUnderstanding(null);
      }
      setStatusMessage("历史检查已删除；现在可以保存新的检查结果。");
      setError(null);
    } catch (reason) {
      setError(`删除历史检查失败：${errorMessage(reason)}`);
    }
  }, [busy, pendingSave, record, revisionDirty]);

  const scopeLabel = mode === "selection" ? "选区理解检查" : "整篇理解检查";
  const sourceHistory = history.filter((item) => item.task.source.path === launch.source.path && item.task.mode === mode);
  const activeHistory = showAllHistory ? history : sourceHistory;
  const displayedPacket = packet ?? result?.packet ?? null;
  const displayedEvidenceIds = selectedEvidenceIds.length > 0 ? selectedEvidenceIds : displayedPacket ? sourceIdsFromPacket(displayedPacket) : [];
  const selectedCount = displayedEvidenceIds.length;
  const preparedReady = Boolean(task && packet && !preparedConsumed && preparedKey === currentPreparationKey);
  const deepCompletedCount = deepJob?.batches.filter((batch) => batch.status.kind === "completed").length ?? 0;
  const deepAttemptCount = deepJob ? deepAttemptedCalls(deepJob) : 0;

  return (
    <aside className="omi-reading-assistant omi-knowledge-check-panel" role="dialog" aria-label="全文理解检查">
      <header className="omi-reading-assistant-header">
        <div><p className="omi-reading-kicker">UNDERSTANDING CHECK</p><h2>{scopeLabel}</h2></div>
        <button type="button" className="omi-reading-close" onClick={() => void requestClose()} aria-label="关闭理解检查">×</button>
      </header>

      <div className="omi-reading-scroll omi-knowledge-check-scroll">
        <section className="omi-ai-entry-guide" aria-label="阅读 AI 动作">
          <strong>阅读 AI</strong>
          <p>{mode === "selection" ? "当前有选区：可以问这段，也可以检查自己的理解。" : "当前是整篇检查：先准备证据，再决定是否发送。"}</p>
          <div>
            <span>{mode === "selection" ? "选区理解检查" : "整篇理解检查"}</span>
            <small>提取、OCR、检索在本机；点击开始检查后，必要证据提交给{describeDestination(modelView, "knowledgeCheck")}。</small>
          </div>
        </section>
        <section className="omi-reading-source" aria-label="本次检查来源"><div className="omi-reading-source-head"><div><span className="omi-reading-source-file" title={launch.source.path}>{fileName(launch.source.path)}</span>{launch.source.heading && <span className="omi-reading-source-heading">{launch.source.heading}</span>}</div><button type="button" className="omi-reading-source-link" onClick={() => void onOpenSource(launch.source)} disabled={busy}>回到原文</button></div><blockquote>{mode === "document" ? "整篇文章：点击发送后会先确认完整提取，再在全文及所选知识库中找证据。" : launch.source.quote}</blockquote><p className="omi-reading-disclaimer">当前文章是主要依据；知识库资料会单独标为支持、补充或冲突。未检索到不代表不存在。</p></section>

        <label className="omi-reading-input-label" htmlFor="knowledge-check-understanding"><span>我的理解</span><textarea id="knowledge-check-understanding" value={understanding} onChange={(event) => setUnderstanding(event.target.value)} placeholder="用自己的话写下你对这篇内容的理解…" disabled={busy} rows={5} /><small>原话会单独保存，AI 反馈和证据快照不会覆盖你的笔记。</small></label>

        <details className="omi-knowledge-settings" open={partialDocument ? true : undefined}>
          <summary>检查范围与发送预算 <span>可选知识库、按章检查与 tokens</span></summary>
        <section className="omi-knowledge-scope-box"><div className="omi-knowledge-scope-heading"><div><h3>检查范围</h3><p>当前文章默认参与；可额外选择长期知识库。</p></div><span>{libraryIds.length} 个知识库</span></div><div className="omi-knowledge-library-checks">{libraries.length === 0 ? <small>还没有加入知识库。可以先直接检查当前文章。</small> : libraries.map((library) => <label key={library.id} className={library.paused ? "is-paused" : ""}><input type="checkbox" checked={libraryIds.includes(library.id)} onChange={(event) => setLibraryIds((current) => event.target.checked ? [...current, library.id] : current.filter((id) => id !== library.id))} disabled={busy || library.paused} /><span>{library.name}</span><small>{library.paused ? "已暂停" : library.scan.kind === "ready" ? "可检索" : "索引未完成"}</small></label>)}</div></section>

        {mode === "document" && <section className="omi-knowledge-deep-entry"><div><strong>按章深入检查</strong><span>逐章生成独立结果，最后单独核对跨章定义、条件、例外和冲突；开始前先确认章节数量和整项预算。</span></div>{deepJob && <p>当前任务：{deepCompletedCount}/{deepJob.batches.length} 批次完成 · 已尝试 {deepAttemptCount}/{deepJob.budget.maxAppCalls} 次 · 总预算 {deepJob.budget.maxInputTokens.toLocaleString()} tokens</p>}{deepPlan && <div className="omi-knowledge-deep-plan"><span>{Math.max(0, deepPlan.batches.length - 1)} 个章节 + 1 个跨章核对批次</span><span>预计输入约 {deepPlan.estimatedTokens.toLocaleString()} tokens</span><span>整项最多 {deepBudget?.maxAppCalls ?? deepPlan.batches.length * 2} 次应用调用</span><label>整项输入预算<input type="number" min={deepPlan.estimatedTokens} value={budgetDraft ?? deepBudget?.maxInputTokens ?? deepPlan.estimatedTokens} onChange={(event) => setBudgetDraft(event.target.value)} onBlur={() => { if (budgetDraft === null) return; const next = clampBudgetInput(budgetDraft, deepPlan.estimatedTokens); setDeepBudget((current) => current ? { ...current, maxInputTokens: next } : current); setBudgetDraft(null); }} disabled={busy} /></label><button type="button" className="omi-knowledge-primary" onClick={() => void startDeep()} disabled={busy || !understanding.trim()}>确认启动按章任务</button></div>}{!deepPlan && (!deepJob || deepJob.status.kind === "completed" || deepJob.status.kind === "cancelled" || deepJob.status.kind === "failed") && <button type="button" className="tool-btn" onClick={() => void prepareDeep()} disabled={busy || !understanding.trim()}>准备按章任务</button>}{deepJob && (deepJob.status.kind === "paused" || deepJob.status.kind === "queued") && <button type="button" className="tool-btn" onClick={resumeDeep} disabled={busy || pendingSave !== null}>恢复未完成章节</button>}{deepJob && deepJob.status.kind !== "completed" && deepJob.status.kind !== "cancelled" && <button type="button" className="tool-btn danger" onClick={() => void finishDeep()} disabled={busy}>结束任务</button>}</section>}

        {partialDocument && <section className="omi-knowledge-partial-box" role="alert"><strong>全文尚未完整处理</strong><p>{partialDocument.status.kind === "partial" ? partialDocument.status.detail : "部分材料不可用"}</p><label><input type="checkbox" checked={allowPartial} onChange={(event) => setAllowPartial(event.target.checked)} disabled={busy} />只用已处理材料继续；结果会明确标记为 partial</label></section>}

        <section className="omi-knowledge-budget-box"><strong>发送预算</strong><span>首轮应用可见输入上限 {budgetForMode(mode).firstRoundInputTokens.toLocaleString()} tokens</span><span>累计应用可见输入上限 {budgetForMode(mode).cumulativeInputTokens.toLocaleString()} tokens</span><span>最多 {budgetForMode(mode).maxAppCalls} 次应用调用</span><small>服务端 usage 另计；缺失时显示未知，不写成零。</small></section>
        </details>

        <div className="omi-reading-actions">
          {!preparedReady && !result && stage === "idle" && pendingSave === null && (
            <button type="button" className="omi-reading-quick" onClick={() => { autoStartRef.current = true; void prepareEvidence(); }} disabled={busy || !understanding.trim()} title="先在本机准备证据，成功后再自动开始检查">准备并开始</button>
          )}
          <button type="button" className="omi-reading-submit" onClick={() => void (preparedReady ? startCheck() : prepareEvidence())} disabled={busy || pendingSave !== null}>{stage === "idle" ? (preparedReady ? "开始检查" : "准备证据") : statusText(stage, progress)}</button>
          {busy && stage !== "saving" && <button type="button" className="omi-reading-cancel" onClick={() => void cancel()} disabled={canceling}>{canceling ? "正在取消…" : "取消检查"}</button>}
        </div>
        {error && <div className="omi-reading-error" role="alert">{error}</div>}
        {statusMessage && !error && <div className="omi-reading-status" role="status">{statusMessage}</div>}
        {queue?.currentPath && busy && <p className="omi-knowledge-queue-note">本机提取队列：{fileName(queue.currentPath)}{queue.currentProgress ? ` · 已处理 ${queue.currentProgress.processedPages}${queue.currentProgress.totalPages ? `/${queue.currentProgress.totalPages}` : ""}` : ""}</p>}

        {displayedPacket && <section className="omi-knowledge-evidence-box"><div className="omi-knowledge-evidence-heading"><div><h3>{assembly ? "本次拟发送证据" : "历史证据快照"}</h3><p>{selectedCount} 条证据{assembly ? ` · 检索候选 ${previewCandidates?.evidence.length ?? displayedPacket.evidence.length} 条 · 预算排除 ${assembly.excludedEvidenceIds.length} 条` : ""} · 证据输入估算 {assembly?.estimatedInputTokens ?? displayedPacket.estimatedTokens} tokens</p><small>{assembly ? "这是后端实际预算装配结果；改动理解、范围或文档后必须重新准备。" : "这是检查当时的本地证据快照；提示词和你的理解另计。"}</small></div><button type="button" className="tool-btn" onClick={() => setShowEvidence((value) => !value)}>{showEvidence ? "收起证据" : "查看发送证据"}</button></div>{assembly && assembly.excludedEvidenceIds.length > 0 && <div className="omi-knowledge-coverage-note"><span>本次预算排除 {assembly.excludedEvidenceIds.length} 条候选；下面只列出拟发送证据。</span><details><summary>查看被排除的候选</summary>{(previewCandidates?.evidence ?? []).filter((evidence) => assembly.excludedEvidenceIds.includes(evidence.id)).map((evidence) => <p key={evidence.id}>{sourceLabel(evidence)} · {evidenceRoleLabel(evidence.role)}<br /><em>{evidence.quote}</em></p>)}</details></div>}{assembly && !assembly.canCall && <div className="omi-knowledge-coverage-note"><span>当前材料即使按预算裁剪也无法发送；请缩小范围或提高已确认的预算后再准备。</span></div>}{(displayedPacket.coverage.extraction.status !== "complete" || displayedPacket.coverage.selectedEvidence.status !== "complete" || displayedPacket.gaps.length > 0) && <div className="omi-knowledge-coverage-note">{displayedPacket.coverage.extraction.status !== "complete" && <span>原文提取覆盖：{coverageStatusLabel(displayedPacket.coverage.extraction.status)}</span>}{displayedPacket.coverage.selectedEvidence.status !== "complete" && <span>证据范围：{coverageStatusLabel(displayedPacket.coverage.selectedEvidence.status)}</span>}{displayedPacket.gaps.slice(0, 3).map((gap, index) => <span key={`${gap.kind}-${index}`}>{gapText(gap)}</span>)}</div>}{showEvidence && <div className="omi-knowledge-evidence-list">{displayedPacket.evidence.filter((evidence) => displayedEvidenceIds.includes(evidence.id)).map((evidence) => <label className="omi-knowledge-evidence-row is-selected" key={evidence.id}><input type="checkbox" checked readOnly disabled /><span><b>{sourceLabel(evidence)}</b><small>{evidenceRoleLabel(evidence.role)} · {sourceKindLabel(evidence.sourceKind)}{evidence.pdf?.textSource === "ocr" ? " · OCR" : ""}</small><em>{evidence.quote}</em></span><button type="button" onClick={(event) => { event.preventDefault(); void openEvidence(evidence); }} disabled={busy}>回到出处</button></label>)}</div>}</section>}

        {result && <section className="omi-knowledge-result" aria-label="理解检查结果"><div className="omi-knowledge-result-head"><span>检查结果</span><time>{record ? displayTime(record.createdAt) : "刚刚"}</time></div><p className="omi-knowledge-answer">{result.answer}</p><div className="omi-knowledge-result-group"><h3>原文理解</h3>{result.checks.length === 0 ? <p className="omi-knowledge-empty-inline">没有返回具体分类；请结合材料边界阅读回答。</p> : result.checks.map((check, index) => <article className={`omi-knowledge-check is-${check.kind}`} key={`${check.kind}-${index}`}><strong>{check.kind === "correct" ? "理解正确" : check.kind === "missing" ? "有遗漏" : check.kind === "misread" ? "可能误读" : "材料不足"}</strong><p>{check.text}</p>{check.suggestion && <small>{check.suggestion}</small>}{check.sources.map((source, sourceIndex) => { const evidence = evidenceById.get(source.evidenceId); return evidence ? <button type="button" className="omi-knowledge-citation" key={`${source.evidenceId}-${sourceIndex}`} onClick={() => void openEvidence(evidence, source.exactQuote)}>出处：{source.exactQuote}</button> : <span className="omi-knowledge-citation is-missing" key={`${source.evidenceId}-${sourceIndex}`}>出处版本已变化：{source.evidenceId}</span>; })}{check.kind !== "correct" && (() => { const originId = `check:${record?.id ?? result.requestId}#${index}`; return <button type="button" className="omi-knowledge-to-card" disabled={cardBusy || cardedChecks.has(originId)} onClick={() => void addCheckCard(check, originId)}>{cardedChecks.has(originId) ? "已加入复习" : "转为复习卡片"}</button>; })()}</article>)}</div>{result.supplements.length > 0 && <div className="omi-knowledge-result-group"><h3>补充资料</h3>{result.supplements.map((supplement, index) => <article className={`omi-knowledge-supplement is-${supplement.kind}`} key={`${supplement.kind}-${index}`}><strong>{supplement.kind === "support" ? "支持" : supplement.kind === "context" ? "补充背景" : "存在冲突"}</strong><p>{supplement.text}</p>{supplement.sources.map((source, sourceIndex) => { const evidence = evidenceById.get(source.evidenceId); return evidence ? <button type="button" className="omi-knowledge-citation" key={`${source.evidenceId}-${sourceIndex}`} onClick={() => void openEvidence(evidence, source.exactQuote)}>出处：{source.exactQuote}</button> : <span className="omi-knowledge-citation is-missing" key={`${source.evidenceId}-${sourceIndex}`}>出处版本已变化：{source.evidenceId}</span>; })}</article>)}</div>}{result.limitations.length > 0 && <div className="omi-knowledge-result-group"><h3>覆盖限制</h3><ul>{result.limitations.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></div>}<p className="omi-knowledge-usage">{usageText(result)} · 应用调用轮次 {responseAppCalls(result)}/2</p><label className="omi-knowledge-revision"><span>写下修订后的理解（由你填写）</span><textarea value={revisionText} onChange={(event) => setRevisionText(event.target.value)} placeholder="根据反馈补充前提、边界或反例，再用自己的话改写…" rows={4} disabled={busy || revisionBusy} /><small>修订保存在本地，不改写检查前原话或 AI 返回。</small></label>{revisionNotice && <p className="omi-knowledge-revision-notice" role="status">{revisionNotice}</p>}{revisions.length > 0 && <div className="omi-knowledge-revision-list"><strong>已保存的修订</strong>{revisions.map((revision) => <div key={revision.id}><time>{displayTime(revision.createdAt)}</time><p>{revision.text}</p><small>{revision.isCard ? "已作为思考卡片" : "仅保存修订"}</small></div>)}</div>}<div className="omi-reading-result-actions"><button type="button" onClick={() => pendingSave && void retrySave()} disabled={!pendingSave || busy}>{pendingSave ? "重试保存" : "已保存到本地历史"}</button><button type="button" onClick={() => void saveRevision(false)} disabled={busy || revisionBusy || !revisionText.trim()}>{revisionBusy ? "保存中…" : "保存修订"}</button><button type="button" onClick={() => void saveRevision(true)} disabled={busy || revisionBusy || !revisionText.trim()}>保存为思考卡片</button>{revisionCardId && <button type="button" onClick={() => void (async () => { setRevisionBusy(true); try { const updated = await setCheckRevisionCard(revisionCardId, false); if (updated) { setRevisions((current) => current.map((item) => item.id === updated.id ? updated : item)); setRevisionCardId(null); setRevisionNotice("已移出卡片列表，修订内容仍保留。"); } } catch (reason) { setRevisionNotice(`取消卡片失败：${errorMessage(reason)}`); } finally { setRevisionBusy(false); } })()} disabled={busy || revisionBusy}>取消卡片</button>}<button type="button" onClick={() => void exportCurrentCheck()} disabled={busy || revisionBusy}>导出这条检查</button></div><div className="omi-knowledge-export-option"><label><input type="checkbox" checked={includeAbsolutePaths} onChange={(event) => setIncludeAbsolutePaths(event.target.checked)} />导出时包含本机绝对路径</label><small>默认只写文件名、页码和章节，避免分享时暴露本机目录。</small></div></section>}

        <section className="omi-reading-history" aria-label="历史理解检查"><div className="omi-reading-history-head"><h3>{showAllHistory ? "全部历史检查" : "当前来源的历史检查"}</h3><div><span>{activeHistory.length} 条</span><button type="button" className="tool-btn" onClick={() => setShowAllHistory((value) => !value)}>{showAllHistory ? "只看当前来源" : "管理全部历史"}</button></div></div>{activeHistory.length === 0 ? <p className="omi-reading-empty">完成一次检查后，会按文件、版本、选区、模式分别保存。</p> : activeHistory.map((item) => { const isCurrentSource = item.task.source.path === launch.source.path && item.task.mode === mode; const historyContent = <><span>{item.task.mode === "selection" ? "选区检查" : "整篇检查"}</span><time>{displayTime(item.createdAt)}</time><small title={item.task.source.path}>{isCurrentSource ? (item.originalUnderstanding ?? item.task.understanding) : `外部来源：${fileName(item.task.source.path)}`}</small></>; return <div className="omi-reading-history-row" key={item.id}>{isCurrentSource ? <button type="button" className={`omi-reading-history-item${record?.id === item.id ? " is-active" : ""}`} onClick={() => void selectHistory(item)}>{historyContent}</button> : <div className="omi-reading-history-item is-external" aria-disabled="true">{historyContent}</div>}<button type="button" className="tool-btn danger" aria-label="删除此历史检查" onClick={() => void removeHistory(item)} disabled={busy}>删除</button></div>; })}</section>
      </div>
    </aside>
  );
}

export default KnowledgeCheckPanel;
