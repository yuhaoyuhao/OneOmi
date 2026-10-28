// 图像兼容回归：后端未知尺寸时由 img 自然尺寸补齐，且 HEIC/RAW 解码失败可恢复。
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
const ok = (name, condition, detail = "") => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const nativeRequire = createRequire(import.meta.url);

const state = { openCalls: 0, revealCalls: 0 };
const fakeApi = {
  readImage: async () => ({ path: "/x", dataUri: "data:image/webp;base64,AAAA", width: 0, height: 0 }),
  readHeicPreview: async () => ({ path: "/x", dataUri: "data:image/jpeg;base64,AAAA", width: 0, height: 0 }),
  readRawPreview: async () => ({ dataUri: "data:image/jpeg;base64,AAAA", width: 0, height: 0, bytes: 4 }),
  openExternal: async () => { state.openCalls++; },
  revealInFinder: async () => { state.revealCalls++; },
};

function compile(file, exportName) {
  const sourcePath = join(ROOT, "src/viewers", file);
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
  const stubs = {
    "../lib/api": { api: fakeApi, formatSize: (bytes) => `${bytes} B` },
    react: nativeRequire("react"),
    "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
  };
  const localRequire = (spec) => (spec in stubs ? stubs[spec] : nativeRequire(spec));
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, mod, mod.exports);
  return mod.exports[exportName];
}

const ImageViewer = compile("ImageViewer.tsx", "ImageViewer");
const HeicViewer = compile("ImageViewer.tsx", "HeicViewer");
const RawViewer = compile("RawViewer.tsx", "RawViewer");

const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
async function show(Component, props) {
  await act(async () => { root.render(React.createElement(Component, props)); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
}

function setNaturalSize(image, width, height) {
  Object.defineProperty(image, "naturalWidth", { configurable: true, value: width });
  Object.defineProperty(image, "naturalHeight", { configurable: true, value: height });
}

console.log("\n图片尺寸与失败态\n");

await show(ImageViewer, { path: "/img/unknown-size.webp" });
let image = host.querySelector("img");
ok("后端返回 0×0 时仍先显示图片", Boolean(image), host.innerHTML.slice(0, 120));
const oneToOne = [...host.querySelectorAll("button")].find((button) => button.textContent === "1:1");
await act(async () => { oneToOne?.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
image = host.querySelector("img");
ok("未知尺寸点击 1:1 不会写入 0px 或移除图片", Boolean(image) && image.style.width !== "0px" && image.style.height !== "0px", image?.outerHTML ?? "missing img");

setNaturalSize(image, 320, 180);
await act(async () => {
  image.dispatchEvent(new dom.window.Event("load"));
  await Promise.resolve();
});
image = host.querySelector("img");
ok("onLoad 用 naturalWidth/Height 补齐尺寸", host.textContent.includes("320 × 180"), host.textContent.slice(-80));
ok("补齐尺寸后 1:1 使用真实像素", image?.style.width === "320px" && image?.style.height === "180px", image?.getAttribute("style") ?? "");

await show(HeicViewer, { path: "/img/photo.heic" });
image = host.querySelector("img");
await act(async () => {
  image?.dispatchEvent(new dom.window.Event("error"));
  await new Promise((resolve) => setTimeout(resolve, 10));
});
ok("HEIC 图片解码失败显示说明", host.textContent.includes("HEIC 解码失败"), host.textContent.slice(0, 100));
ok("HEIC 失败态提供外部打开与访达入口", host.textContent.includes("用系统默认程序打开") && host.textContent.includes("在访达中显示"));

await show(RawViewer, { path: "/img/camera.cr3" });
image = host.querySelector("img");
await act(async () => {
  image?.dispatchEvent(new dom.window.Event("error"));
  await new Promise((resolve) => setTimeout(resolve, 10));
});
ok("RAW 图片解码失败显示说明", host.textContent.includes("RAW 解码失败"), host.textContent.slice(0, 100));
ok("RAW 失败态提供外部打开入口", host.textContent.includes("用系统默认程序打开"));

await act(async () => { root.unmount(); });
if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
