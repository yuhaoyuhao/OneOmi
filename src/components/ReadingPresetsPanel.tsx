import { useCallback, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { useFocusTrap } from "../lib/useFocusTrap";
import {
  defaultPresets,
  MAX_PRESET_LABEL,
  MAX_PRESET_PROMPT,
  MAX_PRESETS,
  newPresetId,
  presetError,
  saveReadingPresets,
  useReadingPresets,
  type ReadingPreset,
} from "../lib/readingPresets";
import "./model-settings.css";
import "./reading-presets.css";

export interface ReadingPresetsPanelProps {
  onClose: () => void;
}

/** 预设动作的编辑面板：改名称、改提示词、选择是否显示在选区工具条。点「保存」才写盘。 */
export function ReadingPresetsPanel({ onClose }: ReadingPresetsPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const { presets, loaded, error: loadError } = useReadingPresets();
  const [draft, setDraft] = useState<ReadingPreset[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const rows = draft ?? presets;
  const validation = useMemo(() => presetError(rows), [rows]);
  const dirty = draft !== null;
  const requestClose = useCallback(() => {
    if (saving) return;
    if (!dirty) { onClose(); return; }
    void confirmDialog("预设动作有未保存的改动，关闭会放弃这些改动，确定关闭吗？", { title: "放弃改动", kind: "warning" })
      .then((confirmed) => { if (confirmed) onClose(); });
  }, [dirty, onClose, saving]);
  useFocusTrap(panelRef, true, requestClose);

  const update = (index: number, patch: Partial<ReadingPreset>) => {
    setNotice(null);
    setDraft(rows.map((preset, at) => at === index ? { ...preset, ...patch } : preset));
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= rows.length) return;
    const next = [...rows];
    [next[index], next[target]] = [next[target], next[index]];
    setNotice(null);
    setDraft(next);
  };
  const remove = (index: number) => { setNotice(null); setDraft(rows.filter((_, at) => at !== index)); };
  const add = () => {
    if (rows.length >= MAX_PRESETS) return;
    setNotice(null);
    setDraft([...rows, { id: newPresetId(rows), label: "", prompt: "", pinned: false }]);
  };
  const restore = () => { setNotice(null); setDraft(defaultPresets()); };
  const save = async () => {
    if (validation || saving) return;
    setSaving(true);
    setError(null);
    try {
      await saveReadingPresets(rows);
      setDraft(null);
      setNotice("已保存。");
    } catch (reason) {
      setError(`保存失败：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="model-settings-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
      <section ref={panelRef} className="model-settings reading-presets" role="dialog" aria-modal="true" aria-label="预设动作" tabIndex={-1}>
        <header className="model-settings-head">
          <div>
            <p>PRESETS</p>
            <h1>预设动作</h1>
            <span>选中文字后一键发给阅读 AI 的提问。勾选「工具条」的动作会直接出现在选区工具条上。工具条自带「翻译」（划词翻译与查词），名为「翻译」的预设只在文档对话的引用动作里出现。</span>
          </div>
          <button type="button" className="model-settings-close" onClick={requestClose} aria-label="关闭预设动作">×</button>
        </header>

        {!loaded && <div className="model-settings-loading">正在读取…</div>}
        {loaded && (
          <div className="reading-presets-body">
            {loadError && <p className="model-settings-note model-settings-error" role="alert">{loadError}</p>}
            {rows.length === 0 && <p className="model-settings-note">没有预设动作。可以新增，或恢复默认。</p>}
            <ol className="reading-presets-list">
              {rows.map((preset, index) => (
                <li key={preset.id}>
                  <div className="reading-presets-row">
                    <input aria-label={`第 ${index + 1} 个动作的名称`} value={preset.label} maxLength={MAX_PRESET_LABEL} placeholder="名称" onChange={(event) => update(index, { label: event.target.value })} disabled={saving} />
                    <label className="reading-presets-pin"><input type="checkbox" checked={preset.pinned} onChange={(event) => update(index, { pinned: event.target.checked })} disabled={saving} />工具条</label>
                    <button type="button" className="model-settings-secondary" onClick={() => move(index, -1)} disabled={saving || index === 0} aria-label={`上移「${preset.label || "未命名"}」`}>↑</button>
                    <button type="button" className="model-settings-secondary" onClick={() => move(index, 1)} disabled={saving || index === rows.length - 1} aria-label={`下移「${preset.label || "未命名"}」`}>↓</button>
                    <button type="button" className="model-settings-danger" onClick={() => remove(index)} disabled={saving} aria-label={`删除「${preset.label || "未命名"}」`}>删除</button>
                  </div>
                  <textarea aria-label={`第 ${index + 1} 个动作的提示词`} value={preset.prompt} maxLength={MAX_PRESET_PROMPT} rows={2} placeholder="发给阅读 AI 的提问，例如：用三条要点总结这段。" onChange={(event) => update(index, { prompt: event.target.value })} disabled={saving} />
                </li>
              ))}
            </ol>
          </div>
        )}

        <footer className="model-settings-foot reading-presets-foot">
          <span className={validation || error ? "model-settings-error" : ""} role={validation || error ? "alert" : "status"}>
            {error ?? (dirty ? validation ?? "有未保存的改动。" : notice ?? "改动在点击「保存」后生效。")}
          </span>
          <div className="model-settings-actions">
            <button type="button" className="model-settings-secondary" onClick={add} disabled={saving || !loaded || rows.length >= MAX_PRESETS}>新增动作</button>
            <button type="button" className="model-settings-secondary" onClick={restore} disabled={saving || !loaded}>恢复默认</button>
            {dirty && <button type="button" className="model-settings-secondary" onClick={() => { setDraft(null); setError(null); }} disabled={saving}>放弃改动</button>}
            <button type="button" className="model-settings-primary" onClick={() => void save()} disabled={saving || !dirty || validation !== null}>{saving ? "正在保存…" : "保存"}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}
