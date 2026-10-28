import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import React, { act } from "react";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const dom = new JSDOM("<body></body>", { url: "http://oneomi.test/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const requests = [];
const cancels = [];
const api = {
  prepareOffice: (path, id) => new Promise((resolve, reject) => requests.push({ path, id, resolve, reject })),
  cancelOffice: async id => { cancels.push(id); },
  openExternal: async () => {},
};
const module = { exports: {} };
const source = readFileSync(new URL("../src/viewers/OfficeViewer.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
new Function("require", "module", "exports", compiled)(name => {
  if (name === "../lib/api") return { api };
  if (name === "./PdfViewer") return { PdfViewer: ({ path, sourcePath }) => React.createElement("div", { "data-original": path, "data-pdf": sourcePath }) };
  if (name === "./PagedTableViewer") return { PagedTableViewer: ({ path, formulaPath }) => React.createElement("div", { "data-table": path, "data-formulas": formulaPath }) };
  return require(name);
}, module, module.exports);
const { OfficeViewer } = module.exports;
const host = document.createElement("div"); document.body.append(host);
const root = (await import("react-dom/client")).createRoot(host);
const onPageCount = () => {};
async function show(path) { await act(async () => { root.render(React.createElement(OfficeViewer, { path, page: 1, onPageCount })); }); }
async function click(label) {
  const button = [...host.querySelectorAll("button")].find(item => item.textContent === label);
  assert(button, label); await act(async () => { button.click(); });
}
function preview(path) {
  return { sourcePath: path, pdfPath: "/private/cache/preview.pdf", engine: "LibreOffice", cached: false, worksheets: [
    { name: "收入", valuesPath: "/cache/a.csv", formulasPath: "/cache/a-formulas.csv" },
    { name: "汇总", valuesPath: "/cache/b.csv", formulasPath: "/cache/b-formulas.csv" },
  ] };
}
await show("/original/book.xls");
assert(host.textContent.includes("正在准备"));
await act(async () => { requests.at(-1).resolve(preview("/original/book.xls")); });
assert.equal(host.querySelector("[data-pdf]").dataset.original, "/original/book.xls");
assert.equal(host.querySelector("[data-pdf]").dataset.pdf, "/private/cache/preview.pdf");
await click("全部数据与公式");
assert.equal(host.querySelector("[data-table]").dataset.table, "/cache/a.csv");
await click("汇总");
assert.equal(host.querySelector("[data-table]").dataset.formulas, "/cache/b-formulas.csv");
await click("排版与图表");
assert(host.querySelector("[data-pdf]"));
console.log("✓ Office uses original identity, rendered PDF, all sheets and formula data paths");

await show("/original/old.doc");
const old = requests.at(-1);
await show("/original/new.ppt");
assert(cancels.includes(old.id));
await act(async () => { old.resolve(preview("/original/old.doc")); });
assert(!host.querySelector("[data-pdf]"));
await act(async () => { requests.at(-1).reject(new Error("引擎转换失败")); });
assert(host.querySelector('[role="alert"]').textContent.includes("引擎转换失败"));
await click("重试");
await act(async () => { requests.at(-1).resolve({ ...preview("/original/new.ppt"), worksheets: [] }); });
assert.equal(host.querySelector("[data-pdf]").dataset.original, "/original/new.ppt");
const last = requests.at(-1);
await act(() => root.unmount());
assert(cancels.includes(last.id));
console.log("✓ Office cancels obsolete work, rejects stale completion, retries failures and releases on unmount");
