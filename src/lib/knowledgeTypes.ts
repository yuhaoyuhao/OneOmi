/**
 * Phase 0 domain contract for the local knowledge index and v2 understanding
 * checks.
 *
 * These are proposed payload types. They do not add commands to `api.ts`.
 * Wire names intentionally use camelCase so Rust `serde(rename_all =
 * "camelCase")` can deserialize them directly. Runtime payloads remain
 * `unknown` until the implementation parses them at the IPC boundary.
 */

import type { PdfAnchor, PdfRect } from "./pdfTypes";
import type { ReadingSource } from "./readingAiTypes";

export const KNOWLEDGE_CONTRACT_VERSION = 1 as const;
export const UNDERSTANDING_CHECK_CONTRACT_VERSION = 2 as const;

export type DocumentFormat = "pdf" | "markdown" | "text" | "unsupported";

/** The four source labels users can assign to imported material. */
export type SourceKind = "original" | "personalNote" | "aiGenerated" | "unlabeled";

export type EvidenceRole =
  | "currentClaim"
  | "definition"
  | "condition"
  | "limitation"
  | "counterexample"
  | "authorConclusion"
  | "supplement";

export type ExtractionTextSource = "text" | "ocr" | "mixed" | "unavailable";

export type LimitReason =
  | "fileCount"
  | "depth"
  | "fileSize"
  | "pageCount"
  | "textSize"
  | "sectionCount"
  | "chunkCount"
  | "unsupportedFormat"
  | "extractionFailure";

export interface ScopeLimits {
  maxDepth: number | null;
  maxFiles: number | null;
  maxBytes: number | null;
  truncated: boolean;
  reasons: LimitReason[];
}

export interface DocumentLimits {
  maxPages: number | null;
  maxSections: number | null;
  maxChunks: number | null;
  maxTextBytes: number | null;
  truncated: boolean;
  reasons: LimitReason[];
}

export interface LibraryScanCounts {
  discoveredFiles: number;
  supportedFiles: number;
  processedFiles: number;
  failedFiles: number;
}

/** A scan status is a sum type; a failed scan cannot also be ready. */
export type LibraryScanStatus =
  | { kind: "idle"; counts: LibraryScanCounts }
  | { kind: "scanning"; counts: LibraryScanCounts }
  | { kind: "paused"; counts: LibraryScanCounts; reason: "user" | "limit" }
  | { kind: "ready"; counts: LibraryScanCounts }
  | { kind: "failed"; counts: LibraryScanCounts; error: string; retryable: boolean };

export interface Library {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  id: string;
  /** Local-only absolute directory path. It must not enter an AI prompt. */
  root: string;
  name: string;
  /** Local relative paths or glob-like entries excluded from the root. */
  exclusions: string[];
  /** Durable user intent; `scan.kind` reports the observed worker state. */
  paused: boolean;
  scan: LibraryScanStatus;
  scopeVersionHash: string;
  limits: ScopeLimits;
}

export interface LibraryPreviewEntry {
  path: string;
  relativePath: string;
  name: string;
  format: DocumentFormat;
  size: number;
  included: boolean;
  reason: string | null;
}

export interface LibraryPreview {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  root: string;
  name: string;
  exclusions: string[];
  entries: LibraryPreviewEntry[];
  limits: ScopeLimits;
  scopeVersionHash: string;
}

export type DocumentStatus =
  | { kind: "pending" }
  | { kind: "extracting"; completedSegments: number; totalSegments: number | null }
  | { kind: "ready" }
  | { kind: "partial"; reason: LimitReason; detail: string; retryable: boolean }
  | { kind: "failed"; error: string; retryable: boolean }
  | { kind: "unsupported"; reason: "format" | "encrypted" | "corrupt" };

export type ExtractionStatus =
  | { kind: "pending" }
  | { kind: "ready" }
  | { kind: "partial"; reason: "ocrUnavailable" | "lowConfidence" | "layout" | "truncated"; detail: string }
  | { kind: "failed"; error: string; retryable: boolean };

/** UTF-16 code-unit offsets into the associated `renderedText`. */
export interface TextRange {
  start: number;
  end: number;
}

/** A quote plus enough context to relocate it after a re-open. */
export interface QuoteLocator extends TextRange {
  quote: string;
  prefix: string;
  suffix: string;
}

export interface ExtractionSegment {
  /** Stable within a document hash and extraction version. */
  id: string;
  page: number | null;
  sectionId: string | null;
  textSource: "text" | "ocr";
  text: string;
  locator: QuoteLocator;
  /** Normalized geometry for OCR or native text-layer runs; empty only when the source exposes no usable geometry. */
  pdfRects: PdfRect[];
}

export interface ExtractionSectionStructure {
  id: string;
  heading: string;
  headingPath: string[];
  pageNumbers: number[];
}

export interface ExtractionIssue {
  kind: "pageFailed" | "ocrUnavailable" | "lowConfidence" | "layout" | "truncated" | "unsupported";
  page: number | null;
  detail: string;
  retryable: boolean;
}

/** A front-end can submit PDF pages incrementally without waiting for the file. */
export interface ExtractionUpsert {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  documentId: string;
  documentHash: string;
  extractionVersion: string;
  segments: ExtractionSegment[];
  sections: ExtractionSectionStructure[];
  processedPages: number;
  totalPages: number | null;
  issues: ExtractionIssue[];
  /** True means all pages were attempted; issues still describe partial coverage. */
  complete: boolean;
}

export interface PageExtractionSnapshot {
  page: number;
  extractionVersion: string;
  status: ExtractionStatus;
  textSource: ExtractionTextSource;
  renderedText: string;
  renderedTextUtf16Length: number;
  segments: ExtractionSegment[];
}

export interface SectionExtractionSnapshot {
  id: string;
  heading: string;
  headingPath: string[];
  pageNumbers: number[];
  extractionVersion: string;
  status: ExtractionStatus;
  renderedText: string;
  renderedTextUtf16Length: number;
  range: TextRange;
}

export interface Chunk {
  /** Stable ID derived from document hash, extraction version and source range. */
  id: string;
  documentId: string;
  documentHash: string;
  extractionVersion: string;
  sectionId: string | null;
  page: number | null;
  text: string;
  locator: QuoteLocator;
}

export interface Document {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  id: string;
  /** Local-only absolute file path. */
  path: string;
  name: string;
  format: DocumentFormat;
  hash: string;
  sourceKind: SourceKind;
  /** Null only before the first extraction snapshot exists. */
  extractionVersion: string | null;
  status: DocumentStatus;
  pages: PageExtractionSnapshot[];
  sections: SectionExtractionSnapshot[];
  chunks: Chunk[];
  limits: DocumentLimits;
}

/** Used by directory/list IPC; full pages, sections and chunks stay on detail reads. */
export interface DocumentSummary {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  id: string;
  path: string;
  name: string;
  format: DocumentFormat;
  hash: string;
  sourceKind: SourceKind;
  active: boolean;
  extractionVersion: string | null;
  status: DocumentStatus;
  pageCount: number | null;
  sectionCount: number;
  chunkCount: number;
  limits: DocumentLimits;
}

export interface Evidence extends QuoteLocator {
  id: string;
  docId: string;
  docHash: string;
  extractionVersion: string;
  fileName: string;
  section: string | null;
  page: number | null;
  text: string;
  sourceKind: SourceKind;
  role: EvidenceRole;
  /** Local-only path used for opening the source in the desktop app. */
  path: string;
  /** Kept optional to match the existing `ReadingSource`/Rust Option field. */
  pdf?: PdfAnchor;
  /** Exact duplicate excerpts from other active documents, retained as provenance. */
  aliases?: EvidenceAlias[];
}

export interface EvidenceAlias extends QuoteLocator {
  docId: string;
  docHash: string;
  extractionVersion: string;
  fileName: string;
  section: string | null;
  page: number | null;
  text: string;
  sourceKind: SourceKind;
  role: EvidenceRole;
  path: string;
}

export type CoverageStatus = "complete" | "partial" | "notReady";

export type CoverageGap =
  | { kind: "notExtracted"; documentId: string; detail: string }
  | { kind: "unsupported"; documentId: string; detail: string }
  | { kind: "excluded"; path: string; detail: string }
  | { kind: "budget"; detail: string }
  | { kind: "versionMismatch"; expected: string; actual: string; detail: string }
  | { kind: "notRetrieved"; detail: string }
  | { kind: "outsideFocus"; documentId: string; sectionId: string; detail: string };

export interface ExtractionCoverage {
  status: CoverageStatus;
  documentCount: number;
  pageCount: { ready: number; total: number | null };
  sectionCount: { ready: number; total: number | null };
  gaps: CoverageGap[];
}

export interface SelectedEvidenceCoverage {
  status: CoverageStatus;
  evidenceIds: string[];
  roles: Array<{ role: EvidenceRole; count: number }>;
  gaps: CoverageGap[];
}

/** Extraction completeness and selected-evidence completeness are independent. */
export interface Coverage {
  extraction: ExtractionCoverage;
  selectedEvidence: SelectedEvidenceCoverage;
}

export interface SourceVersion {
  documentHash: string | null;
  extractionVersion: string | null;
}

export type RetrievalMode = "selection" | "document";
export type RetrievalMethod = "lexical" | "semantic" | "hybrid";

export interface RetrievalBudget {
  firstRoundInputTokens: number;
  cumulativeInputTokens: number;
  /** Default retrieval/check orchestration may make at most two app calls. */
  maxAppCalls: 2;
}

export interface RetrievalOptions {
  method: RetrievalMethod;
  maxCandidates: number;
  maxEvidence: number;
}

export interface RetrievalRequest {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  requestId: string;
  mode: RetrievalMode;
  /** Optional native validated section focus; only valid in document mode. */
  focusSectionId?: string;
  /** Preserves the legacy selection path, offsets, quote and PDF anchor. */
  source: ReadingSource;
  sourceVersion: SourceVersion;
  understanding: string;
  libraryIds: string[];
  scopeVersionHash: string;
  budget: RetrievalBudget;
  retrieval: RetrievalOptions;
}

export type RetrievalGap =
  | { kind: "noIndex"; libraryId: string; detail: string }
  | { kind: "noMatch"; query: string; detail: string }
  | { kind: "versionMismatch"; expected: string; actual: string; detail: string }
  | { kind: "budget"; detail: string };

export interface RetrievalPacket {
  contractVersion: typeof KNOWLEDGE_CONTRACT_VERSION;
  requestId: string;
  scopeVersionHash: string;
  evidence: Evidence[];
  coverage: Coverage;
  estimatedTokens: number;
  queries: string[];
  gaps: RetrievalGap[];
}

export interface CheckSource {
  evidenceId: string;
  /** Must be an exact substring of the referenced evidence text. */
  exactQuote: string;
}

export interface CheckBudget {
  firstRoundInputTokens: number;
  cumulativeInputTokens: number;
  maxAppCalls: 2;
}

export interface CheckTask {
  contractVersion: typeof UNDERSTANDING_CHECK_CONTRACT_VERSION;
  requestId: string;
  mode: RetrievalMode;
  /** Optional native-validated section focus for deep batches. */
  focusSectionId?: string;
  /** Retains the old source mapping for existing annotations and cards. */
  source: ReadingSource;
  sourceVersion: SourceVersion;
  understanding: string;
  libraryIds: string[];
  scopeVersionHash: string;
  /** Native-verified evidence snapshot; the model-facing prompt is derived from it. */
  packet: RetrievalPacket;
  selectedEvidenceIds: string[];
  budget: CheckBudget;
  /** Optional proof from preview_knowledge_check; native rejects a mismatch. */
  previewFingerprint?: string;
}

export type UnderstandingCheckKind = "correct" | "missing" | "misread" | "unsupported";

export interface UnderstandingCheckV2 {
  kind: UnderstandingCheckKind;
  text: string;
  sources: CheckSource[];
  suggestion: string;
}

export type SupplementKind = "support" | "context" | "conflict";

export interface UnderstandingSupplement {
  kind: SupplementKind;
  text: string;
  sources: CheckSource[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number | null;
  reasoningOutputTokens: number | null;
  /** Derived as inputTokens + outputTokens; reasoning is a subset, not an addend. */
  totalTokens: number;
}

export type CheckRoundStatus =
  | { kind: "completed"; usage: Usage | null }
  | { kind: "skipped"; reason: "noGap" | "noNewEvidence" | "budget"; usage: null }
  | { kind: "failed"; error: string; usage: Usage | null };

export interface CheckRound {
  kind: "initial" | "supplement";
  evidenceIds: string[];
  estimatedInputTokens: number;
  status: CheckRoundStatus;
}

export type CheckResponseStatus =
  | { kind: "complete" }
  | { kind: "partial"; gaps: CoverageGap[] };

export interface CheckResponse {
  contractVersion: typeof UNDERSTANDING_CHECK_CONTRACT_VERSION;
  requestId: string;
  scopeVersionHash: string;
  status: CheckResponseStatus;
  answer: string;
  questions: string[];
  limitations: string[];
  sources: CheckSource[];
  checks: UnderstandingCheckV2[];
  supplements: UnderstandingSupplement[];
  gaps: CoverageGap[];
  /** Complete local evidence snapshot used by this response, for history and jump-back. */
  packet: RetrievalPacket;
  coverage: Coverage;
  usage: Usage | null;
  rounds: CheckRound[];
  /** Native proof of the first-round material; absent for old records. */
  assemblyFingerprint?: string;
}

export interface CheckAssemblyPreview {
  requestId: string;
  fingerprint: string;
  selectedEvidenceIds: string[];
  excludedEvidenceIds: string[];
  estimatedInputTokens: number;
  canCall: boolean;
  gaps: CoverageGap[];
}

export interface DeepBudget {
  maxInputTokens: number;
  maxAppCalls: number;
  maxBatches: number;
}

export type DeepBatchStatus =
  | { kind: "pending" }
  | { kind: "running"; startedAt: number }
  | { kind: "completed"; finishedAt: number; response: CheckResponse }
  | { kind: "failed"; finishedAt: number; error: string; retryable: boolean };

export interface DeepBatch {
  id: string;
  index: number;
  sectionId: string;
  evidenceIds: string[];
  /** The exact task sent for this batch; null only for a queued plan. */
  task: CheckTask | null;
  /** Durable app-call ledger; reserved calls remain charged after failure/cancel. */
  attempts: DeepAttempt[];
  status: DeepBatchStatus;
}

export type DeepAttemptStatus = "reserved" | "completed" | "failed" | "cancelled";

export interface DeepAttempt {
  id: string;
  requestId: string;
  reservedCalls: 2;
  actualCalls: number | null;
  estimatedInputTokens: number;
  status: DeepAttemptStatus;
  startedAt: number;
  finishedAt: number | null;
}

export type DeepJobStatus =
  | { kind: "queued" }
  | { kind: "running"; startedAt: number }
  | { kind: "paused"; pausedAt: number; reason: "user" | "budget" }
  | { kind: "completed"; finishedAt: number }
  | { kind: "cancelled"; cancelledAt: number }
  | { kind: "failed"; failedAt: number; error: string; retryable: boolean };

export interface DeepJob {
  contractVersion: typeof UNDERSTANDING_CHECK_CONTRACT_VERSION;
  id: string;
  source: ReadingSource;
  sourceVersion: SourceVersion;
  understanding: string;
  libraryIds: string[];
  scopeVersionHash: string;
  budget: DeepBudget;
  batches: DeepBatch[];
  status: DeepJobStatus;
}
