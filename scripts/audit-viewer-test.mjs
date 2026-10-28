import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import ts from "typescript";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { Simulate } from "react-dom/test-utils";
import { zipSync, strToU8 } from "fflate";

const rootPath = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><body></body>", { url: "http://test/" });
for (const key of ["window", "document", "navigator", "Node", "NodeFilter", "HTMLElement", "Element", "MutationObserver", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const api = { readImage: async () => { throw new Error("not found"); } };
const annotations = { readAnnotations: async () => [], subscribeAnnotations: () => () => {} };
const cache = new Map();
function load(path, overrides = {}) {
  path = resolve(rootPath, path);
  if (cache.has(path)) return cache.get(path);
  const module = { exports: {} };
  const js = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const localRequire = (name) => {
    if (name in overrides) return overrides[name];
    if (name.endsWith(".css")) return {};
    if (name.endsWith("/api") || name === "./api") return { api };
    if (name.endsWith("/annotations")) return annotations;
    if (name.startsWith(".")) {
      const base = resolve(dirname(path), name);
      return load(existsSync(`${base}.ts`) ? `${base}.ts` : `${base}.tsx`);
    }
    return require(name);
  };
  new Function("require", "module", "exports", js)(localRequire, module, module.exports);
  cache.set(path, module.exports);
  return module.exports;
}

const { fflate } = load("src/viewers/fflate-shim.ts");
const zip = zipSync({ "content.json": strToU8('{"title":"ok"}'), "large.bin": new Uint8Array(33 * 1024 * 1024) });
assert.equal(fflate.list(zip).find((entry) => entry.name === "large.bin").size, 33 * 1024 * 1024);
assert.deepEqual(Object.keys(await fflate.unzip(zip, ["content.json"])), ["content.json"]);
await assert.rejects(fflate.unzip(new Uint8Array()), /为空/);
await assert.rejects(fflate.unzip(zip), /上限/);
const forged = zip.slice();
const view = new DataView(forged.buffer);
for (let i = 0; i < forged.length - 28; i++) {
  const signature = view.getUint32(i, true);
  if (signature === 0x04034b50) view.setUint32(i + 22, 1, true);
  if (signature === 0x02014b50) view.setUint32(i + 24, 1, true);
}
await assert.rejects(fflate.unzip(forged), /上限/);
console.log("✓ ZIP list avoids inflation; selected entries only; declared and actual output limits");

const { renderMarkdown } = load("src/lib/markdown.ts");
const { sanitizeMarkdownHtml } = load("src/lib/markdownSanitize.ts");
const { marked } = require("marked");
const markdown = '<p>before</p><video>fallback</video><style>.x{color:red}</style><p>after</p>';
const rendered = await renderMarkdown("/audit.md", markdown);
const display = document.createElement("div"); display.innerHTML = rendered.html;
const indexed = document.createElement("div"); indexed.innerHTML = sanitizeMarkdownHtml(marked.parse(markdown, { gfm: true, breaks: true }));
assert.equal(display.textContent, indexed.textContent);
assert(display.textContent.includes("fallback"));
assert(!display.textContent.includes("color:red"));
const extraction = load("src/lib/documentExtraction.ts");
const sample = Buffer.alloc(350_003, 213);
assert.deepEqual(extraction.decodeBase64(sample.toString("base64")), new Uint8Array(sample));
console.log("✓ Shared Markdown text space and chunked PDF/base64 decoder");

const { AnnotatedMarkdown } = load("src/components/AnnotatedMarkdown.tsx");
const host = document.createElement("div"); document.body.append(host);
const root = (await import("react-dom/client")).createRoot(host);
const text = "\nfirst\r\nsecond\rthird <b>literal</b>";
await act(async () => { root.render(React.createElement(AnnotatedMarkdown, { path: "/audit.txt", html: "", text })); });
assert.equal(host.querySelector(".annotated-markdown").textContent, text);
assert.equal(host.querySelector(".annotated-markdown b"), null);
await act(async () => root.unmount());
console.log("✓ TXT preserves CRLF, leading newline and literal markup");

let disposed = 0;
const three = require("three");
class Renderer {
  constructor() { this.domElement = document.createElement("canvas"); }
  setPixelRatio() {} setSize() {}
  dispose() { disposed++; }
}
globalThis.cancelAnimationFrame = () => {};
api.readBinaryFile = async () => { throw new Error('<b id="injected">untrusted file</b>'); };
const { ModelViewer } = load("src/viewers/ModelViewer.tsx", { three: { ...three, WebGLRenderer: Renderer } });
const modelRoot = (await import("react-dom/client")).createRoot(host);
await act(async () => { modelRoot.render(React.createElement(ModelViewer, { path: "/bad.glb" })); });
assert(host.textContent.includes('<b id="injected">'));
assert.equal(host.querySelector("#injected"), null);
assert.equal(host.querySelector("canvas"), null);
assert.equal(disposed, 1);
await act(async () => modelRoot.unmount());
assert.equal(disposed, 1);
console.log("✓ Model errors are text and release renderer exactly once");

let preferences = null;
let progressContent = null;
const writes = [];
api.readAppData = async (name) => {
  const content = name === "reading-progress.json" ? progressContent : preferences;
  return { exists: content !== null, content };
};
api.writeAppData = async (name, content) => {
  writes.push(name);
  if (name === "reading-progress.json") progressContent = content;
  else preferences = content;
};
api.readTextFile = async () => ({ text: "# Read only\n\nParagraph text.\n\n```js\nconst code = 1;\n```" });
const { DocViewer } = load("src/viewers/DocViewer.tsx");
let readerRoot = (await import("react-dom/client")).createRoot(host);
await act(async () => { readerRoot.render(React.createElement(DocViewer, { path: "/reader.md" })); });
// 阅读设置在 1.6.6 移到了 App 顶部工具栏（与「检查整篇」并列）：面板由 App 渲染，
// 正文只负责消费 App 注入的那份 reader。所以这里不再断言面板 DOM，
// 改为断言「注入的设置真的作用到正文」—— 断的正是这条链路。
assert.equal(host.querySelector('.markdown-reader-toolbar button[aria-label="阅读设置"]'), null,
  "正文区不再自带阅读设置入口");

const readerSettingsProbe = {
  settings: { mdFontSize: 22, mdFontFamily: "kai", mdLineHeight: 1.95 },
  ready: true,
  error: null,
  set: async () => {},
  reset: async () => {},
};
const probeHost = document.createElement("div");
const readerRoot2 = (await import("react-dom/client")).createRoot(probeHost);
await act(async () => { readerRoot2.render(React.createElement(DocViewer, { path: "/reader.md", reader: readerSettingsProbe })); });
await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const probeStyle = probeHost.querySelector(".markdown-reader")?.style;
assert.equal(probeStyle?.getPropertyValue("--reader-font-size"), "22px", "App 注入的字号作用到正文");
assert(probeStyle?.getPropertyValue("--reader-font-family").includes("Kaiti"), "App 注入的字体作用到正文");
await act(async () => { readerRoot2.unmount(); });

assert.equal(probeStyle?.getPropertyValue("--reader-line-height"), "1.95", "App 注入的行距作用到正文");
assert(host.querySelector(".annotated-markdown").textContent.includes("Paragraph text."));
await act(async () => readerRoot.unmount());
// 🔴 DocViewer 现在只是设置的「消费者」：面板与写盘都在 App 侧，
//    它不该再自己动 reader-settings.json。这条断言锁的是这个边界。
assert.deepEqual(writes, [], "DocViewer 自身不写盘：阅读设置统一由 App 侧写入");
console.log("✓ Markdown 阅读页只消费外部注入的阅读设置，不自行写盘");

globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
globalThis.cancelAnimationFrame = (frame) => clearTimeout(frame);
let documentHeight = 2600;
Object.defineProperties(dom.window.HTMLElement.prototype, {
  clientHeight: { configurable: true, get() { return this.classList.contains("markdown-reader") ? 600 : 0; } },
  scrollHeight: { configurable: true, get() { return this.classList.contains("markdown-reader") ? documentHeight : 0; } },
});
const showProgressDocument = async (resume = false, path = "/progress.md") => {
  readerRoot = (await import("react-dom/client")).createRoot(host);
  await act(async () => { readerRoot.render(React.createElement(DocViewer, { path, resume })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
};
const progressBar = () => host.querySelector('[role="progressbar"][aria-label="阅读进度"]');
await showProgressDocument();
assert(progressBar(), "直接打开 Markdown 阅读页就显示进度条");
assert.equal(progressBar().getAttribute("aria-valuenow"), "0");
assert(host.textContent.includes("阅读进度 0%"), "零进度也有可见数字");
let viewport = host.querySelector(".markdown-reader");
await act(async () => { viewport.scrollTop = 1000; viewport.dispatchEvent(new dom.window.Event("scroll")); });
assert.equal(progressBar().getAttribute("aria-valuenow"), "50");
documentHeight = 4600;
await act(async () => window.dispatchEvent(new dom.window.Event("resize")));
assert.equal(progressBar().getAttribute("aria-valuenow"), "25", "重新排版后按当前可滚动距离重算");
documentHeight = 2600;
await act(async () => { viewport.scrollTop = 2000; viewport.dispatchEvent(new dom.window.Event("scroll")); });
assert.equal(progressBar().getAttribute("aria-valuenow"), "100");
await act(async () => { viewport.scrollTop = 1000; viewport.dispatchEvent(new dom.window.Event("scroll")); });
await act(async () => readerRoot.unmount());
assert.equal(JSON.parse(progressContent).records.find((record) => record.path === "/progress.md").progress, .5);
await showProgressDocument(true);
assert.equal(host.querySelector(".markdown-reader").scrollTop, 1000, "继续阅读恢复比例位置");
await act(async () => readerRoot.unmount());
await showProgressDocument(false);
assert.equal(host.querySelector(".markdown-reader").scrollTop, 0, "普通打开仍从顶部开始");
await act(async () => readerRoot.unmount());
assert.equal(JSON.parse(progressContent).records.find((record) => record.path === "/progress.md").progress, .5, "仅打开文件不清除已有记录");
documentHeight = 600;
await showProgressDocument(false, "/short.md");
assert.equal(progressBar().getAttribute("aria-valuetext"), "全文已显示");
await act(async () => readerRoot.unmount());
console.log("✓ Direct Markdown reading shows 0–100% progress, persists position, resumes explicitly and labels short documents");
