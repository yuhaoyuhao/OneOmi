// EPUB 标注（2.0 B8）：iframe 桥接脚本的选区、CFI 生成与解析、高亮定位；父页面的 CFI 拼装与消息校验；标注层交互。
// 标注存储用内存假实现，不读写真实文件。
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createChecks, installDom, loadTs, readSource, selectionToolbarModules } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const { JSDOM } = await import("jsdom");
const bridgeSource = readSource("public/epub-frame.js");
const TOKEN = "frame-token";

// ───────── 桥接脚本 ─────────
const CHAPTER = "<!doctype html><html><head></head><body><section id=\"s1\"><h1>第一章</h1>"
  + "<p id=\"p1\">灯塔用<em>闪光</em>周期区分航道。</p>"
  + "<p>雾天改用雾笛。雾天改用雾笛。</p>"
  + "<p id=\"a,b\">特殊<b>编号</b>的段落。</p></section></body></html>";

function bridge() {
  const frame = new JSDOM(CHAPTER, { url: "http://oneomi.test/epub", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = frame;
  const sent = [];
  const highlights = new Map();
  window.postMessage = (message) => sent.push(message);
  window.CSS = { highlights };
  window.Highlight = class { constructor(...ranges) { this.ranges = ranges; this.priority = 0; } };
  window.eval(bridgeSource);
  const post = (data) => window.dispatchEvent(new window.MessageEvent("message", { source: window, data: { token: TOKEN, ...data } }));
  post({ type: "oneomi-epub-init", fontSize: 18 });
  return { window, document: window.document, sent, highlights, post, last: (type) => sent.filter((item) => item.type === type).at(-1) };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const textNodeOf = (element, index = 0) => [...element.childNodes].filter((node) => node.nodeType === 3)[index];

console.log("\n桥接脚本：选区与 CFI\n");
const b = bridge();
const p1 = b.document.getElementById("p1");
const em = p1.querySelector("em");
const select = (startNode, startOffset, endNode, endOffset) => {
  const range = b.document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = b.window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  b.document.dispatchEvent(new b.window.MouseEvent("mouseup", { bubbles: true }));
};
select(em.firstChild, 0, textNodeOf(p1, 1), 2);
await tick();
const reported = b.last("oneomi-epub-selection")?.selection;
ok("选区跨元素：回报原文、上下文和令牌", reported?.quote === "闪光周期" && reported.prefix.endsWith("灯塔用") && reported.suffix.startsWith("区分航道。") && b.last("oneomi-epub-selection").token === TOKEN);
ok("CFI 三段：公共父路径带 id 断言，起点终点是文本步", reported?.path.parent === "/4/2[s1]/4[p1]" && reported.path.start === "/2/1:0" && reported.path.end === "/3:2");
ok("偏移与引文长度一致", reported.end - reported.start === reported.quote.length);
const firstSelection = reported;

const fog = b.document.querySelectorAll("p")[1];
select(fog.firstChild, 7, fog.firstChild, 14);
await tick();
const second = b.last("oneomi-epub-selection").selection;
ok("同一段里的第二处：文本步的偏移按整段计算", second.quote === "雾天改用雾笛。" && second.path.parent === "/4/2[s1]/6" && second.path.start === "/1:7" && second.path.end === "/1:14");

const special = b.document.getElementById("a,b");
select(textNodeOf(special, 0), 0, special.querySelector("b").firstChild, 2);
await tick();
const escaped = b.last("oneomi-epub-selection").selection;
ok("id 里的逗号按 CFI 规则转义", escaped.path.parent === "/4/2[s1]/8[a^,b]" && escaped.quote === "特殊编号");

select(fog.firstChild, 0, fog.firstChild, 0);
b.window.getSelection().removeAllRanges();
b.document.dispatchEvent(new b.window.MouseEvent("mouseup", { bubbles: true }));
await tick();
ok("选区取消后回报 null", b.last("oneomi-epub-selection").selection === null);

console.log("\n桥接脚本：高亮定位\n");
const pathOf = (selection) => `${selection.path.parent},${selection.path.start},${selection.path.end}`;
b.post({ type: "oneomi-epub-marks", items: [
  { id: "m1", path: pathOf(firstSelection), start: 999, end: 1003, quote: "闪光周期", prefix: "", suffix: "", style: "green" },
  { id: "m2", path: "", start: second.start, end: second.end, quote: second.quote, prefix: "", suffix: "", style: "card" },
  { id: "m3", path: "/4/2/40,/1:0,/1:3", start: 0, end: 7, quote: "雾天改用雾笛。", prefix: "改用雾笛。", suffix: "", style: "blue" },
  { id: "m4", path: pathOf(escaped), start: 0, end: 4, quote: "特殊编号", prefix: "", suffix: "", style: "purple" },
  { id: "m5", path: "", start: 0, end: 3, quote: "原文里没有", prefix: "", suffix: "", style: "nope" },
] });
const applied = b.last("oneomi-epub-marks-applied");
ok("按 CFI、偏移、原文查找三种方式定位；找不到的回报出来", applied?.shown === 4 && applied.missing.join(",") === "m5" && applied.relocated.join(",") === "m3");
const rangeOf = (name) => b.highlights.get(name)?.ranges ?? [];
ok("CFI 优先于保存的偏移", rangeOf("oneomi-mark-green")[0]?.toString() === "闪光周期");
ok("原文查找按上下文选中第二处", rangeOf("oneomi-mark-blue")[0]?.startOffset === 7 && rangeOf("oneomi-mark-blue")[0]?.toString() === "雾天改用雾笛。");
ok("转义的 id 能解析回原位置", rangeOf("oneomi-mark-purple")[0]?.toString() === "特殊编号");
ok("按样式分组画高亮，卡片单独一组", rangeOf("oneomi-mark-card").length === 1 && !b.highlights.has("oneomi-mark-nope"));
b.post({ type: "oneomi-epub-reveal", id: "m2" });
ok("定位一条标注：设为当前高亮", b.last("oneomi-epub-reveal-result")?.found === true && b.highlights.get("oneomi-mark-active")?.ranges[0]?.toString() === "雾天改用雾笛。" && b.highlights.get("oneomi-mark-active").priority === 1);
b.post({ type: "oneomi-epub-reveal", id: "m5" });
ok("定位不到时回报 found=false", b.last("oneomi-epub-reveal-result")?.found === false);
b.document.caretPositionFromPoint = () => ({ offsetNode: em.firstChild, offset: 1 });
p1.dispatchEvent(new b.window.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
ok("点在高亮上：回报这条标注", b.last("oneomi-epub-mark-click")?.id === "m1");
b.document.dispatchEvent(new b.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
ok("Esc 转给父页面", Boolean(b.last("oneomi-epub-escape")));
const before = b.sent.length;
b.window.dispatchEvent(new b.window.MessageEvent("message", { source: b.window, data: { type: "oneomi-epub-reveal", id: "m1", token: "forged" } }));
ok("令牌不对的消息被忽略", b.sent.length === before);
b.window.close();

// ───────── 父页面工具 ─────────
console.log("\n父页面：CFI 拼装与消息校验\n");
const epub = loadTs("src/lib/epubAnnotations.ts");
const cfi = epub.buildEpubCfi(1, "ch,1", firstSelection.path);
ok("拼成完整 CFI：spine 项步骤、idref 转义", cfi === "epubcfi(/6/4[ch^,1]!/4/2[s1]/4[p1],/2/1:0,/3:2)");
ok("取回 CFI 的内容部分", epub.cfiContentPath(cfi) === "/4/2[s1]/4[p1],/2/1:0,/3:2" && epub.cfiContentPath("nope") === null);
ok("接受合法选区", epub.parseFrameSelection({ ...firstSelection, rect: { left: 1, top: 2, right: 3, bottom: 4 } })?.rect.bottom === 4);
ok("拒绝偏移与引文长度不一致的选区", epub.parseFrameSelection({ ...firstSelection, end: firstSelection.end + 1 }) === null);
ok("拒绝格式不对的 CFI 路径", epub.parseFrameSelection({ ...firstSelection, path: { parent: "/4/x", start: "/1:0", end: "/1:2" } }) === null
  && epub.parseFrameSelection({ ...firstSelection, path: { parent: "/4", start: "/1", end: "/1:2" } }) === null);
const anno = (id, href, start, end, extra = {}) => ({
  id, path: "/books/灯塔.epub", quote: "x".repeat(end - start), start, end, prefix: "", suffix: "", note: "", isCard: false, color: "yellow",
  createdAt: 1, updatedAt: 1, epub: { href, cfi: "epubcfi(/6/2!/4/2,/1:0,/1:1)" }, ...extra,
});
const list = [anno("a", "OEBPS/ch1.xhtml", 0, 5), anno("b", "OEBPS/ch2.xhtml", 0, 5), anno("c", "OEBPS/ch1.xhtml#frag", 10, 12, { isCard: true })];
const marks = epub.frameMarks(list, "OEBPS/ch1.xhtml");
ok("只发本章的高亮，卡片用卡片样式", marks.map((item) => item.id).join(",") === "a,c" && marks[1].style === "card" && marks[0].path === "/4/2,/1:0,/1:1");
ok("重叠判断只看本章", epub.overlapsExisting({ start: 4, end: 8 }, list, "OEBPS/ch1.xhtml") && !epub.overlapsExisting({ start: 5, end: 10 }, list, "OEBPS/ch1.xhtml") && !epub.overlapsExisting({ start: 0, end: 3 }, list, "OEBPS/ch3.xhtml"));

// ───────── 标注存储 ─────────
console.log("\n标注存储\n");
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
const validators = loadTs("src/lib/storageValidators.ts");
const annotations = loadTs("src/lib/annotations.ts", { "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: dataApi } }), "./storageValidators": validators });
const stored = await annotations.createAnnotation({ path: "/books/灯塔.epub", quote: "闪光周期", start: 5, end: 9, epub: { href: "OEBPS/ch1.xhtml", cfi, chapter: "第一章" } });
ok("EPUB 标注存下章节与 CFI", stored.epub.cfi === cfi && JSON.parse(files.get("annotations.json")).annotations[0].epub.chapter === "第一章" && !("pdf" in JSON.parse(files.get("annotations.json")).annotations[0]));
let rejected = 0;
for (const bad of [{ href: "", cfi }, { href: "a", cfi: "epubcfi(/4/2!/4)" }, { href: "a", cfi, extra: 1 }]) {
  try { await annotations.createAnnotation({ path: "/b.epub", quote: "q", start: 0, end: 1, epub: bad }); } catch (error) { if (error instanceof annotations.AnnotationStorageError) rejected += 1; }
}
ok("拒绝空 href、非 spine 的 CFI 和多余字段", rejected === 3);
const pdf = { page: 1, documentHash: "a".repeat(64), textSource: "text", rects: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.1 }] };
let both = null;
try { await annotations.createAnnotation({ path: "/b.epub", quote: "q", start: 0, end: 1, epub: { href: "a", cfi }, pdf }); } catch (error) { both = error; }
ok("不能同时有 PDF 和 EPUB 位置", both instanceof annotations.AnnotationStorageError);
const patched = await annotations.updateAnnotation(stored.id, { note: "想法" });
ok("改想法时 EPUB 位置不变", patched.epub.href === "OEBPS/ch1.xhtml" && patched.note === "想法");
files.delete("annotations.json");

// ───────── 标注层 ─────────
console.log("\n标注层\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLTextAreaElement", "Event", "KeyboardEvent", "MouseEvent", "MessageEvent"] });
const state = { confirms: 0, requested: [] };
const lookups = [];
const { EpubAnnotationLayer } = loadTs("src/viewers/EpubAnnotationLayer.tsx", {
  "@tauri-apps/plugin-dialog": { confirm: async () => { state.confirms += 1; return true; } },
  "../lib/annotations": annotations,
  "../lib/epubAnnotations": epub,
  ...selectionToolbarModules(lookups),
});
const { createRoot } = await import("react-dom/client");
const settle = async () => { await act(async () => { await tick(0); }); };
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const iframe = dom.window.document.createElement("iframe");
dom.window.document.body.appendChild(iframe);
const outgoing = [];
iframe.contentWindow.postMessage = (message) => outgoing.push(structuredClone(message));
iframe.getBoundingClientRect = () => ({ left: 100, top: 50, right: 700, bottom: 650, width: 600, height: 600 });
const frameRef = { current: iframe };
const root = createRoot(host);
const BOOK = "/books/灯塔.epub";
const render = async (props = {}) => {
  await act(async () => {
    root.render(React.createElement(EpubAnnotationLayer, {
      path: BOOK, chapterHref: "OEBPS/ch1.xhtml", chapterLabel: "第一章 灯塔", spineIndex: 1, spineId: "ch1",
      frameRef, frameToken: TOKEN, frameReady: true, onRequestChapter: (href) => state.requested.push(href), ...props,
    }));
  });
  await settle();
};
const fromFrame = async (data, token = TOKEN) => {
  await act(async () => { window.dispatchEvent(new dom.window.MessageEvent("message", { source: iframe.contentWindow, data: { token, ...data } })); });
  await settle();
};
const text = () => dom.window.document.body.textContent ?? "";
const button = (label) => [...dom.window.document.querySelectorAll("button")].find((item) => item.textContent?.includes(label) || item.getAttribute("aria-label") === label);
const click = async (element) => { await act(async () => { element?.click(); }); await settle(); };
const setValue = async (element, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
};
const saved = async () => (await annotations.readAnnotations(BOOK));
const lastOut = (type) => outgoing.filter((item) => item.type === type).at(-1);

await annotations.createAnnotation({ path: BOOK, quote: "第二章的句子", start: 3, end: 9, epub: { href: "OEBPS/ch2.xhtml", cfi: "epubcfi(/6/6[ch2]!/4/2,/1:3,/1:9)", chapter: "第二章" } });
await render();
ok("就绪后把本章高亮发给 iframe（不含别的章节）", lastOut("oneomi-epub-marks")?.items.length === 0 && lastOut("oneomi-epub-marks").token === TOKEN);
await fromFrame({ type: "oneomi-epub-selection", selection: { ...firstSelection, rect: { left: 10, top: 20, right: 80, bottom: 40 } } }, "forged");
ok("令牌不对的选区不显示工具条", !dom.window.document.querySelector(".omi-annotation-toolbar"));
await fromFrame({ type: "oneomi-epub-selection", selection: { ...firstSelection, rect: { left: 10, top: 20, right: 80, bottom: 40 } } });
ok("选中文字后显示工具条", Boolean(dom.window.document.querySelector(".omi-annotation-toolbar")));
await click(button("绿色划线"));
const afterHighlight = await saved();
const created = afterHighlight.find((item) => item.quote === "闪光周期");
ok("划线存成 EPUB 标注：章节、完整 CFI、章节名", created?.color === "green" && created.epub.href === "OEBPS/ch1.xhtml"
  && created.epub.cfi === "epubcfi(/6/4[ch1]!/4/2[s1]/4[p1],/2/1:0,/3:2)" && created.epub.chapter === "第一章 灯塔" && created.start === firstSelection.start);
ok("保存后清除 iframe 里的选区，并把新高亮发过去", Boolean(lastOut("oneomi-epub-clear-selection")) && lastOut("oneomi-epub-marks").items.some((item) => item.id === created.id && item.style === "green"));
await fromFrame({ type: "oneomi-epub-selection", selection: { ...firstSelection, rect: { left: 10, top: 20, right: 80, bottom: 40 } } });
await click(button("标注"));
await setValue(dom.window.document.querySelector(".omi-annotation-composer textarea"), "重复的选区");
await click(button("保存"));
ok("与已有标注重叠时拒绝保存并说明", text().includes("选区与已有标注重叠") && (await saved()).length === 2);
await click(button("取消"));
await fromFrame({ type: "oneomi-epub-selection", selection: { ...second, rect: { left: 10, top: 60, right: 80, bottom: 80 } } });
await click(button("思考卡片"));
await setValue(dom.window.document.querySelector(".omi-annotation-composer textarea"), "雾天靠声音");
await click(button("保存"));
const card = (await saved()).find((item) => item.quote === "雾天改用雾笛。");
ok("思考卡片：isCard、卡片样式、想法", card?.isCard === true && card.color === "card" && card.note === "雾天靠声音" && card.epub.cfi.endsWith(",/1:7,/1:14)"));

// 划词翻译（2.0 D4）
await fromFrame({ type: "oneomi-epub-selection", selection: { ...second, rect: { left: 10, top: 60, right: 80, bottom: 80 } } });
const clearsBefore = outgoing.filter((item) => item.type === "oneomi-epub-clear-selection").length;
await click(button("翻译"));
const lookup = lookups.at(-1);
ok("划词翻译：把选区、含选区的上下文、换算到窗口的位置交给查词弹层", lookup?.text === "雾天改用雾笛。" && lookup.context.includes("雾天改用雾笛。")
  && lookup.anchor.left === 110 && lookup.anchor.top === 110 && lookup.anchor.bottom === 130);
ok("划词翻译：EPUB 不带出处（章节内偏移打不开原位置）", !("source" in lookup));
ok("划词翻译：关闭工具条、清除 iframe 选区，弹层打开", !dom.window.document.querySelector(".omi-annotation-toolbar")
  && outgoing.filter((item) => item.type === "oneomi-epub-clear-selection").length === clearsBefore + 1 && Boolean(dom.window.document.querySelector(".omi-lookup-stub")));
await click(dom.window.document.querySelector(".omi-lookup-stub-close"));
ok("划词翻译：关闭弹层", !dom.window.document.querySelector(".omi-lookup-stub"));

// 三视图同步：别处改了标注，高亮跟着变
await act(async () => { await annotations.updateAnnotation(created.id, { color: "pink" }); });
await settle();
ok("别处改了颜色，重新发给 iframe", lastOut("oneomi-epub-marks").items.find((item) => item.id === created.id)?.style === "pink");

// 点已有高亮：编辑想法、改色、转卡片
await fromFrame({ type: "oneomi-epub-mark-click", id: created.id, rect: { left: 10, top: 20, right: 80, bottom: 40 } });
ok("点高亮打开编辑框", text().includes("“闪光周期”") && Boolean(dom.window.document.querySelector(".omi-annotation-existing")));
await setValue(dom.window.document.querySelector(".omi-annotation-existing textarea"), "灯塔的语言");
await fromFrame({ type: "oneomi-epub-escape" });
ok("有未保存的想法时 Esc 先确认", text().includes("草稿尚未保存"));
await click(button("继续编辑"));
await click(button("转为思考卡片"));
const converted = (await saved()).find((item) => item.id === created.id);
ok("转为卡片时一起保存想法", converted.isCard === true && converted.note === "灯塔的语言");
await fromFrame({ type: "oneomi-epub-mark-click", id: card.id, rect: { left: 10, top: 20, right: 80, bottom: 40 } });
await click(button("删除"));
ok("删除前确认，删除后高亮消失", state.confirms === 1 && !(await saved()).some((item) => item.id === card.id) && !lastOut("oneomi-epub-marks").items.some((item) => item.id === card.id));

await fromFrame({ type: "oneomi-epub-marks-applied", shown: 1, missing: ["x"], relocated: [] });
ok("找不到原文的标注数量写出来", text().includes("本章有 1 条标注在正文里找不到原文"));

// 定位：在别的章节先切过去，切过去后随高亮一起定位
const other = (await saved()).find((item) => item.epub.href === "OEBPS/ch2.xhtml");
const token1 = {};
await render({ focusAnnotationId: other.id, focusToken: token1 });
ok("要定位的标注在别的章节：请阅读器切过去", state.requested.join(",") === "OEBPS/ch2.xhtml");
outgoing.length = 0;
await render({ chapterHref: "OEBPS/ch2.xhtml", spineIndex: 2, spineId: "ch2", frameToken: TOKEN, frameReady: false, focusAnnotationId: other.id, focusToken: token1 });
ok("新章节还没就绪时不发消息", outgoing.length === 0);
await render({ chapterHref: "OEBPS/ch2.xhtml", spineIndex: 2, spineId: "ch2", frameToken: TOKEN, frameReady: true, focusAnnotationId: other.id, focusToken: token1 });
ok("就绪后发本章高亮并定位", lastOut("oneomi-epub-marks")?.reveal === other.id && lastOut("oneomi-epub-marks").items.length === 1);
outgoing.length = 0;
await render({ chapterHref: "OEBPS/ch2.xhtml", spineIndex: 2, spineId: "ch2", frameToken: TOKEN, frameReady: true, focusAnnotationId: other.id, focusToken: {} });
ok("同一条标注再点一次（新的定位请求）会重新定位", lastOut("oneomi-epub-reveal")?.id === other.id && state.requested.length === 1);

await act(async () => { root.unmount(); });
finish();
