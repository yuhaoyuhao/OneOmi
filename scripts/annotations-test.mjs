// Annotation storage and rendered Markdown behaviour. The component is loaded
// from its real TypeScript source so Range wrapping and React state are tested
// in jsdom instead of by duplicating the implementation in this file.
import { createHash } from "node:crypto";
import React, { act } from "react";
import { bilingualModules, createChecks, installDom, loadTs, markdownEnhanceModule, readingPresetsStub, selectionToolbarModules } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const state = { content: null, trashContent: null, writes: [], writeAttempts: 0, failOnAttempt: null, holdWrite: null };
const fingerprint = (content) => content === null ? "" : createHash("sha256").update(content).digest("hex");
const fakeApi = {
  readAppData: async (name) => {
    const content = name === "annotations.json" ? state.content : state.trashContent;
    return { name, content, fingerprint: content === null ? undefined : fingerprint(content), exists: content !== null };
  },
  writeAppData: async (name, content, expectedFingerprint) => {
    if (state.holdWrite) await state.holdWrite;
    state.writeAttempts += 1;
    if (state.failWrite || state.failOnAttempt === state.writeAttempts) throw new Error("模拟写入失败");
    const current = name === "annotations.json" ? state.content : state.trashContent;
    if (expectedFingerprint !== undefined && expectedFingerprint !== null && expectedFingerprint !== fingerprint(current)) {
      throw new Error("数据已被其他操作修改，请重新加载后重试");
    }
    state.writes.push({ name, content });
    if (name === "annotations.json") state.content = content;
    else state.trashContent = content;
    return { name, bytes: content.length, fingerprint: fingerprint(content), snapshot: null };
  },
};

const annotationModule = loadTs("src/lib/annotations.ts", {
  "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: fakeApi } }),
  "./storageValidators": loadTs("src/lib/storageValidators.ts"),
});
const {
  AnnotationStorageError,
  createAnnotation,
  deleteAnnotation,
  readAnnotationTrash,
  readAnnotations,
  restoreAnnotationFromTrash,
  subscribeAnnotations,
  updateAnnotation,
} = annotationModule;

console.log("\nAnnotation storage\n");
state.content = null;
state.trashContent = null;
state.writes.length = 0;
state.writeAttempts = 0;
state.failOnAttempt = null;
ok("空存储读为空数组", (await readAnnotations()).length === 0);

const first = await createAnnotation({ path: "/doc.md", quote: "跨节点", start: 0, end: 3, prefix: "", suffix: "后文", note: "想法", isCard: true, color: "card" });
const secondPromise = createAnnotation({ path: "/doc.md", quote: "重复", start: 4, end: 6, prefix: "跨节点", suffix: "", note: "", color: "underline" });
const second = await secondPromise;
ok("创建保存 version 1", JSON.parse(state.content).version === 1 && JSON.parse(state.content).annotations.length === 2);
ok("并行写入保留两个标注", (await readAnnotations("/doc.md")).length === 2);
const updated = await updateAnnotation(first.id, { note: "更新后的想法", isCard: false });
ok("更新 note/card", updated?.note === "更新后的想法" && updated?.isCard === false);
let staleUpdateError = null;
try { await updateAnnotation(first.id, { note: "不应覆盖" }, "旧想法"); } catch (error) { staleUpdateError = error; }
ok("侧栏保存使用旧笔记时拒绝覆盖新内容", staleUpdateError instanceof AnnotationStorageError && (await readAnnotations())[0].note === "更新后的想法");
ok("删除只删除目标标注", await deleteAnnotation(second.id) && (await readAnnotations()).length === 1);
ok("删除会保留可恢复副本", (await readAnnotationTrash()).length === 1 && (await readAnnotationTrash())[0].annotation.id === second.id);
ok("回收站恢复不会覆盖现有标注", (await restoreAnnotationFromTrash(second.id))?.id === second.id && (await readAnnotations()).length === 2 && (await readAnnotationTrash()).length === 0);

// The second write (main document) can fail after the trash copy succeeds.
// The implementation must roll the trash copy back and leave the annotation.
state.failOnAttempt = state.writeAttempts + 2;
let secondWriteError = null;
try { await deleteAnnotation(second.id); } catch (error) { secondWriteError = error; }
state.failOnAttempt = null;
ok("主数据第二次写入失败时删除整体回滚", String(secondWriteError).includes("模拟写入失败") && (await readAnnotations()).length === 2 && (await readAnnotationTrash()).length === 0);

state.content = "{bad json";
const writesBeforeCorrupt = state.writes.length;
let corruptError = null;
try { await readAnnotations(); } catch (error) { corruptError = error; }
ok("损坏数据明确报错", corruptError instanceof AnnotationStorageError);
try { await createAnnotation({ path: "/doc.md", quote: "不会覆盖", start: 0, end: 1 }); } catch { /* expected */ }
ok("损坏数据不会被静默覆盖", state.writes.length === writesBeforeCorrupt);

state.content = "";
let emptyError = null;
try { await createAnnotation({ path: "/doc.md", quote: "空文件也不会覆盖", start: 0, end: 1 }); } catch (error) { emptyError = error; }
ok("存在但为空的 annotations.json 明确报错", emptyError instanceof AnnotationStorageError);

state.content = JSON.stringify({ version: 1, annotations: [] });
state.failWrite = true;
let writeError = null;
try { await createAnnotation({ path: "/doc.md", quote: "失败", start: 0, end: 1 }); } catch (error) { writeError = error; }
ok("写入失败向调用方抛错", String(writeError).includes("模拟写入失败"));
ok("写入失败不伪造标注", (await readAnnotations()).length === 0);
state.failWrite = false;

state.content = JSON.stringify({ version: 1, annotations: [] });
const notifications = [];
const unsubscribe = subscribeAnnotations((document) => {
  notifications.push(document.annotations.length);
  throw new Error("订阅者故意失败");
});
const notified = await createAnnotation({ path: "/notify.md", quote: "通知", start: 0, end: 2 });
unsubscribe();
ok("成功写入后发布订阅", notified.id && notifications.at(-1) === 1);
ok("订阅异常不影响写入结果", (await readAnnotations("/notify.md")).length === 1);

console.log("\nRendered Markdown annotations\n");
const dom = installDom({ globals: ["HTMLTextAreaElement", "NodeFilter", "Event", "MouseEvent", "KeyboardEvent", "TouchEvent", "Range"] });
dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);
let rangeRect = { left: 40, right: 80, top: 0, bottom: 20, width: 40, height: 20 };
dom.window.Range.prototype.getBoundingClientRect = () => rangeRect;
if (!dom.window.CSS) dom.window.CSS = {};
if (!dom.window.CSS.escape) dom.window.CSS.escape = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
globalThis.CSS = dom.window.CSS;

state.content = JSON.stringify({ version: 1, annotations: [] });
let toolbarPresets = [];
const lookups = [];
const componentModule = loadTs("src/components/AnnotatedMarkdown.tsx", {
  ...selectionToolbarModules(lookups),
  "../lib/markdownEnhance": markdownEnhanceModule(),
  ...bilingualModules(),
  "../lib/markdownSanitize": loadTs("src/lib/markdownSanitize.ts"),
  "../lib/annotations": annotationModule,
  "../lib/api": { api: { knowledgeEnsureDocument: async (path) => ({ path, hash: "a".repeat(64) }) } },
  // 列表在测试末尾才填入；前面的用例与没有预设动作时一致。
  "../lib/readingPresets": readingPresetsStub(() => toolbarPresets),
});
const AnnotatedMarkdown = componentModule.default;
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = (await import("react-dom/client")).createRoot(host);
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const draftEvents = [];
const savingEvents = [];
const callbacks = {
  onDraftChange: (dirty) => draftEvents.push(dirty),
  onSavingChange: (saving) => savingEvents.push(saving),
};
const render = async (props) => {
  await act(async () => { root.render(React.createElement(AnnotatedMarkdown, { ...callbacks, ...props })); await tick(); });
};
const selectRange = async (startNode, startOffset, endNode, endOffset, eventName = "mouseup") => {
  const range = dom.window.document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = dom.window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  await act(async () => {
    const event = eventName === "keyup"
      ? new dom.window.KeyboardEvent("keyup", { key: "Shift", bubbles: true })
      : new dom.window.MouseEvent("mouseup", { bubbles: true });
    host.querySelector(".annotated-markdown")?.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await tick();
  });
};

await render({ path: "/ui.md", html: '<p>Hello <strong>跨</strong><a href="#x">节点</a> and <em>重复</em> 重复</p><script>bad()</script><img src="x" onerror="bad()">' });
await act(async () => { await tick(); });
ok("HTML 边界再次净化", !host.querySelector("script") && !host.querySelector("[onerror]"));

const strongText = host.querySelector("strong")?.firstChild;
const linkText = host.querySelector("a")?.firstChild;
if (strongText && linkText) {
  await selectRange(strongText, 0, linkText, linkText.textContent?.length ?? 0, "keyup");
}
const toolbar = host.querySelector(".omi-annotation-toolbar");
ok("跨 strong/link 键盘选区出现浮条", Boolean(toolbar));
const underlineButton = [...host.querySelectorAll(".omi-annotation-toolbar button")].find((button) => button.textContent === "划线");
await act(async () => { underlineButton?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("划线保存并跨节点包裹", Boolean(host.querySelector(".omi-annotation-underline")) && Boolean(host.querySelector("strong .omi-annotation-highlight")) && Boolean(host.querySelector("a .omi-annotation-highlight")));
ok("链接仍保留", host.querySelector("a")?.getAttribute("href") === "#x");
ok("保存状态通知导航守卫", savingEvents.includes(true) && savingEvents.at(-1) === false);
const linkMark = host.querySelector("a .omi-annotation-highlight");
const linkClick = linkMark ? new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }) : null;
await act(async () => { linkMark?.dispatchEvent(linkClick); await tick(); });
ok("链接内标注点击阻止跳转", linkClick?.defaultPrevented === true);

const marked = host.querySelector(".omi-annotation-highlight");
await act(async () => { marked?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("点击标注打开编辑弹层", Boolean(host.querySelector(".omi-annotation-existing")));
const noteBox = host.querySelector(".omi-annotation-existing textarea");
if (noteBox) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
    setter?.call(noteBox, "现场记录");
    noteBox.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
  });
}
const cardButton = [...host.querySelectorAll(".omi-annotation-existing button")].find((button) => button.textContent?.includes("转为"));
await act(async () => { cardButton?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("标注可转换思考卡片", (await readAnnotations("/ui.md")).some((item) => item.isCard));

// Same-range selection opens the existing note rather than creating an overlap.
const savedAt = Date.now();
const sameAnnotation = {
  id: "same-range", path: "/same.md", quote: "same", start: 2, end: 6,
  prefix: "A ", suffix: " Z", note: "已有想法", isCard: false, color: "yellow",
  createdAt: savedAt, updatedAt: savedAt,
};
state.content = JSON.stringify({ version: 1, annotations: [sameAnnotation] });
await render({ path: "/same.md", html: "<p>A same Z</p>" });
await act(async () => { await tick(); });
const sameMark = host.querySelector("[data-annotation-id=\"same-range\"]")?.firstChild;
if (sameMark) await selectRange(sameMark, 0, sameMark, sameMark.textContent?.length ?? 0);
ok("完全相同选区打开已有笔记", Boolean(host.querySelector(".omi-annotation-existing")) && !host.querySelector(".omi-annotation-toolbar"));

// A partial overlap is rejected before writing and remains visible to the user.
const paragraphText = host.querySelector(".annotated-markdown p")?.firstChild;
const markedText = host.querySelector("[data-annotation-id=\"same-range\"]")?.firstChild;
const trailingText = host.querySelector(".annotated-markdown p")?.lastChild;
if (paragraphText && markedText && trailingText) await selectRange(paragraphText, 1, trailingText, 1);
ok("部分重叠选区被拒绝", host.textContent.includes("部分重叠") && JSON.parse(state.content).annotations.length === 1);

// A changed context can recover a globally unique quote; repeated ambiguity stays unhighlighted.
const movedAnnotation = {
  id: "moved", path: "/moved.md", quote: "same", start: 0, end: 4,
  prefix: "A ", suffix: " Z", note: "", isCard: true, color: "card",
  createdAt: savedAt, updatedAt: savedAt,
};
state.content = JSON.stringify({ version: 1, annotations: [movedAnnotation] });
await render({ path: "/moved.md", html: "<p>B same Z</p>", focusAnnotationId: "moved" });
await act(async () => { await tick(); });
ok("唯一 quote 在上下文变化后安全回定位", Boolean(host.querySelector("[data-annotation-id=\"moved\"]")));
await render({ path: "/moved.md", html: "<p>B same Z and same Z</p>", focusAnnotationId: "moved" });
await act(async () => { await tick(); });
ok("重复 quote 歧义时不错误高亮", !host.querySelector("[data-annotation-id=\"moved\"]") && host.textContent.includes("未能定位"));

// React replacing dangerouslySetInnerHTML must remove stale decorations.
await render({ path: "/moved.md", html: "<p>完全不同的原文</p>" });
await act(async () => { await tick(); });
ok("HTML 更新会清除旧高亮", !host.querySelector(".omi-annotation-highlight"));

// A ThoughtCards-style mutation in another component refreshes this mounted viewer.
state.content = JSON.stringify({ version: 1, annotations: [] });
rangeRect = { left: 40, right: 80, top: 0, bottom: 20, width: 40, height: 20 };
await render({ path: "/external.md", html: "<p>外部写入</p>" });
await act(async () => { await tick(); });
ok("外部写入前阅读视图无高亮", !host.querySelector(".omi-annotation-highlight"));
await act(async () => { await createAnnotation({ path: "/external.md", quote: "外部写入", start: 0, end: 4, note: "来自卡片面板" }); await tick(); });
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); await tick(); });
ok("跨组件写入后阅读视图自动刷新", host.querySelector(".omi-annotation-highlight")?.textContent === "外部写入");

// Composer is clamped into the viewport and protects non-empty drafts on close.
state.content = JSON.stringify({ version: 1, annotations: [] });
Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 320 });
Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 360 });
rangeRect = { left: 280, right: 320, top: 320, bottom: 348, width: 40, height: 28 };
await render({ path: "/draft.md", html: "<p>写一条草稿</p>" });
const draftText = host.querySelector(".annotated-markdown p")?.firstChild;
if (draftText) await selectRange(draftText, 0, draftText, draftText.textContent?.length ?? 0);
const draftNoteButton = [...host.querySelectorAll(".omi-annotation-toolbar button")].find((button) => button.textContent === "标注");
await act(async () => { draftNoteButton?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
const draftBox = host.querySelector(".omi-annotation-composer textarea");
if (draftBox) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
    setter?.call(draftBox, "未保存的草稿");
    draftBox.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
  });
}
await act(async () => { await tick(); });
ok("草稿变更通知导航守卫", draftEvents.at(-1) === true);
const draftClose = host.querySelector(".omi-annotation-composer .omi-annotation-close");
await act(async () => { draftClose?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("未保存草稿关闭前要求确认", Boolean(host.querySelector(".omi-annotation-confirm")));
const continueEditing = [...host.querySelectorAll(".omi-annotation-confirm button")].find((button) => button.textContent?.includes("继续"));
await act(async () => { continueEditing?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await tick(); });
ok("继续编辑保留草稿", host.querySelector(".omi-annotation-composer textarea")?.value === "未保存的草稿");
ok("浮层位置被限制在视口内", Number.parseFloat(host.querySelector(".omi-annotation-composer")?.getAttribute("style")?.match(/top:\s*([\d.]+)/)?.[1] ?? "999") <= 92);

const typeInto = async (box, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set?.call(box, value);
    box.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await tick();
  });
};
const clickEl = async (element) => {
  await act(async () => { element?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); await tick(); });
};
const noteA = { ...sameAnnotation, id: "note-a", path: "/switch.md", quote: "甲段", start: 0, end: 2, prefix: "", suffix: "，", note: "甲的想法" };
const noteB = { ...sameAnnotation, id: "note-b", path: "/switch.md", quote: "乙段", start: 3, end: 5, prefix: "甲段，", suffix: "，丙段", note: "乙的想法" };
state.content = JSON.stringify({ version: 1, annotations: [noteA, noteB] });
await render({ key: "switch", path: "/switch.md", html: "<p>甲段，乙段，丙段</p>" });
await act(async () => { await tick(); });
dom.window.getSelection()?.removeAllRanges();
await clickEl(host.querySelector('[data-annotation-id="note-a"]'));
await typeInto(host.querySelector(".omi-annotation-existing textarea"), "甲的新想法");
await clickEl(host.querySelector('[data-annotation-id="note-b"]'));
ok("草稿未保存时点击另一条标注先要求确认", Boolean(host.querySelector(".omi-annotation-confirm")));
ok("确认前不覆盖当前草稿", host.querySelector(".omi-annotation-existing textarea")?.value === "甲的新想法" && draftEvents.at(-1) === true);
const tailText = host.querySelector(".annotated-markdown p")?.lastChild;
if (tailText) await selectRange(tailText, 1, tailText, tailText.textContent.length);
ok("草稿未保存时新选区不替换编辑弹层", host.querySelector(".omi-annotation-existing textarea")?.value === "甲的新想法" && !host.querySelector(".omi-annotation-toolbar"));
dom.window.getSelection()?.removeAllRanges();
await clickEl([...host.querySelectorAll(".omi-annotation-confirm button")].find((button) => button.textContent === "放弃草稿"));
await clickEl(host.querySelector('[data-annotation-id="note-b"]'));
ok("放弃草稿后可打开另一条标注", host.querySelector(".omi-annotation-existing textarea")?.value === "乙的想法" && draftEvents.at(-1) === false);

let releaseWrite;
state.holdWrite = new Promise((resolve) => { releaseWrite = resolve; });
await typeInto(host.querySelector(".omi-annotation-existing textarea"), "乙的新想法");
await clickEl([...host.querySelectorAll(".omi-annotation-existing button")].find((button) => button.textContent === "保存"));
ok("保存期间想法输入框禁用", host.querySelector(".omi-annotation-existing textarea")?.disabled === true);
await act(async () => { releaseWrite(); state.holdWrite = null; await new Promise((resolve) => setTimeout(resolve, 5)); await tick(); });
ok("保存完成后写入的是保存时的想法", (await readAnnotations("/switch.md")).find((item) => item.id === "note-b")?.note === "乙的新想法");

state.content = JSON.stringify({ version: 1, annotations: [] });
const aiLaunches = [];
const launchAi = launch => aiLaunches.push(launch);
const aiHtml = '<h1>阅读目标</h1><h2>适用边界</h2><p>这个方法<strong>仅适用于</strong>需求稳定的项目。</p>';
await render({ path: '/ai.md', html: aiHtml, onReadingAi: launchAi });
const aiStart = host.querySelector('strong').firstChild;
const aiEnd = host.querySelector('.annotated-markdown p').lastChild;
await selectRange(aiStart, 0, aiEnd, aiEnd.textContent.length);
const writesBeforeAsk = state.writes.length;
const askButton = [...host.querySelectorAll('.omi-annotation-toolbar button')].find(button => button.textContent === '问这段');
await act(async () => { askButton.click(); await tick(); });
ok('选区问答捕获跨节点原文与标题路径', aiLaunches[0]?.source.quote === '仅适用于需求稳定的项目。' && aiLaunches[0]?.source.heading === '阅读目标 / 适用边界');
ok('打开问答不会自动写入标注', state.writes.length === writesBeforeAsk);
await render({ path: '/ai.md', html: aiHtml, focusSource: aiLaunches[0].source, onReadingAi: launchAi });
ok('AI 出处可重新定位到选区', dom.window.getSelection()?.toString() === aiLaunches[0].source.quote);
ok('出处定位使用中性提示，不把搜索或笔记跳转说成 AI 发送', host.textContent.includes('已定位到原文中的对应摘录。') && !host.textContent.includes('发送时的摘录'));
await render({ path: '/ai.md', html: '<p>原文已经被完全替换</p>', focusSource: aiLaunches[0].source });
ok('原文变化时 AI 出处不错误定位', host.textContent.includes('无法可靠定位'));
const understandingAnnotation = { ...sameAnnotation, id: 'ai-understanding', path: '/understanding.md', note: '这是我的原始理解' };
state.content = JSON.stringify({ version: 1, annotations: [understandingAnnotation] });
await render({ path: '/understanding.md', html: '<p>A same Z</p>', onReadingAi: launchAi });
dom.window.getSelection()?.removeAllRanges();
await act(async () => { host.querySelector('.omi-annotation-highlight').click(); await tick(); });
const checkButton = [...host.querySelectorAll('button')].find(button => button.textContent === '检查我的理解');
await act(async () => { checkButton.click(); await tick(); });
ok('从标注发起理解检查保留原话与标注 id', aiLaunches.at(-1)?.mode === 'check' && aiLaunches.at(-1)?.understanding === '这是我的原始理解' && aiLaunches.at(-1)?.source.annotationId === 'ai-understanding');
state.content = JSON.stringify({ version: 1, annotations: [] });
await render({ path: '/emoji.md', html: `<p>😀${'a'.repeat(63)}<strong>目标</strong>${'b'.repeat(63)}😀</p>`, onReadingAi: launchAi });
const emojiSelection = host.querySelector('strong').firstChild;
await selectRange(emojiSelection, 0, emojiSelection, emojiSelection.textContent.length);
await act(async () => { [...host.querySelectorAll('.omi-annotation-toolbar button')].find(button => button.textContent === '问这段').click(); await tick(); });
const emojiSource = aiLaunches.at(-1).source;
ok('上下文截取保留完整 emoji，避免非法 Unicode 请求', emojiSource.prefix.startsWith('😀') && emojiSource.suffix.endsWith('😀'));
ok('「问这段」只打开面板，不自动发送', aiLaunches[0]?.autoSubmit === undefined && aiLaunches[0]?.question === undefined);

toolbarPresets = [{ id: 'explain', label: '解释', prompt: '解释这段的关键意思。', pinned: true }, { id: 'lookup', label: '查词', prompt: '解释生词。', pinned: false }];
await render({ path: '/preset.md', html: aiHtml, onReadingAi: launchAi });
const presetStart = host.querySelector('strong').firstChild;
await selectRange(presetStart, 0, presetStart, presetStart.textContent.length);
const toolbarLabels = [...host.querySelectorAll('.omi-annotation-toolbar button')].map(button => button.textContent);
ok('选区工具条只显示固定的预设动作', toolbarLabels.includes('解释') && !toolbarLabels.includes('查词') && toolbarLabels.indexOf('解释') < toolbarLabels.indexOf('问这段'));
await act(async () => { [...host.querySelectorAll('.omi-annotation-toolbar button')].find(button => button.textContent === '解释').click(); await tick(); });
ok('预设动作带着提示词直接发送', aiLaunches.at(-1)?.mode === 'ask' && aiLaunches.at(-1)?.question === '解释这段的关键意思。' && aiLaunches.at(-1)?.autoSubmit === true && aiLaunches.at(-1)?.source.quote === '仅适用于');

// 2.0 D4：划词翻译。
await render({ path: '/lookup.md', html: aiHtml, onReadingAi: launchAi });
const lookupText = host.querySelector('strong').firstChild;
await selectRange(lookupText, 0, lookupText, lookupText.textContent.length);
const writesBeforeLookup = state.writes.length;
const launchesBeforeLookup = aiLaunches.length;
await act(async () => { [...host.querySelectorAll('.omi-annotation-toolbar button')].find(button => button.textContent === '翻译').click(); await tick(); });
const lookupRequest = lookups.at(-1);
ok('划词翻译：选区原文与含选区的上下文交给查词弹层', lookupRequest?.text === '仅适用于' && lookupRequest.context.includes('这个方法仅适用于需求稳定的项目。'));
ok('划词翻译：出处带路径、偏移与标题路径，生词卡能回到原文', lookupRequest?.source?.path === '/lookup.md' && lookupRequest.source.quote === '仅适用于'
  && lookupRequest.source.end - lookupRequest.source.start === 4 && lookupRequest.source.heading === '阅读目标 / 适用边界');
ok('划词翻译：工具条关闭、弹层打开，不写标注也不打开阅读 AI', !host.querySelector('.omi-annotation-toolbar') && Boolean(host.querySelector('.omi-lookup-stub'))
  && state.writes.length === writesBeforeLookup && aiLaunches.length === launchesBeforeLookup);
await act(async () => { host.querySelector('.omi-lookup-stub-close').click(); await tick(); });
ok('划词翻译：关闭弹层', !host.querySelector('.omi-lookup-stub'));

// 2.0 H4：五色划线、改色、复制。
state.content = JSON.stringify({ version: 1, annotations: [] });
await render({ path: '/color.md', html: '<p>前文 <strong>绿色这段</strong> 后文</p>' });
const colorText = host.querySelector('strong').firstChild;
await selectRange(colorText, 0, colorText, colorText.textContent.length);
ok('工具条有五个颜色按钮', host.querySelectorAll('.omi-annotation-toolbar .omi-selection-swatch').length === 5);
ok('工具条有复制按钮', [...host.querySelectorAll('.omi-annotation-toolbar button')].some((button) => button.textContent === '复制'));
await act(async () => { host.querySelector('.omi-annotation-toolbar [aria-label="绿色划线"]').click(); await tick(); });
const greenSaved = (await readAnnotations('/color.md'))[0];
ok('点颜色直接保存为该颜色的划线', greenSaved?.color === 'green' && greenSaved.isCard === false && greenSaved.note === '' && greenSaved.quote === '绿色这段', JSON.stringify(greenSaved));
ok('划线按颜色上色', Boolean(host.querySelector('.omi-annotation-highlight.omi-annotation-green')));
await act(async () => { host.querySelector('.omi-annotation-green').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); await tick(); });
const pickers = host.querySelectorAll('.omi-annotation-existing .omi-selection-swatch');
ok('已有划线可以改色，当前颜色不可再点', pickers.length === 5 && host.querySelector('.omi-annotation-existing [aria-label="改为绿色"]')?.disabled === true);
await act(async () => { host.querySelector('.omi-annotation-existing [aria-label="改为蓝色"]').click(); await tick(); await tick(); });
ok('改色写回标注', (await readAnnotations('/color.md'))[0]?.color === 'blue');
ok('改色后重新上色', Boolean(host.querySelector('.omi-annotation-highlight.omi-annotation-blue')) && !host.querySelector('.omi-annotation-green'));

state.content = JSON.stringify({ version: 1, annotations: [{ ...sameAnnotation, id: 'odd-color', path: '/odd.md', color: 'x onclick' }] });
await render({ path: '/odd.md', html: '<p>A same Z</p>' });
await act(async () => { await tick(); });
const oddMark = host.querySelector('[data-annotation-id="odd-color"]');
ok('不认识的颜色按黄色画，不把原值拼进类名', oddMark?.classList.contains('omi-annotation-yellow') && !oddMark.className.includes('onclick'), oddMark?.className);

await act(async () => { root.unmount(); await tick(); });
ok("卸载时清理导航状态", draftEvents.at(-1) === false && savingEvents.at(-1) === false);
finish({ exit: true });

