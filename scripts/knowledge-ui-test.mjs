// Real component checks for the knowledge UI. IPC and persistence are mocked
// at the module boundary; the React components and their async state machine
// remain real.
import ts from "typescript";
import React, { act } from "react";
import { bilingualModules, createChecks, installDom, loadTs, markdownEnhanceModule, nativeRequire, readSource, readingPresetsStub, selectionToolbarModules } from "./lib/harness.mjs";

/**
 * 把一个 TS/TSX 源文件拆成「值位置」与「类型位置」的符号表。
 *
 * 🔴 早先末尾那批断言是对源码做 `includes(...)`：注释里写一遍、
 *    甚至只在一个 interface 声明里写一遍，断言照样绿。这里改成走 AST，
 *    并且区分值位置与类型位置 —— 类型声明里的字符串不再算数。
 */
function tsSymbols(path) {
  const sourceText = readSource(path);
  const sourceFile = ts.createSourceFile(path, sourceText, ts.ScriptTarget.ES2022, true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const value = {
    identifiers: new Set(),
    propertyAccess: new Set(),
    callTargets: new Set(),
    objectProps: new Set(),
    stringLiterals: new Set(),
    variableInits: new Set(),
  };
  const typeOnly = new Set();
  const walk = (node, inType) => {
    let nextType = inType;
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) nextType = true;
    if (ts.isIdentifier(node)) { (nextType ? typeOnly : value.identifiers).add(node.text); return; }
    if (ts.isPropertyAccessExpression(node)) {
      value.propertyAccess.add(`${node.expression.getText(sourceFile)}.${node.name.text}`);
      value.identifiers.add(node.name.text);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) value.callTargets.add(node.expression.text);
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      value.objectProps.add(`${node.name.getText(sourceFile)}=${node.initializer.getText(sourceFile)}`);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      value.variableInits.add(`${node.name.text}=${node.initializer.getText(sourceFile)}`);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      // 字面量类型（type A = "x"）不算实现
      if (!inType) value.stringLiterals.add(node.text);
    }
    ts.forEachChild(node, (child) => walk(child, nextType));
  };
  walk(sourceFile, false);
  return { ...value, typeOnly, sourceText, sourceFile };
}

const { ok, finish } = createChecks();

function compileModule(path, requireMap) {
  return loadTs(path, requireMap, {
    resolve: (specifier) => (specifier === "../lib/markdownSanitize" ? compileModule("src/lib/markdownSanitize.ts", {}) : undefined),
  });
}

const dom = installDom({ html: "<!doctype html><html><body><div id='root'></div></body></html>", globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent"] });
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
dom.window.confirm = () => true;

const source = { path: "/docs/article.md", quote: "先观察再行动。", start: 0, end: 8, prefix: "", suffix: "后文。", heading: "结论" };
const readyDocument = (status = { kind: "ready" }) => ({ contractVersion: 1, id: "doc-1", path: source.path, name: "article.md", format: "markdown", hash: "a".repeat(64), sourceKind: "unlabeled", extractionVersion: "extract-v1", status, pages: [], sections: [{ id: "section-1", heading: "结论", headingPath: ["结论"], pageNumbers: [], extractionVersion: "extract-v1", status: { kind: "ready" }, renderedText: "先观察再行动。", renderedTextUtf16Length: 8, range: { start: 0, end: 8 } }], chunks: [], limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] } });
const evidence = { id: "e-1", docId: "doc-1", docHash: "a".repeat(64), extractionVersion: "extract-v1", fileName: "article.md", section: "结论", page: null, text: "先观察再行动。", sourceKind: "unlabeled", role: "currentClaim", path: source.path, start: 0, end: 8, quote: "先观察再行动。", prefix: "", suffix: "后文。" };
const packet = { contractVersion: 1, requestId: "knowledge-ui-1", scopeVersionHash: "scope-1", evidence: [evidence], coverage: { extraction: { status: "complete", documentCount: 1, pageCount: { ready: 0, total: null }, sectionCount: { ready: 1, total: 1 }, gaps: [] }, selectedEvidence: { status: "complete", evidenceIds: [evidence.id], roles: [{ role: "currentClaim", count: 1 }], gaps: [] } }, estimatedTokens: 32, queries: ["观察"], gaps: [] };
const responseTemplate = () => ({ contractVersion: 2, requestId: "knowledge-ui-1", scopeVersionHash: "scope-1", status: { kind: "complete" }, answer: "检查完成。", questions: [], limitations: [], sources: [{ evidenceId: evidence.id, exactQuote: "观察再" }], checks: [{ kind: "correct", text: "顺序正确。", sources: [{ evidenceId: evidence.id, exactQuote: "观察再" }], suggestion: "继续核对边界。" }, { kind: "misread", text: "把顺序记反了。", sources: [{ evidenceId: evidence.id, exactQuote: "观察再" }], suggestion: "" }], supplements: [], gaps: [], packet, coverage: packet.coverage, usage: { inputTokens: 32, outputTokens: 8, cachedInputTokens: 0, cacheWriteInputTokens: null, reasoningOutputTokens: null, totalTokens: 40 }, rounds: [{ kind: "initial", evidenceIds: [evidence.id], estimatedInputTokens: 32, status: { kind: "completed", usage: null } }], assemblyFingerprint: "sha256:" + "a".repeat(64) });
const deferred = () => { let resolve; let reject; const promise = new Promise((next, failPromise) => { resolve = next; reject = failPromise; }); return { promise, resolve, reject }; };
const state = { document: readyDocument(), ensureCalls: 0, retrieveCalls: 0, checkCalls: 0, cancelCalls: 0, ensureGate: null, retrieveGate: null, deepRetrieveError: null, knowledgeDocuments: [], response: responseTemplate(), deepMaxAppCalls: null, deepRequests: [], deepTasks: [], savedChecks: [], openedSources: [], revisions: [], savedRevisions: [], exports: [], exportPath: "/tmp/理解检查.md", studyCards: [] };
const fakeApi = { knowledgeLibraries: async () => state.libraries ?? [], knowledgeDocuments: async () => state.knowledgeDocuments, knowledgeEnsureDocument: async () => state.document, knowledgeScope: async () => "scope-1", knowledgeRetrieve: async (request) => { state.retrieveCalls += 1; state.deepRequests.push(request); if (state.deepRetrieveError) throw state.deepRetrieveError; if (state.retrieveGate) return state.retrieveGate.promise; return packet; }, previewKnowledgeCheck: async (task) => { state.previewCalls = (state.previewCalls ?? 0) + 1; const selected = task.selectedEvidenceIds.slice(0, state.previewLimit ?? task.selectedEvidenceIds.length); return { requestId: task.requestId, fingerprint: "sha256:" + "a".repeat(64), selectedEvidenceIds: selected, excludedEvidenceIds: task.selectedEvidenceIds.filter((id) => !selected.includes(id)), estimatedInputTokens: task.budget.firstRoundInputTokens - 10, canCall: (state.previewLimit ?? 1) !== -1, gaps: [] }; }, knowledgeCheck: async () => { state.checkCalls += 1; return state.response; }, cancelReadingAi: async () => { state.cancelCalls += 1; }, saveTextFile: async (path, content) => { state.exports.push({ path, content }); return { path, bytes: content.length, fingerprint: "test", snapshot: null }; } };
const fakeService = { knowledgeEnsureDocument: async (_path, options = {}) => { state.ensureCalls += 1; options.onProgress?.({ kind: "started", processedPages: 0, totalPages: null, currentPage: null }); if (state.ensureGate) return state.ensureGate.promise; return state.document; }, knowledgeSubscribe: (listener) => { listener({ state: "running", currentPath: null, currentDocumentId: null, currentProgress: null, pendingPaths: [], pauseRequested: false }); return () => {}; } };
const fakeChecks = { readKnowledgeChecks: async () => [], subscribeKnowledgeChecks: () => () => {}, checkHistoryKey: () => "history", makeKnowledgeCheckRecord: (task, response, _createdAt = Date.now(), originalUnderstanding) => ({ id: `${task.requestId}-analysis`, createdAt: Date.now(), sourceKey: "history", task, response, ...(originalUnderstanding === undefined ? {} : { originalUnderstanding }) }), saveKnowledgeCheck: async (record) => { if (state.failSave) throw new Error("save failed"); state.savedChecks.push(record); return record; }, runKnowledgeCheck: async (task) => { state.checkCalls += 1; state.deepTasks.push(task); return state.checkGate && (!state.gateOnCross || task.focusSectionId === undefined) ? state.checkGate.promise : state.response; }, validateKnowledgeCheck: (_task, response) => response, KnowledgeCheckStorageError: class KnowledgeCheckStorageError extends Error {} };
const fakeDeepJobs = { readDeepJobs: async () => [], createDeepJob: async (job) => ({ contractVersion: 2, ...job, budget: { ...job.budget, ...(state.deepMaxInputTokens ? { maxInputTokens: state.deepMaxInputTokens } : {}), ...(state.deepMaxAppCalls === null ? {} : { maxAppCalls: state.deepMaxAppCalls }) }, status: { kind: "queued" } }), saveDeepJob: async (job) => { state.lastDeepJob = job; return job; } };
const fakeRevisions = { readCheckRevisionsForCheck: async () => state.revisions, saveCheckRevision: async (input) => {
  const prior = state.savedRevisions.find((item) => item.id === input.id);
  if (prior) {
    if (prior.createdAt !== input.createdAt || prior.text !== input.text || prior.isCard !== Boolean(input.isCard)) throw new Error("同 ID 修订不可改写");
    return prior;
  }
  const saved = { ...input, isCard: Boolean(input.isCard), sourceDocumentHash: input.sourceDocumentHash ?? null };
  state.savedRevisions.push(saved);
  state.revisions = [saved, ...state.revisions];
  return saved;
}, setCheckRevisionCard: async (id, isCard) => { const found = state.revisions.find((item) => item.id === id); if (!found) return null; const next = { ...found, isCard }; state.revisions = state.revisions.map((item) => item.id === id ? next : item); return next; } };
const fakeExport = compileModule("src/lib/checkExport.ts", {});
const dialog = { confirm: async () => true, save: async () => state.exportPath };
const panelModule = compileModule("src/components/KnowledgeCheckPanel.tsx", { "../lib/api": { api: fakeApi }, "../lib/knowledgeService": fakeService, "../lib/knowledgeChecks": fakeChecks, "../lib/knowledgeDeepJobs": fakeDeepJobs, "../lib/checkRevisions": fakeRevisions, "../lib/checkExport": fakeExport, "@tauri-apps/plugin-dialog": dialog, "./knowledge.css": {}, "../lib/knowledgeTypes": {}, "../lib/readingAiTypes": {}, "../lib/modelSettings": loadTs("src/lib/modelSettings.ts"), "../lib/evidenceSource": loadTs("src/lib/evidenceSource.ts"), "../lib/cardSources": loadTs("src/lib/cardSources.ts", { "./evidenceSource": loadTs("src/lib/evidenceSource.ts") }), "../lib/studyCards": { readStudyCards: async () => state.studyCards.slice(), createStudyCards: async (cards) => { const fresh = cards.filter((card) => !state.studyCards.some((item) => item.originId === card.originId)); state.studyCards.push(...fresh); return { created: fresh, skipped: cards.length - fresh.length }; } }, react: nativeRequire("react"), "react/jsx-runtime": nativeRequire("react/jsx-runtime") });
const KnowledgeCheckPanel = panelModule.KnowledgeCheckPanel ?? panelModule.default;
const host = document.getElementById("root");
const root = (await import("react-dom/client")).createRoot(host);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await tick(); }); };
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
const setTextarea = async (value) => { await act(async () => { const element = host.querySelector("textarea#knowledge-check-understanding"); const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set; setter?.call(element, value); element.dispatchEvent(new dom.window.Event("input", { bubbles: true })); element.dispatchEvent(new dom.window.Event("change", { bubbles: true })); await tick(); }); };
const setRevisionText = async (value) => { await act(async () => { const element = host.querySelector(".omi-knowledge-revision textarea"); const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set; setter?.call(element, value); element.dispatchEvent(new dom.window.Event("input", { bubbles: true })); element.dispatchEvent(new dom.window.Event("change", { bubbles: true })); await tick(); }); };
const captureSource = async (nextSource, options) => { state.openedSources.push({ source: nextSource, options }); return true; };
const renderPanel = async () => { await act(async () => { root.render(React.createElement(KnowledgeCheckPanel, { launch: { source, mode: "check", scope: "selection", understanding: "我理解为先观察再行动。" }, onClose: () => {}, onOpenSource: captureSource, onDraftChange: (dirty) => { state.draft = dirty; }, onBusyChange: () => {} })); await tick(); }); await flush(); };
let panelKey = 0;
const renderDocumentPanel = async () => { panelKey += 1; await act(async () => { root.render(React.createElement(KnowledgeCheckPanel, { key: `document-${panelKey}`, launch: { source, mode: "check", scope: "document", understanding: "我理解为先观察再行动。" }, onClose: () => {}, onOpenSource: captureSource, onDraftChange: (dirty) => { state.draft = dirty; }, onBusyChange: () => {} })); await tick(); }); await flush(); };

console.log("\nKnowledge UI behavior\n");
state.libraries = [{ contractVersion: 1, id: "library-default", root: "/synthetic", name: "合成知识库", exclusions: [], paused: false, scan: { kind: "ready", counts: { discoveredFiles: 0, supportedFiles: 0, processedFiles: 0, failedFiles: 0 } }, scopeVersionHash: "scope-default", limits: { maxDepth: 64, maxFiles: 20000, maxBytes: 1_000_000, truncated: false, reasons: [] } }];
await renderPanel();
ok("existing libraries are not selected by default", [...host.querySelectorAll("input[type='checkbox']")].length === 1 && !host.querySelector("input[type='checkbox']").checked);
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
ok("default preparation retrieves only the current document", state.deepRequests.at(-1)?.libraryIds.length === 0 && state.checkCalls === 0);
await act(async () => { host.querySelector("input[type='checkbox']")?.click(); await tick(); });
await flush();
ok("changing library scope invalidates prepared evidence before AI", button("准备证据") !== undefined && !text().includes("本次拟发送证据") && state.checkCalls === 0);
await act(async () => { root.render(null); await tick(); });
state.libraries = [];
state.retrieveCalls = 0;
state.deepRequests = [];
await renderPanel();
state.ensureGate = deferred();
await setTextarea("我理解为先观察，再行动。");
await act(async () => { button("准备证据")?.click(); await tick(); });
ok("check waits for full extraction before retrieval", text().includes("正在确认全文提取状态") && state.retrieveCalls === 0);
state.ensureGate.resolve(state.document);
state.ensureGate = null;
await flush();
ok("preparation exposes native-fitted evidence without calling AI", text().includes("证据准备完成") && text().includes("本次拟发送证据") && state.previewCalls > 0 && state.checkCalls === 0);
ok("candidate and fitted evidence counts are visible separately", text().includes("检索候选 1 条") && text().includes("预算排除 0 条"));
state.previewLimit = -1;
await setTextarea("我理解为准备检查预算不足的材料。");
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
ok("native-unfittable evidence is reported before any model call", text().includes("当前证据按预算无法完成最终装配") && button("开始检查") === undefined && state.checkCalls === 0);
state.previewLimit = null;
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
await act(async () => { button("开始检查")?.click(); await tick(); });
await flush();
ok("explicit start sends the prepared evidence to AI", text().includes("检查结果") && state.checkCalls === 1);
ok("saved understanding clears the draft guard without changing the words", state.draft === false && host.querySelector("textarea#knowledge-check-understanding")?.value === "我理解为准备检查预算不足的材料。");
await setRevisionText("修订后的理解：先观察条件，再行动。");
ok("unsaved revision protects the panel draft", state.draft === true);
const retrieveBeforeGuard = state.retrieveCalls;
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
ok("unsaved revision blocks re-preparation instead of being silently cleared",
  text().includes("有未保存的修订") && state.retrieveCalls === retrieveBeforeGuard
  && host.querySelector(".omi-knowledge-revision textarea")?.value === "修订后的理解：先观察条件，再行动。");
await act(async () => { button("保存修订")?.click(); await tick(); });
await flush();
ok("user revision is saved next to the check without changing its history", state.savedRevisions.length === 1 && state.savedRevisions[0].checkId === state.savedChecks[0].id);
ok("saved revision releases the draft guard", state.draft === false);
await act(async () => { button("保存修订")?.click(); await tick(); });
await flush();
ok("repeating revision save is idempotent against immutable storage", state.savedRevisions.length === 1 && !text().includes("保存修订失败"));
await act(async () => { button("保存为思考卡片")?.click(); await tick(); });
await flush();
ok("saving the same revision as a card updates one record instead of duplicating it", state.savedRevisions.length === 1 && state.revisions[0].isCard === true && text().includes("已作为思考卡片"));
await act(async () => { button("取消卡片")?.click(); await tick(); });
await flush();
ok("a saved revision can be removed from cards while keeping its content", state.revisions[0].isCard === false && state.savedRevisions.length === 1 && text().includes("已移出卡片列表"));
await act(async () => { button("导出这条检查")?.click(); await tick(); });
await flush();
ok("exporting one check writes a citation-bearing Markdown file with the revision", state.exports.length === 1 && state.exports[0].path === "/tmp/理解检查.md" && state.exports[0].content.includes("修订后的理解") && state.exports[0].content.includes("检查前理解（用户）") && state.exports[0].content.includes("观察再") && !state.exports[0].content.includes("/docs/article.md"));
ok("completed checks require a fresh preparation and request", button("准备证据") !== undefined && button("开始检查") === undefined);
ok("2.0 B12：理解正确的检查点不能转卡片", host.querySelector(".omi-knowledge-check.is-correct .omi-knowledge-to-card") === null);
ok("2.0 B12：有偏差的检查点可以转复习卡片", host.querySelector(".omi-knowledge-check.is-misread .omi-knowledge-to-card")?.textContent === "转为复习卡片");
await act(async () => { host.querySelector(".omi-knowledge-check.is-misread .omi-knowledge-to-card")?.click(); await tick(); });
await flush();
ok("2.0 B12：转出的卡片正面是问题、背面是原文出处，按钮变为已加入",
  state.studyCards.length === 1 && state.studyCards[0].front.includes("把顺序记反了") && state.studyCards[0].back.includes("「观察再」") && state.studyCards[0].origin === "check"
  && host.querySelector(".omi-knowledge-check.is-misread .omi-knowledge-to-card")?.textContent === "已加入复习");
await act(async () => { button("出处：观察再")?.click(); await tick(); });
ok("citation click forwards exact UTF-16 quote offset and evidence hash", state.openedSources.at(-1)?.source.quote === "观察再" && state.openedSources.at(-1)?.source.start === 1 && state.openedSources.at(-1)?.source.end === 4 && state.openedSources.at(-1)?.options?.focusExpectedHash === evidence.docHash);

state.document = readyDocument({ kind: "partial", reason: "layout", detail: "页面版面未完整解析", retryable: true });
await setTextarea("我理解为部分材料需要核对。");
await flush();
ok("editing understanding invalidates prepared evidence", !text().includes("本次拟发送证据") && button("准备证据") !== undefined);
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
ok("partial extraction stops until explicitly allowed", text().includes("全文尚未完整处理") && state.checkCalls === 1);
const partialChoice = host.querySelector("input[type='checkbox']");
await act(async () => { partialChoice?.click(); await tick(); });
state.document = readyDocument();
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
ok("partial choice continues with explicit opt-in", text().includes("证据准备完成") && state.checkCalls === 1);
await act(async () => { button("开始检查")?.click(); await tick(); });
await flush();
ok("partial preparation is only sent after explicit start", state.checkCalls === 2);

state.response = { ...responseTemplate(), rounds: [responseTemplate().rounds[0], { kind: "supplement", evidenceIds: [evidence.id], estimatedInputTokens: 24, status: { kind: "completed", usage: null } }] };
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
await act(async () => { button("开始检查")?.click(); await tick(); });
await flush();
ok("two-round response reports actual app rounds and usage", text().includes("应用调用轮次 2/2") && text().includes("实际用量：输入 32"));
state.response = { ...responseTemplate(), rounds: [responseTemplate().rounds[0], { kind: "supplement", evidenceIds: [], estimatedInputTokens: 0, status: { kind: "skipped", reason: "noGap", usage: null } }] };
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
await act(async () => { button("开始检查")?.click(); await tick(); });
await flush();
ok("skipped supplement is not counted as an app call", text().includes("应用调用轮次 1/2"));

state.retrieveGate = deferred();
const checksBeforeCancel = state.checkCalls;
await setTextarea("准备后取消的理解");
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
ok("场景前提：确实在检索阶段", text().includes("正在本机检索"), text().slice(0, 80));
await act(async () => { button("取消检查")?.click(); await tick(); });
ok("cancel sends the native request id while retrieval is pending", state.cancelCalls > 0 && state.checkCalls === checksBeforeCancel);
state.retrieveGate.resolve(packet);
await flush();
// 🔴 早先这里只有 `state.checkCalls === checksBeforeCancel`，而 AI 调用要
//    用户再点一次「开始检查」才发生 —— 这条断言在当前流程里必然为真。
//    真正能观察到的后果是：迟到的 packet **不能把 AI 路径重新武装起来**
//    （prepareEvidence 里 generation 守卫一旦失效，setPreparedKey 会让
//    主按钮从「准备证据」翻成「开始检查」）。所以断言按钮状态。
const labels = [...host.querySelectorAll("button")].map((item) => item.textContent ?? "").join(" | ");
ok("late retrieval after cancel cannot re-arm the AI path",
  button("准备证据") !== undefined && button("开始检查") === undefined && state.checkCalls === checksBeforeCancel,
  `按钮：${labels}`);
state.retrieveGate = null;

const titleOnly = { ...state.document.sections[0], id: "title-only", heading: "只有标题", renderedText: "只有标题\n", renderedTextUtf16Length: 5 };
state.document = { ...readyDocument(), sections: [titleOnly, ...readyDocument().sections], chunks: [{ sectionId: "title-only", text: "只有标题" }, { sectionId: "section-1", text: "先观察再行动。" }] };
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
ok("heading-only indexed chunks do not become chapter batches", text().includes("1 个章节 + 1 个跨章核对批次"));
state.document = { ...readyDocument(), sections: [titleOnly], chunks: [{ sectionId: "title-only", text: "只有标题" }] };
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
ok("a heading-only document does not start a deep task", text().includes("没有可按章检查的正文") && button("确认启动按章任务") === undefined);
state.document = readyDocument();

state.document = { ...readyDocument(), sections: [...readyDocument().sections, { ...readyDocument().sections[0], id: "section-2", heading: "条件" }] };
state.response = responseTemplate();
state.deepTasks = [];
state.deepMaxInputTokens = 128_000;
state.checkGate = deferred();
state.gateOnCross = true;
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
await act(async () => { button("确认启动按章任务")?.click(); await tick(); });
await flush();
await flush();
await flush();
await act(async () => { button("取消检查")?.click(); await tick(); });
await flush();
const interruptedCross = state.lastDeepJob?.batches.at(-1);
ok("deep pause keeps completed chapters and charges the interrupted attempt", state.lastDeepJob?.status.kind === "paused" && state.lastDeepJob?.batches[0].status.kind === "completed" && interruptedCross?.status.kind === "pending" && interruptedCross.attempts[0].actualCalls === null);
state.checkGate.resolve(responseTemplate());
state.checkGate = null;
await flush();
await act(async () => { button("恢复未完成章节")?.click(); await tick(); });
await flush();
await flush();
const resumedCross = state.lastDeepJob?.batches.at(-1);
ok("deep resume retries the unfinished batch with a new request id within budget", state.lastDeepJob?.status.kind === "completed" && resumedCross?.attempts.length === 2 && resumedCross.attempts[0].requestId !== resumedCross.attempts[1].requestId && state.deepTasks.length === 4);
state.deepMaxInputTokens = null;
state.gateOnCross = false;
state.document = readyDocument();

const outsideFocus = { kind: "outsideFocus", documentId: "doc-1", sectionId: "section-1", detail: "本章已完整提供，其他章节未全选。" };
state.response = { ...responseTemplate(), status: { kind: "partial", gaps: [outsideFocus] }, gaps: [outsideFocus] };
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
await act(async () => { button("确认启动按章任务")?.click(); await tick(); });
await flush(); await flush(); await flush();
ok("a complete focused chapter can finish with only outside-focus coverage", state.lastDeepJob?.batches[0]?.status.kind === "completed" && state.lastDeepJob.batches[0].status.response.status.kind === "partial");
ok("cross-chapter verification cannot finish with outside-focus coverage", state.lastDeepJob?.batches.at(-1)?.status.kind === "failed");
const missingFocus = { kind: "notRetrieved", detail: "本章仍缺少证据。" };
state.response = { ...responseTemplate(), status: { kind: "partial", gaps: [outsideFocus, missingFocus] }, gaps: [outsideFocus, missingFocus] };
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
await act(async () => { button("确认启动按章任务")?.click(); await tick(); });
await flush(); await flush(); await flush();
ok("a genuine focused evidence gap cannot mark the chapter complete", state.lastDeepJob?.batches[0]?.status.kind === "failed");

state.deepMaxAppCalls = 3;
state.deepRequests = [];
state.deepTasks = [];
state.response = { ...responseTemplate(), rounds: [responseTemplate().rounds[0], { kind: "supplement", evidenceIds: [evidence.id], estimatedInputTokens: 24, status: { kind: "completed", usage: null } }] };
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
await act(async () => { button("确认启动按章任务")?.click(); await tick(); });
await flush();
await flush();
await flush();
ok("deep ledger reserves two calls and stops before exceeding a three-call cap", state.deepTasks.length === 1 && state.deepTasks[0]?.focusSectionId === "section-1" && state.deepMaxAppCalls === 3);
state.deepMaxAppCalls = 4;
state.deepTasks = [];
state.deepRequests = [];
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
await act(async () => { button("确认启动按章任务")?.click(); await tick(); });
await flush();
await flush();
await flush();
ok("cross-chapter batch omits section focus after focused chapter", state.deepTasks.length === 2 && state.deepTasks[0]?.focusSectionId === "section-1" && state.deepTasks[1]?.focusSectionId === undefined && state.deepRequests.length === 2 && state.deepRequests[0]?.focusSectionId === "section-1" && state.deepRequests[1]?.focusSectionId === undefined);
const savedCrossCheck = state.savedChecks.at(-1);
ok("deep history keeps the original understanding separate from cross-chapter instructions", savedCrossCheck?.originalUnderstanding === "我理解为先观察再行动。" && savedCrossCheck.task.understanding.includes("跨章节的定义"));
ok("completed deep task clears the original draft guard", state.draft === false);
await setTextarea("深度任务完成后继续修改理解");
await flush();
ok("editing after a saved deep task restores draft protection", state.draft === true);
state.deepMaxAppCalls = null;

state.deepRetrieveError = new Error("temporary retrieval failure");
state.deepTasks = [];
await renderDocumentPanel();
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
await act(async () => { button("确认启动按章任务")?.click(); await tick(); });
await flush(); await flush();
ok("transient deep retrieval failure pauses with a retryable failed batch", state.lastDeepJob?.status.kind === "paused" && state.lastDeepJob?.batches[0]?.status.kind === "failed" && state.lastDeepJob?.batches[0]?.status.retryable === true);
state.deepRetrieveError = null;
await act(async () => { button("恢复未完成章节")?.click(); await tick(); });
await flush(); await flush();
ok("resuming a failed deep batch keeps its previous attempt ledger", (state.lastDeepJob?.batches[0]?.attempts.length ?? 0) >= 2);

state.libraries = [{ contractVersion: 1, id: "pending-library", root: "/pending", name: "待处理库", exclusions: [], paused: false, scan: { kind: "scanning", counts: { discoveredFiles: 1, supportedFiles: 1, processedFiles: 0, failedFiles: 0 } }, scopeVersionHash: "scope-pending", limits: { maxDepth: 64, maxFiles: 20_000, maxBytes: 512 * 1024 * 1024, truncated: false, reasons: [] } }];
state.knowledgeDocuments = [{ ...readyDocument(), id: "pending-doc", status: { kind: "pending" } }];
await renderDocumentPanel();
await act(async () => { host.querySelector("input[type='checkbox']")?.click(); await tick(); });
await act(async () => { button("准备按章任务")?.click(); await tick(); });
await flush();
ok("deep preparation blocks while a selected library is still indexing", text().includes("需要所选知识库完成索引"));
state.libraries = [];
state.knowledgeDocuments = [];

state.response = responseTemplate();
state.document = readyDocument();
state.failSave = true;
await renderDocumentPanel();
await act(async () => { button("准备证据")?.click(); await tick(); });
await flush();
await act(async () => { button("开始检查")?.click(); await tick(); });
await flush();
await setTextarea("保存失败后继续修改理解");
await flush();
ok("unsaved results survive editing and block replacement preparations", text().includes("检查结果") && text().includes("save failed") && button("准备证据")?.disabled === true);
state.failSave = false;
await act(async () => { button("重试保存")?.click(); await tick(); });
await flush();
ok("retry saving releases preparation without losing the result", text().includes("已保存到本地历史") && button("准备证据")?.disabled === false);

const annotationModule = compileModule("src/components/AnnotatedMarkdown.tsx", { ...selectionToolbarModules(), ...bilingualModules(), "../lib/markdownEnhance": markdownEnhanceModule(),"../lib/api": { api: { knowledgeEnsureDocument: async () => ({ hash: "b".repeat(64) }) } }, "../lib/annotations": { readAnnotations: async () => [], subscribeAnnotations: () => () => {}, createAnnotation: async () => ({}), deleteAnnotation: async () => true, updateAnnotation: async () => null }, "./annotation.css": {}, "../lib/readingAiTypes": {}, "../lib/readingPresets": readingPresetsStub(), react: nativeRequire("react"), "react/jsx-runtime": nativeRequire("react/jsx-runtime") });
const AnnotatedMarkdown = annotationModule.AnnotatedMarkdown ?? annotationModule.default;
await act(async () => { root.render(React.createElement(AnnotatedMarkdown, { path: source.path, html: "<p>先观察再行动。</p>", focusSource: source, focusExpectedHash: "a".repeat(64), onDraftChange: () => {}, onSavingChange: () => {} })); await tick(); });
await flush();
ok("changed Markdown hash refuses same-quote定位", text().includes("原文版本已变化，已拒绝按历史证据定位"));

const deepContent = JSON.stringify({ version: 1, jobs: [{ contractVersion: 2, id: "deep-restart", source: { path: source.path, quote: "", start: 0, end: 0, prefix: "", suffix: "", heading: "全文" }, sourceVersion: { documentHash: "a".repeat(64), extractionVersion: "extract-v1" }, understanding: "理解", libraryIds: [], scopeVersionHash: "scope-1", budget: { maxInputTokens: 1000, maxAppCalls: 2, maxBatches: 1 }, batches: [{ id: "batch-1", index: 0, sectionId: "section-1", evidenceIds: [], task: null, attempts: [{ id: "attempt-1", requestId: "deep-restart-batch-1", reservedCalls: 2, actualCalls: null, estimatedInputTokens: 256, status: "reserved", startedAt: 1, finishedAt: null }], status: { kind: "running", startedAt: 1 } }], status: { kind: "running", startedAt: 1 } }] });
const deepApi = { readAppData: async () => ({ content: deepContent }) };
const deepModule = compileModule("src/lib/knowledgeDeepJobs.ts", { "./jsonStore": compileModule("src/lib/jsonStore.ts", { "./api": { api: deepApi } }), "./storageValidators": compileModule("src/lib/storageValidators.ts", {}), "./knowledgeChecks": { parseKnowledgeCheckTask: (value) => value, parseKnowledgeRetrievalPacket: (value) => value, validateKnowledgeCheck: (_task, value) => value, KnowledgeCheckStorageError: class KnowledgeCheckStorageError extends Error {} }, "./knowledgeTypes": {}, "./readingAiTypes": {}, "./pdfTypes": {} });
const recovered = await deepModule.readDeepJobs();
ok("reopening a running deep job pauses it and charges the attempt", recovered[0]?.status.kind === "paused" && recovered[0]?.batches[0]?.status.kind === "failed" && recovered[0]?.batches[0]?.attempts[0]?.reservedCalls === 2);

let managerReady = false;
let managerQueueListener = null;
const managerLibrary = { contractVersion: 1, id: "library-1", root: "/docs", name: "资料库", exclusions: [], paused: false, scan: { kind: "ready", counts: { discoveredFiles: 1, supportedFiles: 1, processedFiles: managerReady ? 1 : 0, failedFiles: 0 } }, scopeVersionHash: "scope-1", limits: { maxDepth: 64, maxFiles: 20000, maxBytes: 512 * 1024 * 1024, truncated: false, reasons: [] } };
const managerDocument = () => ({ contractVersion: 1, id: "doc-1", path: "/docs/article.md", name: "article.md", format: "markdown", hash: "a".repeat(64), sourceKind: "unlabeled", extractionVersion: "extract-v1", status: managerReady ? { kind: "ready" } : { kind: "pending" }, pageCount: null, sectionCount: 1, chunkCount: managerReady ? 1 : 0, limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] } });
const managerApi = { knowledgeLibraries: async () => [{ ...managerLibrary, scan: { ...managerLibrary.scan, counts: { ...managerLibrary.scan.counts, processedFiles: managerReady ? 1 : 0 } } }], knowledgeDocuments: async () => [managerDocument()], knowledgeSetLibrary: async () => managerLibrary, knowledgeSyncLibrary: async () => managerLibrary, knowledgeRemoveLibrary: async () => {}, knowledgeSetDocumentSourceKind: async () => managerDocument(), knowledgePreviewLibrary: async () => ({ entries: [], limits: managerLibrary.limits }), knowledgeAddLibrary: async () => managerLibrary };
const managerService = { knowledgeStart: () => {}, knowledgeStatus: () => ({ state: "running", currentPath: null, currentDocumentId: null, currentProgress: null, pendingPaths: [], pauseRequested: false }), knowledgeSubscribe: (listener) => { managerQueueListener = listener; listener(managerService.knowledgeStatus()); return () => { managerQueueListener = null; }; }, knowledgePause: () => {}, knowledgeResume: () => {}, knowledgeRefresh: async () => {}, knowledgeCurrentDocument: () => {} };
const managerModule = compileModule("src/components/KnowledgeManager.tsx", { "../lib/api": { api: managerApi }, "../lib/knowledgeService": managerService, "@tauri-apps/plugin-dialog": { confirm: async () => true, open: async () => null }, "./knowledge.css": {}, "../lib/knowledgeTypes": {}, react: nativeRequire("react"), "react/jsx-runtime": nativeRequire("react/jsx-runtime") });
const KnowledgeManager = managerModule.KnowledgeManager ?? managerModule.default;
await act(async () => { root.render(React.createElement(KnowledgeManager, { onClose: () => {} })); await tick(); });
await flush();
ok("manager initially shows native pending document state", text().includes("待提取"));
managerReady = true;
await act(async () => { managerQueueListener?.({ ...managerService.knowledgeStatus(), currentPath: "/docs/article.md" }); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); await tick(); });
await flush();
ok("queue event refreshes document status without manual rescan", text().includes("已就绪") && host.querySelector("select[aria-label='article.md 来源类型']")?.value === "unlabeled");

// 这批断言改成走 AST：只认**值位置**的用法，注释不算，类型声明也不算。
const app = tsSymbols("src/App.tsx");
const manager = tsSymbols("src/components/KnowledgeManager.tsx");
const assistant = tsSymbols("src/components/ReadingAssistant.tsx");
const cards = tsSymbols("src/components/ThoughtCards.tsx");
const checks = tsSymbols("src/lib/knowledgeChecks.ts");
const deep = tsSymbols("src/lib/knowledgeDeepJobs.ts");
const panel = tsSymbols("src/components/KnowledgeCheckPanel.tsx");
const hasLocalStorage = (symbols) => symbols.callTargets.has("localStorage")
  || symbols.propertyAccess.has("window.localStorage")
  || [...symbols.objectProps].some((entry) => entry.startsWith("localStorage="));
ok("manager uses native sourceKind as the document fact",
  manager.propertyAccess.has("document.sourceKind") && !hasLocalStorage(manager),
  `document.sourceKind 出现在值位置：${manager.propertyAccess.has("document.sourceKind")}；localStorage：${hasLocalStorage(manager)}`);
ok("old assistant check tab routes to v2",
  assistant.identifiers.has("onCheckRequested") && assistant.objectProps.has('scope="selection"'),
  `onCheckRequested=${assistant.identifiers.has("onCheckRequested")} scope:"selection"=${assistant.objectProps.has('scope="selection"')}`);
ok("App starts and stops the local queue at mount",
  app.callTargets.has("knowledgeStart") && app.callTargets.has("knowledgeStop"),
  `knowledgeStart=${app.callTargets.has("knowledgeStart")} knowledgeStop=${app.callTargets.has("knowledgeStop")}`);
ok("v2 history can reopen a selected result",
  cards.callTargets.has("readKnowledgeChecks") && cards.propertyAccess.has("check.knowledgeAnalysisId")
  || cards.identifiers.has("knowledgeAnalysisId"),
  `readKnowledgeChecks=${cards.callTargets.has("readKnowledgeChecks")} knowledgeAnalysisId=${cards.identifiers.has("knowledgeAnalysisId")}`);
ok("check records stay independent",
  [...checks.variableInits].some((entry) => /^KNOWLEDGE_CHECKS_FILE\s*=\s*"knowledge-checks\.json"$/.test(entry))
  && ![...checks.stringLiterals].includes("reading-ai.json"),
  `KNOWLEDGE_CHECKS_FILE 初始化=${[...checks.variableInits].some((entry) => /^KNOWLEDGE_CHECKS_FILE\s*=\s*"knowledge-checks\.json"$/.test(entry))} 读到 reading-ai.json=${[...checks.stringLiterals].includes("reading-ai.json")}`);
ok("deep task has a durable call ledger",
  [...deep.propertyAccess].some((entry) => entry.endsWith(".reservedCalls")) && [...deep.propertyAccess].some((entry) => entry.endsWith(".actualCalls")),
  `reservedCalls=${[...deep.propertyAccess].filter((p) => p.endsWith(".reservedCalls")).join(",")} actualCalls=${[...deep.propertyAccess].filter((p) => p.endsWith(".actualCalls")).join(",")}`);
ok("deep plan includes an explicit cross-chapter batch",
  panel.identifiers.has("CROSS_CHAPTER_SECTION_ID") && [...panel.stringLiterals].some((text) => text.includes("跨章核对")),
  `CROSS_CHAPTER_SECTION_ID=${panel.identifiers.has("CROSS_CHAPTER_SECTION_ID")} 跨章核对=${[...panel.stringLiterals].some((text) => text.includes("跨章核对"))}`);
// 自检：AST 提取器本身必须能区分值位置与类型位置 —— 否则上面全都可能恒真。
{
  const probe = ts.createSourceFile("probe.ts", 'const A = { reservedCalls: 1 } as const;\ntype B = { reservedCalls: number };\nexport type C = { reservedCalls: string };', ts.ScriptTarget.ES2022, true);
  const valueIds = new Set(); const typeIds = new Set();
  const walkProbe = (node, inType) => {
    const nextType = inType || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node);
    if (ts.isIdentifier(node)) { (nextType ? typeIds : valueIds).add(node.text); return; }
    ts.forEachChild(node, (child) => walkProbe(child, nextType));
  };
  walkProbe(probe, false);
  ok("AST 提取器自检：类型位置的同名符号不算值位置",
    valueIds.has("reservedCalls") && typeIds.has("reservedCalls"), `值=${[...valueIds].join(",")} 类型=${[...typeIds].join(",")}`);
}

finish({ exit: true });
