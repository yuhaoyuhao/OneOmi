// 全库问答：与 src-tauri/src/library_qa.rs、knowledge/question.rs 的序列化形状对应。

import type { Evidence, RetrievalPacket } from "./knowledgeTypes";
import type { ReadingAiProviderInfo, ReadingAiUsage } from "./readingAiTypes";

export const LIBRARY_QA_MAX_EVIDENCE = 12;

export interface QuestionRetrievalRequest {
  question: string;
  libraryIds: string[];
  /** 0 表示后端默认值。 */
  maxEvidence: number;
}

export interface LibraryQaPacket {
  requestId: string;
  question: string;
  evidence: Evidence[];
  gaps: RetrievalPacket["gaps"];
  indexedDocuments: number;
  semantic: boolean;
  /** 全部候选证据的输入估算。 */
  estimatedTokens: number;
  /** 每条证据的输入估算，与 evidence 一一对应。 */
  evidenceTokens?: number[];
}

/**
 * 勾选证据的输入估算。缺少逐条估算（或与证据对不上）时返回 null：
 * 界面这时只能显示全部候选的估算，并写明它的范围。
 */
export function selectedEvidenceTokens(packet: Pick<LibraryQaPacket, "evidence" | "evidenceTokens">, selected: ReadonlySet<string>): number | null {
  const tokens = packet.evidenceTokens;
  if (!tokens || tokens.length !== packet.evidence.length) return null;
  return packet.evidence.reduce((sum, evidence, index) => (selected.has(evidence.id) ? sum + tokens[index] : sum), 0);
}

/** 确认区里的输入估算说明；范围与「已勾选」标签一致。 */
export function evidenceTokensNote(packet: Pick<LibraryQaPacket, "evidence" | "evidenceTokens" | "estimatedTokens">, selected: ReadonlySet<string>): string {
  const chosen = selectedEvidenceTokens(packet, selected);
  const all = packet.estimatedTokens.toLocaleString();
  return chosen === null
    ? `全部候选的证据输入估算约 ${all} tokens。取消勾选的片段不会发送。`
    : `已勾选证据的输入估算约 ${chosen.toLocaleString()} tokens（全部候选约 ${all}）。取消勾选的片段不会发送。`;
}

export interface LibraryAskTask {
  requestId: string;
  selectedEvidenceIds: string[];
}

export interface AnswerCitation {
  evidenceId: string;
  quote: string;
}

export interface AnswerSentence {
  text: string;
  /** 为空表示这句话没有可核对的出处。 */
  citations: AnswerCitation[];
}

export interface LibraryAnswer {
  requestId: string;
  question: string;
  provider: ReadingAiProviderInfo["kind"];
  providerInfo: ReadingAiProviderInfo;
  usage: ReadingAiUsage | null;
  sentences: AnswerSentence[];
  limitations: string[];
  rejectedCitations: number;
  evidence: Evidence[];
}

/** 证据在界面上的位置说明：文件名 · 章节 · 页码。 */
export function evidenceLabel(evidence: Evidence): string {
  const parts = [evidence.fileName];
  if (evidence.section && evidence.section !== evidence.fileName) parts.push(evidence.section);
  if (evidence.page !== null && evidence.page !== undefined) parts.push(`第 ${evidence.page} 页`);
  return parts.join(" · ");
}

/** 引用在证据列表里的编号（从 1 开始，与界面上的 E# 一致）；找不到时返回 0。 */
export function citationNumber(evidence: readonly Evidence[], citation: AnswerCitation): number {
  return evidence.findIndex((item) => item.id === citation.evidenceId) + 1;
}

export function citedSentenceCount(answer: LibraryAnswer): number {
  return answer.sentences.filter((sentence) => sentence.citations.length > 0).length;
}
