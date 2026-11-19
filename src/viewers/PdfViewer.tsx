/** PDF viewer: canvas + selectable text + persistent page/hash anchored notes. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, MouseEvent as ReactMouseEvent } from "react";
import { confirm as confirmDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask, TextContent } from "pdfjs-dist/types/src/display/api";
import type { ReadingAiLaunch, ReadingSource } from "../lib/readingAiTypes";
import { useReadingPresets, type ReadingPreset } from "../lib/readingPresets";
import {
  createAnnotation,
  deleteAnnotation,
  readAnnotations,
  subscribeAnnotations,
  updateAnnotation,
  type Annotation,
} from "../lib/annotations";
import type { PdfAnchor, PdfOcrResult, PdfRect } from "../lib/pdfTypes";
import { api } from "../lib/api";
import { hasPdfImageOperators, mergePdfTextAndOcr, type PdfTextSourceSpan } from "../lib/documentExtraction";
import { openPdfSource, type PdfSource } from "../lib/pdfSource";
import { registerPdfSession, type PdfSessionLease } from "../lib/pdfSessions";
import { fileNameOf, useReadingProgress } from "../lib/readingProgress";
import { useReadingPalette } from "../lib/readerSettings";
import { ImageLightbox } from "../components/ImageLightbox";
import { PdfThumbnail } from "../components/PdfThumbnail";
import { HighlightColorPicker, SelectionToolbar } from "../components/SelectionToolbar";
import { LookupPopover } from "../components/LookupPopover";
import { lookupContext, type LookupRequest } from "../lib/vocabulary";
import { annotationStyleClass, type AnchorRect, type HighlightColor } from "../lib/selectionToolbar";
import { bilingualSurfaceChanged, registerBilingualSurface, useBilingualMode } from "../lib/bilingual";
import { groupPdfParagraphs, lineFromRect, paragraphAt, pdfLinesFromItems, translatableTexts, type PdfParagraph } from "../lib/pdfParagraphs";
import { PdfBilingualPane, type PdfParagraphPage } from "./PdfBilingualPane";
import { useSecondaryViewer } from "../lib/viewerRole";
import { scrollMotion } from "../lib/motion";
import "./pdf.css";

/* 缩放范围与步长。范围 50%–400% 是用户明确选定的；菜单命令与页面右下角的
 * 控件共用这组常量，否则两个入口会顶到不同的天花板。 */
const PDF_ZOOM_MIN = 0.5;
const PDF_ZOOM_MAX = 4;
const PDF_ZOOM_STEP = 1.25;
/** zoom 是相对「适宽」的倍率；整页/实际大小会把它设到 0.5 以下。 */
const clampZoom = (value: number): number => Math.max(0.1, Math.min(8, value));

// İ 等字符的小写会变长；逐码元折叠保持偏移与原文 1:1，高亮才不会错位。
function foldForSearch(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const lower = text[i].toLowerCase();
    out += lower.length === 1 ? lower : lower[0];
  }
  return out;
}

interface Props {
  path: string;
  /** Actual PDF bytes when the displayed identity is another local document. */
  sourcePath?: string;
  page: number;
  onPageCount?: (n: number) => void;
  onPageChange?: (n: number) => void;
  /**
   * 连续滚动导致的页码同步。
   * 🔴 与 onPageChange 分开：滚动并没有"离开当前内容"，走翻页那条路
   *    会弹出「离开当前内容？」——用户往下滚一页被问一次，纯属打扰。
   */
  onVisiblePageChange?: (n: number) => void;
  registerZoom?: (fn: (z: number) => void) => void;
  onTextPage?: (n: number, text: string) => void;
  focusAnnotationId?: string;
  focusSource?: ReadingSource;
  focusExpectedHash?: string;
  onReadingAi?: (launch: ReadingAiLaunch) => void;
  onOpenCards?: () => void;
  onDraftChange?: (dirty: boolean) => void;
  onSavingChange?: (saving: boolean) => void;
}

type PdfPageState = {
  page: number;
  hash: string;
  generation: number;
  pageProxy: PDFPageProxy;
  root: HTMLDivElement;
  textLayer: HTMLDivElement;
  text: string;
  source: "text" | "ocr" | "mixed";
  sourceSpans: PdfTextSourceSpan[];
  /** 2.0 D2：按行距与字号合成的段落，坐标是本次显示的页面比例。 */
  paragraphs: PdfParagraph[];
  ocrConfidence?: number;
  renderTask: RenderTask;
  textLayerInstance?: { cancel?: () => void; cleanup?: () => void };
};

type PdfDocState = { pdf: PDFDocumentProxy; hash: string; generation: number; realPath: string; session: PdfSessionLease };

type PdfPasswordPrompt = { generation: number; path: string; incorrect: boolean };

type PdfPasswordRequest = {
  generation: number;
  path: string;
  loadingTask: PDFDocumentLoadingTask;
  updatePassword: (password: string) => void;
  cancel: () => void;
};

/** 整篇 OCR 的进度与结果。text 是逐页追加的纯文本，用于预览和导出。 */
/**
 * 整篇 OCR 的进度。
 * 🔴 文本不放进 state：进度每页更新一次，若每次都带上全量文本，
 *    几百页下来就是几百次全量字符串拼接与整块文本重渲染（平方级）。
 *    文本留在 ref 里，只有真正要显示或保存时才读。
 */
type OcrBatchState = {
  total: number;
  done: number;
  nativePages: number;
  ocrPages: number;
  failedPages: number;
  textLength: number;
  running: boolean;
  canceled: boolean;
};

/**
 * 页面布局。
 * - single：一次只渲染一页（默认，保持既有行为与内存占用）
 * - double：并排两页，学术对照/跨页校对用
 * - scroll：纵向连续翻页，只保留当前页附近的窗口
 * - scroll-double：双页并排 + 纵向连续，跨页图与对照阅读都能一路往下读
 *
 * 🔴 scroll 没有做成「把全部页铺进 DOM 再懒渲染」，是因为本 viewer 的每页
 *    都可能触发一次离线 OCR（扫描件路径）。铺满 N 页 = N 次 OCR，
 *    长文档会直接把首屏卡死。窗口化既保住连续观感，又把 OCR 压在可见范围。
 */
type PdfLayout = "single" | "double" | "scroll" | "scroll-double";

const isContinuousLayout = (layout: PdfLayout): boolean =>
  layout === "scroll" || layout === "scroll-double";

/** 并排时每行几页。 */
const layoutColumns = (layout: PdfLayout): 1 | 2 =>
  layout === "double" || layout === "scroll-double" ? 2 : 1;

/**
 * 一页在双页版面里占哪一列。
 *
 * 🔴 **列位置只由 JS 决定**，CSS 只按 data-col 排版：CSS 里再写一套
 *    页码奇偶判断，两处迟早对不上（页序一改就错位）。
 *
 * 两种双页模式的分组方式**故意不同**：
 *   · 翻页双页是滑动窗口 (N-1, N)：每翻一页内容都变，符合"翻页"的直觉；
 *   · 连续双页是装订分组 (1,2)、(3,4)……：版面固定成行，像摊开的书。
 */
type SpreadColumn = "left" | "right";

function spreadColumn(pageNumber: number): SpreadColumn {
  return pageNumber % 2 === 1 ? "left" : "right";
}

/**
 * 每页的 fit 比例（缩放 100% 时的 CSS 宽度比例）。
 * 渲染与占位高度必须用同一个口径，否则预留高度和实际页高对不上，
 * 滚动条长度会一路跳。
 */
function pageFitScale(
  hostWidth: number,
  columns: number,
  intrinsicWidth: number,
  viewportHeight?: number,
  intrinsicHeight?: number,
): { width: number; page: number } {
  const available = Math.max(240, (hostWidth - 32) / columns);
  const width = Math.max(0.2, Math.min(1.6, available / intrinsicWidth));
  if (!viewportHeight || !intrinsicHeight) return { width, page: width };
  // 阅读区高度扣掉导航条与上下留白；整页模式取宽高比例的较小值。
  const availableHeight = Math.max(240, viewportHeight - 96);
  const page = Math.max(0.2, Math.min(width, availableHeight / intrinsicHeight));
  return { width, page };
}

type PdfFitMode = "width" | "page" | "actual" | "custom";

type PdfOutlineItem = {
  title: string;
  page: number | null;
  items: PdfOutlineItem[];
};

type PdfSearchHit = { page: number; start: number; end: number; text: string };


type SelectionState = {
  page: number;
  quote: string;
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  rects: PdfRect[];
  textSource: "text" | "ocr";
  left: number;
  top: number;
  /** 选区的副本：工具条滚动时据此重新定位。 */
  range?: Range;
};

/** 选区在视口里的位置；选区所在的文字层已重绘时返回 null。 */
function rangeAnchor(range: Range | undefined): AnchorRect | null {
  if (!range) return null;
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return null;
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

const OCR_LONG_EDGE = 2200;
const OCR_MAX_PIXELS = 6_000_000;
/**
 * 显示路径的位图像素上限。fit ≤ 1.6、zoom ≤ 4、dpr ≤ 2 → scale 最高能到 12.8，
 * 一张 A4 就是 1080×1400 放大 12.8 倍 ≈ 2.5 亿像素，单张 canvas 就是 GB 级，
 * 直接把 WebView 拖死。OCR 路径早有这条限制，显示路径漏了。
 * 与 OCR 同一量级；超限时只降位图分辨率，CSS 尺寸不变（浏览器拉伸显示）。
 */
const RENDER_MAX_PIXELS = 6_000_000;
const CONTEXT_CHARS = 160;
/** 搜索结果上限。再多侧栏就刷不动了，截断后明确告诉用户。 */
const SEARCH_MAX_HITS = 500;

function errorText(error: unknown): string {
  return String((error as { message?: unknown } | null)?.message ?? error);
}

/** 释放一页的 worker 侧资源。cleanup 在已完成的页上会抛，吞掉即可。 */
function releasePage(page: PDFPageProxy | undefined | null): void {
  if (!page) return;
  try { page.cleanup(); } catch { /* already cleaned up */ }
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
}

function normalizeRect(rect: DOMRect, pageRect: DOMRect): PdfRect | null {
  if (pageRect.width <= 0 || pageRect.height <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  const x = clamp((rect.left - pageRect.left) / pageRect.width);
  const y = clamp((rect.top - pageRect.top) / pageRect.height);
  const right = clamp((rect.right - pageRect.left) / pageRect.width);
  const bottom = clamp((rect.bottom - pageRect.top) / pageRect.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * 🔴 把「当前显示坐标系」下的矩形换算回「文档原生坐标系」。
 *
 * 页面旋转后，选区归一化出来的是旋转坐标系的值；直接存盘，下次以 0°
 * 打开就会错位到别处 —— 而且是那种"看着还在那附近"的错位，更难发现。
 *
 * 推导（顺时针 90°，旧页 (W,H) → 新页 (H,W)，左上为原点）：
 *   旧点 (px,py) → 新点 (py, W-px)
 *   归一化后新 (x',y') = (y, 1-x)，故反解为 x = 1-y'、y = x'，
 *   矩形随之互换宽高。其余角度同理。
 */
function rectToDocumentSpace(rect: PdfRect, rotation: number): PdfRect {
  const turn = ((Math.round(rotation / 90) % 4) + 4) % 4;
  switch (turn) {
    case 1: // 显示为顺时针 90°：反解即逆时针 90°
      return { x: 1 - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width };
    case 2:
      return { x: 1 - rect.x - rect.width, y: 1 - rect.y - rect.height, width: rect.width, height: rect.height };
    case 3:
      return { x: rect.y, y: 1 - rect.x - rect.width, width: rect.height, height: rect.width };
    default:
      return rect;
  }
}

/**
 * rectToDocumentSpace 的逆变换：把存盘的文档坐标画回当前显示方向。
 * 🔴 存与取必须成对。少了这一步，旋转状态下打开一条**之前**划的标注，
 *    它会停在页面的另一个位置 —— 而且刚好还落在某一页的范围之内，
 *    看着"大致在那儿"，比明显错位更难被发现。
 */
function rectFromDocumentSpace(rect: PdfRect, rotation: number): PdfRect {
  const turn = ((Math.round(rotation / 90) % 4) + 4) % 4;
  switch (turn) {
    case 1:
      return { x: rect.y, y: 1 - rect.x - rect.width, width: rect.height, height: rect.width };
    case 2:
      return { x: 1 - rect.x - rect.width, y: 1 - rect.y - rect.height, width: rect.width, height: rect.height };
    case 3:
      return { x: 1 - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width };
    default:
      return rect;
  }
}

function sameRect(a: PdfRect, b: PdfRect): boolean {
  return Math.abs(a.x - b.x) < 0.0005 && Math.abs(a.y - b.y) < 0.0005
    && Math.abs(a.width - b.width) < 0.0005 && Math.abs(a.height - b.height) < 0.0005;
}

function uniqueRects(rects: PdfRect[]): PdfRect[] {
  return rects.filter((rect, index) => rects.findIndex((other) => sameRect(rect, other)) === index);
}

function textNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) nodes.push(node as Text);
  return nodes;
}

/** Works for a Text endpoint as well as a Range endpoint on an element. */
function pointToOffset(root: Node, node: Node, offset: number): number {
  const range = document.createRange();
  range.selectNodeContents(root);
  try { range.setEnd(node, Math.max(0, Math.min(offset, node.nodeType === Node.TEXT_NODE ? node.textContent?.length ?? 0 : node.childNodes.length))); }
  catch { return 0; }
  return range.toString().length;
}

function rangeForOffsets(root: Node, start: number, end: number): Range | null {
  const nodes = textNodes(root);
  let cursor = 0;
  let startNode: Text | null = null;
  let endNode: Text | null = null;
  let startOffset = 0;
  let endOffset = 0;
  for (const node of nodes) {
    const next = cursor + node.data.length;
    if (!startNode && start >= cursor && start <= next) {
      startNode = node;
      startOffset = start - cursor;
    }
    if (end >= cursor && end <= next) {
      endNode = node;
      endOffset = end - cursor;
      break;
    }
    cursor = next;
  }
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

function annotationPdf(annotation: Annotation): PdfAnchor | undefined {
  return annotation.pdf;
}

function annotationMatches(annotation: Annotation, selection: SelectionState, hash: string): boolean {
  const anchor = annotationPdf(annotation);
  return annotation.path.length > 0 && !!anchor
    && anchor.page === selection.page && anchor.documentHash === hash
    && annotation.quote === selection.quote && annotation.start === selection.start && annotation.end === selection.end;
}

function annotationOverlaps(annotation: Annotation, selection: SelectionState, hash: string): boolean {
  const anchor = annotationPdf(annotation);
  return !!anchor && anchor.page === selection.page && anchor.documentHash === hash
    && annotation.start < selection.end && selection.start < annotation.end;
}

function cacheName(hash: string, page: number): string {
  return `pdf-ocr-${hash}-${page}.json`;
}

/**
 * 连续布局下记下「视口顶部落在哪一页、偏移多少」。
 *
 * 侧栏开合、窗口缩放都会重建全部 slot；不把位置接回去，页面就会从
 * 正在读的那一段跳走 —— 用户看到的就是"点一下目录，正文全乱了"。
 * jsdom 里没有真实排版，矩形全为 0，此时返回 null 走原路径即可。
 */
function readScrollAnchor(
  shell: HTMLElement | null,
  host: HTMLElement,
): { page: number; offset: number } | null {
  if (!shell) return null;
  const shellTop = shell.getBoundingClientRect().top;
  let best: { page: number; offset: number } | null = null;
  let upcoming: { page: number; offset: number } | null = null;
  for (const slot of host.querySelectorAll<HTMLElement>(".omi-pdf-page-slot[data-page]")) {
    const offset = slot.getBoundingClientRect().top - shellTop;
    if (!Number.isFinite(offset)) continue;
    const page = Number(slot.dataset.page);
    if (!Number.isFinite(page)) continue;
    if (offset <= 48) {
      // 视口顶部所在的那一页：取最靠下（offset 最大）的一个。
      if (!best || offset > best.offset) best = { page, offset };
    } else if (!upcoming || offset < upcoming.offset) {
      // 还没进视口的第一页：没有它的话，一次侧栏开合就把滚动位置整个丢掉。
      upcoming = { page, offset };
    }
  }
  return best ?? upcoming;
}

function restoreScrollAnchor(
  shell: HTMLElement | null,
  slots: Map<number, HTMLDivElement>,
  anchor: { page: number; offset: number } | null,
): void {
  if (!shell || !anchor) return;
  const slot = slots.get(anchor.page);
  if (!slot) return;
  const delta = slot.getBoundingClientRect().top - shell.getBoundingClientRect().top - anchor.offset;
  if (Number.isFinite(delta) && Math.abs(delta) > 1) shell.scrollTop += delta;
}

function validRect(value: unknown): value is PdfRect {
  if (!value || typeof value !== "object") return false;
  const rect = value as Record<string, unknown>;
  const numbers = [rect.x, rect.y, rect.width, rect.height];
  return numbers.every((number) => typeof number === "number" && Number.isFinite(number))
    && (rect.x as number) >= 0 && (rect.y as number) >= 0
    && (rect.width as number) > 0 && (rect.height as number) > 0
    && (rect.x as number) + (rect.width as number) <= 1.000001
    && (rect.y as number) + (rect.height as number) <= 1.000001;
}

function isOcrResult(value: unknown): value is PdfOcrResult {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.width !== "number" || !Number.isFinite(record.width) || record.width <= 0
    || typeof record.height !== "number" || !Number.isFinite(record.height) || record.height <= 0 || !Array.isArray(record.lines)) return false;
  return record.lines.every((line) => {
    if (!line || typeof line !== "object") return false;
    const item = line as Record<string, unknown>;
    return typeof item.text === "string" && item.text.length > 0
      && typeof item.confidence === "number" && Number.isFinite(item.confidence) && item.confidence >= 0 && item.confidence <= 1
      && validRect(item.rect);
  });
}

function ocrAverageConfidence(ocr: PdfOcrResult | null): number | undefined {
  if (!ocr || ocr.lines.length === 0) return undefined;
  return ocr.lines.reduce((sum, line) => sum + line.confidence, 0) / ocr.lines.length;
}

/** OCR has top-left normalized rectangles, so it intentionally does not use pdf.js TextLayer transforms. */
function createOcrTextLayer(root: HTMLDivElement, ocr: PdfOcrResult, targetLayer?: HTMLDivElement, rotation = 0): HTMLDivElement {
  const layer = targetLayer ?? document.createElement("div");
  if (!targetLayer) {
    layer.className = "omi-pdf-text-layer omi-pdf-ocr-text-layer";
    layer.style.width = "100%";
    layer.style.height = "100%";
    root.appendChild(layer);
  } else {
    layer.classList.add("omi-pdf-ocr-text-layer");
  }
  const pageWidth = root.clientWidth || Number.parseFloat(root.style.width) || 100;
  const pageHeight = root.clientHeight || Number.parseFloat(root.style.height) || 100;
  for (const line of ocr.lines) {
    // OCR 位图按页面自身 /Rotate 渲染；这里要再叠加用户旋转。
    const rect = rotation === 0 ? line.rect : rectFromDocumentSpace(line.rect, rotation);
    const span = document.createElement("span");
    span.textContent = line.text;
    span.style.left = `${rect.x * 100}%`;
    span.style.top = `${rect.y * 100}%`;
    const targetWidth = rect.width * pageWidth;
    span.style.width = "max-content";
    span.style.height = `${rect.height * 100}%`;
    span.style.fontSize = `${Math.max(8, rect.height * pageHeight * 0.76)}px`;
    span.style.lineHeight = "1";
    layer.appendChild(span);
    // Measure the actual glyph run, then scale it to the OCR box. A font
    // fallback must not make the selectable text drift away from its box.
    const naturalWidth = span.getBoundingClientRect().width || span.scrollWidth || targetWidth;
    // Keep the natural box width and scale the glyph run itself; setting the
    // target width first would scale the box twice.
    span.style.width = `${naturalWidth}px`;
    span.style.transformOrigin = "left top";
    span.style.transform = `scaleX(${naturalWidth > 0 ? targetWidth / naturalWidth : 1})`;
    span.dataset.ocrConfidence = String(line.confidence);
  }
  return layer;
}

/** PDF 用户空间的矩形换成显示坐标；测试里的替身视口没有换算函数时按 y 轴翻转。 */
function viewportRect(viewport: { width: number; height: number }, rect: [number, number, number, number]): number[] {
  const convert = (viewport as { convertToViewportRectangle?: (value: number[]) => number[] }).convertToViewportRectangle;
  return typeof convert === "function"
    ? convert.call(viewport, rect)
    : [rect[0], viewport.height - rect[1], rect[2], viewport.height - rect[3]];
}

function pdfAnchorFor(page: number, hash: string, source: "text" | "ocr", rects: PdfRect[]): PdfAnchor {
  return { page, documentHash: hash, textSource: source, rects };
}

function sourceForRange(state: PdfPageState, start: number, end: number): "text" | "ocr" {
  return state.sourceSpans.some((span) => span.source === "ocr" && span.start < end && start < span.end) ? "ocr" : "text";
}

export function PdfViewer({
  path,
  sourcePath,
  page,
  onPageCount,
  onPageChange,
  onVisiblePageChange,
  registerZoom,
  onTextPage,
  focusAnnotationId,
  focusSource,
  focusExpectedHash,
  onReadingAi,
  onOpenCards,
  onDraftChange,
  onSavingChange,
}: Props) {
  const realPath = sourcePath ?? path;
  const hostRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const sourceRef = useRef<PdfSource | null>(null);
  const sessionRef = useRef<PdfSessionLease | null>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const passwordRequestRef = useRef<PdfPasswordRequest | null>(null);
  const docStateRef = useRef<PdfDocState | null>(null);
  const generationRef = useRef(0);
  const pageStateRef = useRef<PdfPageState | null>(null);
  const pageTextRef = useRef<PdfPageState | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const textLayerRef = useRef<{ cancel?: () => void; cleanup?: () => void } | null>(null);
  const renderIdRef = useRef(0);
  const hostWidthRef = useRef(0);
  /** 上一次"跳页"的键。宽度/缩放变化也会重跑渲染 effect，不能借机把页面滚走。 */
  const scrollKeyRef = useRef("");
  const annotationsRef = useRef<Annotation[]>([]);
  const selectionRef = useRef<SelectionState | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const ocrCacheRef = useRef(new Map<string, PdfOcrResult | null>());
  const ocrControllerRef = useRef<AbortController | null>(null);
  const ocrTaskRef = useRef<RenderTask | null>(null);
  /** 整篇 OCR 的取消通道：与单页 OCR 分开，翻页/滚动不能把整篇打断。 */
  const ocrBatchControllerRef = useRef<AbortController | null>(null);
  const ocrBatchTaskRef = useRef<RenderTask | null>(null);
  /** 正在渲染中的页：整篇 OCR 清理页资源时不能动它们。 */
  const paintingPagesRef = useRef(new Set<number>());
  const ocrBusyRef = useRef(false);
  const ocrBatchRef = useRef<{ canceled: boolean } | null>(null);
  const draftDirtyRef = useRef(false);
  const savingRef = useRef(false);
  /** 已渲染的页。single 布局下永远只有一页，double 两页，scroll 一个窗口。 */
  const pagesRef = useRef<Map<number, PdfPageState>>(new Map());
  const focusSourceRef = useRef<ReadingSource | undefined>(undefined);

  const [docState, setDocState] = useState<PdfDocState | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [zoom, setZoom] = useState(1);
  // 2.0 H2：非白色主题时，pdf.js 用 pageColors 把文字和线条换成主题配色，图片保持原色。
  const readingPalette = useReadingPalette();
  const pageColorsKey = readingPalette.id === "white" ? "" : `${readingPalette.background}|${readingPalette.text}`;
  const pageColorsRef = useRef<{ background: string; foreground: string } | null>(null);
  pageColorsRef.current = pageColorsKey ? { background: readingPalette.background, foreground: readingPalette.text } : null;
  const [fitMode, setFitMode] = useState<PdfFitMode>("width");
  const [fitMetrics, setFitMetrics] = useState<{ width: number; page: number } | null>(null);
  const fitMetricsRef = useRef<{ width: number; page: number } | null>(null);
  const [hostWidth, setHostWidth] = useState(0);
  const [renderVersion, setRenderVersion] = useState(0);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [annotationError, setAnnotationError] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const { presets } = useReadingPresets();
  const pinnedPresets = presets.filter((preset) => preset.pinned);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [newMode, setNewMode] = useState<"note" | "card" | null>(null);
  const [saving, setSaving] = useState(false);
  const [lookup, setLookup] = useState<LookupRequest | null>(null);
  // 2.0 G1：分屏右边的副视图不写进度、不登记双语，也不响应工具栏命令。
  const secondary = useSecondaryViewer();
  // 2.0 D2：对照译文。显示方式不是「原文」时，右侧按段落列出当前页的译文。
  const bilingualMode = useBilingualMode();
  const bilingualOn = bilingualMode !== "original" && !secondary;
  const bilingualOnRef = useRef(bilingualOn);
  bilingualOnRef.current = bilingualOn;
  const [pagesVersion, setPagesVersion] = useState(0);
  const [translations, setTranslations] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [paraHover, setParaHover] = useState<{ id: string; fromPage: boolean } | null>(null);
  const [paraPinned, setParaPinned] = useState<string | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const reading = useReadingProgress();
  const [pageShot, setPageShot] = useState<{ src: string; alt: string } | null>(null);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrPanel, setOcrPanel] = useState(false);
  const [ocrFresh, setOcrFresh] = useState(false);
  /** 每页都跑 OCR（含已有文字层）：图里的字只有 OCR 才拿得到。 */
  const [ocrAllPages, setOcrAllPages] = useState(false);
  const [ocrBatch, setOcrBatch] = useState<OcrBatchState | null>(null);
  /** 整篇 OCR 的正文：随进度增长，但不进 state（见 OcrBatchState 的说明）。 */
  const ocrTextRef = useRef("");
  /** 预览是否展开：没展开就不渲染那两万字。 */
  const [ocrPreviewOpen, setOcrPreviewOpen] = useState(false);
  const [ocrSave, setOcrSave] = useState<{ busy: boolean; message: string | null; error: string | null }>({ busy: false, message: null, error: null });
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [passwordPrompt, setPasswordPrompt] = useState<PdfPasswordPrompt | null>(null);
  const [passwordValue, setPasswordValue] = useState("");
  const [ocrRevision, setOcrRevision] = useState(0);
  const [layout, setLayout] = useState<PdfLayout>("single");
  const [rotation, setRotation] = useState(0);
  const [sidebar, setSidebar] = useState<"outline" | "thumbs" | "search" | null>(null);
  const [outline, setOutline] = useState<PdfOutlineItem[] | null>(null);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const [collapsedOutline, setCollapsedOutline] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [searchIndex, setSearchIndex] = useState(0);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [flashPages, setFlashPages] = useState<Set<number>>(new Set());
  /** 当前正在闪烁的搜索命中：页码 + 文字偏移，用来在正文里画高亮。 */
  const [searchFlash, setSearchFlash] = useState<{ page: number; start: number; end: number } | null>(null);
  const pendingHitRef = useRef<PdfSearchHit | null>(null);
  /** 连续滚动模式下固定的渲染锚点。
   *  🔴 不能直接用 page 参与渲染 effect 的依赖：滚动会不停改写 page，
   *     于是整个 effect（建 slot + 挂观察器）被反复重跑，页面一滚就闪。
   *     滚动期间由 IntersectionObserver 自己决定画哪几页。 */
  const [scrollAnchor, setScrollAnchor] = useState(page);
  /** 连续滚动下由滚动位置决定的页号，用来点亮缩略图和翻页按钮。 */
  const [visiblePage, setVisiblePage] = useState(0);
  /** 同步记录可见页：effect 不能等 setState 批处理完才判断“这是不是滚动自己写的 page”。 */
  const visiblePageRef = useRef(0);
  /** 渲染过程中读当前页，避免 paint 回调闭包住过期值。 */
  const currentPageRef = useRef(page);
  const pdfjsRef = useRef<typeof import("pdfjs-dist") | null>(null);
  /** 真正参与渲染的页：单页/双页跟 page 走，连续滚动固定在锚点。 */
  const activePage = isContinuousLayout(layout) ? scrollAnchor : page;
  const contextKeyRef = useRef("");
  /** 搜索轮次号，用于让过期的扫描提前收手。 */
  const searchRunRef = useRef(0);

  useEffect(() => {
    if (secondary) return;
    const onReaderCommand = (event: Event) => {
      const command = (event as CustomEvent<string>).detail;
      if (command === "search") setSidebar("search");
      if (command === "outline") setSidebar("outline");
      if (command === "thumbs") setSidebar("thumbs");
    };
    window.addEventListener("oneomi:reader-command", onReaderCommand);
    return () => window.removeEventListener("oneomi:reader-command", onReaderCommand);
  }, [secondary]);
  /** 渲染轮次号：每次 effect 重跑或卸载都会让它失效。 */
  const cycleRef = useRef(0);
  /**
   * "延时自清"的定时器（跳转高亮、命中闪烁）。
   * 🔴 必须登记并在卸载时清掉：组件都没了还回调 setState，
   *    等于把陈旧结果写进下一个实例里。
   */
  const timersRef = useRef<Set<number>>(new Set());
  // 打印、命中闪烁/标注聚焦的移除定时器不能被 jumpToPage 清掉，只在卸载时清理。
  const persistentTimersRef = useRef<Set<number>>(new Set());
  const later = useCallback((fn: () => void, ms: number, persistent = false) => {
    const bucket = persistent ? persistentTimersRef.current : timersRef.current;
    const id = window.setTimeout(() => { bucket.delete(id); fn(); }, ms);
    bucket.add(id);
    return id;
  }, []);
  useEffect(() => () => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current.clear();
    for (const id of persistentTimersRef.current) window.clearTimeout(id);
    persistentTimersRef.current.clear();
  }, []);

  const activeAnnotation = activeId ? annotations.find((item) => item.id === activeId) ?? null : null;
  const activeAnchor = activeAnnotation ? annotationPdf(activeAnnotation) : undefined;
  const currentPage = Math.max(1, Math.min(page, pageCount || page));
  const draftDirty = activeAnnotation ? noteDraft !== activeAnnotation.note : newMode !== null && noteDraft.length > 0;
  selectionRef.current = selection;
  activeIdRef.current = activeId;
  annotationsRef.current = annotations;
  draftDirtyRef.current = draftDirty;
  savingRef.current = saving;
  focusSourceRef.current = focusSource;

  /**
   * 取消**单页** OCR。
   * 🔴 这里不动 busy 标志、也不清 controller：翻页会调用它，而整篇 OCR
   *    期间用户翻页是正常的（要边读边识别）。早先把 busy 一起清掉，
   *    结果整篇还在跑，界面却显示"不忙"，用户一点就并行跑起第二个 OCR。
   *    busy 的复位交给真正跑完的那一方（runOcr 的 finally）。
   */
  const cancelOcr = useCallback(() => {
    ocrControllerRef.current?.abort();
    try { ocrTaskRef.current?.cancel(); } catch { /* already completed */ }
    ocrTaskRef.current = null;
  }, []);

  const clearPasswordPrompt = useCallback(() => {
    passwordRequestRef.current = null;
    setPasswordPrompt(null);
    setPasswordValue("");
  }, []);

  const cancelPassword = useCallback(() => {
    const request = passwordRequestRef.current;
    if (!request || request.generation !== generationRef.current || request.path !== path || loadingTaskRef.current !== request.loadingTask) {
      clearPasswordPrompt();
      return;
    }
    passwordRequestRef.current = null;
    setPasswordPrompt(null);
    setPasswordValue("");
    request.cancel();
  }, [clearPasswordPrompt, path]);

  const submitPassword = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const request = passwordRequestRef.current;
    if (!request || request.generation !== generationRef.current || request.path !== path || loadingTaskRef.current !== request.loadingTask) return;
    const password = passwordValue;
    passwordRequestRef.current = null;
    setPasswordPrompt(null);
    setPasswordValue("");
    request.updatePassword(password);
  }, [passwordValue, path]);

  useEffect(() => {
    if (!passwordPrompt) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelPassword();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cancelPassword, passwordPrompt]);

  useEffect(() => { currentPageRef.current = page; }, [page]);

  // 🔴 依赖里只能有 layout：page 在连续滚动下每次滚动都在变，
  //    一旦让锚点跟着 page 走，activePage 就会随滚动变化，
  //    整个渲染 effect（建 slot + 挂观察器）被反复重跑，页面会疯狂闪烁。
  //    锚点只在「切进连续滚动的那一刻」取一次当前页。
  const anchoredLayoutRef = useRef(layout);
  useEffect(() => {
    if (anchoredLayoutRef.current !== layout) {
      anchoredLayoutRef.current = layout;
      setScrollAnchor(page);
    }
  }, [layout, page]);

  /**
   * 连续滚动下，父级的页码变化（工具栏翻页、⌘ 跳页、CLI goto）不会自动
   * 改变 scrollAnchor，于是页面视图不动、页码却变了。这里把外部跳页
   * 同步成渲染锚点；滚动本身写入的 page 与 visiblePage 相等，不会触发。
   */
  useEffect(() => {
    if (!isContinuousLayout(layout) || page === visiblePageRef.current) return;
    visiblePageRef.current = page;
    setVisiblePage(page);
    setScrollAnchor(page);
  }, [layout, page, visiblePage]);

  // 旋转后旧的选区矩形属于另一个显示坐标系，继续保存会落错位置。
  useEffect(() => {
    setSelection(null);
    setNewMode(null);
  }, [rotation]);

  // 换页/换布局时收起选区与未保存草稿。连续滚动不算换上下文 ——
  // 那里用户是在同一篇里移动，误清会以为内容丢了。
  useEffect(() => {
    const key = `${docState?.generation ?? 0}:${isContinuousLayout(layout) ? "scroll" : page}`;
    if (contextKeyRef.current === key) return;
    const first = contextKeyRef.current === "";
    contextKeyRef.current = key;
    if (first) return;
    if (isContinuousLayout(layout)) return;
    // Parent navigation has already confirmed the discard. A resize/zoom
    // keeps the same context and therefore deliberately leaves drafts alone.
    setSelection(null);
    setActiveId(null);
    setNewMode(null);
    setNoteDraft("");
    setConfirmClose(false);
  }, [docState?.generation, layout, page]);
  useEffect(() => { onDraftChange?.(draftDirty); }, [draftDirty, onDraftChange]);
  useEffect(() => { onSavingChange?.(saving || (ocrBusy && !ocrBatch?.running)); }, [ocrBatch?.running, ocrBusy, onSavingChange, saving]);
  useEffect(() => () => { cancelOcr(); onDraftChange?.(false); onSavingChange?.(false); }, [cancelOcr, onDraftChange, onSavingChange]);

  /* The shell is always mounted, so this observer also works during the initial PDF load. */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => {
      const width = host.clientWidth;
      hostWidthRef.current = width;
      setHostWidth(width);
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(host);
    window.addEventListener("resize", update);
    return () => { observer?.disconnect(); window.removeEventListener("resize", update); };
  }, []);

  /* One document lifecycle. A new path always increments generation and cancels OCR. */
  useEffect(() => {
    let dead = false;
    let canceled = false;
    let sourceError: Error | null = null;
    let removeSourceError: (() => void) | null = null;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const stale = () => dead || canceled || generation !== generationRef.current;
    cancelOcr();
    clearPasswordPrompt();
    setDocState(null);
    setPageCount(0);
    setOpenError(null);
    setAnnotationError(null);
    setAnnotations([]);
    setSelection(null);
    setActiveId(null);
    setNewMode(null);
    setNoteDraft("");
    setConfirmClose(false);
    setFocusNotice(null);
    setOcrError(null);
    // 整篇 OCR 的结果属于上一份文档，换文件时不能留下来被误保存。
    setOcrPanel(false);
    setOcrBatch(null);
    ocrTextRef.current = "";
    setOcrSave({ busy: false, message: null, error: null });
    ocrBatchRef.current = null;
    ocrCacheRef.current.clear();
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
        if (stale()) return;
        const source = await openPdfSource(realPath, { pdfjs });
        sourceRef.current = source;
        if (stale()) {
          sourceRef.current = null;
          await source.release();
          return;
        }
        const hash = await source.hash();
        if (stale()) {
          sourceRef.current = null;
          await source.release();
          return;
        }
        const baseUrl = new URL("/", window.location.href).href;
        if (stale()) return;
        const loadingTask = pdfjs.getDocument({
          ...source.documentOptions(),
          cMapUrl: new URL("pdfjs/cmaps/", baseUrl).href,
          cMapPacked: true,
          standardFontDataUrl: new URL("pdfjs/standard_fonts/", baseUrl).href,
        });
        loadingTaskRef.current = loadingTask;
        let rejectSourceError: ((error: Error) => void) | null = null;
        const sourceErrorPromise = new Promise<never>((_, reject) => {
          rejectSourceError = reject;
        });
        removeSourceError = source.onError((error) => {
          sourceError ??= error;
          rejectSourceError?.(error);
          if (dead || canceled || generation !== generationRef.current) return;
          setOpenError(errorText(error));
          if (loadingTaskRef.current === loadingTask) {
            void loadingTask.destroy().catch(() => {});
          } else {
            void pdfRef.current?.destroy().catch(() => {});
          }
        });
        if (stale()) {
          loadingTask.onPassword = () => {};
          void loadingTask.destroy().catch(() => {});
          removeSourceError?.();
          removeSourceError = null;
          sourceRef.current = null;
          void source.release().catch(() => {});
          return;
        }
        loadingTask.onPassword = (
          updatePassword: (password: string) => void,
          reason: number,
        ) => {
          if (dead || canceled || generation !== generationRef.current || loadingTaskRef.current !== loadingTask) return;
          passwordRequestRef.current = {
            generation,
            path,
            loadingTask,
            updatePassword,
            cancel: () => {
              if (canceled) return;
              canceled = true;
              if (loadingTaskRef.current === loadingTask) loadingTaskRef.current = null;
              loadingTask.onPassword = () => {};
              void loadingTask.destroy().catch(() => {});
              removeSourceError?.();
              removeSourceError = null;
              const pendingSource = sourceRef.current;
              sourceRef.current = null;
              void pendingSource?.release().catch(() => {});
              if (!dead && generation === generationRef.current) setOpenError("已取消密码输入");
            },
          };
          setPasswordPrompt({
            generation,
            path,
            incorrect: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD,
          });
          setPasswordValue("");
        };
        const pdf = await Promise.race([loadingTask.promise, sourceErrorPromise]);
        if (loadingTaskRef.current === loadingTask) loadingTaskRef.current = null;
        loadingTask.onPassword = () => {};
        if (dead || canceled || generation !== generationRef.current) {
          await pdf.destroy();
          sourceRef.current = null;
          await source.release();
          return;
        }
        const session = registerPdfSession({ identityPath: path, realPath, hash, pdf, source });
        sourceRef.current = null;
        sessionRef.current = session;
        pdfRef.current = session.pdf;
        const next = { pdf: session.pdf, hash, generation, realPath, session };
        docStateRef.current = next;
        setDocState(next);
        setPageCount(session.pdf.numPages);
        onPageCount?.(session.pdf.numPages);
        try {
          const loadedAnnotations = await readAnnotations(path);
          if (!dead && generation === generationRef.current) {
            setAnnotationError(null);
            setAnnotations(loadedAnnotations);
          }
        } catch (cause) {
          if (!dead && generation === generationRef.current) setAnnotationError(`读取标注失败：${errorText(cause)}`);
        }
      } catch (cause) {
        removeSourceError?.();
        removeSourceError = null;
        const failedSource = sourceRef.current;
        sourceRef.current = null;
        void failedSource?.release().catch(() => {});
        if (!dead && !canceled && generation === generationRef.current) setOpenError(errorText(sourceError ?? cause));
      }
    })();
    return () => {
      dead = true;
      canceled = true;
      removeSourceError?.();
      removeSourceError = null;
      cancelOcr();
      clearPasswordPrompt();
      renderIdRef.current += 1;
      try { renderTaskRef.current?.cancel(); } catch { /* already completed */ }
      try { textLayerRef.current?.cancel?.(); textLayerRef.current?.cleanup?.(); } catch { /* already completed */ }
      renderTaskRef.current = null;
      textLayerRef.current = null;
      pageStateRef.current?.root.remove();
      pageStateRef.current = null;
      pageTextRef.current = null;
      const loadingTask = loadingTaskRef.current;
      loadingTaskRef.current = null;
      if (loadingTask) {
        loadingTask.onPassword = () => {};
        void loadingTask.destroy().catch(() => {});
      }
      const oldPdf = pdfRef.current;
      pdfRef.current = null;
      docStateRef.current = null;
      const oldSession = sessionRef.current;
      sessionRef.current = null;
      if (oldSession) void oldSession.release().catch(() => {});
      else if (oldPdf) void oldPdf.destroy().catch(() => {});
      const pendingSource = sourceRef.current;
      sourceRef.current = null;
      void pendingSource?.release().catch(() => {});
    };
  }, [cancelOcr, clearPasswordPrompt, onPageCount, path, realPath]);

  useEffect(() => {
    const dispose = subscribeAnnotations((document) => {
      const next = document.annotations.filter((item) => item.path === path);
      setAnnotations(next);
      setAnnotationError(null);
    });
    return dispose;
  }, [path]);

  /* OCR can only be invalidated by document/page changes; zoom/resize leaves it alone. */
  useEffect(() => () => { cancelOcr(); }, [cancelOcr, docState?.generation, currentPage]);

  /* 整篇 OCR 只在换文档时收手：翻页、滚动、改布局都不该把整篇识别打断。 */
  useEffect(() => () => {
    ocrBatchControllerRef.current?.abort();
    try { ocrBatchTaskRef.current?.cancel(); } catch { /* already completed */ }
    ocrBatchTaskRef.current = null;
  }, [docState?.generation]);

  const readCachedOcr = useCallback(async (state: PdfDocState, pageNumber: number): Promise<PdfOcrResult | null> => {
    const key = `${state.hash}:${pageNumber}`;
    if (ocrCacheRef.current.has(key)) return ocrCacheRef.current.get(key) ?? null;
    try {
      const cached = await api.readAppData(cacheName(state.hash, pageNumber));
      if (cached.exists === false || !cached.content) {
        ocrCacheRef.current.set(key, null);
        return null;
      }
      const parsed: unknown = JSON.parse(cached.content);
      if (!isOcrResult(parsed)) {
        // A malformed cache is a miss, not a valid null result. Do not cache
        // the miss forever: a later OCR run must be able to replace it.
        if (generationRef.current === state.generation && docStateRef.current?.hash === state.hash) {
          setOcrError("OCR 缓存格式无效，将在需要时重新识别");
        }
        return null;
      }
      ocrCacheRef.current.set(key, parsed);
      return parsed;
    } catch (cause) {
      if (generationRef.current === state.generation && docStateRef.current?.hash === state.hash) {
        setOcrError(`读取 OCR 缓存失败：${errorText(cause)}`);
      }
      return null;
    }
  }, []);

  /**
   * 把一页渲成 OCR 需要的位图并交给本机 Vision。
   * 单页识别与整篇 OCR 共用这一条路径：两处各写一份，早晚会在缩放口径上分叉。
   *
   * 🔴 taskHolder 必须由调用方传入：整篇 OCR 有自己的取消通道
   *    （翻页/滚动不能打断它，单页 OCR 也不能反过来打断它）。
   */
  const recognizePageImage = useCallback(async (
    state: PdfDocState,
    pageNumber: number,
    generation: number,
    taskHolder: { current: RenderTask | null },
  ): Promise<PdfOcrResult | null> => {
    const pdfPage = await state.pdf.getPage(pageNumber);
    try {
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = Math.max(0.1, Math.min(OCR_LONG_EDGE / Math.max(base.width, base.height), Math.sqrt(OCR_MAX_PIXELS / Math.max(1, base.width * base.height))));
      const viewport = pdfPage.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("无法创建 OCR 画布");
      const renderTask = pdfPage.render({ canvasContext: context, viewport });
      taskHolder.current = renderTask;
      try {
        await renderTask.promise;
      } finally {
        if (taskHolder.current === renderTask) taskHolder.current = null;
      }
      const imageBase64 = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
      const result = await api.recognizePdfPage(imageBase64);
      if (!isOcrResult(result)) throw new Error("OCR 返回结果格式无效");
      // 🔴 识别调用本身不可中断：切文档后它仍会返回。必须在这里再确认
      //    仍是同一份文档，否则旧页结果会污染新文档的 OCR 缓存。
      if (generation !== generationRef.current || docStateRef.current?.hash !== state.hash) return null;
      ocrCacheRef.current.set(`${state.hash}:${pageNumber}`, result);
      await api.writeAppData(cacheName(state.hash, pageNumber), JSON.stringify(result, null, 2));
      return result;
    } finally {
      // 整篇识别会走几百页；正在显示（或正在画）的那页不能清理，其余都要还给 worker。
      // 🔴 同一页的 getPage 返回同一个 proxy：cleanup() 会把在途渲染一起打断。
      const busyOnScreen = pageNumber === currentPageRef.current
        || pagesRef.current.has(pageNumber)
        || paintingPagesRef.current.has(pageNumber);
      if (!busyOnScreen) releasePage(pdfPage);
    }
  }, []);

  const runOcr = useCallback(async () => {
    const state = docStateRef.current;
    const pageNumber = currentPage;
    if (!state || ocrBusyRef.current) return;
    const generation = state.generation;
    const controller = new AbortController();
    ocrControllerRef.current?.abort();
    ocrControllerRef.current = controller;
    ocrBusyRef.current = true;
    setOcrBusy(true);
    setOcrError(null);
    try {
      const result = await recognizePageImage(state, pageNumber, generation, ocrTaskRef);
      if (!result || controller.signal.aborted || generation !== generationRef.current || docStateRef.current?.hash !== state.hash) return;
      setOcrRevision((value) => value + 1);
    } catch (cause) {
      if (!controller.signal.aborted
        && generation === generationRef.current
        && docStateRef.current?.hash === state.hash
        && String((cause as { name?: string })?.name) !== "RenderingCancelledException") {
        setOcrError(`扫描页 OCR 失败：${errorText(cause)}`);
      }
    } finally {
      if (ocrControllerRef.current === controller) {
        ocrControllerRef.current = null;
        ocrTaskRef.current = null;
        ocrBusyRef.current = false;
        setOcrBusy(false);
      }
    }
  }, [currentPage, recognizePageImage]);

  /** 取消整篇识别。当前页的 OCR 调用没法中断，但循环会在它返回后收手。 */
  const cancelFullOcr = useCallback(() => {
    if (ocrBatchRef.current) ocrBatchRef.current.canceled = true;
    ocrBatchControllerRef.current?.abort();
    try { ocrBatchTaskRef.current?.cancel(); } catch { /* already completed */ }
    ocrBatchTaskRef.current = null;
  }, []);

  /**
   * 整篇 OCR：逐页取文字，扫描页才真的跑识别。
   * 有文字层的页直接用文字层（更快也更准），导出里会逐页标出来源。
   */
  const runFullOcr = useCallback(async () => {
    const state = docStateRef.current;
    if (!state || ocrBusyRef.current) return;
    const generation = state.generation;
    const total = state.pdf.numPages;
    const controller = new AbortController();
    // 🔴 整篇有自己的取消通道：翻页/滚动会触发单页 OCR 的取消，
    //    用同一个 controller 的话，用户翻一下页整篇识别就断了。
    ocrBatchControllerRef.current?.abort();
    ocrBatchControllerRef.current = controller;
    // 单页 OCR 正在跑就让位：两个识别抢同一批页资源没有意义。
    ocrControllerRef.current?.abort();
    try { ocrTaskRef.current?.cancel(); } catch { /* already completed */ }
    ocrTaskRef.current = null;
    const job = { canceled: false };
    ocrBatchRef.current = job;
    ocrBusyRef.current = true;
    setOcrBusy(true);
    setOcrError(null);
    setOcrPanel(true);
    setOcrSave({ busy: false, message: null, error: null });
    ocrTextRef.current = "";
    setOcrBatch({ total, done: 0, nativePages: 0, ocrPages: 0, failedPages: 0, textLength: 0, running: true, canceled: false });
    const parts: string[] = [];
    let nativePages = 0;
    let ocrPages = 0;
    let failedPages = 0;
    try {
      for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
        if (controller.signal.aborted || job.canceled || generation !== generationRef.current) break;
        let pdfPage: PDFPageProxy | null = null;
        try {
          pdfPage = await state.pdf.getPage(pageNumber);
          let text = "";
          let source: "native" | "ocr" | "empty" = "empty";
          try {
            const textContent = await pdfPage.getTextContent({ includeMarkedContent: true });
            const pieces: string[] = [];
            for (const item of textContent.items) {
              if (!("str" in item) || typeof item.str !== "string") continue;
              pieces.push(item.str + (item.hasEOL ? "\n" : ""));
            }
            text = pieces.join("").replace(/[ \t]+\n/g, "\n").trim();
            if (text) source = "native";
          } catch {
            // 取文字失败就当扫描页，交给 OCR
          }
          // 默认：有文字层就直接取（快且准）。勾了「每页都 OCR」则每页都识别，
          // 因为图里的标注字只存在于像素里，文字层拿不到。
          const nativeText = text;
          if (!text || ocrAllPages) {
            let ocr = ocrFresh ? null : await readCachedOcr(state, pageNumber);
            if (!ocr) ocr = await recognizePageImage(state, pageNumber, generation, ocrBatchTaskRef);
            const ocrText = ocr ? ocr.lines.map((line) => line.text).join("\n").trim() : "";
            if (ocrText) {
              // 「每页都跑 OCR」时原生文字层通常更准；OCR 只补图片里
              // 新增的字。整段替换会丢掉准确正文，也与显示路径不一致。
              text = nativeText ? mergePdfTextAndOcr(nativeText, ocr).text : ocrText;
              source = "ocr";
            } else if (nativeText) {
              text = nativeText;
              source = "native";
            }
          }
          if (controller.signal.aborted || job.canceled || generation !== generationRef.current) break;
          if (source === "native") nativePages += 1;
          if (source === "ocr") ocrPages += 1;
          parts.push(`## 第 ${pageNumber} 页${source === "ocr" ? "（OCR）" : ""}\n\n${text || "（未识别到文字）"}`);
        } catch (cause) {
          if (controller.signal.aborted || job.canceled || generation !== generationRef.current) break;
          // 单页失败不能拖垮整篇：否则第 3 页一次超时，第 4 页之后
          // 永远导不出来，重跑还会停在同一页。记下来继续。
          failedPages += 1;
          parts.push(`## 第 ${pageNumber} 页（识别失败）\n\n${errorText(cause)}`);
        } finally {
          // 🔴 释放必须在这一页的所有分支之后做：缓存命中时没有走识别，
          //    早先在这里直接 release 会漏掉缓存命中那条路，几百页下来
          //    worker 侧的页资源全堆着不释放。
          if (pdfPage) {
            const busyOnScreen = pageNumber === currentPageRef.current
              || pagesRef.current.has(pageNumber)
              || paintingPagesRef.current.has(pageNumber);
            if (!busyOnScreen) releasePage(pdfPage);
          }
        }
        if (controller.signal.aborted || job.canceled || generation !== generationRef.current) break;
        // 文本进 ref，state 只更新进度：避免每页重算全量字符串。
        ocrTextRef.current = parts.join("\n\n");
        setOcrBatch({
          total,
          done: pageNumber,
          nativePages,
          ocrPages,
          failedPages,
          textLength: ocrTextRef.current.length,
          running: true,
          canceled: false,
        });
        // 让出主线程：进度条要动，取消按钮也要点得动。
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
    } catch (cause) {
      if (!controller.signal.aborted) setOcrError(`整篇 OCR 中断：${errorText(cause)}`);
    } finally {
      if (ocrBatchControllerRef.current === controller) {
        ocrBatchControllerRef.current = null;
        ocrBatchTaskRef.current = null;
        ocrBusyRef.current = false;
        setOcrBusy(false);
      }
      // 当前可见页可能刚被识别完；刷新一次，让文字层立刻可用。
      if (generation === generationRef.current) setOcrRevision((value) => value + 1);
      if (ocrBatchRef.current === job) {
        ocrBatchRef.current = null;
        setOcrBatch((previous) => previous
          ? { ...previous, running: false, canceled: controller.signal.aborted || job.canceled }
          : previous);
      }
    }
  }, [ocrAllPages, ocrFresh, readCachedOcr, recognizePageImage]);

  const saveOcrText = useCallback(async () => {
    const batch = ocrBatch;
    const text = ocrTextRef.current;
    if (!batch || !text) return;
    setOcrSave({ busy: true, message: null, error: null });
    try {
      const selected = await saveDialog({
        title: "保存整篇 OCR 文本",
        // 默认放回 PDF 旁边，用户不用再翻一次目录。
        defaultPath: `${path.replace(/\.[^./\\]+$/, "")}.OCR.txt`,
        filters: [{ name: "纯文本", extensions: ["txt"] }, { name: "Markdown", extensions: ["md"] }],
      });
      if (!selected || typeof selected !== "string") {
        setOcrSave({ busy: false, message: null, error: null });
        return;
      }
      // 🔴 纯文本就写纯文本：选 .txt 却存一脑袋 "#" 和 "---"，
      //    用户拿去喂别的工具会多一层噪声。
      const markdown = /\.md$/i.test(selected);
      const status = batch.running
        ? "识别中（保存当前进度）"
        : batch.canceled ? "已取消（保存已完成部分）" : "已完成";
      const header = markdown
        ? [
          `# ${fileNameOf(path)} · 整篇 OCR`,
          "",
          `- 源文件：${path}`,
          `- 页数：${batch.total}`,
          `- 来源：原生文字 ${batch.nativePages} 页 / OCR ${batch.ocrPages} 页`,
          `- 生成时间：${new Date().toLocaleString()}`,
          `- 状态：${status}`,
          "",
          "---",
          "",
        ].join("\n")
        : [
          `${fileNameOf(path)} · 整篇 OCR`,
          `源文件：${path}`,
          `页数：${batch.total}`,
          `来源：原生文字 ${batch.nativePages} 页 / OCR ${batch.ocrPages} 页`,
          `生成时间：${new Date().toLocaleString()}`,
          `状态：${status}`,
          "",
        ].join("\n");
      const body = markdown ? text : text.replace(/^##\s+/gm, "");
      const content = `${header}${body}\n`;
      // 保存框里选了已存在的文件 = 用户确认覆盖。createNew 会直接拒绝，
      // 所以先读回原文作为 expected_original，走"内容未变才覆盖"的路径。
      let expectedOriginal: string | null = null;
      try {
        expectedOriginal = (await api.readTextFile(selected)).text;
      } catch {
        expectedOriginal = null;
      }
      if (expectedOriginal === null) await api.saveTextFile(selected, content, null, true);
      else await api.saveTextFile(selected, content, expectedOriginal, false);
      setOcrSave({ busy: false, message: `已保存到 ${selected}`, error: null });
    } catch (cause) {
      const message = errorText(cause);
      setOcrSave({
        busy: false,
        message: null,
        error: message.includes("目标已存在") ? "目标文件已存在，请换一个文件名。" : `保存失败：${message}`,
      });
    }
  }, [ocrBatch, path]);

  /* Page bitmap/text lifecycle: annotation updates and AI focus do not enter this dependency list. */
  /**
   * 🔴 渲染架构：四种布局共用同一套「全量 slot + 按需 paint」机制。
   *
   *    早先的做法是每次翻页都 host.replaceChildren() 重建单页。扩展到连续滚动后
   *    这条路走不通：窗口每平移一次就重建全部页面，肉眼可见地闪，页高未知时
   *    滚动条还会一路跳。
   *
   *    现在分两个阶段：
   *    1) 连续滚动下先给每一页建空 slot，用首页的真实尺寸把版面排好（只解析
   *       页树、不画位图）；单页/双页只建需要的 1–2 个 slot，版面由内容自己
   *       撑开，也就不会多消耗一次 getPage。
   *    2) 再决定哪些页值得画：单页 1 页、双页 2 页、连续滚动由
   *       IntersectionObserver 只画进入视口附近的页，滚出的走 cleanup。
   */
  useEffect(() => {
    const host = hostRef.current;
    const state = docStateRef.current;
    if (!host || !state || !hostWidth || state.generation !== generationRef.current) return;
    const numPages = state.pdf.numPages;
    const pageNumber = Math.max(1, Math.min(activePage, numPages));
    let dead = false;
    const generation = state.generation;
    const shell = host.closest<HTMLElement>(".omi-pdf-shell");
    const continuous = isContinuousLayout(layout);
    // 重建 slot 之前先记住滚动位置；侧栏开合/缩放后按它接回去。
    const anchorBefore = continuous ? readScrollAnchor(shell, host) : null;
    // 🔴 cycle 只在 effect 重跑时递增，用来判定"整轮渲染是否已作废"。
    //    之前这里用的是 renderIdRef —— 那是个全局自增计数器，
    //    **任何一页开始 paint 都会让其他在途页的判据失效**，
    //    结果是双页只画出 1 页、连续滚动每批只有最后一页能落地，
    //    而 slot 已经建好、页面停在空白。同页的去重另用 pageTokens。
    const cycle = ++cycleRef.current;
    const pageTokens = new Map<number, number>();
    host.replaceChildren();
    host.dataset.layout = layout;

    // 取消上一轮的渲染与释放已画页面。
    for (const item of pagesRef.current.values()) {
      try { item.renderTask.cancel(); } catch { /* already completed */ }
      try { item.textLayerInstance?.cancel?.(); item.textLayerInstance?.cleanup?.(); } catch { /* already completed */ }
      releasePage(item.pageProxy);
    }
    pagesRef.current = new Map();
    pageStateRef.current = null;
    pageTextRef.current = null;
    renderTaskRef.current = null;
    textLayerRef.current = null;

    const slots = new Map<number, HTMLDivElement>();
    host.dataset.ready = "0";

    /**
     * 把视图滚到当前页。
     * 🔴 只有真正换页/换布局才滚：之前无条件 scrollIntoView，
     *    侧栏一开（宽度变了）就把正文滚到顶部并藏到导航条后面。
     */
    const scrollToAnchorPage = () => {
      const scrollKey = `${generation}:${layout}:${pageNumber}`;
      if (scrollKeyRef.current === scrollKey) return;
      scrollKeyRef.current = scrollKey;
      // 第 1 页回顶不能用 scrollIntoView：scroll-margin 会留出 46px 空隙。
      if (pageNumber === 1) { if (shell) shell.scrollTop = 0; return; }
      slots.get(pageNumber)?.scrollIntoView?.({ block: "start" });
    };

    const paint = async (pageNumber: number) => {
      // 🔴 登记"正在画这一页"：整篇 OCR 清理页资源时不能动它，
      //    否则同一页的 proxy 被 cleanup，页面就停在空白。
      paintingPagesRef.current.add(pageNumber);
      let activeRenderTask: { cancel: () => void } | null = null;
      let renderRegistered = false;
      try {
        if (dead || generation !== generationRef.current) return;
        const pdfjs = pdfjsRef.current;
        if (!pdfjs) return;
        // 同页去重：pagesRef 要到整页渲染完才写入，只靠它挡不住两次并发 paint。
        if (pagesRef.current.has(pageNumber)) return;
        const slot = slots.get(pageNumber);
        if (!slot) return;
        const token = (pageTokens.get(pageNumber) ?? 0) + 1;
        pageTokens.set(pageNumber, token);
        const stale = () => dead || cycle !== cycleRef.current || pageTokens.get(pageNumber) !== token;
        const pdfPage = await state.pdf.getPage(pageNumber);
        if (stale() || generation !== generationRef.current) { releasePage(pdfPage); return; }
        slot.replaceChildren();
        // 🔴 pdf.js 的 rotation 是**绝对角**，不是叠加角：传 0 会把
        //    页面自带的 /Rotate 90 一起抹掉，整页横躺。必须加上 page.rotate。
        const displayRotation = pdfPage.rotate + rotation;
        const intrinsic = pdfPage.getViewport({ scale: 1, rotation: displayRotation });
        // 双页并排时每页只有约一半宽度，fit 上限要跟着降，否则两页各自按整宽算 scale 会撑破容器。
        const shell = host.closest(".omi-pdf-shell") as HTMLElement | null;
        const metrics = pageFitScale(
          hostWidth,
          layoutColumns(layout),
          intrinsic.width,
          shell?.clientHeight || window.innerHeight,
          intrinsic.height,
        );
        if (generation === generationRef.current) {
          fitMetricsRef.current = metrics;
          setFitMetrics((previous) => (
            previous && previous.width === metrics.width && previous.page === metrics.page
              ? previous
              : metrics
          ));
        }
        const fit = metrics.width;
        const cssViewport = pdfPage.getViewport({ scale: fit * zoom, rotation: displayRotation });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const pixelCap = Math.sqrt(RENDER_MAX_PIXELS / Math.max(1, intrinsic.width * intrinsic.height));
        const renderViewport = pdfPage.getViewport({ scale: Math.max(0.1, Math.min(fit * zoom * dpr, pixelCap)), rotation: displayRotation });
        const root = document.createElement("div");
        root.className = "omi-pdf-page";
        root.style.width = `${cssViewport.width}px`;
        root.style.height = `${cssViewport.height}px`;
        root.style.setProperty("--scale-factor", String(cssViewport.scale));
        root.dataset.page = String(pageNumber);
        const canvas = document.createElement("canvas");
        canvas.className = "omi-pdf-canvas";
        canvas.width = Math.max(1, Math.ceil(renderViewport.width));
        canvas.height = Math.max(1, Math.ceil(renderViewport.height));
        canvas.style.width = `${cssViewport.width}px`;
        canvas.style.height = `${cssViewport.height}px`;
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("无法创建 PDF 画布");
        root.appendChild(canvas);
        slot.appendChild(root);
        const pageColors = pageColorsRef.current;
        const renderTask = pdfPage.render({ canvasContext: context, viewport: renderViewport, ...(pageColors ? { pageColors } : {}) });
        activeRenderTask = renderTask;
        const textContent = await pdfPage.getTextContent({ includeMarkedContent: true });
        const hasText = textContent.items.some((item) => "str" in item && typeof item.str === "string" && item.str.trim());
        const hasImages = hasText && typeof pdfPage.getOperatorList === "function"
          ? await pdfPage.getOperatorList().then((operatorList) => hasPdfImageOperators(operatorList, pdfjs.OPS)).catch(() => false)
          : false;
        const ocr = !hasText || hasImages ? await readCachedOcr(state, pageNumber) : null;
        if (stale() || generation !== generationRef.current) { releasePage(pdfPage); return; }
        let layer: HTMLDivElement;
        let source: "text" | "ocr" | "mixed" = "text";
        let sourceSpans: PdfTextSourceSpan[] = [];
        let textLayerInstance: { cancel?: () => void; cleanup?: () => void } | undefined;
        // 2.0 D2：段落用的行。OCR 行按页面自身 /Rotate 记录，要再叠加用户旋转。
        const paragraphLines = hasText
          ? pdfLinesFromItems(textContent.items, (rect) => viewportRect(cssViewport, rect), cssViewport.width, cssViewport.height)
          : [];
        const addOcrLines = (lines: PdfOcrResult["lines"]) => {
          for (const line of lines) paragraphLines.push(lineFromRect(line.text, rotation === 0 ? line.rect : rectFromDocumentSpace(line.rect, rotation)));
        };
        if (hasText) {
          layer = document.createElement("div");
          layer.className = "textLayer omi-pdf-text-layer";
          layer.style.width = `${cssViewport.width}px`;
          layer.style.height = `${cssViewport.height}px`;
          layer.style.setProperty("--scale-factor", String(cssViewport.scale));
          root.appendChild(layer);
          const textLayer = new pdfjs.TextLayer({ textContentSource: textContent as TextContent, container: layer, viewport: cssViewport });
          textLayerInstance = textLayer;
          await textLayer.render();
          const merged = mergePdfTextAndOcr(layer.textContent ?? "", ocr);
          source = merged.source === "unavailable" ? "ocr" : merged.source;
          sourceSpans = merged.spans;
          if (merged.ocrLines.length > 0) {
            createOcrTextLayer(root, { ...ocr!, lines: merged.ocrLines }, layer, rotation);
            addOcrLines(merged.ocrLines);
          }
        } else if (ocr && ocr.lines.length > 0) {
          const merged = mergePdfTextAndOcr("", ocr);
          source = merged.source === "unavailable" ? "ocr" : merged.source;
          sourceSpans = merged.spans;
          layer = createOcrTextLayer(root, ocr, undefined, rotation);
          addOcrLines(ocr.lines);
        } else {
          source = "ocr";
          sourceSpans = [];
          layer = document.createElement("div");
          layer.className = "textLayer omi-pdf-text-layer";
          root.appendChild(layer);
        }
        if (stale() || generation !== generationRef.current) { releasePage(pdfPage); return; }
        const text = layer.textContent ?? "";
        const paragraphs = groupPdfParagraphs(paragraphLines, pageNumber);
        const next: PdfPageState = { page: pageNumber, hash: state.hash, generation, pageProxy: pdfPage, root, textLayer: layer, text, source, sourceSpans, paragraphs, ocrConfidence: ocrAverageConfidence(ocr), renderTask, textLayerInstance };
        const current = pagesRef.current;
        if (current.has(pageNumber)) { releasePage(pdfPage); return; }
        current.set(pageNumber, next);
        renderRegistered = true;
        if (bilingualOnRef.current) setPagesVersion((value) => value + 1);
        if (pageNumber === currentPageRef.current) {
          pageStateRef.current = next;
          pageTextRef.current = next;
          renderTaskRef.current = renderTask;
          textLayerRef.current = textLayerInstance ?? null;
          setRenderVersion((value) => value + 1);
          onTextPage?.(pageNumber, text);
        }
        await renderTask.promise;
      } finally {
        if (activeRenderTask && !renderRegistered) {
          try { activeRenderTask.cancel(); } catch { /* already completed */ }
        }
        paintingPagesRef.current.delete(pageNumber);
      }
    };

    const release = (pageNumber: number) => {
      const item = pagesRef.current.get(pageNumber);
      if (!item) return;
      try { item.renderTask.cancel(); } catch { /* already completed */ }
      try { item.textLayerInstance?.cancel?.(); item.textLayerInstance?.cleanup?.(); } catch { /* already completed */ }
      releasePage(item.pageProxy);
      pagesRef.current.delete(pageNumber);
      item.root.remove();
      if (bilingualOnRef.current) setPagesVersion((value) => value + 1);
      if (pageStateRef.current?.page === pageNumber) {
        pageStateRef.current = null;
        pageTextRef.current = null;
      }
    };

    const reportPaintFailure = (cause: unknown) => {
      if (!dead && generation === generationRef.current && String((cause as { name?: string })?.name) !== "RenderingCancelledException") {
        setOpenError(errorText(cause));
      }
    };
    let observer: IntersectionObserver | null = null;

    (async () => {
      // pdf.js 是动态 import 的（首屏不加载），OPS 常量又必须在 paint 里用，
      // 所以缓存到 ref 上而不是让 paint 闭包住这一次 import。
      const pdfjs = pdfjsRef.current ?? await import("pdfjs-dist");
      pdfjsRef.current = pdfjs;
      if (dead || generation !== generationRef.current) return;

      // 🔴 首页单独成页、之后左偶右奇 —— 书籍装订与学术 PDF 的既有惯例
    //    （Adobe 的「成对显示」同理）。反过来把奇数页放左边，翻到第 3 页
    //    会看到 3-4 而不是 2-3，对照起来的直觉就错了。
    const leftPage = pageNumber === 1 ? 1 : pageNumber - 1;

      const addSlot = (pageNumber: number, minHeight?: number, column?: SpreadColumn) => {
        if (dead || generation !== generationRef.current) return null;
        const slot = document.createElement("div");
        slot.className = "omi-pdf-page-slot";
        slot.dataset.page = String(pageNumber);
        // 列位置由 JS 决定，CSS 只按它排版：配对规则不在 CSS 里再写一遍。
        if (column) slot.dataset.col = column;
        if (minHeight !== undefined) slot.style.minHeight = `${Math.round(minHeight)}px`;
        host.appendChild(slot);
        slots.set(pageNumber, slot);
        return slot;
      };

      if (!continuous) {
        // 单页/双页：版面由内容自己撑开，不需要预先量页高，
        // 也就不会多消耗一次 getPage —— 这条路径和改造前完全一致。
        const pages = layoutColumns(layout) === 2 ? [leftPage, leftPage + 1].filter((n) => n <= numPages) : [pageNumber];
        for (const target of pages) {
          // 翻页模式是**滑动窗口**：当前页在左时右边接下一页。
          const column: SpreadColumn = target === leftPage ? "left" : "right";
          if (addSlot(target, undefined, column)) void paint(target).catch(reportPaintFailure);
        }
        host.dataset.ready = "1";
        scrollToAnchorPage();
        return;
      }

      // 连续滚动：必须先知道页高才能把版面排好，否则滚动条长度会一路跳。
      // 这里只解析页树量尺寸，不画位图，代价远低于渲染。
      const firstPage = await state.pdf.getPage(1);
      const firstViewport = firstPage.getViewport({ scale: 1, rotation: firstPage.rotate + rotation });
      releasePage(firstPage);
      if (dead || generation !== generationRef.current) return;
      // 🔴 口径必须与 paint 里一致：单列按整宽算，双页连续每页按半宽算。
      //    早先这里按双页除以 2，预留高度只有实际的一半，
      //    滚动条长度和每页落点会一路跳 —— 正是这段代码想避免的事。
      const baseFit = pageFitScale(hostWidth, layoutColumns(layout), firstViewport.width).width;
      const baseHeight = firstViewport.height * baseFit * zoom + 24;

      for (let target = 1; target <= numPages; target += 1) {
        // 连续双页按书籍装订分组：(1,2)、(3,4)…… 列位置由 spreadColumn 定。
        if (!addSlot(target, baseHeight, spreadColumn(target))) return;
      }
      // 侧栏开合/窗口缩放会重建 slot；先把滚动位置接回正在读的那一段。
      restoreScrollAnchor(shell, slots, anchorBefore);

      // 🔴 只在连续滚动下用观察器；单页/双页靠布局切换重绘，
      //    硬塞一个 IntersectionObserver 进来只会多一份看不见的调度。
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const pageNumber = Number((entry.target as HTMLElement).dataset.page);
          if (!Number.isFinite(pageNumber)) continue;
          // 单页画不出来要看得见：否则就是一片空白，用户无从判断是加载中还是坏了。
          if (entry.isIntersecting) void paint(pageNumber).catch(reportPaintFailure);
          else release(pageNumber);
        }
      }, { root: host.closest(".omi-pdf-shell") ?? null, rootMargin: "600px 0px" });
      for (const slot of slots.values()) observer.observe(slot);
      host.dataset.ready = "1";
      void paint(pageNumber).catch(reportPaintFailure);
      scrollToAnchorPage();
    })().catch((cause) => {
      if (!dead && generation === generationRef.current) setOpenError(errorText(cause));
    });

    return () => {
      dead = true;
      cycleRef.current += 1;
      observer?.disconnect();
      observer = null;
      for (const item of pagesRef.current.values()) {
        try { item.renderTask.cancel(); } catch { /* already completed */ }
        try { item.textLayerInstance?.cancel?.(); item.textLayerInstance?.cleanup?.(); } catch { /* already completed */ }
        releasePage(item.pageProxy);
      }
      pagesRef.current = new Map();
      try { renderTaskRef.current?.cancel(); } catch { /* already completed */ }
      try { textLayerRef.current?.cancel?.(); textLayerRef.current?.cleanup?.(); } catch { /* already completed */ }
    };
  }, [activePage, docState, hostWidth, layout, onTextPage, ocrRevision, pageColorsKey, readCachedOcr, rotation, zoom]);

  /* ── 目录 / 缩略图 / 搜索 ───────────────────────────────── */

  /**
   * 把 pdf.js 的 outline 树转成可渲染结构。
   * 🔴 dest 必须交给 pdf.getPageIndex / getDestination 解析：outline 里存的是
   *    {num, gen} 引用对象或具名目标，自己读 ref.num 会算错页。
   *    解析不了就留 null —— 那一条仍然显示，只是不跳转，
   *    总比整棵树因为一条脏数据全丢强。
   */
  const normalizeOutline = useCallback(async (raw: unknown, pdf: PDFDocumentProxy, depth = 0): Promise<PdfOutlineItem[]> => {
    // 🔴 深度上限：PDF 的 outline 是外部数据，深嵌套的畸形书签能把递归栈打爆。
    if (!Array.isArray(raw) || depth > 32) return [];
    const items: PdfOutlineItem[] = [];
    for (const entry of raw as unknown[]) {
      const node = (entry ?? {}) as { title?: unknown; items?: unknown; dest?: unknown };
      let page: number | null = null;
      try {
        const dest = typeof node.dest === "string" ? await pdf.getDestination(node.dest) : node.dest;
        if (typeof dest === "number" && Number.isFinite(dest)) {
          page = dest + 1;
        } else if (Array.isArray(dest) && dest.length > 0) {
          const index = await pdf.getPageIndex(dest[0]);
          if (typeof index === "number" && index >= 0) page = index + 1;
        }
      } catch { /* 脏 dest：这一条降级为纯文本条目 */ }
      items.push({
        title: typeof node.title === "string" ? node.title : "未命名",
        page,
        items: await normalizeOutline(node.items, pdf, depth + 1),
      });
    }
    return items;
  }, []);

  const loadOutline = useCallback(async () => {
    const state = docStateRef.current;
    if (!state) return;
    const generation = state.generation;
    try {
      const raw = await state.pdf.getOutline();
      if (docStateRef.current?.generation !== generation) return;
      if (!raw || (Array.isArray(raw) && raw.length === 0)) {
        setOutline([]);
        setOutlineError("这份 PDF 没有内置书签目录");
        return;
      }
      setOutlineError(null);
      setOutline(await normalizeOutline(raw, state.pdf));
    } catch (cause) {
      if (docStateRef.current?.generation === generation) setOutlineError(errorText(cause));
    }
  }, [normalizeOutline]);

  /**
   * 缩略图由 <PdfThumbnail> 各自懒渲染（进入视口才画）。
   * 这里只提供一个跨页共享的缓存，避免来回滚动时同一页反复渲染。
   */
  const thumbCacheRef = useRef<Map<number, string>>(new Map());

  useEffect(() => {
    if (docState) thumbCacheRef.current = new Map();
  }, [docState?.generation]);

  const jumpToPage = useCallback((target: number) => {
    const state = docStateRef.current;
    if (!state) return;
    const next = Math.max(1, Math.min(state.pdf.numPages, target));
    currentPageRef.current = next;
    visiblePageRef.current = next;
    setVisiblePage(next);
    onPageChange?.(next);
    // 高亮一闪：目录/搜索跳过去时，用户得看见自己落在哪一页。
    setFlashPages(new Set([next]));
    // 连点目录时，前一次的清空定时器不能把后一次的高亮一起清掉。
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current.clear();
    timersRef.current.add(later(() => setFlashPages(new Set()), 900));
    const host = hostRef.current;
    if (isContinuousLayout(layout)) {
      host?.querySelector<HTMLElement>(`.omi-pdf-page-slot[data-page='${next}']`)
        ?.scrollIntoView?.({ block: "start", behavior: scrollMotion() });
    } else {
      // 单页/双页布局下由 paint 负责重画，这里只需要等它落地后再滚。
      later(() => {
        host?.querySelector<HTMLElement>(`.omi-pdf-page-slot[data-page='${next}']`)
          ?.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
      }, 120);
    }
  }, [layout, later, onPageChange]);

  /**
   * 跳到某个搜索命中。
   * 🔴 只跳页是不够的：一页可能有十几处命中，用户还得自己再找一遍，
   *    "全文搜索"就退化成了"翻到那一页"。所以这里等页真正画出来之后
   *    再用文字偏移反查 DOM，把那一段滚进视野并闪一下。
   */
  const jumpToHit = useCallback((hit: PdfSearchHit) => {
    const state = docStateRef.current;
    const existing = pagesRef.current.get(hit.page);
    // 同页命中时 renderVersion 不会变化；页面已经画好就当场消费，
    // 否则 pending 会一直留到下一次缩放/换页才误闪。
    if (state && existing && existing.generation === state.generation) {
      pendingHitRef.current = null;
      setSearchFlash({ page: hit.page, start: hit.start, end: hit.end });
      later(() => setSearchFlash(null), 1600, true);
    } else {
      pendingHitRef.current = hit;
    }
    jumpToPage(hit.page);
  }, [jumpToPage, later]);

  // 页面画出来之后补做页内定位（跳页与渲染是异步的，两边都要等）。
  useEffect(() => {
    const pending = pendingHitRef.current;
    if (!pending) return;
    // 双页/连续布局里命中页不一定是 currentPage，按 pagesRef 找实际页。
    const state = pagesRef.current.get(pending.page);
    if (!state || state.generation !== generationRef.current) return;
    pendingHitRef.current = null;
    setSearchFlash({ page: pending.page, start: pending.start, end: pending.end });
    later(() => setSearchFlash(null), 1600, true);
  }, [renderVersion, later]);

  /** 把当前搜索命中画成正文里的高亮块，并在页内滚到它。 */
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !searchFlash) return;
    const pageState = pagesRef.current.get(searchFlash.page);
    if (!pageState) return;
    const range = rangeForOffsets(pageState.textLayer, searchFlash.start, searchFlash.end);
    if (!range) return;
    range.startContainer.parentElement?.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
    const pageRect = pageState.root.getBoundingClientRect();
    const layer = document.createElement("div");
    layer.className = "omi-pdf-search-mark";
    layer.setAttribute("aria-hidden", "true");
    for (const rect of [...range.getClientRects()]) {
      const normalized = normalizeRect(rect, pageRect);
      if (!normalized) continue;
      const mark = document.createElement("span");
      mark.style.left = `${clamp(normalized.x) * 100}%`;
      mark.style.top = `${clamp(normalized.y) * 100}%`;
      mark.style.width = `${clamp(normalized.width) * 100}%`;
      mark.style.height = `${clamp(normalized.height) * 100}%`;
      layer.appendChild(mark);
    }
    pageState.root.appendChild(layer);
    return () => layer.remove();
  }, [searchFlash, renderVersion]);

  // 连续滚动时，滚动位置才是「当前页」的真身：它决定阅读进度、
  // 缩略图高亮和翻页按钮显示的是哪一页。
  useEffect(() => {
    const shell = hostRef.current?.closest<HTMLElement>(".omi-pdf-shell") ?? null;
    if (!shell || !isContinuousLayout(layout)) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const host = hostRef.current;
        if (!host || hostRef.current === null) return;
        const shellTop = shell.getBoundingClientRect().top;
        let best = 0;
        let bestTop = Number.NEGATIVE_INFINITY;
        let first = 0;
        for (const slot of host.querySelectorAll<HTMLElement>(".omi-pdf-page-slot[data-page]")) {
          const pageNumber = Number(slot.dataset.page);
          if (!first) first = pageNumber;
          const top = slot.getBoundingClientRect().top - shellTop;
          // 取「视口顶部所在的最后一页」，而不是离顶部最近的页：
          // 后者在长页刚过半时就提前切页，进度与工具条会跳。
          // 双页同一行 top 相同，只认先出现的左页。
          if (top <= 8 && top > bestTop + 1) { bestTop = top; best = pageNumber; }
        }
        if (!best) best = first;
        if (!best || best === currentPageRef.current) return;
        currentPageRef.current = best;
        visiblePageRef.current = best;
        // 🔴 滚动不是"请求翻页"：走 onVisiblePageChange，不触发离开确认。
        (onVisiblePageChange ?? onPageChange)?.(best);
        setVisiblePage(best);
      });
    };
    shell.addEventListener("scroll", onScroll, { passive: true });
    return () => { shell.removeEventListener("scroll", onScroll); if (frame) window.cancelAnimationFrame(frame); };
  }, [layout, later, onPageChange, onVisiblePageChange]);

  /** 全文搜索：逐页取文字（原生层优先，扫描页回落到 OCR 缓存）。 */
  const runSearch = useCallback(async () => {
    const state = docStateRef.current;
    const query = searchQuery.trim();
    if (!state) return;
    if (!query) { setSearchHits([]); setSearchNotice(null); return; }
    // 每次搜索领一个 run 号：后一次搜索会让前一次提前收手，
    // 否则连按回车就是几个全文档扫描叠在一起跑。
    const run = (searchRunRef.current ?? 0) + 1;
    searchRunRef.current = run;
    setSearchBusy(true);
    setSearchNotice(null);
    const generation = state.generation;
    const needle = foldForSearch(query);
    const hits: PdfSearchHit[] = [];
    try {
      for (let pageNumber = 1; pageNumber <= state.pdf.numPages && hits.length < SEARCH_MAX_HITS; pageNumber += 1) {
        if (docStateRef.current?.generation !== generation || searchRunRef.current !== run) return;
        const live = pagesRef.current.get(pageNumber);
        let text = live?.text ?? "";
        if (!text.trim()) {
          const pdfPage = await state.pdf.getPage(pageNumber);
          try {
            const content = await pdfPage.getTextContent();
            text = content.items.map((item) => ("str" in item ? String(item.str) : "")).join("");
          } catch { text = ""; }
          releasePage(pdfPage);
          if (!text.trim()) {
            const ocr = await readCachedOcr(state, pageNumber);
            text = ocr ? ocr.lines.map((line) => line.text).join("") : "";
          }
        }
        const haystack = foldForSearch(text);
        let cursor = haystack.indexOf(needle);
        while (cursor !== -1 && hits.length < SEARCH_MAX_HITS) {
          hits.push({ page: pageNumber, start: cursor, end: cursor + needle.length, text: text.slice(Math.max(0, cursor - 24), cursor + needle.length + 24) });
          cursor = haystack.indexOf(needle, cursor + needle.length);
        }
      }
      if (docStateRef.current?.generation !== generation || searchRunRef.current !== run) return;
      setSearchHits(hits);
      setSearchIndex(hits.length ? 0 : -1);
      setSearchNotice(hits.length ? `${hits.length} 处匹配${hits.length >= SEARCH_MAX_HITS ? `（已截断到 ${SEARCH_MAX_HITS} 条）` : ""}` : "没有找到匹配的文本");
      if (hits.length) jumpToHit(hits[0]);
    } finally {
      if (docStateRef.current?.generation === generation && searchRunRef.current === run) setSearchBusy(false);
    }
  }, [jumpToHit, readCachedOcr, searchQuery]);

  useEffect(() => {
    if (sidebar === "outline") void loadOutline();
  }, [loadOutline, sidebar]);

  const paintOverlay = useCallback((state: PdfPageState) => {
    state.root.querySelector(".omi-pdf-annotation-layer")?.remove();
    const overlay = document.createElement("div");
    overlay.className = "omi-pdf-annotation-layer";
    overlay.setAttribute("aria-hidden", "true");
    const pageAnnotations = annotationsRef.current.filter((annotation) => {
      const anchor = annotationPdf(annotation);
      return anchor?.page === state.page && anchor.documentHash === state.hash;
    });
    for (const annotation of pageAnnotations) {
      const anchor = annotationPdf(annotation);
      if (!anchor) continue;
      // 存盘是文档坐标，画出来要转回当前显示方向（页面自带旋转 + 用户旋转）。
      const displayRotation = state.pageProxy.rotate + rotation;
      for (const docRect of anchor.rects) {
        const rect = displayRotation === 0 ? docRect : rectFromDocumentSpace(docRect, displayRotation);
        const mark = document.createElement("button");
        mark.type = "button";
        mark.className = `omi-pdf-annotation ${annotationStyleClass("omi-pdf-annotation-", annotation.color)}`;
        mark.dataset.annotationId = annotation.id;
        mark.style.left = `${clamp(rect.x) * 100}%`;
        mark.style.top = `${clamp(rect.y) * 100}%`;
        mark.style.width = `${clamp(rect.width) * 100}%`;
        mark.style.height = `${clamp(rect.height) * 100}%`;
        mark.title = annotation.isCard ? "思考卡片" : annotation.note || "标注";
        mark.addEventListener("click", (event) => {
          event.stopPropagation();
          if (draftDirtyRef.current) {
            setAnnotationError("当前标注还有未保存草稿，请先保存或放弃。");
            return;
          }
          setSelection(null);
          setNewMode(null);
          setActiveId(annotation.id);
          setNoteDraft(annotation.note);
        });
        overlay.appendChild(mark);
      }
    }
    state.root.appendChild(overlay);
    if (focusAnnotationId) {
      const target = [...overlay.querySelectorAll<HTMLElement>("[data-annotation-id]")].find((item) => item.dataset.annotationId === focusAnnotationId);
      if (target) {
        target.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
        target.classList.add("omi-pdf-annotation-focus");
        later(() => target.classList.remove("omi-pdf-annotation-focus"), 1300, true);
      }
    }
  }, [focusAnnotationId, later, rotation]);

  const updateOverlay = useCallback(() => {
    // 多页布局下每一页都要有自己的标注浮层，否则双页/连续滚动里
    // 非当前页的标注会整个消失。
    for (const state of [...pagesRef.current.values()]) {
      if (state.generation === generationRef.current) paintOverlay(state);
    }
  }, [paintOverlay]);



  useEffect(() => { updateOverlay(); }, [renderVersion, annotations, updateOverlay]);

  // 跳转高亮：目录/搜索落点闪一下，否则连续滚动里"跳过去了"和"没跳"很难分辨。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    for (const slot of host.querySelectorAll<HTMLElement>(".omi-pdf-page-slot")) {
      const pageNumber = Number(slot.dataset.page);
      slot.classList.toggle("is-flash", flashPages.has(pageNumber));
    }
  }, [flashPages, renderVersion]);

  const focusSourceInPage = useCallback(() => {
    const state = pageTextRef.current;
    const sourceAnchor = focusSource?.pdf;
    if (!state || !focusSource || focusSource.path !== path || !sourceAnchor || sourceAnchor.page !== state.page) return;
    if (sourceAnchor.documentHash !== state.hash) {
      setFocusNotice("这条出处来自旧版 PDF，当前文件未渲染旧标注。");
      return;
    }
    if (focusExpectedHash && focusExpectedHash !== state.hash) {
      setFocusNotice("当前 PDF 版本与证据版本不一致，未强行定位。");
      return;
    }
    const start = focusSource.start;
    const end = start + focusSource.quote.length;
    if (state.text.slice(start, end) !== focusSource.quote) {
      setFocusNotice("当前 PDF 文字已变化，无法可靠定位原出处。");
      return;
    }
    if (sourceAnchor.textSource !== sourceForRange(state, start, end)) {
      setFocusNotice(`这条出处来自 ${sourceAnchor.textSource === "ocr" ? "OCR" : "原生文字层"}，当前选区来源不同，未强行定位。`);
      return;
    }
    const range = rangeForOffsets(state.textLayer, start, end);
    if (!range) return;
    const current = document.getSelection();
    current?.removeAllRanges();
    current?.addRange(range);
    range.startContainer.parentElement?.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
    setFocusNotice("已定位 AI 引用出处。");
  }, [focusExpectedHash, focusSource, path]);

  useEffect(() => { focusSourceInPage(); }, [focusSourceInPage, renderVersion]);

  // Check the document identity and target page as soon as loading completes,
  // even when the parent clamps navigation before the target page is rendered.
  useEffect(() => {
    const sourceAnchor = focusSource?.pdf;
    const state = docStateRef.current;
    if (!focusSource || focusSource.path !== path || !sourceAnchor || !state) return;
    if (focusExpectedHash && focusExpectedHash !== state.hash) {
      setFocusNotice("当前 PDF 版本与证据版本不一致，未强行定位。");
    } else if (sourceAnchor.documentHash !== state.hash) {
      setFocusNotice("这条出处来自旧版 PDF，当前文件未渲染旧标注。");
    } else if (sourceAnchor.page < 1 || sourceAnchor.page > state.pdf.numPages) {
      setFocusNotice(`原出处位于第 ${sourceAnchor.page} 页，但当前 PDF 只有 ${state.pdf.numPages} 页，无法定位。`);
    }
  }, [docState, focusExpectedHash, focusSource, path]);

  const onSelection = useCallback(() => {
    const state = pageTextRef.current;
    const currentSelection = window.getSelection();
    if (!state || !currentSelection || currentSelection.isCollapsed || !currentSelection.toString().trim()) return;
    if (draftDirtyRef.current || savingRef.current) {
      setAnnotationError(savingRef.current
        ? "标注正在保存，请稍候。"
        : "当前标注还有未保存草稿，请先保存或放弃。\n重新选择不会覆盖草稿。");
      return;
    }
    const range = currentSelection.getRangeAt(0);
    // 多页布局下选区可能落在任意一页的 text layer 上，按实际归属页取 state，
    // 否则在双页/连续滚动里给非当前页做标注会锚到错误的页。
    const owner = [...pagesRef.current.values()].find((item) => item.root.contains(range.commonAncestorContainer))
      ?? state;
    if (!owner.textLayer.contains(range.startContainer) || !owner.textLayer.contains(range.endContainer)) return;
    const targetState = owner;
    const start = pointToOffset(targetState.textLayer, range.startContainer, range.startOffset);
    const end = pointToOffset(targetState.textLayer, range.endContainer, range.endOffset);
    if (end <= start) return;
    const quote = targetState.text.slice(start, end);
    if (!quote.trim()) return;
    const pageRect = targetState.root.getBoundingClientRect();
    const rects = uniqueRects([...range.getClientRects()].map((rect) => normalizeRect(rect, pageRect)).filter((rect): rect is PdfRect => rect !== null));
    if (!rects.length) return;
    const textSource = sourceForRange(targetState, start, end);
    const same = annotationsRef.current.find((annotation) => annotationMatches(annotation, { page: targetState.page, quote, start, end, prefix: "", suffix: "", rects, textSource, left: 0, top: 0 }, targetState.hash));
    if (same) {
      setSelection(null);
      setNewMode(null);
      setActiveId(same.id);
      setNoteDraft(same.note);
      return;
    }
    const bounds = range.getBoundingClientRect();
    const next: SelectionState = {
      page: targetState.page,
      quote,
      start,
      end,
      prefix: targetState.text.slice(Math.max(0, start - CONTEXT_CHARS), start),
      suffix: targetState.text.slice(end, end + CONTEXT_CHARS),
      rects,
      textSource,
      left: Math.max(8, bounds.left),
      top: Math.max(8, bounds.top - 42),
      range: range.cloneRange(),
    };
    setSelection(next);
    setActiveId(null);
    setNewMode(null);
    setNoteDraft("");
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.addEventListener("mouseup", onSelection);
    host.addEventListener("keyup", onSelection);
    return () => { host.removeEventListener("mouseup", onSelection); host.removeEventListener("keyup", onSelection); };
  }, [onSelection]);

  useEffect(() => {
    if (!registerZoom) return;
    registerZoom((factor) => {
      if (factor === 1) {
        setZoom(1);
        setFitMode("width");
        return;
      }
      setZoom((current) => clampZoom(current * factor));
      setFitMode("custom");
    });
  }, [registerZoom]);

  /* 整页预览走显式按钮，不再"点哪都弹"。
   * 🔴 阅读时点击页面主要用于定位/选字/取消选区，单击就弹灯箱会把选区打断，
   *    也没有对应的键盘路径。这里做的仍是**整页**放大，不是单图弹出：
   *    PDF 页是一张 canvas 位图，图片已和文字一起烘进位图里；整页放大
   *    复用当前页面 canvas，不受 pdf.js 内部表示影响。像素上限保护仍然生效，
   *    极高倍率下灯箱图像可能变软，不能把它当成原始 PDF 的无限分辨率导出。
   */
  /** 目录树。递归渲染，因为 PDF 书签本身就是任意深度的树。 */
  const renderOutline = (nodes: PdfOutlineItem[], depth = 0): React.ReactNode => nodes.map((node, index) => {
    const key = `${depth}:${index}:${node.title}`;
    const open = !collapsedOutline.has(key);
    const hasChildren = node.items.length > 0;
    return (
      <li key={key} className="omi-pdf-outline-item">
        <div className="omi-pdf-outline-row" style={{ paddingLeft: 8 + depth * 12 }}>
          {hasChildren ? (
            <button
              type="button"
              className="omi-pdf-outline-toggle"
              aria-expanded={open}
              aria-label={open ? `折叠 ${node.title}` : `展开 ${node.title}`}
              onClick={() => setCollapsedOutline((previous) => {
                const next = new Set(previous);
                if (next.has(key)) next.delete(key); else next.add(key);
                return next;
              })}
            >{open ? "▾" : "▸"}</button>
          ) : <span className="omi-pdf-outline-toggle omi-pdf-outline-toggle-empty" aria-hidden="true" />}
          <button
            type="button"
            className="omi-pdf-outline-link"
            disabled={node.page === null}
            onClick={() => { if (node.page) jumpToPage(node.page); }}
            title={node.page ? `跳到第 ${node.page} 页` : "这一条没有可用的页码"}
          >{node.title}</button>
          {node.page !== null && <span className="omi-pdf-outline-page">{node.page}</span>}
        </div>
        {hasChildren && open ? <ul className="omi-pdf-outline-list">{renderOutline(node.items, depth + 1)}</ul> : null}
      </li>
    );
  });

  /**
   * 打印。Tauri 的 webview 里 window.print 行为不可靠，
   * 所以走「把当前渲染好的 canvas 抽出来 → 新窗口 → 浏览器打印」这条确定的路。
   * 只打当前布局下已渲染的页，不为了打印把整份文档都渲染一遍（见 paint 的 OCR 说明）。
   */
  const printPages = useCallback(async () => {
    const pages = [...pagesRef.current.values()].sort((a, b) => a.page - b.page);
    if (!pages.length) return;
    const images = pages
      .map((item) => item.root.querySelector<HTMLCanvasElement>("canvas.omi-pdf-canvas")?.toDataURL("image/png"))
      .filter((src): src is string => Boolean(src));
    if (!images.length) return;
    const win = window.open("", "_blank");
    if (!win) { setAnnotationError("浏览器拦截了打印窗口，请允许弹出窗口后重试。"); return; }
    win.document.write(
      `<!doctype html><html><head><title>打印</title><style>@page{margin:12mm}body{margin:0}img{width:100%;page-break-after:always;display:block}</style></head><body>${images.map((src) => `<img src="${src}">`).join("")}</body></html>`,
    );
    win.document.close();
    win.focus();
    later(() => { win.print(); }, 350, true);
  }, [later]);

  const stepHit = useCallback((delta: number) => {
    setSearchIndex((previous) => {
      const next = Math.max(0, Math.min(searchHits.length - 1, previous + delta));
      const hit = searchHits[next];
      if (hit) jumpToHit(hit);
      return next;
    });
  }, [jumpToHit, searchHits]);

  const openPageShot = useCallback((pageNumber: number) => {
    const host = hostRef.current;
    const pageEl = host?.querySelector<HTMLElement>(`.omi-pdf-page[data-page="${pageNumber}"]`);
    if (!pageEl) {
      setOcrError("这一页还没有渲染完成，稍后再试");
      return;
    }
    const canvas = pageEl.querySelector("canvas");
    if (!canvas) return;
    let src: string;
    try {
      src = canvas.toDataURL("image/png");
    } catch {
      setOcrError("这一页的图像读不出来，没法放大");
      return;
    }
    if (!src || src === "data:,") return;
    setPageShot({ src, alt: `${fileNameOf(path)} 第 ${pageNumber} 页（整页）` });
  }, [path]);

  /* 页面位置记进「继续阅读」。PDF 是 canvas 位图渲染，字已经画进位图，
   * 字号与字体对它无效（见 readerSettings.ts 的说明），这里只管缩放与页码。 */
  const zoomBy = useCallback((factor: number) => {
    setZoom((current) => clampZoom(current * factor));
    setFitMode("custom");
  }, []);

  /** 适宽：100% 是「正好铺满可用宽度」，不是 PDF 的物理尺寸。 */
  const fitWidth = useCallback(() => {
    setZoom(1);
    setFitMode("width");
  }, []);

  /** 整页：按当前页的宽高比例取较小值，保证整页都在阅读区里。 */
  const fitPage = useCallback(() => {
    const metrics = fitMetricsRef.current;
    if (!metrics) return;
    setZoom(clampZoom(metrics.page / metrics.width));
    setFitMode("page");
  }, []);

  /** 实际大小：1 CSS px 对应 1 PDF pt，不再被适宽倍率放大或缩小。 */
  const actualSize = useCallback(() => {
    const metrics = fitMetricsRef.current;
    if (!metrics) return;
    setZoom(clampZoom(1 / metrics.width));
    setFitMode("actual");
  }, []);

  const setZoomPercent = useCallback((percent: number) => {
    const metrics = fitMetricsRef.current;
    if (!metrics) return;
    setZoom(clampZoom((percent / 100) / metrics.width));
    setFitMode("custom");
  }, []);

  const actualPercent = Math.round((fitMetrics?.width ?? 1) * zoom * 100);

  // 窗口/侧栏改变可用宽度后，适宽、整页和实际大小都要重新贴合；
  // 自定义比例则保持用户选定的倍率。
  useEffect(() => {
    if (!fitMetrics) return;
    const desired = fitMode === "width"
      ? 1
      : fitMode === "page"
        ? fitMetrics.page / fitMetrics.width
        : fitMode === "actual"
          ? 1 / fitMetrics.width
          : null;
    if (desired === null) return;
    const next = clampZoom(desired);
    setZoom((current) => (Math.abs(current - next) < 0.001 ? current : next));
  }, [fitMetrics, fitMode]);

  useEffect(() => {
    if (secondary || !pageCount || page < 1) return;
    reading.record({
      path,
      title: fileNameOf(path),
      kind: "pdf",
      progress: (page - 1) / Math.max(1, pageCount - 1),
      page,
      pageCount,
    });
  }, [page, pageCount, path, reading.record, secondary]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (draftDirty) { setConfirmClose(true); return; }
    setSelection(null);
    setActiveId(null);
    setNewMode(null);
    setNoteDraft("");
    setConfirmClose(false);
    document.getSelection()?.removeAllRanges();
  }, [draftDirty, saving]);

  const clearComposer = useCallback(() => {
    setSelection(null);
    setActiveId(null);
    setNewMode(null);
    setNoteDraft("");
    setConfirmClose(false);
    document.getSelection()?.removeAllRanges();
  }, []);

  useEffect(() => {
    if (!selection && !activeAnnotation) return;
    const handler = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); requestClose(); } };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeAnnotation, requestClose, selection]);

  const sourceFor = useCallback((anchor: { page: number; quote: string; start: number; end: number; prefix: string; suffix: string; rects: PdfRect[]; textSource: "text" | "ocr" }, annotationId?: string): ReadingSource => ({
    path,
    quote: anchor.quote,
    start: anchor.start,
    end: anchor.end,
    prefix: anchor.prefix,
    suffix: anchor.suffix,
    heading: `PDF 第 ${anchor.page} 页`,
    ...(annotationId ? { annotationId } : {}),
    pdf: pdfAnchorFor(anchor.page, docStateRef.current?.hash ?? "", anchor.textSource, anchor.rects),
  }), [path]);

  const askAi = useCallback((mode: "ask" | "check", preset?: ReadingPreset) => {
    if (!onReadingAi || saving) return;
    const presetLaunch = preset && mode === "ask" ? { question: preset.prompt, autoSubmit: true } : {};
    if (activeAnnotation && activeAnchor) {
      onReadingAi({ source: sourceFor({ page: activeAnchor.page, quote: activeAnnotation.quote, start: activeAnnotation.start, end: activeAnnotation.end, prefix: activeAnnotation.prefix, suffix: activeAnnotation.suffix, rects: activeAnchor.rects, textSource: activeAnchor.textSource }, activeAnnotation.id), mode, understanding: activeAnnotation.note, ...presetLaunch });
    } else if (selection) {
      const anchorState = pagesRef.current.get(selection.page) ?? pageTextRef.current;
      const displayRotation = (anchorState?.pageProxy.rotate ?? 0) + rotation;
      const rects = displayRotation === 0
        ? selection.rects
        : selection.rects.map((rect) => rectToDocumentSpace(rect, displayRotation));
      onReadingAi({ source: sourceFor({ ...selection, rects }), mode, understanding: noteDraft, ...presetLaunch });
    } else return;
    clearComposer();
  }, [activeAnchor, activeAnnotation, clearComposer, noteDraft, onReadingAi, saving, selection, sourceFor]);

  /** 2.0 D4：划词翻译。出处带 PDF 页码与位置，加入生词本后能回到原文。 */
  const translateSelection = useCallback(() => {
    if (!selection) return;
    const anchorState = pagesRef.current.get(selection.page) ?? pageTextRef.current;
    const displayRotation = (anchorState?.pageProxy.rotate ?? 0) + rotation;
    const rects = displayRotation === 0 ? selection.rects : selection.rects.map((rect) => rectToDocumentSpace(rect, displayRotation));
    const hash = docStateRef.current?.hash ?? "";
    const left = Math.max(8, Math.min(selection.left, window.innerWidth - 360));
    const top = Math.max(8, Math.min(selection.top, window.innerHeight - 230));
    setLookup({
      text: selection.quote,
      context: lookupContext(selection.prefix, selection.quote, selection.suffix),
      ...(hash.length === 64 && rects.length > 0 ? { source: sourceFor({ ...selection, rects }) } : {}),
      anchor: rangeAnchor(selection.range) ?? { left, top, right: left, bottom: top },
    });
    clearComposer();
  }, [clearComposer, rotation, selection, sourceFor]);

  /*
   * 2.0 D2：对照译文的页面范围。翻页版面里就是已画出的页；连续版面只取正在看的那一页
   * （双页连续再加同一行的另一页），预渲染的前后页不发送翻译。
   */
  const focusPage = isContinuousLayout(layout) ? (visiblePage || page) : page;
  const paragraphPages = useMemo<PdfParagraphPage[]>(() => {
    if (!bilingualOn || !docState) return [];
    const rendered = [...pagesRef.current.keys()];
    const partner = focusPage % 2 === 1 ? focusPage + 1 : focusPage - 1;
    const wanted = !isContinuousLayout(layout)
      ? rendered
      : rendered.filter((pageNumber) => pageNumber === focusPage || (layout === "scroll-double" && pageNumber === partner));
    return wanted.sort((a, b) => a - b).map((pageNumber) => ({ page: pageNumber, paragraphs: pagesRef.current.get(pageNumber)?.paragraphs ?? [] }));
    // pagesVersion 与 renderVersion 标记 pagesRef 里的页变了。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bilingualOn, docState, focusPage, layout, pagesVersion, renderVersion]);
  const paragraphPagesRef = useRef(paragraphPages);
  paragraphPagesRef.current = paragraphPages;

  useEffect(() => {
    if (!bilingualOn || !docState) return;
    const unregister = registerBilingualSurface(path, {
      collect: () => translatableTexts(paragraphPagesRef.current),
      apply: (entries) => setTranslations(new Map(entries)),
      clear: () => setTranslations(new Map()),
    });
    return () => {
      unregister();
      setTranslations(new Map());
    };
  }, [bilingualOn, docState, path]);

  const paragraphKey = paragraphPages.map(({ page: pageNumber, paragraphs }) => `${pageNumber}:${paragraphs.length}`).join(",");
  useEffect(() => {
    if (bilingualOn) bilingualSurfaceChanged(path);
    setParaHover(null);
    setParaPinned(null);
  }, [bilingualOn, paragraphKey, path]);

  const hoverPageParagraph = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const pageElement = (event.target as Element | null)?.closest?.(".omi-pdf-page") as HTMLElement | null;
    let id: string | null = null;
    if (pageElement) {
      const box = pageElement.getBoundingClientRect();
      const pageNumber = Number(pageElement.dataset.page);
      const shown = paragraphPagesRef.current.find((item) => item.page === pageNumber);
      if (shown && box.width > 0 && box.height > 0) {
        id = paragraphAt(shown.paragraphs, (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height)?.id ?? null;
      }
    }
    setParaHover((current) => (id === null ? (current?.fromPage ? null : current) : current?.id === id && current.fromPage ? current : { id, fromPage: true }));
  }, []);

  const activeParagraphId = paraHover?.id ?? paraPinned;
  // 页面上的高亮直接画进页面节点（页面由 pdf.js 命令式绘制，不归 React 管）。
  useEffect(() => {
    if (!activeParagraphId) return;
    const boxes: HTMLElement[] = [];
    for (const { page: pageNumber, paragraphs } of paragraphPages) {
      const paragraph = paragraphs.find((item) => item.id === activeParagraphId);
      const state = pagesRef.current.get(pageNumber);
      if (!paragraph || !state) continue;
      for (const rect of paragraph.rects) {
        const box = document.createElement("div");
        box.className = "omi-pdf-para-hl";
        box.style.left = `${rect.x * 100}%`;
        box.style.top = `${rect.y * 100}%`;
        box.style.width = `${rect.width * 100}%`;
        box.style.height = `${rect.height * 100}%`;
        state.root.insertBefore(box, state.textLayer.parentNode === state.root ? state.textLayer : null);
        boxes.push(box);
      }
    }
    return () => { for (const box of boxes) box.remove(); };
  }, [activeParagraphId, paragraphPages]);

  const pickParagraph = useCallback((id: string) => {
    setParaPinned((current) => (current === id ? null : id));
    // 等高亮画好后把它滚进视野（放大阅读时段落可能在视口外）。
    window.setTimeout(() => {
      const target = [...(hostRef.current?.querySelectorAll<HTMLElement>(".omi-pdf-para-hl") ?? [])][0];
      target?.scrollIntoView?.({ block: "center", behavior: scrollMotion() });
    }, 0);
  }, []);

  const saveNew = useCallback(async (mode: "underline" | "note" | "card", note: string, color: HighlightColor = "yellow") => {
    const selected = selectionRef.current;
    const state = pageTextRef.current;
    const documentState = docStateRef.current;
    if (!selected || !state || !documentState || saving) return;
    const same = annotationsRef.current.find((annotation) => annotationMatches(annotation, selected, documentState.hash));
    if (same) { setActiveId(same.id); setNoteDraft(same.note); setNewMode(null); return; }
    if (annotationsRef.current.some((annotation) => annotationOverlaps(annotation, selected, documentState.hash))) {
      setAnnotationError("选区与已有标注重叠，请重新选择未标注的文字。");
      return;
    }
    setSaving(true);
    try {
      // 选区所在的页不一定是 currentPage（双页右页），要按它自己的
      // /Rotate 加上用户旋转一起换算，不能只看 rotation state。
      const anchorState = pagesRef.current.get(selected.page) ?? pageTextRef.current;
      const displayRotation = (anchorState?.pageProxy.rotate ?? 0) + rotation;
      await createAnnotation({
        path,
        quote: selected.quote,
        start: selected.start,
        end: selected.end,
        prefix: selected.prefix,
        suffix: selected.suffix,
        note,
        isCard: mode === "card",
        color: mode === "underline" ? "underline" : mode === "card" ? "card" : color,
        // 🔴 存盘必须是文档原生坐标：选区是按当前显示方向量出来的，
        //    页面转过 90°/180° 后直接存，下次以 0° 打开就会错位。
        pdf: pdfAnchorFor(selected.page, documentState.hash, selected.textSource, displayRotation === 0 ? selected.rects : selected.rects.map((rect) => rectToDocumentSpace(rect, displayRotation))),
      });
      setAnnotations(await readAnnotations(path));
      setAnnotationError(null);
      setSelection(null);
      setNewMode(null);
      setNoteDraft("");
      document.getSelection()?.removeAllRanges();
      if (mode === "card") onOpenCards?.();
    } catch (cause) {
      setAnnotationError(`保存标注失败：${errorText(cause)}`);
    } finally {
      setSaving(false);
    }
  }, [later, onOpenCards, path, rotation, saving]);

  const saveExisting = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    try {
      const updated = await updateAnnotation(activeAnnotation.id, { note: noteDraft });
      if (updated) setAnnotations((current) => current.map((item) => item.id === updated.id ? updated : item));
      clearComposer();
    } catch (cause) {
      setAnnotationError(`保存标注失败：${errorText(cause)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, clearComposer, noteDraft, saving]);

  const toggleCard = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    try {
      const updated = await updateAnnotation(activeAnnotation.id, { note: noteDraft, isCard: !activeAnnotation.isCard });
      if (updated) setAnnotations((current) => current.map((item) => item.id === updated.id ? updated : item));
      clearComposer();
      if (!activeAnnotation.isCard) onOpenCards?.();
    } catch (cause) {
      setAnnotationError(`转换思考卡片失败：${errorText(cause)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, clearComposer, noteDraft, onOpenCards, saving]);

  const recolorExisting = useCallback(async (color: HighlightColor) => {
    if (!activeAnnotation || saving) return;
    setSaving(true);
    try {
      const updated = await updateAnnotation(activeAnnotation.id, { color });
      if (updated) setAnnotations((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (cause) {
      setAnnotationError(`修改颜色失败：${errorText(cause)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, saving]);

  const removeExisting = useCallback(async () => {
    if (!activeAnnotation || saving) return;
    let confirmed = false;
    try {
      confirmed = await confirmDialog(
        `确定删除这条${activeAnnotation.isCard ? "思考卡片" : "标注"}吗？原文件内容不会被删除。`,
        { title: "删除标注", kind: "warning" },
      );
    } catch (cause) {
      setAnnotationError(`删除标注失败：${errorText(cause)}`);
      return;
    }
    if (!confirmed) return;
    setSaving(true);
    try {
      await deleteAnnotation(activeAnnotation.id);
      setAnnotations((current) => current.filter((item) => item.id !== activeAnnotation.id));
      clearComposer();
    } catch (cause) {
      setAnnotationError(`删除标注失败：${errorText(cause)}`);
    } finally {
      setSaving(false);
    }
  }, [activeAnnotation, clearComposer, saving]);

  // 双页/连续布局里选区可能落在非 currentPage 的页上；用 currentPage
  // 过滤会让右页的选区与标注完全无法编辑。只要求选区/标注确实存在。
  const showSelectionComposer = !!selection && !activeAnnotation && !newMode;
  const showNewComposer = !!selection && !!newMode;
  const showExistingComposer = !!activeAnnotation;
  const showPasswordPrompt = passwordPrompt?.path === path && passwordPrompt.generation === generationRef.current;
  const composerLeft = selection ? Math.max(8, Math.min(selection.left, window.innerWidth - 360)) : 8;
  const composerTop = selection ? Math.max(8, Math.min(selection.top, window.innerHeight - 230)) : 76;

  return (
    <div className={`omi-pdf-shell${sidebar ? " has-sidebar" : ""}${bilingualOn && docState ? " has-bilingual" : ""}`} data-reading-theme={readingPalette.id}
      style={{ ["--pdf-page-bg" as string]: readingPalette.background }}>
      {showPasswordPrompt && passwordPrompt && (
        <section
          id="omi-pdf-password-dialog"
          className="omi-pdf-composer"
          role="dialog"
          aria-modal="true"
          aria-labelledby="omi-pdf-password-title"
          aria-describedby="omi-pdf-password-message"
        >
          <form id="omi-pdf-password-form" onSubmit={submitPassword}>
            <div className="omi-pdf-composer-heading">
              <strong id="omi-pdf-password-title">解锁 PDF</strong>
            </div>
            <p id="omi-pdf-password-message" className="omi-pdf-quote" role="status" aria-live="polite">
              {passwordPrompt.incorrect ? "密码错误，请重新输入。" : "这份 PDF 受密码保护，请输入密码。"}
            </p>
            <label htmlFor="omi-pdf-password">密码</label>
            <input
              id="omi-pdf-password"
              name="password"
              type="password"
              value={passwordValue}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              aria-invalid={passwordPrompt.incorrect}
              onChange={(event) => setPasswordValue(event.target.value)}
              style={{ display: "block", width: "100%", boxSizing: "border-box", marginTop: 5, border: "1px solid var(--border)", borderRadius: 6, padding: "7px 8px", outline: "none", color: "var(--text)", background: "var(--bg)" }}
            />
            <div className="omi-pdf-actions">
              <button type="button" onClick={cancelPassword}>取消</button>
              <button type="submit" className="primary">解锁</button>
            </div>
          </form>
        </section>
      )}
      {openError && <div className="omi-pdf-error" role="alert"><span>PDF 打开失败：{openError}</span></div>}
      {annotationError && <div className="omi-pdf-error" role="alert"><span>{annotationError}</span></div>}
      {focusNotice && <div className="omi-pdf-notice" role="status">{focusNotice}</div>}
      {ocrError && <div className="omi-pdf-error" role="alert"><span>{ocrError}</span><button type="button" onClick={() => void runOcr()}>重试</button></div>}
      {docState && sidebar && (
        <aside className="omi-pdf-sidebar" aria-label={sidebar === "outline" ? "PDF 目录" : sidebar === "thumbs" ? "页面缩略图" : "全文搜索"}>
          <div className="omi-pdf-sidebar-head">
            <strong>{sidebar === "outline" ? "目录" : sidebar === "thumbs" ? `页面 · 共 ${pageCount} 页` : "搜索"}</strong>
            <button type="button" onClick={() => setSidebar(null)} aria-label="关闭侧栏">×</button>
          </div>

          {sidebar === "outline" && (
            outlineError
              ? <p className="omi-pdf-sidebar-empty">{outlineError}</p>
              : outline === null
                ? <p className="omi-pdf-sidebar-empty"><span className="spin" />正在读取目录…</p>
                : outline.length === 0
                  ? <p className="omi-pdf-sidebar-empty">这份 PDF 没有内置书签目录</p>
                  : <ul className="omi-pdf-outline-list">{renderOutline(outline)}</ul>
          )}

          {sidebar === "thumbs" && (
            docState && (
              <div className="omi-pdf-thumbs omi-pdf-sidebar-scroll">
                {Array.from({ length: pageCount }, (_, index) => index + 1).map((pageNumber) => (
                  <PdfThumbnail
                    key={pageNumber}
                    pdf={docState.pdf}
                    pageNumber={pageNumber}
                    cache={thumbCacheRef.current}
                    width={216}
                    rotation={rotation}
                    active={(visiblePage || page) === pageNumber}
                    onJump={jumpToPage}
                  />
                ))}
              </div>
            )
          )}

          {sidebar === "search" && (
            <>
              <div className="omi-pdf-search-bar">
                <input
                  value={searchQuery}
                  placeholder="搜索全文（含 OCR 页）"
                  aria-label="在 PDF 中搜索"
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") void runSearch(); }}
                />
                <button type="button" onClick={() => void runSearch()} disabled={searchBusy}>{searchBusy ? "…" : "搜索"}</button>
              </div>
              {searchNotice && <p className="omi-pdf-sidebar-empty">{searchNotice}</p>}
              {searchHits.length > 0 && (
                <>
                  <div className="omi-pdf-search-nav">
                    <button type="button" disabled={searchIndex <= 0} onClick={() => stepHit(-1)} aria-label="上一个匹配">↑</button>
                    <span>{searchIndex + 1} / {searchHits.length}</span>
                    <button type="button" disabled={searchIndex >= searchHits.length - 1} onClick={() => stepHit(1)} aria-label="下一个匹配">↓</button>
                  </div>
                  <ul className="omi-pdf-search-hits">
                    {searchHits.map((hit, index) => (
                      <li key={`${hit.page}-${hit.start}-${index}`}>
                        <button
                          type="button"
                          className={index === searchIndex ? "is-active" : ""}
                          onClick={() => { setSearchIndex(index); jumpToHit(hit); }}
                        >
                          <span className="omi-pdf-search-page">第 {hit.page} 页</span>
                          <span className="omi-pdf-search-text">{hit.text.trim()}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </aside>
      )}

      <div className="omi-pdf-main">
      {docState && (
        <div className="omi-pdf-nav" role="toolbar" aria-label="页面导航">
          <button type="button" className={sidebar === "outline" ? "on" : ""} aria-pressed={sidebar === "outline"}
            title="目录" onClick={() => setSidebar(sidebar === "outline" ? null : "outline")}>目录</button>
          <button type="button" className={sidebar === "thumbs" ? "on" : ""} aria-pressed={sidebar === "thumbs"}
            title="页面缩略图" onClick={() => setSidebar(sidebar === "thumbs" ? null : "thumbs")}>页面</button>
          <button type="button" className={sidebar === "search" ? "on" : ""} aria-pressed={sidebar === "search"}
            title="全文搜索" onClick={() => setSidebar(sidebar === "search" ? null : "search")}>搜索</button>
          <span className="omi-pdf-nav-sep" aria-hidden="true" />
          <button type="button" className={layout === "single" ? "on" : ""} aria-pressed={layout === "single"}
            title="单页" onClick={() => setLayout("single")}>单页</button>
          <button type="button" className={layout === "double" ? "on" : ""} aria-pressed={layout === "double"}
            title="双页对照" onClick={() => setLayout("double")}>双页</button>
          <button type="button" className={layout === "scroll" ? "on" : ""} aria-pressed={layout === "scroll"}
            title="连续滚动" onClick={() => setLayout("scroll")}>连续</button>
          <button type="button" className={layout === "scroll-double" ? "on" : ""} aria-pressed={layout === "scroll-double"}
            title="双页连续滚动" onClick={() => setLayout("scroll-double")}>双页连续</button>
          <span className="omi-pdf-nav-sep" aria-hidden="true" />
          <button type="button" title="逆时针旋转 90°" aria-label="逆时针旋转" onClick={() => setRotation((value) => (value + 270) % 360)}>↺</button>
          <button type="button" title="顺时针旋转 90°" aria-label="顺时针旋转" onClick={() => setRotation((value) => (value + 90) % 360)}>↻</button>
          <button type="button" title="打印已渲染的页面" aria-label="打印" onClick={() => void printPages()}>打印</button>
          <button type="button" title="放大查看当前整页" onClick={() => openPageShot(visiblePage || page)}>整页预览</button>
          <button type="button" className={`omi-pdf-ocr-entry${ocrPanel ? " on" : ""}`}
            title="整篇 OCR：识别全文并导出到本地"
            aria-pressed={ocrPanel}
            onClick={() => setOcrPanel((value) => !value)}>
            {ocrBatch?.running ? `OCR ${ocrBatch.done}/${ocrBatch.total}` : "OCR 全文"}
          </button>
        </div>
      )}
      {docState && ocrPanel && (
        <section className="omi-pdf-ocr-panel" role="dialog" aria-label="整篇 OCR">
          <header className="omi-pdf-ocr-head">
            <div>
              <strong>整篇 OCR</strong>
              <span>共 {pageCount} 页</span>
            </div>
            <button type="button" className="omi-pdf-ocr-close" aria-label="关闭整篇 OCR" onClick={() => setOcrPanel(false)}>×</button>
          </header>
          <p className="omi-pdf-ocr-tip">有文字层的页直接取文字，扫描页逐页识别；结果按页缓存，可随时导出。</p>
          <label className="omi-pdf-ocr-fresh">
            <input type="checkbox" checked={ocrFresh} disabled={ocrBatch?.running} onChange={(event) => setOcrFresh(event.target.checked)} />
            忽略已缓存的 OCR，重新识别
          </label>
          <label className="omi-pdf-ocr-fresh">
            <input type="checkbox" checked={ocrAllPages} disabled={ocrBatch?.running} onChange={(event) => setOcrAllPages(event.target.checked)} />
            每页都跑 OCR（更慢，能识别图片里的字）
          </label>
          {ocrBatch && (
            <div className="omi-pdf-ocr-progress" aria-live="polite">
              <div className="omi-pdf-ocr-bar" role="progressbar" aria-valuemin={0} aria-valuemax={ocrBatch.total} aria-valuenow={ocrBatch.done}>
                <span style={{ width: `${ocrBatch.total ? Math.round((ocrBatch.done / ocrBatch.total) * 100) : 0}%` }} />
              </div>
              <div className="omi-pdf-ocr-stats">
                <span>{ocrBatch.done} / {ocrBatch.total} 页</span>
                <span>原生文字 {ocrBatch.nativePages} · OCR {ocrBatch.ocrPages}{ocrBatch.failedPages > 0 ? ` · 失败 ${ocrBatch.failedPages}` : ""}</span>
              </div>
              {ocrBatch.canceled && !ocrBatch.running && <div className="omi-pdf-ocr-note">已取消，可保存已完成部分。</div>}
              {ocrBatch.failedPages > 0 && !ocrBatch.running && <div className="omi-pdf-ocr-note">有 {ocrBatch.failedPages} 页识别失败，失败原因已写入导出内容，其余页仍可保存。</div>}
            </div>
          )}
          <div className="omi-pdf-ocr-actions">
            {ocrBatch?.running
              ? <button type="button" className="danger" onClick={cancelFullOcr}>取消识别</button>
              : <button type="button" className="primary" onClick={() => void runFullOcr()}>开始整篇识别</button>}
            <button type="button" onClick={() => void runOcr()} disabled={ocrBusy}>只识别当前页</button>
            <button type="button" onClick={() => void saveOcrText()} disabled={!ocrBatch?.textLength || ocrSave.busy}>
              {ocrSave.busy ? "保存中…" : ocrBatch?.running ? "保存当前结果" : "保存为 TXT"}
            </button>
          </div>
          {ocrSave.error && <div className="omi-pdf-ocr-error" role="alert">{ocrSave.error}</div>}
          {ocrSave.message && <div className="omi-pdf-ocr-note" role="status">{ocrSave.message}</div>}
          {ocrBatch?.textLength ? (
            <details
              className="omi-pdf-ocr-preview"
              open={ocrPreviewOpen}
              onToggle={(event) => setOcrPreviewOpen((event.currentTarget as HTMLDetailsElement).open)}
            >
              <summary>预览（{ocrBatch.textLength.toLocaleString()} 字）</summary>
              {/* 展开时才渲染正文：那两万字每页重渲染一次会拖慢整篇识别 */}
              {ocrPreviewOpen ? <pre>{ocrTextRef.current.slice(0, 20000)}{ocrTextRef.current.length > 20000 ? "\n…" : ""}</pre> : null}
            </details>
          ) : null}
        </section>
      )}
      <div ref={hostRef} className="omi-pdf-host" aria-busy={!docState && !showPasswordPrompt && !openError}
        onMouseMove={bilingualOn ? hoverPageParagraph : undefined}
        onMouseLeave={bilingualOn ? () => setParaHover((current) => (current?.fromPage ? null : current)) : undefined}>
        {!docState && !openError && !showPasswordPrompt && <div className="center-msg"><span className="spin" />正在打开 PDF…</div>}
      </div>
      </div>
      {bilingualOn && docState && (
        <PdfBilingualPane
          path={path}
          pages={paragraphPages}
          translations={translations}
          activeId={activeParagraphId}
          activeFromPage={Boolean(paraHover?.fromPage)}
          pinnedId={paraPinned}
          onHover={(id) => setParaHover(id ? { id, fromPage: false } : null)}
          onPick={pickParagraph}
        />
      )}
      {pageShot ? (
        <ImageLightbox src={pageShot.src} alt={pageShot.alt} onClose={() => setPageShot(null)} />
      ) : null}
      {docState && (
        <div className="omi-pdf-zoom" role="toolbar" aria-label="页面缩放">
          <button type="button" className={fitMode === "width" ? "on" : ""} aria-pressed={fitMode === "width"}
            disabled={!fitMetrics} onClick={fitWidth} title="适宽：铺满可用宽度">适宽</button>
          <button type="button" className={fitMode === "page" ? "on" : ""} aria-pressed={fitMode === "page"}
            disabled={!fitMetrics} onClick={fitPage} title="整页：宽高都放进阅读区">整页</button>
          <button type="button" className={fitMode === "actual" ? "on" : ""} aria-pressed={fitMode === "actual"}
            disabled={!fitMetrics} onClick={actualSize} title="实际大小：1:1 显示页面">实际</button>
          <span className="omi-pdf-zoom-sep" aria-hidden="true" />
          <button type="button" onClick={() => zoomBy(1 / PDF_ZOOM_STEP)} aria-label="缩小" title="缩小">−</button>
          {/* 滑块显示的是**实际**缩放比例：适宽 100% 只是刚好铺满宽度，
              和 PDF 的物理 100% 不是一回事。 */}
          <input
            type="range"
            min={PDF_ZOOM_MIN * 100}
            max={PDF_ZOOM_MAX * 100}
            step={1}
            value={Math.max(PDF_ZOOM_MIN * 100, Math.min(PDF_ZOOM_MAX * 100, actualPercent))}
            disabled={!fitMetrics}
            onChange={(event) => setZoomPercent(Number(event.target.value))}
            aria-label="页面缩放比例"
            aria-valuetext={`${actualPercent}%`}
            title={`${actualPercent}%`}
          />
          <output className="omi-pdf-zoom-value" title="当前实际缩放比例">{actualPercent}%</output>
          <button type="button" onClick={() => zoomBy(PDF_ZOOM_STEP)} aria-label="放大" title="放大">+</button>
          <span className="omi-pdf-zoom-hint">PDF 为固定版式，字号随页面缩放</span>
        </div>
      )}
      {showSelectionComposer && selection && (
        <SelectionToolbar
          className="omi-pdf-toolbar"
          dismissClassName="dismiss"
          ariaLabel="添加 PDF 标注"
          quote={selection.quote}
          getAnchor={() => rangeAnchor(selection.range)}
          fallback={{ left: composerLeft, top: composerTop }}
          disabled={saving}
          presets={pinnedPresets}
          onHighlight={(color) => void saveNew("note", "", color)}
          onUnderline={() => void saveNew("underline", "")}
          onNote={() => setNewMode("note")}
          onCard={() => setNewMode("card")}
          onPreset={onReadingAi ? (preset) => askAi("ask", preset) : undefined}
          onAsk={onReadingAi ? () => askAi("ask") : undefined}
          onTranslate={translateSelection}
          onClose={requestClose}
        />
      )}
      {lookup && <LookupPopover request={lookup} onClose={() => setLookup(null)} />}
      {showNewComposer && selection && newMode && (
        <div className="omi-pdf-composer" style={{ left: composerLeft, top: composerTop }} role="dialog" aria-label={newMode === "card" ? "保存思考卡片" : "保存 PDF 标注"}>
          <div className="omi-pdf-composer-heading"><strong>{newMode === "card" ? "思考卡片" : "添加标注"}</strong><button type="button" onClick={requestClose} aria-label="关闭">×</button></div>
          <div className="omi-pdf-quote">“{selection.quote}”</div>
          <textarea autoFocus rows={3} value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} placeholder={newMode === "card" ? "写下你的想法…" : "补充一点说明（可选）"} aria-label={newMode === "card" ? "卡片里的想法" : "标注说明"} />
          <div className="omi-pdf-actions"><button type="button" onClick={requestClose}>取消</button><button type="button" className="primary" disabled={saving} onClick={() => void saveNew(newMode, noteDraft)}>{saving ? "保存中…" : "保存"}</button></div>
          {confirmClose && <div className="omi-pdf-confirm">草稿尚未保存，确定放弃吗？<div><button type="button" onClick={() => setConfirmClose(false)}>继续编辑</button><button type="button" className="danger" onClick={() => { setConfirmClose(false); setSelection(null); setNewMode(null); setNoteDraft(""); }}>放弃草稿</button></div></div>}
        </div>
      )}
      {showExistingComposer && activeAnnotation && (
        <div className="omi-pdf-composer omi-pdf-existing" role="dialog" aria-label="编辑 PDF 标注">
          <div className="omi-pdf-composer-heading"><strong>{activeAnnotation.isCard ? "思考卡片" : "标注"}</strong><button type="button" onClick={requestClose} aria-label="关闭">×</button></div>
          <div className="omi-pdf-quote">“{activeAnnotation.quote}”</div>
          {!activeAnnotation.isCard && <HighlightColorPicker current={activeAnnotation.color} disabled={saving} onPick={(color) => void recolorExisting(color)} />}
          <textarea rows={3} value={noteDraft} onChange={(event) => setNoteDraft(event.target.value)} placeholder="记录一点想法…" aria-label={activeAnnotation.isCard ? "卡片里的想法" : "标注说明"} />
          <div className="omi-pdf-actions"><button type="button" className="danger" disabled={saving} onClick={() => void removeExisting()}>删除</button><button type="button" disabled={saving} onClick={() => void toggleCard()}>{activeAnnotation.isCard ? "取消卡片" : "转为思考卡片"}</button><button type="button" className="primary" disabled={saving} onClick={() => void saveExisting()}>{saving ? "保存中…" : "保存"}</button></div>
          {onReadingAi && <div className="omi-pdf-ai-actions"><button type="button" disabled={saving || draftDirty} onClick={() => askAi("ask")}>问这段 · 带出处</button><button type="button" disabled={saving || draftDirty} onClick={() => askAi("check")}>检查我的理解</button>{draftDirty && <small>先保存想法，再交给 AI 检查。</small>}</div>}
          {confirmClose && <div className="omi-pdf-confirm">草稿尚未保存，确定放弃吗？<div><button type="button" onClick={() => setConfirmClose(false)}>继续编辑</button><button type="button" className="danger" onClick={() => { setConfirmClose(false); setActiveId(null); setNoteDraft(""); }}>放弃草稿</button></div></div>}
        </div>
      )}
      {docState && pageTextRef.current?.page === currentPage && pageTextRef.current?.source === "ocr" && pageTextRef.current.text.length === 0 && (
        <div className="omi-pdf-scan-prompt omi-pdf-scan-prompt-floating"><strong>这是扫描页</strong><span>未识别到文字，可重试本页 OCR</span><button type="button" disabled={ocrBusy} onClick={() => void runOcr()}>{ocrBusy ? "识别中…" : "识别本页文字"}</button><button type="button" onClick={() => setOcrPanel(true)}>整篇 OCR</button></div>
      )}
      {docState && pageTextRef.current?.page === currentPage && (pageTextRef.current?.source === "ocr" || pageTextRef.current?.source === "mixed") && pageTextRef.current.text.length > 0 && (
        <div className={`omi-pdf-ocr-badge${(pageTextRef.current.ocrConfidence !== undefined && pageTextRef.current.ocrConfidence < 0.75 ? " low" : "")}`}>{pageTextRef.current.source === "mixed" ? "原生文字 + OCR 文字 · 请核对图片" : pageTextRef.current.ocrConfidence !== undefined && pageTextRef.current.ocrConfidence < 0.75 ? "OCR 文字 · 置信度较低，请核对原图" : `OCR 文字 · 平均置信度 ${Math.round((pageTextRef.current.ocrConfidence ?? 0) * 100)}%`}</div>
      )}
    </div>
  );
}

export default PdfViewer;
