import type { PdfAnchor } from "./pdfTypes";

export interface ReadingSource {
  path: string;
  quote: string;
  start: number;
  end: number;
  prefix: string;
  suffix: string;
  heading: string;
  annotationId?: string;
  pdf?: PdfAnchor;
}

/** Extra local-only guard used when opening a versioned evidence snapshot. */
export interface ReadingSourceOpenOptions {
  focusExpectedHash?: string;
}

export type ReadingAiTask = {
  requestId: string;
  source: ReadingSource;
} & ({ mode: "ask"; question: string } | { mode: "check"; understanding: string });

export interface ReadingClaim {
  kind: "source" | "interpretation" | "inference";
  text: string;
  evidence: string[];
}

export interface UnderstandingCheck {
  kind: "correct" | "missing" | "misread" | "unsupported";
  text: string;
  evidence: string[];
  suggestion: string;
}

export interface ReadingAiResult {
  answer: string;
  claims: ReadingClaim[];
  checks: UnderstandingCheck[];
  questions: string[];
  limitations: string[];
}

export interface ReadingAiResponse {
  requestId: string;
  provider: "codex";
  result: ReadingAiResult;
}

export interface ReadingAiStatus {
  available: boolean;
  provider: "codex";
  version: string | null;
  detail: string;
}

export interface ReadingAnalysis {
  id: string;
  task: ReadingAiTask;
  response: ReadingAiResponse;
  createdAt: number;
  cardId?: string;
}

export interface ReadingAiLaunch {
  source: ReadingSource;
  mode: "ask" | "check";
  understanding?: string;
  analysisId?: string;
  /** Knowledge checks can inspect the selected quote or the whole document. */
  scope?: "selection" | "document";
  /** V2 history id; `analysisId` remains for legacy reading-ai records. */
  knowledgeAnalysisId?: string;
}
