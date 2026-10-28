import { api } from "./api";
import {
  createAnnotation,
  readAnnotations,
  updateAnnotation,
  type Annotation,
} from "./annotations";
import type {
  ReadingAiResponse,
  ReadingAiTask,
  ReadingAnalysis,
  ReadingClaim,
  ReadingSource,
  UnderstandingCheck,
} from "./readingAiTypes";
import type { PdfAnchor, PdfRect } from "./pdfTypes";

export const READING_AI_FILE = "reading-ai.json";
const FORMAT_VERSION = 1 as const;
const MAX_QUOTE_CHARS = 12_000;
const MAX_CONTEXT_CHARS = 600;
const MAX_INSTRUCTION_CHARS = 6_000;
const MAX_RESULT_ITEMS = 50;
const MAX_RESULT_TEXT_CHARS = 12_000;

export interface ReadingAnalysisDocument {
  version: typeof FORMAT_VERSION;
  analyses: ReadingAnalysis[];
}

export type ReadingAiAnalysisListener = (analyses: ReadingAnalysis[]) => void;

/** Thrown when the persisted reading-AI file is malformed. */
export class ReadingAiStorageError extends Error {
  readonly code = "invalid-reading-ai";

  constructor(message: string) {
    super(message);
    this.name = "ReadingAiStorageError";
  }
}

const EMPTY_DOCUMENT: ReadingAnalysisDocument = { version: FORMAT_VERSION, analyses: [] };
const analysisListeners = new Set<ReadingAiAnalysisListener>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clonePdfAnchor(pdf: PdfAnchor | undefined): PdfAnchor | undefined {
  if (!pdf) return undefined;
  return {
    page: pdf.page,
    documentHash: pdf.documentHash,
    textSource: pdf.textSource,
    rects: pdf.rects.map((rect) => ({ ...rect })),
  };
}

function assertPdfRect(value: unknown, label: string): asserts value is PdfRect {
  if (!isRecord(value)) throw new ReadingAiStorageError(`${label} 必须是对象`);
  if (!["x", "y", "width", "height"].every((field) => isFiniteNumber(value[field]))) {
    throw new ReadingAiStorageError(`${label} 坐标必须是有限数字`);
  }
  const x = value.x as number;
  const y = value.y as number;
  const width = value.width as number;
  const height = value.height as number;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) {
    throw new ReadingAiStorageError(`${label} 坐标范围无效`);
  }
}

function assertPdfAnchor(value: unknown, label: string): asserts value is PdfAnchor {
  if (!isRecord(value)) throw new ReadingAiStorageError(`${label} 必须是对象`);
  if (!isFiniteInteger(value.page) || value.page <= 0) {
    throw new ReadingAiStorageError(`${label}.page 必须是正整数`);
  }
  if (typeof value.documentHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(value.documentHash)) {
    throw new ReadingAiStorageError(`${label}.documentHash 必须是 64 位十六进制 SHA-256`);
  }
  if (value.textSource !== "text" && value.textSource !== "ocr") {
    throw new ReadingAiStorageError(`${label}.textSource 只能是 text 或 ocr`);
  }
  if (!Array.isArray(value.rects) || value.rects.length < 1 || value.rects.length > 500) {
    throw new ReadingAiStorageError(`${label}.rects 数量必须在 1..500 之间`);
  }
  value.rects.forEach((rect, index) => assertPdfRect(rect, `${label}.rects[${index}]`));
}

/** String.length counts UTF-16 code units; the backend counts Unicode chars. */
function unicodeLength(value: string): number {
  return Array.from(value).length;
}

function assertMaxLength(value: string, label: string, maximum: number): void {
  if (unicodeLength(value) > maximum) {
    throw new ReadingAiStorageError(`${label}超过 ${maximum} 个字符上限`);
  }
}

function assertNonEmptyString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ReadingAiStorageError(`${label} 必须是非空字符串`);
  }
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") throw new ReadingAiStorageError(`${label} 类型错误`);
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new ReadingAiStorageError(`${label} 必须是数组`);
  if (value.length > MAX_RESULT_ITEMS) throw new ReadingAiStorageError(`${label} 不能超过 ${MAX_RESULT_ITEMS} 项`);
  return value.map((item, index) => {
    assertString(item, `${label}[${index}]`);
    assertMaxLength(item, `${label}[${index}]`, MAX_RESULT_TEXT_CHARS);
    return item;
  });
}

function assertReadingSource(value: unknown, label: string): asserts value is ReadingSource {
  if (!isRecord(value)) throw new ReadingAiStorageError(`${label} 必须是对象`);
  assertNonEmptyString(value.path, `${label}.path`);
  assertNonEmptyString(value.quote, `${label}.quote`);
  assertMaxLength(value.quote, `${label}.quote`, MAX_QUOTE_CHARS);
  if (!isFiniteInteger(value.start) || !isFiniteInteger(value.end) || value.start < 0 || value.end <= value.start) {
    throw new ReadingAiStorageError(`${label}.范围无效`);
  }
  assertString(value.prefix, `${label}.prefix`);
  assertString(value.suffix, `${label}.suffix`);
  assertMaxLength(value.prefix, `${label}.prefix`, MAX_CONTEXT_CHARS);
  assertMaxLength(value.suffix, `${label}.suffix`, MAX_CONTEXT_CHARS);
  // heading was added after the first records were written. Missing headings
  // are deliberately normalized in sourceFromRecord instead of being treated
  // as a corrupt historical record.
  if (value.heading !== undefined) assertString(value.heading, `${label}.heading`);
  if (value.annotationId !== undefined) assertNonEmptyString(value.annotationId, `${label}.annotationId`);
  if (value.pdf !== undefined) assertPdfAnchor(value.pdf, `${label}.pdf`);
}

function sourceFromRecord(value: unknown, label: string): ReadingSource {
  assertReadingSource(value, label);
  const source = value as unknown as Record<string, unknown>;
  return {
    path: source.path as string,
    quote: source.quote as string,
    start: source.start as number,
    end: source.end as number,
    prefix: source.prefix as string,
    suffix: source.suffix as string,
    heading: source.heading === undefined ? "" : source.heading as string,
    ...(source.annotationId === undefined ? {} : { annotationId: source.annotationId as string }),
    ...(source.pdf === undefined ? {} : { pdf: clonePdfAnchor(source.pdf as PdfAnchor) }),
  };
}

function assertReadingTask(value: unknown, label = "task"): asserts value is ReadingAiTask {
  if (!isRecord(value)) throw new ReadingAiStorageError(`${label} 必须是对象`);
  assertNonEmptyString(value.requestId, `${label}.requestId`);
  if (value.mode !== "ask" && value.mode !== "check") {
    throw new ReadingAiStorageError(`${label}.mode 只能是 ask 或 check`);
  }
  assertReadingSource(value.source, `${label}.source`);
  if (value.mode === "ask") {
    assertString(value.question, `${label}.question`);
    assertMaxLength(value.question, `${label}.question`, MAX_INSTRUCTION_CHARS);
  }
  if (value.mode === "check") {
    assertString(value.understanding, `${label}.understanding`);
    assertMaxLength(value.understanding, `${label}.understanding`, MAX_INSTRUCTION_CHARS);
  }
}

function assertClaim(value: unknown, index: number): asserts value is ReadingClaim {
  if (!isRecord(value)) throw new ReadingAiStorageError(`result.claims[${index}] 必须是对象`);
  if (value.kind !== "source" && value.kind !== "interpretation" && value.kind !== "inference") {
    throw new ReadingAiStorageError(`result.claims[${index}].kind 无效`);
  }
  assertString(value.text, `result.claims[${index}].text`);
  assertMaxLength(value.text, `result.claims[${index}].text`, MAX_RESULT_TEXT_CHARS);
  const evidence = stringArray(value.evidence, `result.claims[${index}].evidence`);
  if (value.kind === "source" && evidence.length === 0) {
    throw new ReadingAiStorageError(`result.claims[${index}] 的 source claim 必须引用原文`);
  }
}

function assertCheck(value: unknown, index: number): asserts value is UnderstandingCheck {
  if (!isRecord(value)) throw new ReadingAiStorageError(`result.checks[${index}] 必须是对象`);
  if (value.kind !== "correct" && value.kind !== "missing" && value.kind !== "misread" && value.kind !== "unsupported") {
    throw new ReadingAiStorageError(`result.checks[${index}].kind 无效`);
  }
  assertString(value.text, `result.checks[${index}].text`);
  const evidence = stringArray(value.evidence, `result.checks[${index}].evidence`);
  if (value.kind !== "unsupported" && evidence.length === 0) {
    throw new ReadingAiStorageError(`result.checks[${index}] 的 ${value.kind} 必须引用原文`);
  }
  assertMaxLength(value.text, `result.checks[${index}].text`, MAX_RESULT_TEXT_CHARS);
  assertString(value.suggestion, `result.checks[${index}].suggestion`);
  assertMaxLength(value.suggestion, `result.checks[${index}].suggestion`, MAX_RESULT_TEXT_CHARS);
}

function assertEvidenceReferences(source: ReadingSource, evidence: string[], label: string): void {
  const allowed = [source.quote, source.prefix, source.suffix];
  evidence.forEach((reference, index) => {
    if (reference.length === 0 || !allowed.some((part) => part.includes(reference))) {
      throw new ReadingAiStorageError(`${label}[${index}] 不是原文 quote/prefix/suffix 的精确子串`);
    }
  });
}

/**
 * Validate a model response before it enters local history.
 *
 * Evidence is intentionally checked against the three anchor strings only;
 * an LLM cannot introduce a citation from text outside the selected source.
 */
export function validateResponse(task: ReadingAiTask, response: unknown): ReadingAiResponse {
  assertReadingTask(task);
  if (!isRecord(response)) throw new ReadingAiStorageError("阅读 AI 响应必须是对象");
  assertNonEmptyString(response.requestId, "response.requestId");
  if (response.requestId !== task.requestId) {
    throw new ReadingAiStorageError("阅读 AI 响应 requestId 与任务不一致");
  }
  if (response.provider !== "codex") throw new ReadingAiStorageError("阅读 AI 响应 provider 无效");
  if (!isRecord(response.result)) throw new ReadingAiStorageError("阅读 AI 响应 result 必须是对象");
  const result = response.result;
  assertString(result.answer, "response.result.answer");
  assertMaxLength(result.answer, "response.result.answer", MAX_RESULT_TEXT_CHARS);
  if (!Array.isArray(result.claims)) throw new ReadingAiStorageError("response.result.claims 必须是数组");
  if (result.claims.length > MAX_RESULT_ITEMS) throw new ReadingAiStorageError(`response.result.claims 不能超过 ${MAX_RESULT_ITEMS} 项`);
  result.claims.forEach((claim, index) => assertClaim(claim, index));
  if (!Array.isArray(result.checks)) throw new ReadingAiStorageError("response.result.checks 必须是数组");
  if (result.checks.length > MAX_RESULT_ITEMS) throw new ReadingAiStorageError(`response.result.checks 不能超过 ${MAX_RESULT_ITEMS} 项`);
  result.checks.forEach((check, index) => assertCheck(check, index));
  const questions = stringArray(result.questions, "response.result.questions");
  const limitations = stringArray(result.limitations, "response.result.limitations");
  if (task.mode === "ask" && result.claims.length === 0 && limitations.length === 0) {
    throw new ReadingAiStorageError("ask 响应至少需要 claims 或 limitations");
  }
  if (task.mode === "check" && result.checks.length === 0 && limitations.length === 0) {
    throw new ReadingAiStorageError("check 响应至少需要 checks 或 limitations");
  }
  const source = task.source;
  result.claims.forEach((claim, index) => {
    assertEvidenceReferences(source, claim.evidence, `response.result.claims[${index}].evidence`);
  });
  result.checks.forEach((check, index) => {
    assertEvidenceReferences(source, check.evidence, `response.result.checks[${index}].evidence`);
  });
  return {
    requestId: response.requestId,
    provider: "codex",
    result: {
      answer: result.answer,
      claims: result.claims.map((claim) => ({
        kind: claim.kind,
        text: claim.text,
        evidence: [...claim.evidence],
      })),
      checks: result.checks.map((check) => ({
        kind: check.kind,
        text: check.text,
        evidence: [...check.evidence],
        suggestion: check.suggestion,
      })),
      questions,
      limitations,
    },
  };
}

function parseTask(value: unknown, label: string): ReadingAiTask {
  assertReadingTask(value, label);
  const task = value as ReadingAiTask;
  return task.mode === "ask"
    ? { requestId: task.requestId, mode: "ask", question: task.question, source: sourceFromRecord(task.source, `${label}.source`) }
    : { requestId: task.requestId, mode: "check", understanding: task.understanding, source: sourceFromRecord(task.source, `${label}.source`) };
}

function normalizeTask(task: ReadingAiTask): ReadingAiTask {
  return parseTask(task, "task");
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function parseAnalysis(value: unknown, index: number): ReadingAnalysis {
  if (!isRecord(value)) throw new ReadingAiStorageError(`analyses[${index}] 必须是对象`);
  assertNonEmptyString(value.id, `analyses[${index}].id`);
  if (!isFiniteInteger(value.createdAt) || value.createdAt <= 0) {
    throw new ReadingAiStorageError(`analyses[${index}].createdAt 无效`);
  }
  const task = parseTask(value.task, `analyses[${index}].task`);
  const response = validateResponse(task, value.response);
  if (value.cardId !== undefined) assertNonEmptyString(value.cardId, `analyses[${index}].cardId`);
  return {
    id: value.id as string,
    task,
    response,
    createdAt: value.createdAt as number,
    ...(value.cardId === undefined ? {} : { cardId: value.cardId as string }),
  };
}

function parseDocument(content: string | null | undefined): ReadingAnalysisDocument {
  if (content === null || content === undefined || content.trim() === "") {
    return { version: EMPTY_DOCUMENT.version, analyses: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    throw new ReadingAiStorageError("reading-ai.json 不是有效 JSON");
  }
  if (!isRecord(parsed) || parsed.version !== FORMAT_VERSION || !Array.isArray(parsed.analyses)) {
    throw new ReadingAiStorageError("reading-ai.json 格式版本不受支持");
  }
  const ids = new Set<string>();
  const analyses = parsed.analyses.map((item, index) => {
    const analysis = parseAnalysis(item, index);
    if (ids.has(analysis.id)) throw new ReadingAiStorageError(`analyses[${index}] id 重复`);
    ids.add(analysis.id);
    return analysis;
  });
  return { version: FORMAT_VERSION, analyses };
}

function cloneReadingSource(source: ReadingSource): ReadingSource {
  return {
    path: source.path,
    quote: source.quote,
    start: source.start,
    end: source.end,
    prefix: source.prefix,
    suffix: source.suffix,
    heading: source.heading,
    ...(source.annotationId === undefined ? {} : { annotationId: source.annotationId }),
    ...(source.pdf === undefined ? {} : { pdf: clonePdfAnchor(source.pdf) }),
  };
}

async function readDocument(): Promise<ReadingAnalysisDocument> {
  const result = await api.readAppData(READING_AI_FILE);
  return parseDocument(result.content);
}

function cloneAnalysis(analysis: ReadingAnalysis): ReadingAnalysis {
  return {
    id: analysis.id,
    task: analysis.task.mode === "ask"
      ? { ...analysis.task, source: cloneReadingSource(analysis.task.source) }
      : { ...analysis.task, source: cloneReadingSource(analysis.task.source) },
    response: {
      requestId: analysis.response.requestId,
      provider: "codex",
      result: {
        answer: analysis.response.result.answer,
        claims: analysis.response.result.claims.map((claim) => ({ ...claim, evidence: [...claim.evidence] })),
        checks: analysis.response.result.checks.map((check) => ({ ...check, evidence: [...check.evidence] })),
        questions: [...analysis.response.result.questions],
        limitations: [...analysis.response.result.limitations],
      },
    },
    createdAt: analysis.createdAt,
    ...(analysis.cardId === undefined ? {} : { cardId: analysis.cardId }),
  };
}

function notifyAnalyses(document: ReadingAnalysisDocument): void {
  const snapshot = document.analyses.map(cloneAnalysis);
  for (const listener of analysisListeners) {
    try {
      listener(snapshot.map(cloneAnalysis));
    } catch {
      // Persistence has succeeded; presentation subscribers are best effort.
    }
  }
}

async function writeDocument(document: ReadingAnalysisDocument): Promise<void> {
  await api.writeAppData(READING_AI_FILE, JSON.stringify(document, null, 2));
  notifyAnalyses(document);
}

export function subscribeReadingAnalyses(listener: ReadingAiAnalysisListener): () => void {
  analysisListeners.add(listener);
  return () => { analysisListeners.delete(listener); };
}

/** Read all analyses, optionally linked to an annotation/card id. */
export async function readReadingAnalyses(annotationId?: string): Promise<ReadingAnalysis[]> {
  const document = await readDocument();
  const analyses = annotationId === undefined
    ? document.analyses
    : document.analyses.filter((analysis) =>
      analysis.task.source.annotationId === annotationId || analysis.cardId === annotationId,
    );
  return analyses.map(cloneAnalysis);
}

function randomId(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.randomUUID) return cryptoObject.randomUUID();
  return `reading-analysis-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function uniqueAnalysisId(document: ReadingAnalysisDocument): string {
  const ids = new Set(document.analyses.map((analysis) => analysis.id));
  let id = randomId();
  while (ids.has(id)) id = randomId();
  return id;
}

// Keep reading-AI mutations alive after rejection so a failed write cannot
// permanently block a later retry.
let writeQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

/** Persist a validated model response without touching the user's annotation note. */
export function saveReadingAnalysis(task: ReadingAiTask, response: ReadingAiResponse): Promise<ReadingAnalysis> {
  return enqueue(async () => {
    const normalizedTask = normalizeTask(task);
    const validatedResponse = validateResponse(normalizedTask, response);
    const document = await readDocument();
    const sameRequest = document.analyses.filter((analysis) => analysis.task.requestId === normalizedTask.requestId);
    if (sameRequest.length > 0) {
      const first = sameRequest[0];
      const matches = sameRequest.every((analysis) =>
        sameJson(analysis.task, normalizedTask) && sameJson(analysis.response, validatedResponse),
      );
      if (!matches) {
        throw new ReadingAiStorageError("相同 requestId 已有不同任务或响应，拒绝覆盖以避免结果串线");
      }
      return cloneAnalysis(first);
    }
    const analysis: ReadingAnalysis = {
      id: uniqueAnalysisId(document),
      task: normalizedTask,
      response: validatedResponse,
      createdAt: Date.now(),
    };
    const analyses = [...document.analyses, analysis];
    await writeDocument({ version: FORMAT_VERSION, analyses });
    return cloneAnalysis(analysis);
  });
}

function samePdfAnchor(left: PdfAnchor | undefined, right: PdfAnchor | undefined): boolean {
  if (!left || !right) return left === right;
  return left.page === right.page
    && left.documentHash === right.documentHash
    && left.textSource === right.textSource;
}

/** Compare the physical PDF page identity while ignoring selection geometry. */
export function sameSourcePage(left: ReadingSource, right: ReadingSource): boolean {
  return left.path === right.path && samePdfAnchor(left.pdf, right.pdf);
}

/** Compare document identity without conflating two PDF pages or revisions. */
export function sameSourceDocument(left: ReadingSource, right: ReadingSource): boolean {
  if (left.path !== right.path) return false;
  if (left.pdf || right.pdf) {
    return Boolean(left.pdf && right.pdf) && left.pdf?.documentHash === right.pdf?.documentHash;
  }
  return true;
}

function sameAnchor(annotation: Annotation, source: ReadingSource): boolean {
  return sameSourcePage({
      path: annotation.path,
      quote: annotation.quote,
      start: annotation.start,
      end: annotation.end,
      prefix: annotation.prefix,
      suffix: annotation.suffix,
      heading: "",
      pdf: annotation.pdf,
    }, source)
    && annotation.quote === source.quote
    && annotation.start === source.start
    && annotation.end === source.end
    && annotation.prefix === source.prefix
    && annotation.suffix === source.suffix
    && samePdfAnchor(annotation.pdf, source.pdf);
}

function cardNote(task: ReadingAiTask): string {
  return task.mode === "check" ? task.understanding : "";
}

/**
 * Link an analysis to an existing annotation or create its source card.
 *
 * The anchor lookup makes the operation recoverable when card creation has
 * succeeded but persisting `analysis.cardId` failed: a retry reuses the card
 * instead of creating a second one. Existing notes are never overwritten.
 */
export function saveAnalysisToCard(analysisId: string): Promise<Annotation> {
  return enqueue(async () => {
    assertNonEmptyString(analysisId, "analysisId");
    const document = await readDocument();
    const index = document.analyses.findIndex((analysis) => analysis.id === analysisId);
    if (index < 0) throw new ReadingAiStorageError("找不到要保存的阅读分析");
    const analysis = document.analyses[index];
    let annotations = await readAnnotations();

    if (analysis.cardId) {
      const existingCard = annotations.find((annotation) => annotation.id === analysis.cardId);
      if (existingCard) {
        const card = existingCard.isCard
          ? existingCard
          : await updateAnnotation(existingCard.id, { isCard: true });
        if (card) return card;
      }
    }

    let card: Annotation | null = null;
    const linkedId = analysis.task.source.annotationId;
    if (linkedId) {
      card = await updateAnnotation(linkedId, { isCard: true });
    }

    if (!card) {
      // Re-read after a deleted link and before creating. This also finds a
      // card left behind by a previous attempt whose association write failed.
      annotations = await readAnnotations();
      // Prefer the explicit source annotation when it is still present. If
      // it was deleted, reuse an existing card first, then a regular
      // underline at the same anchor so the document does not get a second
      // invisible decoration. Updating the matching underline preserves its
      // note and only changes isCard.
      const candidates = annotations.filter((annotation) => sameAnchor(annotation, analysis.task.source));
      const linkedCandidate = linkedId ? candidates.find((annotation) => annotation.id === linkedId) : undefined;
      const anchored = linkedCandidate ?? candidates.find((annotation) => annotation.isCard) ?? candidates[0];
      if (anchored) {
        card = anchored.isCard ? anchored : await updateAnnotation(anchored.id, { isCard: true });
      }
    }

    if (!card) {
      const source = analysis.task.source;
      card = await createAnnotation({
        path: source.path,
        quote: source.quote,
        start: source.start,
        end: source.end,
        prefix: source.prefix,
        suffix: source.suffix,
        note: cardNote(analysis.task),
        isCard: true,
        color: "card",
        pdf: clonePdfAnchor(source.pdf),
      });
    }

    if (analysis.cardId !== card.id) {
      const nextAnalyses = document.analyses.map((item, itemIndex) =>
        itemIndex === index ? { ...item, cardId: card.id } : item,
      );
      await writeDocument({ version: FORMAT_VERSION, analyses: nextAnalyses });
    }
    return card;
  });
}

/** Convert an existing annotation into a source anchor for a reading task. */
export function sourceFromAnnotation(annotation: Annotation): ReadingSource {
  return {
    path: annotation.path,
    quote: annotation.quote,
    start: annotation.start,
    end: annotation.end,
    prefix: annotation.prefix,
    suffix: annotation.suffix,
    heading: "",
    annotationId: annotation.id,
    ...(annotation.pdf === undefined ? {} : { pdf: clonePdfAnchor(annotation.pdf) }),
  };
}
