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
const FORMAT_VERSION = 1 as const;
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

async function readDocument(): Promise<AnnotationDocument> {
  const result = await api.readAppData(ANNOTATIONS_FILE);
  if (result.exists && (!result.content || result.content.trim() === "")) {
    throw new AnnotationStorageError("annotations.json 存在但内容为空；为避免清空已有标注，已停止写入。请检查或删除该文件后重试。");
  }
  return parseDocument(result.content);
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

async function writeDocument(document: AnnotationDocument): Promise<void> {
  await api.writeAppData(ANNOTATIONS_FILE, JSON.stringify(document, null, 2));
  notifyAnnotations(document);
}

/** Read all annotations, optionally limited to one document path. */
export async function readAnnotations(path?: string): Promise<Annotation[]> {
  const document = await readDocument();
  const annotations = path === undefined ? document.annotations : document.annotations.filter((item) => item.path === path);
  return annotations.map(cloneAnnotation);
}

export async function readAnnotationDocument(): Promise<AnnotationDocument> {
  const document = await readDocument();
  return { version: FORMAT_VERSION, annotations: document.annotations.map(cloneAnnotation) };
}

/** Add a new underline, note, or thinking card. */
export function createAnnotation(input: NewAnnotation): Promise<Annotation> {
  return enqueue(async () => {
    validateNewAnnotation(input);
    const document = await readDocument();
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
    await writeDocument({ version: FORMAT_VERSION, annotations: [...document.annotations, annotation] });
    return cloneAnnotation(annotation);
  });
}

/** Update a note/card flag/color or re-anchor an annotation. */
export function updateAnnotation(id: string, patch: AnnotationPatch): Promise<Annotation | null> {
  return enqueue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    validatePatch(patch);
    const document = await readDocument();
    const index = document.annotations.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const next = {
      ...document.annotations[index],
      ...patch,
      ...(patch.pdf === undefined ? {} : { pdf: clonePdfAnchor(patch.pdf) }),
      updatedAt: Date.now(),
    };
    assertCompleteAnnotation(next);
    const annotations = document.annotations.slice();
    annotations[index] = next;
    await writeDocument({ version: FORMAT_VERSION, annotations });
    return cloneAnnotation(next);
  });
}

/** Delete only the annotation; a card has no separate backing record. */
export function deleteAnnotation(id: string): Promise<boolean> {
  return enqueue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    const document = await readDocument();
    const annotations = document.annotations.filter((item) => item.id !== id);
    if (annotations.length === document.annotations.length) return false;
    await writeDocument({ version: FORMAT_VERSION, annotations });
    return true;
  });
}

/** Alias used by callers that treat notes/cards as upserts. */
export const addAnnotation = createAnnotation;

