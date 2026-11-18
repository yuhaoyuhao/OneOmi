// 预设动作：选区上的一键提问（解释、总结、举例、找反例、翻译、查词）。
// 存在 ~/.oneomi/reading-presets.json；文件不存在时用默认值，坏了时报错并回落默认值，不覆盖原文件。

import { useEffect, useState } from "react";
import { api } from "./api";

export interface ReadingPreset {
  id: string;
  label: string;
  /** 作为「我想问」发给阅读 AI 的提示词。 */
  prompt: string;
  /** 是否显示在选区工具条上。 */
  pinned: boolean;
}

export const PRESETS_FILE = "reading-presets.json";
export const MAX_PRESETS = 12;
export const MAX_PRESET_LABEL = 8;
export const MAX_PRESET_PROMPT = 1_000;

export const DEFAULT_PRESETS: readonly ReadingPreset[] = Object.freeze([
  { id: "explain", label: "解释", pinned: true, prompt: "用通俗的话解释这段的意思：先用一句话说结论，再说明关键概念和它成立的前提。" },
  { id: "summarize", label: "总结", pinned: false, prompt: "用三到五条要点总结这段，每条一句话。" },
  { id: "example", label: "举例", pinned: false, prompt: "举一到两个具体例子，说明这段讲的内容在实际中是什么样子。原文没有的例子必须标明是补充。" },
  { id: "counter", label: "找反例", pinned: false, prompt: "找出这段的结论不成立、或需要额外条件才成立的情形，并说明原因。" },
  { id: "translate", label: "翻译", pinned: true, prompt: "把这段翻译成中文；原文已经是中文时翻译成英文。术语保留原文，并在括号里给出译名。" },
  { id: "lookup", label: "查词", pinned: false, prompt: "解释这段里的关键术语或生词：给出含义，以及它在本段中的具体用法。" },
].map((preset) => Object.freeze(preset)));

export interface PresetFile {
  version: 1;
  presets: ReadingPreset[];
}

/** 校验整组预设；返回第一条错误，没有错误时返回 null。 */
export function presetError(presets: readonly ReadingPreset[]): string | null {
  if (presets.length > MAX_PRESETS) return `最多 ${MAX_PRESETS} 个预设动作`;
  const ids = new Set<string>();
  for (const [index, preset] of presets.entries()) {
    const label = preset.label.trim();
    const where = `第 ${index + 1} 个动作`;
    if (!label) return `${where}没有名称`;
    if ([...label].length > MAX_PRESET_LABEL) return `${where}的名称超过 ${MAX_PRESET_LABEL} 个字`;
    if (!preset.prompt.trim()) return `「${label}」没有提示词`;
    if (preset.prompt.length > MAX_PRESET_PROMPT) return `「${label}」的提示词超过 ${MAX_PRESET_PROMPT} 个字`;
    if (!preset.id || ids.has(preset.id)) return `${where}的编号重复`;
    ids.add(preset.id);
  }
  return null;
}

/** 从文件内容恢复预设。格式不对时抛错，由调用方决定回落默认值。 */
export function parsePresetFile(content: string): ReadingPreset[] {
  const value = JSON.parse(content) as unknown;
  if (!value || typeof value !== "object" || !Array.isArray((value as PresetFile).presets)) {
    throw new Error(`${PRESETS_FILE} 格式无效`);
  }
  const presets = (value as PresetFile).presets.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`${PRESETS_FILE} 第 ${index + 1} 项格式无效`);
    const { id, label, prompt, pinned } = item as Partial<ReadingPreset>;
    if (typeof id !== "string" || typeof label !== "string" || typeof prompt !== "string") {
      throw new Error(`${PRESETS_FILE} 第 ${index + 1} 项缺少名称或提示词`);
    }
    return { id, label, prompt, pinned: pinned === true };
  });
  const error = presetError(presets);
  if (error) throw new Error(`${PRESETS_FILE}：${error}`);
  return presets;
}

export function newPresetId(existing: readonly ReadingPreset[]): string {
  const ids = new Set(existing.map((preset) => preset.id));
  let index = existing.length + 1;
  while (ids.has(`custom-${index}`)) index += 1;
  return `custom-${index}`;
}

export function defaultPresets(): ReadingPreset[] {
  return DEFAULT_PRESETS.map((preset) => ({ ...preset }));
}

// ── 进程内共享：工具条、阅读 AI 面板与编辑面板读同一份 ──

interface PresetState {
  presets: ReadingPreset[];
  loaded: boolean;
  error: string | null;
}

let state: PresetState = { presets: defaultPresets(), loaded: false, error: null };
let loading: Promise<void> | null = null;
const listeners = new Set<(next: PresetState) => void>();

function publish(next: PresetState) {
  state = next;
  for (const listener of listeners) listener(state);
}

export function loadReadingPresets(): Promise<void> {
  if (loading) return loading;
  loading = api.readAppData(PRESETS_FILE)
    .then((result) => {
      if (!result.exists || !result.content) {
        publish({ presets: defaultPresets(), loaded: true, error: null });
        return;
      }
      publish({ presets: parsePresetFile(result.content), loaded: true, error: null });
    })
    .catch((reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason);
      publish({ presets: defaultPresets(), loaded: true, error: `读取预设动作失败，暂用默认值：${message}` });
    });
  return loading;
}

/** 校验后写盘；失败时抛错，内存里的预设保持不变。 */
export async function saveReadingPresets(presets: readonly ReadingPreset[]): Promise<void> {
  const next = presets.map((preset) => ({ ...preset, label: preset.label.trim(), prompt: preset.prompt.trim() }));
  const error = presetError(next);
  if (error) throw new Error(error);
  const file: PresetFile = { version: 1, presets: next };
  await api.writeAppData(PRESETS_FILE, JSON.stringify(file, null, 2));
  publish({ presets: next, loaded: true, error: null });
}

export function useReadingPresets(): PresetState {
  const [current, setCurrent] = useState(state);
  useEffect(() => {
    listeners.add(setCurrent);
    setCurrent(state);
    void loadReadingPresets();
    return () => { listeners.delete(setCurrent); };
  }, []);
  return current;
}

/** 只供测试：清掉进程内缓存。 */
export function resetReadingPresetsForTest() {
  state = { presets: defaultPresets(), loaded: false, error: null };
  loading = null;
  listeners.clear();
}
