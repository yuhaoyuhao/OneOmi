import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReadingPreset } from "../lib/readingPresets";
import { HIGHLIGHT_COLORS, placeToolbar, type AnchorRect, type HighlightColor } from "../lib/selectionToolbar";
import "./selection-toolbar.css";

/**
 * 选区工具条（2.0 H4）：Markdown 与 PDF 两个阅读器共用。
 *
 * 一排动作：五色划线、下划线、标注、思考卡片、预设动作、问这段、复制。
 * 位置跟着选区：滚动或改窗口大小时重新计算；优先放在选区上方，不遮挡选中的文字。
 */
export interface SelectionToolbarProps {
  /** 沿用各阅读器原有的类名，样式与测试选择器不变。 */
  className: string;
  dismissClassName: string;
  ariaLabel: string;
  quote: string;
  /** 选区当前在视口里的位置；拿不到时（选区已失效）用 fallback。 */
  getAnchor: () => AnchorRect | null;
  fallback: { left: number; top: number };
  disabled: boolean;
  presets: ReadingPreset[];
  onHighlight: (color: HighlightColor) => void;
  onUnderline: () => void;
  onNote: () => void;
  onCard: () => void;
  onPreset?: (preset: ReadingPreset) => void;
  onAsk?: () => void;
  /** 2.0 D4：划词翻译与查词。 */
  onTranslate?: () => void;
  onClose: () => void;
}

const DEFAULT_SIZE = { width: 360, height: 44 };

/**
 * 2.0 D4 的划词翻译按钮用这个名字。有这个按钮时，同名的预设动作不进工具条：
 * 默认预设里的「翻译」也勾选了工具条，不去掉就会出现两个「翻译」，一个查词、一个发给文档对话。
 * 同名预设仍可以在文档对话的引用动作里使用。
 */
export const TRANSLATE_BUTTON_LABEL = "翻译";

/** 工具条上实际显示的预设动作。 */
export function toolbarPresets(presets: ReadingPreset[], hasTranslate: boolean): ReadingPreset[] {
  return hasTranslate ? presets.filter((preset) => preset.label.trim() !== TRANSLATE_BUTTON_LABEL) : presets;
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // 没有剪贴板 API 时，选区仍然在页面上（工具条按下鼠标不会清掉选区），用系统复制。
  if (!document.execCommand?.("copy")) throw new Error("系统不允许复制");
}

export function SelectionToolbar(props: SelectionToolbarProps) {
  const { getAnchor, fallback } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number; hidden: boolean }>({ ...fallback, hidden: false });
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const getAnchorRef = useRef(getAnchor);
  getAnchorRef.current = getAnchor;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const presets = toolbarPresets(props.presets, Boolean(props.onTranslate));

  const place = useCallback(() => {
    const anchor = getAnchorRef.current();
    if (!anchor) {
      setPosition({ ...fallbackRef.current, hidden: false });
      return;
    }
    const node = ref.current;
    const size = node && node.offsetWidth > 0 ? { width: node.offsetWidth, height: node.offsetHeight } : DEFAULT_SIZE;
    const viewport = {
      width: Math.max(1, window.innerWidth || document.documentElement.clientWidth || 800),
      height: Math.max(1, window.innerHeight || document.documentElement.clientHeight || 600),
    };
    const next = placeToolbar(anchor, size, viewport);
    setPosition((current) => (current.left === next.left && current.top === next.top && current.hidden === next.hidden
      ? current
      : { left: next.left, top: next.top, hidden: next.hidden }));
  }, []);

  // 首次渲染后按真实尺寸再算一次：按钮数随预设动作变化，宽度不固定。
  useLayoutEffect(() => { place(); }, [place, presets.length, props.quote]);

  useEffect(() => {
    let frame = 0;
    // 没有 requestAnimationFrame 的环境（测试用的 jsdom）退回到 16ms 定时器。
    const request = window.requestAnimationFrame?.bind(window) ?? ((callback: () => void) => window.setTimeout(callback, 16));
    const cancel = window.cancelAnimationFrame?.bind(window) ?? window.clearTimeout.bind(window);
    const schedule = () => {
      if (frame) return;
      frame = request(() => { frame = 0; place(); });
    };
    // 捕获阶段：阅读区自己的滚动容器滚动时也能收到。
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      if (frame) cancel(frame);
    };
  }, [place]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 1400);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const copy = () => {
    copyText(props.quote).then(() => setCopyState("copied"), () => setCopyState("failed"));
  };

  const { disabled } = props;
  return (
    <div
      ref={ref}
      className={`${props.className} omi-selection-toolbar`}
      style={{ left: position.left, top: position.top, visibility: position.hidden ? "hidden" : undefined }}
      role="toolbar"
      aria-label={props.ariaLabel}
      onMouseDown={(event) => event.preventDefault()}
    >
      <span className="omi-selection-colors" role="group" aria-label="划线颜色">
        {HIGHLIGHT_COLORS.map((color) => (
          <button
            type="button"
            key={color.id}
            className={`omi-selection-swatch is-${color.id}`}
            disabled={disabled}
            aria-label={`${color.label}划线`}
            title={`${color.label}划线`}
            onClick={() => props.onHighlight(color.id)}
          />
        ))}
      </span>
      <button type="button" disabled={disabled} onClick={props.onUnderline}>划线</button>
      <button type="button" disabled={disabled} onClick={props.onNote}>标注</button>
      <button type="button" disabled={disabled} onClick={props.onCard}>思考卡片</button>
      {props.onPreset && presets.map((preset) => (
        <button type="button" key={preset.id} disabled={disabled} title={preset.prompt} onClick={() => props.onPreset?.(preset)}>{preset.label}</button>
      ))}
      {props.onAsk && <button type="button" disabled={disabled} onClick={props.onAsk}>问这段</button>}
      {props.onTranslate && <button type="button" disabled={disabled} title="翻译选区；单词和短语给出释义，可加入生词本" onClick={props.onTranslate}>{TRANSLATE_BUTTON_LABEL}</button>}
      <button type="button" className="omi-selection-copy" onClick={copy} aria-live="polite">
        {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"}
      </button>
      <button type="button" className={props.dismissClassName} disabled={disabled} onClick={props.onClose} aria-label="取消">×</button>
    </div>
  );
}

/** 已有标注的改色按钮：只给非卡片的标注用。 */
export function HighlightColorPicker({ current, disabled, onPick }: { current: string; disabled: boolean; onPick: (color: HighlightColor) => void }) {
  return (
    <div className="omi-selection-colors omi-existing-colors" role="group" aria-label="改划线颜色">
      {HIGHLIGHT_COLORS.map((color) => (
        <button
          type="button"
          key={color.id}
          className={`omi-selection-swatch is-${color.id}${current === color.id ? " is-current" : ""}`}
          disabled={disabled || current === color.id}
          aria-label={`改为${color.label}`}
          aria-pressed={current === color.id}
          title={`改为${color.label}`}
          onClick={() => onPick(color.id)}
        />
      ))}
    </div>
  );
}
