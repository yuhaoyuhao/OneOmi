// 文档导图（2.0 B3）与摘录三视图同步（B2）。
//
// 章节骨架来自本机索引（knowledge_outline）：Markdown 标题、PDF 目录，PDF 没有目录时按页。
// 摘录就是标注本身：导图节点只是标注的另一种显示方式，改想法、设卡片都写回 annotations.json，
// 原文高亮、卡片和导图订阅同一份数据，所以三处一起变化。
// 用户拖动摘录到别的章节时，只记「摘录 id → 章节」，存在应用数据的 mindmaps.json，不改标注位置。
import { strToU8, zipSync } from "fflate";
import type { Annotation } from "./annotations";
import { createJsonStore, createSerialQueue } from "./jsonStore";
import type { ReadingSource } from "./readingAiTypes";
import { isRecord } from "./storageValidators";

export interface OutlineSection {
  id: string;
  heading: string;
  /** 从最外层到本节的标题，最后一项是本节自己。 */
  headingPath: string[];
  pages: number[];
}

export interface DocumentOutline {
  fileName: string;
  documentHash: string;
  sections: OutlineSection[];
  /** 与请求里的摘录一一对应：所属章节的 id；找不到时为 null。 */
  placements: Array<string | null>;
}

export interface OutlineRequest {
  path: string;
  sources: ReadingSource[];
}

/** 「未归入章节」分组的键。 */
export const UNPLACED_KEY = "__unplaced__";
/** 章节数超过这个值时，默认只显示有摘录的章节。 */
export const MANY_CHAPTERS = 40;

export interface MindmapChapter {
  /** 标题路径拼成的键；同一路径被拆成几节时合成一个节点。 */
  key: string;
  title: string;
  depth: number;
  sectionIds: string[];
  pages: number[];
  children: MindmapChapter[];
  excerpts: Annotation[];
}

export interface MindmapTree {
  title: string;
  chapters: MindmapChapter[];
  unplaced: Annotation[];
  total: number;
}

export function chapterKey(path: readonly string[]): string {
  return path.join("\u001f");
}

function byPosition(a: Annotation, b: Annotation): number {
  return (a.pdf?.page ?? 0) - (b.pdf?.page ?? 0) || a.start - b.start || a.createdAt - b.createdAt;
}

/**
 * 把章节和摘录组成树。
 * - 章节的父节点是前面出现过的、标题路径最长的前缀；
 * - 摘录先看用户的移动记录，再看索引定位，都没有时放进「未归入章节」。
 */
export function buildMindmap(
  title: string,
  sections: readonly OutlineSection[],
  annotations: readonly Annotation[],
  placements: ReadonlyMap<string, string | null>,
  moves: Readonly<Record<string, string>> = {},
): MindmapTree {
  const byKey = new Map<string, MindmapChapter>();
  const bySection = new Map<string, MindmapChapter>();
  const roots: MindmapChapter[] = [];
  for (const section of sections) {
    const path = section.headingPath.length ? section.headingPath : [section.heading];
    const key = chapterKey(path);
    let chapter = byKey.get(key);
    if (chapter) {
      chapter.sectionIds.push(section.id);
      chapter.pages = [...new Set([...chapter.pages, ...section.pages])].sort((a, b) => a - b);
    } else {
      let parent: MindmapChapter | undefined;
      for (let length = path.length - 1; length > 0 && !parent; length -= 1) parent = byKey.get(chapterKey(path.slice(0, length)));
      chapter = {
        key,
        title: path[path.length - 1]?.trim() || "（无标题）",
        depth: parent ? parent.depth + 1 : 0,
        sectionIds: [section.id],
        pages: section.pages.slice(),
        children: [],
        excerpts: [],
      };
      byKey.set(key, chapter);
      (parent ? parent.children : roots).push(chapter);
    }
    bySection.set(section.id, chapter);
  }
  const unplaced: Annotation[] = [];
  for (const annotation of annotations.slice().sort(byPosition)) {
    const moved = moves[annotation.id];
    if (moved === UNPLACED_KEY) { unplaced.push(annotation); continue; }
    const target = (moved ? byKey.get(moved) : undefined) ?? bySection.get(placements.get(annotation.id) ?? "");
    if (target) target.excerpts.push(annotation);
    else unplaced.push(annotation);
  }
  return { title, chapters: roots, unplaced, total: annotations.length };
}

/** 章节及其下级章节里的摘录总数。 */
export function excerptCount(chapter: MindmapChapter): number {
  return chapter.excerpts.length + chapter.children.reduce((sum, child) => sum + excerptCount(child), 0);
}

/** 只保留自己或下级有摘录的章节。 */
export function pruneEmpty(chapters: readonly MindmapChapter[]): MindmapChapter[] {
  return chapters
    .filter((chapter) => excerptCount(chapter) > 0)
    .map((chapter) => ({ ...chapter, children: pruneEmpty(chapter.children) }));
}

export function flattenChapters(chapters: readonly MindmapChapter[]): MindmapChapter[] {
  return chapters.flatMap((chapter) => [chapter, ...flattenChapters(chapter.children)]);
}

/** 摘录现在所在的章节键；在「未归入章节」里时为 UNPLACED_KEY。 */
export function chapterOf(tree: MindmapTree, annotationId: string): string {
  const found = flattenChapters(tree.chapters).find((chapter) => chapter.excerpts.some((item) => item.id === annotationId));
  return found?.key ?? UNPLACED_KEY;
}

// ───────── 移动记录 ─────────

export const MINDMAP_FILE = "mindmaps.json";
const MAX_DOCUMENTS = 2_000;
const MAX_MOVES = 5_000;

interface MindmapEntry {
  moves: Record<string, string>;
  updatedAt: number;
}

interface MindmapDocument {
  version: 1;
  documents: Record<string, MindmapEntry>;
}

export class MindmapStorageError extends Error {
  readonly code = "invalid-mindmap-data";
  constructor(message: string) {
    super(message);
    this.name = "MindmapStorageError";
  }
}

const fail = (message: string) => new MindmapStorageError(message);

function parseDocument(parsed: unknown): MindmapDocument {
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.documents)) throw fail(`${MINDMAP_FILE} 格式版本不受支持`);
  const documents: Record<string, MindmapEntry> = {};
  for (const [path, entry] of Object.entries(parsed.documents)) {
    if (!isRecord(entry) || !isRecord(entry.moves) || typeof entry.updatedAt !== "number") throw fail(`${MINDMAP_FILE} 中「${path}」的记录无效`);
    const moves: Record<string, string> = {};
    for (const [id, key] of Object.entries(entry.moves)) {
      if (typeof key !== "string" || !key) throw fail(`${MINDMAP_FILE} 中「${path}」的移动记录无效`);
      moves[id] = key;
    }
    documents[path] = { moves, updatedAt: entry.updatedAt };
  }
  return { version: 1, documents };
}

const queue = createSerialQueue();
const store = createJsonStore<MindmapDocument>({
  file: MINDMAP_FILE,
  queue,
  createError: fail,
  empty: () => ({ version: 1, documents: {} }),
  parse: parseDocument,
});

export async function readMindmapMoves(path: string): Promise<Record<string, string>> {
  return { ...((await store.read()).documents[path]?.moves ?? {}) };
}

/**
 * 把一条摘录移到某个章节（或「未归入章节」）；target 为 null 时恢复自动归属。
 * liveIds 给出时，顺便删掉已经不存在的摘录的记录。返回这篇文档的全部移动记录。
 */
export function setMindmapMove(
  path: string,
  annotationId: string,
  target: string | null,
  liveIds?: ReadonlySet<string>,
  now = Date.now(),
): Promise<Record<string, string>> {
  return queue(async () => {
    if (!path || !annotationId) throw fail("导图移动记录缺少文档或摘录");
    const stored = await store.open();
    const documents = { ...stored.document.documents };
    const moves = { ...(documents[path]?.moves ?? {}) };
    if (target) moves[annotationId] = target;
    else delete moves[annotationId];
    if (liveIds) for (const id of Object.keys(moves)) if (!liveIds.has(id)) delete moves[id];
    if (Object.keys(moves).length > MAX_MOVES) throw fail(`一篇文档最多记录 ${MAX_MOVES} 次移动`);
    if (Object.keys(moves).length) documents[path] = { moves, updatedAt: now };
    else delete documents[path];
    const kept = Object.entries(documents).sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, MAX_DOCUMENTS);
    await stored.write({ version: 1, documents: Object.fromEntries(kept) });
    return { ...moves };
  });
}

// ───────── 导出 ─────────

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function excerptLabel(annotation: Annotation): string {
  return `${oneLine(annotation.quote)}${annotation.pdf ? `（第 ${annotation.pdf.page} 页）` : ""}`;
}

function excerptMarkdown(annotation: Annotation): string[] {
  const lines = [`- ${excerptLabel(annotation)}`];
  const note = annotation.note.trim();
  if (note) lines.push(...note.split(/\r?\n/).map((line, index) => `  ${index === 0 ? "- 想法：" : "  "}${line}`));
  if (annotation.tags?.length) lines.push(`  - 标签：${annotation.tags.map((tag) => `#${tag.replace(/\s+/g, "-")}`).join(" ")}`);
  return lines;
}

/** 标题写章节层级（最深到六级），摘录写成列表，想法和标签是下一级。 */
export function mindmapMarkdown(tree: MindmapTree, options: { onlyWithExcerpts?: boolean } = {}): string {
  const chapters = options.onlyWithExcerpts ? pruneEmpty(tree.chapters) : tree.chapters;
  const lines = [`# ${oneLine(tree.title)}`, ""];
  const visit = (chapter: MindmapChapter) => {
    lines.push(`${"#".repeat(Math.min(6, chapter.depth + 2))} ${oneLine(chapter.title)}`, "");
    if (chapter.excerpts.length) lines.push(...chapter.excerpts.flatMap(excerptMarkdown), "");
    chapter.children.forEach(visit);
  };
  chapters.forEach(visit);
  if (tree.unplaced.length) lines.push("## 未归入章节", "", ...tree.unplaced.flatMap(excerptMarkdown), "");
  return lines.join("\n").trimEnd() + "\n";
}

interface XmindTopicJson {
  id: string;
  class: "topic";
  title: string;
  notes?: { plain: { content: string } };
  labels?: string[];
  children?: { attached: XmindTopicJson[] };
  structureClass?: string;
}

/** XMind（2020 及以后）的 content.json：一个画布，根主题是文档名，章节和摘录是分支，想法写进备注。 */
export function mindmapXmindContent(tree: MindmapTree, options: { onlyWithExcerpts?: boolean } = {}): unknown[] {
  let counter = 0;
  const id = () => `oneomi-${(++counter).toString(36).padStart(6, "0")}`;
  const topic = (title: string, children: XmindTopicJson[], extra: Partial<XmindTopicJson> = {}): XmindTopicJson => ({
    id: id(),
    class: "topic",
    title,
    ...extra,
    ...(children.length ? { children: { attached: children } } : {}),
  });
  const excerptTopic = (annotation: Annotation): XmindTopicJson => {
    const note = annotation.note.trim();
    return topic(excerptLabel(annotation), [], {
      ...(note ? { notes: { plain: { content: note } } } : {}),
      ...(annotation.tags?.length ? { labels: annotation.tags.slice() } : {}),
    });
  };
  const chapterTopic = (chapter: MindmapChapter): XmindTopicJson =>
    topic(oneLine(chapter.title), [...chapter.excerpts.map(excerptTopic), ...chapter.children.map(chapterTopic)]);
  const chapters = options.onlyWithExcerpts ? pruneEmpty(tree.chapters) : tree.chapters;
  const branches = chapters.map(chapterTopic);
  if (tree.unplaced.length) branches.push(topic("未归入章节", tree.unplaced.map(excerptTopic)));
  const root = topic(oneLine(tree.title), branches, { structureClass: "org.xmind.ui.logic.right" });
  return [{ id: id(), class: "sheet", title: oneLine(tree.title), rootTopic: root }];
}

/** 打包成 .xmind（zip）：content.json、metadata.json、manifest.json。 */
export function mindmapXmind(tree: MindmapTree, options: { onlyWithExcerpts?: boolean } = {}): Uint8Array {
  const files = {
    "content.json": strToU8(JSON.stringify(mindmapXmindContent(tree, options))),
    "metadata.json": strToU8(JSON.stringify({ creator: { name: "OneOmi" } })),
    "manifest.json": strToU8(JSON.stringify({ "file-entries": { "content.json": {}, "metadata.json": {} } })),
  };
  return zipSync(files, { level: 6 });
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}
