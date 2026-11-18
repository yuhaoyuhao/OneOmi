// 选区工具条（2.0 H4）的纯规则：划线颜色与浮层定位。
//
// 定位原则：工具条不遮挡选中的文字。优先放在选区上方；上方放不下放到下方；
// 选区比视口还高时贴着视口顶部。选区滚出视口时隐藏，滚回来再出现。

/** 划线可选的颜色。id 写进标注的 color 字段；黄色是 1.x 的默认高亮色。 */
export const HIGHLIGHT_COLORS = [
  { id: "yellow", label: "黄色" },
  { id: "green", label: "绿色" },
  { id: "blue", label: "蓝色" },
  { id: "pink", label: "粉色" },
  { id: "purple", label: "紫色" },
] as const;

export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number]["id"];

/** 标注的 color 字段可能出现的全部取值：五种颜色、划线、卡片。 */
const KNOWN_STYLES = new Set<string>([...HIGHLIGHT_COLORS.map((color) => color.id), "underline", "card"]);

/**
 * 把标注的 color 转成 CSS 类名。color 来自磁盘上的 JSON，不认识的值一律按黄色画，
 * 不把任意字符串拼进 className。
 */
export function annotationStyleClass(prefix: string, color: string): string {
  return `${prefix}${KNOWN_STYLES.has(color) ? color : "yellow"}`;
}

export function isHighlightColor(value: string): value is HighlightColor {
  return HIGHLIGHT_COLORS.some((color) => color.id === value);
}

export interface AnchorRect { left: number; top: number; right: number; bottom: number }
export interface Size { width: number; height: number }
export interface Placement { left: number; top: number; placement: "above" | "below" | "pinned"; hidden: boolean }

const GAP = 8;
const MARGIN = 8;

export function placeToolbar(anchor: AnchorRect, size: Size, viewport: Size): Placement {
  const hidden = anchor.bottom < 0 || anchor.top > viewport.height;
  const maxLeft = Math.max(MARGIN, viewport.width - size.width - MARGIN);
  const center = (anchor.left + anchor.right) / 2 - size.width / 2;
  const left = Math.min(Math.max(MARGIN, center), maxLeft);
  const above = anchor.top - GAP - size.height;
  if (above >= MARGIN) return { left, top: above, placement: "above", hidden };
  const below = anchor.bottom + GAP;
  if (below + size.height <= viewport.height - MARGIN) return { left, top: below, placement: "below", hidden };
  return { left, top: MARGIN, placement: "pinned", hidden };
}
