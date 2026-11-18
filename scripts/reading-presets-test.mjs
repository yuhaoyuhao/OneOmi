// 预设动作：校验规则、读写 ~/.oneomi/reading-presets.json，以及编辑面板。
// 传输层换成内存假实现，不碰真实数据目录，也不调用模型。
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const disk = { content: null, writes: [], failWrite: false };
const fakeApi = {
  readAppData: async (name) => ({ name, content: disk.content, exists: disk.content !== null }),
  writeAppData: async (name, content) => {
    if (disk.failWrite) throw new Error("磁盘已满");
    disk.writes.push({ name, content });
    disk.content = content;
    return { name, bytes: content.length, fingerprint: "f", snapshot: null };
  },
};
const presets = loadTs("src/lib/readingPresets.ts", { "./api": { api: fakeApi } });

console.log("\nPreset rules\n");
const sample = (overrides = {}) => ({ id: "a", label: "解释", prompt: "解释这段。", pinned: true, ...overrides });
ok("默认六个动作，解释与翻译在工具条上", presets.DEFAULT_PRESETS.map((item) => item.label).join() === "解释,总结,举例,找反例,翻译,查词"
  && presets.DEFAULT_PRESETS.filter((item) => item.pinned).map((item) => item.label).join() === "解释,翻译");
ok("默认动作通过校验", presets.presetError(presets.defaultPresets()) === null);
ok("名称不能为空", presets.presetError([sample({ label: "  " })])?.includes("没有名称"));
ok("名称按字计数，超过上限被拒绝", presets.presetError([sample({ label: "一二三四五六七八" })]) === null && presets.presetError([sample({ label: "一二三四五六七八九" })])?.includes("超过"));
ok("提示词不能为空", presets.presetError([sample({ prompt: "" })])?.includes("没有提示词"));
ok("编号不能重复", presets.presetError([sample(), sample({ label: "翻译" })])?.includes("重复"));
ok("数量有上限", presets.presetError(Array.from({ length: 13 }, (_, index) => sample({ id: `p${index}` })))?.includes("最多"));
ok("新编号避开已有编号", presets.newPresetId([sample({ id: "custom-2" }), sample({ id: "x" })]) === "custom-3");
ok("文件内容按格式恢复，pinned 缺省为 false", JSON.stringify(presets.parsePresetFile(JSON.stringify({ version: 1, presets: [{ id: "a", label: "解释", prompt: "p" }] }))) === JSON.stringify([{ id: "a", label: "解释", prompt: "p", pinned: false }]));
let parseError = "";
try { presets.parsePresetFile(JSON.stringify({ version: 1, presets: [{ id: "a", label: "", prompt: "p" }] })); } catch (error) { parseError = error.message; }
ok("文件里的无效预设被拒绝", parseError.includes("没有名称"));

console.log("\nPreset store and editor\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent", "MouseEvent"] });
const dialog = { answer: true, asked: 0 };
const { ReadingPresetsPanel } = loadTs("src/components/ReadingPresetsPanel.tsx", {
  "../lib/readingPresets": presets,
  "../lib/useFocusTrap": loadTs("src/lib/useFocusTrap.ts"),
  "@tauri-apps/plugin-dialog": { confirm: async () => { dialog.asked += 1; return dialog.answer; } },
});
// 🔴 react-dom 必须在 installDom 之后加载，否则 input 事件不会触发 onChange。
const { createRoot } = await import("react-dom/client");
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
let host;
let root;
let closed = 0;
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent === label);
const click = async (element) => { await act(async () => { element?.click(); }); await settle(); };
const setValue = async (element, value) => {
  await act(async () => {
    const proto = element.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
};
const labels = () => [...host.querySelectorAll(".reading-presets-row > input")].map((input) => input.value);
const mount = async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  presets.resetReadingPresetsForTest();
  host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(ReadingPresetsPanel, { onClose: () => { closed += 1; } })); });
  await settle();
};

// 文件不存在：显示默认值，不写盘
await mount();
ok("文件不存在时显示默认动作", labels().join() === "解释,总结,举例,找反例,翻译,查词");
ok("只打开面板不写盘", disk.writes.length === 0);
ok("没有改动时不能保存", button("保存")?.disabled === true);

// 改名、取消工具条、上移、删除、保存
await setValue(host.querySelector(".reading-presets-row > input"), "讲清楚");
await click(host.querySelectorAll(".reading-presets-pin input")[4]);
await click(host.querySelector("[aria-label='上移「总结」']"));
await click(host.querySelector("[aria-label='删除「查词」']"));
ok("改动后提示未保存", text().includes("有未保存的改动"));
ok("上移与删除反映在列表里", labels().join() === "总结,讲清楚,举例,找反例,翻译");
await click(button("保存"));
const saved = JSON.parse(disk.writes.at(-1)?.content ?? "{}");
ok("保存写入 reading-presets.json", disk.writes.at(-1)?.name === "reading-presets.json" && saved.version === 1);
ok("保存的内容与界面一致", saved.presets.map((item) => item.label).join() === "总结,讲清楚,举例,找反例,翻译"
  && saved.presets.find((item) => item.id === "translate")?.pinned === false && saved.presets.find((item) => item.id === "explain")?.pinned === true);
ok("保存后显示已保存", text().includes("已保存"));

// 重新打开：读回刚才保存的内容
await mount();
ok("重新打开读回已保存的动作", labels().join() === "总结,讲清楚,举例,找反例,翻译");

// 新增空动作：校验失败，不能保存
await click(button("新增动作"));
ok("新增动作在末尾", labels().length === 6 && labels().at(-1) === "");
ok("空名称时不能保存并写出原因", button("保存")?.disabled === true && text().includes("第 6 个动作没有名称"));
const inputs = host.querySelectorAll(".reading-presets-row > input");
await setValue(inputs[inputs.length - 1], "列提纲");
const areas = host.querySelectorAll(".reading-presets-list textarea");
await setValue(areas[areas.length - 1], "把这段整理成提纲。");
ok("填完后可以保存", button("保存")?.disabled === false);
const writesBefore = disk.writes.length;
disk.failWrite = true;
await click(button("保存"));
ok("写盘失败时报错，改动保留", text().includes("保存失败：磁盘已满") && labels().at(-1) === "列提纲" && disk.writes.length === writesBefore);
disk.failWrite = false;

// 有未保存改动时关闭：先确认
dialog.answer = false;
await click(host.querySelector("[aria-label='关闭预设动作']"));
ok("有改动时关闭先确认，取消则不关闭", dialog.asked === 1 && closed === 0);
dialog.answer = true;
await click(host.querySelector("[aria-label='关闭预设动作']"));
ok("确认后关闭", closed === 1);

// 恢复默认
await mount();
await click(button("恢复默认"));
ok("恢复默认只改界面，保存前不写盘", labels().join() === "解释,总结,举例,找反例,翻译,查词" && disk.writes.length === writesBefore);
await click(button("保存"));
ok("保存后文件回到默认动作", JSON.parse(disk.content).presets.map((item) => item.label).join() === "解释,总结,举例,找反例,翻译,查词");

// 文件损坏：回落默认值并提示，不自动覆盖
disk.content = "{坏的";
const writesBeforeCorrupt = disk.writes.length;
await mount();
ok("文件损坏时显示原因并暂用默认值", text().includes("读取预设动作失败") && labels().length === 6);
ok("文件损坏时不自动覆盖", disk.content === "{坏的" && disk.writes.length === writesBeforeCorrupt);

await act(async () => { root.unmount(); });
finish({ exit: true });
