/**
 * 阅读器偏好：字号与字体。
 *
 * 🔴 字体**只用系统字体栈**，不加载任何网络字体。OneOmi 完全离线运行
 *    （capabilities 里明确不给任意网络访问），引一份 webfont 意味着首屏
 *    要联网、离线时静默回退成默认字体、还要处理字体文件的本地存放。
 *    macOS 自带的中文字体足够覆盖日常阅读。
 * 🔴 PDF 不走这里 —— 它是 canvas 位图渲染，字已经画进位图里了，
 *    字号与字体对它无效。PDF 只有页面缩放，见 PdfViewer。
 */

import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { coerceBilingual, DEFAULT_BILINGUAL, type BilingualPreferences } from "./translationTypes";

export interface ReaderFont {
  /** 稳定 id，存进设置文件；改名会让老设置失效，所以不要随意改 */
  id: string;
  label: string;
  /** 直接给 CSS font-family 用的栈，第一个命中的生效 */
  stack: string;
  category: "系统" | "中文" | "西文" | "等宽";
}

/**
 * 10 种常用字体。每一条都带跨平台回退：macOS 用自带字体，
 * 其它系统依次落到 Noto / 通用族，不会出现"选了就变默认"。
 */
export const READER_FONTS: ReaderFont[] = [
  {
    id: "system",
    label: "系统默认",
    category: "系统",
    stack: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", "Segoe UI", Arial, sans-serif',
  },
  {
    id: "song",
    label: "宋体",
    category: "中文",
    stack: '"Songti SC", "STSong", SimSun, "Noto Serif CJK SC", "Source Han Serif SC", serif',
  },
  {
    id: "hei",
    label: "黑体",
    category: "中文",
    stack: '"Heiti SC", SimHei, "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif',
  },
  {
    id: "kai",
    label: "楷体",
    category: "中文",
    stack: '"Kaiti SC", STKaiti, KaiTi, "Kaiti TC", serif',
  },
  {
    id: "yuan",
    label: "圆体",
    category: "中文",
    stack: '"Yuanti SC", STYuanti, YouYuan, "Hiragino Maru Gothic ProN", sans-serif',
  },
  {
    id: "fangsong",
    label: "仿宋",
    category: "中文",
    stack: 'FangSong, STFangsong, "FangSong_GB2312", "Noto Serif CJK SC", serif',
  },
  {
    id: "helvetica",
    label: "Helvetica",
    category: "西文",
    stack: '"Helvetica Neue", Helvetica, Arial, "PingFang SC", sans-serif',
  },
  {
    id: "georgia",
    label: "Georgia",
    category: "西文",
    stack: 'Georgia, "Times New Roman", "Songti SC", serif',
  },
  {
    id: "avenir",
    label: "Avenir",
    category: "西文",
    stack: '"Avenir Next", Avenir, "PingFang SC", "Helvetica Neue", sans-serif',
  },
  {
    id: "mono",
    label: "等宽",
    category: "等宽",
    stack: '"SF Mono", Menlo, Consolas, "Liberation Mono", "Courier New", monospace',
  },
];

export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 28;
export const FONT_SIZE_STEP = 1;
/** 任何设置改动都不立即写盘，攒一小段再存。名字里不带 FONT_SIZE 是因为
 *  字号、行距、字体、栏宽、复位走的都是同一条防抖路径。 */
export const SETTINGS_DEBOUNCE_MS = 400;

/** 一种文档类型的排版设置（2.0 H3：按文档类型分别记忆）。 */
export interface ReaderSettings {
  /** 预览正文字号，单位 px */
  mdFontSize: number;
  /** 对应 READER_FONTS[].id */
  mdFontFamily: string;
  /** 行高倍数，正文 1.6~2 之间比较舒服 */
  mdLineHeight: number;
  /**
   * 正文栏宽上限，单位 px。
   * 🔴 这是**上限**不是固定宽度：窗口更窄时正文必须还能跟着变窄，
   *    否则 900px 最小窗口 + 侧栏会出现横向滚动。
   */
  readingWidth: number;
}

export const LINE_HEIGHT_MIN = 1.2;
export const LINE_HEIGHT_MAX = 2.2;
// 🔴 step 必须能整除默认值：早先 step=0.1 而默认 1.75，用户一旦碰滑块
//    行距就会从 1.75 跳到 1.8，像是被改动过。
export const LINE_HEIGHT_STEP = 0.05;

export const READING_WIDTH_MIN = 520;
export const READING_WIDTH_MAX = 1100;
export const READING_WIDTH_STEP = 20;

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  mdFontSize: 16,
  mdFontFamily: "system",
  mdLineHeight: 1.75,
  readingWidth: 760,
};

const SETTINGS_FILE = "reader-settings.json";

export function fontById(id: string): ReaderFont {
  return READER_FONTS.find((font) => font.id === id) ?? READER_FONTS[0];
}

/** 设置文件被手改坏过时用它兜底：只接受落在区间内的数字。导出供测试直接校验。 */
export function coerceSettings(raw: unknown): ReaderSettings {
  const source = (raw ?? {}) as Partial<ReaderSettings>;
  const size = Number(source.mdFontSize);
  const family = typeof source.mdFontFamily === "string" ? source.mdFontFamily : "";
  const lineHeight = Number(source.mdLineHeight);
  const width = Number(source.readingWidth);
  return {
    mdFontSize: Number.isFinite(size)
      ? Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(size)))
      : DEFAULT_READER_SETTINGS.mdFontSize,
    mdFontFamily: READER_FONTS.some((font) => font.id === family)
      ? family
      : DEFAULT_READER_SETTINGS.mdFontFamily,
    mdLineHeight: Number.isFinite(lineHeight)
      ? Math.min(LINE_HEIGHT_MAX, Math.max(LINE_HEIGHT_MIN, Math.round(lineHeight * 100) / 100))
      : DEFAULT_READER_SETTINGS.mdLineHeight,
    readingWidth: Number.isFinite(width)
      ? Math.min(READING_WIDTH_MAX, Math.max(READING_WIDTH_MIN, Math.round(width / READING_WIDTH_STEP) * READING_WIDTH_STEP))
      : DEFAULT_READER_SETTINGS.readingWidth,
  };
}

export function settingsToCss(settings: ReaderSettings): React.CSSProperties {
  return {
    // 🔴 预览里的代码块、表格不该跟着正文一起放大到失真，但也不能小到读不清，
    //    所以用 em 让它们按正文字号等比缩放。
    ["--reader-font-size" as string]: `${settings.mdFontSize}px`,
    ["--reader-font-family" as string]: fontById(settings.mdFontFamily).stack,
    ["--reader-line-height" as string]: String(settings.mdLineHeight),
    ["--reader-width" as string]: `${settings.readingWidth}px`,
  };
}

export interface ReaderSettingsApi {
  settings: ReaderSettings;
  ready: boolean;
  /** 写盘失败只提示不抛：字号是偏好，不是数据，丢了不该打断阅读 */
  error: string | null;
  set: (patch: Partial<ReaderSettings>) => void;
  reset: () => void;
}

// ───────── 文档类型（2.0 H3） ─────────

/** 排版设置按这三类分别记忆。PDF 只有主题，没有排版。 */
export type ReaderProfile = "markdown" | "text" | "epub";
export const READER_PROFILES: readonly ReaderProfile[] = ["markdown", "text", "epub"];
export const PROFILE_LABELS: Record<ReaderProfile, string> = { markdown: "Markdown 与网页", text: "纯文本", epub: "EPUB" };

export function profileFor(kind: string | undefined, path: string | undefined): ReaderProfile {
  if (kind === "epub") return "epub";
  const extension = (path ?? "").split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
  return extension === "txt" || extension === "text" ? "text" : "markdown";
}

// ───────── 阅读主题（2.0 H2） ─────────

export type ReadingThemeId = "white" | "sepia" | "gray" | "dark" | "black" | "custom";
export type ThemeMode = "follow" | "fixed" | "time";

export interface ReadingPalette {
  id: ReadingThemeId;
  background: string;
  text: string;
  /** 次要文字：页码、注释、引用。 */
  muted: string;
  link: string;
  /** 底色是深色时为 true；划线配色、Mermaid 配色与 PDF 着色据此选择。 */
  dark: boolean;
}

export const READING_THEMES: ReadonlyArray<{ id: Exclude<ReadingThemeId, "custom">; label: string; palette: Omit<ReadingPalette, "id"> }> = [
  { id: "white", label: "白", palette: { background: "#ffffff", text: "#2a2c27", muted: "#686b63", link: "#3d6b2e", dark: false } },
  { id: "sepia", label: "米黄", palette: { background: "#f5eddc", text: "#43392b", muted: "#77694f", link: "#85561b", dark: false } },
  { id: "gray", label: "灰", palette: { background: "#e3e4e0", text: "#2c2e2a", muted: "#5c5f58", link: "#2d5c84", dark: false } },
  { id: "dark", label: "深色", palette: { background: "#1d1f1c", text: "#dadcd4", muted: "#9da296", link: "#a5c391", dark: true } },
  { id: "black", label: "纯黑", palette: { background: "#000000", text: "#c9c9c4", muted: "#8b8b86", link: "#94b480", dark: true } },
];
export const THEME_LABELS: Record<ReadingThemeId, string> = {
  white: "白", sepia: "米黄", gray: "灰", dark: "深色", black: "纯黑", custom: "自定义",
};

export interface ThemePreferences {
  /** follow：跟随界面明暗；fixed：始终用一种；time：按时间切换。 */
  mode: ThemeMode;
  fixed: ReadingThemeId;
  /** follow 模式下浅色界面、time 模式下白天用的主题。 */
  light: ReadingThemeId;
  /** follow 模式下深色界面、time 模式下夜间用的主题。 */
  dark: ReadingThemeId;
  /** 白天开始时间，`HH:MM`。 */
  dayStart: string;
  /** 夜间开始时间，`HH:MM`。 */
  nightStart: string;
  custom: { background: string; text: string };
}

export interface ReaderPreferences {
  version: 2;
  profiles: Record<ReaderProfile, ReaderSettings>;
  theme: ThemePreferences;
  /** 2.0 D1：显示原文、对照还是译文，以及译成哪种语言。所有文档共用。 */
  bilingual: BilingualPreferences;
}

export const DEFAULT_THEME_PREFERENCES: ThemePreferences = {
  mode: "follow",
  fixed: "white",
  light: "white",
  dark: "dark",
  dayStart: "07:00",
  nightStart: "19:00",
  custom: { background: "#fbf7ee", text: "#2f2a22" },
};

export const DEFAULT_PREFERENCES: ReaderPreferences = {
  version: 2,
  profiles: { markdown: DEFAULT_READER_SETTINGS, text: DEFAULT_READER_SETTINGS, epub: DEFAULT_READER_SETTINGS },
  theme: DEFAULT_THEME_PREFERENCES,
  bilingual: DEFAULT_BILINGUAL,
};

const THEME_IDS: readonly ReadingThemeId[] = ["white", "sepia", "gray", "dark", "black", "custom"];
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

function themeId(value: unknown, fallback: ReadingThemeId): ReadingThemeId {
  return THEME_IDS.includes(value as ReadingThemeId) ? value as ReadingThemeId : fallback;
}

function hexColor(value: unknown, fallback: string): string {
  return typeof value === "string" && HEX_COLOR.test(value) ? value.toLowerCase() : fallback;
}

function clock(value: unknown, fallback: string): string {
  return typeof value === "string" && CLOCK.test(value) ? value : fallback;
}

export function coerceTheme(raw: unknown): ThemePreferences {
  const source = (raw && typeof raw === "object" ? raw : {}) as Partial<ThemePreferences>;
  const custom = (source.custom && typeof source.custom === "object" ? source.custom : {}) as Partial<ThemePreferences["custom"]>;
  const defaults = DEFAULT_THEME_PREFERENCES;
  return {
    mode: source.mode === "fixed" || source.mode === "time" ? source.mode : "follow",
    fixed: themeId(source.fixed, defaults.fixed),
    light: themeId(source.light, defaults.light),
    dark: themeId(source.dark, defaults.dark),
    dayStart: clock(source.dayStart, defaults.dayStart),
    nightStart: clock(source.nightStart, defaults.nightStart),
    custom: { background: hexColor(custom.background, defaults.custom.background), text: hexColor(custom.text, defaults.custom.text) },
  };
}

/**
 * 读设置文件。1.x 的文件是一份扁平的排版设置（还带 EPUB 的书页底色），
 * 升级时复制给三种文档类型；书页底色由阅读主题取代，不再保留。
 */
export function coercePreferences(raw: unknown): ReaderPreferences {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (source.version !== 2) {
    const flat = coerceSettings(source);
    return { version: 2, profiles: { markdown: flat, text: flat, epub: flat }, theme: DEFAULT_THEME_PREFERENCES, bilingual: DEFAULT_BILINGUAL };
  }
  const profiles = (source.profiles && typeof source.profiles === "object" ? source.profiles : {}) as Record<string, unknown>;
  return {
    version: 2,
    profiles: {
      markdown: coerceSettings(profiles.markdown),
      text: coerceSettings(profiles.text),
      epub: coerceSettings(profiles.epub),
    },
    theme: coerceTheme(source.theme),
    bilingual: coerceBilingual(source.bilingual),
  };
}

function channel(hex: string, index: number): number {
  return parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
}

function luminance(hex: string): number {
  const [r, g, b] = [0, 1, 2].map((index) => {
    const value = channel(hex, index) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 对比度，1–21。 */
export function contrastRatio(first: string, second: string): number {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

function mix(from: string, to: string, amount: number): string {
  const parts = [0, 1, 2].map((index) => Math.round(channel(from, index) * (1 - amount) + channel(to, index) * amount));
  return `#${parts.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

export function paletteFor(id: ReadingThemeId, theme: ThemePreferences): ReadingPalette {
  if (id === "custom") {
    const { background, text } = theme.custom;
    return { id, background, text, muted: mix(text, background, 0.38), link: text, dark: luminance(background) < 0.2 };
  }
  const preset = READING_THEMES.find((item) => item.id === id) ?? READING_THEMES[0];
  return { id: preset.id, ...preset.palette };
}

function minutesOf(value: string): number {
  const match = CLOCK.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

/** 按模式选出现在生效的主题。appDark 是界面当前是否深色。 */
export function resolveThemeId(theme: ThemePreferences, appDark: boolean, now: Date): ReadingThemeId {
  if (theme.mode === "fixed") return theme.fixed;
  if (theme.mode === "follow") return appDark ? theme.dark : theme.light;
  const minute = now.getHours() * 60 + now.getMinutes();
  const day = minutesOf(theme.dayStart);
  const night = minutesOf(theme.nightStart);
  const isDay = day === night ? true : day < night ? minute >= day && minute < night : minute >= day || minute < night;
  return isDay ? theme.light : theme.dark;
}

export function paletteToCss(palette: ReadingPalette): React.CSSProperties {
  return {
    ["--reader-bg" as string]: palette.background,
    ["--reader-text" as string]: palette.text,
    ["--reader-muted" as string]: palette.muted,
    ["--reader-link" as string]: palette.link,
    colorScheme: palette.dark ? "dark" : "light",
  };
}

// ───────── 共享存储 ─────────
// 设置面板、阅读器和编辑器各自调用 hook，但读写同一份内存状态和同一个写盘定时器，
// 不会互相覆盖。

let current: ReaderPreferences = DEFAULT_PREFERENCES;
let ready = false;
let storeError: string | null = null;
let loading: Promise<void> | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let pendingWrite = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of [...listeners]) listener();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ensureLoaded() {
  loading ??= api.readAppData(SETTINGS_FILE)
    .then((result) => {
      // 设置文件坏了不该让人打不开应用：显式提示，回落到默认值继续用
      if (result.exists && result.content && !pendingWrite) current = coercePreferences(JSON.parse(result.content));
    })
    .catch((error: unknown) => { storeError = errorText(error); })
    .finally(() => { ready = true; emit(); });
}

function flushPreferences() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  if (!pendingWrite) return;
  pendingWrite = false;
  void api.writeAppData(SETTINGS_FILE, JSON.stringify(current, null, 2)).catch((error: unknown) => {
    storeError = errorText(error);
    emit();
  });
}

function updatePreferences(next: ReaderPreferences, delay = SETTINGS_DEBOUNCE_MS) {
  current = next;
  pendingWrite = true;
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(flushPreferences, delay);
  emit();
}

if (typeof window !== "undefined") window.addEventListener?.("pagehide", flushPreferences);

export interface ReaderPreferencesApi {
  preferences: ReaderPreferences;
  ready: boolean;
  error: string | null;
  setTypography: (profile: ReaderProfile, patch: Partial<ReaderSettings>) => void;
  resetTypography: (profile: ReaderProfile) => void;
  setTheme: (patch: Partial<ThemePreferences>) => void;
  setBilingual: (patch: Partial<BilingualPreferences>) => void;
}

export function useReaderPreferences(): ReaderPreferencesApi {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((value) => value + 1);
    listeners.add(listener);
    ensureLoaded();
    if (ready) listener();
    return () => {
      listeners.delete(listener);
      // 字号在拖动滑块时会被连续改动，离开页面时必须把最后一档写掉。
      if (listeners.size === 0) flushPreferences();
    };
  }, []);
  const setTypography = useCallback((profile: ReaderProfile, patch: Partial<ReaderSettings>) => {
    updatePreferences({ ...current, profiles: { ...current.profiles, [profile]: coerceSettings({ ...current.profiles[profile], ...patch }) } });
  }, []);
  const resetTypography = useCallback((profile: ReaderProfile) => {
    updatePreferences({ ...current, profiles: { ...current.profiles, [profile]: DEFAULT_READER_SETTINGS } }, 0);
  }, []);
  const setTheme = useCallback((patch: Partial<ThemePreferences>) => {
    updatePreferences({ ...current, theme: coerceTheme({ ...current.theme, ...patch }) });
  }, []);
  const setBilingual = useCallback((patch: Partial<BilingualPreferences>) => {
    updatePreferences({ ...current, bilingual: coerceBilingual({ ...current.bilingual, ...patch }) }, 0);
  }, []);
  return { preferences: current, ready, error: storeError, setTypography, resetTypography, setTheme, setBilingual };
}

/** 一种文档类型的排版设置；接口与 1.x 相同。 */
export function useReaderSettings(profile: ReaderProfile = "markdown"): ReaderSettingsApi {
  const preferences = useReaderPreferences();
  const { setTypography, resetTypography } = preferences;
  const set = useCallback((patch: Partial<ReaderSettings>) => setTypography(profile, patch), [profile, setTypography]);
  const reset = useCallback(() => resetTypography(profile), [profile, resetTypography]);
  return { settings: preferences.preferences.profiles[profile], ready: preferences.ready, error: preferences.error, set, reset };
}

function readAppDark(): boolean {
  if (typeof document === "undefined") return false;
  const theme = document.documentElement.dataset.theme;
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches);
}

/** 界面当前是否深色：跟着 `<html data-theme>` 和系统明暗变化。 */
export function useAppDark(): boolean {
  const [dark, setDark] = useState(readAppDark);
  useEffect(() => {
    const update = () => setDark(readAppDark());
    const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(update);
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", update);
    update();
    return () => {
      observer?.disconnect();
      media?.removeEventListener?.("change", update);
    };
  }, []);
  return dark;
}

/** 现在生效的阅读配色。按时间切换时每分钟检查一次。 */
export function useReadingPalette(): ReadingPalette {
  const { preferences } = useReaderPreferences();
  const appDark = useAppDark();
  const [now, setNow] = useState(() => new Date());
  const timed = preferences.theme.mode === "time";
  useEffect(() => {
    if (!timed) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [timed]);
  const id = resolveThemeId(preferences.theme, appDark, now);
  return paletteFor(id, preferences.theme);
}
