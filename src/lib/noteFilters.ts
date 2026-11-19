// 我的笔记的跨文档筛选（2.0 B1）：文字、文件、标签、颜色、日期。纯函数。
import type { Annotation } from "./annotations";

export type DateRange = "all" | "today" | "7d" | "30d" | "year";

export const DATE_RANGES: ReadonlyArray<{ id: DateRange; label: string }> = [
  { id: "all", label: "全部时间" },
  { id: "today", label: "今天" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "year", label: "今年" },
];

/** 颜色筛选的取值：五种划线色、下划线、卡片样式。与标注的 color 字段一致。 */
export const COLOR_FILTERS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "yellow", label: "黄色" },
  { id: "green", label: "绿色" },
  { id: "blue", label: "蓝色" },
  { id: "pink", label: "粉色" },
  { id: "purple", label: "紫色" },
  { id: "underline", label: "下划线" },
  { id: "card", label: "卡片样式" },
];

export interface NoteFilter {
  query: string;
  file: string;
  /** "all"、"none"（没有标签）或一个标签名。 */
  tag: string;
  /** "all" 或 COLOR_FILTERS 里的一个 id。 */
  color: string;
  date: DateRange;
}

export const EMPTY_FILTER: NoteFilter = { query: "", file: "all", tag: "all", color: "all", date: "all" };

/** 日期范围的起点（毫秒）。按本地日历算：今天从 0 点起，今年从 1 月 1 日起。 */
export function rangeStart(range: DateRange, now: number): number {
  if (range === "all") return 0;
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  if (range === "today") return date.getTime();
  if (range === "7d") return date.getTime() - 6 * 86_400_000;
  if (range === "30d") return date.getTime() - 29 * 86_400_000;
  date.setMonth(0, 1);
  return date.getTime();
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** 日期按最后修改时间算：新加的想法、标签也算「最近」。 */
export function matchesFilter(item: Annotation, filter: NoteFilter, now: number, extraText = ""): boolean {
  if (filter.file !== "all" && item.path !== filter.file) return false;
  const tags = item.tags ?? [];
  if (filter.tag === "none" && tags.length > 0) return false;
  if (filter.tag !== "all" && filter.tag !== "none" && !tags.some((tag) => tag.toLocaleLowerCase() === filter.tag.toLocaleLowerCase())) return false;
  if (filter.color !== "all" && item.color !== filter.color) return false;
  if (item.updatedAt < rangeStart(filter.date, now)) return false;
  const needle = filter.query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [item.quote, item.note, extraText, item.path, basename(item.path), ...tags.map((tag) => `#${tag}`)]
    .some((value) => value.toLocaleLowerCase().includes(needle));
}

/** 全部标注里出现过的标签，按使用次数从多到少，同次数按名称。 */
export function collectTags(annotations: readonly Annotation[]): Array<{ tag: string; count: number }> {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const item of annotations) {
    for (const tag of item.tags ?? []) {
      const key = tag.toLocaleLowerCase();
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { tag, count: 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN"));
}

/** 把输入框里的「a, b #c」拆成标签列表。 */
export function parseTagInput(value: string): string[] {
  return value.split(/[,，、\s]+/).map((item) => item.replace(/^#+/, "").trim()).filter(Boolean);
}
