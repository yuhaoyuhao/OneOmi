// MediaViewer（VW-05）/ BinaryViewer（VW-06）的错误态回归：
// 核心是「读取失败不许永久转圈」。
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

const state = {
  binary: null,     // null = read_binary_file 抛错
  size: 1024,
};
const fakeApi = {
  readBinaryFile: async () => {
    if (state.binary === null) throw new Error("二进制文件超过 192MB 上限");
    return { path: "/x", size: state.binary.length, base64: Buffer.from(state.binary, "binary").toString("base64") };
  },
  probeFile: async (path) => ({ path, name: path.split("/").pop(), ext: "", mime: "", size: state.size, mtime: 0, kind: "binary" }),
  openExternal: async () => {},
  revealInFinder: async () => {},
  formatSize: (n) => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MB` : `${n} B`),
};

function compile(file, exportName) {
  const sourcePath = join(ROOT, "src/viewers", file);
  const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const mod = { exports: {} };
  const stubs = {
    "../lib/api": { api: fakeApi, formatSize: fakeApi.formatSize },
    "../lib/documentExtraction": { decodeBase64: (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)) },
    "./fflate-shim": { fflate: {} },
    react: nativeRequire("react"),
    "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
  };
  const localRequire = (spec) => (spec in stubs ? stubs[spec] : nativeRequire(spec));
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, mod, mod.exports);
  return mod.exports[exportName];
}

const MediaViewer = compile("ImageViewer.tsx", "MediaViewer");
const BinaryViewer = compile("MiscViewers.tsx", "BinaryViewer");

const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
async function show(Component, props) {
  await act(async () => { root.render(React.createElement(Component, props)); });
  for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

console.log("\n查看器错误态\n");

/* ── VW-05 MediaViewer：readBinaryFile 被 192MB 上限 reject ── */
state.binary = null;
state.size = 300 * 1024 * 1024;
await show(MediaViewer, { path: "/movies/big.mov" });
ok("MediaViewer 超限时显示错误而不是永久转圈", host.textContent.includes("视频打不开") && host.textContent.includes("192MB"), host.textContent.slice(0, 70));
ok("错误态里带上了文件名与大小", host.textContent.includes("big.mov") && host.textContent.includes("300 MB"), host.textContent.slice(0, 120));
ok("给了可走的下一步（系统程序 / 访达）", host.textContent.includes("用系统默认程序打开") && host.textContent.includes("在访达中显示"));
ok("错误态不再显示 spinner", !host.querySelector(".spin"));

state.binary = "hello";
await show(MediaViewer, { path: "/clips/ok.mp4" });
ok("正常读取时仍然出播放器", Boolean(host.querySelector("video")), host.innerHTML.slice(0, 80));

// .mkv 现在归 video；但 WKWebView 未必有解码器 —— 失败必须说清楚，不能留黑屏播放器
await show(MediaViewer, { path: "/clips/ok.mkv" });
const mkv = host.querySelector("video");
ok(".mkv 能进视频查看器（不再落 hex dump）", Boolean(mkv), host.innerHTML.slice(0, 80));
await act(async () => {
  mkv?.dispatchEvent(new dom.window.Event("error"));
  await new Promise((r) => setTimeout(r, 10));
});
ok("解码失败时给出说明而不是黑屏播放器", host.textContent.includes("放不出来"), host.textContent.slice(0, 80));
ok("解码失败时给系统播放器入口", host.textContent.includes("用系统默认程序打开"), host.textContent.slice(0, 120));

/* ── VW-06 BinaryViewer ── */
state.binary = null;
state.size = 250 * 1024 * 1024;
await show(BinaryViewer, { path: "/blobs/huge.bin" });
ok("BinaryViewer 超限时显示错误而不是永久转圈", host.textContent.includes("读不了这个文件"), host.textContent.slice(0, 60));
ok("错误态里有大小与上限", host.textContent.includes("250 MB") && host.textContent.includes("192 MB"), host.textContent.slice(0, 140));

// 超上限时不应该再去拉整份 base64
let binaryCalls = 0;
const origRead = fakeApi.readBinaryFile;
fakeApi.readBinaryFile = async (...args) => { binaryCalls++; return origRead(...args); };
state.size = 250 * 1024 * 1024;
await show(BinaryViewer, { path: "/blobs/huge.bin" });
ok("按元信息判大小后不再发起注定失败的整读", binaryCalls === 0, `readBinaryFile calls=${binaryCalls}`);
fakeApi.readBinaryFile = origRead;

// 正常读：只要文件头（大小必须跟着降下来，否则会走超限分支）
state.binary = "\x89PNG\r\n\x1a\n" + "A".repeat(4096);
state.size = state.binary.length;
await show(BinaryViewer, { path: "/blobs/small.bin" });
const dump = host.querySelector("pre.code-view")?.textContent ?? "";
ok("BinaryViewer 十六进制转储只有文件头（256 字节 = 16 行）", dump.split("\n").length === 16, `${dump.split("\n").length} lines`);
ok("转储里能看到 PNG 签名 89 50 4e 47", dump.includes("89 50 4e 47"), dump.split("\n")[0]);

await act(async () => { root.unmount(); });
if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
