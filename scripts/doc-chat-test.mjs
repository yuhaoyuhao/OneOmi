// 单文档对话（A4）：记录存取规则，以及面板的检索、确认、选区提问、多轮历史和回到原文。
// 传输层换成内存假实现，不调用模型，也不读真实知识库和数据目录。
import React, { act } from "react";
import { createChecks, installDom, loadTs, readingPresetsStub } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const DOC = "/private/notes/灯塔.md";
const OTHER = "/private/notes/渡轮.md";

const disk = new Map();
const state = {};
const evidence = (id, text, extra = {}) => ({
  id, docId: "doc-1", docHash: "hash-1", extractionVersion: "v1", fileName: "灯塔.md", section: "航标", page: null, text,
  sourceKind: "original", role: "currentClaim", path: DOC, quote: text, start: 0, end: text.length, prefix: "", suffix: "", ...extra,
});
const E1 = evidence("c1", "灯塔用闪光周期区分不同航道。");
const E2 = evidence("c2", "雾天时灯塔改用雾笛。", { start: 40, end: 50 });
const READY = { available: true, provider: { kind: "openaiCompatible", label: "讯飞星火", model: "spark-x2.6" }, version: null, detail: "已配置" };
const OFFLINE = { ...READY, available: false, detail: "「讯飞星火」还没有设置 API key" };

const reset = (overrides = {}) => Object.assign(state, {
  status: READY,
  ensures: [], retrieves: [], asks: [], cancels: [], opened: [], writes: [], confirms: 0,
  confirmAnswer: true,
  ensureResult: null,
  askResult: null,
  ...overrides,
});
const answerFor = (task) => {
  const selection = task.context.kind === "selection";
  return {
    requestId: task.requestId,
    question: task.question,
    provider: "openaiCompatible",
    providerInfo: READY.provider,
    usage: { inputTokens: 200, outputTokens: 30, cachedInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: null, totalTokens: 230 },
    sentences: selection
      ? [{ text: `选区回答：${task.question}`, citations: [{ evidenceId: "selection", quote: "闪光周期" }] }]
      : [{ text: `全文回答：${task.question}`, citations: [{ evidenceId: "c1", quote: "闪光周期区分" }] }, { text: "其余未提到。", citations: [] }],
    limitations: [],
    rejectedCitations: 0,
    evidence: selection ? [] : [E1, E2].filter((item) => task.context.selectedEvidenceIds.includes(item.id)),
  };
};
const fakeApi = {
  readAppData: async (name) => ({ name, content: disk.get(name) ?? null, exists: disk.has(name) }),
  writeAppData: async (name, content) => { state.writes.push({ name, content }); disk.set(name, content); return { name, bytes: content.length }; },
  readingAiStatus: async () => structuredClone(state.status),
  modelSettingsGet: async () => ({ settings: { version: 1, profiles: [{ id: "spark", label: "讯飞星火", kind: "openaiCompatible", baseUrl: "https://maas-api.example.com/v2", model: "spark-x2.6", proxy: null, requiresKey: true }], assignments: { reading: "spark", knowledgeCheck: "codex" } }, keys: { spark: true } }),
  docChatRetrieve: async (requestId, input) => {
    state.retrieves.push({ requestId, input });
    return { requestId, question: input.question, evidence: [E1, E2], gaps: [], indexedDocuments: 1, semantic: false, estimatedTokens: 80, evidenceTokens: [50, 30] };
  },
  docChatAsk: async (task) => {
    state.asks.push(structuredClone(task));
    return state.askResult ? state.askResult(task) : answerFor(task);
  },
  cancelReadingAi: async (requestId) => { state.cancels.push(requestId); },
};

console.log("\nDoc chat rules\n");
reset();
const docChat = loadTs("src/lib/docChat.ts", { "./api": { api: fakeApi } });
const sel = (quote) => ({ path: DOC, quote, start: 3, end: 3 + quote.length, prefix: "前文", suffix: "后文", heading: "航标" });
ok("提问交给文档对话", docChat.isDocChatLaunch({ source: sel(""), mode: "ask" }) && docChat.isDocChatLaunch({ source: sel("x"), mode: "ask", question: "解释", autoSubmit: true }));
ok("检查理解和打开旧记录不交给文档对话", !docChat.isDocChatLaunch({ source: sel("x"), mode: "check" }) && !docChat.isDocChatLaunch({ source: sel("x"), mode: "ask", analysisId: "a1" }) && !docChat.isDocChatLaunch({ source: sel("x"), mode: "ask", knowledgeAnalysisId: "k1" }));
const name = docChat.docChatFileName(DOC);
ok("记录文件名稳定，只含数据目录允许的字符", /^doc-chat-[0-9a-f]{16}\.json$/.test(name) && name === docChat.docChatFileName(DOC) && name !== docChat.docChatFileName(OTHER));
const turn = (index, extra = {}) => ({ id: `t${index}`, createdAt: index, question: `问题${index}`, selection: null, answer: { ...answerFor({ requestId: `t${index}`, question: `问题${index}`, context: { kind: "passages", selectedEvidenceIds: ["c1"] } }), limitations: [`限制${index}`] }, ...extra });
const history = docChat.historyForPrompt(Array.from({ length: 9 }, (_, index) => turn(index)));
ok("只带最近 6 轮历史", history.length === 6 && history[0].question === "问题3" && history[5].question === "问题8");
ok("历史只有文字，回答包含限制说明", history[0].answer === "全文回答：问题3其余未提到。限制3" && Object.keys(history[0]).join() === "question,answer");
ok("过长的历史回答被截断", docChat.historyForPrompt([turn(1, { answer: { ...turn(1).answer, sentences: [{ text: "长".repeat(5000), citations: [] }], limitations: [] } })])[0].answer.length === 4000);
const kept = await docChat.saveDocChat(DOC, Array.from({ length: 45 }, (_, index) => turn(index)));
ok("每篇文档最多保留 40 轮", kept.length === 40 && kept[0].id === "t5" && JSON.parse(disk.get(name)).turns.length === 40);
ok("读回保存的记录", (await docChat.loadDocChat(DOC)).length === 40);
ok("没有记录时返回空列表", (await docChat.loadDocChat(OTHER)).length === 0);
let mismatch = "";
try { docChat.parseDocChatFile(JSON.stringify({ version: 1, path: OTHER, turns: [] }), DOC); } catch (error) { mismatch = error.message; }
ok("记录属于另一篇文档时拒绝读取", mismatch.includes("另一篇"));
let broken = "";
try { docChat.parseDocChatFile(JSON.stringify({ version: 1, path: DOC, turns: [{ id: "x" }] }), DOC); } catch (error) { broken = error.message; }
ok("轮次格式不对时拒绝读取", broken.includes("第 1 轮"));
disk.clear();

console.log("\nDoc chat panel\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent", "MouseEvent"] });
const presets = [
  { id: "explain", label: "解释", prompt: "用通俗的话解释这段。", pinned: true },
  { id: "translate", label: "翻译", prompt: "把这段翻译成英文。", pinned: true },
];
const { DocChatPanel } = loadTs("src/components/DocChatPanel.tsx", {
  "../lib/api": { api: fakeApi },
  "@tauri-apps/plugin-dialog": { confirm: async () => { state.confirms += 1; return state.confirmAnswer; } },
  "../lib/modelSettings": loadTs("src/lib/modelSettings.ts"),
  "../lib/evidenceSource": loadTs("src/lib/evidenceSource.ts"),
  "../lib/libraryQa": loadTs("src/lib/libraryQa.ts"),
  "../lib/docChat": docChat,
  "../lib/knowledgeService": {
    knowledgeEnsureDocument: async (path, options) => {
      state.ensures.push({ path, options });
      if (state.ensureResult) return state.ensureResult(options);
      return { id: "doc-1", status: { kind: "ready" } };
    },
  },
  "../lib/readingPresets": readingPresetsStub(presets),
});
// 🔴 react-dom 必须在 installDom 之后加载，否则 input 事件不会触发 onChange。
const { createRoot } = await import("react-dom/client");
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
let host;
let root;
let closed = 0;
let busyReports = [];
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label || item.textContent?.startsWith(label));
const click = async (element) => { await act(async () => { element?.click(); }); await settle(); };
const typeQuestion = async (value) => {
  const area = host.querySelector("#doc-chat-question");
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(area, value);
    area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
};
const mount = async (launch) => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(DocChatPanel, {
      launch,
      onClose: () => { closed += 1; },
      onOpenSource: async (source, options) => { state.opened.push({ source, options }); return true; },
      onOpenModelSettings: () => {},
      onEditPresets: () => {},
      onBusyChange: (busy) => { busyReports.push(busy); },
    }));
  });
  await settle();
};
const wholeDocument = { source: { path: DOC, quote: "", start: 0, end: 0, prefix: "", suffix: "", heading: "灯塔.md" }, mode: "ask" };
const savedTurns = () => JSON.parse(disk.get(docChat.docChatFileName(DOC)) ?? "{\"turns\":[]}").turns;

// 1. 不引用选区：提取 → 本机检索 → 确认 → 回答带出处 → 保存
reset();
await mount(wholeDocument);
ok("空对话时给出提示", text().includes("还没有对话"));
ok("说明写出片段会发给哪个服务", text().includes("讯飞星火") && text().includes("maas-api.example.com"));
ok("没写问题时不能发送", button("检索并预览")?.disabled === true);
await typeQuestion("灯塔怎么区分航道？");
await click(button("检索并预览"));
ok("先等文档提取完成，并排到队首", state.ensures.length === 1 && state.ensures[0].path === DOC && state.ensures[0].options.priority === true && state.ensures[0].options.allowPartial === false);
ok("检索范围只有当前文档", state.retrieves.length === 1 && JSON.stringify(state.retrieves[0].input) === JSON.stringify({ question: "灯塔怎么区分航道？", path: DOC, maxEvidence: 0 }));
ok("检索后先列出拟发送的片段，不调用模型", text().includes("拟发送的片段") && text().includes("灯塔用闪光周期区分不同航道。") && state.asks.length === 0);
await click(host.querySelectorAll(".omi-library-qa-evidence-list input[type=checkbox]")[1]);
ok("取消勾选后条数减少", button("确认发送")?.textContent === "确认发送 1 段");
ok("用量估算按勾选范围计算（QA-08）", text().includes("已勾选证据的输入估算约 50 tokens（全部候选约 80）"), text());
await click(button("确认发送"));
ok("只发送勾选的片段，沿用检索的 requestId", state.asks.length === 1 && state.asks[0].context.kind === "passages" && JSON.stringify(state.asks[0].context.selectedEvidenceIds) === JSON.stringify(["c1"]) && state.asks[0].requestId === state.retrieves[0].requestId);
ok("第一轮没有历史", state.asks[0].history.length === 0);
ok("回答逐句显示，无出处的句子有标记", text().includes("全文回答：灯塔怎么区分航道？") && host.querySelectorAll(".omi-library-qa-nocite").length === 1);
ok("显示回答来源与用量", text().includes("讯飞星火") && text().includes("输入 200"));
ok("对话写入当前文档的记录文件", savedTurns().length === 1 && JSON.parse(disk.get(docChat.docChatFileName(DOC))).path === DOC);
ok("发送后清空输入框", host.querySelector("#doc-chat-question").value === "");
await click(host.querySelector(".omi-library-qa-cite"));
ok("点出处回到原文并定位到引文", state.opened.at(-1)?.source.quote === "闪光周期区分" && state.opened.at(-1)?.options?.focusExpectedHash === "hash-1");

// 2. 第二轮带上第一轮的问答
await typeQuestion("那雾天呢？");
await click(button("检索并预览"));
await click(button("确认发送"));
ok("第二轮带上前一轮的问与答", state.asks.length === 2 && state.asks[1].history.length === 1 && state.asks[1].history[0].question === "灯塔怎么区分航道？" && state.asks[1].history[0].answer.startsWith("全文回答"));
ok("两轮都保存", savedTurns().length === 2);

// 3. 「不发送」：丢弃这次检索，不调用模型
await typeQuestion("第三个问题");
await click(button("检索并预览"));
await click(button("不发送"));
ok("不发送时不调用模型，也不保存", state.asks.length === 2 && savedTurns().length === 2 && !text().includes("拟发送的片段"));

// 4. 重新打开：读回记录
reset();
await mount(wholeDocument);
ok("重新打开时读回这篇文档的对话", text().includes("全文回答：灯塔怎么区分航道？") && text().includes("全文回答：那雾天呢？"));

// 5. 引用选区：不检索，直接发送选区；出处回到选区
const selectionLaunch = { source: { path: DOC, quote: "灯塔用闪光周期区分不同航道。", start: 12, end: 26, prefix: "前文", suffix: "后文", heading: "航标" }, mode: "ask" };
reset();
await mount(selectionLaunch);
ok("显示引用的选区和预设动作", text().includes("引用选区") && Boolean(button("解释")) && Boolean(button("翻译")));
await typeQuestion("这里的航道指什么？");
await click(button("发送"));
ok("选区提问不提取、不检索", state.ensures.length === 0 && state.retrieves.length === 0);
ok("发送选区原文作为材料，并带上历史", state.asks.length === 1 && state.asks[0].context.kind === "selection" && state.asks[0].context.source.quote === "灯塔用闪光周期区分不同航道。" && state.asks[0].history.length === 2);
const selectionCite = [...host.querySelectorAll(".omi-library-qa-cite")].find((item) => item.textContent === "选区");
ok("选区出处显示为「选区」", Boolean(selectionCite));
await click(selectionCite);
ok("点选区出处回到选区位置", state.opened.at(-1)?.source.start === 12 && state.opened.at(-1)?.source.quote === "灯塔用闪光周期区分不同航道。");
ok("选区随这一轮保存", savedTurns().at(-1)?.selection?.quote === "灯塔用闪光周期区分不同航道。");
await click(button("翻译"));
ok("预设动作直接发送提示词", state.asks.length === 2 && state.asks[1].question === "把这段翻译成英文。" && state.asks[1].context.kind === "selection");
await click(host.querySelector("[aria-label='不引用选区，改为检索全文']"));
ok("移除选区后改为检索全文", !host.querySelector(".omi-doc-chat-selection") && Boolean(button("检索并预览")));
await typeQuestion("全文里还讲了什么？");
await click(button("检索并预览"));
ok("移除选区后的提问走本机检索", state.retrieves.length === 1 && state.asks.length === 2);

// 6. 预设动作从选区工具条打开：自动发送一次
reset();
await mount({ ...selectionLaunch, question: "用通俗的话解释这段。", autoSubmit: true });
ok("预设动作打开后自动发送一次", state.asks.length === 1 && state.asks[0].question === "用通俗的话解释这段。" && state.asks[0].context.kind === "selection");
await settle();
ok("自动发送不会重复", state.asks.length === 1);

// 7. 没有模型：只检索并列出片段；选区问题不能发送
reset({ status: OFFLINE });
await mount(wholeDocument);
ok("离线时说明原因", text().includes("只能检索并列出相关片段") && text().includes("还没有设置 API key"));
await typeQuestion("灯塔怎么区分航道？");
await click(button("检索片段"));
ok("离线时仍在本机检索并列出片段", state.retrieves.length === 1 && text().includes("本机检索到的片段"));
ok("离线全程不调用模型", state.asks.length === 0 && !button("确认发送"));
await mount(selectionLaunch);
await typeQuestion("这里指什么？");
ok("离线时选区问题不能发送", button("发送")?.disabled === true);

// 8. 发送中取消；关闭面板时取消
reset({ askResult: () => new Promise(() => {}) });
busyReports = [];
await mount(selectionLaunch);
await typeQuestion("慢问题");
await click(button("发送"));
ok("发送中向宿主报告忙碌", busyReports.includes(true));
await click(button("取消"));
ok("取消沿用阅读 AI 的取消通道", state.cancels.length === 1 && state.cancels[0] === state.asks[0].requestId);
await click(host.querySelector("[aria-label='关闭文档对话']"));
ok("关闭面板", closed === 1);
await act(async () => { root.unmount(); });
root = null;
ok("卸载时撤销忙碌状态", busyReports.at(-1) === false);

// 9. 记录文件损坏：提示原因，可以对话但不覆盖文件
disk.set(docChat.docChatFileName(DOC), "{坏的");
reset();
await mount(selectionLaunch);
ok("记录损坏时显示原因", text().includes("读取对话记录失败") && text().includes("原文件保持不变"));
await typeQuestion("还能问吗？");
await click(button("发送"));
ok("记录损坏时仍能回答，但不写盘", state.asks.length === 1 && text().includes("选区回答：还能问吗？") && state.writes.length === 0 && disk.get(docChat.docChatFileName(DOC)) === "{坏的");

// 10. 清空对话需要确认
disk.delete(docChat.docChatFileName(DOC));
reset();
await mount(selectionLaunch);
await typeQuestion("第一问");
await click(button("发送"));
state.confirmAnswer = false;
await click(button("清空对话"));
ok("取消清空时保留记录", state.confirms === 1 && savedTurns().length === 1);
state.confirmAnswer = true;
await click(button("清空对话"));
ok("确认后清空记录", state.confirms === 2 && savedTurns().length === 0 && text().includes("还没有对话"));

// 11. 提取失败：显示原因，不检索
reset({ ensureResult: () => { throw new Error("文档提取失败：不支持的格式"); } });
await mount(wholeDocument);
await typeQuestion("任何问题");
await click(button("检索并预览"));
ok("提取失败时显示原因且不检索", text().includes("检索失败：文档提取失败") && state.retrieves.length === 0);

if (root) await act(async () => { root.unmount(); });
finish({ exit: true });
