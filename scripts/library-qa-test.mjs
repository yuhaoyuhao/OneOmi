// 全库问答面板：检索 → 勾选证据 → 确认发送 → 逐句出处；没有模型时只列证据（A8）。
// 传输层换成内存假实现，不会调用任何模型，也不会读真实知识库。
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const libraryQa = loadTs("src/lib/libraryQa.ts");
const evidenceSource = loadTs("src/lib/evidenceSource.ts");
const modelSettings = loadTs("src/lib/modelSettings.ts");

const evidence = (id, fileName, text, extra = {}) => ({
  id, docId: `doc-${id}`, docHash: `hash-${id}`, extractionVersion: "v1", fileName, section: null, page: null, text,
  sourceKind: "original", role: "supplement", path: `/private/library/${fileName}`,
  quote: text, start: 0, end: text.length, prefix: "", suffix: "", ...extra,
});
const E1 = evidence("e1", "周报.md", "项目延期的主要原因是接口联调晚了两周。", { section: "第三周" });
const E2 = evidence("e2", "会议纪要.pdf", "测试环境在月底才交付。", { page: 4 });

console.log("\nLibrary QA rules\n");
ok("证据位置写文件名、章节与页码", libraryQa.evidenceLabel(E1) === "周报.md · 第三周" && libraryQa.evidenceLabel(E2) === "会议纪要.pdf · 第 4 页");
ok("引用编号与证据列表的 E# 一致", libraryQa.citationNumber([E1, E2], { evidenceId: "e2", quote: "x" }) === 2 && libraryQa.citationNumber([E1], { evidenceId: "zz", quote: "x" }) === 0);
ok("有出处的句子单独计数", libraryQa.citedSentenceCount({ sentences: [{ text: "a", citations: [{ evidenceId: "e1", quote: "b" }] }, { text: "c", citations: [] }] }) === 1);

console.log("\nLibrary QA panel\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent", "MouseEvent"] });
const READY = { kind: "ready", counts: { discoveredFiles: 2, supportedFiles: 2, processedFiles: 2, failedFiles: 0 } };
const state = {};
const reset = (overrides = {}) => Object.assign(state, {
  libraries: [
    { id: "lib-a", name: "工作资料", paused: false, scan: READY },
    { id: "lib-b", name: "旧资料", paused: true, scan: { kind: "paused", counts: READY.counts, reason: "user" } },
  ],
  status: { available: true, provider: { kind: "openaiCompatible", label: "讯飞星火", model: "spark-x2.6" }, version: null, detail: "已配置" },
  retrieves: [], asks: [], cancels: [], opened: [], modelSettingsOpened: 0,
  askResult: null,
  ...overrides,
});
const answerFor = (task) => ({
  requestId: task.requestId,
  question: "项目为什么延期？",
  provider: "openaiCompatible",
  providerInfo: { kind: "openaiCompatible", label: "讯飞星火", model: "spark-x2.6" },
  usage: { inputTokens: 300, outputTokens: 40, cachedInputTokens: null, cacheWriteInputTokens: null, reasoningOutputTokens: null, totalTokens: 340 },
  sentences: [
    { text: "延期主要因为接口联调晚了。", citations: [{ evidenceId: "e1", quote: "接口联调晚了两周" }] },
    { text: "其他原因资料里没有提到。", citations: [] },
  ],
  limitations: ["只检索了勾选的知识库。"],
  rejectedCitations: 1,
  evidence: [E1],
});
const fakeApi = {
  knowledgeLibraries: async () => structuredClone(state.libraries),
  libraryQaStatus: async () => structuredClone(state.status),
  modelSettingsGet: async () => ({ settings: { version: 1, profiles: [{ id: "spark", label: "讯飞星火", kind: "openaiCompatible", baseUrl: "https://maas-api.example.com/v2", model: "spark-x2.6", proxy: null, requiresKey: true }], assignments: { reading: "spark", knowledgeCheck: "spark" } }, keys: { spark: true } }),
  libraryQaRetrieve: async (requestId, input) => {
    state.retrieves.push({ requestId, input });
    return { requestId, question: input.question, evidence: [E1, E2], gaps: [], indexedDocuments: 2, semantic: false, estimatedTokens: 120, evidenceTokens: [90, 30] };
  },
  libraryQaAsk: async (task) => {
    state.asks.push(task);
    return state.askResult ? state.askResult(task) : answerFor(task);
  },
  cancelReadingAi: async (requestId) => { state.cancels.push(requestId); },
};
const { LibraryQaPanel } = loadTs("src/components/LibraryQaPanel.tsx", {
  "../lib/api": { api: fakeApi },
  "../lib/modelSettings": modelSettings,
  "../lib/evidenceSource": evidenceSource,
  "../lib/libraryQa": libraryQa,
});

// 🔴 react-dom 必须在 installDom 之后加载，否则 input 事件不会触发 onChange。
const { createRoot } = await import("react-dom/client");
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
let host;
let root;
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
const click = async (element) => { await act(async () => { element?.click(); }); await settle(); };
const typeQuestion = async (value) => {
  const area = host.querySelector("#library-qa-question");
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(area, value);
    area.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
};
const mount = async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(LibraryQaPanel, {
      onClose: () => {},
      onOpenSource: async (source, options) => { state.opened.push({ source, options }); return true; },
      onOpenModelSettings: () => { state.modelSettingsOpened += 1; },
      onOpenKnowledge: () => {},
    }));
  });
  await settle();
};

// 1. 有模型：检索 → 取消勾选 → 发送 → 逐句出处
reset();
await mount();
const libraryBoxes = [...host.querySelectorAll(".omi-knowledge-library-checks input")];
ok("默认勾选未暂停的知识库，暂停的不可选", libraryBoxes.length === 2 && libraryBoxes[0].checked && !libraryBoxes[1].checked && libraryBoxes[1].disabled);
ok("说明写出证据会发给哪个服务", text().includes("讯飞星火") && text().includes("maas-api.example.com"));
ok("没写问题时不能检索", button("检索证据")?.disabled === true);
await typeQuestion("项目为什么延期？");
await click(button("检索证据"));
ok("检索只带勾选的知识库", state.retrieves.length === 1 && JSON.stringify(state.retrieves[0].input) === JSON.stringify({ question: "项目为什么延期？", libraryIds: ["lib-a"], maxEvidence: 0 }));
ok("列出证据与位置", text().includes("E1") && text().includes("周报.md · 第三周") && text().includes("会议纪要.pdf · 第 4 页"));
ok("默认全部勾选，发送按钮写出条数", button("确认发送")?.textContent === "确认发送 2 条证据");
ok("检索阶段不调用模型", state.asks.length === 0);
ok("用量估算按勾选范围计算", text().includes("已勾选证据的输入估算约 120 tokens（全部候选约 120）"));
const evidenceBoxes = [...host.querySelectorAll(".omi-library-qa-evidence-list input[type=checkbox]")];
await click(evidenceBoxes[1]);
ok("取消勾选后条数减少", button("确认发送")?.textContent === "确认发送 1 条证据");
ok("取消勾选后估算随之减少（QA-08）", text().includes("已勾选证据的输入估算约 90 tokens（全部候选约 120）"), text());
await click(evidenceBoxes[0]);
ok("全不选：估算为 0，不能发送", text().includes("已勾选证据的输入估算约 0 tokens") && button("确认发送")?.disabled === true);
await click(evidenceBoxes[0]);
await click(button("确认发送"));
ok("只发送勾选的证据，沿用检索的 requestId", state.asks.length === 1 && JSON.stringify(state.asks[0].selectedEvidenceIds) === JSON.stringify(["e1"]) && state.asks[0].requestId === state.retrieves[0].requestId);
ok("回答逐句显示", text().includes("延期主要因为接口联调晚了。") && text().includes("其他原因资料里没有提到。"));
ok("没有出处的句子标「无出处」", host.querySelectorAll(".omi-library-qa-nocite").length === 1);
ok("显示有出处的句数与丢弃的引用", text().includes("1/2 句有出处") && text().includes("已丢弃 1 处"));
ok("显示回答来源与用量", text().includes("讯飞星火") && text().includes("输入 300"));
const cite = host.querySelector(".omi-library-qa-cite");
ok("出处编号与证据列表一致", cite?.textContent === "E1");
await click(cite);
ok("点出处回到原文并定位到引文", state.opened.length === 1 && state.opened[0].source.quote === "接口联调晚了两周" && state.opened[0].source.path === E1.path && state.opened[0].options?.focusExpectedHash === "hash-e1");
await typeQuestion("项目为什么延期了？");
ok("问题改动后必须重新检索才能发送", button("确认发送")?.disabled === true && text().includes("必须重新检索"));

// 2. 没有模型：只列证据（A8）
reset({ status: { available: false, provider: { kind: "openaiCompatible", label: "讯飞星火", model: "spark-x2.6" }, version: null, detail: "「讯飞星火」还没有设置 API key" } });
await mount();
await typeQuestion("项目为什么延期？");
await click(button("检索证据"));
ok("离线仍可检索并列出证据", state.retrieves.length === 1 && text().includes("周报.md") && text().includes("本机检索到的证据"));
ok("离线时说明原因，不显示发送按钮", text().includes("只列出证据片段") && text().includes("还没有设置 API key") && !button("确认发送"));
ok("离线时证据没有发送勾选框", host.querySelectorAll(".omi-library-qa-evidence-list input[type=checkbox]").length === 0);
await click(button("打开模型设置"));
ok("离线提示可以打开模型设置", state.modelSettingsOpened === 1);
ok("离线全程不调用模型", state.asks.length === 0);

// 3. 发送中取消，以及关闭面板时取消
let release;
reset({ askResult: (task) => new Promise((resolve) => { release = () => resolve(answerFor(task)); }) });
await mount();
await typeQuestion("项目为什么延期？");
await click(button("检索证据"));
await click(button("确认发送"));
ok("发送中显示取消按钮", Boolean(button("取消发送")));
await click(button("取消发送"));
ok("取消沿用阅读 AI 的取消通道", state.cancels.length === 1 && state.cancels[0] === state.retrieves[0].requestId);
await act(async () => { release(); });
await settle();
ok("取消后同一次检索不能再发送", button("确认发送")?.disabled === true && text().includes("重新检索后可以再次发送"));
reset({ askResult: () => new Promise(() => {}) });
await mount();
await typeQuestion("项目为什么延期？");
await click(button("检索证据"));
await click(button("确认发送"));
await act(async () => { root.unmount(); });
root = null;
ok("发送中关闭面板会取消请求", state.cancels.length === 1 && state.cancels[0] === state.retrieves[0].requestId);

// 4. 没有知识库
reset({ libraries: [] });
await mount();
ok("没有知识库时引导去添加", Boolean(button("去添加知识库")));
await typeQuestion("任何问题");
ok("没有知识库时不能检索", button("检索证据")?.disabled === true);

if (root) await act(async () => { root.unmount(); });

{
  // 方案 6.4：出处按钮只能有一份实现，其他组件都用 CitationButton。
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = join(process.cwd(), "src/components");
  const copies = readdirSync(dir)
    .filter((name) => name.endsWith(".tsx") && name !== "CitationButton.tsx")
    .filter((name) => readFileSync(join(dir, name), "utf8").includes('className="omi-library-qa-cite"'));
  ok("出处按钮只在 CitationButton 里实现", copies.length === 0, copies.join(", "));
}
finish({ exit: true });
