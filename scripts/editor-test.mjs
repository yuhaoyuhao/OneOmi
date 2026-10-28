// TextEditor 行为回归：用 jsdom 挂真实组件，API/dialog 仅替换 Tauri 边界。
//
// 这些用例专门钉住三条容易被「看起来合理」的实现破坏的行为：
// 1. 读取失败不能把空字符串保存回原文件；
// 2. 保存进行中切换文件，旧保存完成后不能抢占新文件；
// 3. 保存进行中继续输入，旧快照可以落盘，但新输入必须留在编辑器里。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { JSDOM } from "jsdom";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(ROOT, "src/components/TextEditor.tsx");
let pass = 0;
let fail = 0;

const ok = (name, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://oneomi.test/",
});
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Node", "Event", "KeyboardEvent"]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: dom.window[key],
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);

const state = {
  files: new Map(),
  readErrors: new Set(),
  saveCalls: [],
  saveGate: null,
  nextSavePath: "/tmp/oneomi-test.md",
  confirmResult: true,
  renderError: null,
};

const api = {
  readTextFile: async (path) => {
    if (state.readErrors.has(path)) throw new Error("模拟读取失败");
    const text = state.files.get(path) ?? "";
    return { path, size: text.length, lines: text ? text.split(/\r?\n/).length : 0, text };
  },
  saveTextFile: (path, content, expectedOriginal, createNew) => {
    const call = { path, content, expectedOriginal, createNew };
    state.saveCalls.push(call);
    if (state.saveGate) return state.saveGate.promise;
    return Promise.resolve({
      path,
      bytes: content.length,
      fingerprint: "test",
      snapshot: null,
    });
  },
};

const dialog = {
  save: async () => state.nextSavePath,
  confirm: async () => state.confirmResult,
};

const markdown = {
  renderMarkdown: async (_path, text) => {
    if (state.renderError) throw state.renderError;
    return { html: `<p>${text}</p>`, images: 0, missing: [], bytes: 0 };
  },
};

// 仅将 TSX 编译到内存。CSS、Tauri API 和 Markdown 渲染器都在边界处替换，
// 所以测试仍然执行 TextEditor 本身的 React 状态与事件逻辑。
let source = readFileSync(sourcePath, "utf8");
source = source.replace(/import\s+["']\.\/editor\.css["'];?\s*/g, "");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  },
  fileName: sourcePath,
}).outputText;

const nativeRequire = createRequire(import.meta.url);
const localModule = { exports: {} };
// 阅读设置与阅读进度不是这三个用例关心的对象（它们只钉保存/读取行为），
// 所以按固定默认值打桩：真实模块会走 api.readAppData/writeAppData，
// 那是另一层测试该覆盖的，这里换成确定值反而更稳。
const readerSettingsStub = {
  FONT_SIZE_MIN: 12,
  FONT_SIZE_MAX: 28,
  FONT_SIZE_STEP: 1,
  LINE_HEIGHT_MIN: 1.2,
  LINE_HEIGHT_MAX: 2.2,
  LINE_HEIGHT_STEP: 0.1,
  READER_FONTS: [{ id: "system", label: "系统默认", category: "系统", stack: "sans-serif" }],
  settingsToCss: () => ({}),
  useReaderSettings: () => ({
    settings: { mdFontSize: 16, mdFontFamily: "system", mdLineHeight: 1.75 },
    ready: true,
    error: null,
    set: () => {},
    reset: () => {},
  }),
};
const readingProgressStub = {
  PROGRESS_MIN: 0.02,
  // TextEditor 现在直接复用这里的扩展名集合与文件名工具，
  // 少导一个就会在 .has() 上炸掉，所以桩要跟真实模块保持同样形状。
  MARKDOWN_EXTENSIONS: new Set(["md", "markdown", "mdown", "mkdn", "mdx"]),
  fileNameOf: (path) => path.split(/[\\/]/).pop() || path,
  isMarkdownPath: (path) => true,
  isPdfPath: () => false,
  kindOfExtension: () => "markdown",
  useReadingProgress: () => ({
    records: [],
    ready: true,
    error: null,
    record: () => {},
    flush: () => {},
    remove: () => {},
    clear: () => {},
  }),
};
const lightboxStub = { ImageLightbox: () => null };
const localRequire = (specifier) => {
  if (specifier === "../lib/api") return { api };
  if (specifier === "../lib/markdown") return markdown;
  if (specifier === "../lib/externalLinks") return { LINK_STATUS_EVENT: "oneomi-link-status" };
  if (specifier === "../lib/readerSettings") return readerSettingsStub;
  if (specifier === "../lib/readingProgress") return readingProgressStub;
  if (specifier === "./ImageLightbox") return lightboxStub;
  // Shared reader controls are exercised through the real Markdown viewer in audit-viewer-test.
  if (specifier === "./ReaderSettingsPanel") return { ReaderSettingsPanel: () => null };
  if (specifier === "@tauri-apps/plugin-dialog") return dialog;
  if (specifier === "react") return nativeRequire("react");
  if (specifier === "react/jsx-runtime") return nativeRequire("react/jsx-runtime");
  return nativeRequire(specifier);
};
const factory = vm.runInThisContext(
  `(function(require, module, exports) {\n${compiled}\n})`,
  { filename: sourcePath },
);
factory(localRequire, localModule, localModule.exports);
const TextEditor = localModule.exports.default;

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((okResolve, okReject) => {
    resolve = okResolve;
    reject = okReject;
  });
  return { promise, resolve, reject };
};

const textarea = (host) => host.querySelector("textarea");
const saveButton = (host) => [...host.querySelectorAll("button")]
  .find((button) => button.textContent?.includes("保存"));

async function setText(host, value) {
  await act(async () => {
    const input = textarea(host);
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
  });
}

const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
let savedPaths = [];
let dirtyEvents = [];
let savingEvents = [];

const callbacks = {
  onSaved: (path) => savedPaths.push(path),
  onDirtyChange: (dirty) => dirtyEvents.push(dirty),
  onSavingChange: (saving) => savingEvents.push(saving),
};

async function render(path) {
  await act(async () => {
    root.render(React.createElement(TextEditor, { path, ...callbacks }));
    await tick();
  });
}

async function clickSave() {
  await act(async () => {
    saveButton(host)?.click();
    await tick();
  });
}

console.log("\nTextEditor 行为回归\n");

// 1. 读取失败只显示错误，不允许把空文本保存回磁盘。
state.readErrors.add("/broken.md");
await render("/broken.md");
ok("读取失败显示错误", host.textContent.includes("打开失败"));
ok("读取失败时保存按钮禁用", saveButton(host)?.disabled === true);
await clickSave();
ok("读取失败不会调用保存命令", state.saveCalls.length === 0);

// 2. 保存进行中即使收到导航，旧保存完成也不能触发 onSaved 抢占新文件。
state.readErrors.clear();
state.files.set("/a.md", "A");
state.files.set("/b.md", "B");
state.saveCalls.length = 0;
savedPaths = [];
state.saveGate = deferred();
await render("/a.md");
await setText(host, "A edited");
await clickSave();
ok("保存开始通知父级", savingEvents.at(-1) === true);
await render("/b.md");
ok("导航后显示新文件", textarea(host)?.value === "B");
state.saveGate.resolve({ path: "/a.md", bytes: 8, fingerprint: "test", snapshot: null });
await act(async () => { await tick(); });
ok("旧保存完成不抢占新文件", savedPaths.length === 0 && textarea(host)?.value === "B");
ok("保存结束通知父级", savingEvents.at(-1) === false);
state.saveGate = null;

// 3. 保存期间继续输入：落盘使用开始时快照，最新输入仍留在 textarea 且保持 dirty。
state.files.set("/a.md", "A");
state.saveCalls.length = 0;
savedPaths = [];
dirtyEvents = [];
await render("/a.md");
await setText(host, "A edited");
state.saveGate = deferred();
await clickSave();
await setText(host, "A edited newer");
state.saveGate.resolve({ path: "/a.md", bytes: 8, fingerprint: "test", snapshot: null });
await act(async () => { await tick(); });
ok("保存使用开始时文本快照", state.saveCalls.at(-1)?.content === "A edited");
ok("保存期间新输入不丢失", textarea(host)?.value === "A edited newer");
ok("保存后仍标记未保存新输入", dirtyEvents.at(-1) === true);
state.saveGate = null;

// 4. 新文档保存走 create-new，并在界面明确提示 UTF-8。
state.saveCalls.length = 0;
savedPaths = [];
state.nextSavePath = "/tmp/new.md";
await render(null);
await setText(host, "你好");
await clickSave();
await act(async () => { await tick(); });
ok("新文档保存为 UTF-8", host.textContent.includes("UTF-8"));
ok("新文档使用 create-new", state.saveCalls.at(-1)?.createNew === true && state.saveCalls.at(-1)?.expectedOriginal === null);
ok("新文档保存后通知父级", savedPaths.at(-1) === "/tmp/new.md");

// 5. 预览异常作为文本节点渲染，异常字符串里的 HTML 不能变成 DOM。
state.renderError = new Error('<img src=x onerror="pwn">');
const previewButton = [...host.querySelectorAll("button")]
  .find((button) => button.textContent?.includes("预览"));
await act(async () => {
  previewButton?.click();
  await tick();
});
ok("预览错误可见", host.textContent.includes("预览失败"));
ok("预览错误不会注入 HTML", host.querySelector(".editor-preview-error")?.textContent.includes("<img") && !host.querySelector(".editor-preview-error img"));

await act(async () => { root.unmount(); await tick(); });
console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
