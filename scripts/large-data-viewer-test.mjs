// 大表格/大文本 Viewer 回归：只挂载当前页，验证分页契约、导航、搜索范围
// 与文件切换竞态。Rust 的真实稀疏大文件回归在 src-tauri/src/tabular.rs。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { JSDOM } from "jsdom";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const nativeRequire = createRequire(import.meta.url);
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node", "HTMLInputElement", "Event", "KeyboardEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let pass = 0;
let fail = 0;
function ok(name, condition, detail = "") {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const state = {
  calls: [],
  handler: async () => {
    throw new Error("测试没有提供 invoke 响应");
  },
};
const coreStub = {
  invoke: (command, args) => {
    state.calls.push({ command, args });
    return state.handler(command, args);
  },
};

function compile(relativePath) {
  const sourcePath = join(ROOT, relativePath);
  const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (specifier) => {
    if (specifier === "@tauri-apps/api/core") return coreStub;
    return nativeRequire(specifier);
  };
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, mod, mod.exports);
  return mod.exports;
}

const { PagedTableViewer } = compile("src/viewers/PagedTableViewer.tsx");
const { LargeTextViewer } = compile("src/viewers/LargeTextViewer.tsx");
const { createRoot } = await import("react-dom/client");
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = createRoot(host);

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function button(label) {
  return [...host.querySelectorAll("button")].find((item) => item.textContent === label) ?? null;
}

function formButton(label) {
  return [...host.querySelectorAll("form button")].find((item) => item.textContent === label) ?? null;
}

function setInput(input, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

function tableResponse(path, startRow = 0, startCol = 0, fingerprint = path, firstCell = `raw,${path}`) {
  return {
    rows: [[firstCell, "line\nvalue"], [String(startRow + 2), String(startCol + 2)]],
    startRow,
    totalRows: 450,
    totalCols: 80,
    startCol,
    rowCount: 2,
    delimiter: ",",
    fingerprint,
  };
}

console.log("\nPagedTableViewer\n");
state.handler = async (command, args) => {
  if (command === "table_page") return tableResponse(args.path, args.startRow, args.startCol);
  throw new Error(`未处理的命令：${command}`);
};
state.calls.length = 0;
await act(async () => { root.render(React.createElement(PagedTableViewer, { path: "/data/values.csv", formulaPath: "/data/formulas.csv" })); });
await settle();
ok("初始请求使用 200 行 × 40 列窗口", state.calls[0]?.command === "table_page"
  && state.calls[0].args.rowCount === 200 && state.calls[0].args.colCount === 40);
ok("只渲染当前页的两行", host.querySelectorAll("tbody tr").length === 2, String(host.querySelectorAll("tbody tr").length));
ok("总行列数来自分页响应", host.textContent?.includes("450 行 × 80 列") === true);
ok("单元格保留可复制原始换行与逗号", host.querySelector("tbody td")?.textContent === "raw,/data/values.csv"
  && [...host.querySelectorAll("tbody td")].some((cell) => cell.textContent === "line\nvalue"));

await act(async () => { button("下一页")?.click(); });
await settle();
ok("下一页按页大小请求下一段行", state.calls.at(-1)?.args.startRow === 200);
await act(async () => { button("后列页")?.click(); });
await settle();
ok("后列页只移动列窗口", state.calls.at(-1)?.args.startCol === 40 && state.calls.at(-1)?.args.startRow === 200);

await act(async () => { button("公式")?.click(); });
await settle();
ok("公式切换使用独立公式文件路径", state.calls.at(-1)?.args.path === "/data/formulas.csv");

await act(async () => { button("值")?.click(); });
await settle();
let tableVersion = "v1";
state.handler = async (command, args) => {
  if (command === "table_page") {
    const nextFingerprint = `${args.path}:${tableVersion}`;
    const nextCell = tableVersion === "v2" ? `new-${args.path}` : `raw,${args.path}`;
    return tableResponse(args.path, args.startRow, args.startCol, nextFingerprint, nextCell);
  }
  if (command === "table_search") {
    return {
      hits: [{ row: 350, column: 75, excerpt: "中文目标 · 引用换行" }],
      truncated: false,
      fingerprint: `${args.path}:${tableVersion}`,
    };
  }
  throw new Error(`未处理的命令：${command}`);
};
tableVersion = "v2";
await act(async () => { button("刷新")?.click(); });
await settle();
ok("刷新绕过当前页缓存并显示新版本", host.querySelector("tbody td")?.textContent === "new-/data/values.csv");
await act(async () => { button("下一页")?.click(); });
await settle();
await act(async () => { button("上一页")?.click(); });
await settle();
await act(async () => { button("上一页")?.click(); });
await settle();
ok("fingerprint 变化后旧页缓存已清空", state.calls.at(-1)?.command === "table_page"
  && state.calls.at(-1).args.startRow === 0
  && host.querySelector("tbody td")?.textContent === "new-/data/values.csv",
  JSON.stringify(state.calls.at(-1)));

const tableSearchInput = host.querySelector('input[aria-label="搜索当前工作表"]');
if (tableSearchInput) {
  await act(async () => { setInput(tableSearchInput, "中文目标"); });
  await act(async () => { formButton("搜索")?.click(); });
  await settle();
}
ok("表格搜索扫描当前工作表并显示命中", state.calls.some((call) => call.command === "table_search"
  && call.args.path === "/data/values.csv" && call.args.query === "中文目标")
  && host.textContent?.includes("第 351 行 · 第 76 列") === true
  && host.textContent?.includes("引用换行") === true);
const tableHit = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("第 351 行"));
ok("表格搜索结果按钮已渲染", Boolean(tableHit), tableHit?.outerHTML ?? "缺少按钮");
await act(async () => { tableHit?.click(); });
await settle();
ok("表格搜索命中可定位行列页", host.textContent?.includes("251–252 / 450 行") === true
  && host.querySelector("tbody td")?.textContent === "new-/data/values.csv");

await act(async () => { button("公式")?.click(); });
await settle();
const formulaSearchInput = host.querySelector('input[aria-label="搜索当前工作表"]');
if (formulaSearchInput) {
  await act(async () => { setInput(formulaSearchInput, "公式匹配"); });
  await act(async () => { formButton("搜索")?.click(); });
  await settle();
}
ok("公式模式搜索使用公式文件路径", state.calls.some((call) => call.command === "table_search"
  && call.args.path === "/data/formulas.csv" && call.args.query === "公式匹配"));

console.log("\n搜索异步文件切换隔离\n");
const tableSearchDeferred = new Map();
state.handler = (command, args) => {
  if (command === "table_page") return Promise.resolve(tableResponse(args.path, args.startRow, args.startCol));
  if (command === "table_search") {
    let resolve;
    const promise = new Promise((nextResolve) => { resolve = nextResolve; });
    tableSearchDeferred.set(args.path, { resolve });
    return promise;
  }
  return Promise.reject(new Error(`未处理的命令：${command}`));
};
await act(async () => { root.render(React.createElement(PagedTableViewer, { path: "/data/search-a.csv" })); });
await settle();
const searchAInput = host.querySelector('input[aria-label="搜索当前工作表"]');
if (searchAInput) {
  await act(async () => { setInput(searchAInput, "A"); });
  await act(async () => { formButton("搜索")?.click(); });
}
await act(async () => { root.render(React.createElement(PagedTableViewer, { path: "/data/search-b.csv" })); });
await settle();
const searchBInput = host.querySelector('input[aria-label="搜索当前工作表"]');
if (searchBInput) {
  await act(async () => { setInput(searchBInput, "B"); });
  await act(async () => { formButton("搜索")?.click(); });
}
tableSearchDeferred.get("/data/search-b.csv")?.resolve({
  hits: [{ row: 2, column: 1, excerpt: "B 命中" }], truncated: false, fingerprint: "/data/search-b.csv",
});
await settle();
tableSearchDeferred.get("/data/search-a.csv")?.resolve({
  hits: [{ row: 1, column: 1, excerpt: "A 命中" }], truncated: false, fingerprint: "/data/search-a.csv",
});
await settle();
ok("旧文件搜索响应不会串入新文件", host.textContent?.includes("B 命中") === true
  && host.textContent?.includes("A 命中") === false);

console.log("\n异步文件切换隔离\n");
const tableDeferred = new Map();
state.handler = (command, args) => {
  if (command !== "table_page") return Promise.reject(new Error(`未处理的命令：${command}`));
  let resolve;
  const promise = new Promise((nextResolve) => { resolve = nextResolve; });
  tableDeferred.set(args.path, { resolve });
  return promise;
};
await act(async () => { root.render(React.createElement(PagedTableViewer, { path: "/data/slow-a.csv" })); });
await act(async () => { root.render(React.createElement(PagedTableViewer, { path: "/data/fast-b.csv" })); });
tableDeferred.get("/data/fast-b.csv")?.resolve(tableResponse("/data/fast-b.csv"));
await settle();
tableDeferred.get("/data/slow-a.csv")?.resolve(tableResponse("/data/slow-a.csv"));
await settle();
ok("旧文件慢响应不会覆盖新文件", host.textContent?.includes("/data/fast-b.csv") === true
  && host.textContent?.includes("/data/slow-a.csv") === false);

console.log("\nLargeTextViewer\n");
state.calls.length = 0;
let textVersion = "a";
state.handler = async (command, args) => {
  if (command !== "text_page") throw new Error(`未处理的命令：${command}`);
  if (args.offset === 0) return { text: textVersion === "a" ? "a😀" : "B 版本文本", nextOffset: 5, eof: false, size: 700000, encoding: "UTF-8", fingerprint: `${args.path}:${textVersion}` };
  return { text: textVersion === "a" ? "下一页文本" : "B 下一页文本", nextOffset: 700000, eof: true, size: 700000, encoding: "UTF-8", fingerprint: `${args.path}:${textVersion}` };
};
await act(async () => { root.render(React.createElement(LargeTextViewer, { path: "/data/large.txt" })); });
await settle();
ok("文本页请求 256 KiB 上限", state.calls[0]?.command === "text_page" && state.calls[0].args.maxBytes === 256 * 1024);
ok("显示编码与文件大小提示", host.textContent?.includes("UTF-8") === true && host.textContent?.includes("文件大小") === true);
const searchInput = host.querySelector('input[aria-label="当前页搜索"]');
if (searchInput) {
  await act(async () => { setInput(searchInput, "😀"); });
}
ok("搜索明确限制在当前页", host.textContent?.includes("当前页 1 个匹配") === true
  && host.textContent?.includes("不会扫描全文") === true);
ok("搜索命中渲染为高亮并标记当前项", host.querySelectorAll("pre.code-view mark").length === 1
  && host.querySelector("pre.code-view mark[data-current]")?.textContent === "😀");
await act(async () => { button("下一页")?.click(); });
await settle();
ok("下一页使用后端 nextOffset", state.calls.at(-1)?.args.offset === 5);
await act(async () => { button("上一页")?.click(); });
await settle();
textVersion = "b";
await act(async () => { button("刷新")?.click(); });
await settle();
ok("文本刷新绕过当前页缓存并显示新版本", host.textContent?.includes("B 版本文本") === true);
await act(async () => { button("下一页")?.click(); });
await settle();
ok("文本 fingerprint 变化后不会混用旧页", host.textContent?.includes("B 下一页文本") === true
  && state.calls.at(-1)?.args.offset === 5);

console.log("\nLargeTextViewer 搜索高亮与变长折叠\n");
state.handler = async (command, args) => {
  if (command !== "text_page") throw new Error(`未处理的命令：${command}`);
  return { text: "İİ needle 和 needle", nextOffset: 20, eof: true, size: 20, encoding: "UTF-8", fingerprint: `${args.path}:fold` };
};
const markScrolls = [];
dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { markScrolls.push(this); };
await act(async () => { root.render(React.createElement(LargeTextViewer, { path: "/data/fold.txt" })); });
await settle();
const foldInput = host.querySelector('input[aria-label="当前页搜索"]');
await act(async () => { setInput(foldInput, "needle"); });
const marks = () => [...host.querySelectorAll("pre.code-view mark")];
ok("İ 之后的命中仍按原文偏移高亮", marks().length === 2 && marks().every((node) => node.textContent === "needle"),
  marks().map((node) => node.textContent).join(","));
ok("当前命中带 data-current 并滚入视野", host.querySelector("pre.code-view mark[data-current]") === marks()[0] && markScrolls.length > 0);
await act(async () => { button("下一个")?.click(); });
ok("下一个把 data-current 移到第二处并滚动", host.querySelector("pre.code-view mark[data-current]") === marks()[1]
  && markScrolls.at(-1) === marks()[1]);
delete dom.window.HTMLElement.prototype.scrollIntoView;

console.log("\n文本 Viewer 异步切换\n");
const textDeferred = new Map();
state.handler = (command, args) => {
  if (command !== "text_page") return Promise.reject(new Error(`未处理的命令：${command}`));
  let resolve;
  const promise = new Promise((nextResolve) => { resolve = nextResolve; });
  textDeferred.set(args.path, { resolve });
  return promise;
};
await act(async () => { root.render(React.createElement(LargeTextViewer, { path: "/data/text-a.txt" })); });
await act(async () => { root.render(React.createElement(LargeTextViewer, { path: "/data/text-b.txt" })); });
textDeferred.get("/data/text-b.txt")?.resolve({ text: "B 文件", nextOffset: 1, eof: true, size: 1, encoding: "UTF-8", fingerprint: "b" });
await settle();
textDeferred.get("/data/text-a.txt")?.resolve({ text: "A 文件", nextOffset: 1, eof: true, size: 1, encoding: "UTF-8", fingerprint: "a" });
await settle();
ok("文本旧文件慢响应不会覆盖新文件", host.textContent?.includes("B 文件") === true && host.textContent?.includes("A 文件") === false);

await act(async () => { root.unmount(); });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
