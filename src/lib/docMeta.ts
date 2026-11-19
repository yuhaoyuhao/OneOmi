// 2.0 F3 文档元数据：标题、作者、年份、来源、阅读状态和评分。
//
// 用户填的值存在 doc-meta.json，按文件路径记。PDF 内嵌的标题、作者和年份打开时自动读取，
// 单独放在 embedded 里：用户没填的字段才用它，用户的值永远优先。

import { useEffect, useState } from "react";
import { createJsonStore } from "./jsonStore";
import type { ReadingRecord } from "./readingProgress";

export const DOC_META_FILE = "doc-meta.json";
const FORMAT_VERSION = 1 as const;
const MAX_DOCS = 20_000;
const MAX_TEXT = 500;
export const MIN_YEAR = 1000;
export const MAX_YEAR = 2100;

export type ReadingStatus = "unread" | "reading" | "done";
export const READING_STATUSES: ReadingStatus[] = ["unread", "reading", "done"];
export const STATUS_LABELS: Record<ReadingStatus, string> = { unread: "未读", reading: "在读", done: "读完" };

/** 从文件里读出的信息，只读。 */
export interface EmbeddedMeta {
  title?: string;
  author?: string;
  year?: number;
  subject?: string;
}

export interface DocMeta {
  path: string;
  title?: string;
  author?: string;
  year?: number;
  /** 出处：网址、期刊、书名或任何能找回原文的说明。 */
  source?: string;
  status?: ReadingStatus;
  /** 1–5 星；没有评分时不写。 */
  rating?: number;
  embedded?: EmbeddedMeta;
  updatedAt: number;
}

export type EditableMeta = Pick<DocMeta, "title" | "author" | "year" | "source" | "status" | "rating">;

interface DocMetaDocument {
  version: typeof FORMAT_VERSION;
  docs: DocMeta[];
}

class DocMetaError extends Error {}
const fail = (message: string) => new DocMetaError(message);

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, MAX_TEXT) : undefined;
}

function year(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= MIN_YEAR && number <= MAX_YEAR ? number : undefined;
}

function rating(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5 ? value : undefined;
}

function status(value: unknown): ReadingStatus | undefined {
  return READING_STATUSES.includes(value as ReadingStatus) ? value as ReadingStatus : undefined;
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function parseEmbedded(value: unknown): EmbeddedMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const embedded = compact({ title: text(raw.title), author: text(raw.author), year: year(raw.year), subject: text(raw.subject) });
  return Object.keys(embedded).length ? embedded : undefined;
}

/** 校验并清理一条记录；不合格的字段丢掉，不让整份文件读不出来。 */
export function normalizeMeta(value: unknown): DocMeta | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.path !== "string" || !raw.path) return null;
  return compact({
    path: raw.path,
    title: text(raw.title),
    author: text(raw.author),
    year: year(raw.year),
    source: text(raw.source),
    status: status(raw.status),
    rating: rating(raw.rating),
    embedded: parseEmbedded(raw.embedded),
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  });
}

function parseDocument(value: unknown): DocMetaDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail(`${DOC_META_FILE} 格式不对`);
  const raw = value as Record<string, unknown>;
  if (raw.version !== FORMAT_VERSION) throw fail(`${DOC_META_FILE} 的版本 ${String(raw.version)} 不认识`);
  if (!Array.isArray(raw.docs)) throw fail(`${DOC_META_FILE} 缺少 docs`);
  const docs = raw.docs.map(normalizeMeta).filter((item): item is DocMeta => item !== null);
  return { version: FORMAT_VERSION, docs };
}

const listeners = new Set<() => void>();
function notify() {
  for (const listener of listeners) {
    try { listener(); } catch { /* 界面刷新失败不影响数据 */ }
  }
}

const store = createJsonStore<DocMetaDocument>({
  file: DOC_META_FILE,
  createError: fail,
  empty: () => ({ version: FORMAT_VERSION, docs: [] }),
  parse: parseDocument,
  emptyFileError: `${DOC_META_FILE} 存在但内容为空；为避免清空已有的文档信息，已停止写入。`,
  afterWrite: notify,
});

export function subscribeDocMeta(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function readAllDocMeta(): Promise<DocMeta[]> {
  return (await store.read()).docs;
}

export async function readDocMeta(path: string): Promise<DocMeta | null> {
  return (await store.read()).docs.find((item) => item.path === path) ?? null;
}

function isEmpty(meta: DocMeta): boolean {
  return Object.keys(meta).every((key) => key === "path" || key === "updatedAt");
}

async function mutate(path: string, change: (current: DocMeta) => DocMeta | null): Promise<DocMeta | null> {
  return store.queue(async () => {
    const opened = await store.open();
    const docs = [...opened.document.docs];
    const index = docs.findIndex((item) => item.path === path);
    const current = index >= 0 ? docs[index] : { path, updatedAt: 0 };
    const next = change(current);
    if (next === null) return index >= 0 ? docs[index] : null;
    if (isEmpty(next)) {
      if (index < 0) return null;
      docs.splice(index, 1);
    } else if (index >= 0) {
      docs[index] = next;
    } else {
      if (docs.length >= MAX_DOCS) throw fail(`文档信息最多记 ${MAX_DOCS} 篇`);
      docs.push(next);
    }
    await opened.write({ version: FORMAT_VERSION, docs });
    return isEmpty(next) ? null : next;
  });
}

/**
 * 改用户填的字段。值为空串、null 或 undefined 时删掉这个字段。
 * 年份和评分不合格时报错，不悄悄丢掉用户的输入。
 */
export function updateDocMeta(path: string, patch: Partial<Record<keyof EditableMeta, unknown>>): Promise<DocMeta | null> {
  const cleaned: Partial<EditableMeta> = {};
  const removed: Array<keyof EditableMeta> = [];
  for (const [key, value] of Object.entries(patch) as Array<[keyof EditableMeta, unknown]>) {
    if (value === undefined || value === null || value === "") { removed.push(key); continue; }
    if (key === "year") {
      const parsed = year(value);
      if (parsed === undefined) throw fail(`年份必须是 ${MIN_YEAR}–${MAX_YEAR} 之间的整数`);
      cleaned.year = parsed;
    } else if (key === "rating") {
      const parsed = rating(value);
      if (parsed === undefined) throw fail("评分必须是 1–5 的整数");
      cleaned.rating = parsed;
    } else if (key === "status") {
      const parsed = status(value);
      if (!parsed) throw fail("阅读状态不对");
      cleaned.status = parsed;
    } else {
      const parsed = text(value);
      if (parsed === undefined) removed.push(key); else cleaned[key] = parsed;
    }
  }
  return mutate(path, (current) => {
    const next: DocMeta = { ...current, ...cleaned, updatedAt: Date.now() };
    for (const key of removed) delete next[key];
    return next;
  });
}

/** 记下从文件里读出的信息。和上次一样时不写盘。 */
export function recordEmbeddedMeta(path: string, embedded: EmbeddedMeta): Promise<DocMeta | null> {
  const clean = parseEmbedded(embedded);
  return mutate(path, (current) => {
    if (JSON.stringify(current.embedded ?? null) === JSON.stringify(clean ?? null)) return null;
    const next: DocMeta = { ...current, updatedAt: Date.now() };
    if (clean) next.embedded = clean; else delete next.embedded;
    return next;
  });
}

/** PDF 日期「D:20190312104500+08'00'」里的年份。 */
export function pdfDateYear(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(?:D:)?(\d{4})/.exec(value.trim());
  return match ? year(Number(match[1])) : undefined;
}

/** 生成工具常把文件名当标题写进去，这类标题不用。 */
function usableTitle(value: unknown): string | undefined {
  const clean = text(value);
  if (!clean) return undefined;
  const stripped = clean.replace(/^Microsoft (?:Word|PowerPoint|Excel) - /i, "");
  if (/^(?:untitled|无标题|title)$/i.test(stripped)) return undefined;
  if (/\.(?:docx?|pptx?|xlsx?|pdf|tex|dvi|indd|pages|key)$/i.test(stripped)) return undefined;
  return stripped;
}

/** pdf.js getMetadata() 的结果换成 EmbeddedMeta。info 优先，XMP 补缺。 */
export function embeddedFromPdf(result: { info?: unknown; metadata?: { get?: (name: string) => unknown } | null } | null | undefined): EmbeddedMeta {
  const info = (result?.info && typeof result.info === "object" ? result.info : {}) as Record<string, unknown>;
  const xmp = (name: string) => {
    try {
      const value = result?.metadata?.get?.(name);
      return Array.isArray(value) ? value.join("; ") : value;
    } catch {
      return undefined;
    }
  };
  return compact({
    title: usableTitle(info.Title) ?? usableTitle(xmp("dc:title")),
    author: text(info.Author) ?? text(xmp("dc:creator")),
    year: pdfDateYear(info.CreationDate) ?? pdfDateYear(xmp("xmp:createdate")),
    subject: text(info.Subject) ?? text(xmp("dc:description")),
  });
}

export type MetaOrigin = "user" | "file" | "name";

export interface EffectiveMeta {
  title: string;
  titleFrom: MetaOrigin;
  author: string | null;
  authorFrom: MetaOrigin | null;
  year: number | null;
  yearFrom: MetaOrigin | null;
  source: string | null;
  rating: number | null;
}

/** 界面显示用的值：用户填的优先，其次文件里读出的，标题最后用文件名。 */
export function effectiveMeta(meta: DocMeta | null, fileName: string): EffectiveMeta {
  const embedded = meta?.embedded;
  const pick = <T,>(user: T | undefined, file: T | undefined): [T | null, MetaOrigin | null] =>
    user !== undefined ? [user, "user"] : file !== undefined ? [file, "file"] : [null, null];
  const [author, authorFrom] = pick(meta?.author, embedded?.author);
  const [yearValue, yearFrom] = pick(meta?.year, embedded?.year);
  const title = meta?.title ?? embedded?.title;
  return {
    title: title ?? fileName.replace(/\.[^.]+$/, ""),
    titleFrom: meta?.title ? "user" : embedded?.title ? "file" : "name",
    author,
    authorFrom,
    year: yearValue,
    yearFrom,
    source: meta?.source ?? null,
    rating: meta?.rating ?? null,
  };
}

/** 读到这么多算读完。 */
export const DONE_PROGRESS = 0.98;

/**
 * 阅读状态：用户选过的为准；没选过时按阅读进度推断（有进度为在读，读到末尾为读完）。
 * 进度只保留最近 20 篇，更早的文档推断为未读。
 */
export function readingStatus(meta: DocMeta | null, progress: Pick<ReadingRecord, "progress" | "page" | "pageCount"> | null | undefined): { status: ReadingStatus; auto: boolean } {
  if (meta?.status) return { status: meta.status, auto: false };
  if (!progress) return { status: "unread", auto: true };
  const finished = progress.progress >= DONE_PROGRESS || (typeof progress.page === "number" && typeof progress.pageCount === "number" && progress.pageCount > 0 && progress.page >= progress.pageCount);
  return { status: finished ? "done" : "reading", auto: true };
}

/** 一篇文档的元数据，随写入刷新。 */
export function useDocMeta(path: string | null): { meta: DocMeta | null; loaded: boolean; error: string | null } {
  const [state, setState] = useState<{ path: string | null; meta: DocMeta | null; loaded: boolean; error: string | null }>({ path, meta: null, loaded: false, error: null });
  useEffect(() => {
    let alive = true;
    setState({ path, meta: null, loaded: false, error: null });
    if (!path) return;
    const load = () => {
      readDocMeta(path)
        .then((meta) => { if (alive) setState({ path, meta, loaded: true, error: null }); })
        .catch((error) => { if (alive) setState({ path, meta: null, loaded: true, error: String((error as Error)?.message ?? error) }); });
    };
    load();
    const unsubscribe = subscribeDocMeta(load);
    return () => { alive = false; unsubscribe(); };
  }, [path]);
  return state.path === path ? { meta: state.meta, loaded: state.loaded, error: state.error } : { meta: null, loaded: false, error: null };
}
