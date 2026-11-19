// EPUB 标注（2.0 B8）：CFI 拼装、iframe 消息校验、发给 iframe 的高亮列表。
//
// 正文在沙箱 iframe 里，选区与高亮由 public/epub-frame.js 处理。iframe 只回报
// 正文坐标里的偏移、上下文和 CFI 的内容部分（从 <html> 往下的路径）；
// 这里补上包文档部分（/6/第几个 spine 项[idref]），拼成完整的 epubcfi(...)。
import type { Annotation, EpubAnchor } from "./annotations";

export interface EpubCfiPath {
  /** 起点与终点的公共父路径，例如 "/4/2[intro]"。 */
  parent: string;
  /** 从父路径到起点，例如 "/3:5"。 */
  start: string;
  end: string;
}

export interface FrameRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface FrameSelection {
  quote: string;
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  path: EpubCfiPath;
  /** 相对 iframe 视口的位置。 */
  rect: FrameRect;
}

/** 发给 iframe 的一条高亮。path 是 "父路径,起点,终点"。 */
export interface FrameMark {
  id: string;
  path: string;
  start: number;
  end: number;
  quote: string;
  prefix: string;
  suffix: string;
  style: string;
}

const MAX_QUOTE = 12_000;
const MAX_CONTEXT = 200;
const MAX_PATH = 1_500;
const STEP = String.raw`\/\d+(?:\[(?:\^.|[^\]^])*\])?`;
const PARENT_PATTERN = new RegExp(`^(?:${STEP})+$`);
const LOCAL_PATTERN = new RegExp(`^(?:${STEP})*\\/\\d+:\\d+$`);

export function escapeCfi(value: string): string {
  return value.replace(/[\^[\](),;=]/g, "^$&");
}

/** 包文档里 spine 项的步骤。spine 一般是 OPF 的第三个子元素，所以是 /6。 */
export function epubPackageStep(spineIndex: number, idref: string): string {
  return `/6/${(spineIndex + 1) * 2}${idref ? `[${escapeCfi(idref)}]` : ""}`;
}

export function buildEpubCfi(spineIndex: number, idref: string, path: EpubCfiPath): string {
  return `epubcfi(${epubPackageStep(spineIndex, idref)}!${path.parent},${path.start},${path.end})`;
}

/** 完整 CFI 里 "!" 之后、末尾 ")" 之前的部分；格式不对时返回 null。 */
export function cfiContentPath(cfi: string): string | null {
  if (!cfi.startsWith("epubcfi(") || !cfi.endsWith(")")) return null;
  const bang = cfi.indexOf("!");
  if (bang < 0) return null;
  return cfi.slice(bang + 1, -1);
}

export function hrefPath(href: string): string {
  return href.split("#", 1)[0].split("?", 1)[0];
}

export function sameChapter(left: string, right: string): boolean {
  return hrefPath(left) === hrefPath(right);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePath(value: unknown): EpubCfiPath | null {
  if (!isRecord(value)) return null;
  const { parent, start, end } = value;
  if (typeof parent !== "string" || typeof start !== "string" || typeof end !== "string") return null;
  if (parent.length + start.length + end.length > MAX_PATH) return null;
  if (!PARENT_PATTERN.test(parent) || !LOCAL_PATTERN.test(start) || !LOCAL_PATTERN.test(end)) return null;
  return { parent, start, end };
}

/** iframe 回报的选区：类型、长度、偏移都对得上才接受。 */
export function parseFrameSelection(value: unknown): FrameSelection | null {
  if (!isRecord(value)) return null;
  const { quote, start, end, prefix, suffix, rect } = value;
  if (typeof quote !== "string" || !quote.trim() || quote.length > MAX_QUOTE) return null;
  if (!isFiniteNumber(start) || !isFiniteNumber(end) || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end - start !== quote.length) return null;
  if (typeof prefix !== "string" || typeof suffix !== "string" || prefix.length > MAX_CONTEXT || suffix.length > MAX_CONTEXT) return null;
  const path = parsePath(value.path);
  if (!path) return null;
  const box = parseRect(rect) ?? { left: 0, top: 0, right: 0, bottom: 0 };
  return { quote, start, end, prefix, suffix, path, rect: box };
}

export function parseRect(value: unknown): FrameRect | null {
  if (!isRecord(value)) return null;
  const { left, top, right, bottom } = value;
  if (![left, top, right, bottom].every(isFiniteNumber)) return null;
  return { left: left as number, top: top as number, right: right as number, bottom: bottom as number };
}

/** 本章的标注转成发给 iframe 的高亮。 */
export function frameMarks(annotations: readonly Annotation[], chapterHref: string): FrameMark[] {
  return annotations
    .filter((item) => item.epub && sameChapter(item.epub.href, chapterHref))
    .map((item) => ({
      id: item.id,
      path: cfiContentPath((item.epub as EpubAnchor).cfi) ?? "",
      start: item.start,
      end: item.end,
      quote: item.quote,
      prefix: item.prefix,
      suffix: item.suffix,
      style: item.isCard ? "card" : item.color,
    }));
}

/** 新选区与本章已有标注是否重叠。 */
export function overlapsExisting(selection: Pick<FrameSelection, "start" | "end">, annotations: readonly Annotation[], chapterHref: string): boolean {
  return annotations.some((item) => item.epub && sameChapter(item.epub.href, chapterHref) && item.start < selection.end && selection.start < item.end);
}

/** 标注在书里的位置说明，例如「第 3 章」或目录里的章节名。 */
export function epubLocationLabel(annotation: Pick<Annotation, "epub">): string {
  return annotation.epub?.chapter?.trim() ?? "";
}
