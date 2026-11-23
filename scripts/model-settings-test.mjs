// 模型设置：纯函数规则，以及设置面板的保存、key、测试连接与任务分配行为。
// 传输层换成内存假实现，不会调用任何模型，也不会碰系统钥匙串。
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const model = loadTs("src/lib/modelSettings.ts");

console.log("\nModel settings rules\n");
ok("profile id 规则与 Rust 一致", model.isValidProfileId("my-claude-2") && !model.isValidProfileId("codex") && !model.isValidProfileId("My Claude") && !model.isValidProfileId("a".repeat(41)));
ok("由名称生成 id 并避开重复与 codex", model.uniqueProfileId("My Claude", ["my-claude"]) === "my-claude-2" && model.uniqueProfileId("Codex", []) === "codex-2");
ok("全中文名称退回 model", model.uniqueProfileId("我的模型", []) === "model");
ok("用量缺失写未知，不当成零", model.formatUsage(null) === "用量未知" && model.formatUsage(undefined) === "用量未知");
{
  const okStatus = { version: 2, appVersion: 2, applied: [], backup: null, error: null, newerThanApp: false };
  ok("迁移正常时不提示", model.migrationNotice(okStatus) === null);
  const failed = model.migrationNotice({ ...okStatus, version: 1, error: "磁盘已满", backup: "backups/migrate-1" });
  ok("迁移失败时提示原因与备份位置", !!failed && failed.includes("磁盘已满") && failed.includes("backups/migrate-1"), failed);
  const newer = model.migrationNotice({ ...okStatus, version: 3, newerThanApp: true });
  ok("数据来自更新版本时提示升级", !!newer && newer.includes("升级"), newer);
}
ok("用量写出输入与输出", model.formatUsage({ inputTokens: 12, outputTokens: 3, cachedInputTokens: 0, cacheWriteInputTokens: null, reasoningOutputTokens: null, totalTokens: 15 }) === "输入 12 · 输出 3 tokens");
const base = {
  version: 1,
  profiles: [{ id: "claude", label: "Claude", kind: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-5", proxy: null, requiresKey: true }],
  assignments: { reading: "claude", knowledgeCheck: "codex" },
};
const removed = model.withoutProfile(base, "claude");
ok("删除配置时任务退回 Codex", removed.profiles.length === 0 && removed.assignments.reading === "codex");
ok("远程服务的发送说明写出主机名", model.describeDestination({ settings: base, keys: {} }, "reading") === "「Claude」（api.anthropic.com）");
ok("默认分配的发送说明指向 Codex", model.describeDestination({ settings: base, keys: {} }, "knowledgeCheck").includes("Codex"));
ok("旧记录的回答来源按 Codex 显示", model.describeAnswerSource(undefined, undefined) === "由 Codex 回答 · 用量未知");

console.log("\nModel settings panel\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLSelectElement", "Event", "KeyboardEvent", "MouseEvent"] });
const state = { settings: { version: 1, profiles: [], assignments: { reading: "codex", knowledgeCheck: "codex" } }, keys: {}, saves: [], keySets: [], tests: [], confirm: true };
const view = () => ({ settings: structuredClone(state.settings), keys: { ...state.keys } });
const fakeApi = {
  modelSettingsGet: async () => view(),
  modelSettingsSave: async (settings) => {
    state.saves.push(JSON.stringify(settings));
    state.settings = structuredClone(settings);
    for (const id of Object.keys(state.keys)) if (!settings.profiles.some((profile) => profile.id === id)) delete state.keys[id];
    return view();
  },
  modelKeySet: async (profileId, key) => {
    state.keySets.push({ profileId, key });
    if (key) state.keys[profileId] = true; else delete state.keys[profileId];
    return view();
  },
  modelTest: async (profileId) => {
    state.tests.push(profileId);
    return { ok: true, detail: "已收到回复", latencyMs: 42, usage: null };
  },
};
const { ModelSettingsPanel } = loadTs("src/components/ModelSettingsPanel.tsx", {
  "../lib/api": { api: fakeApi },
  "../lib/modelSettings": model,
  "../lib/useFocusTrap": loadTs("src/lib/useFocusTrap.ts"),
  "@tauri-apps/plugin-dialog": { confirm: async () => state.confirm },
});

// 🔴 react-dom 在加载时探测 DOM 能力；必须在 installDom 之后再加载，
//    否则 input 事件不会触发 onChange。
const { createRoot } = await import("react-dom/client");
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = createRoot(host);
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
const click = async (label) => { await act(async () => { button(label)?.click(); }); await settle(); };
const field = (label) => [...host.querySelectorAll("label")].find((item) => item.querySelector("span")?.textContent?.startsWith(label))?.querySelector("input, select");
const setValue = async (element, value) => {
  await act(async () => {
    const proto = element.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
};

let closed = 0;
await act(async () => { root.render(React.createElement(ModelSettingsPanel, { onClose: () => { closed += 1; } })); });
await settle();
ok("面板列出内置 Codex 与四个预设", text().includes("Codex CLI") && ["Anthropic API", "OpenAI 兼容接口", "Ollama（本机）", "LM Studio（本机）"].every((title) => text().includes(title)));

await click("+ Ollama（本机）");
ok("本机预设不显示 key 输入框", field("API key") === undefined);
await setValue(field("模型名称"), "qwen3");
await click("保存");
const savedLocal = JSON.parse(state.saves.at(-1));
ok("保存本机配置：id 由名称生成，不需要 key", savedLocal.profiles[0]?.id === "ollama" && savedLocal.profiles[0]?.requiresKey === false && state.keySets.length === 0);

await click("+ Anthropic API");
await setValue(field("API key"), "sk-ant-secret-value");
await click("保存");
const savedRemote = state.saves.at(-1);
ok("API key 只交给 modelKeySet", state.keySets.at(-1)?.profileId === "claude" && state.keySets.at(-1)?.key === "sk-ant-secret-value");
ok("配置文件内容里没有 key", !savedRemote.includes("sk-ant-secret-value"));
ok("保存后 key 输入框清空，并提示已在钥匙串", field("API key")?.value === "" && text().includes("钥匙串中已有"));

await click("测试连接");
ok("测试连接只在点击时调用，结果写出耗时与未知用量", state.tests.at(-1) === "claude" && text().includes("连接成功") && text().includes("耗时 42 ms · 用量未知"));

await setValue(field("阅读 AI"), "claude");
await settle();
ok("任务分配立即保存", JSON.parse(state.saves.at(-1)).assignments.reading === "claude");

await click("删除配置");
const afterDelete = JSON.parse(state.saves.at(-1));
ok("删除配置后阅读任务退回 Codex，key 一并删除", afterDelete.assignments.reading === "codex" && !afterDelete.profiles.some((profile) => profile.id === "claude") && !state.keys.claude);

await act(async () => { host.querySelector(".model-settings-close")?.click(); });
ok("关闭按钮调用 onClose", closed === 1);
await act(async () => { root.unmount(); });

{
  // 配置文件坏了：后端返回默认配置和原因，面板仍然能打开并说明怎么办。
  const brokenApi = { ...fakeApi, modelSettingsGet: async () => ({ ...view(), loadError: "模型配置文件格式无效" }) };
  const { ModelSettingsPanel: BrokenPanel } = loadTs("src/components/ModelSettingsPanel.tsx", {
    "../lib/api": { api: brokenApi },
    "../lib/modelSettings": model,
    "../lib/useFocusTrap": loadTs("src/lib/useFocusTrap.ts"),
    "@tauri-apps/plugin-dialog": { confirm: async () => true },
  });
  const brokenHost = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(brokenHost);
  const brokenRoot = createRoot(brokenHost);
  await act(async () => { brokenRoot.render(React.createElement(BrokenPanel, { onClose: () => {} })); });
  await settle();
  const shown = brokenHost.textContent ?? "";
  ok("配置文件损坏时面板仍可打开，并写出原因与另存位置", shown.includes("模型配置文件格式无效") && shown.includes("model-settings.broken-") && shown.includes("Codex CLI"), shown.slice(0, 200));
  await act(async () => { brokenRoot.unmount(); });
}

finish();
