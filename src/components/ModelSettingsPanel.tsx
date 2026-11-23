import { useEffect, useRef, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../lib/api";
import {
  CODEX_PROFILE_ID,
  MODEL_PRESETS,
  formatUsage,
  kindLabel,
  uniqueProfileId,
  withoutProfile,
  type ModelProfile,
  type ModelSettings,
  type ModelSettingsView,
  type ModelTestResult,
} from "../lib/modelSettings";
import { useFocusTrap } from "../lib/useFocusTrap";
import "./model-settings.css";

interface Props {
  onClose: () => void;
}

type Selection = { kind: "codex" } | { kind: "profile"; id: string } | { kind: "new" };

function message(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error).replace(/^Error:\s*/i, "");
}

const EMPTY_DRAFT: ModelProfile = {
  id: "",
  label: "",
  kind: "openaiCompatible",
  baseUrl: "",
  model: "",
  proxy: null,
  requiresKey: true,
};

/**
 * 模型设置：选择接入方式、测试连接、给每类任务指定模型。
 *
 * 🔴 这里不会在后台调用任何模型。只有用户点「测试连接」才会发出一次请求。
 */
export function ModelSettingsPanel({ onClose }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const [view, setView] = useState<ModelSettingsView | null>(null);
  const [selection, setSelection] = useState<Selection>({ kind: "codex" });
  const [draft, setDraft] = useState<ModelProfile>(EMPTY_DRAFT);
  const [keyInput, setKeyInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [test, setTest] = useState<{ id: string; result: ModelTestResult } | null>(null);

  useFocusTrap(panelRef, true, onClose);

  useEffect(() => {
    let alive = true;
    api.modelSettingsGet()
      .then((next) => { if (alive) setView(next); })
      .catch((reason) => { if (alive) setError(`读取模型设置失败：${message(reason)}`); });
    return () => { alive = false; };
  }, []);

  const settings = view?.settings;
  const profiles = settings?.profiles ?? [];

  const select = (next: Selection, preset?: ModelProfile) => {
    setSelection(next);
    setKeyInput("");
    setError(null);
    setNotice(null);
    if (next.kind === "profile") {
      const found = profiles.find((profile) => profile.id === next.id);
      setDraft(found ? { ...found } : EMPTY_DRAFT);
    } else if (next.kind === "new") {
      setDraft(preset ?? EMPTY_DRAFT);
    }
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  };

  const save = (next: ModelSettings) => api.modelSettingsSave(next).then((saved) => { setView(saved); return saved; });

  const saveProfile = () => run(async () => {
    if (!settings) return;
    const label = draft.label.trim();
    const proxy = draft.proxy?.trim() || null;
    const isNew = selection.kind === "new";
    const id = isNew ? uniqueProfileId(label, profiles.map((profile) => profile.id)) : draft.id;
    const profile: ModelProfile = { ...draft, id, label, baseUrl: draft.baseUrl.trim(), model: draft.model.trim(), proxy };
    const nextProfiles = isNew ? [...profiles, profile] : profiles.map((item) => (item.id === id ? profile : item));
    await save({ ...settings, profiles: nextProfiles });
    if (keyInput.trim()) {
      setView(await api.modelKeySet(id, keyInput.trim()));
      setKeyInput("");
    }
    setSelection({ kind: "profile", id });
    setDraft(profile);
    setNotice("已保存。key 只保存在系统钥匙串里。");
  });

  const removeKey = () => run(async () => {
    if (selection.kind !== "profile") return;
    setView(await api.modelKeySet(selection.id, ""));
    setNotice("已从系统钥匙串删除这个配置的 key。");
  });

  const removeProfile = () => run(async () => {
    if (!settings || selection.kind !== "profile") return;
    const confirmed = await confirmDialog(`删除「${draft.label}」？使用它的任务会改回 Codex，钥匙串里的 key 也会删除。`, {
      title: "删除模型配置",
      kind: "warning",
    });
    if (!confirmed) return;
    await save(withoutProfile(settings, selection.id));
    setSelection({ kind: "codex" });
    setNotice("已删除。");
  });

  const confirmHost = () => run(async () => {
    if (selection.kind !== "profile") return;
    const bound = view?.hostChanged?.[selection.id];
    const confirmed = await confirmDialog(
      `这个 key 原本用于 ${bound}，配置文件里的服务地址现在是 ${draft.baseUrl}。\n\n只有在你自己改了地址时才确认。地址如果不是你改的，可能被其他程序改写过，请删除这个配置或重新填写地址。`,
      { title: "确认新的服务地址", kind: "warning" },
    );
    if (!confirmed) return;
    setView(await api.modelKeyConfirmHost(selection.id));
    setNotice("已确认。key 改为用于新的服务地址。");
  });

  const assign = (task: "reading" | "knowledgeCheck", id: string) => run(async () => {
    if (!settings) return;
    await save({ ...settings, assignments: { ...settings.assignments, [task]: id } });
  });

  /** 空字符串表示「与阅读 AI 相同」：去掉 translation 字段。 */
  const assignTranslation = (id: string) => run(async () => {
    if (!settings) return;
    const { translation: _previous, ...rest } = settings.assignments;
    await save({ ...settings, assignments: id ? { ...rest, translation: id } : rest });
  });

  const runTest = (id: string) => run(async () => {
    setTest(null);
    const result = await api.modelTest(id);
    setTest({ id, result });
  });

  const options = [{ id: CODEX_PROFILE_ID, label: "Codex CLI（本机登录）" }, ...profiles.map((profile) => ({ id: profile.id, label: profile.label }))];
  const editing = selection.kind !== "codex";
  const savedId = selection.kind === "profile" ? selection.id : null;
  const hasKey = savedId ? Boolean(view?.keys[savedId]) : false;
  const boundHost = savedId ? view?.hostChanged?.[savedId] : undefined;
  const testFor = (id: string) => (test?.id === id ? test.result : null);
  const formReady = draft.label.trim().length > 0 && draft.baseUrl.trim().length > 0 && draft.model.trim().length > 0;

  return (
    <div className="model-settings-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="model-settings" role="dialog" aria-modal="true" aria-label="模型设置" tabIndex={-1}>
        <header className="model-settings-head">
          <div>
            <p>MODELS</p>
            <h1>选择 AI 使用的模型</h1>
            <span>可以用本机 Codex、你自己的 API key，或本机模型。阅读与标注不依赖这里。</span>
          </div>
          <button type="button" className="model-settings-close" onClick={onClose} aria-label="关闭模型设置">×</button>
        </header>

        {!view && !error && <div className="model-settings-loading">正在读取…</div>}

        {view?.loadError && (
          <div className="model-settings-test is-failed" role="alert">
            <strong>模型配置文件读不出来：{view.loadError}</strong>
            <span>下面显示的是默认配置。重新配置并保存会覆盖它；原文件会先另存为 model-settings.broken-*.json。在那之前，用到自定义模型的 AI 功能会报错。</span>
          </div>
        )}

        {view && settings && (
          <div className="model-settings-body">
            <nav className="model-settings-list" aria-label="模型配置">
              <h2>已配置</h2>
              <button type="button" className={`model-settings-item${selection.kind === "codex" ? " is-active" : ""}`} onClick={() => select({ kind: "codex" })}>
                <strong>Codex CLI</strong><small>内置 · 使用本机登录</small>
              </button>
              {profiles.map((profile) => (
                <button type="button" key={profile.id} className={`model-settings-item${savedId === profile.id ? " is-active" : ""}`} onClick={() => select({ kind: "profile", id: profile.id })}>
                  <strong>{profile.label}</strong>
                  <small>{kindLabel(profile.kind)} · {profile.model}{view.hostChanged?.[profile.id] ? " · 地址已变，待确认" : profile.requiresKey && !view.keys[profile.id] ? " · 缺少 key" : ""}</small>
                </button>
              ))}
              <h2>添加</h2>
              {MODEL_PRESETS.map((preset) => (
                <button type="button" key={preset.key} className="model-settings-item is-preset" onClick={() => select({ kind: "new" }, { id: "", ...preset.profile })}>
                  <strong>+ {preset.title}</strong><small>{preset.hint}</small>
                </button>
              ))}
            </nav>

            <div className="model-settings-detail">
              <section className="model-settings-assign" aria-label="任务分配">
                <h2>每类任务使用</h2>
                <label>
                  <span>阅读 AI（文档对话、选区问答、理解检查）</span>
                  <select value={settings.assignments.reading} onChange={(event) => void assign("reading", event.target.value)} disabled={busy}>
                    {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                  </select>
                </label>
                <label>
                  <span>知识库（全库问答、知识库检查）</span>
                  <select value={settings.assignments.knowledgeCheck} onChange={(event) => void assign("knowledgeCheck", event.target.value)} disabled={busy}>
                    {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                  </select>
                </label>
                <label>
                  <span>翻译（双语对照、划词翻译）</span>
                  <select value={settings.assignments.translation ?? ""} onChange={(event) => void assignTranslation(event.target.value)} disabled={busy}>
                    <option value="">与阅读 AI 相同</option>
                    {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                  </select>
                </label>
              </section>

              {!editing ? (
                <section className="model-settings-form" aria-label="Codex CLI">
                  <h2>Codex CLI</h2>
                  <p className="model-settings-note">使用本机已登录的 Codex CLI。OneOmi 不保存它的登录凭据。</p>
                  <div className="model-settings-actions">
                    <button type="button" className="model-settings-secondary" onClick={() => void runTest(CODEX_PROFILE_ID)} disabled={busy}>检测 Codex CLI</button>
                  </div>
                  <TestOutcome result={testFor(CODEX_PROFILE_ID)} />
                </section>
              ) : (
                <form className="model-settings-form" aria-label="编辑模型配置" onSubmit={(event) => { event.preventDefault(); if (formReady) void saveProfile(); }}>
                  <h2>{selection.kind === "new" ? "新建配置" : `编辑「${draft.label}」`}</h2>
                  <label><span>名称</span><input value={draft.label} maxLength={60} onChange={(event) => setDraft({ ...draft, label: event.target.value })} placeholder="例如：我的 Claude" /></label>
                  <label>
                    <span>接口类型</span>
                    <select value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value as ModelProfile["kind"] })}>
                      <option value="openaiCompatible">OpenAI 兼容（/chat/completions）</option>
                      <option value="anthropic">Anthropic（/v1/messages）</option>
                    </select>
                  </label>
                  <label><span>服务地址</span><input value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} placeholder="https://… 或 http://127.0.0.1:端口" spellCheck={false} /></label>
                  <label><span>模型名称</span><input value={draft.model} maxLength={200} onChange={(event) => setDraft({ ...draft, model: event.target.value })} placeholder="服务端的模型 id" spellCheck={false} /></label>
                  <label><span>代理（可选）</span><input value={draft.proxy ?? ""} onChange={(event) => setDraft({ ...draft, proxy: event.target.value })} placeholder="留空则使用系统代理环境变量；本机地址不走代理" spellCheck={false} /></label>
                  <label className="model-settings-check">
                    <input type="checkbox" checked={draft.requiresKey} onChange={(event) => setDraft({ ...draft, requiresKey: event.target.checked })} />
                    <span>需要 API key</span>
                  </label>
                  {draft.requiresKey && (
                    <label>
                      <span>API key {hasKey ? "（钥匙串中已有，留空则不修改）" : ""}</span>
                      <input type="password" value={keyInput} onChange={(event) => setKeyInput(event.target.value)} autoComplete="off" spellCheck={false} placeholder={hasKey ? "••••••••" : "粘贴 key"} />
                    </label>
                  )}
                  {boundHost && (
                    <div className="model-settings-test is-failed" role="alert">
                      <strong>服务地址已变，key 已暂停使用</strong>
                      <span>key 原本用于 {boundHost}。确认地址是你改的之后才能继续使用；也可以重新填写 key。</span>
                      <button type="button" className="model-settings-secondary" onClick={() => void confirmHost()} disabled={busy}>确认新地址</button>
                    </div>
                  )}
                  <p className="model-settings-note">key 只保存在系统钥匙串，不写进配置文件，也不会再显示出来。key 只发往保存它时的服务地址。</p>
                  <div className="model-settings-actions">
                    <button type="submit" className="model-settings-primary" disabled={busy || !formReady}>保存</button>
                    {savedId && <button type="button" className="model-settings-secondary" onClick={() => void runTest(savedId)} disabled={busy}>测试连接</button>}
                    {savedId && hasKey && <button type="button" className="model-settings-secondary" onClick={() => void removeKey()} disabled={busy}>删除 key</button>}
                    {savedId && <button type="button" className="model-settings-danger" onClick={() => void removeProfile()} disabled={busy}>删除配置</button>}
                  </div>
                  {savedId && <TestOutcome result={testFor(savedId)} />}
                  {savedId && <p className="model-settings-note">测试连接会向上面的服务地址发送一条很短的固定文字，不包含你的文档。</p>}
                </form>
              )}
            </div>
          </div>
        )}

        {(error || notice || busy) && (
          <footer className="model-settings-foot">
            {busy && <span>处理中…</span>}
            {!busy && error && <span className="model-settings-error" role="alert">{error}</span>}
            {!busy && !error && notice && <span role="status">{notice}</span>}
          </footer>
        )}
      </section>
    </div>
  );
}

function TestOutcome({ result }: { result: ModelTestResult | null }) {
  if (!result) return null;
  return (
    <div className={`model-settings-test${result.ok ? " is-ok" : " is-failed"}`} role="status">
      <strong>{result.ok ? "连接成功" : "连接失败"}</strong>
      <span>{result.detail}</span>
      <small>耗时 {result.latencyMs} ms · {formatUsage(result.usage)}</small>
    </div>
  );
}

export default ModelSettingsPanel;
