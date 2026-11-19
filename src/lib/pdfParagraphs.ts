// 2.0 D2：PDF 对照翻译的段落。
//
// pdf.js 的文字项只有位置，没有段落。这里先把文字项按行尾标记和基线合成行，
// 再按行距、字号、分栏、句末短行与首行缩进把行合成段落。
// 坐标一律换成「当前显示的页面」里 0..1 的比例，左上角为原点：页面缩放或
// 旋转后整页会重画，段落随之重算，高亮用百分比定位即可。

import type { PdfRect } from "./pdfTypes";

export interface PdfTextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

/** 一行文字与它在页面上的范围（0..1）。 */
export interface PdfLine {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PdfParagraph {
  /** `页码:序号`，同一页重画后序号不变。 */
  id: string;
  page: number;
  /** 规范化后的原文：空白压成一个空格，跨行断词已接上。 */
  text: string;
  /** 每行一个矩形（0..1，显示坐标）。 */
  rects: PdfRect[];
}

/** 与 Rust 侧单段上限（4000 字）留出余量。 */
export const MAX_PARAGRAPH_CHARS = 3_500;

const CJK_END = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。、；：！？）」』》〉”’]$/u;
const CJK_START = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}（「『《〈“‘]/u;
const SENTENCE_END = /[.!?。！？:：…"”’)）]$/u;

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export function normalizeParagraphText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * pdf.js 文字项合成行。toViewport 把 PDF 用户空间的矩形 [x1,y1,x2,y2] 换成
 * 显示坐标（像素）；width、height 是同一显示坐标下的页面尺寸。
 */
export function pdfLinesFromItems(
  items: readonly unknown[],
  toViewport: (rect: [number, number, number, number]) => number[],
  width: number,
  height: number,
): PdfLine[] {
  const lines: PdfLine[] = [];
  let current: PdfLine | null = null;
  const finish = () => {
    if (current && current.text.trim()) lines.push(current);
    current = null;
  };
  const pageWidth = width > 0 ? width : 1;
  const pageHeight = height > 0 ? height : 1;
  for (const raw of items) {
    const item = raw as PdfTextItemLike;
    // 带 type 的是标记内容（beginMarkedContent 等），不是文字。
    if (!item || typeof item.str !== "string") continue;
    if (item.str.length > 0) {
      const t = Array.isArray(item.transform) && item.transform.length >= 6 ? item.transform : [1, 0, 0, 1, 0, 0];
      const size = Math.hypot(t[2], t[3]) || item.height || 0;
      const x = t[4];
      const y = t[5];
      const [a, b, c, d] = toViewport([x, y, x + (item.width ?? 0), y + (item.height || size)]);
      const box = {
        left: clamp01(Math.min(a, c) / pageWidth),
        right: clamp01(Math.max(a, c) / pageWidth),
        top: clamp01(Math.min(b, d) / pageHeight),
        bottom: clamp01(Math.max(b, d) / pageHeight),
      };
      const visible = item.str.trim().length > 0;
      if (current && visible) {
        const line: PdfLine = current;
        // 没有行尾标记但基线明显变了：也是新的一行。
        const lineHeight = Math.max(line.bottom - line.top, box.bottom - box.top, 1e-6);
        const middle = (line.top + line.bottom) / 2;
        if (Math.abs((box.top + box.bottom) / 2 - middle) > lineHeight * 0.6) finish();
      }
      if (!current) {
        current = visible ? { text: "", ...box } : null;
      } else if (visible) {
        const line: PdfLine = current;
        const gap = box.left - line.right;
        if (gap > (box.bottom - box.top) * 0.15 && !/\s$/.test(line.text) && !/^\s/.test(item.str)) line.text += " ";
        line.left = Math.min(line.left, box.left);
        line.right = Math.max(line.right, box.right);
        line.top = Math.min(line.top, box.top);
        line.bottom = Math.max(line.bottom, box.bottom);
      }
      if (current) (current as PdfLine).text += item.str;
    }
    if (item.hasEOL) finish();
  }
  finish();
  return lines;
}

/** OCR 行（已换成显示坐标）转成行。 */
export function lineFromRect(text: string, rect: PdfRect): PdfLine {
  return {
    text,
    left: clamp01(rect.x),
    top: clamp01(rect.y),
    right: clamp01(rect.x + rect.width),
    bottom: clamp01(rect.y + rect.height),
  };
}

/** 两行接起来：英文跨行断词去掉连字符，中日韩文字之间不加空格。 */
export function joinLines(before: string, after: string): string {
  const left = before.replace(/\s+$/, "");
  const right = after.replace(/^\s+/, "");
  if (!left) return right;
  if (!right) return left;
  if (/\p{L}-$/u.test(left) && /^\p{Ll}/u.test(right)) return `${left.slice(0, -1)}${right}`;
  if (CJK_END.test(left) && CJK_START.test(right)) return `${left}${right}`;
  return `${left} ${right}`;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function overlapsHorizontally(a: PdfLine, b: PdfLine): boolean {
  return b.left <= a.right && b.right >= a.left;
}

/** 行合成段落。只保留含字母或文字的段落（页码、纯数字的表格单元不翻译）。 */
export function groupPdfParagraphs(lines: readonly PdfLine[], page: number): PdfParagraph[] {
  const usable = lines.filter((line) => line.text.trim());
  if (usable.length === 0) return [];
  const heights = usable.map((line) => line.bottom - line.top).filter((value) => value > 0);
  const typicalHeight = median(heights);
  const gaps: number[] = [];
  for (let index = 1; index < usable.length; index += 1) {
    const a = usable[index - 1];
    const b = usable[index];
    const gap = b.top - a.bottom;
    if (overlapsHorizontally(a, b) && gap >= -0.5 * typicalHeight && gap < 3 * Math.max(typicalHeight, 1e-6)) gaps.push(gap);
  }
  const typicalGap = median(gaps);

  type Draft = { text: string; left: number; right: number; lines: PdfLine[] };
  const drafts: Draft[] = [];
  let draft: Draft | null = null;
  for (const line of usable) {
    let split = draft === null;
    if (draft) {
      const previous = draft.lines[draft.lines.length - 1];
      const heightA = previous.bottom - previous.top;
      const heightB = line.bottom - line.top;
      const smaller = Math.max(Math.min(heightA, heightB), 1e-6);
      // 栏宽取这一段与下一行的并集：段落只有一行时，靠下一行判断它是不是短行。
      const columnRight = Math.max(draft.right, line.right);
      const width = Math.max(columnRight - Math.min(draft.left, line.left), 1e-6);
      if (line.top < previous.top - 0.5 * smaller) split = true; // 往上跳：换栏或页眉页脚
      else if (!overlapsHorizontally(previous, line)) split = true; // 左右不重叠：另一栏
      else if (line.top - previous.bottom > typicalGap + 0.6 * Math.max(typicalHeight, smaller)) split = true; // 段间距
      else if (Math.max(heightA, heightB) / smaller > 1.25) split = true; // 字号变了：标题与正文
      else if (SENTENCE_END.test(previous.text.trim())
        && (previous.right < columnRight - 0.12 * width || line.left > draft.left + smaller)) split = true; // 句末短行或下一行首行缩进
      else if (draft.text.length + line.text.length > MAX_PARAGRAPH_CHARS) split = true;
    }
    if (split) {
      if (draft) drafts.push(draft);
      draft = { text: line.text, left: line.left, right: line.right, lines: [line] };
    } else if (draft) {
      draft.text = joinLines(draft.text, line.text);
      draft.left = Math.min(draft.left, line.left);
      draft.right = Math.max(draft.right, line.right);
      draft.lines.push(line);
    }
  }
  if (draft) drafts.push(draft);

  const paragraphs: PdfParagraph[] = [];
  for (const item of drafts) {
    const text = normalizeParagraphText(item.text);
    if (text.length < 2 || !/\p{L}/u.test(text)) continue;
    paragraphs.push({
      id: `${page}:${paragraphs.length}`,
      page,
      text,
      rects: item.lines.map((line) => ({ x: line.left, y: line.top, width: line.right - line.left, height: line.bottom - line.top })),
    });
  }
  return paragraphs;
}

/** 页面上一点（0..1）落在哪个段落里；几个段落都包含时取范围最小的。 */
export function paragraphAt(paragraphs: readonly PdfParagraph[], x: number, y: number, pad = 0.004): PdfParagraph | null {
  let best: PdfParagraph | null = null;
  let bestArea = Infinity;
  for (const paragraph of paragraphs) {
    if (paragraph.rects.length === 0) continue;
    const left = Math.min(...paragraph.rects.map((rect) => rect.x)) - pad;
    const top = Math.min(...paragraph.rects.map((rect) => rect.y)) - pad;
    const right = Math.max(...paragraph.rects.map((rect) => rect.x + rect.width)) + pad;
    const bottom = Math.max(...paragraph.rects.map((rect) => rect.y + rect.height)) + pad;
    if (x < left || x > right || y < top || y > bottom) continue;
    const area = (right - left) * (bottom - top);
    if (area < bestArea) {
      best = paragraph;
      bestArea = area;
    }
  }
  return best;
}

/** 要翻译的原文：按页、按段落顺序，去重。 */
export function translatableTexts(pages: ReadonlyArray<{ paragraphs: readonly PdfParagraph[] }>): string[] {
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const page of pages) {
    for (const paragraph of page.paragraphs) {
      if (seen.has(paragraph.text)) continue;
      seen.add(paragraph.text);
      texts.push(paragraph.text);
    }
  }
  return texts;
}
