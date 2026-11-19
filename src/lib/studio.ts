// 工作室（2.0 C1–C4）：与 src-tauri/src/studio.rs、knowledge/studio.rs 的序列化形状对应。
// 另有纯函数：出处编号与定位、Markdown 导出、测验错题与闪卡转复习卡片。都不写盘。

import type { Annotation } from "./annotations";
import { sourceFromEvidence } from "./evidenceSource";
import type { Evidence, RetrievalPacket } from "./knowledgeTypes";
import { evidenceLabel, type AnswerCitation, type AnswerSentence } from "./libraryQa";
import type { ReadingAiProviderInfo, ReadingAiUsage, ReadingSource } from "./readingAiTypes";
import type { NewStudyCard } from "./studyCards";

export type StudioOutput = "summary" | "quiz" | "flashcards";

export const STUDIO_OUTPUTS: ReadonlyArray<{ id: StudioOutput; label: string; detail: string }> = [
  { id: "summary", label: "分层摘要", detail: "一句话、一段话、逐章节，每句带出处" },
  { id: "quiz", label: "测验", detail: "选择题和简答题；答完显示出处，答错的进入复习" },
  { id: "flashcards", label: "闪卡", detail: "逐张确认后才进入复习" },
];

export function outputLabel(output: StudioOutput): string {
  return STUDIO_OUTPUTS.find((item) => item.id === output)?.label ?? output;
}

export const STUDIO_COUNT_RANGE = { min: 3, max: 20 } as const;
export const STUDIO_DEFAULT_COUNT: Record<StudioOutput, number> = { summary: 0, quiz: 6, flashcards: 10 };
export const STUDIO_MAX_DOCUMENTS = 20;
export const STUDIO_MAX_HIGHLIGHTS = 80;

export interface HighlightInput {
  /** 标注 id。 */
  id: string;
  fileName: string;
  quote: string;
  note: string;
  page: number | null;
}

export type StudioSource =
  | { kind: "documents"; paths: string[] }
  | { kind: "libraries"; libraryIds: string[] }
  | { kind: "highlights"; items: HighlightInput[] };

export interface StudioPrepareRequest {
  output: StudioOutput;
  source: StudioSource;
  /** 测验题数或闪卡张数；0 表示默认值。 */
  count: number;
}

export interface StudioCoverage {
  fileName: string;
  path: string;
  sections: number;
  chunks: number;
  sampledSections: number;
  sampledChunks: number;
}

export interface StudioPacket {
  requestId: string;
  output: StudioOutput;
  count: number;
  task: "reading" | "knowledgeCheck";
  evidence: Evidence[];
  highlights: HighlightInput[];
  coverage: StudioCoverage[];
  gaps: RetrievalPacket["gaps"];
  estimatedTokens: number;
  totalTokens: number;
  budgetTokens: number;
  maxOutputTokens: number;
}

export interface SummaryChapter {
  title: string;
  sentences: AnswerSentence[];
}

export interface StudioSummary {
  oneSentence: AnswerSentence | null;
  paragraph: AnswerSentence[];
  chapters: SummaryChapter[];
}

export interface QuizItem {
  kind: "choice" | "short";
  question: string;
  options: string[];
  answerIndex: number | null;
  answer: string;
  explanation: string;
  citations: AnswerCitation[];
}

export interface Flashcard {
  front: string;
  back: string;
  citations: AnswerCitation[];
}

export interface StudioResult {
  requestId: string;
  output: StudioOutput;
  providerInfo: ReadingAiProviderInfo;
  usage: ReadingAiUsage | null;
  summary: StudioSummary | null;
  quiz: QuizItem[];
  flashcards: Flashcard[];
  limitations: string[];
  rejectedCitations: number;
  rejectedItems: number;
  evidence: Evidence[];
  highlights: HighlightInput[];
}

/** 一处可点的出处：编号与发给模型时的 E# 一致（先正文片段，后划线）。 */
export interface CitationRef {
  number: number;
  label: string;
  source: ReadingSource | null;
  /** 正文片段的文档哈希，打开原文时用来核对版本。 */
  expectedHash?: string;
}

export interface CitationContext {
  evidence: readonly Evidence[];
  highlights: readonly HighlightInput[];
  /** 划线 id → 原文位置。生成时由界面从标注记下。 */
  highlightSources: Readonly<Record<string, ReadingSource>>;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** 一条标注转成工作室的划线材料，并记下它在原文里的位置。 */
export function highlightFromAnnotation(annotation: Annotation): { input: HighlightInput; source: ReadingSource } {
  return {
    input: {
      id: annotation.id,
      fileName: basename(annotation.path),
      quote: annotation.quote,
      note: annotation.note.trim(),
      page: annotation.pdf?.page ?? null,
    },
    source: {
      path: annotation.path,
      quote: annotation.quote,
      start: annotation.start,
      end: annotation.end,
      prefix: annotation.prefix,
      suffix: annotation.suffix,
      heading: "",
      annotationId: annotation.id,
      ...(annotation.pdf === undefined ? {} : { pdf: JSON.parse(JSON.stringify(annotation.pdf)) }),
    },
  };
}

function highlightLabel(item: HighlightInput): string {
  return `${item.fileName}${item.page ? ` · 第 ${item.page} 页` : ""} · 我的划线`;
}

export function resolveCitation(context: CitationContext, citation: AnswerCitation): CitationRef | null {
  const evidenceIndex = context.evidence.findIndex((item) => item.id === citation.evidenceId);
  if (evidenceIndex >= 0) {
    const evidence = context.evidence[evidenceIndex];
    return { number: evidenceIndex + 1, label: evidenceLabel(evidence), source: sourceFromEvidence(evidence, citation.quote), expectedHash: evidence.docHash };
  }
  const highlightIndex = context.highlights.findIndex((item) => item.id === citation.evidenceId);
  if (highlightIndex < 0) return null;
  const highlight = context.highlights[highlightIndex];
  return {
    number: context.evidence.length + highlightIndex + 1,
    label: highlightLabel(highlight),
    source: context.highlightSources[highlight.id] ?? null,
  };
}

/** 抽样覆盖的一句话说明。 */
export function coverageText(packet: Pick<StudioPacket, "coverage" | "evidence" | "highlights">): string {
  if (packet.highlights.length > 0) {
    const files = new Set(packet.highlights.map((item) => item.fileName)).size;
    return `${packet.highlights.length} 条划线，来自 ${files} 篇文档`;
  }
  const chunks = packet.coverage.reduce((sum, item) => sum + item.chunks, 0);
  const sections = packet.coverage.reduce((sum, item) => sum + item.sections, 0);
  const sampledSections = packet.coverage.reduce((sum, item) => sum + item.sampledSections, 0);
  if (packet.evidence.length === 0) return "没有可用的正文片段";
  if (packet.evidence.length >= chunks) return `${packet.coverage.length} 篇文档，全部 ${chunks} 个正文片段`;
  return `${packet.coverage.length} 篇文档，按章节抽取 ${packet.evidence.length} / ${chunks} 个片段，覆盖 ${sampledSections} / ${sections} 个章节`;
}

const LETTERS = "ABCDEF";

export function optionLetter(index: number): string {
  return LETTERS[index] ?? String(index + 1);
}

function citationLines(context: CitationContext, citations: readonly AnswerCitation[], limit = 3): string[] {
  return citations.slice(0, limit).map((citation) => {
    const ref = resolveCitation(context, citation);
    return `「${citation.quote}」——${ref?.label ?? "出处已失效"}`;
  });
}

function firstSource(context: CitationContext, citations: readonly AnswerCitation[]): ReadingSource | undefined {
  for (const citation of citations) {
    const source = resolveCitation(context, citation)?.source;
    if (source) return source;
  }
  return undefined;
}

/** 测验里答错的一题转成复习卡：正面是题目（选择题带选项），背面是答案、解析与出处。 */
export function quizCard(context: CitationContext, artifactId: string, index: number, item: QuizItem): NewStudyCard {
  const front = item.kind === "choice"
    ? [item.question, ...item.options.map((option, optionIndex) => `${optionLetter(optionIndex)}. ${option}`)].join("\n")
    : item.question;
  const answer = item.kind === "choice" && item.answerIndex !== null ? `${optionLetter(item.answerIndex)}. ${item.answer}` : item.answer;
  const source = firstSource(context, item.citations);
  return {
    front,
    back: [`答案：${answer}`, item.explanation.trim(), ...citationLines(context, item.citations)].filter(Boolean).join("\n"),
    ...(source ? { source } : {}),
    origin: "quiz",
    originId: `quiz:${artifactId}#${index}`,
  };
}

/** 确认收下的一张闪卡转成复习卡。正反面用确认时的文字（可能被用户改过）。 */
export function flashcardCard(context: CitationContext, artifactId: string, index: number, card: Flashcard): NewStudyCard {
  const source = firstSource(context, card.citations);
  return {
    front: card.front.trim(),
    back: [card.back.trim(), ...citationLines(context, card.citations, 1)].filter(Boolean).join("\n"),
    ...(source ? { source } : {}),
    origin: "flashcard",
    originId: `flashcard:${artifactId}#${index}`,
  };
}

function citeMarks(context: CitationContext, citations: readonly AnswerCitation[]): string {
  if (citations.length === 0) return " （无出处）";
  return citations.map((citation) => {
    const ref = resolveCitation(context, citation);
    return ref ? ` [E${ref.number}]` : "";
  }).join("");
}

function sentenceLine(context: CitationContext, sentence: AnswerSentence): string {
  return `${sentence.text}${citeMarks(context, sentence.citations)}`;
}

export interface MarkdownArtifact {
  title: string;
  scope: string;
  createdAt: number;
  provider: string;
  result: Pick<StudioResult, "output" | "summary" | "quiz" | "flashcards" | "limitations" | "evidence" | "highlights">;
  highlightSources: Readonly<Record<string, ReadingSource>>;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function dateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 产物导出成 Markdown：正文用 [E#] 标出处，文末列出每个出处的位置与原文。不写本机完整路径。 */
export function studioMarkdown(artifact: MarkdownArtifact): string {
  const { result } = artifact;
  const context: CitationContext = { evidence: result.evidence, highlights: result.highlights, highlightSources: artifact.highlightSources };
  const lines = [`# ${artifact.title}`, "", `${artifact.scope} · ${dateTime(artifact.createdAt)} · ${artifact.provider}`, ""];
  if (result.output === "summary" && result.summary) {
    const summary = result.summary;
    if (summary.oneSentence) lines.push("## 一句话", "", sentenceLine(context, summary.oneSentence), "");
    if (summary.paragraph.length) lines.push("## 一段话", "", summary.paragraph.map((sentence) => sentenceLine(context, sentence)).join(""), "");
    if (summary.chapters.length) {
      lines.push("## 逐章节", "");
      for (const chapter of summary.chapters) {
        lines.push(`### ${chapter.title}`, "", ...chapter.sentences.map((sentence) => `- ${sentenceLine(context, sentence)}`), "");
      }
    }
  }
  if (result.output === "quiz") {
    result.quiz.forEach((item, index) => {
      lines.push(`## ${index + 1}. ${item.question}`, "");
      if (item.kind === "choice") lines.push(...item.options.map((option, optionIndex) => `- ${optionLetter(optionIndex)}. ${option}`), "");
      const answer = item.kind === "choice" && item.answerIndex !== null ? `${optionLetter(item.answerIndex)}. ${item.answer}` : item.answer;
      lines.push(`**答案**：${answer}${citeMarks(context, item.citations)}`, "");
      if (item.explanation.trim()) lines.push(`**解析**：${item.explanation.trim()}`, "");
    });
  }
  if (result.output === "flashcards") {
    result.flashcards.forEach((card, index) => {
      lines.push(`## ${index + 1}. ${card.front}`, "", `${card.back}${citeMarks(context, card.citations)}`, "");
    });
  }
  if (result.limitations.length) lines.push("## 限制", "", ...result.limitations.map((item) => `- ${item}`), "");
  const materials = [
    ...result.evidence.map((item, index) => `- E${index + 1} ${evidenceLabel(item)}：${item.text.replace(/\s+/g, " ").slice(0, 160)}`),
    ...result.highlights.map((item, index) => `- E${result.evidence.length + index + 1} ${highlightLabel(item)}：${item.quote.replace(/\s+/g, " ").slice(0, 160)}`),
  ];
  if (materials.length) lines.push("## 出处", "", ...materials, "");
  return lines.join("\n").trimEnd() + "\n";
}
