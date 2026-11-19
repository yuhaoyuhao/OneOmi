// 思考卡片行为回归：挂载真实 ThoughtCards，替换持久化与系统对话框边界。
// 覆盖搜索、划线转卡片、失败时保留草稿、导出筛选结果和取消导出不写盘。

import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const dom = installDom({
  html: "<!doctype html><html><body><div id='root'></div></body></html>",
  globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent"],
});
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
// getComputedStyle 必须绑定到 window，不能走 installDom 的 globals。
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);

const annotation = (id, quote, note, path, isCard, updatedAt, pdf) => ({
  id,
  path,
  quote,
  start: 0,
  end: quote.length,
  prefix: "",
  suffix: "",
  note,
  isCard,
  color: isCard ? "card" : "underline",
  ...(pdf === undefined ? {} : { pdf }),
  createdAt: updatedAt - 1000,
  updatedAt,
});

const state = {
  annotations: [
    annotation("c1", "Alpha 原文", "Alpha idea", "/docs/alpha.md", true, 3),
    annotation("c2", "Beta 原文", "Beta idea", "/docs/beta.md", true, 2),
    annotation("u1", "Underline 原文", "", "/docs/alpha.md", false, 1),
    annotation("p1", "PDF 原文", "PDF idea", "/docs/book.pdf", true, 4, {
      page: 4,
      documentHash: "d".repeat(64),
      textSource: "ocr",
      rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    }),
  ],
  failUpdate: false,
  saveCalls: [],
  dialogPath: "/tmp/thought-cards.md",
  confirmResult: true,
  confirmCalls: [],
  sourceCalls: [],
  knowledgeChecks: [],
  revisions: [],
  annotationTrash: [],
  revisionTrash: [],
  revisionCardUpdates: [],
  revisionDeletes: [],
  revisionReads: 0,
  sourceMode: "ok",
  updateGate: null,
  updateCalls: [],
  deleteGate: null,
  deleteCalls: 0,
  draftEvents: [],
  busyEvents: [],
  closeCalls: 0,
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const annotationsModule = {
  readAnnotations: async () => clone(state.annotations),
  readAnnotationTrash: async () => clone(state.annotationTrash),
  updateAnnotation: async (id, patch) => {
    state.updateCalls.push({ id, patch: clone(patch) });
    if (state.failUpdate) throw new Error("模拟写入失败");
    if (state.updateGate) await state.updateGate.promise;
    const item = state.annotations.find((candidate) => candidate.id === id);
    if (!item) return null;
    Object.assign(item, patch, { updatedAt: Date.now() });
    return clone(item);
  },
  deleteAnnotation: async (id) => {
    state.deleteCalls += 1;
    if (state.deleteGate) await state.deleteGate.promise;
    const deleted = state.annotations.find((item) => item.id === id);
    const before = state.annotations.length;
    state.annotations = state.annotations.filter((item) => item.id !== id);
    if (deleted) state.annotationTrash.unshift({ deletedAt: Date.now(), annotation: clone(deleted) });
    return state.annotations.length !== before;
  },
  restoreAnnotationFromTrash: async (id) => {
    const index = state.annotationTrash.findIndex((entry) => entry.annotation.id === id);
    if (index < 0) return null;
    const [entry] = state.annotationTrash.splice(index, 1);
    state.annotations.push(clone(entry.annotation));
    return clone(entry.annotation);
  },
  retagAnnotations: async (ids, change) => {
    state.retagCalls = [...(state.retagCalls ?? []), { ids: [...ids], change: clone(change) }];
    const changed = [];
    for (const item of state.annotations) {
      if (!ids.includes(item.id)) continue;
      const tags = (item.tags ?? []).filter((tag) => !(change.remove ?? []).includes(tag));
      for (const tag of change.add ?? []) if (!tags.includes(tag)) tags.push(tag);
      item.tags = tags;
      changed.push(clone(item));
    }
    return changed;
  },
};
const studyCardsModule = {
  readStudyCards: async () => clone(state.studyCards ?? []),
  subscribeStudy: () => () => {},
  deleteStudyCard: async (id) => {
    const before = (state.studyCards ?? []).length;
    state.studyCards = (state.studyCards ?? []).filter((card) => card.id !== id);
    return state.studyCards.length !== before;
  },
};
const api = {
  saveTextFile: async (path, content, expectedOriginal, createNew) => {
    state.saveCalls.push({ path, content, expectedOriginal, createNew });
    if (state.saveError) throw new Error(state.saveError);
    return { path, bytes: content.length, fingerprint: "test", snapshot: null };
  },
};
const dialog = {
  save: async () => state.dialogPath,
  open: async () => state.folderPath ?? null,
  confirm: async (_message, options) => { state.confirmCalls.push(options ?? {}); return state.confirmResult; },
};

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

// checkExport.ts 只有类型 import；任何运行时依赖都给空对象。
const checkExportModule = loadTs("src/lib/checkExport.ts", {}, { resolve: () => ({}) });

const componentModule = loadTs("src/components/ThoughtCards.tsx", {
  "../lib/annotations": annotationsModule,
  "../lib/readingAi": {
    sourceFromAnnotation: item => ({ path: item.path, quote: item.quote, start: item.start, end: item.end, prefix: item.prefix, suffix: item.suffix, heading: "", annotationId: item.id, ...(item.pdf === undefined ? {} : { pdf: clone(item.pdf) }) }),
    readReadingAnalyses: async () => state.aiHistory ?? [],
    subscribeReadingAnalyses: () => () => {},
  },
  "../lib/knowledgeChecks": {
    readKnowledgeChecks: async () => clone(state.knowledgeChecks),
    subscribeKnowledgeChecks: () => () => {},
  },
  "../lib/checkRevisions": {
    readCheckRevisions: async () => { state.revisionReads += 1; return clone(state.revisions); },
    readCheckRevisionTrash: async () => clone(state.revisionTrash),
    subscribeCheckRevisions: () => () => {},
    setCheckRevisionCard: async (id, isCard) => {
      state.revisionCardUpdates.push({ id, isCard });
      const found = state.revisions.find((item) => item.id === id);
      if (!found) return null;
      found.isCard = isCard;
      return clone(found);
    },
    deleteCheckRevision: async (id) => {
      state.revisionDeletes.push(id);
      const deleted = state.revisions.find((item) => item.id === id);
      const before = state.revisions.length;
      state.revisions = state.revisions.filter((item) => item.id !== id);
      if (deleted) state.revisionTrash.unshift({ deletedAt: Date.now(), revision: clone(deleted) });
      return state.revisions.length !== before;
    },
    restoreCheckRevisionFromTrash: async (id) => {
      const index = state.revisionTrash.findIndex((entry) => entry.revision.id === id);
      if (index < 0) return null;
      const [entry] = state.revisionTrash.splice(index, 1);
      state.revisions.push(clone(entry.revision));
      return clone(entry.revision);
    },
  },
  "../lib/checkExport": checkExportModule,
  "../lib/api": { api },
  "../lib/chatAttachments": loadTs("src/lib/chatAttachments.ts", {}, { resolve: () => ({}) }),
  "@tauri-apps/plugin-dialog": dialog,
  "../lib/noteFilters": loadTs("src/lib/noteFilters.ts"),
  "../lib/annotationExport": loadTs("src/lib/annotationExport.ts", { "./reviewSchedule": loadTs("src/lib/reviewSchedule.ts") }),
  "../lib/studyCards": studyCardsModule,
  "../lib/paths": loadTs("src/lib/paths.ts"),
});
const ThoughtCards = componentModule.ThoughtCards ?? componentModule.default;
const host = document.getElementById("root");
const root = (await import("react-dom/client")).createRoot(host);
const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await tick();
  });
};
const aiLaunches = [];
// 笔记页是整页：App 切到别的标签前，通过这个 ref 问页面能不能离开。
const leaveRef = { current: null };
const pressEscape = () => act(async () => { dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await tick(); });
const render = async () => {
  await act(async () => {
    root.render(React.createElement(ThoughtCards, {
      onClose: () => { state.closeCalls += 1; },
      leaveRef,
      onOpenSource: async (item) => {
        state.sourceCalls.push(item.id);
        if (state.sourceMode === "throw") throw new Error("模拟打开失败");
        return state.sourceMode === "ok";
      },
      onDraftChange: (dirty) => { state.draftEvents.push(dirty); },
      onBusyChange: (busy) => { state.busyEvents.push(busy); },
      onReadingAi: launch => aiLaunches.push(launch),
      onAttachToChat: attachment => chatAttached.push(attachment),
    }));
    await tick();
  });
  await flush();
};
const chatAttached = [];
const text = () => host?.textContent ?? "";
const buttonWithText = (scope, label) => [...scope.querySelectorAll("button")]
  .find((button) => button.textContent?.includes(label));
const setInput = async (element, value) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    const previous = element.value;
    setter?.call(element, value);
    element._valueTracker?.setValue(previous);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick();
  });
};
const setTextarea = async (element, value) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
    const previous = element.value;
    setter?.call(element, value);
    element._valueTracker?.setValue(previous);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick();
  });
};

await render();
ok("默认只显示思考卡片", text().includes("Alpha 原文") && text().includes("Beta 原文") && !text().includes("Underline 原文"));
ok("打开时自动聚焦搜索", document.activeElement === host.querySelector("input[aria-label='搜索标注']"));

const pageElement = host.querySelector("[role='region'][aria-label='我的笔记']");
ok("笔记是整页，不是弹窗", Boolean(pageElement) && !host.querySelector("[role='dialog']") && !host.querySelector("[aria-modal]") && !host.querySelector(".omi-thought-close"));
const focusable = [...pageElement.querySelectorAll("button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])")];
focusable[0]?.focus();
const tabEvent = new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
focusable[0]?.dispatchEvent(tabEvent);
ok("不拦 Tab：焦点可以走到标题栏的标签", !tabEvent.defaultPrevented && document.activeElement === focusable[0]);
ok("登记了离开检查；没有草稿时可以直接离开", typeof leaveRef.current === "function" && await leaveRef.current() === true && state.closeCalls === 0);

const search = host.querySelector("input[aria-label='搜索标注']");
await setInput(search, "Beta idea");
ok("搜索同时匹配原文和想法", text().includes("Beta 原文") && !text().includes("Alpha 原文"));
await act(async () => { host.querySelector("button[aria-label='清空搜索']")?.click(); await tick(); });

await act(async () => { buttonWithText(host, "所有标注")?.click(); await tick(); });
const underline = host.querySelector("[data-annotation-id='u1']");
ok("所有标注包含划线", Boolean(underline) && text().includes("Underline 原文"));
await act(async () => { buttonWithText(underline, "转为卡片")?.click(); await tick(); });
await flush();
ok("划线可转换为思考卡片且保留原文", state.annotations.find((item) => item.id === "u1")?.isCard === true && state.annotations.find((item) => item.id === "u1")?.quote === "Underline 原文");

await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "加到对话")?.click(); await tick(); });
ok("卡片可以加到 Agent 对话作为附件", chatAttached.length === 1 && chatAttached[0].kind === "note" && chatAttached[0].id === "c1" && chatAttached[0].isCard === true, JSON.stringify(chatAttached));

state.sourceMode = "false";
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "alpha.md")?.click(); await tick(); });
await flush();
ok("原文打开返回 false 时提示可见", text().includes("未能打开原文件"));
state.sourceMode = "throw";
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "alpha.md")?.click(); await tick(); });
await flush();
ok("原文打开异常时提示可见", text().includes("未能打开原文件：模拟打开失败"));
state.sourceMode = "ok";

const cardOne = host.querySelector("[data-annotation-id='c1']");
await act(async () => { buttonWithText(cardOne, "编辑想法")?.click(); await tick(); });
const noteEditor = host.querySelector("textarea[aria-label='编辑想法']");
await setTextarea(noteEditor, "暂存但未成功");
state.failUpdate = true;
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "保存想法")?.click(); await tick(); });
await flush();
ok("保存失败时保留草稿", host.querySelector("textarea[aria-label='编辑想法']")?.value === "暂存但未成功" && text().includes("保存想法失败"));
state.failUpdate = false;
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "保存想法")?.click(); await tick(); });
await flush();

await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "编辑想法")?.click(); await tick(); });
await setTextarea(host.querySelector("textarea[aria-label='编辑想法']"), "转换时也保存");
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "取消卡片")?.click(); await tick(); });
await flush();
const converted = state.annotations.find((item) => item.id === "c1");
ok("编辑中转换卡片会同时保存草稿", converted?.isCard === false && converted?.note === "转换时也保存" && !host.querySelector("[data-annotation-id='c1'] textarea"));

await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c2']"), "编辑想法")?.click(); await tick(); });
await setTextarea(host.querySelector("textarea[aria-label='编辑想法']"), "忙碌期间的草稿");
const updateGate = deferred();
state.updateGate = updateGate;
const sourceCountBeforeBusy = state.sourceCalls.length;
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c2']"), "保存想法")?.click(); await tick(); });
const closeBeforeBusy = state.closeCalls;
await pressEscape();
let leftWhileBusy = null;
await act(async () => { leftWhileBusy = await leaveRef.current(); await tick(); });
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "alpha.md")?.click(); await tick(); });
ok("保存中阻止关闭与回原文", state.closeCalls === closeBeforeBusy && state.sourceCalls.length === sourceCountBeforeBusy && text().includes("尚未完成"));
ok("保存中切到别的标签也被拦住", leftWhileBusy === false);
ok("保存中阻止切换编辑", buttonWithText(host.querySelector("[data-annotation-id='c1']"), "编辑想法")?.disabled === true);
ok("保存中想法输入框禁用", host.querySelector("textarea[aria-label='编辑想法']")?.disabled === true);
updateGate.resolve();
state.updateGate = null;
await flush();
ok("保存完成后通知忙碌状态结束", state.busyEvents.includes(true) && state.busyEvents.at(-1) === false && state.draftEvents.at(-1) === false);

const deleteGate = deferred();
state.deleteGate = deleteGate;
state.deleteCalls = 0;
const cardTwo = host.querySelector("[data-annotation-id='c2']");
await act(async () => {
  buttonWithText(cardTwo, "删除")?.click();
  buttonWithText(cardTwo, "删除")?.click();
  await tick();
});
ok("删除操作串行防双击", state.deleteCalls === 1);
ok("删除确认使用明确的中文动作", state.confirmCalls.at(-1)?.okLabel === "删除笔记" && state.confirmCalls.at(-1)?.cancelLabel === "取消");
deleteGate.resolve();
state.deleteGate = null;
await flush();
ok("删除完成后移除卡片", !state.annotations.some((item) => item.id === "c2"));
await act(async () => { buttonWithText(host, "回收站")?.click(); await tick(); });
await flush();
ok("回收站显示刚删除的笔记", text().includes("Beta 原文") && text().includes("恢复"));
await act(async () => { buttonWithText(host, "恢复")?.click(); await tick(); });
await flush();
ok("回收站恢复后笔记回到列表", state.annotations.some((item) => item.id === "c2") && state.annotationTrash.length === 0);
await act(async () => { buttonWithText(host, "所有标注")?.click(); await tick(); });
await flush();

const allSearch = host.querySelector("input[aria-label='搜索标注']");
await setInput(allSearch, "Alpha");
state.saveCalls = [];
state.dialogPath = "/tmp/alpha-cards.md";
await act(async () => { buttonWithText(host, "导出当前结果")?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
await flush();
ok("导出当前筛选结果并拒绝覆盖", state.saveCalls.length === 1 && state.saveCalls[0].createNew === true && state.saveCalls[0].content.match(/^## /gm)?.length === 2);
ok("导出成功状态可见", text().includes("已导出 2 条记录"));
await setInput(allSearch, "PDF");
state.dialogPath = "/tmp/pdf-cards.md";
await act(async () => { buttonWithText(host, "导出当前结果")?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
await flush();
const pdfExport = state.saveCalls.at(-1)?.content ?? "";
ok("PDF 卡片导出包含页码和 OCR 标识", pdfExport.includes("第 4 页") && pdfExport.includes("OCR 识别文字") && pdfExport.includes("PDF 原文"));
state.dialogPath = null;
await act(async () => { buttonWithText(host, "导出当前结果")?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
await flush();
ok("取消导出不写盘", state.saveCalls.length === 2);
state.dialogPath = "/tmp/gone/pdf-cards.md";
state.saveError = "目标目录不存在";
await act(async () => { buttonWithText(host, "导出当前结果")?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
await flush();
ok("目录不存在不误报为文件已存在", host.querySelector(".omi-thought-error")?.textContent === "导出失败：目标目录不存在");
state.saveError = "目标已存在，请换一个文件名";
await act(async () => { buttonWithText(host, "导出当前结果")?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
await flush();
ok("目标已存在提示换名", host.querySelector(".omi-thought-error")?.textContent === "导出失败：目标文件已存在，请换一个文件名。");
state.saveError = null;

await setInput(host.querySelector("input[aria-label='搜索标注']"), "");
const aiCard = host.querySelector('[data-annotation-id="c1"]');
const pdfCard = host.querySelector('[data-annotation-id="p1"]');
await act(async () => { buttonWithText(pdfCard, '问这段')?.click(); await tick(); });
ok('PDF 卡片问答携带页码和 OCR 来源', aiLaunches.at(-1)?.source.pdf?.page === 4 && aiLaunches.at(-1)?.source.pdf?.textSource === 'ocr');
await act(async () => { buttonWithText(aiCard, '问这段')?.click(); await tick(); });
ok('卡片问答携带原文和稳定标注 id', aiLaunches.at(-1)?.source.quote === 'Alpha 原文' && aiLaunches.at(-1)?.source.annotationId === 'c1');
await act(async () => { buttonWithText(aiCard, '检查我的理解')?.click(); await tick(); });
ok('理解检查从卡片读取用户原话', aiLaunches.at(-1)?.mode === 'check' && aiLaunches.at(-1)?.understanding === state.annotations.find(item => item.id === 'c1').note);
await act(async () => { buttonWithText(aiCard, '编辑想法')?.click(); await tick(); });
await setTextarea(aiCard.querySelector('textarea'), '');
await act(async () => { buttonWithText(aiCard, '保存想法')?.click(); await tick(); });
await flush();
state.aiHistory = [{ id: 'review-history', createdAt: 42, cardId: 'c1', task: { mode: 'check', source: { annotationId: 'c1' }, understanding: '这是检查时保留的原话' } }];
await render();
ok('空笔记卡片展示检查时的原话', text().includes('理解检查时的原话') && text().includes('这是检查时保留的原话'));
ok('展示历史理解不覆盖原笔记', state.annotations.find(item => item.id === 'c1').note === '');
await act(async () => { buttonWithText(host, '查看 AI 记录')?.click(); await tick(); });
ok('查看记录指定最新分析直接打开', aiLaunches.at(-1)?.analysisId === 'review-history');

state.knowledgeChecks = [{
  id: 'kc-1', createdAt: 50, originalUnderstanding: '整篇理解',
  task: { mode: 'document', understanding: '整篇理解', source: { path: '/docs/alpha.md', quote: '', start: 0, end: 0, prefix: '', suffix: '', heading: '' } },
  response: { answer: '检查回答', packet: { evidence: [] }, usage: null, checks: [], supplements: [], limitations: [], gaps: [], status: { kind: 'complete' } },
}];
await render();
await act(async () => { buttonWithText(host, '编辑想法')?.click(); await tick(); });
await setTextarea(host.querySelector("textarea[aria-label='编辑想法']"), '切到检查页前的草稿');
await act(async () => { buttonWithText(host, '理解检查')?.click(); await tick(); });
const launchesBeforeCheck = aiLaunches.length;
state.confirmResult = false;
await act(async () => { buttonWithText(host, '打开检查')?.click(); await tick(); });
await flush();
ok('有未保存想法时打开检查先确认，拒绝则不启动', aiLaunches.length === launchesBeforeCheck && state.draftEvents.at(-1) === true);
state.confirmResult = true;
await act(async () => { buttonWithText(host, '打开检查')?.click(); await tick(); });
await flush();
ok('确认丢弃后打开指定检查', aiLaunches.length === launchesBeforeCheck + 1 && aiLaunches.at(-1)?.knowledgeAnalysisId === 'kc-1');

state.knowledgeChecks = [{
  id: 'kc-revision', createdAt: 60, originalUnderstanding: '检查前理解',
  task: { mode: 'document', understanding: '检查前理解', source: { path: '/docs/alpha.md', quote: '', start: 0, end: 0, prefix: '', suffix: '', heading: '' } },
  response: { answer: '检查回答', packet: { evidence: [] }, usage: null, checks: [], supplements: [], limitations: [], gaps: [], status: { kind: 'complete' } },
}];
state.revisions = [{
  id: 'rev-card-1', checkId: 'kc-revision', createdAt: 61, text: '修订后的理解', isCard: true,
  source: { path: '/docs/alpha.md', quote: '', start: 0, end: 0, prefix: '', suffix: '', heading: '' },
  sourceDocumentHash: 'a'.repeat(64),
}];
let openedRevisionSource = null;
await act(async () => {
  root.render(React.createElement(ThoughtCards, {
    onClose: () => {},
    onOpenSource: async () => false,
    onOpenReadingSource: async (source, options) => { openedRevisionSource = { source, options }; return true; },
    onReadingAi: launch => aiLaunches.push(launch),
  }));
  await tick();
});
await flush();
await act(async () => { buttonWithText(host, "思考卡片")?.click(); await tick(); });
await flush();
ok('revision cards show the user-written revision beside the original check', text().includes('修订卡片') && text().includes('检查前理解') && text().includes('修订后的理解'));
const cardCount = state.annotations.filter((item) => item.isCard).length + state.revisions.filter((item) => item.isCard).length;
ok('card tab counts both annotation and revision cards', [...host.querySelectorAll('[role="tab"]')].find((item) => item.textContent.startsWith('思考卡片'))?.querySelector('span')?.textContent === String(cardCount));
const revisionCard = host.querySelector('.omi-check-revision-card');
await act(async () => { buttonWithText(revisionCard, 'alpha.md')?.click(); await tick(); });
await flush();
ok('revision card opens its source with the saved document hash', openedRevisionSource?.source.path === '/docs/alpha.md' && openedRevisionSource?.options?.focusExpectedHash === 'a'.repeat(64));
await act(async () => { buttonWithText(revisionCard, '取消卡片')?.click(); await tick(); });
await flush();
ok('removing a revision card keeps its user revision as a stored item', state.revisionCardUpdates.at(-1)?.id === 'rev-card-1' && state.revisionCardUpdates.at(-1)?.isCard === false);
await act(async () => { buttonWithText(host, '所有标注')?.click(); await tick(); });
const allRevisionCard = host.querySelector('.omi-check-revision-card');
await act(async () => { buttonWithText(allRevisionCard, '删除')?.click(); await tick(); });
await flush();
ok('deleting a revision does not delete the owning check history', state.revisionDeletes.at(-1) === 'rev-card-1' && state.knowledgeChecks.some((item) => item.id === 'kc-revision') && !text().includes('修订后的理解'));
await act(async () => { buttonWithText(host, "回收站")?.click(); await tick(); });
await flush();
ok('回收站显示已删除的理解修订', text().includes('修订后的理解') && text().includes('恢复'));
await act(async () => { buttonWithText(host, "恢复")?.click(); await tick(); });
await flush();
ok('恢复理解修订后重新出现在列表', state.revisions.some((item) => item.id === 'rev-card-1') && state.revisionTrash.length === 0);
state.revisions = [{
  id: 'rev-card-2', checkId: 'kc-revision', createdAt: 62, text: '用于导出的修订', isCard: true,
  source: { path: '/docs/alpha.md', quote: '', start: 0, end: 0, prefix: '', suffix: '', heading: '' },
  sourceDocumentHash: 'a'.repeat(64),
}];
state.dialogPath = "/tmp/revised-cards.md";
await render();
await flush();
const pathToggle = host.querySelector(".omi-thought-path-toggle input");
await act(async () => { pathToggle?.click(); await tick(); });
state.saveCalls = [];
await act(async () => { buttonWithText(host, "导出当前结果")?.click(); await tick(); });
await flush();
const revisedExport = state.saveCalls.at(-1)?.content ?? "";
await act(async () => { buttonWithText(host, "思考卡片")?.click(); await tick(); });
await flush();
state.saveCalls = [];
await act(async () => { buttonWithText(host, "导出当前结果")?.click(); await tick(); });
await flush();
const visibleRevisedExport = state.saveCalls.at(-1)?.content ?? "";
ok("card export follows the visible revision and uses absolute paths only after opting in", visibleRevisedExport.includes("用于导出的修订") && visibleRevisedExport.includes("/docs/alpha.md") && !visibleRevisedExport.includes("““"), visibleRevisedExport.slice(0,240));

await act(async () => {
  root.render(React.createElement(ThoughtCards, {
    onClose: () => {},
    onOpenSource: async () => true,
    onReadingAi: launch => aiLaunches.push(launch),
    initialTab: "all",
    initialFileFilter: "/docs/alpha.md",
  }));
  await tick();
});
await flush();
ok("初始页签与文件筛选可直接打开当前文档全部笔记", [...host.querySelectorAll('[role="tab"]')].find((item) => item.getAttribute("aria-selected") === "true")?.textContent?.startsWith("所有标注") && text().includes("Alpha 原文") && text().includes("Underline 原文"));

console.log("\n2.0 B1 筛选与标签、B11 导出格式\n");
const alphaCard = state.annotations.find((item) => item.id === "c1");
if (alphaCard) alphaCard.tags = ["灯塔"];
await act(async () => { root.render(null); await tick(); });
await act(async () => {
  root.render(React.createElement(ThoughtCards, { onClose: () => {}, onOpenSource: async () => true, initialTab: "all", onStartReview: () => { state.reviewOpened = (state.reviewOpened ?? 0) + 1; } }));
  await tick();
});
await flush();
ok("标注显示标签", [...host.querySelectorAll(".omi-thought-tags button")].some((button) => button.textContent === "#灯塔"));
await act(async () => { [...host.querySelectorAll(".omi-thought-tags button")].find((button) => button.textContent === "#灯塔")?.click(); await tick(); });
await flush();
ok("点标签只看这个标签", text().includes("Alpha 原文") && !text().includes("Beta 原文") && !text().includes("Underline 原文"));
ok("按标签筛选时修订卡片不出现", !host.querySelector(".omi-check-revision-card"));
await act(async () => { buttonWithText(host, "清除筛选")?.click(); await tick(); });
await flush();
const colorSelect = host.querySelector("select[aria-label='按颜色筛选']");
await act(async () => {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
  setter.call(colorSelect, "underline");
  colorSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await tick();
});
await flush();
ok("按颜色筛选：只剩下划线", text().includes("Underline 原文") && !text().includes("Alpha 原文"));
await act(async () => { buttonWithText(host, "清除筛选")?.click(); await tick(); });
await flush();
await act(async () => { buttonWithText(host, "多选")?.click(); await tick(); });
await act(async () => { buttonWithText(host, "全选当前")?.click(); await tick(); });
await setInput(host.querySelector("input[aria-label='批量标签']"), "复习 #重点");
await act(async () => { buttonWithText(host, "加标签")?.click(); await tick(); });
await flush();
const retag = state.retagCalls?.at(-1);
ok("批量加标签：一次调用，标签已拆分规整", retag && retag.change.add.join(",") === "复习,重点" && retag.ids.length === state.annotations.length && text().includes("加上标签"));
await act(async () => { buttonWithText(host, "完成")?.click(); await tick(); });

state.saveCalls = [];
await act(async () => { buttonWithText(host, "更多格式")?.click(); await tick(); });
ok("导出菜单列出四种格式", host.querySelectorAll(".omi-thought-export-menu button").length === 4);
await act(async () => { buttonWithText(host.querySelector(".omi-thought-export-menu"), "Readwise CSV")?.click(); await tick(); });
await flush();
ok("Readwise CSV 带表头", state.saveCalls.at(-1)?.content.startsWith("Highlight,Title,Author,URL,Note,Location,Date\r\n") && state.saveCalls.at(-1)?.createNew === true);
await act(async () => { buttonWithText(host, "更多格式")?.click(); await tick(); });
await act(async () => { buttonWithText(host.querySelector(".omi-thought-export-menu"), "Anki 牌组")?.click(); await tick(); });
await flush();
const ankiExport = state.saveCalls.at(-1)?.content ?? "";
// 前面的用例把 u1 转成了卡片、把 c1 转回了划线；按当前状态判断。
const ankiCards = state.annotations.filter((item) => item.isCard);
const ankiNonCards = state.annotations.filter((item) => !item.isCard);
ok("Anki 只导出卡片", ankiExport.startsWith("#separator:tab") && ankiCards.length > 0 && ankiNonCards.length > 0
  && ankiCards.every((item) => ankiExport.includes(item.quote)) && ankiNonCards.every((item) => !ankiExport.includes(item.quote)));
state.folderPath = "/exports/vault";
await act(async () => { buttonWithText(host, "更多格式")?.click(); await tick(); });
await act(async () => { buttonWithText(host.querySelector(".omi-thought-export-menu"), "Obsidian 笔记")?.click(); await tick(); });
await flush();
const obsidianSaves = state.saveCalls.filter((call) => call.path.startsWith("/exports/vault/"));
ok("Obsidian：每篇文档一个笔记，写进所选文件夹", obsidianSaves.length === new Set(state.annotations.map((item) => item.path)).size && obsidianSaves.some((call) => call.path === "/exports/vault/alpha.md" && call.content.startsWith("---\nsource: \"alpha.md\"")));
await act(async () => { buttonWithText(host, "开始复习")?.click(); await tick(); });
ok("开始复习按钮交给宿主", state.reviewOpened === 1);

state.studyCards = [{ id: "s1", front: "灯塔怎么区分航道？", back: "闪光周期", origin: "flashcard", createdAt: 5, updatedAt: 5, source: { path: "/docs/alpha.md", quote: "闪光周期", start: 0, end: 4, prefix: "", suffix: "", heading: "" } }];
await act(async () => { root.render(null); await tick(); });
await act(async () => {
  root.render(React.createElement(ThoughtCards, { onClose: () => {}, onOpenSource: async () => true, initialTab: "qa", onOpenCardSource: async (source) => { state.cardSource = source; return true; } }));
  await tick();
});
await flush();
ok("问答卡页签列出正反面", text().includes("灯塔怎么区分航道？") && text().includes("闪光周期") && text().includes("闪卡"));
await act(async () => { buttonWithText(host.querySelector(".omi-qa-card"), "alpha.md")?.click(); await tick(); });
ok("问答卡可以回到原文", state.cardSource?.quote === "闪光周期");
state.confirmResult = true;
await act(async () => { buttonWithText(host.querySelector(".omi-qa-card"), "删除")?.click(); await tick(); });
await flush();
ok("删除问答卡", state.studyCards.length === 0 && !text().includes("灯塔怎么区分航道？"));

// 2.0 D4：生词本是来源为 vocab 的问答卡。
state.studyCards = [
  { id: "s2", front: "雾天怎么办？", back: "雾笛", origin: "quiz", createdAt: 6, updatedAt: 6 },
  { id: "s3", front: "lighthouse  /ˈlaɪtˌhaʊs/", back: "n. 灯塔", origin: "vocab", originId: "vocab:zh-Hans:lighthouse", createdAt: 7, updatedAt: 7 },
];
await act(async () => { root.render(null); await tick(); });
await act(async () => {
  root.render(React.createElement(ThoughtCards, { onClose: () => {}, onOpenSource: async () => true, initialTab: "qa", onOpenCardSource: async () => true }));
  await tick();
});
await flush();
ok("问答卡页签：默认列出全部，生词本按钮带生词数", text().includes("雾天怎么办？") && text().includes("lighthouse") && buttonWithText(host, "生词本")?.textContent === "生词本 1");
await act(async () => { buttonWithText(host, "生词本")?.click(); await tick(); });
const vocabCards = [...host.querySelectorAll(".omi-qa-card")];
ok("只看生词本：只列 vocab 卡，标为「生词」", vocabCards.length === 1 && vocabCards[0].textContent.includes("lighthouse") && vocabCards[0].querySelector(".omi-thought-kind")?.textContent === "生词" && !text().includes("雾天怎么办？"));
await act(async () => { buttonWithText(host, "全部问答卡")?.click(); await tick(); });
ok("切回全部问答卡", host.querySelectorAll(".omi-qa-card").length === 2);
state.studyCards = state.studyCards.filter((card) => card.origin !== "vocab");
await act(async () => { root.render(null); await tick(); });
await act(async () => {
  root.render(React.createElement(ThoughtCards, { onClose: () => {}, onOpenSource: async () => true, initialTab: "qa", onOpenCardSource: async () => true }));
  await tick();
});
await flush();
await act(async () => { buttonWithText(host, "生词本")?.click(); await tick(); });
ok("生词本为空时说明怎么加入", host.querySelectorAll(".omi-qa-card").length === 0 && text().includes("选中文字后点「翻译」"));

await act(async () => { root.unmount(); await tick(); });
finish({ exit: true });
