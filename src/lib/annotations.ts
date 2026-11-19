import { createJsonStore, createSerialQueue, writeWithRollback } from "./jsonStore";
import type { PdfAnchor } from "./pdfTypes";
import { clonePdfAnchor, createValidators, isFiniteInteger, isRecord, type StorageValidators } from "./storageValidators";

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
  /** 2.0 B8：EPUB 标注的章节与 CFI。start/end 是该章节正文里的 UTF-16 偏移。 */
  epub?: EpubAnchor;
  /** 2.0 B1：用户给标注加的标签。旧记录没有这个字段，等同于空数组。 */
  tags?: string[];
  createdAt: number;
  updatedAt: number;
}

/**
 * EPUB 里的位置。href 是 spine 里章节文件的路径；cfi 是 EPUB CFI 区间，
 * 按应用渲染的章节 DOM 计算（净化时删掉的元素不计入）。
 */
export interface EpubAnchor {
  href: string;
  cfi: string;
  /** 章节名，只用于显示。 */
  chapter?: string;
}

export const MAX_ANNOTATION_TAGS = 20;
const MAX_TAG_CHARS = 40;

/** 标签规整：去掉首尾空白和开头的 #，合并空白，去重，丢掉空值。超出上限时报错。 */
export function normalizeTags(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") throw new AnnotationStorageError("标签必须是文字");
    const tag = value.trim().replace(/^#+/, "").replace(/\s+/g, " ").trim();
    if (!tag) continue;
    if (Array.from(tag).length > MAX_TAG_CHARS) throw new AnnotationStorageError(`标签「${tag.slice(0, 12)}…」超过 ${MAX_TAG_CHARS} 个字`);
    if (tag.includes("\0")) throw new AnnotationStorageError("标签含有无效字符");
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  if (tags.length > MAX_ANNOTATION_TAGS) throw new AnnotationStorageError(`一条标注最多 ${MAX_ANNOTATION_TAGS} 个标签`);
  return tags;
}

export interface AnnotationDocument {
  version: 1;
  annotations: Annotation[];
}

export type AnnotationPatch = Partial<Pick<
  Annotation,
  "path" | "quote" | "start" | "end" | "prefix" | "suffix" | "note" | "isCard" | "color" | "pdf" | "epub" | "tags"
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
  epub?: EpubAnchor;
  tags?: string[];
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

export interface AnnotationTrashEntry {
  deletedAt: number;
  annotation: Annotation;
}

interface AnnotationTrashDocument {
  version: typeof TRASH_FORMAT_VERSION;
  entries: AnnotationTrashEntry[];
}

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

const createError = (message: string): AnnotationStorageError => new AnnotationStorageError(message);
const assertPdfAnchor: StorageValidators["assertPdfAnchor"] = createValidators(createError).assertPdfAnchor;

function cloneAnnotation(annotation: Annotation): Annotation {
  const copy: Annotation = { ...annotation, pdf: clonePdfAnchor(annotation.pdf) };
  if (annotation.tags !== undefined) copy.tags = annotation.tags.slice();
  if (annotation.epub !== undefined) copy.epub = { ...annotation.epub };
  return copy;
}

const MAX_EPUB_HREF = 2_000;
const MAX_EPUB_CFI = 4_000;
const MAX_EPUB_CHAPTER = 400;

/** EPUB 锚点：只允许 href、cfi、chapter 三个字段。 */
export function assertEpubAnchor(value: unknown, label: string): asserts value is EpubAnchor {
  if (!isRecord(value)) throw new AnnotationStorageError(`${label} 不是对象`);
  for (const key of Object.keys(value)) {
    if (key !== "href" && key !== "cfi" && key !== "chapter") throw new AnnotationStorageError(`${label}.${key} 不是支持的字段`);
  }
  if (typeof value.href !== "string" || !value.href || value.href.length > MAX_EPUB_HREF || value.href.includes("\0")) {
    throw new AnnotationStorageError(`${label}.href 无效`);
  }
  if (typeof value.cfi !== "string" || value.cfi.length > MAX_EPUB_CFI || !/^epubcfi\(\/6\/\d+(?:\[(?:\^.|[^\]^])*\])?!\/(?:\^.|[^()^])*\)$/.test(value.cfi)) {
    throw new AnnotationStorageError(`${label}.cfi 无效`);
  }
  if (value.chapter !== undefined && (typeof value.chapter !== "string" || value.chapter.length > MAX_EPUB_CHAPTER)) {
    throw new AnnotationStorageError(`${label}.chapter 无效`);
  }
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
  if (value.epub !== undefined) assertEpubAnchor(value.epub, `annotations[${index}].epub`);
  if (value.pdf !== undefined && value.epub !== undefined) throw new AnnotationStorageError(`annotations[${index}] 不能同时有 PDF 和 EPUB 位置`);
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags)) throw new AnnotationStorageError(`annotations[${index}].tags 类型错误`);
    const tags = normalizeTags(value.tags as string[]);
    if (tags.length !== value.tags.length || tags.some((tag, position) => tag !== (value.tags as string[])[position])) {
      throw new AnnotationStorageError(`annotations[${index}].tags 含有空值、重复或未规整的标签`);
    }
  }
}

function parseDocument(parsed: unknown): AnnotationDocument {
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

function parseTrashDocument(parsed: unknown): AnnotationTrashDocument {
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

// Both files share one queue: delete and restore change both, and must not
// interleave with any other mutation. The queue is kept alive after a
// rejection so one failed write cannot block later retries.
const queue = createSerialQueue();

const annotationStore = createJsonStore<AnnotationDocument>({
  file: ANNOTATIONS_FILE,
  queue,
  createError,
  empty: () => ({ version: FORMAT_VERSION, annotations: [] }),
  parse: parseDocument,
  emptyFileError: "annotations.json 存在但内容为空；为避免清空已有标注，已停止写入。请检查或删除该文件后重试。",
  afterWrite: notifyAnnotations,
});

const trashStore = createJsonStore<AnnotationTrashDocument>({
  file: ANNOTATION_TRASH_FILE,
  queue,
  createError,
  empty: () => ({ version: TRASH_FORMAT_VERSION, entries: [] }),
  parse: parseTrashDocument,
  emptyFileError: `${ANNOTATION_TRASH_FILE} 存在但内容为空；为避免丢失可恢复标注，已停止写入。`,
});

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
  if (input.epub !== undefined) assertEpubAnchor(input.epub, "epub");
}

function validatePatch(patch: AnnotationPatch): void {
  const allowed = new Set([
    "path", "quote", "start", "end", "prefix", "suffix", "note", "isCard", "color", "pdf", "epub", "tags",
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new AnnotationStorageError(`不支持的标注字段：${key}`);
  }
  if (patch.tags !== undefined && !Array.isArray(patch.tags)) throw new AnnotationStorageError("tags 类型错误");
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
    epub: patch.epub,
  });
  if (patch.isCard !== undefined && typeof patch.isCard !== "boolean") {
    throw new AnnotationStorageError("isCard 类型错误");
  }
}

function assertCompleteAnnotation(annotation: Annotation): Annotation {
  assertAnnotation(annotation, 0);
  return annotation;
}

/** Read all annotations, optionally limited to one document path. */
export async function readAnnotations(path?: string): Promise<Annotation[]> {
  const document = await annotationStore.read();
  const annotations = path === undefined ? document.annotations : document.annotations.filter((item) => item.path === path);
  return annotations.map(cloneAnnotation);
}


/** Return deleted annotations in newest-first order for the in-app recycle bin. */
export async function readAnnotationTrash(): Promise<AnnotationTrashEntry[]> {
  const document = await trashStore.read();
  return document.entries.map((entry) => ({ deletedAt: entry.deletedAt, annotation: cloneAnnotation(entry.annotation) }));
}

/** Add a new underline, note, or thinking card. */
export function createAnnotation(input: NewAnnotation): Promise<Annotation> {
  return queue(async () => {
    validateNewAnnotation(input);
    const stored = await annotationStore.open();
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
    if (input.epub !== undefined) annotation.epub = { ...input.epub };
    const tags = input.tags === undefined ? [] : normalizeTags(input.tags);
    if (tags.length) annotation.tags = tags;
    assertCompleteAnnotation(annotation);
    await stored.write({ version: FORMAT_VERSION, annotations: [...document.annotations, annotation] });
    return cloneAnnotation(annotation);
  });
}

/** Update a note/card flag/color or re-anchor an annotation. */
export function updateAnnotation(id: string, patch: AnnotationPatch, expectedNote?: string): Promise<Annotation | null> {
  return queue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    if (expectedNote !== undefined && typeof expectedNote !== "string") {
      throw new AnnotationStorageError("expectedNote 类型错误");
    }
    validatePatch(patch);
    const stored = await annotationStore.open();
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
      ...(patch.epub === undefined ? {} : { epub: { ...patch.epub } }),
      ...(patch.tags === undefined ? {} : { tags: normalizeTags(patch.tags) }),
      updatedAt: Date.now(),
    };
    assertCompleteAnnotation(next);
    const annotations = document.annotations.slice();
    annotations[index] = next;
    await stored.write({ version: FORMAT_VERSION, annotations });
    return cloneAnnotation(next);
  });
}

/**
 * 批量加减标签（2.0 B1），一次写盘。不存在的 id 跳过。
 * 返回实际改动的标注；没有任何变化时不写盘。
 */
export function retagAnnotations(ids: readonly string[], change: { add?: readonly string[]; remove?: readonly string[] }): Promise<Annotation[]> {
  return queue(async () => {
    const add = normalizeTags(change.add ?? []);
    const remove = new Set(normalizeTags(change.remove ?? []).map((tag) => tag.toLocaleLowerCase()));
    if (add.length === 0 && remove.size === 0) return [];
    const wanted = new Set(ids);
    const stored = await annotationStore.open();
    const now = Date.now();
    const changed: Annotation[] = [];
    const annotations = stored.document.annotations.map((item) => {
      if (!wanted.has(item.id)) return item;
      const current = item.tags ?? [];
      const nextTags = normalizeTags([...current.filter((tag) => !remove.has(tag.toLocaleLowerCase())), ...add]);
      if (nextTags.length === current.length && nextTags.every((tag, index) => tag === current[index])) return item;
      const next: Annotation = { ...item, updatedAt: now };
      if (nextTags.length) next.tags = nextTags;
      else delete next.tags;
      changed.push(next);
      return next;
    });
    if (changed.length === 0) return [];
    await stored.write({ version: FORMAT_VERSION, annotations });
    return changed.map(cloneAnnotation);
  });
}

/** Delete only the annotation; a card has no separate backing record. */
export function deleteAnnotation(id: string): Promise<boolean> {
  return queue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    const stored = await annotationStore.open();
    const document = stored.document;
    const deleted = document.annotations.find((item) => item.id === id);
    const annotations = document.annotations.filter((item) => item.id !== id);
    if (annotations.length === document.annotations.length) return false;
    const storedTrash = await trashStore.open();
    const trash = storedTrash.document;
    const nextTrashEntries = trash.entries.filter((entry) => entry.annotation.id !== id);
    if (nextTrashEntries.length >= MAX_TRASH_ENTRIES) {
      throw new AnnotationStorageError(`标注回收站已达到 ${MAX_TRASH_ENTRIES} 条，请先恢复或导出后再删除`);
    }
    const entries = [
      { deletedAt: Date.now(), annotation: cloneAnnotation(deleted!) },
      ...nextTrashEntries,
    ];
    await writeWithRollback(
      storedTrash,
      { version: TRASH_FORMAT_VERSION, entries },
      () => stored.write({ version: FORMAT_VERSION, annotations }),
      (rollbackError, error) => new AnnotationStorageError(`删除失败，且回收站回滚失败：${String(rollbackError)}；原错误：${String(error)}`),
    );
    return true;
  });
}

/** Restore one annotation from the local recycle bin without overwriting newer data. */
export function restoreAnnotationFromTrash(id: string): Promise<Annotation | null> {
  return queue(async () => {
    if (!id) throw new AnnotationStorageError("标注 id 为空");
    const [stored, storedTrash] = await Promise.all([annotationStore.open(), trashStore.open()]);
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
    await stored.write({ version: FORMAT_VERSION, annotations });
    await storedTrash.write({ version: TRASH_FORMAT_VERSION, entries });
    return cloneAnnotation(entry.annotation);
  });
}

