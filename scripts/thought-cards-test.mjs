// 思考卡片行为回归：挂载真实 ThoughtCards，替换持久化与系统对话框边界。
// 覆盖搜索、划线转卡片、失败时保留草稿、导出筛选结果和取消导出不写盘。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import React, { act } from "react";
import { JSDOM } from "jsdom";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://oneomi.test/",
});
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Node: dom.window.Node,
  Event: dom.window.Event,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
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
  confirm: async (_message, options) => { state.confirmCalls.push(options ?? {}); return state.confirmResult; },
};

const deferred = () => {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
};

function compileModule(sourcePath) {
  let source = readFileSync(sourcePath, "utf8");
  source = source.replace(/import\s+["']\.\/thought-cards\.css["'];?\s*/g, "");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const localModule = { exports: {} };
  const localRequire = (specifier) => {
    if (specifier === "../lib/annotations") return annotationsModule;
    if (specifier === "../lib/readingAi") return {
      sourceFromAnnotation: item => ({ path: item.path, quote: item.quote, start: item.start, end: item.end, prefix: item.prefix, suffix: item.suffix, heading: "", annotationId: item.id, ...(item.pdf === undefined ? {} : { pdf: clone(item.pdf) }) }),
      readReadingAnalyses: async () => state.aiHistory ?? [],
      subscribeReadingAnalyses: () => () => {},
    };
    if (specifier === "../lib/knowledgeChecks") return {
      readKnowledgeChecks: async () => clone(state.knowledgeChecks),
      subscribeKnowledgeChecks: () => () => {},
    };
    if (specifier === "../lib/checkRevisions") return {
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
    };
    if (specifier === "../lib/checkExport") return checkExportModule;
    if (specifier === "../lib/api") return { api };
    if (specifier === "@tauri-apps/plugin-dialog") return dialog;
    if (specifier === "react") return nativeRequire("react");
    if (specifier === "react/jsx-runtime") return nativeRequire("react/jsx-runtime");
    return nativeRequire(specifier);
  };
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
}

const checkExportModule = await (async () => {
  const sourcePath = join(ROOT, "src/lib/checkExport.ts");
  const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const localModule = { exports: {} };
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(() => ({}), localModule, localModule.exports);
  return localModule.exports;
})();

const componentModule = compileModule(join(ROOT, "src/components/ThoughtCards.tsx"));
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
const render = async () => {
  await act(async () => {
    root.render(React.createElement(ThoughtCards, {
      onClose: () => { state.closeCalls += 1; },
      onOpenSource: async (item) => {
        state.sourceCalls.push(item.id);
        if (state.sourceMode === "throw") throw new Error("模拟打开失败");
        return state.sourceMode === "ok";
      },
      onDraftChange: (dirty) => { state.draftEvents.push(dirty); },
      onBusyChange: (busy) => { state.busyEvents.push(busy); },
      onReadingAi: launch => aiLaunches.push(launch),
    }));
    await tick();
  });
  await flush();
};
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

const dialogElement = host.querySelector("[role='dialog']");
const focusable = [...dialogElement.querySelectorAll("button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])")];
focusable[0]?.focus();
focusable[0]?.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
ok("Tab 焦点保持在弹层内", document.activeElement === focusable.at(-1));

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
await act(async () => { host.querySelector("button[aria-label='关闭思考卡片']")?.click(); await tick(); });
await act(async () => { buttonWithText(host.querySelector("[data-annotation-id='c1']"), "alpha.md")?.click(); await tick(); });
ok("保存中阻止关闭与回原文", state.closeCalls === closeBeforeBusy && state.sourceCalls.length === sourceCountBeforeBusy && text().includes("尚未完成"));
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

await act(async () => { root.unmount(); await tick(); });
console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
