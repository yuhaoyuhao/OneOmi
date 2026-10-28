import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const path = join(ROOT, "src/lib/onboarding.ts");
const compiled = ts.transpileModule(readFileSync(path, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: path,
}).outputText;
const module = { exports: {} };
vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: path })(() => ({}), module, module.exports);
const { parseOnboarding, EMPTY_ONBOARDING, ONBOARDING_FILE } = module.exports;

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

console.log("\nOnboarding state");
ok("first run starts at step zero", ONBOARDING_FILE === "onboarding.json" && parseOnboarding(null).lastStep === 0 && !parseOnboarding("").completed);
const resumed = parseOnboarding(JSON.stringify({ version: 1, completed: false, skipped: false, lastStep: 3 }));
ok("resume keeps the saved step", resumed.lastStep === 3 && !resumed.skipped);
ok("last step is clamped into the five-step range", parseOnboarding(JSON.stringify({ version: 1, completed: false, skipped: false, lastStep: 99 })).lastStep === 4);
let versionError = null;
try {
  parseOnboarding(JSON.stringify({ version: 2, completed: false, skipped: false, lastStep: 0 }));
} catch (error) {
  versionError = error;
}
ok("unknown onboarding versions are rejected", versionError instanceof Error);
let shapeError = null;
try {
  parseOnboarding(JSON.stringify({ version: 1, completed: "no", skipped: false, lastStep: 0 }));
} catch (error) {
  shapeError = error;
}
ok("malformed onboarding state is rejected instead of silently reset", shapeError instanceof Error && EMPTY_ONBOARDING.completed === false);
for (const raw of ["null", "[]", '{"version":1,"completed":false,"skipped":false,"lastStep":1e400}']) {
  let rejected = false;
  try { parseOnboarding(raw); } catch { rejected = true; }
  ok(`invalid onboarding payload is rejected: ${raw}`, rejected);
}

const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const store = { exists: false, content: null, fingerprint: "", writes: [], fail: false };
const fakeApi = {
  readAppData: async () => ({ ...store }),
  writeAppData: async (_name, content, expected) => {
    if (store.fail) throw new Error("disk full");
    if (expected !== store.fingerprint) throw new Error("stale fingerprint");
    store.writes.push(content);
    store.content = content;
    store.exists = true;
    store.fingerprint = "saved-" + store.writes.length;
    return { fingerprint: store.fingerprint };
  },
  prepareOnboardingSample: async () => ({ path: "/tmp/oneomi-tour.md" }),
  agentSetupStatus: async () => ({ nodeAvailable: false, codexCliAvailable: false }),
};
const longCommand = `node '/Users/yuhao/Downloads/逆向app/OneOmi/src-tauri/target/debug/bundle/macos/OneOmiPreviewCheck.app/Contents/Resources/cli/oneomi.mjs' watch --agent codex`;
let copiedCommand = null;
Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: async (value) => { copiedCommand = value; } } });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
const stylesheet = document.createElement("style");
stylesheet.textContent = readFileSync(join(ROOT, "src/styles.css"), "utf8");
document.head.append(stylesheet);
const componentPath = join(ROOT, "src/components/Onboarding.tsx");
const componentJs = ts.transpileModule(readFileSync(componentPath, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const componentModule = { exports: {} };
const jsx = await import("react/jsx-runtime");
vm.runInThisContext(`(function(require,module,exports){\n${componentJs}\n})`)((name) => {
  if (name === "react") return React;
  if (name === "react/jsx-runtime") return jsx;
  if (name === "../lib/api") return { api: fakeApi };
  if (name === "../lib/onboarding") return module.exports;
  throw new Error("unexpected module: " + name);
}, componentModule, componentModule.exports);
const { Onboarding } = componentModule.exports;
const host = document.getElementById("root");
let root;
let opened = 0;
const mount = async (practice = false) => {
  if (root) await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(Onboarding, { practice, onOpenSample: async () => { opened++; return true; } })); });
};
const click = async (text) => {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent === text);
  if (!button) throw new Error("missing button: " + text);
  await act(async () => button.click());
};
await mount();
ok("first-run guide is visible without a model call", host.textContent.includes("先完成一条真正的阅读路径") && host.textContent.includes("缺少 Node.js"));
await click("打开示例开始练习");
ok("sample progress is saved before opening the reader", opened === 1 && JSON.parse(store.content).lastStep === 1);
await mount(true);
ok("practice instructions remain alongside the reader", host.textContent.includes("新人练习 · 2/5") && host.textContent.includes("选中正文"));
await click("下一步");
ok("practice step persists", JSON.parse(store.content).lastStep === 2 && host.textContent.includes("3/5"));
store.fail = true;
await click("结束练习");
ok("failed progress write does not close the guide", host.textContent.includes("disk full") && host.textContent.includes("3/5") && !JSON.parse(store.content).completed);
store.fail = false;
await click("结束练习");
await mount(true);
ok("completed guide stays dismissed after remount", host.textContent === "");
await mount();
await click("重新打开练习");
await click("打开示例开始练习");
await mount(true);
ok("explicit restart resets completed progress and restores reader guidance", !JSON.parse(store.content).completed && JSON.parse(store.content).lastStep === 1 && host.textContent.includes("2/5"));
store.content = "{bad";
store.fingerprint = "corrupt";
const before = store.writes.length;
await mount();
ok("corrupt progress is reported visibly", host.textContent.includes("读取引导进度失败"));
await click("开始练习");
await click("跳过练习");
ok("corrupt progress cannot be silently overwritten", store.writes.length === before && store.content === "{bad" && host.textContent.includes("保护原文件"));
store.content = null;
store.exists = false;
fakeApi.agentSetupStatus = async () => ({ nodeAvailable: true, codexCliAvailable: true, command: longCommand });
await mount();
const commandBox = host.querySelector(".onboarding-command");
const commandCode = commandBox?.querySelector("code");
const boxStyle = commandBox && dom.window.getComputedStyle(commandBox);
const codeStyle = commandCode && dom.window.getComputedStyle(commandCode);
ok("long command uses a shrinkable grid instead of inherited centered flex", boxStyle?.display === "grid" && boxStyle.gridTemplateColumns === "minmax(0, 1fr) auto");
ok("long paths wrap without hiding or truncating the command", commandCode?.textContent === longCommand && codeStyle.whiteSpace === "pre-wrap" && codeStyle.overflowWrap === "anywhere" && parseFloat(codeStyle.minWidth) === 0);
await click("复制命令");
ok("copy keeps the exact executable command after visual wrapping", copiedCommand === longCommand && host.textContent.includes("已复制"));
await act(async () => root.unmount());

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
