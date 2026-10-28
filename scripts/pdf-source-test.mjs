// Focused range-source and PDF-session lifecycle checks.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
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

const calls = [];
let closeCalls = [];
let hashCalls = [];
let binaryReads = 0;
let blockedRead = null;
let blockedHash = null;
let failRead = false;
let failAllRanges = false;
const rangeApi = {
  openFileReader: async (path) => ({ id: `reader:${path}`, size: 256 * 1024 * 1024, fingerprint: "fingerprint-1" }),
  readFileChunk: async (id, offset, length) => {
    calls.push({ id, offset, length });
    if (blockedRead) await blockedRead.promise;
    if (failRead || failAllRanges) throw new Error("模拟 fileguard 变化");
    return new Uint8Array(length).buffer;
  },
  hashFileReader: async (id) => {
    hashCalls.push(id);
    if (blockedHash) await blockedHash.promise;
    return "a".repeat(64);
  },
  closeFileReader: async (id) => { closeCalls.push(id); },
  readBinaryFile: async () => { binaryReads += 1; return { size: 4, base64: "JVBE" }; },
};
const fakeApi = { ...rangeApi };
const sourceModule = compileModule(join(ROOT, "src/lib/pdfSource.ts"), { "./api": { api: fakeApi } });
const sessionsModule = compileModule(join(ROOT, "src/lib/pdfSessions.ts"), { "./pdfSource": sourceModule });
const markdownSanitizeModule = compileModule(join(ROOT, "src/lib/markdownSanitize.ts"), {});
const extractionModule = compileModule(join(ROOT, "src/lib/documentExtraction.ts"), {
  "./api": { api: fakeApi },
  "./markdownSanitize": markdownSanitizeModule,
  "./pdfSource": sourceModule,
  "./pdfSessions": sessionsModule,
});
const pdfjs = await import("pdfjs-dist/build/pdf.mjs");

const tick = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

console.log("\nPDF range source and sessions\n");

const source = await sourceModule.openPdfSource("/large.pdf", {
  api: rangeApi,
  pdfjs: { PDFDataRangeTransport: pdfjs.PDFDataRangeTransport },
});
const options = source.documentOptions();
ok("大文件元信息走 reader，不调用整文件 readBinaryFile", source.kind === "range" && source.size > 192 * 1024 * 1024 && binaryReads === 0);
ok("pdf.js 使用 256KiB range、关闭自动预取和流式读取",
  options.rangeChunkSize === 256 * 1024 && options.disableAutoFetch === true && options.disableStream === true && options.data === undefined);

const ranges = [];
options.range.addRangeListener((begin, chunk) => ranges.push({ begin, length: chunk?.byteLength ?? -1 }));
options.range.requestDataRange(1024, 1024 + 4096);
await tick();
ok("只读取 pdf.js 指定的 range", calls.length === 1 && calls[0].offset === 1024 && calls[0].length === 4096 && ranges[0]?.begin === 1024 && ranges[0]?.length === 4096);

const oversizedSource = await sourceModule.openPdfSource("/oversized-range.pdf", {
  api: rangeApi,
  pdfjs: { PDFDataRangeTransport: pdfjs.PDFDataRangeTransport },
});
let oversizedError = false;
oversizedSource.onError(() => { oversizedError = true; });
const oversizedOptions = oversizedSource.documentOptions();
const oversizedRanges = [];
oversizedOptions.range.addRangeListener((begin, chunk) => oversizedRanges.push({ begin, length: chunk?.byteLength ?? -1 }));
calls.length = 0;
oversizedOptions.range.requestDataRange(0, 4 * 1024 * 1024 + 1);
await tick();
ok("超过 4MiB 的逻辑 range 仍只用 bounded IPC chunks", !oversizedError && calls.length === 2
  && calls.every((call) => call.length <= 4 * 1024 * 1024)
  && oversizedRanges[0]?.begin === 0 && oversizedRanges[0]?.length === 4 * 1024 * 1024 + 1);
let invalidRangeError = false;
oversizedSource.onError(() => { invalidRangeError = true; });
const callsBeforeInvalidRange = calls.length;
oversizedOptions.range.requestDataRange(4 * 1024 * 1024, 4 * 1024 * 1024 - 1);
await tick();
ok("非法 range 不分配、不发 IPC", invalidRangeError && calls.length === callsBeforeInvalidRange);
await oversizedSource.release();

await source.hash();
ok("SHA-256 由 native reader streaming 计算", hashCalls.length === 1 && hashCalls[0] === "reader:/large.pdf");
await source.release();
ok("正常释放关闭 reader", closeCalls.length === 2 && source.getError() === null);

const hashAbortSource = await sourceModule.openPdfSource("/hash-abort.pdf", {
  api: rangeApi,
  pdfjs: { PDFDataRangeTransport: pdfjs.PDFDataRangeTransport },
});
let unblockHash;
blockedHash = { promise: new Promise((resolve) => { unblockHash = resolve; }) };
void hashAbortSource.hash();
await tick();
await hashAbortSource.release();
ok("关闭 reader 会取消在途 hash", closeCalls.length === 3);
unblockHash();
blockedHash = null;
await tick();

const abortSource = await sourceModule.openPdfSource("/abort.pdf", {
  api: rangeApi,
  pdfjs: { PDFDataRangeTransport: pdfjs.PDFDataRangeTransport },
});
let unblockRead;
blockedRead = { promise: new Promise((resolve) => { unblockRead = resolve; }) };
const abortOptions = abortSource.documentOptions();
abortOptions.range.requestDataRange(0, 32);
await tick();
await abortSource.release();
ok("abort/卸载会关闭 reader", closeCalls.length === 4);
unblockRead();
blockedRead = null;
await tick();

const errorSource = await sourceModule.openPdfSource("/changed.pdf", {
  api: rangeApi,
  pdfjs: { PDFDataRangeTransport: pdfjs.PDFDataRangeTransport },
});
failRead = true;
const errorOptions = errorSource.documentOptions();
let errorChunkLength = -1;
let errorNotified = false;
errorSource.onError(() => { errorNotified = true; });
errorOptions.range.addRangeListener((_begin, chunk) => { errorChunkLength = chunk?.byteLength ?? -1; });
errorOptions.range.requestDataRange(0, 16);
await tick();
failRead = false;
await errorSource.release();
ok("range 错误不会注入伪造 chunk", errorNotified && errorChunkLength === -1);
ok("range 错误后仍关闭 reader", closeCalls.length === 5);

const taskSource = await sourceModule.openPdfSource("/task-error.pdf", {
  api: rangeApi,
  pdfjs: { PDFDataRangeTransport: pdfjs.PDFDataRangeTransport },
});
const task = pdfjs.getDocument({ ...taskSource.documentOptions(), disableWorker: true });
let taskDestroyed = false;
let rejectTaskError;
const taskErrorPromise = new Promise((_, reject) => { rejectTaskError = reject; });
const removeTaskError = taskSource.onError(() => {
  taskDestroyed = true;
  rejectTaskError(new Error("range failure"));
  void task.destroy().catch(() => {});
});
failAllRanges = true;
const taskOutcome = await Promise.race([
  task.promise.then(() => "resolved", () => "rejected"),
  taskErrorPromise.then(() => "rejected", () => "rejected"),
  new Promise((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
]);
failAllRanges = false;
removeTaskError();
await taskSource.release();
ok("range 错误主动终止真实 loadingTask", taskDestroyed && taskOutcome === "rejected", `outcome=${taskOutcome} reads=${calls.length}`);

const legacyApi = {
  readBinaryFile: async () => ({ size: 4, base64: "JVBE" }),
};
const legacy = await sourceModule.openPdfSource("/fixture.pdf", { api: legacyApi });
ok("没有 openFileReader 时兼容旧内存夹具", legacy.kind === "memory" && legacy.data?.byteLength === 3);
await legacy.release();

let destroyed = 0;
let released = 0;
const sessionSource = {
  kind: "range",
  path: "/cache.pdf",
  realPath: "/cache.pdf",
  size: 1,
  fingerprint: "session-fingerprint",
  hash: async () => "hash",
  release: async () => { released += 1; },
  getError: () => null,
  onError: () => () => {},
  documentOptions: () => ({ rangeChunkSize: 256 * 1024, disableAutoFetch: true, disableStream: true }),
};
const sessionPdf = { destroy: async () => { destroyed += 1; } };
const owner = sessionsModule.registerPdfSession({ identityPath: "/office.docx", realPath: "/cache.pdf", hash: "hash", pdf: sessionPdf, source: sessionSource });
const borrower = sessionsModule.borrowPdfSession({ realPath: "/cache.pdf", hash: "hash" });
ok("同路径 Office identity 可借用已解锁 PDF", Boolean(borrower) && borrower.pdf === sessionPdf);
await owner.release();
ok("仍有提取借用时不销毁 PDF", destroyed === 0 && released === 0);
await borrower?.release();
ok("借用完成 release 后才销毁 proxy 和 reader", destroyed === 1 && released === 1);

let extractionDestroyed = 0;
let borrowedPageCleanups = 0;
let extractionOpens = 0;
const extractionPdf = {
  numPages: 1,
  getOutline: async () => null,
  getPage: async () => ({
    getTextContent: async () => ({ items: [{ str: "borrowed page" }], styles: {} }),
    getOperatorList: async () => ({ fnArray: [] }),
    cleanup: () => { borrowedPageCleanups += 1; },
  }),
  destroy: async () => { extractionDestroyed += 1; },
};
const extractionSource = {
  ...sessionSource,
  realPath: "/locked-cache.pdf",
  path: "/locked-cache.pdf",
  release: async () => { released += 1; },
};
const extractionOwner = sessionsModule.registerPdfSession({
  identityPath: "/locked.pdf",
  realPath: "/locked-cache.pdf",
  hash: "locked-hash",
  pdf: extractionPdf,
  source: extractionSource,
});
const originalOpen = fakeApi.openFileReader;
fakeApi.openFileReader = async (...args) => { extractionOpens += 1; return originalOpen(...args); };
await extractionModule.extractDocument("/locked-cache.pdf");
ok("已解锁会话提取不再次打开 reader 或触发密码加载", extractionOpens === 0 && extractionDestroyed === 0);
ok("借用 PDF 提取不 cleanup 共享 page proxy", borrowedPageCleanups === 0);
await extractionOwner.release();

if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
