// 工作室（2.0 C1–C4）：出处编号、错题与闪卡转卡片、Markdown 导出、产物存储、面板交互。
// 传输层换成内存假实现，不会调用任何模型，也不会读真实知识库。
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const files = new Map();
const fingerprint = (content) => createHash("sha256").update(content).digest("hex");
const dataApi = {
  readAppData: async (name) => {
    const content = files.has(name) ? files.get(name) : null;
    return { name, content, fingerprint: content === null ? undefined : fingerprint(content), exists: content !== null };
  },
  writeAppData: async (name, content, expected) => {
    const current = files.has(name) ? files.get(name) : null;
    if (expected !== undefined && expected !== null && expected !== (current === null ? "" : fingerprint(current))) throw new Error("指纹不符");
    files.set(name, content);
    return { name, bytes: content.length, fingerprint: fingerprint(content), snapshot: null };
  },
};
const jsonStore = () => loadTs("src/lib/jsonStore.ts", { "./api": { api: dataApi } });
const validators = loadTs("src/lib/storageValidators.ts");
const libraryQa = loadTs("src/lib/libraryQa.ts");
const evidenceSource = loadTs("src/lib/evidenceSource.ts");
const modelSettings = loadTs("src/lib/modelSettings.ts");
const studio = loadTs("src/lib/studio.ts", { "./evidenceSource": evidenceSource, "./libraryQa": libraryQa });
const artifacts = loadTs("src/lib/studioArtifacts.ts", { "./jsonStore": jsonStore(), "./storageValidators": validators });
const studyCards = loadTs("src/lib/studyCards.ts", {
  "./jsonStore": jsonStore(),
  "./storageValidators": validators,
  "./reviewSchedule": loadTs("src/lib/reviewSchedule.ts"),
});

const evidence = (id, fileName, text, extra = {}) => ({
  id, docId: `doc-${id}`, docHash: `hash-${id}`, extractionVersion: "v1", fileName, section: null, page: null, text,
  sourceKind: "unlabeled", role: "currentClaim", path: `/private/library/${fileName}`, pdf: null,
  quote: text, start: 0, end: text.length, prefix: "", suffix: "", ...extra,
});
const E1 = evidence("e1", "灯塔.md", "灯塔用闪光周期区分不同航道。", { section: "航标" });
const E2 = evidence("e2", "灯塔.md", "雾天时灯塔改用雾笛提示船只。", { section: "雾天" });
const annotation = (id, quote, extra = {}) => ({
  id, path: "/private/library/潮汐.md", quote, start: 10, end: 10 + quote.length, prefix: "前文", suffix: "后文",
  note: "", isCard: false, color: "yellow", createdAt: 1, updatedAt: 1, ...extra,
});
const H1 = studio.highlightFromAnnotation(annotation("ann-1", "大潮出现在朔望日。", { note: " 考试重点 " }));
const H2 = studio.highlightFromAnnotation(annotation("ann-2", "小潮出现在上下弦月。", { pdf: { page: 3, documentHash: "b".repeat(64), textSource: "text", rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }] } }));

console.log("\n出处与卡片\n");
ok("划线材料：文件名、去空白的想法、PDF 页码", H1.input.fileName === "潮汐.md" && H1.input.note === "考试重点" && H1.input.page === null && H2.input.page === 3);
ok("划线出处带标注 id，可以回到原文", H1.source.annotationId === "ann-1" && H1.source.start === 10 && H2.source.pdf.page === 3);
const context = { evidence: [E1, E2], highlights: [H1.input], highlightSources: { "ann-1": H1.source } };
const r2 = studio.resolveCitation(context, { evidenceId: "e2", quote: "改用雾笛" });
const r3 = studio.resolveCitation(context, { evidenceId: "ann-1", quote: "朔望日" });
ok("编号与发给模型时一致：先正文片段，后划线", r2.number === 2 && r3.number === 3 && studio.resolveCitation(context, { evidenceId: "zz", quote: "x" }) === null);
ok("正文出处定位到引文，并带文档哈希", r2.source.quote === "改用雾笛" && r2.source.start === 5 && r2.expectedHash === "hash-e2" && r2.label === "灯塔.md · 雾天");
ok("划线出处指回标注", r3.source.annotationId === "ann-1" && r3.label.includes("我的划线"));
const choice = { kind: "choice", question: "灯塔怎样区分航道？", options: ["颜色", "闪光周期", "高度"], answerIndex: 1, answer: "闪光周期", explanation: "原文说用闪光周期。", citations: [{ evidenceId: "e1", quote: "闪光周期" }] };
const quizCard = studio.quizCard(context, "art-1", 0, choice);
ok("错题卡：正面带选项，背面写答案、解析与出处", quizCard.front === "灯塔怎样区分航道？\nA. 颜色\nB. 闪光周期\nC. 高度"
  && quizCard.back === "答案：B. 闪光周期\n原文说用闪光周期。\n「闪光周期」——灯塔.md · 航标" && quizCard.origin === "quiz" && quizCard.originId === "quiz:art-1#0" && quizCard.source.quote === "闪光周期");
const short = studio.quizCard(context, "art-1", 2, { kind: "short", question: "雾天怎么办？", options: [], answerIndex: null, answer: "改用雾笛", explanation: "", citations: [] });
ok("没有出处的简答题也能转卡，只是没有原文位置", short.front === "雾天怎么办？" && short.back === "答案：改用雾笛" && short.source === undefined);
const flash = studio.flashcardCard(context, "art-2", 1, { front: " 大潮在哪天？ ", back: "朔望日。", citations: [{ evidenceId: "ann-1", quote: "朔望日" }] });
ok("闪卡：正反面去空白，背面附一条出处，出处指回标注", flash.front === "大潮在哪天？" && flash.back.startsWith("朔望日。\n「朔望日」") && flash.source.annotationId === "ann-1" && flash.originId === "flashcard:art-2#1");
ok("覆盖说明：全部送出与抽样", studio.coverageText({ coverage: [{ fileName: "a", path: "a", sections: 3, chunks: 4, sampledSections: 3, sampledChunks: 4 }], evidence: [1, 2, 3, 4], highlights: [] }) === "1 篇文档，全部 4 个正文片段"
  && studio.coverageText({ coverage: [{ fileName: "a", path: "a", sections: 10, chunks: 90, sampledSections: 8, sampledChunks: 40 }], evidence: new Array(40), highlights: [] }) === "1 篇文档，按章节抽取 40 / 90 个片段，覆盖 8 / 10 个章节"
  && studio.coverageText({ coverage: [], evidence: [], highlights: [H1.input, H2.input] }) === "2 条划线，来自 1 篇文档");
const markdown = studio.studioMarkdown({
  title: "灯塔.md · 分层摘要", scope: "当前文档 · 灯塔.md", createdAt: new Date(2026, 10, 18, 9, 5).getTime(), provider: "本机模型 · qwen",
  highlightSources: {},
  result: {
    output: "summary", quiz: [], flashcards: [], limitations: ["材料只是抽样。"], evidence: [E1, E2], highlights: [],
    summary: { oneSentence: { text: "灯塔用光和声引导船只。", citations: [{ evidenceId: "e1", quote: "闪光周期" }, { evidenceId: "e2", quote: "雾笛" }] }, paragraph: [{ text: "没有出处的一句。", citations: [] }], chapters: [{ title: "航标", sentences: [{ text: "闪光区分航道。", citations: [{ evidenceId: "e1", quote: "区分" }] }] }] },
  },
});
ok("Markdown：分层结构与 [E#] 出处", markdown.includes("## 一句话\n\n灯塔用光和声引导船只。 [E1] [E2]") && markdown.includes("没有出处的一句。 （无出处）") && markdown.includes("### 航标\n\n- 闪光区分航道。 [E1]"));
ok("Markdown：文末列出处，只写文件名", markdown.includes("- E2 灯塔.md · 雾天：雾天时灯塔改用雾笛提示船只。") && !markdown.includes("/private/library") && markdown.includes("2026-11-18 09:05"));
const quizMarkdown = studio.studioMarkdown({ title: "测验", scope: "s", createdAt: 1, provider: "p", highlightSources: {}, result: { output: "quiz", summary: null, quiz: [choice], flashcards: [], limitations: [], evidence: [E1], highlights: [] } });
ok("Markdown：测验写选项、答案与解析", quizMarkdown.includes("- B. 闪光周期") && quizMarkdown.includes("**答案**：B. 闪光周期 [E1]") && quizMarkdown.includes("**解析**：原文说用闪光周期。"));

console.log("\n产物存储\n");
const baseResult = { output: "quiz", usage: null, summary: null, quiz: [choice], flashcards: [], limitations: [], rejectedCitations: 0, rejectedItems: 0, evidence: [E1], highlights: [] };
const saved = await artifacts.saveStudioArtifact({ output: "quiz", title: " 灯塔 · 测验 ", scope: "当前文档", provider: "本机模型", result: baseResult, highlightSources: {} }, 1000);
ok("新产物：去空白的标题、空的作答记录", saved.title === "灯塔 · 测验" && JSON.stringify(saved.quizAnswers) === "{}" && JSON.stringify(saved.cardDecisions) === "{}");
const updated = await artifacts.updateStudioArtifact(saved.id, { quizAnswer: { index: 0, answer: { outcome: "wrong", picked: 0, text: "" } } });
ok("记作答结果，立即写盘", updated.quizAnswers["0"].outcome === "wrong" && JSON.parse(files.get("studio.json")).artifacts[0].quizAnswers["0"].picked === 0);
ok("产物不存在时不写", (await artifacts.updateStudioArtifact("missing", { cardDecision: { index: 0, decision: "added" } })) === null);
for (let index = 0; index < artifacts.MAX_ARTIFACTS; index += 1) {
  await artifacts.saveStudioArtifact({ output: "quiz", title: `第 ${index} 份`, scope: "s", provider: "p", result: baseResult, highlightSources: {} }, 2000 + index);
}
const all = await artifacts.readStudioArtifacts();
ok("超过上限时删掉最早的；最新的在前", all.length === artifacts.MAX_ARTIFACTS && !all.some((item) => item.id === saved.id) && all[0].title === `第 ${artifacts.MAX_ARTIFACTS - 1} 份`);
ok("删除产物", (await artifacts.deleteStudioArtifact(all[0].id)) && (await artifacts.readStudioArtifacts()).length === artifacts.MAX_ARTIFACTS - 1);
const broken = JSON.parse(files.get("studio.json"));
broken.artifacts[0].cardDecisions = { 0: "maybe" };
files.set("studio.json", JSON.stringify(broken));
let invalid = null;
try { await artifacts.readStudioArtifacts(); } catch (error) { invalid = error; }
ok("磁盘上的产物格式不对时拒绝读入", invalid instanceof artifacts.StudioStorageError);
files.delete("studio.json");
const nullPdf = await studyCards.createStudyCards([{ front: "问", back: "答", origin: "quiz", source: { ...evidenceSource.sourceFromEvidence(E1) } }]);
ok("证据出处的 pdf 为 null 时也能存成卡片", nullPdf.created.length === 1 && !("pdf" in nullPdf.created[0].source));
files.delete("cards.json");

console.log("\n工作室面板\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent", "MouseEvent"] });
const READY = { kind: "ready", counts: { discoveredFiles: 2, supportedFiles: 2, processedFiles: 2, failedFiles: 0 } };
const AVAILABLE = { available: true, provider: { kind: "openaiCompatible", label: "本机模型", model: "qwen" }, version: null, detail: "已配置" };
const state = {};
const reset = (overrides = {}) => (files.delete("cards.json"), Object.assign(state, {
  readingStatus: AVAILABLE, libraryStatus: AVAILABLE, ensured: [], prepares: [], generates: [], cancels: [], opened: [], saved: [], confirms: 0,
  annotations: [annotation("ann-1", "大潮出现在朔望日。", { note: "考试重点", updatedAt: 5 }), annotation("ann-2", "小潮出现在上下弦月。", { updatedAt: 9 })],
  ...overrides,
}));
const stored = (output) => storedArtifacts().find((item) => item.output === output);
const packetFor = (requestId, input) => {
  const highlights = input.source.kind === "highlights" ? input.source.items : [];
  return {
    requestId, output: input.output, count: input.count, task: input.source.kind === "libraries" ? "knowledgeCheck" : "reading",
    evidence: input.source.kind === "highlights" ? [] : [E1, E2], highlights,
    coverage: input.source.kind === "highlights" ? [] : [{ fileName: "灯塔.md", path: "/private/library/灯塔.md", sections: 5, chunks: 9, sampledSections: 2, sampledChunks: 2 }],
    gaps: [{ kind: "budget", detail: "范围内共 9 个正文片段，超过单次发送上限；按章节均匀抽取了 2 个" }],
    estimatedTokens: 1234, totalTokens: 5678, budgetTokens: 12000, maxOutputTokens: 16000,
  };
};
const usage = { inputTokens: 300, outputTokens: 40, cachedInputTokens: 0, cacheWriteInputTokens: null, reasoningOutputTokens: null, totalTokens: 340 };
const resultFor = (requestId) => {
  const packet = state.prepares.find((item) => item.requestId === requestId);
  const base = { requestId, output: packet.input.output, providerInfo: AVAILABLE.provider, usage, summary: null, quiz: [], flashcards: [], limitations: [], rejectedCitations: 1, rejectedItems: 0, evidence: packet.input.source.kind === "highlights" ? [] : [E1, E2], highlights: packet.input.source.kind === "highlights" ? packet.input.source.items : [] };
  if (packet.input.output === "summary") return { ...base, summary: { oneSentence: { text: "灯塔用光和声引导船只。", citations: [{ evidenceId: "e1", quote: "闪光周期" }] }, paragraph: [{ text: "雾天改用雾笛。", citations: [{ evidenceId: "e2", quote: "改用雾笛" }] }], chapters: [{ title: "航标", sentences: [{ text: "没有出处。", citations: [] }] }] } };
  if (packet.input.output === "quiz") return { ...base, quiz: [choice, { ...choice, question: "第二题：灯塔怎样区分航道？" }, { kind: "short", question: "雾天灯塔怎么提示船只？", options: [], answerIndex: null, answer: "改用雾笛", explanation: "原文第二段。", citations: [{ evidenceId: "e2", quote: "改用雾笛" }] }] };
  return { ...base, flashcards: [
    { front: "大潮出现在什么时候？", back: "朔望日。", citations: [{ evidenceId: "ann-1", quote: "朔望日" }] },
    { front: "小潮出现在什么时候？", back: "上下弦月。", citations: [] },
  ] };
};
const fakeApi = {
  knowledgeLibraries: async () => [{ id: "lib-a", name: "资料", paused: false, scan: READY }],
  readingAiStatus: async () => structuredClone(state.readingStatus),
  libraryQaStatus: async () => structuredClone(state.libraryStatus),
  modelSettingsGet: async () => ({ settings: { version: 1, profiles: [{ id: "local", label: "本机模型", kind: "openaiCompatible", baseUrl: "http://127.0.0.1:8080/v1", model: "qwen", proxy: null, requiresKey: false }], assignments: { reading: "local", knowledgeCheck: "local" } }, keys: {} }),
  studioPrepare: async (requestId, input) => { state.prepares.push({ requestId, input: structuredClone(input) }); return packetFor(requestId, input); },
  studioGenerate: async (requestId) => { state.generates.push(requestId); return resultFor(requestId); },
  cancelReadingAi: async (requestId) => { state.cancels.push(requestId); },
  saveTextFile: async (path, content) => { state.saved.push({ path, content }); },
};
const { StudioPanel } = loadTs("src/components/StudioPanel.tsx", {
  "@tauri-apps/plugin-dialog": { confirm: async () => { state.confirms += 1; return true; }, save: async () => "/tmp/产物.md" },
  "../lib/annotations": { readAnnotations: async () => structuredClone(state.annotations) },
  "../lib/api": { api: fakeApi },
  "../lib/knowledgeService": { knowledgeEnsureDocument: async (path, options) => { state.ensured.push({ path, priority: options?.priority }); return {}; } },
  "../lib/modelSettings": modelSettings,
  "../lib/studio": studio,
  "../lib/studioArtifacts": artifacts,
  "../lib/studyCards": studyCards,
  "../lib/libraryQa": libraryQa,
});

const { createRoot } = await import("react-dom/client");
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
let host;
let root;
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
const radio = (label) => [...host.querySelectorAll("label")].find((item) => item.textContent?.includes(label))?.querySelector("input");
const click = async (element) => { await act(async () => { element?.click(); }); await settle(); };
const setValue = async (element, value) => {
  const prototype = element.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
};
const mount = async (props = {}) => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(StudioPanel, {
      currentPath: "/private/library/灯塔.md",
      openPaths: ["/private/library/灯塔.md", "/private/library/潮汐.md"],
      onClose: () => {},
      onOpenSource: async (source, options) => { state.opened.push({ source, options }); return true; },
      ...props,
    }));
  });
  await settle();
};
const cards = () => JSON.parse(files.get("cards.json") ?? "{\"cards\":[]}").cards;
const storedArtifacts = () => JSON.parse(files.get("studio.json") ?? "{\"artifacts\":[]}").artifacts;

// 1. 摘要：准备材料 → 看范围与用量 → 生成 → 点出处
reset();
await mount();
ok("默认：分层摘要、当前文档", radio("分层摘要")?.checked && radio("当前文档")?.checked);
ok("说明写出材料会发给哪个模型", text().includes("本机模型「本机模型」") && text().includes("不离开这台电脑"));
await click(button("准备材料"));
ok("先等文档提取完成，再只在本机准备", state.ensured.length === 1 && state.ensured[0].path === "/private/library/灯塔.md" && state.ensured[0].priority === true && state.generates.length === 0);
ok("准备请求：类型、文档范围、摘要不带数量", JSON.stringify(state.prepares[0].input) === JSON.stringify({ output: "summary", source: { kind: "documents", paths: ["/private/library/灯塔.md"] }, count: 0 }));
ok("生成前显示范围、覆盖与用量预算", text().includes("当前文档 · 灯塔.md") && text().includes("按章节抽取 2 / 9 个片段，覆盖 2 / 5 个章节") && text().includes("输入约 1,234 tokens（单次上限 12,000，范围内共约 5,678）") && text().includes("输出最多 16,000 tokens"));
ok("显示抽样缺口", text().includes("按章节均匀抽取了 2 个"));
await click(radio("测验"));
ok("改了类型后必须重新准备", text().includes("必须重新准备材料") && button("确认发送并生成")?.disabled === true);
await click(radio("分层摘要"));
await click(button("确认发送并生成分层摘要"));
ok("生成只带 requestId", state.generates.length === 1 && state.generates[0] === state.prepares[0].requestId);
ok("生成结果存成产物", storedArtifacts().length === 1 && storedArtifacts()[0].title === "灯塔.md · 分层摘要" && storedArtifacts()[0].scope === "当前文档 · 灯塔.md" && storedArtifacts()[0].provider === "本机模型 · qwen");
ok("分层显示：一句话、一段话、逐章节", text().includes("一句话") && text().includes("灯塔用光和声引导船只。") && text().includes("逐章节") && text().includes("航标"));
ok("没有出处的句子标「无出处」，写明丢弃的引用与用量", host.querySelectorAll(".omi-library-qa-nocite").length === 1 && text().includes("已丢弃 1 处") && text().includes("输入 300"));
await click(host.querySelector(".omi-library-qa-cite"));
ok("点出处回到原文并定位到引文", state.opened.length === 1 && state.opened[0].source.quote === "闪光周期" && state.opened[0].options?.focusExpectedHash === "hash-e1");
await click(button("导出 Markdown"));
ok("导出 Markdown", state.saved.length === 1 && state.saved[0].content.startsWith("# 灯塔.md · 分层摘要") && state.saved[0].content.includes("[E1]"));

// 2. 测验：答错的自动进复习，答对的不进
reset();
await mount();
await click(radio("测验"));
const countInput = host.querySelector(".omi-studio-count input");
await setValue(countInput, "4");
await click(button("准备材料"));
ok("测验带题数", state.prepares[0].input.count === 4 && state.prepares[0].input.output === "quiz");
await click(button("确认发送并生成测验"));
const quizItems = [...host.querySelectorAll(".omi-studio-quiz > li")];
ok("显示三道题", quizItems.length === 3 && text().includes("已答 0/3"));
await click([...quizItems[0].querySelectorAll(".omi-studio-options button")][0]);
const quizArtifact = stored("quiz");
ok("答错：显示答案与出处，自动加入复习", text().includes("答错了，已加入复习") && quizItems[0].textContent.includes("答案：B. 闪光周期") && quizItems[0].textContent.includes("灯塔.md · 航标"));
ok("错题卡写进 cards.json，带原文出处", cards().length === 1 && cards()[0].origin === "quiz" && cards()[0].originId === `quiz:${quizArtifact.id}#0` && cards()[0].source.path === E1.path);
ok("作答结果写进产物", quizArtifact.quizAnswers["0"].outcome === "wrong" && quizArtifact.quizAnswers["0"].picked === 0);
await click([...host.querySelectorAll(".omi-studio-quiz > li")[1].querySelectorAll(".omi-studio-options button")][1]);
ok("答对：不加入复习", text().includes("答对了。") && cards().length === 1);
const shortItem = host.querySelectorAll(".omi-studio-quiz > li")[2];
await setValue(shortItem.querySelector("textarea"), "敲钟");
await click(button("看答案"));
ok("简答题：先看答案，再自评", text().includes("对照答案，你答对了吗？") && shortItem.textContent.includes("改用雾笛"));
await click(button("答错了"));
ok("简答自评答错也进复习，并记下写的答案", cards().length === 2 && stored("quiz").quizAnswers["2"].text === "敲钟" && text().includes("已答 3/3 · 答对 1"));

// 3. 闪卡：用划线生成，逐张确认，可以改写
reset();
await mount();
await click(radio("闪卡"));
await click(radio("我的划线"));
await click(radio("最近的"));
await click(button("准备材料"));
const prepared = state.prepares[0].input;
ok("划线来源：最近的划线按时间倒序，带想法", prepared.source.kind === "highlights" && prepared.source.items.map((item) => item.id).join(",") === "ann-2,ann-1" && prepared.source.items[1].note === "考试重点" && state.ensured.length === 0);
ok("显示划线条数", text().includes("2 条划线，来自 1 篇文档") && text().includes("我的划线 · 2 条"));
await click(button("确认发送并生成闪卡"));
ok("闪卡不会自动进复习", cards().length === 0 && text().includes("共 2 张 · 已加入 0"));
await click(button("改写"));
await setValue(host.querySelector(".omi-studio-cards textarea"), "大潮在农历哪几天？");
await click(button("加入复习"));
const flashArtifact = stored("flashcards");
ok("确认后才加入，用改写后的正面，出处指回标注", cards().length === 1 && cards()[0].front === "大潮在农历哪几天？" && cards()[0].origin === "flashcard" && cards()[0].originId === `flashcard:${flashArtifact.id}#0` && cards()[0].source.annotationId === "ann-1");
await click(button("跳过"));
ok("跳过的不加入，处理结果写进产物", cards().length === 1 && flashArtifact.cardDecisions["0"] === "added" && stored("flashcards").cardDecisions["1"] === "skipped" && text().includes("已跳过"));
await click(button("改为加入"));
ok("跳过后可以改为加入", cards().length === 2 && stored("flashcards").cardDecisions["1"] === "added");

// 4. 产物列表与从首页打开
await click(button("产物"));
ok("产物列表：最新的在前", host.querySelectorAll(".omi-studio-history li").length === 3 && host.querySelector(".omi-studio-history li")?.textContent.includes("最近的划线 · 闪卡"));
await click(button("删除"));
ok("删除前确认，删除后列表减少，已加入的卡片保留", state.confirms === 1 && storedArtifacts().length === 2 && cards().length === 2);
const firstId = storedArtifacts().find((item) => item.output === "summary").id;
await mount({ artifactId: firstId });
ok("给了产物 id 时直接打开那份产物", text().includes("灯塔.md · 分层摘要") && text().includes("灯塔用光和声引导船只。"));

// 5. 范围：几篇文档、知识库；没有模型时不能生成
reset({ libraryStatus: { available: false, provider: AVAILABLE.provider, version: null, detail: "「知识库」任务没有可用的模型" } });
await mount();
await click(radio("几篇已打开的文档"));
await click(button("准备材料"));
ok("几篇文档：逐篇提取，再一起准备", state.ensured.map((item) => item.path).join(",") === "/private/library/灯塔.md,/private/library/潮汐.md" && state.prepares[0].input.source.paths.length === 2);
await click(radio("知识库"));
await click(button("准备材料"));
ok("知识库范围用知识库 id", JSON.stringify(state.prepares[1].input.source) === JSON.stringify({ kind: "libraries", libraryIds: ["lib-a"] }));
ok("知识库任务没有模型时说明原因，不显示生成按钮", text().includes("没有可用的模型：不能生成。") && text().includes("「知识库」任务没有可用的模型") && !button("确认发送并生成"));
await mount({ currentPath: null, openPaths: [] });
ok("没有打开文档时，当前文档与几篇文档不可选，默认知识库", radio("当前文档")?.disabled && radio("几篇已打开的文档")?.disabled && radio("知识库")?.checked);

await act(async () => { root.unmount(); });
finish();
