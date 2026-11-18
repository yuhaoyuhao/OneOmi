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
  estimatedTokens: number;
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
