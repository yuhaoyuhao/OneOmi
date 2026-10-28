import { sanitizeMarkdownHtml } from "./markdownSanitize";
import { marked } from "marked";
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  RefProxy,
  TextContent,
} from "pdfjs-dist/types/src/display/api";
import type {
  Chunk,
  Document,
  DocumentFormat,
  DocumentLimits,
  DocumentStatus,
  ExtractionIssue,
  ExtractionSegment,
  ExtractionSectionStructure,
  ExtractionStatus,
  ExtractionTextSource,
  ExtractionUpsert,
  PageExtractionSnapshot,
  QuoteLocator,
  SectionExtractionSnapshot,
  TextRange,
} from "./knowledgeTypes";
import type { PdfOcrLine, PdfOcrResult, PdfRect } from "./pdfTypes";
import { api } from "./api";
import type {
  PdfJsDocumentOptions,
  PdfRangeTransportConstructor,
  PdfReaderApi,
  PdfSource,
} from "./pdfSource";
import type { PdfSessionLease } from "./pdfSessions";
export type { PdfReaderApi } from "./pdfSource";

/**
 * Change this when the rendered-text rules, segment layout, or OCR merge
 * policy changes. A new version deliberately prevents a stale native snapshot
 * from being presented as the current extraction.
 */
export const EXTRACTION_VERSION = "oneomi-knowledge-extraction-v3";
export const OCR_LONG_EDGE = 2_200;
export const OCR_MAX_PIXELS = 6_000_000;
export const LOCATOR_CONTEXT_LENGTH = 64;
export const DEFAULT_CHUNK_LENGTH = 1_600;
/** 🔴 与 native `validate_extraction_upsert` 的单次 sections 上限保持一致。 */
const MAX_UPSERT_SECTIONS = 1_000;
/** 🔴 与 native knowledge.rs 里 section pageNumbers 的 1000 页上限保持一致。 */
const MAX_PAGES_PER_SECTION = 1_000;
/** One atob call only materializes this much legacy base64. */
const BASE64_CHUNK_UNITS = 1 << 21;

export type ExtractionProgressKind = "started" | "page" | "completed" | "paused" | "cancelled" | "failed";

export interface ExtractionProgress {
  path: string;
  documentId: string;
  documentHash: string;
  extractionVersion: string;
  format: DocumentFormat;
  kind: ExtractionProgressKind;
  processedPages: number;
  totalPages: number | null;
  currentPage: number | null;
  issueCount: number;
}

export interface TextFileReadResult {
  path: string;
  size: number;
  lines: number;
  text: string;
}

export interface BinaryFileReadResult {
  path: string;
  size: number;
  base64: string;
}

export interface ExtractionTransport {
  readTextFile(path: string): Promise<TextFileReadResult>;
  readBinaryFile(path: string): Promise<BinaryFileReadResult>;
  /** Optional range reader for deterministic adapters and the native app. */
  readerApi?: PdfReaderApi;
  recognizePdfPage(imageBase64: string): Promise<PdfOcrResult>;
  readOcrCache?(documentHash: string, page: number): Promise<PdfOcrResult | null>;
  writeOcrCache?(documentHash: string, page: number, result: PdfOcrResult): Promise<void>;
  /** Optional Node/test adapter. The application uses the canvas fallback. */
  renderPdfPage?(page: PDFPageProxy, signal: AbortSignal): Promise<string>;
}

export interface PdfJsAdapter {
  getDocument(options: PdfJsDocumentOptions & { disableWorker?: boolean; standardFontDataUrl?: string }): {
    promise: Promise<PDFDocumentProxy>;
    destroy(): Promise<void>;
    onPassword?: Function | null;
  };
  PDFDataRangeTransport?: PdfRangeTransportConstructor;
  OPS?: Record<string, number>;
}

export interface ExtractDocumentOptions {
  /** Native store identity; falls back to a deterministic path identity for standalone parsing. */
  documentId?: string;
  /** Hash verified by native against the raw file. Standalone parsing computes the raw hash. */
  documentHash?: string;
  /** Actual local PDF bytes when the document identity (for example Office) differs. */
  sourcePath?: string;
  transport?: ExtractionTransport;
  pdfjs?: PdfJsAdapter;
  signal?: AbortSignal;
  onProgress?: (progress: ExtractionProgress) => void;
  onUpsert?: (upsert: ExtractionUpsert) => Promise<void> | void;
  /** A queue supplies this so pause happens between pages/segments. */
  shouldPause?: () => boolean;
  /** Existing native snapshot used for same-hash page resume. */
  existing?: Document | null;
  /**
   * 🔴 续跑时已落库的页级问题。native 用本次 upsert 的 issues 重算全部页状态，
   * 只带本次运行的 issues 会把本轮还没碰到的历史 partial 页写成 ready，
   * 之后前端的 readyPages 就会跳过它们，版面或 OCR 缺口永久丢失。
   */
  resumeIssues?: ExtractionIssue[];
  /** Queue work can discard the full in-memory result after each upsert. */
  collectResult?: boolean;
}

export interface ExtractionResult {
  document: Document;
  upserts: ExtractionUpsert[];
}

export interface PdfTextSourceSpan {
  start: number;
  end: number;
  source: "text" | "ocr";
}

export interface MergedPdfText {
  text: string;
  source: ExtractionTextSource;
  spans: PdfTextSourceSpan[];
  ocrLines: PdfOcrLine[];
}

export class ExtractionAbortedError extends Error {
  readonly code = "aborted";

  constructor(message = "文档提取已取消") {
    super(message);
    this.name = "ExtractionAbortedError";
  }
}

export class ExtractionPausedError extends Error {
  readonly code = "paused";

  constructor(message = "文档提取已暂停，已保存到最近完成的页面") {
    super(message);
    this.name = "ExtractionPausedError";
  }
}

const DEFAULT_TRANSPORT: ExtractionTransport = {
  readTextFile: (path) => api.readTextFile(path),
  readBinaryFile: (path) => api.readBinaryFile(path),
  recognizePdfPage: (imageBase64) => api.recognizePdfPage(imageBase64),
  readOcrCache: async (documentHash, page) => {
    const cached = await api.readAppData(`pdf-ocr-${documentHash}-${page}.json`);
    if (!cached.content) return null;
    try {
      return parsePdfOcrResult(JSON.parse(cached.content));
    } catch {
      return null;
    }
  },
  writeOcrCache: async (documentHash, page, result) => {
    await api.writeAppData(`pdf-ocr-${documentHash}-${page}.json`, JSON.stringify(result));
  },
};

function getTransport(transport?: ExtractionTransport): ExtractionTransport {
  return transport ?? DEFAULT_TRANSPORT;
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ExtractionAbortedError();
}

function assertNotPaused(shouldPause: (() => boolean) | undefined): void {
  if (shouldPause?.()) throw new ExtractionPausedError();
}

function getRecordProperty(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPdfRef(value: unknown): value is RefProxy {
  return isRecord(value)
    && finiteNumber(getRecordProperty(value, "num"))
    && finiteNumber(getRecordProperty(value, "gen"));
}

function isPdfRect(value: unknown): value is PdfRect {
  if (!isRecord(value)) return false;
  const x = getRecordProperty(value, "x");
  const y = getRecordProperty(value, "y");
  const width = getRecordProperty(value, "width");
  const height = getRecordProperty(value, "height");
  return finiteNumber(x) && finiteNumber(y) && finiteNumber(width) && finiteNumber(height)
    && x >= 0 && y >= 0 && width > 0 && height > 0
    && x + width <= 1.000001 && y + height <= 1.000001;
}

function isPdfOcrLine(value: unknown): value is PdfOcrLine {
  if (!isRecord(value)) return false;
  const text = getRecordProperty(value, "text");
  const confidence = getRecordProperty(value, "confidence");
  const rect = getRecordProperty(value, "rect");
  return typeof text === "string" && text.length > 0 && finiteNumber(confidence)
    && confidence >= 0 && confidence <= 1 && isPdfRect(rect);
}

export function parsePdfOcrResult(value: unknown): PdfOcrResult | null {
  if (!isRecord(value)) return null;
  const version = getRecordProperty(value, "version");
  const width = getRecordProperty(value, "width");
  const height = getRecordProperty(value, "height");
  const lines = getRecordProperty(value, "lines");
  if (version !== 1 || !finiteNumber(width) || width <= 0 || !finiteNumber(height) || height <= 0 || !Array.isArray(lines)) return null;
  if (!lines.every(isPdfOcrLine)) return null;
  return { version: 1, width, height, lines };
}

function base64ByteLength(base64: string): number {
  if (base64.length % 4 !== 0) return Math.ceil((base64.length * 3) / 4);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/** Legacy in-memory fixtures and non-range callers retain the old decoder. */
export function decodeBase64(base64: string): Uint8Array {
  let bytes = new Uint8Array(base64ByteLength(base64));
  let filled = 0;
  const step = BASE64_CHUNK_UNITS * 4;
  for (let offset = 0; offset < base64.length; offset += step) {
    const binary = globalThis.atob(base64.slice(offset, Math.min(base64.length, offset + step)));
    if (filled + binary.length > bytes.length) {
      const grown = new Uint8Array(Math.max(filled + binary.length, bytes.length * 2));
      grown.set(bytes.subarray(0, filled));
      bytes = grown;
    }
    for (let index = 0; index < binary.length; index += 1) bytes[filled + index] = binary.charCodeAt(index);
    filled += binary.length;
  }
  return filled === bytes.length ? bytes : bytes.slice(0, filled);
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) throw new Error("当前运行环境没有可用的 SHA-256 实现");
  const source = bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
    && bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : new Uint8Array(bytes).buffer;
  const digest = await cryptoApi.subtle.digest("SHA-256", source as BufferSource);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

export function detectDocumentFormat(path: string): DocumentFormat {
  const extension = path.split(/[\\/.]/).pop()?.toLowerCase() ?? "";
  if (extension === "pdf") return "pdf";
  if (extension === "md" || extension === "markdown") return "markdown";
  if (extension === "txt" || extension === "text") return "text";
  return "unsupported";
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

async function documentIdForPath(path: string): Promise<string> {
  return `doc-${(await sha256Hex(path)).slice(0, 32)}`;
}

function emptyDocumentLimits(): DocumentLimits {
  return {
    maxPages: null,
    maxSections: null,
    maxChunks: null,
    maxTextBytes: null,
    truncated: false,
    reasons: [],
  };
}

function emptyDocument(
  path: string,
  format: DocumentFormat,
  hash: string,
  status: DocumentStatus,
): Document {
  return {
    contractVersion: 1,
    id: "",
    path,
    name: basename(path),
    format,
    hash,
    sourceKind: "unlabeled",
    extractionVersion: EXTRACTION_VERSION,
    status,
    pages: [],
    sections: [],
    chunks: [],
    limits: emptyDocumentLimits(),
  };
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 🔴 增补平面字符（emoji 等）占两个 UTF-16 单元。任何按固定长度切的窗口或
 * 段落边界都可能落在代理对中间，于是产生孤立代理项；serde_json 经 JSON
 * 解析时直接拒收这种转义，整次 upsert 失败。所以每个端点都要先对齐：
 * 起点落在低代理项上就前进一个单元，终点后面是低代理项就把终点推进一个
 * 单元去认领它自己那半个高代理项。
 */
function alignRange(text: string, start: number, end: number): TextRange {
  let alignedStart = Math.max(0, Math.min(start, text.length));
  let alignedEnd = Math.max(alignedStart, Math.min(end, text.length));
  if (isLowSurrogate(text.charCodeAt(alignedStart))) alignedStart += 1;
  if (isLowSurrogate(text.charCodeAt(alignedEnd))) alignedEnd += 1;
  if (alignedEnd < alignedStart) alignedEnd = alignedStart;
  return { start: alignedStart, end: alignedEnd };
}

/** 切窗前先把两端对齐到代理对之外，避免 prefix/suffix 带出半个 emoji。 */
function safeSlice(text: string, start: number, end: number): string {
  const aligned = alignRange(text, start, end);
  return text.slice(aligned.start, aligned.end);
}

function quoteLocator(text: string, start: number, end: number): QuoteLocator {
  const aligned = alignRange(text, start, end);
  return {
    start: aligned.start,
    end: aligned.end,
    quote: text.slice(aligned.start, aligned.end),
    prefix: safeSlice(text, Math.max(0, aligned.start - LOCATOR_CONTEXT_LENGTH), aligned.start),
    suffix: safeSlice(text, aligned.end, Math.min(text.length, aligned.end + LOCATOR_CONTEXT_LENGTH)),
  };
}

interface RangeWithSection {
  start: number;
  end: number;
  sectionId: string;
  text: string;
}

interface SectionBuild {
  id: string;
  heading: string;
  headingPath: string[];
  start: number;
  end: number;
  pageNumbers: number[];
}

interface MarkdownBlock {
  tag: string;
  text: string;
  start: number;
  end: number;
  level: number | null;
}

function textRangeForElement(root: Node, element: Element): TextRange {
  let cursor = 0;
  let start = 0;
  let end = 0;
  let found = false;
  const visit = (node: Node): void => {
    if (node === element) {
      start = cursor;
      found = true;
    }
    if (node.nodeType === Node.TEXT_NODE) cursor += node.textContent?.length ?? 0;
    node.childNodes.forEach(visit);
    if (node === element) end = cursor;
  };
  visit(root);
  return found ? { start, end } : { start: 0, end: 0 };
}

function topLevelBlocks(root: Element): Element[] {
  const blockTags = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIGCAPTION",
    "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI",
    "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "UL",
  ]);
  const blocks: Element[] = [];
  const visit = (element: Element): void => {
    for (const child of Array.from(element.children)) {
      if (blockTags.has(child.tagName)) blocks.push(child);
      else visit(child);
    }
  };
  visit(root);
  return blocks;
}

function headingLevel(tag: string): number | null {
  if (!/^H[1-6]$/.test(tag)) return null;
  return Number(tag.slice(1));
}

function trimRange(text: string, start: number, end: number): TextRange | null {
  let nextStart = start;
  let nextEnd = end;
  while (nextStart < nextEnd && /\s/u.test(text[nextStart] ?? "")) nextStart += 1;
  while (nextEnd > nextStart && /\s/u.test(text[nextEnd - 1] ?? "")) nextEnd -= 1;
  return nextEnd > nextStart ? { start: nextStart, end: nextEnd } : null;
}

function paragraphRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const boundary = /\r?\n[ \t]*\r?\n/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text)) !== null) {
    const range = trimRange(text, start, match.index);
    if (range) ranges.push(range);
    start = match.index + match[0].length;
  }
  const last = trimRange(text, start, text.length);
  if (last) ranges.push(last);
  return ranges;
}

function continuousTextRanges(text: string, ranges: RangeWithSection[], fallbackSectionId: string): RangeWithSection[] {
  if (text.length === 0) return [];
  if (ranges.length === 0) return [{ start: 0, end: text.length, sectionId: fallbackSectionId, text }];
  const ordered = ranges.slice().sort((left, right) => left.start - right.start || left.end - right.end);
  const result: RangeWithSection[] = ordered.map((range) => ({ ...range }));
  result[0].start = 0;
  for (let index = 1; index < result.length; index += 1) {
    // Attach the exact inter-block whitespace to the preceding segment. The
    // ranges then form one continuous canonical text stream for native joins.
    result[index - 1].end = result[index].start;
  }
  result[result.length - 1].end = text.length;
  result.forEach((range) => { range.text = text.slice(range.start, range.end); });
  return result;
}

async function stableId(prefix: string, value: string): Promise<string> {
  return `${prefix}-${(await sha256Hex(value)).slice(0, 32)}`;
}

async function createSegment(
  text: string,
  range: TextRange,
  page: number | null,
  sectionId: string | null,
  source: "text" | "ocr",
  pdfRects: PdfRect[],
): Promise<ExtractionSegment> {
  // 🔴 段落边界对齐后可能整段被相邻段落吸收；空引文会被 native 拒收。
  const aligned = alignRange(text, range.start, range.end);
  const slice = text.slice(aligned.start, aligned.end);
  return {
    id: await stableId("segment", `${EXTRACTION_VERSION}|${page ?? "doc"}|${aligned.start}|${aligned.end}|${source}|${slice}`),
    page,
    sectionId,
    text: slice,
    textSource: source,
    locator: quoteLocator(text, aligned.start, aligned.end),
    pdfRects,
  };
}

async function createChunk(
  text: string,
  range: TextRange,
  documentId: string,
  documentHash: string,
  page: number | null,
  sectionId: string | null,
): Promise<Chunk> {
  const aligned = alignRange(text, range.start, range.end);
  return {
    id: await stableId("chunk", `${documentHash}|${EXTRACTION_VERSION}|${page ?? "doc"}|${aligned.start}|${aligned.end}`),
    documentId,
    documentHash,
    extractionVersion: EXTRACTION_VERSION,
    sectionId,
    page,
    text: text.slice(aligned.start, aligned.end),
    locator: quoteLocator(text, aligned.start, aligned.end),
  };
}

function splitRange(text: string, start: number, end: number, maxLength: number): TextRange[] {
  const ranges: TextRange[] = [];
  let cursor = start;
  while (cursor < end) {
    let next = Math.min(end, cursor + maxLength);
    if (next < end && next > cursor + 1) {
      const previousCodeUnit = text.charCodeAt(next - 1);
      const nextCodeUnit = text.charCodeAt(next);
      if (previousCodeUnit >= 0xd800 && previousCodeUnit <= 0xdbff
        && nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) next -= 1;
    }
    if (next <= cursor) next = Math.min(end, cursor + maxLength);
    ranges.push({ start: cursor, end: next });
    cursor = next;
  }
  return ranges;
}

function statusFromIssues(issues: ExtractionIssue[]): ExtractionStatus {
  const failed = issues.find((issue) => issue.kind === "pageFailed");
  if (failed) return { kind: "failed", error: failed.detail, retryable: failed.retryable };
  const issue = issues.find((candidate) => candidate.kind === "ocrUnavailable" || candidate.kind === "lowConfidence" || candidate.kind === "layout" || candidate.kind === "truncated");
  if (issue) {
    const reason = issue.kind === "ocrUnavailable" ? "ocrUnavailable"
      : issue.kind === "lowConfidence" ? "lowConfidence"
        : issue.kind === "layout" ? "layout" : "truncated";
    return { kind: "partial", reason, detail: issue.detail };
  }
  return { kind: "ready" };
}

function documentStatusFromIssues(issues: ExtractionIssue[]): DocumentStatus {
  if (issues.length === 0) return { kind: "ready" };
  const first = issues[0];
  return {
    kind: "partial",
    reason: "extractionFailure",
    detail: first.detail,
    retryable: first.retryable,
  };
}

function isReadyPage(page: PageExtractionSnapshot): boolean {
  return page.status.kind === "ready";
}

function normalizeForDedup(text: string): string {
  return text.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
}

/**
 * Canonical page text shared by the extractor and PDF viewer. pdf.js TextLayer
 * textContent is the concatenation of native item strings; OCR lines are
 * appended only when they do not already occur in that native text. No newline
 * is inserted because `<br>` elements contribute no textContent or selection
 * offset in the viewer.
 */
export function mergePdfTextAndOcr(nativeText: string, ocr: PdfOcrResult | null): MergedPdfText {
  const nativeNormalized = normalizeForDedup(nativeText);
  const uniqueOcrLines: PdfOcrLine[] = [];
  for (const line of ocr?.lines ?? []) {
    const normalized = normalizeForDedup(line.text);
    if (!normalized || (nativeNormalized && nativeNormalized.includes(normalized))) continue;
    uniqueOcrLines.push(line);
  }
  const ocrText = uniqueOcrLines.map((line) => line.text).join("");
  const spans: PdfTextSourceSpan[] = [];
  if (nativeText.length > 0) spans.push({ start: 0, end: nativeText.length, source: "text" });
  if (ocrText.length > 0) spans.push({ start: nativeText.length, end: nativeText.length + ocrText.length, source: "ocr" });
  return {
    text: nativeText + ocrText,
    source: nativeText && ocrText ? "mixed" : nativeText ? "text" : ocrText ? "ocr" : "unavailable",
    spans,
    ocrLines: uniqueOcrLines,
  };
}

async function renderPdfPageToBase64(page: PDFPageProxy, signal: AbortSignal): Promise<string> {
  assertNotAborted(signal);
  if (typeof document === "undefined") throw new Error("当前运行环境没有 Canvas，无法渲染 OCR 页面");
  const base = page.getViewport({ scale: 1 });
  const scale = Math.max(
    0.1,
    Math.min(
      OCR_LONG_EDGE / Math.max(base.width, base.height),
      Math.sqrt(OCR_MAX_PIXELS / Math.max(1, base.width * base.height)),
    ),
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("无法创建 OCR 画布");
  const renderTask = page.render({ canvasContext: context, viewport });
  await renderTask.promise;
  assertNotAborted(signal);
  const dataUrl = canvas.toDataURL("image/png");
  canvas.width = 1;
  canvas.height = 1;
  return dataUrl.replace(/^data:image\/png;base64,/u, "");
}

export function hasPdfImageOperators(operatorList: { fnArray: number[] }, ops?: Record<string, number>): boolean {
  const names = [
    "paintImageMaskXObject", "paintImageMaskXObjectRepeat", "paintImageXObject",
    "paintImageXObjectRepeat", "paintSolidColorImageMask", "paintInlineImageXObject",
    "paintInlineImageXObjectGroup",
  ];
  const known = new Set<number>(names.map((name) => ops?.[name]).filter((value): value is number => typeof value === "number"));
  // These values are stable in pdf.js 4.x and keep image detection conservative
  // when a test adapter omits the OPS table.
  [63, 64, 83, 84, 85, 86, 87, 90].forEach((value) => known.add(value));
  return operatorList.fnArray.some((fn) => known.has(fn));
}

export function hasComplexVectorLayout(operatorList: { fnArray: number[] }, ops?: Record<string, number>): boolean {
  const names = [
    "moveTo", "lineTo", "curveTo", "curveTo2", "curveTo3", "rectangle", "stroke", "closeStroke", "constructPath",
    "fill", "eoFill", "closeFill", "closeEOFill", "fillStroke", "eoFillStroke", "closeFillStroke", "closeEOFillStroke",
  ];
  const known = new Set<number>(names.map((name) => ops?.[name]).filter((value): value is number => typeof value === "number"));
  [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 91].forEach((value) => known.add(value));
  return operatorList.fnArray.reduce((count, fn) => count + (known.has(fn) ? 1 : 0), 0) >= 4;
}

interface PdfTextRun {
  str: string;
  hasEOL: boolean;
  transform: number[];
  width: number;
  height: number;
}

function numberArray(value: unknown): number[] {
  return Array.isArray(value) && value.every(finiteNumber) ? value : [];
}

function textItems(content: TextContent): PdfTextRun[] {
  const items: PdfTextRun[] = [];
  for (const item of content.items) {
    if (!isRecord(item)) continue;
    const str = getRecordProperty(item, "str");
    if (typeof str !== "string") continue;
    const hasEOL = getRecordProperty(item, "hasEOL") === true;
    const width = getRecordProperty(item, "width");
    const height = getRecordProperty(item, "height");
    items.push({
      str,
      hasEOL,
      transform: numberArray(getRecordProperty(item, "transform")),
      width: finiteNumber(width) ? width : 0,
      height: finiteNumber(height) ? height : 0,
    });
  }
  return items;
}

function textRunRect(page: PDFPageProxy, item: PdfTextRun): PdfRect[] {
  if (item.transform.length < 6 || item.width <= 0 || item.height <= 0) return [];
  const [a, b, c, d, e, f] = item.transform;
  if (![a, b, c, d, e, f].every(finiteNumber)) return [];
  const corners = [[0, 0], [item.width, 0], [0, item.height], [item.width, item.height]]
    .map(([x, y]) => [e + a * x + c * y, f + b * x + d * y]);
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const viewport = page.getViewport({ scale: 1 });
  const converted: unknown[] = viewport.convertToViewportRectangle([minX, minY, maxX, maxY]);
  if (converted.length < 4 || !converted.slice(0, 4).every(finiteNumber)) return [];
  const first = converted[0];
  const second = converted[1];
  const third = converted[2];
  const fourth = converted[3];
  if (!finiteNumber(first) || !finiteNumber(second) || !finiteNumber(third) || !finiteNumber(fourth)) return [];
  const left = Math.max(0, Math.min(first, third));
  const right = Math.min(viewport.width, Math.max(first, third));
  const top = Math.max(0, Math.min(second, fourth));
  const bottom = Math.min(viewport.height, Math.max(second, fourth));
  if (right <= left || bottom <= top || viewport.width <= 0 || viewport.height <= 0) return [];
  return [{ x: left / viewport.width, y: top / viewport.height, width: (right - left) / viewport.width, height: (bottom - top) / viewport.height }];
}

interface PdfPageWork {
  snapshot: PageExtractionSnapshot;
  section: SectionExtractionSnapshot;
  structure: ExtractionSectionStructure;
  segments: ExtractionSegment[];
  chunks: Chunk[];
  issues: ExtractionIssue[];
}

interface PdfSectionDescriptor {
  structure: ExtractionSectionStructure;
  level: number;
  startPage: number | null;
  pageNumbers: number[];
}

interface PdfSectionPlan {
  hasOutline: boolean;
  descriptors: PdfSectionDescriptor[];
  fallbackByPage: Map<number, PdfSectionDescriptor>;
  sectionByPage: Map<number, PdfSectionDescriptor>;
  allStructures: ExtractionSectionStructure[];
}

interface PdfOutlineRecord {
  title: string;
  level: number;
  page: number | null;
  headingPath: string[];
}

async function outlineDestinationPage(pdf: PDFDocumentProxy, dest: string | Array<unknown> | null): Promise<number | null> {
  let resolved: Array<unknown> | null = null;
  if (typeof dest === "string") {
    resolved = await pdf.getDestination(dest);
  } else if (Array.isArray(dest)) {
    resolved = dest;
  }
  if (!resolved || resolved.length === 0) return null;
  const first = resolved[0];
  if (typeof first === "number" && Number.isInteger(first) && first >= 0) return first + 1;
  if (!isPdfRef(first)) return null;
  try {
    return (await pdf.getPageIndex(first)) + 1;
  } catch {
    return null;
  }
}

async function buildPdfSectionPlan(pdf: PDFDocumentProxy, documentId: string): Promise<PdfSectionPlan> {
  const fallbackByPage = new Map<number, PdfSectionDescriptor>();
  for (let page = 1; page <= pdf.numPages; page += 1) {
    const structure: ExtractionSectionStructure = {
      id: `pdf-page-${page}`,
      heading: `PDF 第 ${page} 页`,
      headingPath: [`PDF 第 ${page} 页`],
      pageNumbers: [page],
    };
    fallbackByPage.set(page, { structure, level: 0, startPage: page, pageNumbers: [page] });
  }
  let outline: Awaited<ReturnType<PDFDocumentProxy["getOutline"]>> = [];
  try {
    outline = await pdf.getOutline() ?? [];
  } catch {
    outline = [];
  }
  if (outline.length === 0) {
    return { hasOutline: false, descriptors: [], fallbackByPage, sectionByPage: new Map(fallbackByPage), allStructures: [] };
  }
  const records: PdfOutlineRecord[] = [];
  const visit = async (nodes: typeof outline, parentPath: string[], level: number): Promise<void> => {
    for (const node of nodes) {
      const title = node.title.trim();
      if (!title) {
        await visit(node.items, parentPath, level);
        continue;
      }
      const headingPath = [...parentPath, title];
      const page = await outlineDestinationPage(pdf, node.dest);
      records.push({ title, level, page, headingPath });
      await visit(node.items, headingPath, level + 1);
    }
  };
  await visit(outline, [], 0);
  if (records.length === 0) return { hasOutline: false, descriptors: [], fallbackByPage, sectionByPage: new Map(fallbackByPage), allStructures: [] };
  // Some outline nodes only contain a named child destination. Use the first
  // resolved descendant page as the parent's start when available.
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].page !== null) continue;
    const descendant = records.slice(index + 1).find((candidate) => candidate.headingPath.slice(0, records[index].headingPath.length).join("\u001f") === records[index].headingPath.join("\u001f") && candidate.page !== null);
    if (descendant) records[index].page = descendant.page;
  }
  const descriptors: PdfSectionDescriptor[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const nextSibling = records.slice(index + 1).find((candidate) => candidate.page !== null && candidate.level <= record.level);
    const startPage = record.page;
    const endPage = nextSibling?.page === null || nextSibling?.page === undefined
      ? pdf.numPages
      : Math.max(startPage ?? 1, nextSibling.page - 1);
    const pageNumbers = startPage === null ? [] : Array.from({ length: Math.max(0, endPage - startPage + 1) }, (_, offset) => startPage + offset).filter((page) => page >= 1 && page <= pdf.numPages);
    const id = await stableId("pdf-section", `${documentId}|${record.headingPath.join("\u001f")}|${startPage ?? ""}`);
    // 🔴 native 对单个 section 的 pageNumbers 限制 1000 条。一章覆盖上千页时
    // 必须按页切片拆成多个节，否则整批 upsert 都会被拒收。
    const pageChunks = pageNumbers.length > MAX_PAGES_PER_SECTION
      ? Array.from({ length: Math.ceil(pageNumbers.length / MAX_PAGES_PER_SECTION) }, (_, chunk) =>
        pageNumbers.slice(chunk * MAX_PAGES_PER_SECTION, (chunk + 1) * MAX_PAGES_PER_SECTION))
      : [pageNumbers];
    pageChunks.forEach((chunkPages, chunkIndex) => {
      descriptors.push({
        structure: {
          id: pageChunks.length > 1 ? `${id}-${chunkIndex + 1}` : id,
          heading: record.title,
          headingPath: record.headingPath,
          pageNumbers: chunkPages,
        },
        level: record.level,
        startPage: chunkPages[0] ?? startPage,
        pageNumbers: chunkPages,
      });
    });
  }
  const sectionByPage = new Map(fallbackByPage);
  for (const descriptor of descriptors) {
    for (const page of descriptor.pageNumbers) {
      const current = sectionByPage.get(page);
      if (!current || descriptor.level >= current.level) sectionByPage.set(page, descriptor);
    }
  }
  return {
    hasOutline: true,
    descriptors,
    fallbackByPage,
    sectionByPage,
    allStructures: descriptors.map((descriptor) => descriptor.structure),
  };
}

function sectionForPdfPage(plan: PdfSectionPlan, page: number): PdfSectionDescriptor {
  const mapped = plan.sectionByPage.get(page);
  if (mapped) return mapped;
  const fallback = plan.fallbackByPage.get(page);
  if (!fallback) throw new Error(`PDF 页面编号无效：${page}`);
  return fallback;
}

/**
 * 🔴 segment 引用的节必须出现在同一次 upsert 里。首个 upsert 会带上全部大纲
 * 节以便一次建表，但当前页可能落在大纲覆盖之外（回退成 pdf-page-N），
 * 所以必须把当前页的节一起带上；节太多时只带当前页的节，保证引用闭合。
 */
function structuresForUpsert(plan: PdfSectionPlan, descriptor: PdfSectionDescriptor, includeAll: boolean): ExtractionSectionStructure[] {
  if (!includeAll || !plan.hasOutline) return [descriptor.structure];
  const structures = plan.allStructures.filter((structure) => structure.id !== descriptor.structure.id);
  structures.push(descriptor.structure);
  return structures.length <= MAX_UPSERT_SECTIONS ? structures : [descriptor.structure];
}

async function extractPdfPage(
  page: PDFPageProxy,
  pageNumber: number,
  documentId: string,
  documentHash: string,
  sectionDescriptor: PdfSectionDescriptor,
  pdfjs: PdfJsAdapter,
  transport: ExtractionTransport,
  signal: AbortSignal,
): Promise<PdfPageWork> {
  assertNotAborted(signal);
  const issues: ExtractionIssue[] = [];
  // Keep the same normalization defaults as PdfViewer's TextLayer so the
  // concatenated item strings share one UTF-16 selection coordinate space.
  const content = await page.getTextContent({ includeMarkedContent: true });
  const items = textItems(content);
  const nativeText = items.map((item) => item.str).join("");
  let hasImages = false;
  if (nativeText.trim() && typeof page.getOperatorList === "function") {
    try {
      const operatorList = await page.getOperatorList();
      hasImages = hasPdfImageOperators(operatorList, pdfjs.OPS);
      if (hasComplexVectorLayout(operatorList, pdfjs.OPS)) {
        issues.push({ kind: "layout", page: pageNumber, detail: "页面包含复杂图形，图表数值或视觉版面未完整解析", retryable: false });
      }
    } catch (error) {
      issues.push({ kind: "layout", page: pageNumber, detail: `无法判断页面中的图片区域：${String(error)}`, retryable: true });
    }
  }

  let ocr: PdfOcrResult | null = null;
  const needsOcr = !nativeText.trim() || hasImages;
  if (needsOcr) {
    try {
      ocr = await transport.readOcrCache?.(documentHash, pageNumber) ?? null;
    } catch (cacheError) {
      if (cacheError instanceof ExtractionAbortedError) throw cacheError;
      console.warn(`第 ${pageNumber} 页 OCR 缓存读取失败，将重新识别：${String(cacheError)}`);
    }
    try {
      if (!ocr) {
        const render = transport.renderPdfPage ?? renderPdfPageToBase64;
        const imageBase64 = await render(page, signal);
        assertNotAborted(signal);
        const recognized = parsePdfOcrResult(await transport.recognizePdfPage(imageBase64));
        if (!recognized) throw new Error("OCR 返回结果格式无效");
        ocr = recognized;
        try {
          await transport.writeOcrCache?.(documentHash, pageNumber, recognized);
        } catch (cacheError) {
          // 🔴 OCR 文字已经拿到了，缓存写失败只是缓存问题。把它记下来就够了，
          // 不能因此给页面追加 ocrUnavailable：那样状态与正文互相矛盾，
          // 并且会让 native 一直把这一页判成缺口。
          console.warn(`第 ${pageNumber} 页 OCR 缓存写入失败：${String(cacheError)}`);
        }
      }
    } catch (error) {
      if (error instanceof ExtractionAbortedError) throw error;
      issues.push({ kind: "ocrUnavailable", page: pageNumber, detail: String(error), retryable: true });
    }
  }

  const nativeSegments: ExtractionSegment[] = [];
  let nativeOffset = 0;
  for (const item of items) {
    const end = nativeOffset + item.str.length;
    if (item.str.length > 0) {
      const aligned = alignRange(nativeText, nativeOffset, end);
      // 运行边界落在代理对中间时，对齐后这一段会被相邻段吸收，此时不能留下空段落。
      if (aligned.end > aligned.start) {
        nativeSegments.push(await createSegment(nativeText, { start: aligned.start, end: aligned.end }, pageNumber, sectionDescriptor.structure.id, "text", textRunRect(page, item)));
      }
    }
    nativeOffset = end;
  }

  let merged: MergedPdfText = { text: nativeText, source: nativeText ? "text" : "unavailable", spans: nativeText ? [{ start: 0, end: nativeText.length, source: "text" }] : [], ocrLines: [] };
  if (ocr) {
    const average = ocr.lines.length === 0 ? 0 : ocr.lines.reduce((sum, line) => sum + line.confidence, 0) / ocr.lines.length;
    if (ocr.lines.length > 0 && average < 0.75) {
      issues.push({ kind: "lowConfidence", page: pageNumber, detail: `OCR 平均置信度 ${(average * 100).toFixed(1)}%，关键文字需对照页面核验`, retryable: false });
    }
    merged = mergePdfTextAndOcr(nativeText, ocr);
  }

  const renderedText = merged.text;
  const segments = [...nativeSegments];
  let ocrOffset = nativeText.length;
  for (const line of merged.ocrLines) {
    const end = ocrOffset + line.text.length;
    const aligned = alignRange(renderedText, ocrOffset, end);
    if (aligned.end > aligned.start) {
      segments.push(await createSegment(renderedText, { start: aligned.start, end: aligned.end }, pageNumber, sectionDescriptor.structure.id, "ocr", [line.rect]));
    }
    ocrOffset = end;
  }

  const textSource: ExtractionTextSource = merged.source;
  if (!renderedText && issues.length === 0) {
    issues.push({ kind: "layout", page: pageNumber, detail: "页面没有可提取的文字，且未得到可用 OCR 行", retryable: true });
  }
  const status = statusFromIssues(issues);
  const sectionId = sectionDescriptor.structure.id;
  const structure = sectionDescriptor.structure;
  const section: SectionExtractionSnapshot = {
    ...structure,
    extractionVersion: EXTRACTION_VERSION,
    status,
    renderedText,
    renderedTextUtf16Length: renderedText.length,
    range: { start: 0, end: renderedText.length },
  };
  const chunks: Chunk[] = [];
  for (const segment of segments) {
    for (const range of splitRange(renderedText, segment.locator.start, segment.locator.end, DEFAULT_CHUNK_LENGTH)) {
      chunks.push(await createChunk(renderedText, range, documentId, documentHash, pageNumber, sectionId));
    }
  }
  const snapshot: PageExtractionSnapshot = {
    page: pageNumber,
    extractionVersion: EXTRACTION_VERSION,
    status,
    textSource,
    renderedText,
    renderedTextUtf16Length: renderedText.length,
    segments,
  };
  return { snapshot, section, structure, segments, chunks, issues };
}

function makeUpsert(
  documentId: string,
  documentHash: string,
  segments: ExtractionSegment[],
  sections: ExtractionSectionStructure[],
  processedPages: number,
  totalPages: number | null,
  issues: ExtractionIssue[],
  complete: boolean,
): ExtractionUpsert {
  return {
    contractVersion: 1,
    documentId,
    documentHash,
    extractionVersion: EXTRACTION_VERSION,
    segments,
    sections,
    processedPages,
    totalPages,
    issues,
    complete,
  };
}

function progress(
  path: string,
  documentId: string,
  hash: string,
  format: DocumentFormat,
  kind: ExtractionProgressKind,
  processedPages: number,
  totalPages: number | null,
  currentPage: number | null,
  issueCount: number,
): ExtractionProgress {
  return {
    path,
    documentId,
    documentHash: hash,
    extractionVersion: EXTRACTION_VERSION,
    format,
    kind,
    processedPages,
    totalPages,
    currentPage,
    issueCount,
  };
}

async function emitUpsert(
  upsert: ExtractionUpsert,
  options: ExtractDocumentOptions,
  output: ExtractionUpsert[],
): Promise<void> {
  if (options.collectResult !== false) output.push(upsert);
  await options.onUpsert?.(upsert);
}

async function extractTextLike(
  path: string,
  format: "markdown" | "text",
  text: string,
  documentId: string,
  hash: string,
  options: ExtractDocumentOptions,
): Promise<ExtractionResult> {
  assertNotAborted(options.signal);
  const outputUpserts: ExtractionUpsert[] = [];
  const pages: PageExtractionSnapshot[] = [];
  const allSegments: ExtractionSegment[] = [];
  const sections: SectionExtractionSnapshot[] = [];
  const chunks: Chunk[] = [];
  const structures: ExtractionSectionStructure[] = [];
  const issues: ExtractionIssue[] = [];
  let renderedText = text;
  let ranges: RangeWithSection[] = [];
  let sectionBuilds: SectionBuild[] = [];

  if (format === "text") {
    const sectionId = "text-document";
    const paragraphs = paragraphRanges(text);
    ranges = paragraphs.map((range) => ({ ...range, sectionId, text: text.slice(range.start, range.end) }));
    sectionBuilds = [{ id: sectionId, heading: "全文", headingPath: ["全文"], start: 0, end: text.length, pageNumbers: [] }];
  } else {
    if (typeof globalThis.document === "undefined") throw new Error("Markdown 提取需要可创建 detached DOM 的运行环境");
    const detached = globalThis.document.implementation.createHTMLDocument("knowledge-extraction");
    const html = marked.parse(text, { async: false, gfm: true, breaks: true });
    const safeHtml = sanitizeMarkdownHtml(html);
    detached.body.innerHTML = safeHtml;
    renderedText = detached.body.textContent ?? "";
    const blocks: MarkdownBlock[] = [];
    const blockElements = topLevelBlocks(detached.body);
    for (const element of blockElements) {
      const range = textRangeForElement(detached.body, element);
      const blockText = renderedText.slice(range.start, range.end);
      if (!blockText.trim()) continue;
      blocks.push({ tag: element.tagName, text: blockText, start: range.start, end: range.end, level: headingLevel(element.tagName) });
    }
    // 🔴 按层级下标往数组里赋值会在跳级或首个标题不是 H1 时留下空洞，
    // headingStack.slice(...) 于是带出 undefined，JSON.stringify 变成
    // [null, null, "x"]，native 的 heading_path: Vec<String> 整篇拒收。
    // 用 level → heading 的映射保存祖先，headingPath 只含真实存在的标题。
    const headingStack = new Map<number, string>();
    let headingIndex = 0;
    let needsDocumentSection = false;
    for (const block of blocks) {
      if (block.level !== null) {
        for (const level of [...headingStack.keys()]) {
          if (level >= block.level) headingStack.delete(level);
        }
        headingStack.set(block.level, block.text);
        const headingPath = [...headingStack.entries()].sort(([left], [right]) => left - right).map(([, heading]) => heading);
        const id = `markdown-section-${headingIndex}`;
        sectionBuilds.push({ id, heading: block.text, headingPath, start: block.start, end: renderedText.length, pageNumbers: [] });
        ranges.push({ start: block.start, end: block.end, sectionId: id, text: block.text });
        headingIndex += 1;
      } else {
        const section = sectionBuilds[sectionBuilds.length - 1];
        if (!section) needsDocumentSection = true;
        const sectionId = section?.id ?? "markdown-document";
        ranges.push({ start: block.start, end: block.end, sectionId, text: block.text });
      }
    }
    // 🔴 首个标题之前的前言块被分到 markdown-document，但这个节只在全文
    // 没有标题时才建；有标题又有前言时，segment 引用的节不在本次 upsert 里，
    // native 会因引用未知 section 拒收整篇。所以有前言就补建这一节。
    if (needsDocumentSection) {
      sectionBuilds.unshift({
        id: "markdown-document",
        heading: "前言",
        headingPath: ["前言"],
        start: 0,
        end: sectionBuilds[0]?.start ?? renderedText.length,
        pageNumbers: [],
      });
    } else if (sectionBuilds.length === 0) {
      sectionBuilds.push({ id: "markdown-document", heading: "全文", headingPath: ["全文"], start: 0, end: renderedText.length, pageNumbers: [] });
    }
    for (let index = 0; index < sectionBuilds.length; index += 1) {
      const current = sectionBuilds[index];
      const nextSibling = sectionBuilds.slice(index + 1).find((candidate) => candidate.headingPath.length <= current.headingPath.length);
      current.end = nextSibling?.start ?? renderedText.length;
    }
  }

  ranges = continuousTextRanges(renderedText, ranges, format === "text" ? "text-document" : "markdown-document");

  for (const sectionBuild of sectionBuilds) {
    const sectionText = renderedText.slice(sectionBuild.start, sectionBuild.end);
    const sectionStatus: ExtractionStatus = { kind: "ready" };
    sections.push({
      id: sectionBuild.id,
      heading: sectionBuild.heading,
      headingPath: sectionBuild.headingPath,
      pageNumbers: sectionBuild.pageNumbers,
      extractionVersion: EXTRACTION_VERSION,
      status: sectionStatus,
      renderedText: sectionText,
      renderedTextUtf16Length: sectionText.length,
      range: { start: sectionBuild.start, end: sectionBuild.end },
    });
    structures.push({ id: sectionBuild.id, heading: sectionBuild.heading, headingPath: sectionBuild.headingPath, pageNumbers: sectionBuild.pageNumbers });
  }

  // 与 native 的 MAX_SEGMENTS_PER_UPSERT 对齐：一次 upsert 超限会整篇
  // 被拒，用户只会看到“索引失败”。超限时明确截断并标 partial，比整篇
  // 不可检索好。超长单段也要先切开，否则一段就能撞上 8MB 上限。
  const MAX_INDEX_SEGMENTS = 20_000;
  const MAX_SEGMENT_CHARS = 32_000;
  let truncated = false;
  outer: for (const range of ranges) {
    assertNotAborted(options.signal);
    assertNotPaused(options.shouldPause);
    for (const segmentRange of splitRange(renderedText, range.start, range.end, MAX_SEGMENT_CHARS)) {
      if (allSegments.length >= MAX_INDEX_SEGMENTS) { truncated = true; break outer; }
      const segment = await createSegment(renderedText, segmentRange, null, range.sectionId, "text", []);
      allSegments.push(segment);
      for (const chunkRange of splitRange(renderedText, segmentRange.start, segmentRange.end, DEFAULT_CHUNK_LENGTH)) {
        if (chunks.length >= MAX_INDEX_SEGMENTS) { truncated = true; break outer; }
        chunks.push(await createChunk(renderedText, chunkRange, documentId, hash, null, range.sectionId));
      }
    }
  }
  if (truncated) {
    issues.push({
      kind: "truncated",
      page: null,
      detail: `文档段落/分块超过 ${MAX_INDEX_SEGMENTS} 条，仅索引前 ${MAX_INDEX_SEGMENTS} 条；其余内容未进入知识库检索`,
      retryable: false,
    });
  }

  const upsert = makeUpsert(documentId, hash, allSegments, structures, 1, null, issues, true);
  await emitUpsert(upsert, options, outputUpserts);
  options.onProgress?.(progress(path, documentId, hash, format, "completed", 1, null, null, 0));
  const documentSnapshot = emptyDocument(path, format, hash, { kind: "ready" });
  documentSnapshot.id = documentId;
  documentSnapshot.sourceKind = options.existing?.sourceKind ?? "unlabeled";
  documentSnapshot.pages = pages;
  documentSnapshot.sections = sections;
  documentSnapshot.chunks = chunks;
  if (options.collectResult === false) {
    documentSnapshot.sections = [];
    documentSnapshot.chunks = [];
  }
  return { document: documentSnapshot, upserts: outputUpserts };
}

interface PdfExtractionInput {
  bytes?: Uint8Array;
  source?: PdfSource;
  session?: PdfSessionLease;
  pdfjs?: PdfJsAdapter;
}

async function extractPdf(
  path: string,
  input: PdfExtractionInput,
  documentId: string,
  hash: string,
  options: ExtractDocumentOptions,
): Promise<ExtractionResult> {
  const pdfjs = input.pdfjs ?? options.pdfjs ?? await loadPdfJs();
  const transport = getTransport(options.transport);
  const outputUpserts: ExtractionUpsert[] = [];
  const existing = options.existing && options.existing.hash === hash && options.existing.extractionVersion === EXTRACTION_VERSION ? options.existing : null;
  const existingPages = existing?.pages ?? [];
  const readyPages = new Map(existingPages.filter(isReadyPage).map((page) => [page.page, page]));
  const pages: PageExtractionSnapshot[] = options.collectResult === false ? [] : [...readyPages.values()].sort((a, b) => a.page - b.page);
  const sections: SectionExtractionSnapshot[] = options.collectResult === false ? [] : [...(existing?.sections ?? [])];
  const chunks: Chunk[] = options.collectResult === false ? [] : [...(existing?.chunks ?? [])];
  // 🔴 续跑先带上已落库的页级问题：native 按本次 upsert 的 issues 重算全部页
  // 状态，没被本轮覆盖的页就靠这些历史问题保持 partial，而不是被写成 ready。
  const allIssues: ExtractionIssue[] = [...(options.resumeIssues ?? [])];
  const dropPageIssues = (page: number): void => {
    for (let index = allIssues.length - 1; index >= 0; index -= 1) {
      if (allIssues[index].page === page) allIssues.splice(index, 1);
    }
  };
  let loadingTask: ReturnType<PdfJsAdapter["getDocument"]> | null = null;
  let pdf: PDFDocumentProxy | null = input.session?.pdf ?? null;
  let removeSourceError: (() => void) | null = null;
  let sourceError: Error | null = null;
  let rejectSourceError: ((error: Error) => void) | null = null;
  const sourceErrorPromise = new Promise<never>((_, reject) => {
    rejectSourceError = reject;
  });
  const activeSource = input.source ?? input.session?.source;
  if (activeSource) {
    removeSourceError = activeSource.onError((error) => {
      sourceError ??= error;
      rejectSourceError?.(error);
      if (!input.session) loadingTask?.destroy().catch(() => undefined);
    });
  }
  let processedPages = readyPages.size;
  let attemptedPages = readyPages.size;
  options.onProgress?.(progress(path, documentId, hash, "pdf", "started", processedPages, null, null, 0));
  try {
    assertNotAborted(options.signal);
    let standardFontDataUrl: string | undefined;
    if (typeof window !== "undefined") {
      try {
        standardFontDataUrl = new URL("pdfjs/standard_fonts/", new URL("/", window.location.href)).href;
      } catch {
        standardFontDataUrl = undefined;
      }
    }
    if (!pdf) {
      const documentOptions: PdfJsDocumentOptions = input.source
        ? input.source.documentOptions()
        : { data: input.bytes };
      loadingTask = pdfjs.getDocument({ ...documentOptions, disableWorker: true, standardFontDataUrl });
      let passwordError: Error | null = null;
      loadingTask.onPassword = () => {
        passwordError ??= new Error("此 PDF 需要密码，请先在阅读器中输入密码解锁后再提取。提取不会代替解锁，也不会上传文件。");
        loadingTask!.onPassword = () => {};
        loadingTask?.destroy().catch(() => undefined);
      };
      try {
        pdf = await Promise.race([loadingTask.promise, sourceErrorPromise]);
      } catch (cause) {
        throw passwordError ?? sourceError ?? input.source?.getError() ?? cause;
      }
    }
    if (!pdf) throw new Error("PDF 未返回文档对象");
    const totalPages = pdf.numPages;
    const sectionPlan = await buildPdfSectionPlan(pdf, documentId);
    let structuresSent = false;
    options.onProgress?.(progress(path, documentId, hash, "pdf", "started", processedPages, totalPages, null, 0));
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      assertNotAborted(options.signal);
      assertNotPaused(options.shouldPause);
      if (sourceError) throw sourceError;
      const previous = readyPages.get(pageNumber);
      if (previous) {
        continue;
      }
      const sectionDescriptor = sectionForPdfPage(sectionPlan, pageNumber);
      const firstUpsert = !structuresSent;
      const structuresForPageUpsert = structuresForUpsert(sectionPlan, sectionDescriptor, firstUpsert);
      structuresSent = true;
      let work: PdfPageWork | null = null;
      let pageIssues: ExtractionIssue[] = [];
      try {
        const page = await Promise.race([pdf.getPage(pageNumber), sourceErrorPromise]);
        try {
          work = await Promise.race([
            extractPdfPage(page, pageNumber, documentId, hash, sectionDescriptor, pdfjs, transport, options.signal ?? new AbortController().signal),
            sourceErrorPromise,
          ]);
        } finally {
          // A borrowed proxy may be rendering the same page in PdfViewer or
          // a thumbnail. Only clean pages owned by this extraction task.
          if (!input.session) page.cleanup();
        }
        pageIssues = work.issues;
      } catch (error) {
        if (error instanceof ExtractionAbortedError) throw error;
        pageIssues = [{ kind: "pageFailed", page: pageNumber, detail: String(error), retryable: true }];
        work = null;
      }
      if (sourceError) throw sourceError;
      attemptedPages += 1;
      processedPages += 1;
      // 本页重新提取过，历史问题就以本轮结果为准；没重新提取的页继续保留旧问题。
      dropPageIssues(pageNumber);
      allIssues.push(...pageIssues);
      if (work) {
        if (options.collectResult !== false) {
          pages.push(work.snapshot);
          sections.push(work.section);
          chunks.push(...work.chunks);
        }
        await emitUpsert(
          makeUpsert(documentId, hash, work.segments, structuresForPageUpsert, processedPages, totalPages, [...allIssues], processedPages === totalPages),
          options,
          outputUpserts,
        );
      } else {
        await emitUpsert(
          makeUpsert(documentId, hash, [], structuresForPageUpsert, processedPages, totalPages, [...allIssues], processedPages === totalPages),
          options,
          outputUpserts,
        );
      }
      options.onProgress?.(progress(path, documentId, hash, "pdf", "page", processedPages, totalPages, pageNumber, allIssues.length));
      assertNotAborted(options.signal);
      assertNotPaused(options.shouldPause);
    }
    const complete = attemptedPages === totalPages;
    if (complete && processedPages === totalPages && readyPages.size === totalPages) {
      // A fully ready snapshot can be reused without sending duplicate pages.
      options.onProgress?.(progress(path, documentId, hash, "pdf", "completed", processedPages, totalPages, null, allIssues.length));
    } else if (complete) {
      // If the last page was already persisted, make the completion explicit.
      await emitUpsert(makeUpsert(documentId, hash, [], [], processedPages, totalPages, [...allIssues], true), options, outputUpserts);
      options.onProgress?.(progress(path, documentId, hash, "pdf", "completed", processedPages, totalPages, null, allIssues.length));
    }
    if (options.collectResult !== false && sectionPlan.hasOutline) {
      const grouped = new Map<string, SectionExtractionSnapshot>();
      for (const snapshot of sections) {
        const current = grouped.get(snapshot.id);
        if (!current) {
          grouped.set(snapshot.id, { ...snapshot });
          continue;
        }
        const renderedText = current.renderedText + snapshot.renderedText;
        const status = current.status.kind === "ready" ? snapshot.status : current.status;
        grouped.set(snapshot.id, {
          ...current,
          status,
          renderedText,
          renderedTextUtf16Length: renderedText.length,
          range: { start: 0, end: renderedText.length },
        });
      }
      for (const descriptor of sectionPlan.descriptors) {
        if (grouped.has(descriptor.structure.id)) continue;
        grouped.set(descriptor.structure.id, {
          ...descriptor.structure,
          extractionVersion: EXTRACTION_VERSION,
          status: { kind: "pending" },
          renderedText: "",
          renderedTextUtf16Length: 0,
          range: { start: 0, end: 0 },
        });
      }
      sections.splice(0, sections.length, ...grouped.values());
    }
    const document = emptyDocument(path, "pdf", hash, documentStatusFromIssues(allIssues));
    document.id = documentId;
    document.sourceKind = existing?.sourceKind ?? "unlabeled";
    document.pages = pages.sort((a, b) => a.page - b.page);
    document.sections = sections;
    document.chunks = chunks;
    return { document, upserts: outputUpserts };
  } finally {
    removeSourceError?.();
    removeSourceError = null;
    if (input.session) {
      await input.session.release().catch(() => undefined);
    } else {
      if (pdf) await pdf.destroy().catch(() => {});
      else if (loadingTask) await loadingTask.destroy().catch(() => {});
      await input.source?.release().catch(() => undefined);
    }
  }
}

async function loadPdfJs(): Promise<PdfJsAdapter> {
  const module = await import("pdfjs-dist");
  return {
    getDocument: (options) => module.getDocument(options),
    PDFDataRangeTransport: module.PDFDataRangeTransport,
    OPS: module.OPS,
  };
}

async function readBinaryBytes(transport: ExtractionTransport, path: string): Promise<Uint8Array> {
  // 🔴 base64 字符串只活在这个函数里：解码完就能被回收，否则整段提取期间
  // 都要为整文件多留 1.33 倍的字符串副本。
  const binary = await transport.readBinaryFile(path);
  return decodeBase64(binary.base64);
}

export async function extractDocument(path: string, options: ExtractDocumentOptions = {}): Promise<ExtractionResult> {
  const transport = getTransport(options.transport);
  const format = detectDocumentFormat(path);
  const documentId = options.documentId ?? await documentIdForPath(path);
  if (format === "markdown" || format === "text") {
    const read = await transport.readTextFile(path);
    const hash = options.documentHash ?? await sha256Hex(read.text);
    options.onProgress?.(progress(path, documentId, hash, format, "started", 0, null, null, 0));
    return extractTextLike(path, format, read.text, documentId, hash, options);
  }
  if (format === "unsupported") {
    const bytes = await readBinaryBytes(transport, path);
    const hash = options.documentHash ?? await sha256Hex(bytes);
    const document = emptyDocument(path, format, hash, { kind: "unsupported", reason: "format" });
    document.id = documentId;
    document.sourceKind = options.existing?.sourceKind ?? "unlabeled";
    options.onProgress?.(progress(path, documentId, hash, format, "completed", 0, null, null, 1));
    return { document, upserts: [] };
  }

  // Explicit pdf.js adapters are the stable in-memory fixture path. The
  // native app has no adapter, so it uses the range reader by default. Keep
  // custom legacy transports isolated so existing fixture adapters do not
  // need to know about the native reader contract.
  let readerApi = transport.readerApi;
  let openSource: typeof import("./pdfSource").openPdfSource | null = null;
  let borrowSession: typeof import("./pdfSessions").borrowPdfSession | null = null;
  if (!options.pdfjs && (readerApi || options.transport === undefined)) {
    const sourceModule = await import("./pdfSource");
    const sessionsModule = await import("./pdfSessions");
    readerApi ??= sourceModule.getPdfReaderApi();
    openSource = sourceModule.openPdfSource;
    borrowSession = sessionsModule.borrowPdfSession;
  }
  if (options.pdfjs || !readerApi || !openSource || !borrowSession) {
    const bytes = await readBinaryBytes(transport, path);
    const hash = options.documentHash ?? await sha256Hex(bytes);
    return extractPdf(path, { bytes, pdfjs: options.pdfjs }, documentId, hash, options);
  }

  const realPath = options.sourcePath ?? path;
  const pdfjs = await loadPdfJs();
  const borrowed = borrowSession({ realPath, hash: options.documentHash });
  if (borrowed) {
    return extractPdf(path, { session: borrowed, pdfjs }, documentId, borrowed.hash, options);
  }

  const source = await openSource(realPath, { api: readerApi, pdfjs });
  try {
    const hash = await source.hash();
    if (options.documentHash && options.documentHash !== hash) {
      throw new Error("PDF 文件在阅读器打开后发生变化，请重新打开并重试提取。");
    }
    return await extractPdf(path, { source, pdfjs }, documentId, hash, options);
  } catch (error) {
    await source.release().catch(() => undefined);
    throw error;
  }
}

export function isAbortLike(error: unknown): boolean {
  return error instanceof ExtractionAbortedError
    || (isRecord(error) && getRecordProperty(error, "name") === "AbortError");
}

export function isPauseLike(error: unknown): boolean {
  return error instanceof ExtractionPausedError;
}
