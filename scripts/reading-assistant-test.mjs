// Focused behavioural checks for the reading AI panel. The component is
// loaded from its real TSX source; the transport is replaced with a small
// deterministic fake so no model call is made during the test suite.
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const state = {
  runCalls: 0,
  lastTask: null,
  presetEdits: 0,
  cancelCalls: 0,
  saveCalls: 0,
  cardCalls: 0,
  closeCalls: 0,
  failRun: false,
  failSave: false,
  failCancel: false,
  failHistory: false,
  deferredRun: null,
  deferredCard: null,
  analyses: [],
  draftEvents: [],
  busyEvents: [],
  openedSources: [],
};

const source = {
  path: "/notes/reading.md",
  quote: "一个系统要先把问题定义清楚，再选择解决方案。",
  start: 10,
  end: 31,
  prefix: "前文说明背景。",
  suffix: "后文讨论边界。",
  heading: "## 问题定义",
  annotationId: "annotation-reading-1",
};

const pdfSource = (page, documentHash = "a".repeat(64), textSource = "text") => ({
  ...source,
  path: "/notes/reading.pdf",
  annotationId: undefined,
  pdf: {
    page,
    documentHash,
    textSource,
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
  },
});

const makeResponse = (task) => ({
  requestId: task.requestId,
  provider: "codex",
  result: {
    answer: task.mode === "ask" ? "关键意思是先定义问题，再选择方案。" : "你的理解抓住了主要顺序。",
    claims: [
      { kind: "source", text: "原文明确提出了先后顺序。", evidence: ["一个系统要先把问题定义清楚"] },
      { kind: "interpretation", text: "这里强调的是决策前的澄清。", evidence: ["再选择解决方案"] },
      { kind: "inference", text: "这不等于任何问题都只能有一个方案。", evidence: [] },
    ],
    checks: task.mode === "check" ? [
      { kind: "correct", text: "你理解了先后关系。", evidence: ["先把问题定义清楚"], suggestion: "保留这个核心。" },
      { kind: "missing", text: "还可以说明后文的适用边界。", evidence: ["后文讨论边界"], suggestion: "回看后文。" },
    ] : [],
    questions: ["这个方法在信息不完整时怎么办？"],
    limitations: ["当前摘录没有提供具体案例。"],
  },
});

const realReadingAi = loadTs("src/lib/readingAi.ts", {
  "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: {} } }),
  "./storageValidators": loadTs("src/lib/storageValidators.ts"),
  "./annotations": {},
});

const fakeReadingAi = {
  validateResponse: (_task, value) => value,
  sameSourcePage: realReadingAi.sameSourcePage,
  readReadingAnalyses: async (key) => {
    if (state.failHistory) throw new Error("模拟历史读取失败");
    return key === undefined
    ? state.analyses
    : state.analyses.filter((item) => item.task.source.annotationId === key);
  },
  saveReadingAnalysis: async (task, response) => {
    state.saveCalls += 1;
    if (state.failSave) throw new Error("模拟本地写入失败");
    const analysis = { id: `${task.requestId}-saved`, task, response, createdAt: Date.now() };
    state.analyses = [analysis, ...state.analyses.filter((item) => item.id !== analysis.id)];
    return analysis;
  },
  saveAnalysisToCard: async (id) => {
    state.cardCalls += 1;
    if (state.deferredCard) return state.deferredCard.promise;
    return { id: `card-${id}` };
  },
};

const fakeTransport = {
  readingAiStatus: async () => (state.unavailable
    ? { available: false, provider: { kind: "anthropic", label: "我的 Claude", model: "claude-opus-5-5" }, version: null, detail: "钥匙串里没有这个配置的 API key" }
    : { available: true, provider: { kind: "codex", label: "Codex CLI", model: null }, version: "test", detail: "已连接" }),
  modelSettingsGet: async () => state.modelView,
  runReadingAi: async (task) => {
    state.runCalls += 1;
    state.lastTask = task;
    if (state.deferredRun) return state.deferredRun.promise;
    if (state.failRun) throw new Error("模拟网络失败");
    return makeResponse(task);
  },
  cancelReadingAi: async () => {
    state.cancelCalls += 1;
    if (state.failCancel) throw new Error("模拟取消失败");
  },
};

const dom = installDom({
  globals: ["HTMLTextAreaElement", "HTMLInputElement", "Event", "MouseEvent", "KeyboardEvent", "Range"],
});
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
dom.window.confirm = () => true;

const dialog = { confirm: async () => true };
const presetList = [];
const componentModule = loadTs("src/components/ReadingAssistant.tsx", {
  "../lib/readingAi": fakeReadingAi,
  "../lib/api": { api: fakeTransport },
  "../lib/readingAiTypes": {},
  "../lib/modelSettings": loadTs("src/lib/modelSettings.ts"),
  // 列表在测试末尾才填入；前面的用例与没有预设动作时一致。
  "../lib/readingPresets": { useReadingPresets: () => ({ presets: presetList, loaded: true, error: null }) },
  "@tauri-apps/plugin-dialog": dialog,
});
const ReadingAssistant = componentModule.ReadingAssistant ?? componentModule.default;
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const { createRoot } = await import("react-dom/client");
let root = createRoot(host);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const render = async (launch = { source, mode: "ask" }) => {
  await act(async () => {
    root.render(React.createElement(ReadingAssistant, {
      launch,
      onClose: () => { state.closeCalls += 1; },
      onOpenSource: async (nextSource) => { state.openedSources.push(nextSource); return true; },
      onDraftChange: (dirty) => state.draftEvents.push(dirty),
      onBusyChange: (busy) => state.busyEvents.push(busy),
      onOpenModelSettings: () => { state.modelSettingsOpened = (state.modelSettingsOpened ?? 0) + 1; },
      onEditPresets: presetList.length > 0 ? () => { state.presetEdits += 1; } : undefined,
    }));
    await tick();
  });
};
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
const fill = async (element, value) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick();
  });
};
const deferred = () => {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
};

console.log("\nReading AI panel\n");
state.analyses = [];
state.runCalls = state.saveCalls = 0;
await render();
const question = host.querySelector("textarea[aria-label='我的问题']");
await fill(question, "为什么要先定义问题？");
await act(async () => { button("发送问答")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("成功结果显示原文明确、AI解释和额外推断", text().includes("原文明确") && text().includes("AI 解释") && text().includes("额外推断"));
ok("结果显示可定位出处", text().includes("出处：一个系统要先把问题定义清楚"));
ok("结果显示核验边界提示", text().includes("出处可定位，不代表观点已被外部核验"));
ok("成功后保存分析", state.saveCalls === 1 && state.analyses.length === 1);
await act(async () => { button("出处：一个系统要先把问题定义清楚")?.click(); await tick(); });
ok("唯一出处计算精确子锚点", state.openedSources.at(-1)?.quote === "一个系统要先把问题定义清楚" && state.openedSources.at(-1)?.end - state.openedSources.at(-1)?.start === "一个系统要先把问题定义清楚".length);
ok("成功提交后保留原问题但不再标记为未提交", host.querySelector("textarea[aria-label='我的问题']")?.value === "为什么要先定义问题？" && state.draftEvents.at(-1) === false);
ok("没有 providerInfo 的回答按 Codex 显示，用量写未知", text().includes("由 Codex 回答 · 用量未知"));
ok("没有模型设置时，发送说明指向 Codex", text().includes("提交给你已登录的 Codex（OpenAI）"));

console.log("\nReading AI model access\n");
state.modelView = {
  settings: {
    version: 1,
    profiles: [{ id: "ollama", label: "Ollama", kind: "openaiCompatible", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3", proxy: null, requiresKey: false }],
    assignments: { reading: "ollama", knowledgeCheck: "codex" },
  },
  keys: {},
};
// 宿主用 key 换新面板；这里同样卸载重建，让面板重新读取设置。
await act(async () => { root.unmount(); await tick(); });
root = createRoot(host);
await render({ source: { ...source, annotationId: "annotation-reading-local" }, mode: "ask" });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("本机模型的发送说明写明不离开这台电脑", text().includes("本机模型「Ollama」（127.0.0.1:11434，不离开这台电脑）"));
state.modelView = undefined;

state.unavailable = true;
const runsBeforeUnavailable = state.runCalls;
await render({ source: { ...source, annotationId: "annotation-reading-unavailable" }, mode: "ask" });
await fill(host.querySelector("textarea[aria-label='我的问题']"), "没有 key 时会怎样？");
await act(async () => { button("发送问答")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("模型不可用时写明是哪个配置，并且不发请求", text().includes("阅读 AI 当前不可用（我的 Claude）") && state.runCalls === runsBeforeUnavailable);
await act(async () => { button("打开模型设置")?.click(); await tick(); });
ok("不可用提示可以打开模型设置", state.modelSettingsOpened === 1);
state.unavailable = false;

await render({ source: { ...source, annotationId: "annotation-reading-check" }, mode: "check", understanding: "我理解为先有方案，再想问题。" });
await act(async () => { button("检查我的理解")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("理解检查保留原话", text().includes("我理解为先有方案，再想问题。"));
ok("理解检查显示正确与遗漏", text().includes("理解正确") && text().includes("遗漏了什么"));

state.failRun = true;
await render({ source: { ...source, annotationId: "annotation-reading-fail" }, mode: "ask" });
const failedQuestion = host.querySelector("textarea[aria-label='我的问题']");
await fill(failedQuestion, "这次会失败吗？");
await act(async () => { button("发送问答")?.click(); await tick(); });
ok("失败时保留输入并显示重试提示", host.querySelector("textarea[aria-label='我的问题']")?.value === "这次会失败吗？" && text().includes("输入已保留"));
state.failRun = false;

state.failSave = true;
await render({ source: { ...source, annotationId: "annotation-reading-save" }, mode: "ask" });
const saveQuestion = host.querySelector("textarea[aria-label='我的问题']");
await fill(saveQuestion, "保存失败后怎么办？");
const runsBeforeSaveRetry = state.runCalls;
await act(async () => { button("发送问答")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("保存失败仍显示 AI 结果", text().includes("关键意思是先定义问题"));
ok("本地保存失败保留待保存状态", text().includes("可以直接重试保存") && state.draftEvents.at(-1) === true);
ok("待保存分析禁止直接生成卡片", button("先保存分析")?.disabled === true);
const savesBeforeRetry = state.saveCalls;
state.failSave = false;
await act(async () => { button("重试保存分析")?.click(); await tick(); });
ok("保存重试不重复调用模型", state.runCalls === runsBeforeSaveRetry + 1 && state.saveCalls === savesBeforeRetry + 1);

state.deferredRun = deferred();
await render({ source: { ...source, annotationId: "annotation-reading-cancel" }, mode: "ask" });
const cancelQuestion = host.querySelector("textarea[aria-label='我的问题']");
await fill(cancelQuestion, "取消后不应接收结果");
await act(async () => { button("发送问答")?.click(); await tick(); });
state.failCancel = true;
await act(async () => { button("取消请求")?.click(); await tick(); });
ok("取消失败不伪造成功状态", text().includes("取消请求失败") && button("取消请求") !== undefined);
state.failCancel = false;
await act(async () => { button("取消请求")?.click(); await tick(); });
state.deferredRun.resolve(makeResponse({ requestId: "late", source, mode: "ask", question: "晚到" }));
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("取消后忽略迟到结果", !text().includes("关键意思是先定义问题") && state.cancelCalls > 0);
state.deferredRun = null;

state.deferredRun = deferred();
await render({ source: { ...source, annotationId: "annotation-reading-unmount" }, mode: "ask" });
const unmountQuestion = host.querySelector("textarea[aria-label='我的问题']");
await fill(unmountQuestion, "卸载时也要取消");
await act(async () => { button("发送问答")?.click(); await tick(); });
const cancelCallsBeforeUnmount = state.cancelCalls;
await act(async () => { root.unmount(); await tick(); });
ok("卸载仍取消活动请求", state.cancelCalls > cancelCallsBeforeUnmount);
state.deferredRun.resolve(makeResponse({ requestId: "unmount-late", source, mode: "ask", question: "卸载后" }));
state.deferredRun = null;
root = createRoot(host);

const historicalSource = { ...source, quote: "历史快照引用", path: "/notes/historical.md", annotationId: source.annotationId };
const historicalTask = { requestId: "history-1", source: historicalSource, mode: "check", understanding: "这是历史时的理解。" };
state.analyses = [{ id: "history-special", task: historicalTask, response: makeResponse(historicalTask), createdAt: Date.now() }];
await render({ source, mode: "ask" });
ok("历史分析按原任务来源显示", text().includes("历史分析") && host.querySelector("button.omi-reading-history-item") !== null);
await act(async () => { host.querySelector("button.omi-reading-history-item")?.click(); await tick(); });
await act(async () => { button("出处：")?.click(); await tick(); });
ok("历史引用定位使用当时的来源快照", state.openedSources.at(-1)?.quote === historicalSource.quote && text().includes("这是历史时的理解"));

const sameNoId = { ...source, annotationId: undefined, quote: "无 id 的目标引用" };
const otherNoId = { ...source, annotationId: undefined, path: "/other.md", quote: "其他文件引用" };
state.analyses = [
  { id: "same-no-id", task: { requestId: "same-no-id", source: sameNoId, mode: "ask", question: "目标" }, response: makeResponse({ requestId: "same-no-id", source: sameNoId, mode: "ask", question: "目标" }), createdAt: Date.now() },
  { id: "other-no-id", task: { requestId: "other-no-id", source: otherNoId, mode: "ask", question: "其他" }, response: makeResponse({ requestId: "other-no-id", source: otherNoId, mode: "ask", question: "其他" }), createdAt: Date.now() - 1 },
];
await render({ source: sameNoId, mode: "ask" });
ok("无 annotationId 时只显示同文件同摘录历史", host.querySelectorAll("button.omi-reading-history-item").length === 1);

const pdfPageOne = pdfSource(1);
const pdfPageTwo = pdfSource(2);
const pdfOtherRevision = pdfSource(1, "b".repeat(64));
const pdfHistory = (id, itemSource, question) => {
  const task = { requestId: id, source: itemSource, mode: "ask", question };
  return { id, task, response: makeResponse(task), createdAt: Date.now() };
};
state.analyses = [
  pdfHistory("pdf-page-two", pdfPageTwo, "第二页历史"),
  pdfHistory("pdf-other-revision", pdfOtherRevision, "另一版本历史"),
  // 同页同 hash、只有文字层来源不同 —— 原生文字层与 OCR 文字层的
  // 字符偏移完全对不上，混进同一份历史就会定位到错误的位置。
  pdfHistory("pdf-other-source", pdfSource(1, "a".repeat(64), "ocr"), "另一文字来源历史"),
  pdfHistory("pdf-page-one", pdfPageOne, "第一页历史"),
];
await render({ source: pdfPageOne, mode: "ask" });
ok("PDF 历史按页和文档 hash 隔离", host.querySelectorAll("button.omi-reading-history-item").length === 1 && text().includes("第一页历史") && !text().includes("第二页历史") && !text().includes("另一版本历史"));
ok("PDF 历史也按文字层来源隔离（原生文字层 ≠ OCR 文字层）",
  host.querySelectorAll("button.omi-reading-history-item").length === 1 && !text().includes("另一文字来源历史"),
  text().slice(0, 160));

const ocrSource = pdfSource(3, "c".repeat(64), "ocr");
await render({ source: ocrSource, mode: "ask" });
ok("OCR 来源显示识别标识和核对提示", text().includes("第 3 页 · OCR 识别") && text().includes("OCR 识别，可能有错字"));

state.analyses = [{ id: "history-final", task: { requestId: "history-final", source, mode: "ask", question: "历史" }, response: makeResponse({ requestId: "history-final", source, mode: "ask", question: "历史" }), createdAt: Date.now() }];
await render({ source, mode: "ask" });
ok("历史分析可选择并显示", text().includes("这段的历史分析") && host.querySelector("button.omi-reading-history-item") !== null);
await act(async () => { host.querySelector("button.omi-reading-history-item")?.click(); await tick(); });
ok("历史选择显示历史结果", text().includes("本次结果") && text().includes("原文明确"));

const autoTask = { requestId: "auto-history", source, mode: "ask", question: "自动打开的历史问题" };
state.analyses = [{ id: "auto-history", task: autoTask, response: makeResponse(autoTask), createdAt: Date.now() }];
await render({ source, mode: "ask" });
const draftBeforeAutoOpen = host.querySelector("textarea[aria-label='我的问题']");
await fill(draftBeforeAutoOpen, "保留当前输入，不应重新调用 AI");
const runCallsBeforeAutoOpen = state.runCalls;
await render({ source, mode: "ask", analysisId: "auto-history" });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("指定历史分析自动显示", text().includes("自动打开的历史问题") && text().includes("本次结果"));
ok("自动打开历史不覆盖输入且不重调 AI", host.querySelector("textarea[aria-label='我的问题']")?.value === "保留当前输入，不应重新调用 AI" && state.runCalls === runCallsBeforeAutoOpen);

state.failHistory = true;
await render({ source: { ...source, annotationId: "annotation-history-error" }, mode: "ask" });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("历史读取失败可见且不伪造无历史", text().includes("历史分析读取失败") && !text().includes("还没有历史分析"));
state.failHistory = false;

const cardWait = deferred();
state.deferredCard = cardWait;
await render({ source, mode: "ask" });
await act(async () => { host.querySelector("button.omi-reading-history-item")?.click(); await tick(); });
await act(async () => { button("保存到思考卡片")?.click(); await tick(); });
ok("保存思考卡片期间上报忙碌状态", state.busyEvents.at(-1) === true);
cardWait.resolve({ id: "card-final" });
state.deferredCard = null;
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("保存思考卡片完成后显示已保存", text().includes("已保存为思考卡片"));

const dialogMessages = [];
dialog.confirm = async (message) => { dialogMessages.push(message); return false; };
state.failSave = true;
await render({ source: { ...source, annotationId: "annotation-reading-resend" }, mode: "ask" });
await fill(host.querySelector("textarea[aria-label='我的问题']"), "保存失败后重发？");
await act(async () => { button("发送问答")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
const runsBeforeResend = state.runCalls;
await act(async () => { button("发送问答")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("待保存分析重新发送前要求确认", dialogMessages.at(-1) === "当前分析还没有保存到本地，重新发送会放弃这份结果，确定继续吗？");
ok("拒绝确认时不重新调用模型且保留待保存结果", state.runCalls === runsBeforeResend && button("重试保存分析") !== undefined);
state.failSave = false;
dialog.confirm = async () => true;

state.analyses = [];
await render({ source: { ...source, annotationId: "annotation-reading-trim" }, mode: "ask" });
await fill(host.querySelector("textarea[aria-label='我的问题']"), "末尾带空白的问题  \n");
await act(async () => { button("发送问答")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("发送后末尾空白不算未提交草稿", state.draftEvents.at(-1) === false);

const closesBeforeIme = state.closeCalls;
const imeBox = host.querySelector("textarea[aria-label='我的问题']");
await act(async () => { imeBox.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true })); await tick(); });
ok("输入法组合中的 Esc 不关闭面板", state.closeCalls === closesBeforeIme);
await act(async () => { imeBox.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await tick(); });
ok("普通 Esc 关闭面板", state.closeCalls === closesBeforeIme + 1);

const historyTask = (id, question) => ({ requestId: id, source, mode: "ask", question });
state.analyses = [
  { id: "card-a", task: historyTask("card-a", "历史甲"), response: makeResponse(historyTask("card-a", "历史甲")), createdAt: Date.now() },
  { id: "card-b", task: historyTask("card-b", "历史乙"), response: makeResponse(historyTask("card-b", "历史乙")), createdAt: Date.now() - 1 },
];
await render({ source: { ...source }, mode: "ask" });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
const historyButton = (label) => [...host.querySelectorAll("button.omi-reading-history-item")].find((item) => item.textContent?.includes(label));
const switchCard = deferred();
state.deferredCard = switchCard;
await act(async () => { historyButton("历史甲")?.click(); await tick(); });
await act(async () => { button("保存到思考卡片")?.click(); await tick(); });
await act(async () => { historyButton("历史乙")?.click(); await tick(); });
switchCard.resolve({ id: "card-for-a" });
state.deferredCard = null;
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("保存卡片期间切换历史不误标新分析", host.querySelector(".omi-reading-history-item.is-active")?.textContent?.includes("历史乙") && button("保存到思考卡片") !== undefined && !text().includes("已保存为思考卡片"));
await act(async () => { historyButton("历史甲")?.click(); await tick(); });
ok("切回原分析显示已保存为卡片", text().includes("已保存为思考卡片"));

console.log("\nReading AI presets\n");
const remount = async (launch) => {
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await render(launch);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
};
state.analyses = [];
ok("没有预设动作时不显示动作行", !host.querySelector(".omi-reading-presets"));
let runsBefore = state.runCalls;
await remount({ source: { ...source, annotationId: "preset-auto" }, mode: "ask", question: "用一句话解释这段。", autoSubmit: true });
ok("工具条的预设动作打开面板后立即发送", state.runCalls === runsBefore + 1 && state.lastTask?.question === "用一句话解释这段。");
ok("预设的问题留在输入框里", host.querySelector("textarea[aria-label='我的问题']")?.value === "用一句话解释这段。");
runsBefore = state.runCalls;
await remount({ source: { ...source, annotationId: "preset-manual" }, mode: "ask", question: "只填入不发送" });
ok("没有 autoSubmit 时只填入问题，不发送", state.runCalls === runsBefore && host.querySelector("textarea[aria-label='我的问题']")?.value === "只填入不发送");

presetList.push({ id: "explain", label: "解释", prompt: "解释这段的关键意思。", pinned: true }, { id: "lookup", label: "查词", prompt: "解释这段里的生词。", pinned: false });
await remount({ source: { ...source, annotationId: "preset-chips" }, mode: "ask" });
const chips = [...host.querySelectorAll(".omi-reading-preset")].map((item) => item.textContent);
ok("面板列出全部预设动作与编辑入口", JSON.stringify(chips) === JSON.stringify(["解释", "查词", "编辑动作"]));
runsBefore = state.runCalls;
await act(async () => { button("查词")?.click(); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); });
ok("点预设动作发送它的提示词", state.runCalls === runsBefore + 1 && state.lastTask?.question === "解释这段里的生词。");
await act(async () => { button("编辑动作")?.click(); await tick(); });
ok("编辑动作打开预设编辑面板", state.presetEdits === 1);

finish();
