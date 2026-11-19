// 2.0 D4：划词翻译与查词。
// - 上下文截取：以选区为中心，压成一行，不超过 600 字；
// - 生词卡：正面是词与音标，背面是释义、文中意思、原句；同一个词只建一张，进入复习；
// - 查词弹层：打开即查询一次，关闭时取消未完成的请求，超长选区不发送，加入生词本。
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const vocabulary = loadTs("src/lib/vocabulary.ts");
const { lookupContext, vocabCard, MAX_LOOKUP_CHARS } = vocabulary;

console.log("\n上下文与生词卡\n");
const context = lookupContext("前面的文字\n\n第二行 ", "lighthouse", " flashes\ttwice.");
ok("上下文：前文、选区、后文拼在一起，空白压成一个空格", context === "前面的文字 第二行 lighthouse flashes twice.");
const long = lookupContext("a".repeat(2_000), "WORD", "b".repeat(2_000));
ok("上下文：不超过 600 字，选区在中间", long.length === 600 && long.includes("WORD") && Math.abs(long.indexOf("WORD") - 298) <= 2);
ok("上下文：选区本身超长时只取选区开头", lookupContext("前", "x".repeat(900), "后") === "x".repeat(600));

const source = { path: "/docs/灯塔.md", quote: "Lighthouse", start: 3, end: 13, prefix: "", suffix: "", heading: "航标" };
const result = {
  kind: "word", headword: "Lighthouse", phonetic: "/ˈlaɪtˌhaʊs/",
  senses: [{ partOfSpeech: "n.", meaning: "灯塔" }, { partOfSpeech: "", meaning: "  指引方向的人或物 " }],
  translation: "灯塔", contextMeaning: "这里指港口的灯塔",
};
const card = vocabCard(result, { text: "lighthouses", context: "The lighthouse flashes twice.", source }, "zh-Hans");
ok("生词卡正面：词与音标（音标两边只有一对斜线）", card.front === "Lighthouse  /ˈlaɪtˌhaʊs/");
ok("生词卡背面：每条释义一行，带词性；然后是文中意思与原句", card.back === "n. 灯塔\n指引方向的人或物\n文中：这里指港口的灯塔\n原句：The lighthouse flashes twice.");
ok("生词卡：来源 vocab，按目标语言与小写的词去重，带出处", card.origin === "vocab" && card.originId === "vocab:zh-Hans:lighthouse" && card.source === source);
const bare = vocabCard({ ...result, headword: "", phonetic: "", senses: [], contextMeaning: "" }, { text: "  take   off ", context: "" }, "en");
ok("生词卡：没有词条时用选区原文，没有释义时用译文，没有出处时不带 source", bare.front === "take off" && bare.back === "灯塔" && !("source" in bare) && bare.originId === "vocab:en:take off");

console.log("\n生词本存储\n");
const files = new Map();
const fingerprint = (content) => createHash("sha256").update(content).digest("hex");
const storeApi = {
  readAppData: async (name) => {
    const content = files.has(name) ? files.get(name) : null;
    return { name, content, fingerprint: content === null ? undefined : fingerprint(content), exists: content !== null };
  },
  writeAppData: async (name, content) => {
    files.set(name, content);
    return { name, bytes: content.length, fingerprint: fingerprint(content), snapshot: null };
  },
};
const study = loadTs("src/lib/studyCards.ts", {
  "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: storeApi } }),
  "./storageValidators": loadTs("src/lib/storageValidators.ts"),
  "./reviewSchedule": loadTs("src/lib/reviewSchedule.ts"),
});
const first = await study.createStudyCards([card]);
const repeat = await study.createStudyCards([vocabCard({ ...result, headword: "LIGHTHOUSE" }, { text: "x", context: "" }, "zh-Hans")]);
const otherTarget = await study.createStudyCards([vocabCard(result, { text: "x", context: "" }, "en")]);
const stored = await study.readStudyCards();
ok("生词卡存进 cards.json，来源是 vocab", first.created.length === 1 && stored[0].origin === "vocab" && stored[0].source.path === "/docs/灯塔.md");
ok("同一个词（大小写不同）只建一张；换目标语言另建一张", repeat.created.length === 0 && repeat.skipped === 1 && otherTarget.created.length === 1 && stored.length === 2);

console.log("\n查词弹层\n");
const dom = installDom({ globals: ["KeyboardEvent", "MouseEvent"] });
const calls = [];
let pending = null;
const fakeApi = {
  modelSettingsGet: async () => ({ settings: { version: 1, profiles: [], assignments: { reading: "codex", knowledgeCheck: "codex" } }, keys: {} }),
  lookupText: (task) => {
    calls.push({ command: "lookup", ...task });
    return new Promise((resolve, reject) => { pending = { resolve, reject, task }; });
  },
  cancelReadingAi: async (requestId) => { calls.push({ command: "cancel", requestId }); return true; },
};
const created = [];
const { LookupPopover } = loadTs("src/components/LookupPopover.tsx", {
  "../lib/api": { api: fakeApi },
  "../lib/modelSettings": loadTs("src/lib/modelSettings.ts"),
  "../lib/readerSettings": { useReaderPreferences: () => ({ preferences: { bilingual: { mode: "original", target: "zh-Hans" } } }) },
  "../lib/selectionToolbar": loadTs("src/lib/selectionToolbar.ts"),
  "../lib/studyCards": {
    createStudyCards: async (inputs) => {
      const fresh = inputs.filter((input) => !created.some((item) => item.originId === input.originId));
      created.push(...fresh);
      return { created: fresh, skipped: inputs.length - fresh.length };
    },
  },
  "../lib/vocabulary": vocabulary,
});
const { createRoot } = await import("react-dom/client");
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = createRoot(host);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { await act(async () => { await tick(); await tick(); }); };
const closes = [];
const request = { text: " lighthouse ", context: "The lighthouse flashes twice.", source, anchor: { left: 40, top: 100, right: 120, bottom: 120 } };
const show = async (props) => {
  await act(async () => { root.render(React.createElement(LookupPopover, { request, onClose: () => closes.push(1), ...props })); });
  await settle();
};
const buttonNamed = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent === label);

await show();
const lookupCalls = () => calls.filter((call) => call.command === "lookup");
ok("打开即查询一次：去掉两端空白的选区、上下文、打开时的目标语言", lookupCalls().length === 1 && lookupCalls()[0].text === "lighthouse"
  && lookupCalls()[0].context === request.context && lookupCalls()[0].target === "zh-Hans" && /^lookup-/.test(lookupCalls()[0].requestId));
ok("查询中显示进度与取消按钮", host.textContent.includes("正在查询") && Boolean(buttonNamed("取消")));
ok("写明发送去向，并说明不会修改原文", host.textContent.includes("选区与前后一小段文字已发送给") && host.textContent.includes("Codex") && host.textContent.includes("不会修改原文"));
ok("弹层放在选区下方", host.querySelector(".omi-lookup").style.top === "128px");

await act(async () => {
  pending.resolve({ requestId: pending.task.requestId, providerInfo: { label: "本机模型", model: "qwen" }, usage: null, result });
});
await settle();
ok("结果：词、音标、编号释义、文中意思", host.querySelector(".omi-lookup-word b")?.textContent === "Lighthouse" && host.textContent.includes("/ˈlaɪtˌhaʊs/")
  && host.querySelectorAll(".omi-lookup-senses li").length === 2 && host.textContent.includes("这里指港口的灯塔"));
ok("结果：写明由哪个模型回答", host.textContent.includes("由 本机模型 · qwen 回答"));
await act(async () => { buttonNamed("加入生词本").click(); });
await settle();
ok("加入生词本：建一张 vocab 卡，按钮变为已加入", created.length === 1 && created[0].origin === "vocab" && created[0].source === source && Boolean(buttonNamed("已加入生词本")));

await act(async () => { root.render(null); });
await show({ request: { ...request } });
await act(async () => { pending.resolve({ requestId: pending.task.requestId, providerInfo: null, usage: null, result }); });
await settle();
await act(async () => { buttonNamed("加入生词本").click(); });
await settle();
ok("同一个词再加一次：提示生词本里已有", created.length === 1 && Boolean(buttonNamed("生词本里已有")));

await act(async () => { root.render(null); });
const beforeCancel = calls.length;
await show({ request: { ...request, text: "flashes" } });
const unfinished = lookupCalls().at(-1).requestId;
await act(async () => { root.render(null); });
await settle();
ok("关闭时取消还没返回的查询（用同一个 requestId）", calls.slice(beforeCancel).some((call) => call.command === "cancel" && call.requestId === unfinished));

const requestIds = new Set(lookupCalls().map((call) => call.requestId));
ok("每次查询的 requestId 都不同", requestIds.size === lookupCalls().length);

await show({ request: { ...request, text: "x".repeat(MAX_LOOKUP_CHARS + 1) } });
ok("超长选区不发送，提示改用双语对照", lookupCalls().length === requestIds.size && host.textContent.includes("长段落请用工具栏上的「译」") && !host.textContent.includes("已发送给"));
await act(async () => { root.render(null); });

await show({ request: { ...request, text: "twice" } });
await act(async () => { pending.reject(new Error("模型请求超时")); });
await settle();
ok("查询失败时显示原因", host.querySelector("[role=alert]")?.textContent.includes("模型请求超时"));
await act(async () => { dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" })); });
ok("Esc 关闭弹层", closes.length === 1);

await act(async () => { root.unmount(); });
finish();
