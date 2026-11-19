// 标注导出（2.0 B11）：Markdown（按文档或按标签）、Obsidian 笔记、Readwise CSV、Anki 牌组。
// 纯函数：只生成文本，不写盘。默认只写文件名，不写本机完整路径。
import type { Annotation } from "./annotations";
import { recallContext } from "./reviewSchedule";
import type { StudyCard } from "./studyCards";

export type ExportFormat = "markdown-doc" | "markdown-tag" | "obsidian" | "readwise" | "anki";

export const EXPORT_FORMATS: ReadonlyArray<{ id: ExportFormat; label: string; detail: string }> = [
  { id: "markdown-doc", label: "Markdown · 按文档", detail: "一个文件，按文档分节" },
  { id: "markdown-tag", label: "Markdown · 按标签", detail: "一个文件，按标签分节；没有标签的单独一节" },
  { id: "obsidian", label: "Obsidian 笔记", detail: "选一个文件夹，每篇文档一个笔记，带属性和标签" },
  { id: "readwise", label: "Readwise CSV", detail: "Readwise 的 CSV 导入格式" },
  { id: "anki", label: "Anki 牌组", detail: "只导出卡片；在 Anki 里用「导入」打开，牌组名 OneOmi" },
];

export interface ExportOptions {
  includeAbsolutePaths?: boolean;
  /** 导出时间；测试传固定值。 */
  now?: number;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function stem(path: string): string {
  return basename(path).replace(/\.[^.]+$/, "") || basename(path);
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 本地时间 `YYYY-MM-DD HH:MM:SS`。 */
export function localDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function location(item: Annotation): string {
  if (item.epub?.chapter) return item.epub.chapter;
  if (!item.pdf) return "";
  return `第 ${item.pdf.page} 页${item.pdf.textSource === "ocr" ? " · OCR" : ""}`;
}

function quoteLines(text: string, marker = "> "): string {
  return text.split(/\r?\n/).map((line) => `${marker}${line}`.trimEnd()).join("\n");
}

function annotationBlock(item: Annotation, options: ExportOptions, showSource: boolean): string {
  const meta = [
    showSource ? (options.includeAbsolutePaths ? item.path : basename(item.path)) : "",
    location(item),
    item.isCard ? "卡片" : "",
    (item.tags ?? []).map((tag) => `#${tag.replace(/\s+/g, "-")}`).join(" "),
    localDateTime(item.updatedAt).slice(0, 16),
  ].filter(Boolean).join(" · ");
  const lines = [quoteLines(item.quote), ""];
  if (item.note.trim()) lines.push(item.note.trim(), "");
  lines.push(`<small>${meta}</small>`, "");
  return lines.join("\n");
}

/** 按文档、再按原文位置排序。 */
function byPosition(a: Annotation, b: Annotation): number {
  return a.path.localeCompare(b.path) || a.start - b.start || a.createdAt - b.createdAt;
}

/** 一个 Markdown 文件，按文档分节，节内按原文位置排序。 */
export function markdownByDocument(annotations: readonly Annotation[], options: ExportOptions = {}): string {
  const groups = new Map<string, Annotation[]>();
  for (const item of annotations.slice().sort(byPosition)) {
    const group = groups.get(item.path) ?? [];
    group.push(item);
    groups.set(item.path, group);
  }
  const sections = [...groups.entries()].map(([path, items]) => [
    `## ${options.includeAbsolutePaths ? path : basename(path)}`, "",
    ...items.map((item) => annotationBlock(item, options, false)),
  ].join("\n"));
  return [`# 我的标注`, "", `共 ${annotations.length} 条，导出于 ${localDateTime(options.now ?? Date.now()).slice(0, 16)}。`, "", ...sections].join("\n").trimEnd() + "\n";
}

/** 一个 Markdown 文件，按标签分节。一条标注有几个标签就出现在几节里。 */
export function markdownByTag(annotations: readonly Annotation[], options: ExportOptions = {}): string {
  const groups = new Map<string, { tag: string; items: Annotation[] }>();
  const untagged: Annotation[] = [];
  for (const item of annotations.slice().sort(byPosition)) {
    const tags = item.tags ?? [];
    if (tags.length === 0) untagged.push(item);
    for (const tag of tags) {
      const key = tag.toLocaleLowerCase();
      const group = groups.get(key) ?? { tag, items: [] };
      group.items.push(item);
      groups.set(key, group);
    }
  }
  const ordered = [...groups.values()].sort((a, b) => a.tag.localeCompare(b.tag, "zh-CN"));
  const sections = [
    ...ordered.map((group) => [`## #${group.tag}`, "", ...group.items.map((item) => annotationBlock(item, options, true))].join("\n")),
    ...(untagged.length ? [[`## 未加标签`, "", ...untagged.map((item) => annotationBlock(item, options, true))].join("\n")] : []),
  ];
  return [`# 我的标注（按标签）`, "", `共 ${annotations.length} 条，导出于 ${localDateTime(options.now ?? Date.now()).slice(0, 16)}。`, "", ...sections].join("\n").trimEnd() + "\n";
}

/** Obsidian 文件名不能含的字符换成空格。 */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return (cleaned || "未命名").slice(0, 120);
}

function obsidianTag(tag: string): string {
  return tag.replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_\-/]/gu, "");
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export interface ObsidianNote {
  fileName: string;
  content: string;
}

/** 每篇文档一个笔记：YAML 属性写来源与标签，每条标注写成一个 quote 标注框。重名的文件名加序号。 */
export function obsidianNotes(annotations: readonly Annotation[], options: ExportOptions = {}): ObsidianNote[] {
  const groups = new Map<string, Annotation[]>();
  for (const item of annotations.slice().sort(byPosition)) {
    const group = groups.get(item.path) ?? [];
    group.push(item);
    groups.set(item.path, group);
  }
  const used = new Set<string>();
  const exported = localDateTime(options.now ?? Date.now()).slice(0, 10);
  return [...groups.entries()].map(([path, items]) => {
    const base = safeFileName(stem(path));
    let fileName = `${base}.md`;
    for (let index = 2; used.has(fileName.toLocaleLowerCase()); index += 1) fileName = `${base} ${index}.md`;
    used.add(fileName.toLocaleLowerCase());
    const tags = [...new Set(["oneomi", ...items.flatMap((item) => (item.tags ?? []).map(obsidianTag))].filter(Boolean))];
    const body = items.map((item) => {
      const title = [location(item), item.isCard ? "卡片" : ""].filter(Boolean).join(" · ");
      const lines = [`> [!quote]${title ? ` ${title}` : ""}`, quoteLines(item.quote)];
      if (item.note.trim()) lines.push(">", quoteLines(item.note.trim()));
      if (item.tags?.length) lines.push(">", `> ${item.tags.map((tag) => `#${obsidianTag(tag)}`).join(" ")}`);
      return lines.join("\n");
    }).join("\n\n");
    const content = [
      "---",
      `source: ${yamlString(options.includeAbsolutePaths ? path : basename(path))}`,
      `annotations: ${items.length}`,
      `exported: ${exported}`,
      `tags: [${tags.map(yamlString).join(", ")}]`,
      "---",
      "",
      `# ${stem(path)}`,
      "",
      body,
      "",
    ].join("\n");
    return { fileName, content };
  });
}

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, "\"\"")}"` : value;
}

/** Readwise CSV 导入格式：Highlight, Title, Author, URL, Note, Location, Date。 */
export function readwiseCsv(annotations: readonly Annotation[]): string {
  const rows = [["Highlight", "Title", "Author", "URL", "Note", "Location", "Date"]];
  for (const item of annotations.slice().sort(byPosition)) {
    rows.push([item.quote, stem(item.path), "", "", item.note.trim(), item.pdf ? String(item.pdf.page) : "", localDateTime(item.createdAt)]);
  }
  return rows.map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}

function ankiHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
}

function ankiTag(value: string): string {
  return value.replace(/\s+/g, "_");
}

/**
 * Anki 的纯文本导入格式（文件头声明分隔符、笔记类型、牌组和标签列）。
 * 标注卡片：正面是想法加遮住摘录的前后文，背面是摘录；独立卡片按正反面导出。
 */
export function ankiTsv(annotationCards: readonly Annotation[], studyCards: readonly StudyCard[]): string {
  const lines = ["#separator:tab", "#html:true", "#notetype:Basic", "#deck:OneOmi", "#tags column:3"];
  for (const item of annotationCards) {
    const context = recallContext(item.prefix, item.suffix);
    const front = [
      item.note.trim() ? `${ankiHtml(item.note.trim())}<br><br>` : "",
      `${ankiHtml(context.before)} <b>[…]</b> ${ankiHtml(context.after)}`,
      `<br><small>${ankiHtml(basename(item.path))}${item.pdf ? ` · 第 ${item.pdf.page} 页` : item.epub?.chapter ? ` · ${ankiHtml(item.epub.chapter)}` : ""}</small>`,
    ].join("");
    const tags = ["OneOmi", ...(item.tags ?? []).map(ankiTag)].join(" ");
    lines.push([front, ankiHtml(item.quote), tags].join("\t"));
  }
  for (const card of studyCards) {
    const source = card.source ? `<br><small>${ankiHtml(basename(card.source.path))}</small>` : "";
    lines.push([ankiHtml(card.front), `${ankiHtml(card.back)}${source}`, `OneOmi OneOmi::${card.origin}`].join("\t"));
  }
  return lines.join("\n") + "\n";
}
