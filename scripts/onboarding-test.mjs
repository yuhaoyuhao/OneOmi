import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createChecks, installDom, loadTs, readSource } from "./lib/harness.mjs";

const onboardingModule = loadTs("src/lib/onboarding.ts");
const { parseOnboarding, EMPTY_ONBOARDING, ONBOARDING_FILE, FIRST_RUN_STEPS, NO_SIGNALS, practiceStep, practiceInstruction } = onboardingModule;

const { ok, finish } = createChecks();

console.log("\nOnboarding state");
ok("first run starts at step zero", ONBOARDING_FILE === "onboarding.json" && parseOnboarding(null).lastStep === 0 && !parseOnboarding("").completed);
const resumed = parseOnboarding(JSON.stringify({ version: 1, completed: false, skipped: false, lastStep: 3 }));
ok("resume keeps the saved step", resumed.lastStep === 3 && !resumed.skipped);
ok("last step is clamped into the four-step range", parseOnboarding(JSON.stringify({ version: 1, completed: false, skipped: false, lastStep: 99 })).lastStep === 4);

// 2.0 H10：读一篇、划一句、问一次、复习一张。
ok("first-run path is read, mark, ask, review", FIRST_RUN_STEPS.map((step) => step.title).join("、") === "读一篇、划一句、问一次、复习一张");
const signals = (patch) => ({ ...NO_SIGNALS, ...patch });
ok("nothing done starts at reading", practiceStep(0, NO_SIGNALS) === 0);
ok("opening the sample moves on to marking", practiceStep(1, NO_SIGNALS) === 1);
ok("a mark on the sample counts as read and marked", practiceStep(0, signals({ marked: true })) === 2);
ok("asking moves on to review", practiceStep(1, signals({ marked: true, asked: true })) === 3);
ok("a skipped step stays passed", practiceStep(3, signals({ marked: true })) === 3);
ok("a review without asking stops at the ask step", practiceStep(1, signals({ marked: true, carded: true, reviewed: true })) === 2);
ok("all four done completes the path", practiceStep(1, signals({ marked: true, asked: true, reviewed: true })) === 4 && practiceStep(4, NO_SIGNALS) === 4);
ok("ask instruction names the button only when it exists", practiceInstruction(2, NO_SIGNALS, true).includes("「问这篇文档」") && !practiceInstruction(2, NO_SIGNALS, false).includes("「问这篇文档」") && practiceInstruction(2, NO_SIGNALS, false).includes("可以跳过"));
ok("review instruction tells how to make a card first", practiceInstruction(3, NO_SIGNALS, true).includes("转为思考卡片") && practiceInstruction(3, signals({ carded: true }), true).includes("开始复习"));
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
const mount = async (practice = false, extra = {}) => {
  if (root) await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(Onboarding, { practice, onOpenSample: async () => { opened++; return true; }, ...extra })); });
};
const click = async (text) => {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent === text);
  if (!button) throw new Error("missing button: " + text);
  await act(async () => button.click());
};
await mount();
ok("first-run guide is visible without a model call", host.textContent.includes("用一篇示例走一遍：读、划、问、复习") && host.textContent.includes("缺少 Node.js"));
ok("home guide lists the four steps", [...host.querySelectorAll(".onboarding-quick-steps strong")].map((item) => item.textContent).join(",") === "读一篇,划一句,问一次,复习一张");
await click("打开示例开始练习");
ok("sample progress is saved before opening the reader", opened === 1 && JSON.parse(store.content).lastStep === 1);
await mount(true);
ok("practice instructions remain alongside the reader", host.textContent.includes("新人练习 · 2/4 · 划一句") && host.textContent.includes("选中正文"));
ok("practice bar marks the current step for screen readers", host.querySelector('.onboarding-practice-steps [aria-current="step"]')?.textContent === "划一句" && /已完成：读一篇/.test(host.querySelector(".onboarding-practice-steps")?.textContent ?? ""));
await click("跳过这一步");
ok("practice step persists", JSON.parse(store.content).lastStep === 2 && host.textContent.includes("3/4 · 问一次"));
ok("ask step without a chat entry points to the chat tab", host.textContent.includes("右栏的「对话」") && ![...host.querySelectorAll("button")].some((item) => item.textContent === "问这篇文档"));
store.fail = true;
await click("结束练习");
ok("failed progress write does not close the guide", host.textContent.includes("disk full") && host.textContent.includes("3/4") && !JSON.parse(store.content).completed);
store.fail = false;
await click("结束练习");
await mount(true);
ok("completed guide stays dismissed after remount", host.textContent === "");
await mount();
await click("重新打开练习");
await click("打开示例开始练习");
await mount(true);
ok("explicit restart resets completed progress and restores reader guidance", !JSON.parse(store.content).completed && JSON.parse(store.content).lastStep === 1 && host.textContent.includes("2/4"));

// 练习条读本机数据：做到了就自动前进，并把进度写下来。
{
  const live = { ...NO_SIGNALS };
  const asked = [];
  const reviewed = [];
  const loaded = [];
  const extra = {
    samplePath: "/data/oneomi-tour.md",
    loadSignals: async (path) => { loaded.push(path); return { ...live }; },
    onAsk: () => asked.push(1),
    onReview: () => reviewed.push(1),
  };
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  await mount(true, extra);
  await settle();
  ok("practice reads progress for the sample path", loaded[0] === "/data/oneomi-tour.md" && host.textContent.includes("2/4 · 划一句"));
  live.marked = true;
  live.carded = true;
  await mount(true, extra);
  await settle();
  ok("a saved card moves the bar to the ask step and persists it", host.textContent.includes("3/4 · 问一次") && JSON.parse(store.content).lastStep === 2);
  await click("问这篇文档");
  ok("ask button opens the document chat", asked.length === 1);
  live.asked = true;
  await mount(true, extra);
  await settle();
  ok("an answered question moves on to review", host.textContent.includes("4/4 · 复习一张") && host.textContent.includes("点「开始复习」"));
  await click("开始复习");
  ok("review button opens the review session", reviewed.length === 1);
  live.reviewed = true;
  await mount(true, extra);
  await settle();
  ok("a reviewed card completes the path", host.textContent.includes("新人练习 · 完成") && JSON.parse(store.content).lastStep === 4 && !JSON.parse(store.content).completed);
  await click("完成练习");
  ok("finishing the path closes the bar and records completion", JSON.parse(store.content).completed === true && host.textContent === "");
  await mount();
  await click("重新打开练习");
  await click("打开示例开始练习");
}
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

// 进展检测只读本机数据：示例上的标注、卡片、文档对话与这些卡片的复习记录。
{
  const data = { annotations: [], turns: [], reviews: { version: 1, states: [], log: [] }, fail: false };
  const askedPaths = [];
  const { loadPracticeSignals } = loadTs("src/lib/practiceSignals.ts", {
    "./annotations": { readAnnotations: async (path) => { askedPaths.push(path); if (data.fail) throw new Error("读失败"); return data.annotations; } },
    "./docChat": { loadDocChat: async () => data.turns },
    "./studyCards": { readReviewDocument: async () => data.reviews },
    "./reviewSchedule": loadTs("src/lib/reviewSchedule.ts"),
  }, { compilerOptions: { isolatedModules: true } });
  const read = () => loadPracticeSignals("/data/oneomi-tour.md");
  ok("no data means nothing done", JSON.stringify(await read()) === JSON.stringify({ marked: false, carded: false, asked: false, reviewed: false }) && askedPaths[0] === "/data/oneomi-tour.md");
  data.annotations = [{ id: "h1", isCard: false }];
  ok("a highlight counts as marked but not carded", (await read()).marked && !(await read()).carded);
  data.annotations.push({ id: "c1", isCard: true });
  data.turns = [{ question: "q" }];
  data.reviews.log = [{ key: "a:other", at: 1, rating: "good", intervalDays: 1 }];
  const before = await read();
  ok("a card and a question are detected; another card's review is not", before.carded && before.asked && !before.reviewed);
  data.reviews.log.push({ key: "a:c1", at: 2, rating: "good", intervalDays: 1 });
  ok("a review of the sample card is detected", (await read()).reviewed);
  data.fail = true;
  ok("a failed read counts as not done", (await read()).marked === false);
}

finish();
