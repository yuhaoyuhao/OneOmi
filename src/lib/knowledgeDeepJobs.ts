import { api } from "./api";
import type {
  CheckResponse,
  CheckTask,
  DeepBatch,
  DeepBatchStatus,
  DeepAttempt,
  DeepAttemptStatus,
  DeepBudget,
  DeepJob,
  DeepJobStatus,
  SourceVersion,
} from "./knowledgeTypes";
import type { ReadingSource } from "./readingAiTypes";
import type { PdfAnchor, PdfRect } from "./pdfTypes";
import { parseKnowledgeCheckTask, parseKnowledgeRetrievalPacket, validateKnowledgeCheck, KnowledgeCheckStorageError } from "./knowledgeChecks";

export const KNOWLEDGE_DEEP_JOBS_FILE = "knowledge-deep-jobs.json";
export const KNOWLEDGE_DEEP_JOBS_VERSION = 1 as const;

const MAX_JOBS = 50;
const MAX_BATCHES = 500;

export interface DeepJobDocument {
  version: typeof KNOWLEDGE_DEEP_JOBS_VERSION;
  jobs: DeepJob[];
}

export type DeepJobListener = (jobs: DeepJob[]) => void;

const listeners = new Set<DeepJobListener>();
const emptyDocument: DeepJobDocument = { version: KNOWLEDGE_DEEP_JOBS_VERSION, jobs: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new KnowledgeCheckStorageError(`${label} 必须是对象`);
}

function assertKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  Object.keys(value).forEach((key) => { if (!allowed.has(key)) throw new KnowledgeCheckStorageError(`${label} 包含未知字段：${key}`); });
}

function assertString(value: unknown, label: string, max = 12_000): asserts value is string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) throw new KnowledgeCheckStorageError(`${label} 字符串无效`);
}

function assertNonEmptyString(value: unknown, label: string, max = 12_000): asserts value is string {
  assertString(value, label, max);
  if (value.trim().length === 0) throw new KnowledgeCheckStorageError(`${label} 不能为空`);
}

function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) throw new KnowledgeCheckStorageError(`${label} 必须是非负整数`);
}

function assertPositiveInteger(value: unknown, label: string): asserts value is number {
  assertNonNegativeInteger(value, label);
  if (value <= 0) throw new KnowledgeCheckStorageError(`${label} 必须是正整数`);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePdfRect(value: unknown, label: string): PdfRect {
  assertRecord(value, label);
  assertKeys(value, ["x", "y", "width", "height"], label);
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y) || !isFiniteNumber(value.width) || !isFiniteNumber(value.height)) throw new KnowledgeCheckStorageError(`${label} 坐标无效`);
  const { x, y, width, height } = value;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) throw new KnowledgeCheckStorageError(`${label} 坐标范围无效`);
  return { x, y, width, height };
}

function parsePdfAnchor(value: unknown, label: string): PdfAnchor {
  assertRecord(value, label);
  assertKeys(value, ["page", "documentHash", "textSource", "rects"], label);
  assertPositiveInteger(value.page, `${label}.page`);
  assertString(value.documentHash, `${label}.documentHash`, 128);
  if (!/^[0-9a-f]{64}$/iu.test(value.documentHash)) throw new KnowledgeCheckStorageError(`${label}.documentHash 无效`);
  if (value.textSource !== "text" && value.textSource !== "ocr") throw new KnowledgeCheckStorageError(`${label}.textSource 无效`);
  if (!Array.isArray(value.rects) || value.rects.length === 0 || value.rects.length > 500) throw new KnowledgeCheckStorageError(`${label}.rects 无效`);
  return { page: value.page, documentHash: value.documentHash, textSource: value.textSource, rects: value.rects.map((item, index) => parsePdfRect(item, `${label}.rects[${index}]`)) };
}

function parseSource(value: unknown, label: string): ReadingSource {
  assertRecord(value, label);
  assertKeys(value, ["path", "quote", "start", "end", "prefix", "suffix", "heading", "annotationId", "pdf"], label);
  assertNonEmptyString(value.path, `${label}.path`, 4096);
  assertString(value.quote, `${label}.quote`, 12_000);
  assertNonNegativeInteger(value.start, `${label}.start`);
  assertNonNegativeInteger(value.end, `${label}.end`);
  if (value.end < value.start || value.end - value.start !== value.quote.length) throw new KnowledgeCheckStorageError(`${label} 范围无效`);
  assertString(value.prefix, `${label}.prefix`, 2_000);
  assertString(value.suffix, `${label}.suffix`, 2_000);
  assertString(value.heading, `${label}.heading`, 2_000);
  if (value.annotationId !== undefined) assertNonEmptyString(value.annotationId, `${label}.annotationId`, 256);
  const pdf = value.pdf === undefined ? undefined : parsePdfAnchor(value.pdf, `${label}.pdf`);
  return {
    path: value.path,
    quote: value.quote,
    start: value.start,
    end: value.end,
    prefix: value.prefix,
    suffix: value.suffix,
    heading: value.heading,
    ...(value.annotationId === undefined ? {} : { annotationId: value.annotationId }),
    ...(pdf === undefined ? {} : { pdf }),
  };
}

function parseSourceVersion(value: unknown, label: string): SourceVersion {
  assertRecord(value, label);
  assertKeys(value, ["documentHash", "extractionVersion"], label);
  if (value.documentHash !== null) assertString(value.documentHash, `${label}.documentHash`, 128);
  if (value.extractionVersion !== null) assertString(value.extractionVersion, `${label}.extractionVersion`, 256);
  return { documentHash: value.documentHash === null ? null : value.documentHash, extractionVersion: value.extractionVersion === null ? null : value.extractionVersion };
}

function parseBudget(value: unknown): DeepBudget {
  assertRecord(value, "job.budget");
  assertKeys(value, ["maxInputTokens", "maxAppCalls", "maxBatches"], "job.budget");
  assertPositiveInteger(value.maxInputTokens, "job.budget.maxInputTokens");
  assertPositiveInteger(value.maxAppCalls, "job.budget.maxAppCalls");
  assertPositiveInteger(value.maxBatches, "job.budget.maxBatches");
  return { maxInputTokens: value.maxInputTokens, maxAppCalls: value.maxAppCalls, maxBatches: value.maxBatches };
}

function parseAttemptStatus(value: unknown, label: string): DeepAttemptStatus {
  if (value !== "reserved" && value !== "completed" && value !== "failed" && value !== "cancelled") throw new KnowledgeCheckStorageError(`${label} 状态无效`);
  return value;
}

function parseAttempt(value: unknown, index: number, label: string): DeepAttempt {
  const itemLabel = `${label}[${index}]`;
  assertRecord(value, itemLabel);
  assertKeys(value, ["id", "requestId", "reservedCalls", "actualCalls", "estimatedInputTokens", "status", "startedAt", "finishedAt"], itemLabel);
  assertNonEmptyString(value.id, `${itemLabel}.id`, 256);
  assertNonEmptyString(value.requestId, `${itemLabel}.requestId`, 256);
  if (value.reservedCalls !== 2) throw new KnowledgeCheckStorageError(`${itemLabel}.reservedCalls 必须是 2`);
  if (value.actualCalls !== null) { assertNonNegativeInteger(value.actualCalls, `${itemLabel}.actualCalls`); if (value.actualCalls > 2) throw new KnowledgeCheckStorageError(`${itemLabel}.actualCalls 不能超过 2`); }
  assertNonNegativeInteger(value.estimatedInputTokens, `${itemLabel}.estimatedInputTokens`);
  assertPositiveInteger(value.startedAt, `${itemLabel}.startedAt`);
  if (value.finishedAt !== null) assertPositiveInteger(value.finishedAt, `${itemLabel}.finishedAt`);
  return { id: value.id, requestId: value.requestId, reservedCalls: 2, actualCalls: value.actualCalls === null ? null : value.actualCalls, estimatedInputTokens: value.estimatedInputTokens, status: parseAttemptStatus(value.status, `${itemLabel}.status`), startedAt: value.startedAt, finishedAt: value.finishedAt === null ? null : value.finishedAt };
}

type ParsedDeepBatchStatus = Exclude<DeepBatchStatus, { kind: "completed" }> | { kind: "completed"; finishedAt: number; response: unknown };

function parseBatchStatus(value: unknown, label: string): ParsedDeepBatchStatus {
  assertRecord(value, label);
  assertNonEmptyString(value.kind, `${label}.kind`, 64);
  switch (value.kind) {
    case "pending":
      assertKeys(value, ["kind"], label);
      return { kind: "pending" };
    case "running":
      assertKeys(value, ["kind", "startedAt"], label);
      assertPositiveInteger(value.startedAt, `${label}.startedAt`);
      return { kind: "running", startedAt: value.startedAt };
    case "completed": {
      assertKeys(value, ["kind", "finishedAt", "response"], label);
      assertPositiveInteger(value.finishedAt, `${label}.finishedAt`);
      assertRecord(value.response, `${label}.response`);
      const responseRequestId = value.response.requestId;
      assertNonEmptyString(responseRequestId, `${label}.response.requestId`, 256);
      return { kind: "completed", finishedAt: value.finishedAt, response: value.response };
    }
    case "failed":
      assertKeys(value, ["kind", "finishedAt", "error", "retryable"], label);
      assertPositiveInteger(value.finishedAt, `${label}.finishedAt`);
      assertNonEmptyString(value.error, `${label}.error`);
      if (typeof value.retryable !== "boolean") throw new KnowledgeCheckStorageError(`${label}.retryable 必须是布尔值`);
      return { kind: "failed", finishedAt: value.finishedAt, error: value.error, retryable: value.retryable };
    default: throw new KnowledgeCheckStorageError(`${label}.kind 不支持：${String(value.kind)}`);
  }
}

function parseJobStatus(value: unknown): DeepJobStatus {
  assertRecord(value, "job.status");
  assertNonEmptyString(value.kind, "job.status.kind", 64);
  switch (value.kind) {
    case "queued":
      assertKeys(value, ["kind"], "job.status");
      return { kind: "queued" };
    case "running":
      assertKeys(value, ["kind", "startedAt"], "job.status");
      assertPositiveInteger(value.startedAt, "job.status.startedAt");
      return { kind: "running", startedAt: value.startedAt };
    case "paused":
      assertKeys(value, ["kind", "pausedAt", "reason"], "job.status");
      assertPositiveInteger(value.pausedAt, "job.status.pausedAt");
      if (value.reason !== "user" && value.reason !== "budget") throw new KnowledgeCheckStorageError("job.status.reason 无效");
      return { kind: "paused", pausedAt: value.pausedAt, reason: value.reason };
    case "completed":
      assertKeys(value, ["kind", "finishedAt"], "job.status");
      assertPositiveInteger(value.finishedAt, "job.status.finishedAt");
      return { kind: "completed", finishedAt: value.finishedAt };
    case "cancelled":
      assertKeys(value, ["kind", "cancelledAt"], "job.status");
      assertPositiveInteger(value.cancelledAt, "job.status.cancelledAt");
      return { kind: "cancelled", cancelledAt: value.cancelledAt };
    case "failed":
      assertKeys(value, ["kind", "failedAt", "error", "retryable"], "job.status");
      assertPositiveInteger(value.failedAt, "job.status.failedAt");
      assertNonEmptyString(value.error, "job.status.error");
      if (typeof value.retryable !== "boolean") throw new KnowledgeCheckStorageError("job.status.retryable 必须是布尔值");
      return { kind: "failed", failedAt: value.failedAt, error: value.error, retryable: value.retryable };
    default: throw new KnowledgeCheckStorageError(`job.status.kind 不支持：${String(value.kind)}`);
  }
}

function validateBatchResponse(job: DeepJob, batch: DeepBatch, response: unknown): CheckResponse {
  assertRecord(response, `jobs.${job.id}.${batch.id}.response`);
  assertNonEmptyString(response.requestId, "deep response.requestId", 256);
  const task: CheckTask = {
    contractVersion: 2,
    requestId: response.requestId,
    mode: "document",
    source: job.source,
    sourceVersion: job.sourceVersion,
    understanding: job.understanding,
    libraryIds: [...job.libraryIds],
    scopeVersionHash: job.scopeVersionHash,
    packet: parseKnowledgeRetrievalPacket(response.packet),
    selectedEvidenceIds: [...batch.evidenceIds],
    budget: { firstRoundInputTokens: job.budget.maxInputTokens, cumulativeInputTokens: job.budget.maxInputTokens, maxAppCalls: 2 },
  };
  return validateKnowledgeCheck(batch.task ?? task, response);
}

function parseBatch(value: unknown, index: number, job: DeepJob): DeepBatch {
  const label = `jobs.${job.id}.batches[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["id", "index", "sectionId", "evidenceIds", "task", "attempts", "status"], label);
  assertNonEmptyString(value.id, `${label}.id`, 256);
  assertNonNegativeInteger(value.index, `${label}.index`);
  assertNonEmptyString(value.sectionId, `${label}.sectionId`, 256);
  if (!Array.isArray(value.evidenceIds) || value.evidenceIds.length > 500) throw new KnowledgeCheckStorageError(`${label}.evidenceIds 无效`);
  const evidenceIds = value.evidenceIds.map((item, itemIndex) => { assertNonEmptyString(item, `${label}.evidenceIds[${itemIndex}]`, 256); return item; });
  const task = value.task === undefined || value.task === null ? null : parseKnowledgeCheckTask(value.task);
  const attempts = value.attempts === undefined ? [] : (() => {
    if (!Array.isArray(value.attempts) || value.attempts.length > 500) throw new KnowledgeCheckStorageError(`${label}.attempts 无效`);
    return value.attempts.map((item, attemptIndex) => parseAttempt(item, attemptIndex, `${label}.attempts`));
  })();
  const status = parseBatchStatus(value.status, `${label}.status`);
  if (status.kind === "completed") {
    const partial: DeepBatch = { id: value.id, index: value.index, sectionId: value.sectionId, evidenceIds, task, attempts, status: { kind: "pending" } };
    return { ...partial, status: { kind: "completed", finishedAt: status.finishedAt, response: validateBatchResponse(job, partial, status.response) } };
  }
  return { id: value.id, index: value.index, sectionId: value.sectionId, evidenceIds, task, attempts, status };
}

function parseJob(value: unknown, index: number): DeepJob {
  const label = `jobs[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["contractVersion", "id", "source", "sourceVersion", "understanding", "libraryIds", "scopeVersionHash", "budget", "batches", "status"], label);
  if (value.contractVersion !== 2) throw new KnowledgeCheckStorageError(`${label}.contractVersion 不支持`);
  assertNonEmptyString(value.id, `${label}.id`, 256);
  const source = parseSource(value.source, `${label}.source`);
  const sourceVersion = parseSourceVersion(value.sourceVersion, `${label}.sourceVersion`);
  assertString(value.understanding, `${label}.understanding`, 12_000);
  if (!Array.isArray(value.libraryIds) || value.libraryIds.length > 500) throw new KnowledgeCheckStorageError(`${label}.libraryIds 无效`);
  const libraryIds = value.libraryIds.map((item, itemIndex) => { assertNonEmptyString(item, `${label}.libraryIds[${itemIndex}]`, 256); return item; });
  assertNonEmptyString(value.scopeVersionHash, `${label}.scopeVersionHash`, 256);
  const budget = parseBudget(value.budget);
  if (!Array.isArray(value.batches) || value.batches.length > MAX_BATCHES) throw new KnowledgeCheckStorageError(`${label}.batches 无效`);
  const provisional: DeepJob = { contractVersion: 2, id: value.id, source, sourceVersion, understanding: value.understanding, libraryIds, scopeVersionHash: value.scopeVersionHash, budget, batches: [], status: parseJobStatus(value.status) };
  const batches = value.batches.map((item, batchIndex) => parseBatch(item, batchIndex, provisional));
  const ids = new Set<string>();
  batches.forEach((batch) => { if (ids.has(batch.id)) throw new KnowledgeCheckStorageError(`${label}.batches id 重复`); ids.add(batch.id); });
  return { ...provisional, batches };
}

function parseDocument(content: string | null | undefined): DeepJobDocument {
  if (content === null || content === undefined || content.trim() === "") return { ...emptyDocument, jobs: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { throw new KnowledgeCheckStorageError(`${KNOWLEDGE_DEEP_JOBS_FILE} 不是有效 JSON`); }
  assertRecord(parsed, KNOWLEDGE_DEEP_JOBS_FILE);
  assertKeys(parsed, ["version", "jobs"], KNOWLEDGE_DEEP_JOBS_FILE);
  if (parsed.version !== KNOWLEDGE_DEEP_JOBS_VERSION || !Array.isArray(parsed.jobs) || parsed.jobs.length > MAX_JOBS) throw new KnowledgeCheckStorageError(`${KNOWLEDGE_DEEP_JOBS_FILE} 格式版本或任务数量不受支持`);
  const ids = new Set<string>();
  const jobs = parsed.jobs.map((item, index) => { const job = parseJob(item, index); if (ids.has(job.id)) throw new KnowledgeCheckStorageError(`${job.id} 重复`); ids.add(job.id); return job; });
  return { version: KNOWLEDGE_DEEP_JOBS_VERSION, jobs };
}

function cloneJob(job: DeepJob): DeepJob {
  const parsed: unknown = JSON.parse(JSON.stringify(job));
  return parseJob(parsed, 0);
}

async function readDocument(): Promise<DeepJobDocument> {
  const result = await api.readAppData(KNOWLEDGE_DEEP_JOBS_FILE);
  return parseDocument(result.content);
}

function recoverInterruptedJob(job: DeepJob): DeepJob {
  const interrupted = job.batches.some((batch) => batch.status.kind === "running");
  if (!interrupted && job.status.kind !== "running") return job;
  const batches = job.batches.map((batch) => batch.status.kind === "running"
    ? { ...batch, attempts: batch.attempts.map((attempt, index) => index === batch.attempts.length - 1 ? { ...attempt, status: "failed" as const, actualCalls: null, finishedAt: Date.now() } : attempt), status: { kind: "failed" as const, finishedAt: Date.now(), error: "上次应用退出时未确认本章结果", retryable: true } }
    : batch);
  return { ...job, batches, status: { kind: "paused", pausedAt: Date.now(), reason: "user" } };
}

function notify(jobs: DeepJob[]): void {
  listeners.forEach((listener) => {
    try { listener(jobs.map(cloneJob)); } catch { /* subscriber errors do not undo persistence */ }
  });
}

let writeQueue: Promise<void> = Promise.resolve();
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function subscribeDeepJobs(listener: DeepJobListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 🔴 只有已结束的任务可以被淘汰，进行中的任务不能因为新任务而被丢掉。 */
function isFinishedJob(job: DeepJob): boolean {
  return job.status.kind === "completed" || job.status.kind === "cancelled" || job.status.kind === "failed";
}

/**
 * 🔴 上限必须是可达的释放路径，而不是永久卡死：满了就按插入顺序（FIFO）
 * 淘汰最早结束的旧任务。全库没有归档界面，原来「请先归档」的提示无法执行。
 */
function releaseFinishedJobs(jobs: DeepJob[], limit: number): DeepJob[] {
  const kept = [...jobs];
  while (kept.length >= limit) {
    const index = kept.findIndex(isFinishedJob);
    if (index < 0) break;
    kept.splice(index, 1);
  }
  return kept;
}

export async function readDeepJobs(): Promise<DeepJob[]> {
  const document = await readDocument();
  return document.jobs.map((job) => cloneJob(recoverInterruptedJob(job)));
}

async function persistDeepJobs(jobs: DeepJob[]): Promise<void> {
  await api.writeAppData(KNOWLEDGE_DEEP_JOBS_FILE, JSON.stringify({ version: KNOWLEDGE_DEEP_JOBS_VERSION, jobs }, null, 2));
  notify(jobs);
}

export function saveDeepJob(job: DeepJob): Promise<DeepJob> {
  return enqueue(async () => {
    const normalized = cloneJob(job);
    const document = await readDocument();
    if (document.jobs.some((item) => item.id === normalized.id)) {
      await persistDeepJobs(document.jobs.map((item) => item.id === normalized.id ? normalized : item));
      return cloneJob(normalized);
    }
    const released = releaseFinishedJobs(document.jobs, MAX_JOBS);
    if (released.length >= MAX_JOBS) throw new KnowledgeCheckStorageError(`按章任务已达到 ${MAX_JOBS} 个上限，请先让一个进行中的任务结束，或删除不需要的旧任务`);
    await persistDeepJobs([...released, normalized]);
    return cloneJob(normalized);
  });
}

export function createDeepJob(input: Omit<DeepJob, "contractVersion" | "status">): Promise<DeepJob> {
  const job: DeepJob = { contractVersion: 2, ...input, status: { kind: "queued" } };
  return saveDeepJob(job);
}

