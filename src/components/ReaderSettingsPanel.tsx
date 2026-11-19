import type { ReactNode } from "react";
import {
  FONT_SIZE_MAX, FONT_SIZE_MIN, FONT_SIZE_STEP,
  LINE_HEIGHT_MAX, LINE_HEIGHT_MIN, LINE_HEIGHT_STEP,
  PROFILE_LABELS, READER_FONTS, READING_THEMES, READING_WIDTH_MAX, READING_WIDTH_MIN, READING_WIDTH_STEP,
  THEME_LABELS, contrastRatio, fontById, paletteFor, paletteToCss, settingsToCss,
  useReaderPreferences, useReadingPalette,
  type ReaderProfile, type ReaderSettingsApi, type ReadingThemeId, type ThemeMode,
} from "../lib/readerSettings";
import "./editor.css";
import "./appearance.css";

const THEME_CHOICES: ReadingThemeId[] = [...READING_THEMES.map((theme) => theme.id), "custom"];

function ThemeSwatches({ label, value, onPick }: { label: string; value: ReadingThemeId; onPick: (id: ReadingThemeId) => void }) {
  const { preferences } = useReaderPreferences();
  return (
    <div className="omi-appearance-row" role="group" aria-label={label}>
      <span className="editor-reader-label">{label}</span>
      <div className="omi-appearance-swatches">
        {THEME_CHOICES.map((id) => {
          const palette = paletteFor(id, preferences.theme);
          return (
            <button key={id} type="button" className="omi-appearance-swatch" aria-pressed={value === id} aria-label={`${THEME_LABELS[id]}主题`}
              title={THEME_LABELS[id]} style={{ background: palette.background, color: palette.text }} onClick={() => onPick(id)}>
              <span aria-hidden="true">文</span>
              <small>{THEME_LABELS[id]}</small>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 阅读主题（2.0 H2）：五套预设、自定义前景与背景色、按界面明暗或时间自动切换。 */
function ThemeSection() {
  const { preferences, ready, setTheme } = useReaderPreferences();
  const theme = preferences.theme;
  const usesCustom = (theme.mode === "fixed" ? [theme.fixed] : [theme.light, theme.dark]).includes("custom");
  const ratio = contrastRatio(theme.custom.background, theme.custom.text);
  return (
    <fieldset className="omi-appearance-section" disabled={!ready}>
      <legend>阅读主题</legend>
      <label className="editor-reader-row">
        <span className="editor-reader-label">切换</span>
        <select className="editor-reader-font" aria-label="主题切换方式" value={theme.mode}
          onChange={(event) => setTheme({ mode: event.target.value as ThemeMode })}>
          <option value="follow">跟随界面明暗</option>
          <option value="time">按时间</option>
          <option value="fixed">固定一种</option>
        </select>
      </label>
      {theme.mode === "fixed" && <ThemeSwatches label="主题" value={theme.fixed} onPick={(id) => setTheme({ fixed: id })} />}
      {theme.mode !== "fixed" && <>
        <ThemeSwatches label={theme.mode === "time" ? "白天" : "浅色界面"} value={theme.light} onPick={(id) => setTheme({ light: id })} />
        <ThemeSwatches label={theme.mode === "time" ? "夜间" : "深色界面"} value={theme.dark} onPick={(id) => setTheme({ dark: id })} />
      </>}
      {theme.mode === "time" && (
        <div className="omi-appearance-row">
          <span className="editor-reader-label">时间</span>
          <label className="omi-appearance-time">白天从<input type="time" aria-label="白天开始时间" value={theme.dayStart} onChange={(event) => setTheme({ dayStart: event.target.value })} /></label>
          <label className="omi-appearance-time">夜间从<input type="time" aria-label="夜间开始时间" value={theme.nightStart} onChange={(event) => setTheme({ nightStart: event.target.value })} /></label>
        </div>
      )}
      {theme.mode === "follow" && <p className="editor-reader-note">界面的明暗在设置里选，可以设为跟随系统。</p>}
      {usesCustom && (
        <div className="omi-appearance-row">
          <span className="editor-reader-label">自定义</span>
          <label className="omi-appearance-color">背景<input type="color" aria-label="自定义背景色" value={theme.custom.background}
            onChange={(event) => setTheme({ custom: { ...theme.custom, background: event.target.value } })} /></label>
          <label className="omi-appearance-color">文字<input type="color" aria-label="自定义文字色" value={theme.custom.text}
            onChange={(event) => setTheme({ custom: { ...theme.custom, text: event.target.value } })} /></label>
          {ratio < 4.5 && <p className="editor-reader-error" role="status">文字与背景的对比度只有 {ratio.toFixed(1)}:1，低于 4.5:1，长时间阅读会吃力。</p>}
        </div>
      )}
    </fieldset>
  );
}

function TypographySection({ reader, profile }: { reader: ReaderSettingsApi; profile: ReaderProfile }) {
  return (
    <fieldset className="omi-appearance-section" disabled={!reader.ready}>
      <legend>排版 · {PROFILE_LABELS[profile]}</legend>
      <label className="editor-reader-row">
        <span className="editor-reader-label">字号</span>
        <input type="range" min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} step={FONT_SIZE_STEP}
          value={reader.settings.mdFontSize} aria-label="正文字号"
          onChange={(event) => reader.set({ mdFontSize: Number(event.target.value) })} />
        <output className="editor-reader-value">{reader.settings.mdFontSize}px</output>
      </label>
      <label className="editor-reader-row">
        <span className="editor-reader-label">行距</span>
        <input type="range" min={LINE_HEIGHT_MIN} max={LINE_HEIGHT_MAX} step={LINE_HEIGHT_STEP}
          value={reader.settings.mdLineHeight} aria-label="行距"
          onChange={(event) => reader.set({ mdLineHeight: Number(event.target.value) })} />
        <output className="editor-reader-value">{Number(reader.settings.mdLineHeight.toFixed(2))}</output>
      </label>
      <label className="editor-reader-row">
        <span className="editor-reader-label">栏宽</span>
        <input type="range" min={READING_WIDTH_MIN} max={READING_WIDTH_MAX} step={READING_WIDTH_STEP}
          value={reader.settings.readingWidth} aria-label="正文栏宽上限"
          onChange={(event) => reader.set({ readingWidth: Number(event.target.value) })} />
        <output className="editor-reader-value">{reader.settings.readingWidth}px</output>
      </label>
      <label className="editor-reader-row">
        <span className="editor-reader-label">字体</span>
        <select className="editor-reader-font" value={reader.settings.mdFontFamily}
          aria-label="正文字体" style={{ fontFamily: fontById(reader.settings.mdFontFamily).stack }}
          onChange={(event) => reader.set({ mdFontFamily: event.target.value })}>
          {(["系统", "中文", "西文", "等宽"] as const).map((category) => (
            <optgroup key={category} label={category}>
              {READER_FONTS.filter((font) => font.category === category).map((font) => (
                <option key={font.id} value={font.id}>{font.label}</option>
              ))}
            </optgroup>
          ))}
        </select>
        <button type="button" className="editor-reader-reset" onClick={reader.reset}
          title={`恢复 ${PROFILE_LABELS[profile]} 的默认排版`}>复位</button>
      </label>
      <p className="editor-reader-note">字体使用系统已安装的字体，不联网加载更多字形。排版按文档类型分别记忆。</p>
    </fieldset>
  );
}

/**
 * 外观面板（2.0 H3）：主题、字体、字号、行距、栏宽，改动立即作用到正文，面板底部有预览。
 * typography 为 false 时（PDF）只显示主题。theme 为 false 时（编辑器）只显示排版。
 */
export function ReaderSettingsPanel({ reader, profile = "markdown", typography = true, theme = false, children }: {
  reader: ReaderSettingsApi;
  profile?: ReaderProfile;
  typography?: boolean;
  theme?: boolean;
  children?: ReactNode;
}) {
  const palette = useReadingPalette();
  return (
    <div className="editor-reader-settings omi-appearance" role="group" aria-label="外观设置">
      {theme && <ThemeSection />}
      {typography && <TypographySection reader={reader} profile={profile} />}
      {theme && !typography && <p className="editor-reader-note">PDF 只应用阅读主题：文字和线条改用主题配色，图片保持原色。字号请用缩放。</p>}
      {theme && (
        <div className="omi-appearance-preview" aria-label="预览" style={{ ...paletteToCss(palette), ...settingsToCss(reader.settings) }}>
          <strong>预览 · {THEME_LABELS[palette.id]}</strong>
          <p>灯塔用闪光周期区分航道，雾天改用雾笛。The quick brown fox jumps over the lazy dog.</p>
        </div>
      )}
      {reader.error && <p className="editor-reader-error" role="alert">阅读设置读取或保存失败：{reader.error}</p>}
      {children}
    </div>
  );
}
