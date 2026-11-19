// 2.0 D1、D5：双语对照的控制器。
//
// - 阅读视图把自己注册成一个「表面」（surface）：能列出需要翻译的段落原文，
//   能把译文画上去。Markdown、EPUB、HTML 预览、PDF 对照面板各有一个实现。
// - 控制器按原文查译文：先查内存，再查本机缓存（translation_cached，不联网）。
// - 只有用户在本次会话里对这篇文档点过「翻译」，才把没有缓存的段落发给
//   「翻译」模型；之后新出现的段落（EPUB 换章、Markdown 改动）自动发送，
//   用户可以随时停止。
// - 显示方式与目标语言是全局偏好，存在 reader-settings.json。

import { useEffect, useState } from "react";
import { api } from "./api";
import type { ReadingAiUsage } from "./readingAiTypes";
import { DEFAULT_BILINGUAL, type BilingualMode, type BilingualPreferences, type TranslationTarget } from "./translationTypes";

export interface BilingualSurface {
  /** 当前内容里需要翻译的段落原文（已规范化、去重、按文档顺序）。 */
  collect(): Promise<string[]> | string[];
  /** 把译文画上去；没有译文的段落保持原样。 */
  apply(entries: Array<[string, string]>, mode: BilingualMode, target: TranslationTarget): void;
  clear(): void;
}

export type BilingualStatus = "idle" | "checking" | "ready" | "translating" | "error";

export interface BilingualDocState {
  status: BilingualStatus;
  /** 当前内容里需要翻译的段数。 */
  total: number;
  /** 已有译文的段数（缓存或本次翻译）。 */
  translated: number;
  /** 还没有译文的段落总字数。 */
  missingChars: number;
  /** 超过单段上限、不会发送的段数。 */
  skipped: number;
  /** 本次会话里用户对这篇文档点过「翻译」：新出现的段落自动发送。 */
  auto: boolean;
  error: string | null;
  /** 本次会话发给模型的段数与最近一次的服务名、用量。 */
  sent: number;
  provider: string | null;
  usage: ReadingAiUsage | null;
}

export const IDLE_STATE: BilingualDocState = {
  status: "idle", total: 0, translated: 0, missingChars: 0, skipped: 0, auto: false, error: null, sent: 0, provider: null, usage: null,
};

/** 与 Rust 侧上限一致：单段 4000 字；一批不超过 60 段、12000 字，这里取更小的批次。 */
export const MAX_SEGMENT_CHARS = 4_000;
export const BATCH_SEGMENTS = 30;
export const BATCH_CHARS = 6_000;
const CACHE_CHUNK = 1_000;
const CHANGE_DELAY_MS = 150;

let preferences: BilingualPreferences = DEFAULT_BILINGUAL;
const surfaces = new Map<string, BilingualSurface>();
const states = new Map<string, BilingualDocState>();
const collected = new Map<string, string[]>();
const memo = new Map<string, string>();
const runs = new Map<string, { requestId: string | null; cancelled: boolean }>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const generations = new Map<string, number>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of [...listeners]) listener();
}

function memoKey(target: TranslationTarget, text: string): string {
  return `${target}\u0000${text}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function bilingualStateOf(path: string | null | undefined): BilingualDocState {
  return (path && states.get(path)) || IDLE_STATE;
}

function setState(path: string, patch: Partial<BilingualDocState>) {
  states.set(path, { ...bilingualStateOf(path), ...patch });
  emit();
}

export function bilingualPreferences(): BilingualPreferences {
  return preferences;
}

/** App 在偏好读出或改动后调用；显示方式或语言变了就重画所有表面。 */
export function setBilingualPreferences(next: BilingualPreferences) {
  if (next.mode === preferences.mode && next.target === preferences.target) return;
  const targetChanged = next.target !== preferences.target;
  preferences = next;
  for (const path of surfaces.keys()) {
    if (targetChanged || next.mode === "original") stopRun(path);
    scheduleRefresh(path, 0);
  }
  emit();
}

export function registerBilingualSurface(path: string, surface: BilingualSurface): () => void {
  surfaces.set(path, surface);
  scheduleRefresh(path, 0);
  return () => {
    if (surfaces.get(path) !== surface) return;
    surfaces.delete(path);
    collected.delete(path);
    const timer = timers.get(path);
    if (timer) clearTimeout(timer);
    timers.delete(path);
    stopRun(path);
    generations.set(path, (generations.get(path) ?? 0) + 1);
  };
}

/** 表面的内容变了（重新渲染、换章、改了原文）：稍后重新分段。 */
export function bilingualSurfaceChanged(path: string) {
  if (surfaces.has(path)) scheduleRefresh(path, CHANGE_DELAY_MS);
}

function scheduleRefresh(path: string, delay: number) {
  const timer = timers.get(path);
  if (timer) clearTimeout(timer);
  timers.set(path, setTimeout(() => {
    timers.delete(path);
    void refresh(path);
  }, delay));
}

async function refresh(path: string) {
  const surface = surfaces.get(path);
  if (!surface) return;
  const generation = (generations.get(path) ?? 0) + 1;
  generations.set(path, generation);
  const current = () => generations.get(path) === generation && surfaces.get(path) === surface;
  if (preferences.mode === "original") {
    surface.clear();
    collected.delete(path);
    setState(path, { status: "idle", total: 0, translated: 0, missingChars: 0, skipped: 0, error: null });
    return;
  }
  if (!runs.has(path)) setState(path, { status: "checking", error: null });
  let texts: string[];
  try {
    texts = await surface.collect();
  } catch (error) {
    if (current()) setState(path, { status: "error", error: `读取段落失败：${message(error)}` });
    return;
  }
  if (!current()) return;
  collected.set(path, texts);
  const target = preferences.target;
  const unknown = texts.filter((text) => text.length <= MAX_SEGMENT_CHARS && !memo.has(memoKey(target, text)));
  let cacheError: string | null = null;
  for (let start = 0; start < unknown.length; start += CACHE_CHUNK) {
    const chunk = unknown.slice(start, start + CACHE_CHUNK);
    try {
      const result = await api.translationCached(target, chunk.map((text, index) => ({ id: `c${index}`, text })));
      for (const item of result.translations) {
        const source = chunk[Number(item.id.slice(1))];
        if (source !== undefined && item.text) memo.set(memoKey(target, source), item.text);
      }
    } catch (error) {
      // 缓存读不出来不影响阅读：照常显示原文，翻译时重新发送。
      cacheError = `读取译文缓存失败：${message(error)}`;
      break;
    }
    if (!current()) return;
  }
  if (!current() || target !== preferences.target) return;
  paint(path);
  if (cacheError) setState(path, { error: cacheError });
  if (bilingualStateOf(path).auto && !runs.has(path)) void translateMissing(path);
}

function paint(path: string) {
  const surface = surfaces.get(path);
  if (!surface) return;
  const texts = collected.get(path) ?? [];
  const target = preferences.target;
  const entries: Array<[string, string]> = [];
  let missingChars = 0;
  let skipped = 0;
  for (const text of texts) {
    const translation = memo.get(memoKey(target, text));
    if (translation) entries.push([text, translation]);
    else if (text.length > MAX_SEGMENT_CHARS) skipped += 1;
    else missingChars += text.length;
  }
  if (preferences.mode !== "original") surface.apply(entries, preferences.mode, target);
  setState(path, {
    status: runs.has(path) ? "translating" : bilingualStateOf(path).status === "error" ? "error" : "ready",
    total: texts.length,
    translated: entries.length,
    missingChars,
    skipped,
  });
}

/** 发送前给用户看的范围：还没有译文、会被发送的段数与字数。 */
export function pendingTexts(path: string): string[] {
  const target = preferences.target;
  return (collected.get(path) ?? []).filter((text) => text.length <= MAX_SEGMENT_CHARS && !memo.has(memoKey(target, text)));
}

export function takeBatch(pending: readonly string[], maxSegments = BATCH_SEGMENTS, maxChars = BATCH_CHARS): string[] {
  const batch: string[] = [];
  let chars = 0;
  for (const text of pending) {
    if (batch.length >= maxSegments) break;
    if (batch.length > 0 && chars + text.length > maxChars) break;
    batch.push(text);
    chars += text.length;
  }
  return batch;
}

function requestId(): string {
  return `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 用户点「翻译」：本次会话里这篇文档的新段落都会自动发送，直到用户停止。 */
export function startBilingualTranslation(path: string) {
  setState(path, { auto: true, error: null });
  if (!runs.has(path)) void translateMissing(path);
}

export function cancelBilingualTranslation(path: string) {
  stopRun(path);
  setState(path, { auto: false });
  paint(path);
}

function stopRun(path: string) {
  const run = runs.get(path);
  if (!run) return;
  run.cancelled = true;
  runs.delete(path);
  if (run.requestId) void api.cancelReadingAi(run.requestId).catch(() => {});
}

async function translateMissing(path: string) {
  if (runs.has(path) || !surfaces.has(path)) return;
  const run = { requestId: null as string | null, cancelled: false };
  runs.set(path, run);
  setState(path, { status: "translating", error: null });
  let failure: string | null = null;
  try {
    for (;;) {
      if (run.cancelled || preferences.mode === "original") break;
      const target = preferences.target;
      const pending = pendingTexts(path);
      if (pending.length === 0) break;
      const batch = takeBatch(pending);
      run.requestId = requestId();
      const response = await api.translateSegments({
        requestId: run.requestId,
        target,
        segments: batch.map((text, index) => ({ id: `s${index}`, text })),
      });
      if (run.cancelled) break;
      for (const item of response.translations) {
        const source = batch[Number(item.id.slice(1))];
        if (source !== undefined && item.text) memo.set(memoKey(target, source), item.text);
      }
      const previous = bilingualStateOf(path);
      setState(path, {
        sent: previous.sent + response.sent,
        provider: response.providerInfo ? `${response.providerInfo.label}${response.providerInfo.model ? ` · ${response.providerInfo.model}` : ""}` : previous.provider,
        usage: response.usage ?? previous.usage,
      });
      paint(path);
    }
  } catch (error) {
    if (!run.cancelled) failure = message(error);
  } finally {
    if (runs.get(path) === run) runs.delete(path);
  }
  if (run.cancelled) return;
  // 失败后停止自动发送，避免同一个错误在每次重画时反复出现。
  if (failure) setState(path, { status: "error", error: `翻译失败：${failure}`, auto: false });
  paint(path);
}

/** 清空本机缓存后调用：内存里的译文也一起丢掉。 */
export function forgetTranslations() {
  memo.clear();
  for (const path of surfaces.keys()) scheduleRefresh(path, 0);
}

export function useBilingualState(path: string | null | undefined): BilingualDocState {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((value) => value + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return bilingualStateOf(path);
}

/** 只关心显示方式的组件用：显示方式不变时不重新渲染（翻译进度变化不会牵动整个阅读器）。 */
export function useBilingualMode(): BilingualMode {
  const [mode, setMode] = useState<BilingualMode>(preferences.mode);
  useEffect(() => {
    const listener = () => setMode(preferences.mode);
    listeners.add(listener);
    listener();
    return () => { listeners.delete(listener); };
  }, []);
  return mode;
}

export function hasBilingualSurface(path: string | null | undefined): boolean {
  return Boolean(path && surfaces.has(path));
}

/** 测试用：回到初始状态。 */
export function resetBilingualForTests() {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  surfaces.clear();
  states.clear();
  collected.clear();
  memo.clear();
  runs.clear();
  generations.clear();
  preferences = DEFAULT_BILINGUAL;
}
