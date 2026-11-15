import { api } from "./api";
import type { PdfAnchor, PdfRect } from "./pdfTypes";

/**
 * An annotation is anchored to the rendered text of a document. `start` and
 * `end` are UTF-16 offsets in the rendered textContent; `prefix` and `suffix`
 * make an annotation recoverable after an edit without guessing when the same
 * quote appears more than once.
 */
export interface Annotation {
  id: string;
  path: string;
  quote: string;
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  note: string;
  isCard: boolean;
  color: string;
  /** Optional physical PDF anchor; omitted for Markdown and legacy records. */
  pdf?: PdfAnchor;
  createdAt: number;
  updatedAt: number;
}

export interface AnnotationDocument {
  version: 1;
  annotations: Annotation[];
}

export type AnnotationPatch = Partial<Pick<
  Annotation,
  "path" | "quote" | "start" | "end" | "prefix" | "suffix" | "note" | "isCard" | "color" | "pdf"
>>;

export interface NewAnnotation {
  path: string;
  quote: string;
  start: number;
  end: number;
  prefix?: string;
  suffix?: string;
  note?: string;
  isCard?: boolean;
  color?: string;
  pdf?: PdfAnchor;
}

export const ANNOTATIONS_FILE = "annotations.json";
export const ANNOTATION_TRASH_FILE = "annotations-trash.json";
const FORMAT_VERSION = 1 as const;
const TRASH_FORMAT_VERSION = 1 as const;
const MAX_TRASH_ENTRIES = 500;
export type AnnotationListener = (document: AnnotationDocument) => void;
const annotationListeners = new Set<AnnotationListener>();

/** Thrown when the persisted file is malformed. Mutations refuse to overwrite it. */
export class AnnotationStorageError extends Error {
  readonly code = "invalid-annotations";

  constructor(message: string) {
    super(message);
    this.name = "AnnotationStorageError";
  }
}

const EMPTY_DOCUMENT: AnnotationDocument = { version: FORMAT_VERSION, annotations: [] };

export interface AnnotationTrashEntry {
  deletedAt: number;
  annotation: Annotation;
}

interface AnnotationTrashDocument {
  version: typeof TRASH_FORMAT_VERSION;
  entries: AnnotationTrashEntry[];
}

const EMPTY_TRASH: AnnotationTrashDocument = { version: TRASH_FORMAT_VERSION, entries: [] };

/**
 * Subscribe to successful annotation writes. Listeners are best-effort UI
 * notifications: an exception in one listener must never turn a completed
 * persistence operation into a rejected mutation.
 */
export function subscribeAnnotations(listener: AnnotationListener): () => void {
  annotationListeners.add(listener);
  return () => { annotationListeners.delete(listener); };
}

function notifyAnnotations(document: AnnotationDocument): void {
  const snapshot: AnnotationDocument = {
    version: FORMAT_VERSION,
    annotations: document.annotations.map(cloneAnnotation),
  };
  for (const listener of annotationListeners) {
    try {
      listener(snapshot);
    } catch {
      // Subscribers are presentation code; persistence has already succeeded.
    }
  }
}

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
  if (!isRecord(value)) throw new AnnotationStorageError(`${label} 必须是对象`);
  if (!["x", "y", "width", "height"].every((field) => isFiniteNumber(value[field]))) {
    throw new AnnotationStorageError(`${label} 坐标必须是有限数字`);
  }
  const x = value.x as number;
  const y = value.y as number;
  const width = value.width as number;
  const height = value.height as number;
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) {
    throw new AnnotationStorageError(`${label} 坐标范围无效`);
  }
}

function assertPdfAnchor(value: unknown, label: string): asserts value is PdfAnchor {
  if (!isRecord(value)) throw new AnnotationStorageError(`${label} 必须是对象`);
  if (!isFiniteInteger(value.page) || value.page <= 0) {
    throw new AnnotationStorageError(`${label}.page 必须是正整数`);
  }
  if (typeof value.documentHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(value.documentHash)) {
    throw new AnnotationStorageError(`${label}.documentHash 必须是 64 位十六进制 SHA-256`);
  }
  if (value.textSource !== "text" && value.textSource !== "ocr") {
    throw new AnnotationStorageError(`${label}.textSource 只能是 text 或 ocr`);
  }
  if (!Array.isArray(value.rects) || value.rects.length < 1 || value.rects.length > 500) {
    throw new AnnotationStorageError(`${label}.rects 数量必须在 1..500 之间`);
  }
  value.rects.forEach((rect, index) => assertPdfRect(rect, `${label}.rects[${index}]`));
}

function cloneAnnotation(annotation: Annotation): Annotation {
  return { ...annotation, pdf: clonePdfAnchor(annotation.pdf) };
}

function assertAnnotation(value: unknown, index: number): asserts value is Annotation {
  if (!isRecord(value)) throw new AnnotationStorageError(`annotations[${index}] 不是对象`);
  const stringFields = ["id", "path", "quote", "prefix", "suffix", "note", "color"] as const;
  for (const field of stringFields) {
    if (typeof value[field] !== "string") {
      throw new AnnotationStorageError(`annotations[${index}].${field} 类型错误`);
    }
  }
  if (!isFiniteInteger(value.start) || !isFiniteInteger(value.end) || value.start < 0 || value.end <= value.start) {
    throw new AnnotationStorageError(`annotations[${index}] 范围无效`);
  }
  if (typeof value.isCard !== "boolean") {
    throw new AnnotationStorageError(`annotations[${index}].isCard 类型错误`);
  }
  if (!isFiniteInteger(value.createdAt) || !isFiniteInteger(value.updatedAt) || value.createdAt <= 0 || value.updatedAt <= 0) {
    throw new AnnotationStorageError(`annotations[${index}] 时间戳无效`);
  }
  const id = value.id as string;
  const path = value.path as string;
  const quote = value.quote as string;
  const color = value.color as string;
  if (id.length === 0 || path.length === 0 || quote.length === 0 || color.length === 0) {
    throw new AnnotationStorageError(`annotations[${index}] 缺少必要内容`);
  }
  if (value.pdf !== undefined) assertPdfAnchor(value.pdf, `annotations[${index}].pdf`);
}

function parseDocument(content: string | null | undefined): AnnotationDocument {
  if (content === null || content === undefined || content.trim() === "") return { ...EMPTY_DOCUMENT, annotations: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    throw new AnnotationStorageError("annotations.json 不是有效 JSON");
  }
  if (!isRecord(parsed) || parsed.version !== FORMAT_VERSION || !Array.isArray(parsed.annotations)) {
    throw new AnnotationStorageError("annotations.json 格式版本不受支持");
  }

  const ids = new Set<string>();
  const annotations = parsed.annotations.map((item, index) => {
    assertAnnotation(item, index);
    if (ids.has(item.id)) throw new AnnotationStorageError(`annotations[${index}] id 重复`);
    ids.add(item.id);
    return item;
  });
  return { version: FORMAT_VERSION, annotations };
}

function parseTrashDocument(content: string | null | undefined): AnnotationTrashDocument {
  if (content === null || content === undefined || content.trim() === "") {
    return { ...EMPTY_TRASH, entries: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    throw new AnnotationStorageError(`${ANNOTATION_TRASH_FILE} 不是有效 JSON`);
  }
  if (!isRecord(parsed) || parsed.version !== TRASH_FORMAT_VERSION || !Array.isArray(parsed.entries)) {
    throw new AnnotationStorageError(`${ANNOTATION_TRASH_FILE} 格式版本不受支持`);
  }
  if (parsed.entries.length > MAX_TRASH_ENTRIES) {
    throw new AnnotationStorageError(`${ANNOTATION_TRASH_FILE} 记录数量超过上限`);
  }
  const ids = new Set<string>();
  const entries = parsed.entries.map((value, index) => {
    if (!isRecord(value) || !isFiniteInteger(value.deletedAt) || value.deletedAt <= 0) {
      throw new AnnotationStorageError(`${ANNOTATION_TRASH_FILE}.entries[${index}] 时间戳无效`);
    }
    assertAnnotation(value.annotation, index);
    const annotation = cloneAnnotation(value.annotation);
    // Keep one recoverable copy per id. A duplicate would make the restore
    // action ambiguous and would allow an old deletion to resurrect stale data.
    if (ids.has(annotation.id)) throw new AnnotationStorageError(`${ANNOTATION_TRASH_FILE} id 重复`);
    ids.add(annotation.id);
    return { deletedAt: value.deletedAt, annotation };
  });
  entries.sort((left, right) => right.deletedAt - left.deletedAt);
  return { version: TRASH_FORMAT_VERSION, entries };
}

interface StoredAnnotationDocument {
  document: AnnotationDocument;
  fingerprint: string;
}

async function readDocument(): Promise<StoredAnnotationDocument> {
  const result = await api.readAppData(ANNOTATIONS_FILE);
  if (result.exists && (!result.content || result.content.trim() === "")) {
    throw new AnnotationStorageError("annotations.json 存在但内容为空；为避免清空已有标注，已停止写入。请检查或删除该文件后重试。");
  }
  return { document: parseDocument(result.content), fingerprint: result.fingerprint ?? "" };
}

interface StoredAnnotationTrashDocument {
  document: AnnotationTrashDocument;
  fingerprint: string;
}

async function readTrashDocument(): Promise<StoredAnnotationTrashDocument> {
  const result = await api.readAppData(ANNOTATION_TRASH_FILE);
  if (result.exists && (!result.content || result.content.trim() === "")) {
    throw new AnnotationStorageError(`${ANNOTATION_TRASH_FILE} 存在但内容为空；为避免丢失可恢复标注，已停止写入。`);
  }
  return { document: parseTrashDocument(result.content), fingerprint: result.fingerprint ?? "" };
}

function randomId(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.randomUUID) return cryptoObject.randomUUID();
  return `annotation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function validateNewAnnotation(input: NewAnnotation): void {
  if (!input.path || typeof input.path !== "string") throw new AnnotationStorageError("标注文件路径无效");
  if (!input.quote || typeof input.quote !== "string") throw new AnnotationStorageError("标注内容为空");
  if (!isFiniteInteger(input.start) || !isFiniteInteger(input.end) || input.start < 0 || input.end <= input.start) {
    throw new AnnotationStorageError("标注范围无效");
  }
  for (const [name, value] of Object.entries({ prefix: input.prefix, suffix: input.suffix, note: input.note, color: input.color })) {
    if (value !== undefined && typeof value !== "string") throw new AnnotationStorageError(`${name} 类型错误`);
  }
  if (input.pdf !== undefined) assertPdfAnchor(input.pdf, "pdf");
}

function validatePatch(patch: AnnotationPatch): void {
  const allowed = new Set([
    "path", "quote", "start", "end", "prefix", "suffix", "note", "isCard", "color", "pdf",
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new AnnotationStorageError(`不支持的标注字段：${key}`);
  }
  validateNewAnnotation({
    path: typeof patch.path === "string" ? patch.path : "/placeholder",
    quote: typeof patch.quote === "string" ? patch.quote : "placeholder",
    start: patch.start === undefined ? 0 : patch.start,
    end: patch.end === undefined ? 1 : patch.end,
    prefix: patch.prefix,
    suffix: patch.suffix,
    note: patch.note,
    color: patch.color,
    pdf: patch.pdf,
  });
  if (patch.isCard !== undefined && typeof patch.isCard !== "boolean") {
    throw new AnnotationStorageError("isCard 类型错误");
  }
}

function assertCompleteAnnotation(annotation: Annotation): Annotation {
  assertAnnotation(annotation, 0);
  return annotation;
}

// Every mutation reads the current file immediately before changing it. The
// queue is deliberately kept alive after rejection so one failed write cannot
// block later retries.
let writeQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function writeDocument(document: AnnotationDocument, expectedFingerprint: string): Promise<string> {
  const result = await api.writeAppData(ANNOTATIONS_FILE, JSON.stringify(document, null, 2), expectedFingerprint);
  notifyAnnotations(document);
  return result.fingerprint;
}

async function writeTrashDocument(document: AnnotationTrashDocument, expectedFingerprint: string): Promise<string> {
  const result = await api.writeAppData(ANNOTATION_TRASH_FILE, JSON.stringify(document, null, 2), expectedFingerprint);
  return result.fingerprint;
}

/** Read all annotations, optionally limited to one document path. */
export async function readAnnotations(path?: string): Promise<Annotation[]> {
  const document = (await readDocument()).document;
  const annotations = path === undefined ? document.annotations : document.annotations.filter((item) => item.path === path);
  return annotations.map(cloneAnnotation);
}

export async function readAnnotationDocument(): Promise<AnnotationDocument> {
  const document = (await readDocument()).document;
  return { version: FORMAT_VERSION, annotations: document.annotations.map(cloneAnnotation) };
}

/** Return deleted annotations in newest-first order for the in-app recycle bin. */
export async function readAnnotationTrash(): Promise<AnnotationTrashEntry[]> {
  const document = (await readTrashDocument()).document;
  return document.entries.map((entry) => ({ deletedAt: entry.deletedAt, annotation: cloneAnnotation(entry.annotation) }));
}

/** Add a new underline, note, or thinking card. */
export function createAnnotation(input: NewAnnotation): Promise<Annotation> {
  return enqueue(async () => {
    validateNewAnnotation(input);
    const stored = await readDocument();
    const document = stored.document;
    const now = Date.now();
    const annotation: Annotation = {
      id: randomId(),
      path: input.path,
      quote: input.quote,
      start: input.start,
      end: input.end,
      prefix: input.prefix ?? "",
      suffix: input.suffix ?? "",
      note: input.note ?? "",
      isCard: input.isCard ?? false,
      color: input.color ?? "yellow",
      pdf: clonePdfAnchor(input.pdf),
      createdAt: now,
      updatedAt: now,
    };
    assertCompleteAnnotation(annotation);
    await writeDocument({ version: FORMAT_VERSION, annotations: [...document.annotations, annotation] }, stored.fingerprint);
    return cloneAnnotation(annotation);
  });
}

/** Update a note/card flag/color or re-anchor an annotation. */
export function updateAnnotation(id: string, patch: AnnotationPatch, expectedNote?: string): Promise<Annotation | null> {
  return enqueue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    if (expectedNote !== undefined && typeof expectedNote !== "string") {
      throw new AnnotationStorageError("expectedNote 类型错误");
    }
    validatePatch(patch);
    const stored = await readDocument();
    const document = stored.document;
    const index = document.annotations.findIndex((item) => item.id === id);
    if (index < 0) return null;
    if (expectedNote !== undefined && document.annotations[index].note !== expectedNote) {
      throw new AnnotationStorageError("笔记已被其他窗口或进程修改，请重新读取后再保存");
    }
    const next = {
      ...document.annotations[index],
      ...patch,
      ...(patch.pdf === undefined ? {} : { pdf: clonePdfAnchor(patch.pdf) }),
      updatedAt: Date.now(),
    };
    assertCompleteAnnotation(next);
    const annotations = document.annotations.slice();
    annotations[index] = next;
    await writeDocument({ version: FORMAT_VERSION, annotations }, stored.fingerprint);
    return cloneAnnotation(next);
  });
}

/** Delete only the annotation; a card has no separate backing record. */
export function deleteAnnotation(id: string): Promise<boolean> {
  return enqueue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    const stored = await readDocument();
    const document = stored.document;
    const deleted = document.annotations.find((item) => item.id === id);
    const annotations = document.annotations.filter((item) => item.id !== id);
    if (annotations.length === document.annotations.length) return false;
    const storedTrash = await readTrashDocument();
    const trash = storedTrash.document;
    const oldTrash = { version: TRASH_FORMAT_VERSION, entries: trash.entries.map((entry) => ({ deletedAt: entry.deletedAt, annotation: cloneAnnotation(entry.annotation) })) };
    const oldTrashJson = JSON.stringify(oldTrash, null, 2);
    const nextTrashEntries = trash.entries.filter((entry) => entry.annotation.id !== id);
    if (nextTrashEntries.length >= MAX_TRASH_ENTRIES) {
      throw new AnnotationStorageError(`标注回收站已达到 ${MAX_TRASH_ENTRIES} 条，请先恢复或导出后再删除`);
    }
    const entries = [
      { deletedAt: Date.now(), annotation: cloneAnnotation(deleted!) },
      ...nextTrashEntries,
    ];
    const nextTrashFingerprint = await writeTrashDocument({ version: TRASH_FORMAT_VERSION, entries }, storedTrash.fingerprint);
    try {
      await writeDocument({ version: FORMAT_VERSION, annotations }, stored.fingerprint);
    } catch (error) {
      try {
        await writeTrashDocument(JSON.parse(oldTrashJson) as AnnotationTrashDocument, nextTrashFingerprint);
      } catch (rollbackError) {
        throw new AnnotationStorageError(`删除失败，且回收站回滚失败：${String(rollbackError)}；原错误：${String(error)}`);
      }
      throw error;
    }
    return true;
  });
}

/** Restore one annotation from the local recycle bin without overwriting newer data. */
export function restoreAnnotationFromTrash(id: string): Promise<Annotation | null> {
  return enqueue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    const [stored, storedTrash] = await Promise.all([readDocument(), readTrashDocument()]);
    const document = stored.document;
    const trash = storedTrash.document;
    const entry = trash.entries.find((item) => item.annotation.id === id);
    if (!entry) return null;
    const existing = document.annotations.find((item) => item.id === id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(entry.annotation)) {
      throw new AnnotationStorageError("同一标注 id 已存在不同内容，拒绝覆盖");
    }
    const annotations = existing
      ? document.annotations.slice()
      : [...document.annotations, cloneAnnotation(entry.annotation)];
    const entries = trash.entries.filter((item) => item.annotation.id !== id);
    // The main document is written first. If the second write is interrupted,
    // retrying restore is idempotent and will only clean the stale trash entry.
    await writeDocument({ version: FORMAT_VERSION, annotations }, stored.fingerprint);
    await writeTrashDocument({ version: TRASH_FORMAT_VERSION, entries }, storedTrash.fingerprint);
    return cloneAnnotation(entry.annotation);
  });
}

/** Alias used by callers that treat notes/cards as upserts. */
export const addAnnotation = createAnnotation;

