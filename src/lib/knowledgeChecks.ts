import { api } from "./api";
import type { PdfAnchor, PdfRect } from "./pdfTypes";
import type {
  CheckBudget,
  CheckResponse,
  CheckResponseStatus,
  CheckRound,
  CheckRoundStatus,
  CheckSource,
  CheckTask,
  Chunk,
  Coverage,
  CoverageGap,
  DeepBatch,
  DeepBudget,
  DeepJob,
  DocumentFormat,
  Evidence,
  EvidenceAlias,
  EvidenceRole,
  ExtractionCoverage,
  ExtractionStatus,
  Library,
  RetrievalBudget,
  RetrievalMode,
  RetrievalPacket,
  SourceKind,
  SourceVersion,
  SupplementKind,
  UnderstandingCheckKind,
  UnderstandingCheckV2,
  UnderstandingSupplement,
  Usage,
} from "./knowledgeTypes";
import type { ReadingSource } from "./readingAiTypes";

export const KNOWLEDGE_CHECKS_FILE = "knowledge-checks.json";
export const KNOWLEDGE_CHECKS_VERSION = 1 as const;

const MAX_HISTORY_ITEMS = 500;
const MAX_TEXT_CHARS = 120_000;
const MAX_SMALL_TEXT_CHARS = 20_000;
const MAX_ARRAY_ITEMS = 500;

export interface KnowledgeCheckRecord {
  id: string;
  createdAt: number;
  sourceKey: string;
  task: CheckTask;
  response: CheckResponse;
  /** The user's original words, kept separate when a deep task adds internal instructions. */
  originalUnderstanding?: string;
}

export interface KnowledgeChecksDocument {
  version: typeof KNOWLEDGE_CHECKS_VERSION;
  records: KnowledgeCheckRecord[];
}

export type KnowledgeCheckListener = (records: KnowledgeCheckRecord[]) => void;

export class KnowledgeCheckStorageError extends Error {
  readonly code = "invalid-knowledge-checks";

  constructor(message: string) {
    super(message);
    this.name = "KnowledgeCheckStorageError";
  }
}

const listeners = new Set<KnowledgeCheckListener>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new KnowledgeCheckStorageError(`${label} 必须是对象`);
}

function assertKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new KnowledgeCheckStorageError(`${label} 包含未知字段：${key}`);
  }
}

function assertString(value: unknown, label: string, max = MAX_SMALL_TEXT_CHARS): asserts value is string {
  if (typeof value !== "string") throw new KnowledgeCheckStorageError(`${label} 必须是字符串`);
  if (Array.from(value).length > max) throw new KnowledgeCheckStorageError(`${label} 超过长度上限`);
  if (value.includes("\0")) throw new KnowledgeCheckStorageError(`${label} 不能包含 NUL 字符`);
}

function assertNonEmptyString(value: unknown, label: string, max = MAX_SMALL_TEXT_CHARS): asserts value is string {
  assertString(value, label, max);
  if (value.trim().length === 0) throw new KnowledgeCheckStorageError(`${label} 不能为空`);
}

function parseStringArray(value: unknown, label: string, maxItems = MAX_ARRAY_ITEMS, maxChars = MAX_SMALL_TEXT_CHARS): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw new KnowledgeCheckStorageError(`${label} 必须是有限数组`);
  return value.map((item, index) => {
    assertString(item, `${label}[${index}]`, maxChars);
    return item;
  });
}

function assertPositiveInteger(value: unknown, label: string): asserts value is number {
  if (!isFiniteInteger(value) || value <= 0) throw new KnowledgeCheckStorageError(`${label} 必须是正整数`);
}

function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
  if (!isFiniteInteger(value) || value < 0) throw new KnowledgeCheckStorageError(`${label} 必须是非负整数`);
}

function parsePdfRect(value: unknown, label: string): PdfRect {
  assertRecord(value, label);
  assertKeys(value, ["x", "y", "width", "height"], label);
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y) || !isFiniteNumber(value.width) || !isFiniteNumber(value.height)) {
    throw new KnowledgeCheckStorageError(`${label} 坐标必须是有限数字`);
  }
  if (value.x < 0 || value.y < 0 || value.width <= 0 || value.height <= 0 || value.x + value.width > 1.001 || value.y + value.height > 1.001) {
    throw new KnowledgeCheckStorageError(`${label} 坐标范围无效`);
  }
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}

function parsePdfAnchor(value: unknown, label: string): PdfAnchor {
  assertRecord(value, label);
  assertKeys(value, ["page", "documentHash", "textSource", "rects"], label);
  assertPositiveInteger(value.page, `${label}.page`);
  assertString(value.documentHash, `${label}.documentHash`, 128);
  if (!/^[0-9a-f]{64}$/iu.test(value.documentHash)) throw new KnowledgeCheckStorageError(`${label}.documentHash 不是 SHA-256`);
  if (value.textSource !== "text" && value.textSource !== "ocr") throw new KnowledgeCheckStorageError(`${label}.textSource 无效`);
  if (!Array.isArray(value.rects) || value.rects.length === 0 || value.rects.length > 500) throw new KnowledgeCheckStorageError(`${label}.rects 无效`);
  return { page: value.page, documentHash: value.documentHash, textSource: value.textSource, rects: value.rects.map((item, index) => parsePdfRect(item, `${label}.rects[${index}]`)) };
}

function parseSource(value: unknown, label: string, allowEmptyQuote: boolean): ReadingSource {
  assertRecord(value, label);
  assertKeys(value, ["path", "quote", "start", "end", "prefix", "suffix", "heading", "annotationId", "pdf"], label);
  assertNonEmptyString(value.path, `${label}.path`, 4096);
  assertString(value.quote, `${label}.quote`, 12_000);
  assertNonNegativeInteger(value.start, `${label}.start`);
  assertNonNegativeInteger(value.end, `${label}.end`);
  if (allowEmptyQuote && value.quote.length === 0) {
    if (value.start !== 0 || value.end !== 0) throw new KnowledgeCheckStorageError(`${label} 的空摘录必须使用 0..0 范围`);
  } else {
    if (value.quote.length === 0 || value.end <= value.start || value.end - value.start !== value.quote.length) {
      throw new KnowledgeCheckStorageError(`${label} 的 UTF-16 范围与摘录不一致`);
    }
  }
  assertString(value.prefix, `${label}.prefix`, 2_000);
  assertString(value.suffix, `${label}.suffix`, 2_000);
  assertString(value.heading, `${label}.heading`, 2_000);
  if (value.annotationId !== undefined) assertNonEmptyString(value.annotationId, `${label}.annotationId`, 256);
  const pdf = value.pdf === undefined || value.pdf === null ? undefined : parsePdfAnchor(value.pdf, `${label}.pdf`);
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

function parseSourceKind(value: unknown, label: string): SourceKind {
  if (value !== "original" && value !== "personalNote" && value !== "aiGenerated" && value !== "unlabeled") {
    throw new KnowledgeCheckStorageError(`${label} sourceKind 无效`);
  }
  return value;
}

function parseEvidenceRole(value: unknown, label: string): EvidenceRole {
  if (value !== "currentClaim" && value !== "definition" && value !== "condition" && value !== "limitation" && value !== "counterexample" && value !== "authorConclusion" && value !== "supplement") {
    throw new KnowledgeCheckStorageError(`${label} evidence role 无效`);
  }
  return value;
}

function parseLocator(value: Record<string, unknown>, label: string): { start: number; end: number; quote: string; prefix: string; suffix: string } {
  assertNonNegativeInteger(value.start, `${label}.start`);
  assertNonNegativeInteger(value.end, `${label}.end`);
  assertString(value.quote, `${label}.quote`, 12_000);
  assertString(value.prefix, `${label}.prefix`, 2_000);
  assertString(value.suffix, `${label}.suffix`, 2_000);
  if (value.end < value.start || value.end - value.start !== value.quote.length) throw new KnowledgeCheckStorageError(`${label} 的 UTF-16 范围无效`);
  return { start: value.start, end: value.end, quote: value.quote, prefix: value.prefix, suffix: value.suffix };
}

function parseEvidenceAlias(value: unknown, index: number): EvidenceAlias {
  const label = `evidence.aliases[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["docId", "docHash", "extractionVersion", "fileName", "section", "page", "text", "sourceKind", "role", "path", "start", "end", "quote", "prefix", "suffix"], label);
  assertNonEmptyString(value.docId, `${label}.docId`, 256);
  assertString(value.docHash, `${label}.docHash`, 128);
  assertNonEmptyString(value.extractionVersion, `${label}.extractionVersion`, 256);
  assertNonEmptyString(value.fileName, `${label}.fileName`, 4096);
  if (value.section !== null) assertString(value.section, `${label}.section`, 4_000);
  if (value.page !== null) assertPositiveInteger(value.page, `${label}.page`);
  assertString(value.text, `${label}.text`, MAX_TEXT_CHARS);
  const locator = parseLocator(value, label);
  assertNonEmptyString(value.path, `${label}.path`, 4096);
  return { ...locator, docId: value.docId, docHash: value.docHash, extractionVersion: value.extractionVersion, fileName: value.fileName, section: value.section === null ? null : value.section, page: value.page === null ? null : value.page, text: value.text, sourceKind: parseSourceKind(value.sourceKind, label), role: parseEvidenceRole(value.role, label), path: value.path };
}

function parseEvidence(value: unknown, index: number): Evidence {
  const label = `packet.evidence[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["id", "docId", "docHash", "extractionVersion", "fileName", "section", "page", "text", "sourceKind", "role", "path", "pdf", "aliases", "start", "end", "quote", "prefix", "suffix"], label);
  assertNonEmptyString(value.id, `${label}.id`, 256);
  assertNonEmptyString(value.docId, `${label}.docId`, 256);
  assertString(value.docHash, `${label}.docHash`, 128);
  assertNonEmptyString(value.extractionVersion, `${label}.extractionVersion`, 256);
  assertNonEmptyString(value.fileName, `${label}.fileName`, 4096);
  if (value.section !== null) assertString(value.section, `${label}.section`, 4_000);
  if (value.page !== null) assertPositiveInteger(value.page, `${label}.page`);
  assertString(value.text, `${label}.text`, MAX_TEXT_CHARS);
  assertNonEmptyString(value.path, `${label}.path`, 4096);
  const locator = parseLocator(value, label);
  const pdf = value.pdf === undefined || value.pdf === null ? undefined : parsePdfAnchor(value.pdf, `${label}.pdf`);
  const aliases = value.aliases === undefined ? undefined : (() => {
    if (!Array.isArray(value.aliases) || value.aliases.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError(`${label}.aliases 无效`);
    return value.aliases.map((item, aliasIndex) => parseEvidenceAlias(item, aliasIndex));
  })();
  return { ...locator, id: value.id, docId: value.docId, docHash: value.docHash, extractionVersion: value.extractionVersion, fileName: value.fileName, section: value.section === null ? null : value.section, page: value.page === null ? null : value.page, text: value.text, sourceKind: parseSourceKind(value.sourceKind, label), role: parseEvidenceRole(value.role, label), path: value.path, ...(pdf === undefined ? {} : { pdf }), ...(aliases === undefined ? {} : { aliases }) };
}

function parseCoverageGap(value: unknown, index: number): CoverageGap {
  const label = `coverage.gaps[${index}]`;
  assertRecord(value, label);
  assertNonEmptyString(value.kind, `${label}.kind`, 64);
  switch (value.kind) {
    case "notExtracted":
      assertKeys(value, ["kind", "documentId", "detail"], label);
      assertNonEmptyString(value.documentId, `${label}.documentId`, 256);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, documentId: value.documentId, detail: value.detail };
    case "unsupported":
      assertKeys(value, ["kind", "documentId", "detail"], label);
      assertNonEmptyString(value.documentId, `${label}.documentId`, 256);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, documentId: value.documentId, detail: value.detail };
    case "excluded":
      assertKeys(value, ["kind", "path", "detail"], label);
      assertNonEmptyString(value.path, `${label}.path`, 4096);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, path: value.path, detail: value.detail };
    case "budget":
      assertKeys(value, ["kind", "detail"], label);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, detail: value.detail };
    case "versionMismatch":
      assertKeys(value, ["kind", "expected", "actual", "detail"], label);
      assertNonEmptyString(value.expected, `${label}.expected`, 256);
      assertNonEmptyString(value.actual, `${label}.actual`, 256);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, expected: value.expected, actual: value.actual, detail: value.detail };
    case "notRetrieved":
      assertKeys(value, ["kind", "detail"], label);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, detail: value.detail };
    case "outsideFocus":
      assertKeys(value, ["kind", "documentId", "sectionId", "detail"], label);
      assertNonEmptyString(value.documentId, `${label}.documentId`, 256);
      assertNonEmptyString(value.sectionId, `${label}.sectionId`, 256);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, documentId: value.documentId, sectionId: value.sectionId, detail: value.detail };
    default: throw new KnowledgeCheckStorageError(`${label}.kind 不支持：${String(value.kind)}`);
  }
}

function parseExtractionCoverage(value: unknown): ExtractionCoverage {
  assertRecord(value, "coverage.extraction");
  assertKeys(value, ["status", "documentCount", "pageCount", "sectionCount", "gaps"], "coverage.extraction");
  if (value.status !== "complete" && value.status !== "partial" && value.status !== "notReady") throw new KnowledgeCheckStorageError("coverage.extraction.status 无效");
  assertNonNegativeInteger(value.documentCount, "coverage.extraction.documentCount");
  const parseCounts = (candidate: unknown, label: string): { ready: number; total: number | null } => {
    assertRecord(candidate, label);
    assertKeys(candidate, ["ready", "total"], label);
    assertNonNegativeInteger(candidate.ready, `${label}.ready`);
    if (candidate.total !== null) assertNonNegativeInteger(candidate.total, `${label}.total`);
    return { ready: candidate.ready, total: candidate.total === null ? null : candidate.total };
  };
  if (!Array.isArray(value.gaps)) throw new KnowledgeCheckStorageError("coverage.extraction.gaps 必须是数组");
  return { status: value.status, documentCount: value.documentCount, pageCount: parseCounts(value.pageCount, "coverage.extraction.pageCount"), sectionCount: parseCounts(value.sectionCount, "coverage.extraction.sectionCount"), gaps: value.gaps.map((item, index) => parseCoverageGap(item, index)) };
}

function parseSelectedEvidenceCoverage(value: unknown): Coverage["selectedEvidence"] {
  assertRecord(value, "coverage.selectedEvidence");
  assertKeys(value, ["status", "evidenceIds", "roles", "gaps"], "coverage.selectedEvidence");
  if (value.status !== "complete" && value.status !== "partial" && value.status !== "notReady") throw new KnowledgeCheckStorageError("coverage.selectedEvidence.status 无效");
  const evidenceIds = parseStringArray(value.evidenceIds, "coverage.selectedEvidence.evidenceIds", MAX_ARRAY_ITEMS, 256);
  if (!Array.isArray(value.roles) || value.roles.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError("coverage.selectedEvidence.roles 无效");
  const roles = value.roles.map((item, index) => {
    const label = `coverage.selectedEvidence.roles[${index}]`;
    assertRecord(item, label);
    assertKeys(item, ["role", "count"], label);
    const role = parseEvidenceRole(item.role, label);
    assertNonNegativeInteger(item.count, `${label}.count`);
    return { role, count: item.count };
  });
  if (!Array.isArray(value.gaps)) throw new KnowledgeCheckStorageError("coverage.selectedEvidence.gaps 必须是数组");
  return { status: value.status, evidenceIds, roles, gaps: value.gaps.map((item, index) => parseCoverageGap(item, index)) };
}

function parseCoverage(value: unknown): Coverage {
  assertRecord(value, "coverage");
  assertKeys(value, ["extraction", "selectedEvidence"], "coverage");
  return { extraction: parseExtractionCoverage(value.extraction), selectedEvidence: parseSelectedEvidenceCoverage(value.selectedEvidence) };
}

function parseRetrievalBudget(value: unknown, label: string): RetrievalBudget {
  assertRecord(value, label);
  assertKeys(value, ["firstRoundInputTokens", "cumulativeInputTokens", "maxAppCalls"], label);
  assertNonNegativeInteger(value.firstRoundInputTokens, `${label}.firstRoundInputTokens`);
  assertNonNegativeInteger(value.cumulativeInputTokens, `${label}.cumulativeInputTokens`);
  if (value.maxAppCalls !== 2) throw new KnowledgeCheckStorageError(`${label}.maxAppCalls 必须是 2`);
  return { firstRoundInputTokens: value.firstRoundInputTokens, cumulativeInputTokens: value.cumulativeInputTokens, maxAppCalls: 2 };
}

function parseRetrievalMode(value: unknown, label: string): RetrievalMode {
  if (value !== "selection" && value !== "document") throw new KnowledgeCheckStorageError(`${label} mode 无效`);
  return value;
}

function parseRetrievalGap(value: unknown, index: number): RetrievalPacket["gaps"][number] {
  const label = `packet.gaps[${index}]`;
  assertRecord(value, label);
  assertNonEmptyString(value.kind, `${label}.kind`, 64);
  switch (value.kind) {
    case "noIndex":
      assertKeys(value, ["kind", "libraryId", "detail"], label);
      assertNonEmptyString(value.libraryId, `${label}.libraryId`, 256);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, libraryId: value.libraryId, detail: value.detail };
    case "noMatch":
      assertKeys(value, ["kind", "query", "detail"], label);
      assertNonEmptyString(value.query, `${label}.query`);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, query: value.query, detail: value.detail };
    case "versionMismatch":
      assertKeys(value, ["kind", "expected", "actual", "detail"], label);
      assertNonEmptyString(value.expected, `${label}.expected`, 256);
      assertNonEmptyString(value.actual, `${label}.actual`, 256);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, expected: value.expected, actual: value.actual, detail: value.detail };
    case "budget":
      assertKeys(value, ["kind", "detail"], label);
      assertNonEmptyString(value.detail, `${label}.detail`);
      return { kind: value.kind, detail: value.detail };
    default: throw new KnowledgeCheckStorageError(`${label}.kind 不支持：${String(value.kind)}`);
  }
}

function parsePacket(value: unknown): RetrievalPacket {
  assertRecord(value, "packet");
  assertKeys(value, ["contractVersion", "requestId", "scopeVersionHash", "evidence", "coverage", "estimatedTokens", "queries", "gaps"], "packet");
  if (value.contractVersion !== 1) throw new KnowledgeCheckStorageError("packet.contractVersion 不支持");
  assertNonEmptyString(value.requestId, "packet.requestId", 256);
  assertNonEmptyString(value.scopeVersionHash, "packet.scopeVersionHash", 256);
  if (!Array.isArray(value.evidence) || value.evidence.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError("packet.evidence 无效");
  const ids = new Set<string>();
  const evidence = value.evidence.map((item, index) => {
    const parsed = parseEvidence(item, index);
    if (ids.has(parsed.id)) throw new KnowledgeCheckStorageError(`packet.evidence[${index}] id 重复`);
    ids.add(parsed.id);
    return parsed;
  });
  const coverage = parseCoverage(value.coverage);
  assertNonNegativeInteger(value.estimatedTokens, "packet.estimatedTokens");
  const queries = parseStringArray(value.queries, "packet.queries", MAX_ARRAY_ITEMS, 4_000);
  if (!Array.isArray(value.gaps)) throw new KnowledgeCheckStorageError("packet.gaps 必须是数组");
  return { contractVersion: 1, requestId: value.requestId, scopeVersionHash: value.scopeVersionHash, evidence, coverage, estimatedTokens: value.estimatedTokens, queries, gaps: value.gaps.map((item, index) => parseRetrievalGap(item, index)) };
}

/** Parse a native packet at another local persistence boundary (deep jobs). */
export function parseKnowledgeRetrievalPacket(value: unknown): RetrievalPacket {
  return parsePacket(value);
}

function parseCheckSource(value: unknown, label: string): CheckSource {
  assertRecord(value, label);
  assertKeys(value, ["evidenceId", "exactQuote"], label);
  assertNonEmptyString(value.evidenceId, `${label}.evidenceId`, 256);
  assertNonEmptyString(value.exactQuote, `${label}.exactQuote`, 12_000);
  return { evidenceId: value.evidenceId, exactQuote: value.exactQuote };
}

function parseCheckBudget(value: unknown): CheckBudget {
  const budget = parseRetrievalBudget(value, "task.budget");
  return budget;
}

function parseCheckTask(value: unknown): CheckTask {
  assertRecord(value, "task");
  assertKeys(value, ["contractVersion", "requestId", "mode", "focusSectionId", "source", "sourceVersion", "understanding", "libraryIds", "scopeVersionHash", "packet", "selectedEvidenceIds", "budget", "previewFingerprint"], "task");
  if (value.contractVersion !== 2) throw new KnowledgeCheckStorageError("task.contractVersion 不支持");
  assertNonEmptyString(value.requestId, "task.requestId", 256);
  const mode = parseRetrievalMode(value.mode, "task");
  if (value.focusSectionId !== undefined) assertNonEmptyString(value.focusSectionId, "task.focusSectionId", 256);
  const source = parseSource(value.source, "task.source", mode === "document");
  const sourceVersion = parseSourceVersion(value.sourceVersion, "task.sourceVersion");
  assertString(value.understanding, "task.understanding", 12_000);
  if (!Array.isArray(value.libraryIds) || value.libraryIds.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError("task.libraryIds 无效");
  const libraryIds = value.libraryIds.map((item, index) => { assertNonEmptyString(item, `task.libraryIds[${index}]`, 256); return item; });
  assertNonEmptyString(value.scopeVersionHash, "task.scopeVersionHash", 256);
  const packet = parsePacket(value.packet);
  const selectedEvidenceIds = parseStringArray(value.selectedEvidenceIds, "task.selectedEvidenceIds", MAX_ARRAY_ITEMS, 256);
  const evidenceIds = new Set(packet.evidence.map((item) => item.id));
  selectedEvidenceIds.forEach((id) => { if (!evidenceIds.has(id)) throw new KnowledgeCheckStorageError(`task.selectedEvidenceIds 包含未知 evidenceId：${id}`); });
  const budget = parseCheckBudget(value.budget);
  if (packet.requestId !== value.requestId || packet.scopeVersionHash !== value.scopeVersionHash) throw new KnowledgeCheckStorageError("task 与 packet 的请求或范围版本不一致");
  if (value.previewFingerprint !== undefined) {
    assertNonEmptyString(value.previewFingerprint, "task.previewFingerprint", 71);
    if (!/^sha256:[0-9a-f]{64}$/.test(value.previewFingerprint)) throw new KnowledgeCheckStorageError("task.previewFingerprint 格式无效");
  }
  return { contractVersion: 2, requestId: value.requestId, mode, ...(value.focusSectionId === undefined ? {} : { focusSectionId: value.focusSectionId }), source, sourceVersion, understanding: value.understanding, libraryIds, scopeVersionHash: value.scopeVersionHash, packet, selectedEvidenceIds, budget, ...(value.previewFingerprint === undefined ? {} : { previewFingerprint: value.previewFingerprint }) };
}

/** Parse a persisted batch task at the deep-job storage boundary. */
export function parseKnowledgeCheckTask(value: unknown): CheckTask {
  return parseCheckTask(value);
}

function parseUsage(value: unknown, label: string): Usage | null {
  if (value === null) return null;
  assertRecord(value, label);
  assertKeys(value, ["inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens", "totalTokens"], label);
  assertNonNegativeInteger(value.inputTokens, `${label}.inputTokens`);
  assertNonNegativeInteger(value.outputTokens, `${label}.outputTokens`);
  assertNonNegativeInteger(value.cachedInputTokens, `${label}.cachedInputTokens`);
  if (value.cacheWriteInputTokens !== null) assertNonNegativeInteger(value.cacheWriteInputTokens, `${label}.cacheWriteInputTokens`);
  if (value.reasoningOutputTokens !== null) assertNonNegativeInteger(value.reasoningOutputTokens, `${label}.reasoningOutputTokens`);
  assertNonNegativeInteger(value.totalTokens, `${label}.totalTokens`);
  if (value.totalTokens !== value.inputTokens + value.outputTokens) throw new KnowledgeCheckStorageError(`${label}.totalTokens 必须等于输入与输出之和`);
  return { inputTokens: value.inputTokens, outputTokens: value.outputTokens, cachedInputTokens: value.cachedInputTokens, cacheWriteInputTokens: value.cacheWriteInputTokens === null ? null : value.cacheWriteInputTokens, reasoningOutputTokens: value.reasoningOutputTokens === null ? null : value.reasoningOutputTokens, totalTokens: value.totalTokens };
}

function parseRoundStatus(value: unknown, label: string): CheckRoundStatus {
  assertRecord(value, label);
  assertNonEmptyString(value.kind, `${label}.kind`, 64);
  switch (value.kind) {
    case "completed":
      assertKeys(value, ["kind", "usage"], label);
      return { kind: value.kind, usage: parseUsage(value.usage, `${label}.usage`) };
    case "skipped":
      assertKeys(value, ["kind", "reason", "usage"], label);
      if (value.reason !== "noGap" && value.reason !== "noNewEvidence" && value.reason !== "budget") throw new KnowledgeCheckStorageError(`${label}.reason 无效`);
      if (value.usage !== null) throw new KnowledgeCheckStorageError(`${label}.skipped usage 必须为 null`);
      return { kind: value.kind, reason: value.reason, usage: null };
    case "failed":
      assertKeys(value, ["kind", "error", "usage"], label);
      assertNonEmptyString(value.error, `${label}.error`);
      return { kind: value.kind, error: value.error, usage: parseUsage(value.usage, `${label}.usage`) };
    default: throw new KnowledgeCheckStorageError(`${label}.kind 不支持：${String(value.kind)}`);
  }
}

function parseRound(value: unknown, index: number): CheckRound {
  const label = `response.rounds[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["kind", "evidenceIds", "estimatedInputTokens", "status"], label);
  if (value.kind !== "initial" && value.kind !== "supplement") throw new KnowledgeCheckStorageError(`${label}.kind 无效`);
  const evidenceIds = parseStringArray(value.evidenceIds, `${label}.evidenceIds`, MAX_ARRAY_ITEMS, 256);
  assertNonNegativeInteger(value.estimatedInputTokens, `${label}.estimatedInputTokens`);
  return { kind: value.kind, evidenceIds, estimatedInputTokens: value.estimatedInputTokens, status: parseRoundStatus(value.status, `${label}.status`) };
}

function parseCheckItem(value: unknown, index: number): UnderstandingCheckV2 {
  const label = `response.checks[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["kind", "text", "sources", "suggestion"], label);
  if (value.kind !== "correct" && value.kind !== "missing" && value.kind !== "misread" && value.kind !== "unsupported") throw new KnowledgeCheckStorageError(`${label}.kind 无效`);
  assertString(value.text, `${label}.text`, MAX_SMALL_TEXT_CHARS);
  assertString(value.suggestion, `${label}.suggestion`, MAX_SMALL_TEXT_CHARS);
  if (!Array.isArray(value.sources) || value.sources.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError(`${label}.sources 无效`);
  return { kind: value.kind, text: value.text, sources: value.sources.map((item, sourceIndex) => parseCheckSource(item, `${label}.sources[${sourceIndex}]`)), suggestion: value.suggestion };
}

function parseSupplement(value: unknown, index: number): UnderstandingSupplement {
  const label = `response.supplements[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["kind", "text", "sources"], label);
  if (value.kind !== "support" && value.kind !== "context" && value.kind !== "conflict") throw new KnowledgeCheckStorageError(`${label}.kind 无效`);
  assertString(value.text, `${label}.text`, MAX_SMALL_TEXT_CHARS);
  if (!Array.isArray(value.sources) || value.sources.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError(`${label}.sources 无效`);
  return { kind: value.kind, text: value.text, sources: value.sources.map((item, sourceIndex) => parseCheckSource(item, `${label}.sources[${sourceIndex}]`)) };
}

function parseResponseStatus(value: unknown): CheckResponseStatus {
  assertRecord(value, "response.status");
  assertKeys(value, ["kind", "gaps"], "response.status");
  assertNonEmptyString(value.kind, "response.status.kind", 64);
  if (value.kind === "complete") return { kind: "complete" };
  if (value.kind === "partial") {
    if (!Array.isArray(value.gaps)) throw new KnowledgeCheckStorageError("response.status.gaps 必须是数组");
    return { kind: "partial", gaps: value.gaps.map((item, index) => parseCoverageGap(item, index)) };
  }
  throw new KnowledgeCheckStorageError("response.status.kind 无效");
}

function validateCheckSources(response: CheckResponse): void {
  const evidenceById = new Map(response.packet.evidence.map((item) => [item.id, item]));
  const sources: CheckSource[] = [
    ...response.sources,
    ...response.checks.flatMap((item) => item.sources),
    ...response.supplements.flatMap((item) => item.sources),
  ];
  sources.forEach((source) => {
    const evidence = evidenceById.get(source.evidenceId);
    if (!evidence) throw new KnowledgeCheckStorageError(`响应引用未知 evidenceId：${source.evidenceId}`);
    if (!evidence.text.includes(source.exactQuote)) throw new KnowledgeCheckStorageError(`响应引用不是 evidence 的精确子串：${source.evidenceId}`);
  });
}

function parseResponse(value: unknown): CheckResponse {
  assertRecord(value, "response");
  assertKeys(value, ["contractVersion", "requestId", "scopeVersionHash", "status", "answer", "questions", "limitations", "sources", "checks", "supplements", "gaps", "packet", "coverage", "usage", "rounds", "assemblyFingerprint"], "response");
  if (value.contractVersion !== 2) throw new KnowledgeCheckStorageError("response.contractVersion 不支持");
  assertNonEmptyString(value.requestId, "response.requestId", 256);
  assertNonEmptyString(value.scopeVersionHash, "response.scopeVersionHash", 256);
  assertString(value.answer, "response.answer", MAX_TEXT_CHARS);
  const questions = parseStringArray(value.questions, "response.questions");
  const limitations = parseStringArray(value.limitations, "response.limitations");
  if (!Array.isArray(value.sources) || value.sources.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError("response.sources 无效");
  if (!Array.isArray(value.checks) || value.checks.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError("response.checks 无效");
  if (!Array.isArray(value.supplements) || value.supplements.length > MAX_ARRAY_ITEMS) throw new KnowledgeCheckStorageError("response.supplements 无效");
  if (!Array.isArray(value.gaps)) throw new KnowledgeCheckStorageError("response.gaps 必须是数组");
  if (!Array.isArray(value.rounds) || value.rounds.length > 2) throw new KnowledgeCheckStorageError("response.rounds 最多两轮");
  const packet = parsePacket(value.packet);
  if (value.assemblyFingerprint !== undefined) {
    assertNonEmptyString(value.assemblyFingerprint, "response.assemblyFingerprint", 71);
    if (!/^sha256:[0-9a-f]{64}$/.test(value.assemblyFingerprint)) throw new KnowledgeCheckStorageError("response.assemblyFingerprint 格式无效");
  }
  const response: CheckResponse = {
    contractVersion: 2,
    requestId: value.requestId,
    scopeVersionHash: value.scopeVersionHash,
    status: parseResponseStatus(value.status),
    answer: value.answer,
    questions,
    limitations,
    sources: value.sources.map((item, index) => parseCheckSource(item, `response.sources[${index}]`)),
    checks: value.checks.map((item, index) => parseCheckItem(item, index)),
    supplements: value.supplements.map((item, index) => parseSupplement(item, index)),
    gaps: value.gaps.map((item, index) => parseCoverageGap(item, index)),
    packet,
    coverage: parseCoverage(value.coverage),
    usage: parseUsage(value.usage, "response.usage"),
    rounds: value.rounds.map((item, index) => parseRound(item, index)),
    ...(value.assemblyFingerprint === undefined ? {} : { assemblyFingerprint: value.assemblyFingerprint }),
  };
  if (response.requestId !== packet.requestId || response.scopeVersionHash !== packet.scopeVersionHash) throw new KnowledgeCheckStorageError("response 与 packet 的请求或范围版本不一致");
  validateCheckSources(response);
  return response;
}

function parseRecord(value: unknown, index: number): KnowledgeCheckRecord {
  const label = `records[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["id", "createdAt", "sourceKey", "task", "response", "originalUnderstanding"], label);
  assertNonEmptyString(value.id, `${label}.id`, 256);
  assertPositiveInteger(value.createdAt, `${label}.createdAt`);
  assertNonEmptyString(value.sourceKey, `${label}.sourceKey`, 12_000);
  let originalUnderstanding: string | undefined;
  if (value.originalUnderstanding !== undefined) {
    assertString(value.originalUnderstanding, `${label}.originalUnderstanding`, 12_000);
    originalUnderstanding = value.originalUnderstanding;
  }
  const task = parseCheckTask(value.task);
  const response = parseResponse(value.response);
  if (task.requestId !== response.requestId) throw new KnowledgeCheckStorageError(`${label} task 与 response requestId 不一致`);
  if (checkHistoryKey(task) !== value.sourceKey) throw new KnowledgeCheckStorageError(`${label}.sourceKey 与 task 不一致`);
  return {
    id: value.id,
    createdAt: value.createdAt,
    sourceKey: value.sourceKey,
    task,
    response,
    ...(originalUnderstanding === undefined ? {} : { originalUnderstanding }),
  };
}

function parseDocument(content: string | null | undefined): KnowledgeChecksDocument {
  if (content === null || content === undefined || content.trim() === "") return { version: KNOWLEDGE_CHECKS_VERSION, records: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new KnowledgeCheckStorageError(`${KNOWLEDGE_CHECKS_FILE} 不是有效 JSON`);
  }
  assertRecord(parsed, KNOWLEDGE_CHECKS_FILE);
  assertKeys(parsed, ["version", "records"], KNOWLEDGE_CHECKS_FILE);
  if (parsed.version !== KNOWLEDGE_CHECKS_VERSION || !Array.isArray(parsed.records) || parsed.records.length > MAX_HISTORY_ITEMS) {
    throw new KnowledgeCheckStorageError(`${KNOWLEDGE_CHECKS_FILE} 格式版本或记录数量不受支持`);
  }
  const ids = new Set<string>();
  const records = parsed.records.map((item, index) => {
    const record = parseRecord(item, index);
    if (ids.has(record.id)) throw new KnowledgeCheckStorageError(`${record.id} 重复`);
    ids.add(record.id);
    return record;
  });
  return { version: KNOWLEDGE_CHECKS_VERSION, records };
}

function cloneRecord(record: KnowledgeCheckRecord): KnowledgeCheckRecord {
  return parseRecord(JSON.parse(JSON.stringify(record)), 0);
}

function notify(records: KnowledgeCheckRecord[]): void {
  for (const listener of listeners) {
    try { listener(records.map(cloneRecord)); } catch { /* UI subscriber errors do not undo a successful save. */ }
  }
}

async function readDocument(): Promise<KnowledgeChecksDocument> {
  const result = await api.readAppData(KNOWLEDGE_CHECKS_FILE);
  if (result.exists && (!result.content || result.content.trim() === "")) {
    throw new KnowledgeCheckStorageError(`${KNOWLEDGE_CHECKS_FILE} 存在但内容为空；为避免覆盖已有历史，已停止写入。请恢复有效备份后重试。`);
  }
  return parseDocument(result.content);
}

export function checkHistoryKey(task: CheckTask): string {
  return JSON.stringify({
    mode: task.mode,
    path: task.source.path,
    quote: task.source.quote,
    start: task.source.start,
    end: task.source.end,
    documentHash: task.sourceVersion.documentHash,
    extractionVersion: task.sourceVersion.extractionVersion,
    libraryIds: [...task.libraryIds].sort(),
    scopeVersionHash: task.scopeVersionHash,
  });
}

export function makeKnowledgeCheckRecord(task: CheckTask, response: CheckResponse, createdAt = Date.now(), originalUnderstanding?: string): KnowledgeCheckRecord {
  const normalizedTask = parseCheckTask(task);
  const normalizedResponse = validateKnowledgeCheck(normalizedTask, response);
  if (normalizedTask.requestId !== normalizedResponse.requestId) throw new KnowledgeCheckStorageError("任务与响应 requestId 不一致");
  if (originalUnderstanding !== undefined) assertString(originalUnderstanding, "record.originalUnderstanding", 12_000);
  // Preview proofs guard the live request, not the version-1 history format.
  // Keeping them out of history lets older releases read the same file.
  delete normalizedTask.previewFingerprint;
  delete normalizedResponse.assemblyFingerprint;
  return {
    id: `${normalizedTask.requestId}-analysis`,
    createdAt,
    sourceKey: checkHistoryKey(normalizedTask),
    task: normalizedTask,
    response: normalizedResponse,
    ...(originalUnderstanding === undefined ? {} : { originalUnderstanding }),
  };
}

let writeQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function subscribeKnowledgeChecks(listener: KnowledgeCheckListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function readKnowledgeChecks(): Promise<KnowledgeCheckRecord[]> {
  const document = await readDocument();
  return document.records.map(cloneRecord);
}

export function readKnowledgeChecksForTask(task: CheckTask): Promise<KnowledgeCheckRecord[]> {
  const key = checkHistoryKey(task);
  return readKnowledgeChecks().then((records) => records.filter((record) => record.sourceKey === key));
}

export function saveKnowledgeCheck(record: KnowledgeCheckRecord): Promise<KnowledgeCheckRecord> {
  return enqueue(async () => {
    const normalized = makeKnowledgeCheckRecord(record.task, record.response, record.createdAt, record.originalUnderstanding);
    const document = await readDocument();
    const sameRequest = document.records.filter((item) => item.task.requestId === normalized.task.requestId);
    if (sameRequest.length > 0) {
      const same = sameRequest.find((item) => item.originalUnderstanding === normalized.originalUnderstanding && JSON.stringify(item.task) === JSON.stringify(normalized.task) && JSON.stringify(item.response) === JSON.stringify(normalized.response));
      if (!same) throw new KnowledgeCheckStorageError("相同 requestId 已有不同任务或响应，拒绝覆盖");
      return cloneRecord(same);
    }
    if (document.records.length >= MAX_HISTORY_ITEMS) throw new KnowledgeCheckStorageError(`理解检查历史已达到 ${MAX_HISTORY_ITEMS} 条上限，请在历史中删除一条不再需要的记录后重试`);
    const records = [...document.records, normalized].sort((left, right) => right.createdAt - left.createdAt);
    await api.writeAppData(KNOWLEDGE_CHECKS_FILE, JSON.stringify({ version: KNOWLEDGE_CHECKS_VERSION, records }, null, 2));
    notify(records);
    return cloneRecord(normalized);
  });
}

/** Remove one local history snapshot so the bounded history has an explicit release path. */
export function deleteKnowledgeCheck(recordId: string): Promise<boolean> {
  return enqueue(async () => {
    assertNonEmptyString(recordId, "recordId", 256);
    const document = await readDocument();
    const records = document.records.filter((item) => item.id !== recordId);
    if (records.length === document.records.length) return false;
    await api.writeAppData(KNOWLEDGE_CHECKS_FILE, JSON.stringify({ version: KNOWLEDGE_CHECKS_VERSION, records }, null, 2));
    notify(records);
    return true;
  });
}

export function validateKnowledgeCheck(task: CheckTask, response: unknown): CheckResponse {
  const normalizedTask = parseCheckTask(task);
  const normalizedResponse = parseResponse(response);
  if (normalizedResponse.requestId !== normalizedTask.requestId) throw new KnowledgeCheckStorageError("响应 requestId 与任务不一致");
  if (normalizedResponse.scopeVersionHash !== normalizedTask.scopeVersionHash) throw new KnowledgeCheckStorageError("响应 scopeVersionHash 与任务不一致");
  if (normalizedResponse.packet.requestId !== normalizedTask.requestId || normalizedResponse.packet.scopeVersionHash !== normalizedTask.scopeVersionHash) throw new KnowledgeCheckStorageError("响应 packet 版本与任务不一致");
  // A supplement round may add native-verified evidence to the response
  // packet. Citation IDs are checked against that final packet below; the
  // packet itself remains bound by requestId and scopeVersionHash.
  if (normalizedTask.previewFingerprint && normalizedResponse.assemblyFingerprint
    && normalizedTask.previewFingerprint !== normalizedResponse.assemblyFingerprint) {
    throw new KnowledgeCheckStorageError("响应证据装配与预览不一致");
  }
  validateCheckSources(normalizedResponse);
  return normalizedResponse;
}

/** Submit the native-verified packet to the AI worker and validate its response. */
export async function runKnowledgeCheck(task: CheckTask): Promise<CheckResponse> {
  const response = await api.knowledgeCheck(task);
  return validateKnowledgeCheck(task, response);
}

// Keep these exports available to deep-task UI code without making the parser
// depend on another persistence format before that feature is enabled.
export type { CheckTask, CheckResponse, DeepJob, DeepBatch, DeepBudget, Library, DocumentFormat, Chunk, ExtractionStatus, RetrievalPacket, RetrievalBudget, RetrievalMode, SourceVersion, UnderstandingCheckKind, SupplementKind, Usage };
