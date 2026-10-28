// CadViewer 卸载竞态（VW-07）：在 readAsDataUri / GLTFLoader.parse 的等待窗口里
// 卸载组件，不能留下未交付的渲染器、RAF 或 ResizeObserver。
// CadViewer 的 three 是动态 import，转译成 CommonJS 后就是 require，可以打桩。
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

/* ── 探针 ── */
const renderers = [];
let rafCalls = 0;
let readyCalls = 0;
globalThis.requestAnimationFrame = () => { rafCalls++; return 1; };
globalThis.cancelAnimationFrame = () => {};
class FakeResizeObserver { constructor(cb) { this.cb = cb; FakeResizeObserver.seen++; } observe() { FakeResizeObserver.observed++; } disconnect() { FakeResizeObserver.disconnected++; } }
FakeResizeObserver.seen = 0; FakeResizeObserver.observed = 0; FakeResizeObserver.disconnected = 0;
globalThis.ResizeObserver = FakeResizeObserver;
dom.window.ResizeObserver = FakeResizeObserver;

/* ── 假 three ── */
class V3 { constructor() { this.x = 0; this.y = 0; this.z = 0; } set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; } addScaledVector() { return this; } setFromMatrixColumn() { return this; } }
const FakeTHREE = {
  Scene: class { constructor() { this.children = []; } add(o) { this.children.push(o); } },
  Color: class { constructor() {} setHex() { return this; } },
  AmbientLight: class { constructor() {} },
  DirectionalLight: class { constructor() { this.position = new V3(); } },
  PerspectiveCamera: class {
    constructor() { this.position = new V3(); this.aspect = 1; this.matrix = {}; }
    lookAt() {} updateProjectionMatrix() {}
  },
  WebGLRenderer: class {
    constructor() { this.domElement = dom.window.document.createElement("canvas"); this.disposed = 0; renderers.push(this); }
    setPixelRatio() {} setSize() {} dispose() { this.disposed++; }
  },
  Box3: class { setFromObject() { return this; } getCenter(v) { return v; } getSize(v) { return v; } },
  Vector3: V3,
};
class FakeGLTFLoader { constructor() { this.parseCalls = 0; } parse(_json, _path, resolve) { this.parseCalls++; parseResolvers.push(resolve); } }
const parseResolvers = [];

function compile() {
  const sourcePath = join(ROOT, "src/viewers/CadViewer.tsx");
  const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const mod = { exports: {} };
  const stubs = {
    "../lib/api": { api: fakeApi },
    "three": FakeTHREE,
    "three/examples/jsm/loaders/GLTFLoader.js": { GLTFLoader: FakeGLTFLoader },
    react: nativeRequire("react"),
    "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
  };
  const localRequire = (spec) => (spec in stubs ? stubs[spec] : nativeRequire(spec));
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, mod, mod.exports);
  return mod.exports.CadViewer;
}

const readResolvers = [];
const fakeApi = {
  cadQualityPresets: async () => [{ id: "fine", label: "细", note: "更密" }],
  cadSupported: async () => ({ supported: true }),
  probeCad: async () => ({ faces: 1, triangles: 2, unit: "mm", bbox: { size: [1, 1, 1] } }),
  convertCad: async () => ({ gltf: "/cache/box.gltf", bin: "/cache/box.bin", cached: false, info: {} }),
  // 卡在 readAsDataUri 的等待窗口里
  readBinaryFile: async (path) => new Promise((resolve) => {
    readResolvers.push(() => resolve({ path, size: 2, base64: btoa("{}") }));
  }),
};

const CadViewer = compile();
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
const flush = async (n = 8) => { for (let i = 0; i < n; i++) { await act(async () => { await Promise.resolve(); }); } await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };

console.log("\nCadViewer 卸载竞态\n");

await act(async () => { root.render(React.createElement(CadViewer, { path: "/models/box.step", onReady: () => { readyCalls++; } })); });
await flush();
ok("等待窗口里渲染器已创建", renderers.length === 1, `renderers=${renderers.length}`);
ok("此时还没交付视图（onReady 未调用）", readyCalls === 0);
ok("读文件还卡在 await 上（正是竞态窗口）", readResolvers.length === 2, `pending=${readResolvers.length}`);

// 在 readAsDataUri 的等待窗口里切精度档位 → 旧 effect 被 cleanup（dead=true）
await act(async () => {
  const btn = [...host.querySelectorAll("button")].find((b) => b.textContent === "细");
  btn?.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
});
await flush();
ok("切档位后第二次运行的渲染器已创建", renderers.length === 2, `renderers=${renderers.length}`);
ok("切档位时第一次运行还没交付视图", readyCalls === 0);

// 旧运行的两个 readBinaryFile 这时才 resolve —— dead 检查必须在这里兜住
readResolvers.splice(0).forEach((fn) => fn());
await flush();

ok("被丢弃的旧渲染器被 dispose", renderers[0].disposed === 1, `disposed=${renderers[0].disposed}`);
ok("被丢弃的旧画布已从仍然挂载的容器里移除", !host.contains(renderers[0].domElement));
ok("旧运行没有启动 RAF 循环", rafCalls === 0, `rafCalls=${rafCalls}`);
ok("旧运行没有创建 ResizeObserver", FakeResizeObserver.seen === 0, `seen=${FakeResizeObserver.seen}`);
ok("新运行仍在等待 GLTFLoader.parse，没有交付", readyCalls === 0 && parseResolvers.length === 1, `ready=${readyCalls} parse=${parseResolvers.length}`);
ok("新运行的渲染器没有被误 dispose", renderers[1].disposed === 0, `disposed=${renderers[1].disposed}`);

fakeApi.readBinaryFile = async () => { throw new Error("读取失败回归"); };
await act(async () => { root.render(React.createElement(CadViewer, { path: "/models/fail.step" })); });
await flush();
ok("读取失败释放未交付的renderer", renderers.at(-1).disposed === 1);
ok("读取失败移除canvas并显示错误", !host.querySelector("canvas") && host.textContent.includes("读取失败回归"));
fakeApi.readBinaryFile = async () => ({ base64: btoa("invalid JSON") });
await act(async () => { root.render(React.createElement(CadViewer, { path: "/models/invalid.step" })); });
await flush();
ok("解析失败也释放renderer", renderers.at(-1).disposed === 1);
await act(async () => { root.unmount(); });

if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
