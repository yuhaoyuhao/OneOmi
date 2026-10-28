import { api } from "./api";
import type { ReadingSource } from "./readingAiTypes";

export const CHECK_REVISIONS_FILE = "knowledge-check-revisions.json";
export const CHECK_REVISIONS_VERSION = 1 as const;

const MAX_REVISIONS = 1_000;
const MAX_TEXT_CHARS = 12_000;
const MAX_ID_CHARS = 256;
const MAX_PATH_CHARS = 4_096;
const MAX_LOCATOR_CHARS = 12_000;

export interface KnowledgeCheckRevision {
  id: string;
  checkId: string;
  createdAt: number;
  text: string;
  isCard: boolean;
  source: ReadingSource;
  sourceDocumentHash: string | null;
}

export interface NewKnowledgeCheckRevision {
  id: string;
  checkId: string;
  text: string;
  isCard?: boolean;
  source: ReadingSource;
  sourceDocumentHash?: string | null;
  createdAt?: number;
}

export interface CheckRevisionsDocument {
  version: typeof CHECK_REVISIONS_VERSION;
  revisions: KnowledgeCheckRevision[];
}

export type CheckRevisionsListener = (revisions: KnowledgeCheckRevision[]) => void;

export class CheckRevisionStorageError extends Error {
  readonly code = "invalid-check-revisions";

  constructor(message: string) {
    super(message);
    this.name = "CheckRevisionStorageError";
  }
}

const listeners = new Set<CheckRevisionsListener>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new CheckRevisionStorageError(`${label} 必须是对象`);
}

function assertKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new CheckRevisionStorageError(`${label} 包含未知字段：${key}`);
  }
}

function assertString(value: unknown, label: string, max = MAX_TEXT_CHARS): asserts value is string {
  if (typeof value !== "string") throw new CheckRevisionStorageError(`${label} 必须是字符串`);
  if (Array.from(value).length > max) throw new CheckRevisionStorageError(`${label} 超过长度上限`);
  if (value.includes("\0")) throw new CheckRevisionStorageError(`${label} 不能包含 NUL 字符`);
}

function assertNonEmptyString(value: unknown, label: string, max = MAX_TEXT_CHARS): asserts value is string {
  assertString(value, label, max);
  if (value.trim().length === 0) throw new CheckRevisionStorageError(`${label} 不能为空`);
}

function assertNonNegativeInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new CheckRevisionStorageError(`${label} 必须是非负整数`);
  }
}

function parseSource(value: unknown, label: string): ReadingSource {
  assertRecord(value, label);
  assertKeys(value, ["path", "quote", "start", "end", "prefix", "suffix", "heading", "annotationId", "pdf"], label);
  assertNonEmptyString(value.path, `${label}.path`, MAX_PATH_CHARS);
  assertString(value.quote, `${label}.quote`, MAX_LOCATOR_CHARS);
  assertNonNegativeInteger(value.start, `${label}.start`);
  assertNonNegativeInteger(value.end, `${label}.end`);
  assertString(value.prefix, `${label}.prefix`, 2_000);
  assertString(value.suffix, `${label}.suffix`, 2_000);
  assertString(value.heading, `${label}.heading`, 2_000);
  if (value.annotationId !== undefined) assertNonEmptyString(value.annotationId, `${label}.annotationId`, MAX_ID_CHARS);
  if (value.quote === "" && value.start !== value.end) throw new CheckRevisionStorageError(`${label} 的空摘录必须使用相同起止位置`);
  if (value.quote !== "" && value.end - value.start !== value.quote.length) {
    throw new CheckRevisionStorageError(`${label} 的偏移与摘录长度不一致`);
  }
  return {
    path: value.path,
    quote: value.quote,
    start: value.start,
    end: value.end,
    prefix: value.prefix,
    suffix: value.suffix,
    heading: value.heading,
    ...(value.annotationId === undefined ? {} : { annotationId: value.annotationId }),
    ...(value.pdf === undefined ? {} : { pdf: parsePdf(value.pdf, `${label}.pdf`) }),
  };
}

function parsePdf(value: unknown, label: string): NonNullable<ReadingSource["pdf"]> {
  assertRecord(value, label);
  assertKeys(value, ["page", "documentHash", "rects", "textSource"], label);
  assertNonNegativeInteger(value.page, `${label}.page`);
  if (value.page < 1) throw new CheckRevisionStorageError(`${label}.page 必须从 1 开始`);
  assertNonEmptyString(value.documentHash, `${label}.documentHash`, 256);
  if (!Array.isArray(value.rects)) throw new CheckRevisionStorageError(`${label}.rects 必须是数组`);
  const rects = value.rects.map((item, index) => {
    const rectLabel = `${label}.rects[${index}]`;
    assertRecord(item, rectLabel);
    assertKeys(item, ["x", "y", "width", "height"], rectLabel);
    for (const key of ["x", "y", "width", "height"]) {
      if (typeof item[key] !== "number" || !Number.isFinite(item[key])) throw new CheckRevisionStorageError(`${rectLabel}.${key} 必须是有限数字`);
    }
    return { x: item.x as number, y: item.y as number, width: item.width as number, height: item.height as number };
  });
  if (value.textSource !== "text" && value.textSource !== "ocr") throw new CheckRevisionStorageError(`${label}.textSource 无效`);
  return { page: value.page, documentHash: value.documentHash, rects, textSource: value.textSource };
}

function parseRevision(value: unknown, index: number): KnowledgeCheckRevision {
  const label = `revisions[${index}]`;
  assertRecord(value, label);
  assertKeys(value, ["id", "checkId", "createdAt", "text", "isCard", "source", "sourceDocumentHash"], label);
  assertNonEmptyString(value.id, `${label}.id`, MAX_ID_CHARS);
  assertNonEmptyString(value.checkId, `${label}.checkId`, MAX_ID_CHARS);
  assertNonNegativeInteger(value.createdAt, `${label}.createdAt`);
  if (value.createdAt === 0) throw new CheckRevisionStorageError(`${label}.createdAt 必须大于 0`);
  assertNonEmptyString(value.text, `${label}.text`, MAX_TEXT_CHARS);
  if (typeof value.isCard !== "boolean") throw new CheckRevisionStorageError(`${label}.isCard 必须是布尔值`);
  const sourceDocumentHash = value.sourceDocumentHash;
  if (sourceDocumentHash !== null) assertNonEmptyString(sourceDocumentHash, `${label}.sourceDocumentHash`, 256);
  return {
    id: value.id,
    checkId: value.checkId,
    createdAt: value.createdAt,
    text: value.text,
    isCard: value.isCard,
    source: parseSource(value.source, `${label}.source`),
    sourceDocumentHash,
  };
}

function parseDocument(content: string | null | undefined): CheckRevisionsDocument {
  if (content === null || content === undefined || content.trim() === "") {
    return { version: CHECK_REVISIONS_VERSION, revisions: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new CheckRevisionStorageError(`${CHECK_REVISIONS_FILE} 不是有效 JSON`);
  }
  assertRecord(parsed, CHECK_REVISIONS_FILE);
  assertKeys(parsed, ["version", "revisions"], CHECK_REVISIONS_FILE);
  if (parsed.version !== CHECK_REVISIONS_VERSION || !Array.isArray(parsed.revisions) || parsed.revisions.length > MAX_REVISIONS) {
    throw new CheckRevisionStorageError(`${CHECK_REVISIONS_FILE} 格式版本或记录数量不受支持`);
  }
  const ids = new Set<string>();
  const revisions = parsed.revisions.map((item, index) => {
    const revision = parseRevision(item, index);
    if (ids.has(revision.id)) throw new CheckRevisionStorageError(`${revision.id} 重复`);
    ids.add(revision.id);
    return revision;
  });
  return { version: CHECK_REVISIONS_VERSION, revisions };
}

function cloneRevision(revision: KnowledgeCheckRevision): KnowledgeCheckRevision {
  return parseRevision(JSON.parse(JSON.stringify(revision)), 0);
}

function sameRevision(left: KnowledgeCheckRevision, right: KnowledgeCheckRevision): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function readDocument(): Promise<CheckRevisionsDocument> {
  const result = await api.readAppData(CHECK_REVISIONS_FILE);
  if (result.exists && (!result.content || result.content.trim() === "")) {
    throw new CheckRevisionStorageError(`${CHECK_REVISIONS_FILE} 存在但内容为空；为避免覆盖已有修订，已停止写入。请恢复有效备份后重试。`);
  }
  return parseDocument(result.content);
}

let writeQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

function notify(revisions: KnowledgeCheckRevision[]): void {
  for (const listener of listeners) {
    try {
      listener(revisions.map(cloneRevision));
    } catch {
      // A failed subscriber must not turn a successful disk write into an error.
    }
  }
}

async function writeDocument(revisions: KnowledgeCheckRevision[]): Promise<void> {
  const document: CheckRevisionsDocument = { version: CHECK_REVISIONS_VERSION, revisions };
  await api.writeAppData(CHECK_REVISIONS_FILE, JSON.stringify(document, null, 2));
  notify(revisions);
}

export function subscribeCheckRevisions(listener: CheckRevisionsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function readCheckRevisions(): Promise<KnowledgeCheckRevision[]> {
  const document = await readDocument();
  return document.revisions.map(cloneRevision);
}

export function readCheckRevisionsForCheck(checkId: string): Promise<KnowledgeCheckRevision[]> {
  assertNonEmptyString(checkId, "checkId", MAX_ID_CHARS);
  return readCheckRevisions().then((revisions) => revisions.filter((revision) => revision.checkId === checkId));
}

export function saveCheckRevision(input: NewKnowledgeCheckRevision): Promise<KnowledgeCheckRevision> {
  return enqueue(async () => {
    assertNonEmptyString(input.id, "revision.id", MAX_ID_CHARS);
    assertNonEmptyString(input.checkId, "revision.checkId", MAX_ID_CHARS);
    assertNonEmptyString(input.text, "revision.text", MAX_TEXT_CHARS);
    if (input.isCard !== undefined && typeof input.isCard !== "boolean") throw new CheckRevisionStorageError("revision.isCard 必须是布尔值");
    const source = parseSource(input.source, "revision.source");
    const sourceDocumentHash = input.sourceDocumentHash === undefined ? null : input.sourceDocumentHash;
    if (sourceDocumentHash !== null) assertNonEmptyString(sourceDocumentHash, "revision.sourceDocumentHash", 256);
    const createdAt = input.createdAt ?? Date.now();
    assertNonNegativeInteger(createdAt, "revision.createdAt");
    if (createdAt === 0) throw new CheckRevisionStorageError("revision.createdAt 必须大于 0");
    const normalized: KnowledgeCheckRevision = {
      id: input.id,
      checkId: input.checkId,
      createdAt,
      text: input.text,
      isCard: input.isCard ?? false,
      source,
      sourceDocumentHash,
    };
    const document = await readDocument();
    const existing = document.revisions.find((revision) => revision.id === normalized.id);
    if (existing) {
      if (!sameRevision(existing, normalized)) throw new CheckRevisionStorageError("相同 revision id 已有不同内容，拒绝覆盖");
      return cloneRevision(existing);
    }
    if (document.revisions.length >= MAX_REVISIONS) {
      throw new CheckRevisionStorageError(`理解修订已达到 ${MAX_REVISIONS} 条上限，请先删除不再需要的修订`);
    }
    const revisions = [...document.revisions, normalized].sort((left, right) => right.createdAt - left.createdAt);
    await writeDocument(revisions);
    return cloneRevision(normalized);
  });
}

export function setCheckRevisionCard(id: string, isCard: boolean): Promise<KnowledgeCheckRevision | null> {
  return enqueue(async () => {
    assertNonEmptyString(id, "revisionId", MAX_ID_CHARS);
    if (typeof isCard !== "boolean") throw new CheckRevisionStorageError("isCard 必须是布尔值");
    const document = await readDocument();
    const index = document.revisions.findIndex((revision) => revision.id === id);
    if (index < 0) return null;
    const existing = document.revisions[index];
    if (existing.isCard === isCard) return cloneRevision(existing);
    const next = { ...existing, isCard };
    const revisions = document.revisions.slice();
    revisions[index] = next;
    await writeDocument(revisions);
    return cloneRevision(next);
  });
}

export function deleteCheckRevision(id: string): Promise<boolean> {
  return enqueue(async () => {
    assertNonEmptyString(id, "revisionId", MAX_ID_CHARS);
    const document = await readDocument();
    const revisions = document.revisions.filter((revision) => revision.id !== id);
    if (revisions.length === document.revisions.length) return false;
    await writeDocument(revisions);
    return true;
  });
}
