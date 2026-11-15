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

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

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

export type EpubColorMode = "follow" | "paper";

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
  /** EPUB 书页底色：跟随界面主题，或始终用纸白。 */
  epubColorMode: EpubColorMode;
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
  epubColorMode: "follow",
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
  const colorMode = source.epubColorMode === "paper" ? "paper" : "follow";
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
    epubColorMode: colorMode,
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

export function useReaderSettings(): ReaderSettingsApi {
  const [settings, setSettings] = useState<ReaderSettings>(DEFAULT_READER_SETTINGS);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<ReaderSettings | null>(null);
  const settingsRef = useRef<ReaderSettings>(DEFAULT_READER_SETTINGS);

  useEffect(() => {
    let dead = false;
    void api
      .readAppData(SETTINGS_FILE)
      .then((result) => {
        if (dead) return;
        if (!result.exists || !result.content) return;
        const next = coerceSettings(JSON.parse(result.content));
        settingsRef.current = next;
        setSettings(next);
      })
      .catch((err: unknown) => {
        // 设置文件坏了不该让人打不开应用：显式提示，回落到默认值继续用
        if (!dead) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!dead) setReady(true);
      });
    return () => { dead = true; };
  }, []);

  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const next = pendingRef.current;
    pendingRef.current = null;
    if (!next) return;
    void api.writeAppData(SETTINGS_FILE, JSON.stringify(next, null, 2)).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  }, []);

  const schedule = useCallback((next: ReaderSettings, delay = SETTINGS_DEBOUNCE_MS) => {
    pendingRef.current = next;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flush, delay);
  }, [flush]);

  const set = useCallback((patch: Partial<ReaderSettings>) => {
    // Keep the updater pure. React may invoke state updaters more than once in
    // StrictMode; scheduling a timer from inside one can otherwise duplicate
    // writes or persist a state update that React later discards.
    const next = coerceSettings({ ...settingsRef.current, ...patch });
    settingsRef.current = next;
    setSettings(next);
    schedule(next);
  }, [schedule]);

  const reset = useCallback(() => {
    settingsRef.current = DEFAULT_READER_SETTINGS;
    setSettings(DEFAULT_READER_SETTINGS);
    schedule(DEFAULT_READER_SETTINGS, 0);
  }, [schedule]);

  // 字号在拖动滑块时会被连续改动，离开页面时必须把最后一档写掉，
  // 否则用户调完直接关窗口，这一档就丢了
  useEffect(() => () => flush(), [flush]);

  return { settings, ready, error, set, reset };
}
