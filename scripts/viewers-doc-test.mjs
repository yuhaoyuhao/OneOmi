// src/viewers/DocViewer.tsx 回归：Markdown 查找与大纲、HTML 预览拦截、JSON 格式化。
// 组件真的挂载到 jsdom，api 用假实现。
// docx、pptx、xlsx 走 OfficeViewer，csv、tsv 走 PagedTableViewer，各有自己的测试。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { JSDOM } from "jsdom";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const nativeRequire = createRequire(import.meta.url);

const state = { text: "", failRead: null, html: "" };
const fakeApi = {
  readTextFile: async (path) => {
    if (state.failRead) throw new Error(state.failRead);
    return { path, size: state.text.length, lines: state.text.split("\n").length, text: state.text };
  },
  readHtmlInlined: async () => ({ html: state.html, inlined: 0, skipped: 0, bytes: state.html.length }),
};

/** 渲染出来的 HTML：图片用例依赖那张固定的小图，标题则照原文里的 '#' 行生成，
 *  这样同一份夹具既能测图片，也能测阅读大纲。 */
function stubMarkdownHtml(text) {
  const headings = String(text ?? "").split("\n")
    .filter((line) => /^#{1,6}\s+\S/.test(line))
    .map((line) => {
      const match = line.match(/^(#{1,6})\s+(.*)$/);
      return `<h${match[1].length}>${match[2].trim()}</h${match[1].length}>`;
    })
    .join("");
  return `${headings}<p><img src="data:image/png;base64,dGVzdA==" alt="测试图片"></p>`;
}

function compileModule(relativePath, stubs) {
  const sourcePath = join(ROOT, relativePath);
  const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (spec) => (spec in stubs ? stubs[spec] : nativeRequire(spec));
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, mod, mod.exports);
  return mod.exports;
}

// 大纲侧栏挂的是**真实组件**，不替身：它自己扫 DOM、自己节流滚动，
// 替身会把「扫不到标题」「点了不跳」这类回归全放过去。
const outlineModule = compileModule("src/components/MarkdownOutline.tsx", {
  react: nativeRequire("react"),
  "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
});

function compileDocViewer() {
  return compileModule("src/viewers/DocViewer.tsx", {
    "../lib/api": { api: fakeApi },
    "dompurify": { default: { sanitize: (html) => html } },
    "../lib/markdownSanitize": { sanitizeMarkdownHtml: (html) => html },
    "../lib/markdown": { renderMarkdown: async (_path, text) => ({ html: stubMarkdownHtml(text), images: 1, missing: [], skipped: [] }) },
    "../components/AnnotatedMarkdown": { AnnotatedMarkdown: ({ html }) => React.createElement("div", { dangerouslySetInnerHTML: { __html: html } }) },
    "../components/ImageLightbox": { ImageLightbox: ({ src, alt, onClose }) => React.createElement("div", { role: "dialog", "data-src": src, "data-alt": alt, onClick: onClose }) },
    "../components/ReaderSettingsPanel": { ReaderSettingsPanel: () => null },
    "../components/MarkdownOutline": outlineModule,
    "../lib/readerSettings": {
      useReaderSettings: () => ({ settings: FALLBACK_SETTINGS, ready: true, error: null }),
      settingsToCss: (settings) => { lastStyledSettings = settings; return {}; },
    },
    "../lib/readingProgress": { useReadingProgress: () => ({ records: [], ready: true, error: null, record: () => {}, flush: () => {} }), fileNameOf: (path) => path.split("/").pop() },
    "./markdown-reader.css": {},
    "../lib/readingAiTypes": {},
    react: nativeRequire("react"),
    "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
  });
}

const FALLBACK_SETTINGS = { marker: "fallback" };
let lastStyledSettings = null;
const { DocViewer, injectPreviewGuard, formatJsonPreview } = compileDocViewer();
const { OUTLINE_SCROLL_PADDING } = outlineModule;

const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);

async function show(path, { text, failRead = null, props = {} } = {}) {
  state.text = text ?? "";
  state.failRead = failRead;
  await act(async () => { root.render(React.createElement(DocViewer, { path, ...props })); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

await show("/data/image.md", { text: "![测试图片](image.png)" });
const markdownImage = host.querySelector(".markdown-reader img");
ok("Markdown 阅读态显示本地图片", markdownImage?.getAttribute("alt") === "测试图片");
await act(async () => { markdownImage?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
ok("Markdown 阅读态点击图片打开灯箱", host.querySelector('[role="dialog"]')?.getAttribute("data-alt") === "测试图片");
await act(async () => { host.querySelector('[role="dialog"]')?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
ok("关闭图片灯箱后返回阅读页", host.querySelector('[role="dialog"]') === null && host.querySelector(".markdown-reader img") !== null);

console.log("\nMarkdown 文内查找\n");

{
  await show("/data/find.md", { text: "# 一级\n\n## 正文一\n\n## 正文二\n" });
  const findEntry = () => [...host.querySelectorAll(".markdown-reader-toolbar button")].find((button) => button.textContent === "查找");
  ok("Markdown 阅读态有查找入口", Boolean(findEntry()));
  await act(async () => { findEntry()?.click(); });
  const input = host.querySelector('input[aria-label="在 Markdown 正文中查找"]');
  ok("查找栏默认聚焦输入框", input !== null && dom.window.document.activeElement === input);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, "正文");
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  ok("查找显示命中总数", host.querySelector(".markdown-findbar-count")?.textContent?.includes("1 / 2"),
    host.querySelector(".markdown-findbar-count")?.textContent);
  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  ok("回车切到下一处命中", host.querySelector(".markdown-findbar-count")?.textContent?.includes("2 / 2"),
    host.querySelector(".markdown-findbar-count")?.textContent);
  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  ok("Esc 关闭查找栏", host.querySelector(".markdown-findbar") === null);
}

{
  await show("/data/fold.md", { text: "## İİ needle\n" });
  const findEntry = () => [...host.querySelectorAll(".markdown-reader-toolbar button")].find((button) => button.textContent === "查找");
  await act(async () => { findEntry()?.click(); });
  const input = host.querySelector('input[aria-label="在 Markdown 正文中查找"]');
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, "needle");
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  ok("İ 等变长小写不再让命中偏移错位", host.querySelector(".markdown-findbar-count")?.textContent?.includes("1 / 1"),
    host.querySelector(".markdown-findbar-count")?.textContent);
  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
}

console.log("\nMarkdown 阅读大纲\n");

/* ── 8. 大纲侧栏：入口、目录、跳转、滚动高亮、重建 ── */
{
  const DOC = "# 一级\n\n正文\n\n## 二级 A\n\n## 二级 B\n\n### 三级\n";
  await show("/data/toc.md", { text: DOC });
  const entry = () => [...host.querySelectorAll(".markdown-reader-toolbar button")].find((button) => button.textContent === "大纲");
  const panel = () => host.querySelector(".markdown-outline");
  const outlineItems = () => [...(panel()?.querySelectorAll(".markdown-outline-item") ?? [])];
  const current = () => outlineItems().find((node) => node.getAttribute("aria-current") === "location")?.textContent;
  // jsdom 不做排版，rect 全是 0；这里按「正文标题在视口里的位置」手工喂坐标
  const rect = (top) => () => ({ top, left: 0, right: 600, bottom: top + 20, width: 600, height: 20 });
  const viewport = host.querySelector(".viewer-wrap.markdown-reader");
  const heads = [...host.querySelectorAll(".markdown-reader h1,.markdown-reader h2,.markdown-reader h3")];
  viewport.getBoundingClientRect = rect(0);
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 4000 });
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 });
  [(-400), (900), (1600), (2400)].forEach((top, i) => { heads[i].getBoundingClientRect = rect(top); });

  ok("有标题时工具栏出现大纲入口", Boolean(entry()));
  ok("入口声明 aria-expanded / aria-controls", entry()?.getAttribute("aria-expanded") === "false" && entry()?.getAttribute("aria-controls") === panel()?.id, `${entry()?.getAttribute("aria-expanded")}/${entry()?.getAttribute("aria-controls")}`);
  ok("默认收起，不占用正文宽度", panel()?.hasAttribute("hidden") === true);

  await act(async () => { entry().click(); });
  ok("展开后列出 h1–h6 标题", outlineItems().map((n) => n.textContent).join("|") === "一级|二级 A|二级 B|三级", outlineItems().map((n) => n.textContent).join("|"));
  ok("条目都是可聚焦的 button", outlineItems().every((n) => n.tagName === "BUTTON"));
  ok("入口的 aria-expanded 跟随展开", entry().getAttribute("aria-expanded") === "true" && !panel().hasAttribute("hidden"));

  // 8a. 点击跳转：位移按「标题 rect − 容器 rect」算，并留出顶部余量
  viewport.scrollTop = 100;
  heads[1].getBoundingClientRect = rect(300);
  await act(async () => { outlineItems()[1].click(); });
  ok("点击条目滚动到对应标题", viewport.scrollTop === 100 + 300 - OUTLINE_SCROLL_PADDING, `scrollTop=${viewport.scrollTop}`);
  ok("点击后该条目立刻成为当前章节", current() === "二级 A", current());

  // 8b. 滚动高亮：节流后按「越过基准线的最后一个标题」判定
  heads[0].getBoundingClientRect = rect(-120);
  heads[1].getBoundingClientRect = rect(40);
  await act(async () => { viewport.dispatchEvent(new dom.window.Event("scroll")); await new Promise((r) => setTimeout(r, 200)); });
  ok("滚到二级 A 时高亮二级 A", current() === "二级 A", current());
  heads[1].getBoundingClientRect = rect(-500);
  heads[2].getBoundingClientRect = rect(30);
  await act(async () => { viewport.dispatchEvent(new dom.window.Event("scroll")); await new Promise((r) => setTimeout(r, 200)); });
  ok("继续滚动时高亮跟着走", current() === "二级 B", current());

  // 8c. 收起
  await act(async () => { panel().querySelector(".tool-btn").click(); });
  ok("面板里的「收起」能把侧栏收回去", panel().hasAttribute("hidden") && entry().getAttribute("aria-expanded") === "false");

  // 8d. 换文件：大纲跟着重建，不留着上一篇的条目
  await show("/data/toc-2.md", { text: "## 只有一节\n" });
  await act(async () => { entry()?.click(); });
  ok("换文件后大纲重建", outlineItems().map((n) => n.textContent).join("|") === "只有一节", outlineItems().map((n) => n.textContent).join("|"));

  // 8e. 没有标题的文档：既没有入口也没有空壳面板
  await show("/data/plain.md", { text: "只有一段文字。\n" });
  ok("没有标题时不显示大纲入口", entry() === undefined);
  ok("没有标题时不显示空壳面板", host.querySelector(".markdown-outline") === null);
}

console.log("\nDocViewer 阅读设置、HTML 预览与数据文件\n");

/* ── 0. 阅读设置由外部（工具栏）传入，正文用的是同一份 ──
   字号面板搬到工具栏后，App 持有的 reader 要能驱动这里的渲染；
   不传时则回落到组件自持的一份，保证 DocViewer 单独使用不受影响。 */
{
  const toolbarReader = { settings: { marker: "toolbar" }, ready: true, error: null };
  await show("/data/read.md", { text: "# 正文", props: { reader: toolbarReader } });
  ok("正文使用外部传入的阅读设置", lastStyledSettings === toolbarReader.settings, JSON.stringify(lastStyledSettings));

  await show("/data/read.md", { text: "# 正文" });
  ok("不传 reader 时回落到自持的一份", lastStyledSettings === FALLBACK_SETTINGS, JSON.stringify(lastStyledSettings));

  await show("/data/read.md", { text: "# 正文", props: { reader: toolbarReader } });
  ok("阅读区不再自带阅读设置入口", host.querySelector(".markdown-reader-toolbar [aria-label='阅读设置']") === null);
}

/* ── 7. HTML 预览：导航必须被拦（VW-14） ── */
{
  const guarded = injectPreviewGuard('<!doctype html><html><head><meta charset="utf-8"><title>x</title></head><body><a href="https://evil.example/">go</a></body></html>');
  ok("拦截片段插在 charset 之后、正文之前", guarded.indexOf("Content-Security-Policy") > guarded.indexOf("<meta charset") && guarded.indexOf("Content-Security-Policy") < guarded.indexOf("<body"), guarded.slice(0, 120));
  ok("CSP 带 form-action（真正拦得住表单的那条）", /form-action 'none'/.test(guarded));
  ok("注入捕获阶段的 click / submit 拦截", guarded.includes('addEventListener("click",stop,true)') && guarded.includes('addEventListener("submit"'));
  ok("片段型 HTML 直接前置注入", injectPreviewGuard("<p>只有片段</p>").indexOf("Content-Security-Policy") < 20);
  const commented = injectPreviewGuard('<!doctype html><!--<meta charset="utf-8">--><html><head><meta charset="utf-8"></head><body></body></html>');
  ok("注释里的 charset 不会把 guard 吞进注释",
    commented.indexOf("Content-Security-Policy") > commented.indexOf("-->") && commented.indexOf("Content-Security-Policy") > commented.indexOf("<head>"));
  const headInComment = injectPreviewGuard('<!doctype html><html><!-- <head> --><head><meta charset="utf-8"><title>x</title></head><body></body></html>');
  ok("注释里的 <head> 不会把 guard 吞进注释",
    headInComment.indexOf("Content-Security-Policy") > headInComment.indexOf("-->") && headInComment.indexOf("Content-Security-Policy") < headInComment.indexOf("<body>"),
    headInComment.slice(0, 160));
  const headerOnly = injectPreviewGuard("<header>导航</header><p>正文</p>");
  ok("<header> 不会被当成 <head> 注入锚点", headerOnly.indexOf("Content-Security-Policy") < headerOnly.indexOf("<header>"), headerOnly.slice(0, 80));

  // 容器层兜底：frame 导航离开 blob 后必须被装回去并提示
  state.html = '<!doctype html><html><body><a href="https://evil.example/">go</a></body></html>';
  await show("/page/trap.html", { text: "" });
  const frame = host.querySelector("iframe");
  ok("HTML 预览确实渲染了 iframe", Boolean(frame));
  ok("HTML 预览不允许弹窗逃逸", !String(frame.getAttribute("sandbox") ?? "").includes("allow-popups"), frame.getAttribute("sandbox"));
  const previewSrc = frame.getAttribute("src");
  ok("预览 src 是本地 blob（不是远程站）", String(previewSrc).startsWith("blob:"), previewSrc);
  await act(async () => {
    frame.src = "https://evil.example/";           // 模拟页面被导航到远程站
    frame.dispatchEvent(new dom.window.Event("load"));
    await Promise.resolve();
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  ok("导航离开后 iframe 被装回原预览", frame.getAttribute("src") === previewSrc, frame.getAttribute("src"));
  ok("并提示已拦截跳转", host.textContent.includes("已拦截页面里的跳转") && host.textContent.includes("evil.example"), host.textContent.slice(0, 120));
}

await show("/data/roundtrip.json", { text: '{"x":1}' });
await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "格式化").click());
ok("格式化确实改变显示", host.querySelector(".code-view").textContent.includes("\n"));
await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "原文").click());
ok("原文按钮恢复原字节文本", host.querySelector(".code-view").textContent === '{"x":1}');

const multilineJson = '{\n  "items": [\n    1,\n    2\n  ],\n  "ok": true\n}';
ok("多行 JSON 对象/数组可整体格式化", formatJsonPreview(multilineJson, "json")?.includes('"items": [\n    1') === true);
ok("多行 JSON 顶层数组可整体格式化", formatJsonPreview("[\n  1,\n  2\n]", "JSON") === "[\n  1,\n  2\n]");
await show("/data/multiline.json", { text: multilineJson });
ok("多行 JSON 界面显示格式化入口", Boolean([...host.querySelectorAll("button")].find((button) => button.textContent === "格式化")));
await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "格式化").click());
ok("多行 JSON 格式化后保留嵌套数组", host.querySelector(".code-view").textContent.includes('"items": [') && host.querySelector(".code-view").textContent.includes("\n    1"));

const jsonl = '{"id":1}\r\n{"id":2,"tags":["a","b"]}\r\n';
const jsonlPretty = formatJsonPreview(jsonl, "ndjson");
ok("JSONL/NDJSON 按行解析而非整体解析", jsonlPretty?.includes('"id": 1') === true && jsonlPretty?.includes('"id": 2') === true);
await show("/data/events.jsonl", { text: jsonl });
ok("JSONL 界面提供逐行格式化", Boolean([...host.querySelectorAll("button")].find((button) => button.textContent === "格式化")));

await act(async () => { root.unmount(); });
if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
