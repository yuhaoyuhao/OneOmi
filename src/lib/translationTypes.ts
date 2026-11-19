// 2.0 翻译（D1、D2、D4、D5）：与 src-tauri/src/translate.rs 的序列化形状一一对应。

import type { ReadingAiProviderInfo, ReadingAiUsage } from "./readingAiTypes";

export type TranslationTarget = "zh-Hans" | "en";
export type BilingualMode = "original" | "bilingual" | "translation";

export const TARGET_LABELS: Record<TranslationTarget, string> = { "zh-Hans": "中文", en: "English" };
export const MODE_LABELS: Record<BilingualMode, string> = { original: "原文", bilingual: "对照", translation: "译文" };

export interface BilingualPreferences {
  mode: BilingualMode;
  target: TranslationTarget;
}

export const DEFAULT_BILINGUAL: BilingualPreferences = { mode: "original", target: "zh-Hans" };

export function coerceBilingual(raw: unknown): BilingualPreferences {
  const source = (raw && typeof raw === "object" ? raw : {}) as Partial<BilingualPreferences>;
  return {
    mode: source.mode === "bilingual" || source.mode === "translation" ? source.mode : "original",
    target: source.target === "en" ? "en" : "zh-Hans",
  };
}

export interface TranslationSegment {
  id: string;
  text: string;
}

export interface TranslateTask {
  requestId: string;
  target: TranslationTarget;
  segments: TranslationSegment[];
}

export interface TranslateResponse {
  requestId: string;
  translations: TranslationSegment[];
  cached: number;
  sent: number;
  providerInfo: ReadingAiProviderInfo | null;
  usage: ReadingAiUsage | null;
}

export interface CachedTranslations {
  translations: TranslationSegment[];
  missing: string[];
}

export interface LookupTask {
  requestId: string;
  target: TranslationTarget;
  text: string;
  context: string;
}

export interface LookupSense {
  partOfSpeech: string;
  meaning: string;
}

export interface LookupResult {
  kind: "word" | "phrase" | "sentence";
  headword: string;
  phonetic: string;
  senses: LookupSense[];
  translation: string;
  contextMeaning: string;
}

export interface LookupResponse {
  requestId: string;
  providerInfo: ReadingAiProviderInfo;
  usage: ReadingAiUsage | null;
  result: LookupResult;
}
