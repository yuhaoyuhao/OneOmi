/**
 * 三栏布局（2.0 H5）的纯规则：栏宽范围、标签取值、文档目录的提取。
 *
 * 左栏：文件、标签和目录。中间：正文。右栏：笔记、对话、工作室三个标签。
 * 两侧都可以收起；宽度、标签、开合状态随工作现场保存。
 */

/**
 * 左栏停在哪个视图。"files" 包括文件和标签两个视图，二者的切换由 Sidebar 自己记。
 * "info" 是当前文档的元数据与相关内容（2.0 F3/F4）。
 */
export type LeftPaneTab = "files" | "outline" | "info";
export type RightPaneTab = "notes" | "chat" | "studio";

export const RIGHT_PANE_TABS: { id: RightPaneTab; label: string }[] = [
  { id: "notes", label: "笔记" },
  { id: "chat", label: "对话" },
  { id: "studio", label: "工作室" },
];

export const LEFT_WIDTH = { min: 180, max: 380, fallback: 230 } as const;
export const RIGHT_WIDTH = { min: 320, max: 760, fallback: 440 } as const;

/** 左栏拖动可以产生亚像素宽度；写入工作现场时才取整。 */
export function limitLeftWidth(width: number): number {
  return Math.max(LEFT_WIDTH.min, Math.min(LEFT_WIDTH.max, width));
}

export function clampWidth(value: unknown, range: { min: number; max: number; fallback: number }): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return range.fallback;
  return Math.max(range.min, Math.min(range.max, Math.round(number)));
}

export function isLeftPaneTab(value: unknown): value is LeftPaneTab {
  return value === "files" || value === "outline" || value === "info";
}

export function isRightPaneTab(value: unknown): value is RightPaneTab {
  return value === "notes" || value === "chat" || value === "studio";
}

/**
 * 旧版工作现场只记了「文档笔记开着」。新字段缺失时按旧字段推断，
 * 升级后第一次打开，右栏的样子与升级前一致。
 */
export function rightPaneFromLayout(layout: { rightPaneOpen?: unknown; rightPaneTab?: unknown; showReaderNotes?: unknown }): { open: boolean; tab: RightPaneTab } {
  const tab = isRightPaneTab(layout.rightPaneTab) ? layout.rightPaneTab : "notes";
  if (typeof layout.rightPaneOpen === "boolean") return { open: layout.rightPaneOpen, tab };
  if (layout.showReaderNotes === true) return { open: true, tab: "notes" };
  return { open: false, tab };
}

/** 键盘调宽：右栏的分隔条在栏的左边，向左键加宽。 */
export function nudgeRightWidth(width: number, key: string): number | null {
  if (key !== "ArrowLeft" && key !== "ArrowRight") return null;
  return clampWidth(width + (key === "ArrowLeft" ? 20 : -20), RIGHT_WIDTH);
}

export interface OutlineEntry {
  /** 1–4，对应 h1–h4。 */
  level: number;
  text: string;
  /** 在本次收集结果中的序号，点击时按序号找回标题元素。 */
  index: number;
}

export const OUTLINE_LIMIT = 300;
const OUTLINE_SELECTOR = "h1, h2, h3, h4";
/** 浮层、面板、工具条里的标题不是正文的标题。 */
const OUTLINE_EXCLUDE = "[role='dialog'], [role='toolbar'], .omi-selection-toolbar, .reader-settings-popover, [hidden], [aria-hidden='true']";

/** 从正文区域收集标题。返回条目与对应元素，元素用于点击后滚动。 */
export function collectOutline(root: ParentNode | null | undefined, limit = OUTLINE_LIMIT): { entries: OutlineEntry[]; elements: Element[] } {
  const entries: OutlineEntry[] = [];
  const elements: Element[] = [];
  if (!root) return { entries, elements };
  for (const element of Array.from(root.querySelectorAll(OUTLINE_SELECTOR))) {
    if (entries.length >= limit) break;
    if (element.closest(OUTLINE_EXCLUDE)) continue;
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const level = Number(element.tagName.slice(1));
    entries.push({ level: Number.isInteger(level) && level >= 1 && level <= 4 ? level : 4, text: text.length > 120 ? `${text.slice(0, 119)}…` : text, index: entries.length });
    elements.push(element);
  }
  return { entries, elements };
}

/** 这几类阅读器自带目录面板，左栏「目录」给出打开它的入口。 */
export const VIEWER_OUTLINE_KINDS = ["pdf", "epub", "docx", "pptx", "xlsx"] as const;

export function viewerHasOwnOutline(kind: string | null | undefined): boolean {
  return !!kind && (VIEWER_OUTLINE_KINDS as readonly string[]).includes(kind);
}

/** 两个目录列表是否相同：相同就不触发重渲染。 */
export function sameOutline(a: OutlineEntry[], b: OutlineEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry.level === b[index].level && entry.text === b[index].text);
}
