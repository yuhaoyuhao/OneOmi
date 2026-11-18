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

export type ReadingAiProviderKind = "codex" | "openaiCompatible" | "anthropic";

/** Who answered: the model access layer (`model.rs`) fills this in. */
export interface ReadingAiProviderInfo {
  kind: ReadingAiProviderKind;
  label: string;
  model: string | null;
}

/** Token counts as reported by the provider; absent means "unknown", not zero. */
export interface ReadingAiUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number | null;
  reasoningOutputTokens: number | null;
  totalTokens: number;
}

export interface ReadingAiResponse {
  requestId: string;
  provider: ReadingAiProviderKind;
  /** Missing on records saved before 2.0. */
  providerInfo?: ReadingAiProviderInfo;
  usage?: ReadingAiUsage;
  result: ReadingAiResult;
}

export interface ReadingAiStatus {
  available: boolean;
  provider: ReadingAiProviderInfo;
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
  /** 预设动作带来的问题；只对 ask 有效。 */
  question?: string;
  /** 预设动作：打开面板后立即发送 `question`。 */
  autoSubmit?: boolean;
}
