// 模型接入设置：与 src-tauri/src/model.rs 的序列化形状一一对应。
//
// 🔴 API key 只经 `modelKeySet` 写入系统钥匙串，从不出现在这里的任何类型里，
//    也不写进 model-settings.json。前端只知道「某个配置有没有 key」。

import type { ReadingAiUsage } from "./readingAiTypes";

export const CODEX_PROFILE_ID = "codex";

export type ModelProfileKind = "openaiCompatible" | "anthropic";

export interface ModelProfile {
  id: string;
  label: string;
  kind: ModelProfileKind;
  baseUrl: string;
  model: string;
  proxy: string | null;
  requiresKey: boolean;
}

export interface ModelAssignments {
  reading: string;
  knowledgeCheck: string;
  /** 翻译（双语对照、划词翻译）。没有时跟随阅读 AI。 */
  translation?: string;
}

export type ModelTaskKey = "reading" | "knowledgeCheck" | "translation";

/** 任务实际使用的配置 id：翻译没有单独指定时跟随阅读 AI。 */
export function assignedProfileId(settings: ModelSettings | undefined, task: ModelTaskKey): string {
  if (!settings) return CODEX_PROFILE_ID;
  if (task === "translation") return settings.assignments.translation ?? settings.assignments.reading;
  return settings.assignments[task];
}

export interface ModelSettings {
  version: 1;
  profiles: ModelProfile[];
  assignments: ModelAssignments;
}

export interface ModelSettingsView {
  settings: ModelSettings;
  /** profile id → 钥匙串里是否已有可用的 key。 */
  keys: Record<string, boolean>;
  /** profile id → key 原本绑定的主机；只列出与当前服务地址不一致的配置。 */
  hostChanged: Record<string, string>;
  /** 配置文件读不出来时的原因；此时 settings 是默认配置，重新保存会覆盖坏文件（坏文件先另存）。 */
  loadError?: string | null;
}

export interface ModelTestResult {
  ok: boolean;
  detail: string;
  latencyMs: number;
  usage: ReadingAiUsage | null;
}

export interface DataMigrationStatus {
  version: number;
  appVersion: number;
  applied: string[];
  backup: string | null;
  error: string | null;
  newerThanApp: boolean;
}

/**
 * 启动迁移的结果要告诉用户的话；正常时返回 null。
 * 迁移失败以前只写 stderr，用户看不到，数据却停在旧版本上。
 */
export function migrationNotice(status: DataMigrationStatus): string | null {
  if (status.newerThanApp) {
    return `数据目录来自更新版本的 OneOmi（数据版本 ${status.version}，当前应用支持到 ${status.appVersion}）。请升级 OneOmi，否则新版本写下的数据可能被改坏。`;
  }
  if (status.error) {
    const backup = status.backup ? `迁移前的备份在数据目录的 ${status.backup}。` : "";
    return `数据迁移没有完成：${status.error}。${backup}数据仍是版本 ${status.version}，请重启重试；仍失败时用「数据导出与恢复」恢复备份。`;
  }
  return null;
}

/** 预设只填表单，不会自动保存；用户确认后才写入。 */
export interface ModelPreset {
  key: string;
  title: string;
  hint: string;
  profile: Omit<ModelProfile, "id">;
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    key: "anthropic",
    title: "Anthropic API",
    hint: "使用你自己的 Anthropic API key。",
    profile: { label: "Claude", kind: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-5", proxy: null, requiresKey: true },
  },
  {
    key: "openai",
    title: "OpenAI 兼容接口",
    hint: "OpenAI 或任何兼容 /chat/completions 的服务。",
    profile: { label: "OpenAI 兼容", kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1", model: "", proxy: null, requiresKey: true },
  },
  {
    key: "ollama",
    title: "Ollama（本机）",
    hint: "本机运行，不需要 key，数据不离开这台电脑。",
    profile: { label: "Ollama", kind: "openaiCompatible", baseUrl: "http://127.0.0.1:11434/v1", model: "", proxy: null, requiresKey: false },
  },
  {
    key: "lmstudio",
    title: "LM Studio（本机）",
    hint: "本机运行，不需要 key，数据不离开这台电脑。",
    profile: { label: "LM Studio", kind: "openaiCompatible", baseUrl: "http://127.0.0.1:1234/v1", model: "", proxy: null, requiresKey: false },
  },
];

export function kindLabel(kind: ModelProfileKind | "codex"): string {
  if (kind === "codex") return "Codex CLI";
  return kind === "anthropic" ? "Anthropic" : "OpenAI 兼容";
}

/** 与 Rust 侧 `validate_profile_id` 同一规则。 */
export function isValidProfileId(id: string): boolean {
  return /^[a-z0-9-]{1,40}$/.test(id) && id !== CODEX_PROFILE_ID;
}

/** 由名称生成一个不重复的 id；名称全是中文时退回 `model-N`。 */
export function uniqueProfileId(label: string, existing: readonly string[]): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "model";
  const taken = new Set([...existing, CODEX_PROFILE_ID]);
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 用量为空时显示「用量未知」；不把缺失当成零。 */
export function formatUsage(usage: ReadingAiUsage | null | undefined): string {
  if (!usage) return "用量未知";
  const parts = [`输入 ${usage.inputTokens}`, `输出 ${usage.outputTokens}`];
  if (usage.cachedInputTokens > 0) parts.push(`缓存命中 ${usage.cachedInputTokens}`);
  return `${parts.join(" · ")} tokens`;
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/**
 * 发送说明里的「交给谁」：写明服务地址，用户能看清数据去向。
 * 读不到设置时按 Codex 说明，因为那是默认分配。
 */
export function describeDestination(view: ModelSettingsView | null, task: ModelTaskKey): string {
  const id = assignedProfileId(view?.settings, task);
  const profile = view?.settings.profiles.find((item) => item.id === id);
  if (!profile) return "你已登录的 Codex（OpenAI）";
  const host = hostOf(profile.baseUrl);
  const local = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
  return local ? `本机模型「${profile.label}」（${host}，不离开这台电脑）` : `「${profile.label}」（${host}）`;
}

/** 回答来源一行：旧记录没有 providerInfo，按 Codex 显示。 */
export function describeAnswerSource(info: { label: string; model: string | null } | undefined, usage: ReadingAiUsage | null | undefined): string {
  const who = info ? `${info.label}${info.model ? ` · ${info.model}` : ""}` : "Codex";
  return `由 ${who} 回答 · ${formatUsage(usage)}`;
}

/** 删除配置时，指向它的任务退回 Codex。 */
export function withoutProfile(settings: ModelSettings, id: string): ModelSettings {
  const fallback = (value: string) => (value === id ? CODEX_PROFILE_ID : value);
  return {
    ...settings,
    profiles: settings.profiles.filter((profile) => profile.id !== id),
    assignments: {
      reading: fallback(settings.assignments.reading),
      knowledgeCheck: fallback(settings.assignments.knowledgeCheck),
      // 翻译指向被删的配置时回到「跟随阅读 AI」，而不是固定成 Codex。
      ...(settings.assignments.translation && settings.assignments.translation !== id
        ? { translation: settings.assignments.translation }
        : {}),
    },
  };
}
