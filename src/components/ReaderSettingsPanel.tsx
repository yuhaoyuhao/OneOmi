import type { ReactNode } from "react";
import {
  FONT_SIZE_MAX, FONT_SIZE_MIN, FONT_SIZE_STEP,
  LINE_HEIGHT_MAX, LINE_HEIGHT_MIN, LINE_HEIGHT_STEP,
  READING_WIDTH_MAX, READING_WIDTH_MIN, READING_WIDTH_STEP,
  READER_FONTS, fontById, type EpubColorMode, type ReaderSettingsApi,
} from "../lib/readerSettings";
import "./editor.css";

export function ReaderSettingsPanel({ reader, epub = false, children }: { reader: ReaderSettingsApi; epub?: boolean; children?: ReactNode }) {
  return (
    <div className="editor-reader-settings" role="group" aria-label="阅读设置">
      <label className="editor-reader-row">
        <span className="editor-reader-label">字号</span>
        <input type="range" min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} step={FONT_SIZE_STEP}
          value={reader.settings.mdFontSize} disabled={!reader.ready} aria-label="正文字号"
          onChange={(event) => reader.set({ mdFontSize: Number(event.target.value) })} />
        <output className="editor-reader-value">{reader.settings.mdFontSize}px</output>
      </label>
      <label className="editor-reader-row">
        <span className="editor-reader-label">行距</span>
        <input type="range" min={LINE_HEIGHT_MIN} max={LINE_HEIGHT_MAX} step={LINE_HEIGHT_STEP}
          value={reader.settings.mdLineHeight} disabled={!reader.ready} aria-label="行距"
          onChange={(event) => reader.set({ mdLineHeight: Number(event.target.value) })} />
        <output className="editor-reader-value">{Number(reader.settings.mdLineHeight.toFixed(2))}</output>
      </label>
      <label className="editor-reader-row">
        <span className="editor-reader-label">栏宽</span>
        <input type="range" min={READING_WIDTH_MIN} max={READING_WIDTH_MAX} step={READING_WIDTH_STEP}
          value={reader.settings.readingWidth} disabled={!reader.ready} aria-label="正文栏宽上限"
          onChange={(event) => reader.set({ readingWidth: Number(event.target.value) })} />
        <output className="editor-reader-value">{reader.settings.readingWidth}px</output>
      </label>
      {epub && (
        <label className="editor-reader-row">
          <span className="editor-reader-label">书页底色</span>
          <select className="editor-reader-font" value={reader.settings.epubColorMode} disabled={!reader.ready}
            aria-label="EPUB 书页底色"
            onChange={(event) => reader.set({ epubColorMode: event.target.value as EpubColorMode })}>
            <option value="follow">跟随界面</option>
            <option value="paper">纸白</option>
          </select>
        </label>
      )}
      <label className="editor-reader-row">
        <span className="editor-reader-label">字体</span>
        <select className="editor-reader-font" value={reader.settings.mdFontFamily} disabled={!reader.ready}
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
          disabled={!reader.ready} title="恢复默认阅读设置">复位</button>
      </label>
      <p className="editor-reader-note">字体使用系统已安装的字体，不联网加载更多字形。</p>
      {reader.error && <p className="editor-reader-error" role="alert">阅读设置读取或保存失败：{reader.error}</p>}
      {children}
    </div>
  );
}
