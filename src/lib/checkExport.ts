import type { KnowledgeCheckRecord } from "./knowledgeChecks";
import type { KnowledgeCheckRevision } from "./checkRevisions";

export interface CheckExportOptions {
  includeAbsolutePaths?: boolean;
}

export interface AnnotationExportItem {
  /** 仅用于按 id 关联“理解检查时的原话”；导出内容本身不需要。 */
  id?: string;
  path: string;
  quote: string;
  note: string;
  isCard: boolean;
  updatedAt: number;
  pdf?: { page: number; textSource: "text" | "ocr" } | null;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function displayDate(timestamp: number): string {
  if (!timestamp) return "未知时间";
  return new Date(timestamp).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function sourceLabel(record: KnowledgeCheckRecord, includeAbsolutePaths: boolean): string {
  const source = record.task.source;
  const name = includeAbsolutePaths ? source.path : basename(source.path);
  const page = source.pdf ? ` · 第 ${source.pdf.page} 页${source.pdf.textSource === "ocr" ? " · OCR 识别" : ""}` : "";
  const section = !source.pdf && source.heading ? ` · ${source.heading}` : "";
  return `${name}${page}${section}`;
}

function evidenceLabel(record: KnowledgeCheckRecord, evidenceId: string, includeAbsolutePaths: boolean): string {
  const evidence = record.response.packet.evidence.find((item) => item.id === evidenceId);
  if (!evidence) return `证据 ${evidenceId}（快照中已缺失）`;
  const name = includeAbsolutePaths ? evidence.path : basename(evidence.path);
  const section = evidence.section ? ` · ${evidence.section}` : "";
  const page = evidence.page ? ` · 第 ${evidence.page} 页` : "";
  const kind = evidence.sourceKind === "original" ? "原始资料"
    : evidence.sourceKind === "personalNote" ? "个人笔记"
      : evidence.sourceKind === "aiGenerated" ? "AI 生成"
        : "未标注";
  return `${name}${section}${page} · ${kind}`;
}

function checkKindLabel(kind: string): string {
  return kind === "correct" ? "理解正确"
    : kind === "missing" ? "有遗漏"
      : kind === "misread" ? "可能误读"
        : "材料不足";
}

function supplementKindLabel(kind: string): string {
  return kind === "support" ? "支持" : kind === "context" ? "补充背景" : "存在冲突";
}

function quoteBlock(text: string): string {
  return text.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
}

function revisionBlock(value: KnowledgeCheckRevision | readonly KnowledgeCheckRevision[] | undefined): string[] {
  const revisions = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (revisions.length === 0) return ["**修订后理解**：尚未保存用户修订。"];
  return revisions.flatMap((revision) => [
    "### 修订后理解（用户）", "", revision.text, "", `保存时间：${displayDate(revision.createdAt)}`, "",
  ]);
}

export function exportKnowledgeChecksMarkdown(
  records: KnowledgeCheckRecord[],
  revisionsByCheck: ReadonlyMap<string, KnowledgeCheckRevision | readonly KnowledgeCheckRevision[] | undefined>,
  options: CheckExportOptions = {},
): string {
  const includeAbsolutePaths = options.includeAbsolutePaths === true;
  const blocks = records.map((record) => {
    const response = record.response;
    const lines: string[] = [
      `## ${record.task.mode === "selection" ? "选区理解检查" : "整篇理解检查"} · ${sourceLabel(record, includeAbsolutePaths)}`,
      "",
      `检查时间：${displayDate(record.createdAt)}`,
      "",
      "### 检查前理解（用户）",
      "",
      record.originalUnderstanding ?? record.task.understanding,
      "",
      "### AI 检查总结",
      "",
      response.answer || "（未返回总结）",
    ];

    if (response.checks.length > 0) {
      lines.push("", "### AI 检查项", "");
      response.checks.forEach((check) => {
        lines.push(`#### ${checkKindLabel(check.kind)}`, "", check.text);
        if (check.suggestion.trim()) lines.push("", `建议：${check.suggestion}`);
        check.sources.forEach((source) => {
          lines.push("", `出处（${evidenceLabel(record, source.evidenceId, includeAbsolutePaths)}）：`, quoteBlock(source.exactQuote));
        });
      });
    }

    if (response.supplements.length > 0) {
      lines.push("", "### 补充资料", "");
      response.supplements.forEach((supplement) => {
        lines.push(`#### ${supplementKindLabel(supplement.kind)}`, "", supplement.text);
        supplement.sources.forEach((source) => {
          lines.push("", `出处（${evidenceLabel(record, source.evidenceId, includeAbsolutePaths)}）：`, quoteBlock(source.exactQuote));
        });
      });
    }

    const limitations = [...response.limitations, ...response.gaps.map((gap) => gap.detail)];
    if (response.status.kind === "partial") {
      limitations.unshift("本次检查使用的是部分覆盖材料，不能据此认定文章没有相关内容。");
    }
    if (limitations.length > 0) {
      lines.push("", "### 覆盖限制", "");
      limitations.forEach((item) => lines.push(`- ${item}`));
    }

    lines.push("", ...revisionBlock(revisionsByCheck.get(record.id)));
    lines.push("", `用量：${response.usage ? `${response.usage.totalTokens.toLocaleString()} tokens` : "未知"}`);
    return lines.join("\n");
  });
  return blocks.length === 0 ? "# 理解检查\n\n没有匹配的检查记录。\n" : `# 理解检查\n\n${blocks.join("\n\n---\n\n")}\n`;
}

export function exportCheckRevisionsMarkdown(
  revisions: readonly KnowledgeCheckRevision[],
  options: CheckExportOptions = {},
): string {
  return "# 理解修订\n\n" + revisions.map((revision) => {
    const source = revision.source;
    const name = options.includeAbsolutePaths ? source.path : basename(source.path);
    return [
      `## ${revision.isCard ? "修订卡片" : "用户修订"} · ${name}`,
      "", source.quote ? quoteBlock(source.quote) : "整篇笔记（文章级出处）",
      "", "### 修订后理解（用户）", "", revision.text, "",
      `来源：${name}${source.pdf ? ` · 第 ${source.pdf.page} 页${source.pdf.textSource === "ocr" ? " · OCR" : ""}` : source.heading ? ` · ${source.heading}` : ""}`,
      `保存时间：${displayDate(revision.createdAt)}`,
    ].join("\n");
  }).join("\n\n---\n\n") + "\n";
}

export function exportAnnotationsMarkdown(
  items: AnnotationExportItem[],
  options: CheckExportOptions & { understandingByAnnotationId?: Map<string, string> } = {},
): string {
  const includeAbsolutePaths = options.includeAbsolutePaths === true;
  const blocks = items.map((item) => {
    const source = includeAbsolutePaths ? item.path : basename(item.path);
    const pdf = item.pdf
      ? ` · 第 ${item.pdf.page} 页${item.pdf.textSource === "ocr" ? " · OCR 识别文字" : ""}`
      : "";
    const note = item.note.trim();
    // 空笔记卡片在界面里会展示“理解检查时的原话”；导出也必须用同一份
    // 内容并标明来源，否则用户看到和导出的不是同一条记录。
    const fallback = note || !item.id ? "" : (options.understandingByAnnotationId?.get(item.id) ?? "").trim();
    const label = note ? "想法" : fallback ? "理解检查时的原话" : "想法";
    return [
      `## ${item.isCard ? "思考卡片" : "标注"} · ${source}`,
      "",
      `> ${item.quote.split("\n").join("\n> ")}`,
      "",
      `**${label}**：${note || fallback || "（未记录想法）"}`,
      "",
      `来源：${source}${pdf}`,
      `记录时间：${displayDate(item.updatedAt)}`,
    ].join("\n");
  });
  const title = items.every((item) => item.isCard) ? "# 思考卡片" : "# 标注与思考卡片";
  return `${title}\n\n${blocks.join("\n\n---\n\n")}\n`;
}
