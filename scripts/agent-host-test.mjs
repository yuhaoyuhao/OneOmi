// agentHost 行为测试：令牌、window 钩子校验、请求分发、转换流水线。
// 模块从真实 TypeScript 源码加载，api / glb 用内存替身，不依赖 Tauri。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const dom = new JSDOM("<!doctype html><html><body></body></html>");
globalThis.window = dom.window;

const written = [];
const debugLog = [];
let extractResult = { kind: "text", text: "你好" };
let convertCadResult = { gltf: "/cache/a.gltf", bin: "/cache/a.bin" };
const files = {
  "/cache/a.gltf": Buffer.from(JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "a.bin", byteLength: 4 }] })).toString("base64"),
  "/cache/a.bin": Buffer.from([1, 2, 3, 4]).toString("base64"),
};
let pdfExtraction = { document: { status: { kind: "ready" }, pages: [{ renderedText: "第一页正文" }, { renderedText: "" }, { renderedText: "第三页正文" }] } };
const extractCalls = [];
const fakeExtraction = { extractDocument: async (path) => { extractCalls.push(path); if (pdfExtraction instanceof Error) throw pdfExtraction; return pdfExtraction; } };
const fakeApi = {
  writeOutput: async (path, base64Data) => { written.push({ path, base64Data }); return { path, bytes: base64Data.length }; },
  writeDebugLog: async (line) => { debugLog.push(line); },
  extractViewText: async () => extractResult,
  convertCad: async () => convertCadResult,
  readBinaryFile: async (path) => ({ path, size: 0, base64: files[path] }),
};

function compileModule(sourcePath, requireMap) {
  const source = readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const localModule = { exports: {} };
  const localRequire = (specifier) => requireMap[specifier] ?? nativeRequire(specifier);
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
}

const glbModule = compileModule(join(ROOT, "src/lib/glb.ts"), {});
const loadHost = () => compileModule(join(ROOT, "src/lib/agentHost.ts"), { "./api": { api: fakeApi }, "./glb": glbModule, "./documentExtraction": fakeExtraction });

console.log("\nagentHost\n");

// ── 令牌 ──
const hostA = loadHost();
const token = hostA.agentToken();
ok("模块加载时令牌已存在并挂在 window 上", !!token && window.__oneomiToken === token);
const hostB = loadHost();
ok("再次加载复用已有令牌，不会重建", hostB.agentToken() === token,
  "令牌随重新加载变化会让 agentChannel 之前缓存的值全部失效");

// ── 钩子：令牌校验 ──
const calls = { open: [], goto: [] };
let openResult = true;
const dispose = hostA.installAgentHost({
  open: async (path) => { calls.open.push(path); if (openResult === "throw") throw new Error("boom"); return openResult; },
  goto: (page) => calls.goto.push(page),
});
ok("三个钩子都已挂上", typeof window.__oneomiOpen === "function" && typeof window.__oneomiGoto === "function" && typeof window.__oneomiAppRequest === "function");

await window.__oneomiOpen("/a.md", "wrong").then(() => ok("错令牌的 open 被拒", false), (e) => ok("错令牌的 open 被拒", /令牌/.test(String(e))));
ok("错令牌时回调没被调用", calls.open.length === 0);
const gotoHook = window.__oneomiGoto;
ok("goto 无令牌被拒", typeof gotoHook === "function"
  && (() => { try { gotoHook(3); return false; } catch { return true; } })()
  && calls.goto.length === 0);
await window.__oneomiAppRequest({ op: "goto", page: 2 }, undefined).then(() => ok("appRequest 无令牌被拒", false), () => ok("appRequest 无令牌被拒", true));

ok("open 带令牌转给回调", (await window.__oneomiOpen("/a.md", token)) === true && calls.open[0] === "/a.md");
openResult = "throw";
ok("open 回调抛错时返回 false 而不是抛出", (await window.__oneomiOpen("/b.md", token)) === false);
window.__oneomiGoto(7, token);
ok("goto 带令牌转给回调", calls.goto[0] === 7);

// ── 应用请求分发 ──
ok("app goto 默认第 1 页", (await window.__oneomiAppRequest({ op: "goto" }, token)) === true && calls.goto[1] === 1);
ok("app goto 指定页", (await window.__oneomiAppRequest({ op: "goto", page: 5 }, token)) === true && calls.goto[2] === 5);
ok("未知 op 返回 false 并写调试日志", (await window.__oneomiAppRequest({ op: "nope" }, token)) === false && debugLog.some((l) => l.includes("未支持的应用请求")));

// ── convert ──
written.length = 0;
extractResult = { kind: "paged", pages: [{ text: ["第一段", "第二段"] }, { text: ["b"] }] };
ok("convert → md 成功", (await window.__oneomiAppRequest({ op: "convert", from: "/x.docx", to: "md", out: "/out/x" }, token)) === true);
ok("md 目标补扩展名并按页分节",
  written[0]?.path === "/out/x.md" &&
  Buffer.from(written[0].base64Data, "base64").toString("utf8") === "## 第 1 页\n\n第一段\n\n第二段\n\n## 第 2 页\n\nb");
written.length = 0;
extractResult = { kind: "paged", pages: [{ text: ["a,b", 'say "hi"'] }] };
await window.__oneomiAppRequest({ op: "convert", from: "/x.docx", to: "csv", out: "/out/x.csv" }, token);
ok("csv 转义逗号与引号，已有扩展名不重复追加",
  written[0]?.path === "/out/x.csv" &&
  Buffer.from(written[0].base64Data, "base64").toString("utf8") === '"a,b","say ""hi"""');
written.length = 0;
// 🔴 AH-01：未知目标必须**直接失败**，不能偷偷把扩展名换成 .txt 再倒一份
//    JSON。旧断言（"未知目标格式退回 txt，不写空文件"）把那个行为钉成了
//    预期：用户要 pdf，拿到的是个 .txt，而 CLI 还会报 out: y.pdf ——
//    文件名与内容对不上，调用方无从察觉。这里改成断言新契约。
written.length = 0;
debugLog.length = 0;
for (const unsupported of ["weird", "pdf", "html", "docx"]) {
  const returned = await window.__oneomiAppRequest({ op: "convert", from: "/x.docx", to: unsupported, out: "/out/y" }, token);
  ok(`未知目标 .${unsupported} 直接失败`, returned === false, `实际返回 ${returned}`);
  ok(`未知目标 .${unsupported} 不产生任何文件`, written.length === 0, `写了：${written.map((w) => w.path).join(",") || "(无)"}`);
  ok(`未知目标 .${unsupported} 不会被改写成 .txt`, !written.some((w) => w.path.endsWith(".txt")), `写了：${written.map((w) => w.path).join(",") || "(无)"}`);
}
ok("未知目标失败原因进了调试日志",
  debugLog.some((line) => line.includes("convert 失败") && line.includes("不支持的转换目标")),
  debugLog.join(" | "));

// AH-01 的另一半：没有可导出的内容时不能写 0 字节再报成功。
written.length = 0;
debugLog.length = 0;
extractResult = { kind: "index", unit: "page", pageCount: 12, sheets: [] };
const emptyResult = await window.__oneomiAppRequest({ op: "convert", from: "/x.docx", to: "md", out: "/out/empty" }, token);
ok("没有可导出内容时返回失败", emptyResult === false, `实际返回 ${emptyResult}`);
ok("没有可导出内容时不写空文件", written.length === 0, `写了：${written.map((w) => w.path).join(",") || "(无)"}`);

debugLog.length = 0;
extractResult = null;
fakeApi.extractViewText = async () => { throw new Error("解包失败"); };
ok("convert 抛错时返回 false 并写调试日志",
  (await window.__oneomiAppRequest({ op: "convert", from: "/x", to: "md", out: "/o" }, token)) === false && debugLog.some((l) => l.includes("convert 失败")));

// ── convert-cad ──
written.length = 0;
ok("convert-cad 成功", (await window.__oneomiAppRequest({ op: "convert-cad", from: "/m.step", out: "/out/m.glb" }, token)) === true);
const glb = Buffer.from(written[0].base64Data, "base64");
ok("convert-cad 写出 glb 魔数并落到指定路径", written[0].path === "/out/m.glb" && glb.subarray(0, 4).toString("ascii") === "glTF");
debugLog.length = 0;
convertCadResult = { gltf: "/cache/missing.gltf", bin: "/cache/a.bin" };
ok("convert-cad 失败时返回 false 并写调试日志",
  (await window.__oneomiAppRequest({ op: "convert-cad", from: "/m.step", out: "/o.glb" }, token)) === false && debugLog.some((l) => l.includes("convert-cad 失败")));

// ── PDF 文字导出：走 pdf.js 提取，不再把原始字节当文本 ──
written.length = 0;
extractCalls.length = 0;
fakeApi.extractViewText = async () => { throw new Error("PDF 不该走 Rust 解包器"); };
ok("pdf → md 成功", (await window.__oneomiAppRequest({ op: "convert", from: "/doc/书.PDF", to: "md", out: "/out/book" }, token)) === true);
ok("pdf 走 documentExtraction（大小写不敏感的扩展名）", extractCalls[0] === "/doc/书.PDF");
ok("pdf → md 按页分节，空页保留标题",
  Buffer.from(written[0].base64Data, "base64").toString("utf8") === "## 第 1 页\n\n第一页正文\n\n## 第 2 页\n\n\n\n## 第 3 页\n\n第三页正文");
written.length = 0;
await window.__oneomiAppRequest({ op: "convert", from: "/doc/a.pdf", to: "txt", out: "/out/a" }, token);
ok("pdf → txt 只含有文字的页", Buffer.from(written[0].base64Data, "base64").toString("utf8") === "第一页正文\n\n第三页正文");
written.length = 0; debugLog.length = 0;
pdfExtraction = { document: { status: { kind: "ready" }, pages: [{ renderedText: "" }] } };
ok("pdf 没有任何文字 → 失败且不写文件",
  (await window.__oneomiAppRequest({ op: "convert", from: "/doc/scan.pdf", to: "md", out: "/out/s" }, token)) === false && written.length === 0 && debugLog.some((l) => l.includes("没有可提取的文字")));
pdfExtraction = { document: { status: { kind: "unsupported", reason: "encrypted" }, pages: [] } };
ok("pdf 加密/不支持 → 失败而不是写乱码",
  (await window.__oneomiAppRequest({ op: "convert", from: "/doc/enc.pdf", to: "md", out: "/out/e" }, token)) === false && written.length === 0);
pdfExtraction = new Error("pdf.js 崩了");
ok("pdf 提取抛错 → 失败并写调试日志",
  (await window.__oneomiAppRequest({ op: "convert", from: "/doc/x.pdf", to: "md", out: "/out/x" }, token)) === false && debugLog.some((l) => l.includes("convert 失败")));

// ── GLB：JSON 块用空格补齐（规范要求），BIN 块用 0 ──
{
  const gltf = JSON.stringify({ asset: { version: "2.0" }, buffers: [{ byteLength: 3 }], x: "abc" });
  const bin = Uint8Array.from([1, 2, 3]);
  const g = glbModule.makeGlb(gltf, bin);
  const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const jsonChunk = g.subarray(20, 20 + jsonLen);
  const decoded = new TextDecoder().decode(jsonChunk);
  ok("GLB 总长度与头部声明一致", dv.getUint32(8, true) === g.length && g.length % 4 === 0);
  ok("GLB 的 JSON 块 4 字节对齐", jsonLen % 4 === 0);
  const raw = JSON.stringify(JSON.parse(gltf, (k, v) => v)).length;
  ok("JSON 块可被严格解析（补齐的是空格，不是 NUL）", !decoded.includes("\u0000") && JSON.parse(decoded).asset.version === "2.0");
  const binStart = 20 + jsonLen + 8;
  ok("BIN 块内容在前、0 补齐在后", g[binStart] === 1 && g[binStart + 2] === 3 && g[binStart + 3] === 0);
}

// 宿主路径授权：未授权的 open/convert 不能落到真实文件操作。
{
  const authCalls = [];
  let opened = 0;
  let allowed = false;
  const authDispose = hostA.installAgentHost({
    open: async () => { opened += 1; return true; },
    goto: () => {},
    authorize: async (paths, access) => { authCalls.push({ paths, access }); return allowed; },
  });
  ok("未授权的 open 被拒绝且不调用宿主", (await window.__oneomiOpen("/secret/a.md", token)) === false
    && authCalls.at(-1)?.access === "read" && opened === 0);
  written.length = 0;
  debugLog.length = 0;
  ok("未授权的 convert 被拒绝且不写文件",
    (await window.__oneomiAppRequest({ op: "convert", from: "/secret/a.docx", to: "md", out: "/secret/a" }, token)) === false
    && written.length === 0 && debugLog.some((line) => line.includes("路径未经用户授权")));
  allowed = true;
  ok("用户授权后 open 正常执行", (await window.__oneomiOpen("/secret/a.md", token)) === true && opened === 1);
  authDispose();
}

// LeaveGuard/导航取消必须让 app goto 返回失败，而不是把异常吞成成功。
debugLog.length = 0;
const cancelGotoDispose = hostA.installAgentHost({ open: async () => true, goto: async () => { throw new Error("跳页已取消"); } });
ok("goto 被取消时应用请求返回失败", (await window.__oneomiAppRequest({ op: "goto", page: 3 }, token)) === false && debugLog.some((line) => line.includes("goto 失败")));
cancelGotoDispose();

// ── 卸载 ──
dispose();
ok("卸载后钩子被移除", window.__oneomiOpen === undefined && window.__oneomiGoto === undefined && window.__oneomiAppRequest === undefined);
const disposeOld = hostA.installAgentHost({ open: async () => true, goto: () => {} });
const disposeNew = hostB.installAgentHost({ open: async () => false, goto: () => {} });
disposeOld();
ok("旧实例卸载不会撤掉新实例装的钩子", typeof window.__oneomiOpen === "function");
disposeNew();

console.log(`\n${pass} passed · ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
