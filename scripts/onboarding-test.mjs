import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createChecks, installDom, loadTs, readSource } from "./lib/harness.mjs";

const onboardingModule = loadTs("src/lib/onboarding.ts");
const { parseOnboarding, EMPTY_ONBOARDING, ONBOARDING_FILE } = onboardingModule;

const { ok, finish } = createChecks();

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

const dom = installDom({ html: "<div id='root'></div>", url: "http://localhost" });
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
const stylesheet = document.createElement("style");
stylesheet.textContent = readSource("src/styles.css");
document.head.append(stylesheet);
const jsx = await import("react/jsx-runtime");
const { Onboarding } = loadTs("src/components/Onboarding.tsx", {
  react: React,
  "react/jsx-runtime": jsx,
  "../lib/api": { api: fakeApi },
  "../lib/onboarding": onboardingModule,
}, {
  // 与原写法一致：除上面四个以外的任何依赖都视为意外。
  resolve: (name) => { throw new Error("unexpected module: " + name); },
});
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

finish();
