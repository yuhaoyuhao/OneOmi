// 标注编辑流程（src/components/AnnotationEditor.tsx）：三种阅读器共用的状态、写入与两个弹层。
//
// 这里直接测它的接口：假选区、假 create、假标注存储。
// 各阅读器接入后的行为在 annotations-test.mjs、pdf-viewer-test.mjs、epub-annotations-test.mjs。

import React, { act } from "react";
import { createChecks, installDom, loadTs, selectionToolbarModules } from "./lib/harness.mjs";

const dom = installDom({ globals: ["Element", "Event", "MouseEvent", "KeyboardEvent"] });
const { createRoot } = await import("react-dom/client");
const { ok, finish } = createChecks();
const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const store = { updates: [], deletes: [], confirmAnswer: true, confirmTexts: [] };
const toolbar = selectionToolbarModules()["./SelectionToolbar"];
const { AnnotationComposer, useAnnotationEditor } = loadTs("src/components/AnnotationEditor.tsx", {
  "@tauri-apps/plugin-dialog": { confirm: async (text) => { store.confirmTexts.push(text); return store.confirmAnswer; } },
  "../lib/annotations": {
    updateAnnotation: async (id, patch) => { store.updates.push({ id, patch }); return null; },
    deleteAnnotation: async (id) => { store.deletes.push(id); return true; },
  },
  "./SelectionToolbar": toolbar,
}, { compilerOptions: { isolatedModules: true } });

const note = (id, extra = {}) => ({ id, path: "/a.md", quote: `引文${id}`, start: 0, end: 3, prefix: "", suffix: "", note: "", isCard: false, color: "yellow", ...extra });
const calls = { create: [], errors: [], cards: [], closed: 0, refresh: 0 };
let createImpl = async () => {};
let editor = null;
let annotations = [note("n1", { note: "旧想法" }), note("c1", { isCard: true, color: "card", note: "卡片" })];
let ai = undefined;

function Probe() {
  editor = useAnnotationEditor({
    annotations,
    create: (request) => { calls.create.push(request); return createImpl(request); },
    refresh: () => { calls.refresh += 1; },
    reportError: (message) => calls.errors.push(message),
    onCardChange: (change) => calls.cards.push(change),
    onClosed: () => { calls.closed += 1; },
  });
  return React.createElement(AnnotationComposer, { editor, kindLabel: " 测试 ", ai });
}

const host = dom.window.document.createElement("div");
dom.window.document.body.append(host);
const root = createRoot(host);
const render = () => act(async () => { root.render(React.createElement(Probe)); });
await render();
const q = (selector) => host.querySelector(selector);
const button = (text) => [...host.querySelectorAll("button")].find((item) => item.textContent === text);
const type = async (value) => {
  const area = q("textarea");
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
  await act(async () => { setter.call(area, value); area.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
};
const escape = () => act(async () => { dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

console.log("\n标注编辑流程\n");

// ── 新建 ──
await act(async () => { editor.select({ quote: "选中的字" }); });
ok("只有选区时不显示编辑框（工具条归阅读器）", !q('[role="dialog"]'));
await act(async () => { editor.startNote("card"); });
ok("写卡片：显示新建编辑框与引文", q('[aria-label="保存思考卡片"]') && q(".omi-annotation-quote")?.textContent.includes("选中的字"));
await type("我的想法");
ok("输入后草稿算作未保存", editor.draftDirty === true);
await escape();
ok("有草稿时 Esc 先确认，不关闭", Boolean(q(".omi-annotation-confirm")) && Boolean(q('[role="dialog"]')));
await act(async () => { button("继续编辑").click(); });
ok("继续编辑：确认框消失，草稿保留", !q(".omi-annotation-confirm") && q("textarea").value === "我的想法");
await act(async () => { q(".omi-annotation-close").click(); });
ok("× 同样先确认", Boolean(q(".omi-annotation-confirm")));
await act(async () => { button("放弃草稿").click(); });
ok("放弃草稿：全部关闭并清掉选区", !q('[role="dialog"]') && editor.selection === null && calls.closed === 1);

await act(async () => { editor.select({ quote: "第二段" }); });
await act(async () => { editor.startNote("note"); });
await type("随手记");
await act(async () => { button("取消").click(); });
ok("取消直接丢弃草稿，不再确认", !q('[role="dialog"]') && !q(".omi-annotation-confirm") && calls.closed === 2);

// 写入失败：弹层与草稿保留，错误带前缀。
createImpl = async () => { throw new Error("磁盘满了"); };
await act(async () => { editor.select({ quote: "第三段" }); });
await act(async () => { editor.startNote("card"); });
await type("留着");
await act(async () => { button("保存").click(); });
await tick();
ok("保存失败：显示「保存标注失败：原因」", calls.errors.at(-1) === "保存标注失败：磁盘满了");
ok("保存失败：编辑框和草稿都还在", Boolean(q('[aria-label="保存思考卡片"]')) && q("textarea").value === "留着");

// 保存中：按钮和输入框都禁用，第二次保存被忽略。
let release;
createImpl = () => new Promise((resolve) => { release = resolve; });
await act(async () => { button("保存").click(); });
ok("保存中：输入框与按钮禁用", q("textarea").disabled && button("保存中…")?.disabled);
await act(async () => { void editor.saveNew("card", "重复"); });
ok("保存中再保存被忽略", calls.create.length === 2);
await act(async () => { release(); });
await tick();
ok("卡片保存成功：传 isCard 与 card 颜色，通知卡片新增，刷新并关闭",
  calls.create.at(-1).isCard === true && calls.create.at(-1).color === "card" && calls.create.at(-1).note === "留着"
  && calls.cards.at(-1) === "created" && calls.refresh >= 1 && !q('[role="dialog"]'));

createImpl = async () => {};
await act(async () => { editor.select({ quote: "划线" }); });
await act(async () => { void editor.saveNew("underline"); });
await tick();
ok("划线：颜色为 underline，不是卡片", calls.create.at(-1).color === "underline" && calls.create.at(-1).isCard === false);
await act(async () => { editor.select({ quote: "上色" }); });
await act(async () => { void editor.saveNew("note", "", "blue"); });
await tick();
ok("选颜色划线：颜色原样传给阅读器", calls.create.at(-1).color === "blue");

// 选区就是已有标注：改为编辑那一条。
createImpl = async () => ({ edit: annotations[0], place: { at: 1 } });
await act(async () => { editor.select({ quote: "引文n1" }); });
await act(async () => { void editor.saveNew("note"); });
await tick();
ok("选区与已有标注相同：转去编辑那一条", editor.existing?.id === "n1" && editor.existing.place.at === 1 && Boolean(q('[aria-label="编辑 测试 标注"]')));
ok("编辑已有标注：草稿是原来的想法", q("textarea").value === "旧想法" && editor.draftDirty === false);

// ── 编辑已有 ──
await act(async () => { q('[aria-label="改为粉色"]').click(); });
await tick();
ok("改色：只改颜色，编辑框不关", store.updates.at(-1)?.patch.color === "pink" && Boolean(q('[aria-label="编辑 测试 标注"]')));
await type("新想法");
await act(async () => { button("转为思考卡片").click(); });
await tick();
ok("转为卡片：带上草稿，通知 made-card 并关闭", store.updates.at(-1)?.patch.isCard === true && store.updates.at(-1)?.patch.note === "新想法"
  && calls.cards.at(-1) === "made-card" && !q('[role="dialog"]'));

await act(async () => { editor.open(annotations[1], null); });
ok("卡片不显示改色", !q('[aria-label="改为粉色"]') && button("取消卡片"));
store.confirmAnswer = false;
await act(async () => { button("删除").click(); });
await tick();
ok("删除先确认；用户取消则不删", store.confirmTexts.at(-1)?.includes("思考卡片") && store.deletes.length === 0 && Boolean(q('[role="dialog"]')));
store.confirmAnswer = true;
await act(async () => { button("删除").click(); });
await tick();
ok("确认后删除，通知 deleted 并关闭", store.deletes.at(-1) === "c1" && calls.cards.at(-1) === "deleted" && !q('[role="dialog"]'));

// 标注在别处被删：active 变 null，编辑框不显示。
await act(async () => { editor.open(annotations[0], null); });
annotations = annotations.slice(1);
await render();
ok("标注被别处删除后编辑框消失", editor.active === null && !q('[role="dialog"]'));

// AI：草稿未保存时禁用。
annotations = [note("n1", { note: "旧想法" })];
const asked = [];
ai = { ask: () => asked.push("ask"), check: () => asked.push("check") };
await render();
await act(async () => { editor.open(annotations[0], null); });
await act(async () => { button("问这段 · 带出处").click(); });
ok("AI：没有草稿时可以问", asked.at(-1) === "ask");
await type("改了");
ok("AI：有未保存草稿时禁用并提示", button("检查我的理解").disabled && q(".omi-annotation-ai-actions small"));

await act(async () => { root.unmount(); });
finish();
