import assert from "node:assert/strict";
import vm from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { installDom, loadTs, nativeRequire, readSource } from "./lib/harness.mjs";

const dom = installDom({ html: "<div id='root'></div>", url: "http://oneomi.test", globals: ["Event", "localStorage"] });
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
const { createRoot } = await import("react-dom/client");
const { Simulate } = await import("react-dom/test-utils");
const annotation = (id, path, note) => ({ id, path, note, quote: `摘录 ${id}`, start: 0, end: 5, createdAt: 1, updatedAt: 1, isCard: true });
let items = [annotation("a", "/a.md", "原来的想法"), annotation("b", "/b.md", "其他文件笔记")];
let changed;
let savedArgs;
let sourceId;
let managedPath;
let dirty;
let closed = 0;
let confirmed = false;
let confirmOptions;
const clone = value => structuredClone(value);
const annotations = {
  readAnnotations: async () => clone(items),
  subscribeAnnotations: fn => { changed = fn; return () => {}; },
  updateAnnotation: async (id, patch, expected) => {
    savedArgs = [id, patch, expected];
    const item = items.find(item => item.id === id);
    if (item.note !== expected) throw new Error("笔记已变化");
    Object.assign(item, patch); changed(); return clone(item);
  },
};
const chatAttachments = loadTs("src/lib/chatAttachments.ts", {}, { resolve: () => ({}) });
const source = readSource("src/components/ReaderNotes.tsx").replace(/^import "\.\/reader-notes.css";$/m, "");
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
const module = { exports: {} };
vm.runInNewContext(`(function(require,module,exports){${output}\n})`, { localStorage, console, setTimeout, clearTimeout })(specifier => {
  if (specifier === "../lib/annotations") return annotations;
  if (specifier === "../lib/checkRevisions") return { readCheckRevisions: async () => [{ id: "revision", source: { path: "/a.md" }, text: "修订后的理解" }], subscribeCheckRevisions: () => () => {} };
  if (specifier === "@tauri-apps/plugin-dialog") return { confirm: async (_message, options) => { confirmOptions = options; return confirmed; } };
  if (specifier === "../lib/chatAttachments") return chatAttachments;
  return nativeRequire(specifier);
}, module, module.exports);
const { ReaderNotes } = module.exports;
const root = createRoot(document.getElementById("root"));
const props = { path: "/a.md", onClose: () => { closed++; }, onManage: path => { managedPath = path; }, onOpenSource: async item => { sourceId = item.id; return true; }, onOpenReadingSource: async () => true, onDraftChange: value => { dirty = value; }, onBusyChange: () => {} };
const button = label => [...document.querySelectorAll("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label);
const click = async label => { const element = button(label); assert.ok(element, `button ${label}`); await act(async () => element.click()); };
const type = async text => { const element = document.querySelector("textarea"); await act(async () => Simulate.change(element, { target: { value: text } })); };

await act(async () => root.render(React.createElement(ReaderNotes, props)));
assert.match(document.body.textContent, /原来的想法/);
assert.match(document.body.textContent, /修订后的理解/);
assert.doesNotMatch(document.body.textContent, /其他文件笔记/);
await click("管理全部笔记");
assert.equal(managedPath, "/a.md", "管理全部笔记应把当前文档路径交给主页面");
await act(async () => document.querySelector(".reader-notes-quote").click());
assert.equal(sourceId, "a");
await click("编辑想法");
await type("新的想法");
assert.equal(dirty, true);
await click("关闭文档笔记");
assert.equal(closed, 0, "取消关闭应保留草稿");
assert.equal(document.querySelector("textarea").value, "新的想法");
assert.equal(confirmOptions?.okLabel, "放弃修改");
assert.equal(confirmOptions?.cancelLabel, "继续编辑");
await click("保存笔记");
assert.equal(savedArgs[2], "原来的想法", "保存必须携带原值以拒绝覆盖并发修改");
assert.equal(items[0].note, "新的想法");
assert.equal(dirty, false);
assert.equal(localStorage.getItem("oneomi.reader-note-draft.a"), null);
await click("编辑想法");
await type("保留我的草稿");
items[0].note = "其他面板的新内容";
await click("保存笔记");
assert.match(document.querySelector("[role='alert']").textContent, /已被其他操作修改/);
assert.equal(document.querySelector("textarea").value, "保留我的草稿");
assert.equal(items[0].note, "其他面板的新内容");
await act(async () => root.unmount());
const nextRoot = createRoot(document.getElementById("root"));
await act(async () => nextRoot.render(React.createElement(ReaderNotes, props)));
await click("编辑想法");
assert.equal(document.querySelector("textarea").value, "保留我的草稿", "重挂载后恢复未保存草稿");
confirmed = true;
await click("关闭文档笔记");
assert.equal(closed, 1);
await act(async () => nextRoot.unmount());

// E7：笔记可以拖到 Agent 对话，也可以点「加到对话」。
const attached = [];
const attachRoot = createRoot(document.getElementById("root"));
localStorage.removeItem("oneomi.reader-note-draft.a");
await act(async () => attachRoot.render(React.createElement(ReaderNotes, { ...props, onAttachToChat: attachment => attached.push(attachment) })));
await click("加到对话");
assert.equal(attached.length, 1);
assert.equal(attached[0].kind, "note");
assert.equal(attached[0].id, "a");
const article = document.querySelector(".reader-notes-list article");
assert.equal(article.getAttribute("draggable"), "true", "笔记条目可拖动");
const dragData = {};
const dataTransfer = { effectAllowed: "", setData: (type, value) => { dragData[type] = value; } };
await act(async () => Simulate.dragStart(article, { dataTransfer }));
assert.equal(JSON.parse(dragData[chatAttachments.ATTACHMENT_MIME]).id, "a", "拖动时写入附件数据");
await act(async () => attachRoot.unmount());
console.log("Reader notes: filtering, source navigation, save, conflict, close guard, draft recovery and chat attachment passed");
