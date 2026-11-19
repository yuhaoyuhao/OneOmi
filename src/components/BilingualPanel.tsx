import { useEffect, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import {
  cancelBilingualTranslation, forgetTranslations, hasBilingualSurface, startBilingualTranslation, useBilingualState,
  type BilingualDocState,
} from "../lib/bilingual";
import { describeDestination, formatUsage, type ModelSettingsView } from "../lib/modelSettings";
import type { ReadingAiStatus } from "../lib/readingAiTypes";
import { useReaderPreferences } from "../lib/readerSettings";
import { MODE_LABELS, TARGET_LABELS, type BilingualMode, type TranslationTarget } from "../lib/translationTypes";
import "./appearance.css";

const MODES: BilingualMode[] = ["original", "bilingual", "translation"];
const TARGETS: TranslationTarget[] = ["zh-Hans", "en"];

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function bilingualStatusText(mode: BilingualMode, state: BilingualDocState, attached: boolean, pdf: boolean): string {
  if (mode === "original") return pdf ? "当前只显示原文。选择「对照」后，右侧显示当前页的段落译文。" : "当前只显示原文。选择「对照」或「译文」后，先显示本机已有的译文。";
  if (!attached) return "当前视图不能显示译文。";
  if (state.status === "checking") return "正在查找本机已有的译文…";
  if (state.total === 0 && state.status !== "translating") return pdf ? "当前页没有需要翻译的段落。" : "当前内容没有需要翻译的段落。";
  const progress = `${state.translated} / ${state.total} 段有译文`;
  if (state.status === "translating") return `正在翻译：${progress}`;
  return state.translated === state.total ? `全部 ${state.total} 段都有译文。` : progress;
}

/** 2.0 D1、D2：双语对照的显示方式、目标语言、发送确认与进度。 */
export function BilingualPanel({ path, pdf = false }: { path: string; pdf?: boolean }) {
  const { preferences, ready, setBilingual } = useReaderPreferences();
  const { mode, target } = preferences.bilingual;
  const state = useBilingualState(path);
  const [modelView, setModelView] = useState<ModelSettingsView | null>(null);
  const [status, setStatus] = useState<ReadingAiStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 只读本地：模型配置与可用性，不联网。
  useEffect(() => {
    let alive = true;
    api.modelSettingsGet().then((view) => { if (alive) setModelView(view); }).catch(() => {});
    api.translationStatus().then((next) => { if (alive) setStatus(next); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const attached = hasBilingualSurface(path);
  const pending = Math.max(0, state.total - state.translated - state.skipped);
  const modes = pdf ? MODES.filter((item) => item !== "translation") : MODES;
  const unavailable = status && !status.available ? status.detail : null;

  const clearCache = async () => {
    const confirmed = await confirmDialog("清除本机保存的全部译文？之后再看对照需要重新发送原文翻译。", { title: "清除译文缓存", kind: "warning" });
    if (!confirmed) return;
    try {
      const removed = await api.translationCacheClear();
      forgetTranslations();
      setNotice(`已删除 ${removed} 条译文。`);
    } catch (error) {
      setNotice(`清除失败：${message(error)}`);
    }
  };

  return (
    <section className="omi-appearance omi-bilingual" aria-label="双语对照">
      <fieldset className="omi-appearance-section" disabled={!ready}>
        <legend>双语对照</legend>
        <div className="omi-appearance-row" role="group" aria-label="显示">
          <span className="editor-reader-label">显示</span>
          <div className="omi-bilingual-modes">
            {modes.map((item) => (
              <button key={item} type="button" aria-pressed={mode === item} onClick={() => setBilingual({ mode: item })}>{MODE_LABELS[item]}</button>
            ))}
          </div>
        </div>
        <label className="editor-reader-row">
          <span className="editor-reader-label">译成</span>
          <select className="editor-reader-font" aria-label="目标语言" value={target}
            onChange={(event) => setBilingual({ target: event.target.value as TranslationTarget })}>
            {TARGETS.map((item) => <option key={item} value={item}>{TARGET_LABELS[item]}</option>)}
          </select>
        </label>
      </fieldset>

      <p className="omi-bilingual-status" role="status" aria-live="polite">{bilingualStatusText(mode, state, attached, pdf)}</p>
      {state.skipped > 0 && <p className="omi-bilingual-hint">{state.skipped} 段超过 4000 字，不会发送。</p>}

      {mode !== "original" && attached && state.status === "translating" && (
        <button type="button" className="model-settings-secondary" onClick={() => cancelBilingualTranslation(path)}>停止翻译</button>
      )}

      {mode !== "original" && attached && state.status !== "translating" && state.status !== "checking" && pending > 0 && (
        <div className="omi-bilingual-confirm">
          <p>
            还有 {pending} 段（约 {state.missingChars} 字）没有译文。点击翻译后，会把这些段落的原文发送给{describeDestination(modelView, "translation")}；
            本次打开期间新出现的段落也会自动发送，可以随时停止。不会修改原文。
          </p>
          {unavailable && <p className="omi-bilingual-error" role="alert">翻译模型不可用：{unavailable}</p>}
          <button type="button" className="model-settings-primary" disabled={Boolean(unavailable)} onClick={() => startBilingualTranslation(path)}>
            翻译 {pending} 段
          </button>
        </div>
      )}

      {state.error && <p className="omi-bilingual-error" role="alert">{state.error}</p>}
      {state.sent > 0 && (
        <p className="omi-bilingual-hint">本次已发送 {state.sent} 段{state.provider ? ` · ${state.provider}` : ""} · 最近一批 {formatUsage(state.usage)}</p>
      )}
      <p className="omi-bilingual-hint">
        译文按原文内容缓存在本机；原文没变的段落不会重新发送。
        <button type="button" className="omi-bilingual-link" onClick={() => void clearCache()}>清除本机译文缓存</button>
      </p>
      {notice && <p className="omi-bilingual-hint" role="status">{notice}</p>}
    </section>
  );
}
