// src/viewers/DocViewer.tsx 回归：CSV/TSV 解析与截断、PPTX 图片预算、JSON 格式化、
// DOCX 错误态，以及既有文档查看行为。组件真的挂载到 jsdom，api 用假实现。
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

const state = { text: "", failRead: null, binary: "", doc: null, media: [], bySlide: undefined, html: "", mammothFail: null };
const fakeApi = {
  readTextFile: async (path) => {
    if (state.failRead) throw new Error(state.failRead);
    return { path, size: state.text.length, lines: state.text.split("\n").length, text: state.text };
  },
  readBinaryFile: async (path) => ({ path, size: state.binary.length, base64: Buffer.from(state.binary, "binary").toString("base64") }),
  probeFile: async (path) => ({ path, name: path.split("/").pop(), ext: "csv", mime: "text/csv", size: state.text.length, mtime: 0, kind: "csv" }),
  extractDocument: async () => state.doc,
  extractDocumentMedia: async () => (state.bySlide === undefined ? { media: state.media } : { media: state.media, bySlide: state.bySlide }),
  readPptxFontPack: async () => ({ installed: false, fonts: [] }),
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
    mammoth: {
      convertToHtml: async () => {
        if (state.mammothFail) throw new Error(state.mammothFail);
        return { value: "<p>版式文本</p>" };
      },
    },
    react: nativeRequire("react"),
    "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
  });
}

const FALLBACK_SETTINGS = { marker: "fallback" };
let lastStyledSettings = null;
const { DocViewer, buildSheetGrid, injectPreviewGuard, parseCsv, parseCsvPreview, formatJsonPreview } = compileDocViewer();
const { OUTLINE_SCROLL_PADDING } = outlineModule;

const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);

async function show(path, { text, failRead = null, page = 1, props = {} } = {}) {
  state.text = text ?? "";
  state.failRead = failRead;
  await act(async () => { root.render(React.createElement(DocViewer, { path, page, ...props })); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

const table = () => host.querySelector("table.grid");
const headerCells = () => [...(table()?.querySelectorAll("tr")[0]?.querySelectorAll("th,td") ?? [])].map((n) => n.textContent);
const rowCount = () => table()?.querySelectorAll("tr").length ?? 0;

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

console.log("\nDocViewer 表格解析\n");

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

/* ── 1. .tsv 里含逗号（千分位数字）也必须按制表符切 ── */
await show("/data/sales.tsv", {
  text: "日期\t金额\t备注\n2026-01-02\t1,234\t还行\n2026-01-03\t5,678\t备注,带逗号\n",
});
ok(".tsv 含千分位逗号仍按制表符切", headerCells().join("|") === "日期|金额|备注", headerCells().join("|"));
ok(".tsv 每行 3 列不被逗号打乱", rowCount() === 3 && table().querySelectorAll("tr")[1].children.length === 3, `${rowCount()} rows`);
ok(".tsv 引号内/外的逗号都留在单元格里", table().querySelectorAll("tr")[2].children[1].textContent === "5,678" && table().querySelectorAll("tr")[2].children[2].textContent === "备注,带逗号");

/* ── 2. .csv 里带引号的逗号按 RFC4180 解析 ── */
await show("/data/quoted.csv", {
  text: 'name,note,city\n"张三","喜欢 A, B 和 C",北京\n"李四","说 ""引号""",上海\n',
});
ok(".csv 引号内逗号不切列", headerCells().join("|") === "name|note|city", headerCells().join("|"));
ok(".csv 引号内字段完整", table().querySelectorAll("tr")[1].children[1].textContent === "喜欢 A, B 和 C");
ok(".csv 转义双引号还原", table().querySelectorAll("tr")[2].children[1].textContent === '说 "引号"');

/* ── 3. .csv 内容探测：制表符更多时按制表符 ── */
await show("/data/tabbed.csv", { text: "a\tb\tc\n1\t2\t3\n" });
ok(".csv 里制表符占优时按制表符切", headerCells().join("|") === "a|b|c", headerCells().join("|"));

/* ── 3a. CSV 行边界与预算：CR-only / CRLF / LF、引号内换行、精确上限 ── */
{
  const mixed = parseCsvPreview('a,b\rc,"line1\rline2"\r\nx,y\nz,w', ",");
  ok("CSV 同时支持 CR-only、CRLF、LF 行尾", mixed.totalRows === 4 && mixed.rows.length === 4, `${mixed.totalRows} rows`);
  ok("CSV 引号内 CR 换行不切新行", mixed.rows[1][1] === "line1\rline2", JSON.stringify(mixed.rows[1]));

  const exactlyRows = Array.from({ length: 5000 }, (_, i) => `r${i},v`).join("\r\n") + "\r\n";
  const exact = parseCsvPreview(exactlyRows, ",", 5000, 256);
  ok("CSV 恰好 5000 行不报截断", exact.totalRows === 5000 && exact.truncatedRows === false, `${exact.totalRows}`);

  const overRows = parseCsvPreview(`${exactlyRows}r5000,v\n`, ",", 5000, 256);
  ok("CSV 超过 5000 行只显示预算内行并提示截断", overRows.rows.length === 5000 && overRows.totalRows === 5001 && overRows.truncatedRows === true, `${overRows.rows.length}/${overRows.totalRows}`);

  const wide = parseCsvPreview(Array.from({ length: 257 }, (_, i) => `c${i}`).join(","), ",", 5000, 256);
  ok("CSV 超过 256 列只显示预算内列并提示截断", wide.rows[0].length === 256 && wide.totalCols === 257 && wide.truncatedCols === true, `${wide.rows[0].length}/${wide.totalCols}`);
}

await show("/data/rows-5000.csv", {
  text: Array.from({ length: 5000 }, (_, i) => `r${i},v`).join("\n") + "\n",
});
ok("CSV 界面对恰好 5000 行不显示截断提示", !host.textContent.includes("预览已截断"), host.textContent.slice(-80));
await show("/data/rows-5001.csv", {
  text: Array.from({ length: 5001 }, (_, i) => `r${i},v`).join("\n") + "\n",
});
ok("CSV 界面对第 5001 行显示截断提示", host.textContent.includes("预览已截断") && host.textContent.includes("5,000") && host.textContent.includes("5,001"), host.textContent.slice(-120));

/* ── 4. 读取失败要有错误态，不能永远转圈（VW-09） ── */
await show("/data/big.csv", { text: "", failRead: "文本文件超过 64MB 上限（80 MB）" });
ok("CSV 读取失败显示错误而不是转圈", host.textContent.includes("表格读取失败") && host.textContent.includes("64MB"), host.textContent.slice(0, 60));
ok("CSV 读取失败后不再有 spinner", !host.querySelector(".spin"));

/* ── 5. XLSX grid 上限（VW-11） ── */
{
  const anomalous = { "!ref": "A1:XFD1048576" };
  const started = Date.now();
  const grid = buildSheetGrid(anomalous);
  const elapsed = Date.now() - started;
  ok("异常 dimension 的 grid 行数被封顶", grid.rows.length === 5000, `rows=${grid.rows.length}`);
  ok("异常 dimension 的 grid 列数被封顶", grid.rows[0].length === 256, `cols=${grid.rows[0].length}`);
  ok("异常的 !ref 不再让建表跑爆（1.7e10 次循环 → 1.3e6 次）", elapsed < 3000, `${elapsed}ms`);
  ok("标记出两处截断", grid.truncatedRows === true && grid.truncatedCols === true);
  ok("报告原始行列数", grid.totalRows === 1048576 && grid.totalCols === 16384, `${grid.totalRows}x${grid.totalCols}`);
}
{
  const small = { "!ref": "B2:D4", B2: { v: "r2c2" }, D4: { v: 7 } };
  const grid = buildSheetGrid(small);
  ok("小表按 !ref 原样铺开", grid.rows.length === 3 && grid.rows[0].length === 3 && grid.rows[0][0] === "r2c2" && grid.rows[2][2] === 7, JSON.stringify(grid.rows));
  ok("小表不报截断", grid.truncatedRows === false && grid.truncatedCols === false);
  ok("无 !ref 的工作表视为空", buildSheetGrid({}).empty === true);
}

/* ── 6. PPTX：每页只显示这一页自己的图（VW-15） ── */
{
  const deck = {
    pageCount: 3,
    pages: [{ page: 1, text: ["第一页"] }, { page: 2, text: ["第二页"] }, { page: 3, text: ["第三页"] }],
  };
  const img = (name) => ({ name, mime: "image/png", dataUri: `data:image/png;base64,${name}` });
  state.doc = deck;
  state.media = [img("logo"), img("chart"), img("photo")];

  // 6a. 后端没给按页关联 → 一张都不画，并说明原因
  state.bySlide = undefined;
  await show("/deck/a.pptx", { page: 2 });
  ok("没有按页关联时 PPTX 不展示任何图片", host.querySelectorAll("img").length === 0, `${host.querySelectorAll("img").length} imgs`);
  ok("并说清楚为什么没图", host.textContent.includes("暂不支持按幻灯片关联"), host.textContent.slice(0, 80));

  // 6b. 后端给了 bySlide → 每页只显示自己引用的图
  state.bySlide = [["logo"], ["logo", "chart"], ["photo"]];
  await show("/deck/b.pptx", { page: 1 });
  const names = () => [...host.querySelectorAll("img")].map((n) => (n.getAttribute("src") ?? "").replace("data:image/png;base64,", ""));
  ok("第 1 页只显示第 1 页引用的图", names().join(",") === "logo", names().join(","));
  await show("/deck/b.pptx", { page: 2 });
  ok("第 2 页只显示第 2 页引用的图（不再所有页都同一批）", names().join(",") === "logo,chart", names().join(","));
  await show("/deck/b.pptx", { page: 3 });
  ok("第 3 页只显示第 3 页引用的图", names().join(",") === "photo", names().join(","));

  // 6c. 页对象自带 media（另一种后端契约）→ 直接用
  state.doc = { pageCount: 1, pages: [{ page: 1, text: ["第一页"], media: [img("inline1")] }] };
  state.bySlide = undefined;
  await show("/deck/c.pptx", { page: 1 });
  ok("页对象自带 media 时直接渲染", names().join(",") === "inline1", names().join(","));

  // 6d. 超过旧的 6 张上限时，预算内图片不能静默丢失；同时提醒这里只提取了内容。
  const many = Array.from({ length: 8 }, (_, i) => img(`inline${i + 1}`));
  state.doc = { pageCount: 1, pages: [{ page: 1, text: ["图片页"], media: many }] };
  await show("/deck/many-inline.pptx", { page: 1 });
  ok("PPTX 页内超过 6 张图片仍全部显示", names().length === 8 && names().at(-1) === "inline8", names().join(","));
  ok("PPTX 简短说明版式未保留", host.textContent.includes("原始版式未保留"), host.textContent.slice(0, 100));

  // 6e. 旧的整包媒体 + 按页关联契约也不能被每页 6 张的前端切片吞图。
  state.doc = deck;
  state.media = many;
  state.bySlide = [many.map((item) => item.name), [], []];
  await show("/deck/many-linked.pptx", { page: 1 });
  ok("PPTX 按页关联时显示所有预算内图片", names().length === 8 && names().at(-1) === "inline8", names().join(","));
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

{
  // 解析途中封顶，不能先建完整张表再 slice。
  const csv = Array.from({ length: 100 }, (_, i) => `r${i},c${i}`).join("\n");
  const capped = parseCsv(csv, ",", 3, 2);
  ok("CSV 解析时按行封顶", capped.length === 3, `rows=${capped.length}`);
  ok("CSV 解析时按列封顶", capped.every((row) => row.length <= 2), JSON.stringify(capped[0]));
}

const single = buildSheetGrid({ "!ref": "A1", A1: { v: "only cell" } });
ok("单格工作表不是空表", single.rows.length === 1 && single.rows[0][0] === "only cell");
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

// DOCX 后端段落提取失败时必须明确报错，不能渲染空 fallback 假装成功。
state.mammothFail = null;
fakeApi.extractDocument = async () => { throw new Error("DOCX 元数据提取失败"); };
await show("/docs/no-meta.docx", { text: "" });
ok("DOCX 无 meta 时显示明确提取错误", host.textContent.includes("DOCX 文本提取失败") && host.textContent.includes("DOCX 元数据提取失败"), host.textContent.slice(0, 140));
ok("DOCX 无 meta 时不显示空纯文字 fallback", !host.textContent.includes("下面是纯文字抽取结果"), host.textContent.slice(0, 140));
fakeApi.extractDocument = async () => state.doc;
const styleCount = document.head.querySelectorAll("style").length;
fakeApi.readPptxFontPack = async () => ({ installed: true, fonts: [{ family: "Audit", dataUri: "data:font/ttf;base64,AA==", weight: 400, style: "normal" }] });
state.doc = { pages: [{ page: 1, text: ["font test"] }], pageCount: 1 };
await show("/deck/fonts-1.pptx");
ok("PPTX字体只加当前视图样式", document.head.querySelectorAll("style").length === styleCount + 1);
await show("/deck/fonts-2.pptx");
ok("切换PPTX清理旧字体样式", document.head.querySelectorAll("style").length === styleCount + 1);
let forbiddenReads = 0;
fakeApi.extractDocument = async () => { throw new Error("Office 解压内容超过上限"); };
fakeApi.readBinaryFile = async () => { forbiddenReads++; throw new Error("不应继续解析"); };
await show("/docs/oversized.docx");
ok("DOCX超限后不绕过native保护继续解包", forbiddenReads === 0 && host.textContent.includes("超过上限"));
await show("/docs/oversized.xlsx");
ok("XLSX超限后不继续JS解包", forbiddenReads === 0 && host.textContent.includes("超过上限"));
await act(async () => { root.unmount(); });
ok("卸载PPTX清理字体样式", document.head.querySelectorAll("style").length === styleCount);
if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
