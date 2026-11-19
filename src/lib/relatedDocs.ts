// 2.0 F4 相关文档：用正在读的内容在知识库里找语义相近的文档和段落。
//
// 检索走全库问答的第一步（library_qa_retrieve）：只在本机检索，本机向量加文字匹配，
// 不调用任何模型。这里只放纯函数：取查询文字、给结果分组。

import type { Evidence } from "./knowledgeTypes";

/** 查询文字上限，低于全库问答的问题上限（2000 字）。 */
export const RELATED_QUERY_CHARS = 1_200;
/** 列出的相关文档与段落数。 */
export const RELATED_DOCS = 6;
export const RELATED_PASSAGES = 6;

const BLOCK_SELECTOR = "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, pre, figcaption, .textLayer > span, [data-paragraph]";
const MAX_BLOCKS = 4_000;

/**
 * 阅读区里当前能看见的文字。只取与视口相交的段落；一段都没有时取开头的文字。
 * viewport 默认是窗口，测试可以传入固定的范围。
 */
export function visibleText(root: ParentNode | null, maxChars = RELATED_QUERY_CHARS, viewport?: { top: number; bottom: number }): string {
  if (!root) return "";
  const top = viewport?.top ?? 0;
  const bottom = viewport?.bottom ?? (typeof window === "undefined" ? Infinity : window.innerHeight);
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)).slice(0, MAX_BLOCKS);
  const parts: string[] = [];
  let length = 0;
  const take = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    parts.push(clean);
    length += clean.length + 1;
  };
  for (const block of blocks) {
    if (length >= maxChars) break;
    // 外层段落已经取过时跳过里面的块（列表里的段落、表格里的段落）。
    if (block.parentElement?.closest(BLOCK_SELECTOR) && parts.length > 0) continue;
    const rect = block.getBoundingClientRect();
    const hasBox = rect.height > 0 || rect.width > 0;
    if (hasBox && rect.bottom > top && rect.top < bottom) take(block.textContent ?? "");
  }
  if (parts.length === 0) {
    for (const block of blocks) {
      if (length >= maxChars) break;
      if (block.parentElement?.closest(BLOCK_SELECTOR) && parts.length > 0) continue;
      take(block.textContent ?? "");
    }
  }
  if (parts.length === 0) take((root as Element).textContent ?? "");
  return parts.join("\n").slice(0, maxChars);
}

/** 查询文字：标题放在最前面，再接正在读的内容。 */
export function relatedQuery(title: string, text: string): string {
  return [title.trim(), text.trim()].filter(Boolean).join("\n").slice(0, RELATED_QUERY_CHARS);
}

export interface RelatedDoc {
  path: string;
  fileName: string;
  /** 命中的段落数。 */
  hits: number;
  /** 排名最靠前的一段。 */
  best: Evidence;
}

const normPath = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * 按文档分组，去掉当前文档。证据已经按相关度排好序，组的顺序按每篇的第一段。
 * 段落列表同样去掉当前文档，同一段只出现一次。
 */
export function groupRelated(evidence: Evidence[], currentPath: string | null): { docs: RelatedDoc[]; passages: Evidence[] } {
  const current = currentPath ? normPath(currentPath) : null;
  const others = evidence.filter((item) => normPath(item.path) !== current);
  const byPath = new Map<string, RelatedDoc>();
  for (const item of others) {
    const key = normPath(item.path);
    const found = byPath.get(key);
    if (found) found.hits += 1;
    else byPath.set(key, { path: item.path, fileName: item.fileName, hits: 1, best: item });
  }
  const seen = new Set<string>();
  const passages: Evidence[] = [];
  for (const item of others) {
    const key = `${normPath(item.path)}\u0000${item.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    passages.push(item);
    if (passages.length >= RELATED_PASSAGES) break;
  }
  return { docs: [...byPath.values()].slice(0, RELATED_DOCS), passages };
}

/** 段落摘要：去掉多余空白，截到 limit 字。 */
export function snippet(text: string, limit = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : clean;
}
