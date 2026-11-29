// 文档导图（2.0 B3）与摘录三视图同步（B2）：章节树、手动归属、Markdown 与 XMind 导出、面板交互。
// 知识库与标注换成内存假实现，不读真实文件。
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
const jsonStore = loadTs("src/lib/jsonStore.ts", { "./api": { api: dataApi } });
const validators = loadTs("src/lib/storageValidators.ts");
const mindmap = loadTs("src/lib/mindmap.ts", { "./jsonStore": jsonStore, "./storageValidators": validators });
const fflateShim = loadTs("src/viewers/fflate-shim.ts");
const misc = loadTs("src/viewers/MiscViewers.tsx", {
  "../lib/api": { api: {} },
  "../lib/display": { formatSize: () => "" },
  "../lib/documentExtraction": { decodeBase64: () => new Uint8Array() },
  "./fflate-shim": fflateShim,
});

const PATH = "/private/library/灯塔.md";
const annotation = (id, quote, start, extra = {}) => ({
  id, path: PATH, quote, start, end: start + quote.length, prefix: "", suffix: "",
  note: "", isCard: false, color: "yellow", createdAt: 1, updatedAt: 1, ...extra,
});
const section = (id, headingPath, pages = []) => ({ id, heading: headingPath[headingPath.length - 1], headingPath, pages });
const SECTIONS = [
  section("s-intro", ["引言"]),
  section("s-part", ["第一部分"]),
  section("s-light", ["第一部分", "航标"]),
  section("s-light-2", ["第一部分", "航标"]),
  section("s-fog", ["第一部分", "雾天"]),
  section("s-end", ["结语"]),
];
const A1 = annotation("a1", "灯塔用闪光周期区分航道。", 40, { note: "考试重点\n第二行", tags: ["航海 知识"] });
const A2 = annotation("a2", "雾天改用雾笛。", 80);
const A3 = annotation("a3", "第二段也讲航标。", 60, { isCard: true });
const A4 = annotation("a4", "找不到章节的一句。", 5);
const PLACEMENTS = new Map([["a1", "s-light"], ["a2", "s-fog"], ["a3", "s-light-2"], ["a4", null]]);

console.log("\n章节树\n");
const tree = mindmap.buildMindmap("灯塔", SECTIONS, [A2, A1, A4, A3], PLACEMENTS);
const [intro, part, end] = tree.chapters;
ok("顶层章节按原文顺序，子章节挂到最长的前缀下", tree.chapters.length === 3 && intro.title === "引言" && part.title === "第一部分" && end.title === "结语"
  && part.children.map((item) => item.title).join(",") === "航标,雾天" && part.children[0].depth === 1);
const light = part.children[0];
ok("同一标题路径被拆成几节时合成一个节点", light.sectionIds.join(",") === "s-light,s-light-2");
ok("摘录挂到所在章节，并按原文位置排序", light.excerpts.map((item) => item.id).join(",") === "a1,a3" && part.children[1].excerpts[0].id === "a2");
ok("定位不到章节的摘录进「未归入章节」", tree.unplaced.length === 1 && tree.unplaced[0].id === "a4" && tree.total === 4);
ok("章节摘录数包含下级章节", mindmap.excerptCount(part) === 3 && mindmap.excerptCount(intro) === 0);
ok("只保留有摘录的章节", mindmap.pruneEmpty(tree.chapters).map((item) => item.title).join(",") === "第一部分");
ok("找出摘录所在章节", mindmap.chapterOf(tree, "a2") === mindmap.chapterKey(["第一部分", "雾天"]) && mindmap.chapterOf(tree, "a4") === mindmap.UNPLACED_KEY);
const moved = mindmap.buildMindmap("灯塔", SECTIONS, [A1, A2, A3, A4], PLACEMENTS, {
  a1: mindmap.chapterKey(["结语"]),
  a2: mindmap.UNPLACED_KEY,
  a3: mindmap.chapterKey(["已经删掉的章节"]),
});
ok("手动归属优先于自动定位", moved.chapters[2].excerpts[0]?.id === "a1" && moved.unplaced.some((item) => item.id === "a2"));
ok("手动归属指向不存在的章节时回到自动定位", mindmap.chapterOf(moved, "a3") === mindmap.chapterKey(["第一部分", "航标"]));
const pdfTree = mindmap.buildMindmap("p", [section("p1", ["PDF 第 1 页"], [1]), section("p2", ["PDF 第 2 页"], [2])], [
  annotation("x2", "第二页的句子", 0, { pdf: { page: 2 } }),
  annotation("x1", "第一页的句子", 30, { pdf: { page: 1 } }),
], new Map([["x1", "p1"], ["x2", "p2"]]));
ok("PDF 摘录按页归入", pdfTree.chapters[0].excerpts[0].id === "x1" && pdfTree.chapters[1].excerpts[0].id === "x2" && pdfTree.chapters[0].pages[0] === 1);

console.log("\nMarkdown 与 XMind\n");
const markdown = mindmap.mindmapMarkdown(tree);
ok("Markdown：文档名一级标题，章节按层级", markdown.startsWith("# 灯塔\n") && markdown.includes("\n## 第一部分\n") && markdown.includes("\n### 航标\n") && markdown.includes("\n## 结语\n"));
ok("Markdown：摘录是列表，想法和标签是下一级", markdown.includes("- 灯塔用闪光周期区分航道。\n  - 想法：考试重点\n    第二行\n  - 标签：#航海-知识"));
ok("Markdown：未归入章节放在最后", markdown.trimEnd().endsWith("## 未归入章节\n\n- 找不到章节的一句。"));
const pruned = mindmap.mindmapMarkdown(tree, { onlyWithExcerpts: true });
ok("Markdown：可以只导出有摘录的章节", !pruned.includes("## 引言") && !pruned.includes("## 结语") && pruned.includes("### 雾天"));
const content = mindmap.mindmapXmindContent(tree);
const rootTopic = content[0].rootTopic;
ok("XMind：一个画布，根主题是文档名", content.length === 1 && content[0].class === "sheet" && rootTopic.title === "灯塔" && rootTopic.children.attached.length === 4);
const lightTopic = rootTopic.children.attached[1].children.attached[0];
ok("XMind：摘录是章节的分支，想法写进备注，标签写成标签", lightTopic.title === "航标" && lightTopic.children.attached[0].title === "灯塔用闪光周期区分航道。"
  && lightTopic.children.attached[0].notes.plain.content === "考试重点\n第二行" && lightTopic.children.attached[0].labels[0] === "航海 知识");
const ids = JSON.stringify(content).match(/"id":"[^"]+"/g);
ok("XMind：主题 id 不重复", ids.length === new Set(ids).size);
const zip = mindmap.mindmapXmind(tree);
const unzipped = await fflateShim.fflate.unzip(zip);
ok("XMind 包含 content.json、metadata.json、manifest.json", ["content.json", "metadata.json", "manifest.json"].every((name) => name in unzipped));
const sheets = misc.parseXmindDocument(new TextDecoder().decode(unzipped["content.json"]));
const flatTitles = [];
const walk = (node) => { flatTitles.push(node.title); node.children.forEach(walk); };
walk(sheets[0].root);
ok("应用自己的 XMind 查看器能读回导出的文件", sheets[0].title === "灯塔" && flatTitles.includes("雾天改用雾笛。") && flatTitles.includes("未归入章节")
  && sheets[0].root.children[1].children[0].children[0].note === "考试重点\n第二行");
const base64 = mindmap.bytesToBase64(new Uint8Array([0, 1, 2, 250, 255]));
ok("二进制转 base64", base64 === Buffer.from([0, 1, 2, 250, 255]).toString("base64"));

console.log("\n移动记录\n");
const k = mindmap.chapterKey(["结语"]);
let saved = await mindmap.setMindmapMove(PATH, "a1", k);
ok("记一次移动", saved.a1 === k && JSON.parse(files.get("mindmaps.json")).documents[PATH].moves.a1 === k);
saved = await mindmap.setMindmapMove(PATH, "gone", k);
saved = await mindmap.setMindmapMove(PATH, "a2", mindmap.UNPLACED_KEY, new Set(["a1", "a2"]));
ok("顺便删掉已经不存在的摘录的记录", !("gone" in saved) && saved.a2 === mindmap.UNPLACED_KEY && Object.keys(saved).length === 2);
ok("读回某篇文档的记录", (await mindmap.readMindmapMoves(PATH)).a1 === k && Object.keys(await mindmap.readMindmapMoves("/other.md")).length === 0);
await mindmap.setMindmapMove(PATH, "a1", null);
await mindmap.setMindmapMove(PATH, "a2", null);
ok("全部恢复自动归属后删掉这篇文档的记录", !(PATH in JSON.parse(files.get("mindmaps.json")).documents));
files.set("mindmaps.json", JSON.stringify({ version: 1, documents: { [PATH]: { moves: { a1: 3 }, updatedAt: 1 } } }));
let invalid = null;
try { await mindmap.readMindmapMoves(PATH); } catch (error) { invalid = error; }
ok("磁盘上的记录格式不对时拒绝读入", invalid instanceof mindmap.MindmapStorageError);
files.delete("mindmaps.json");

console.log("\n导图面板\n");
const dom = installDom({ globals: ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "Event", "KeyboardEvent", "MouseEvent"] });
globalThis.TextEncoder = TextEncoder;
const state = {};
const listeners = new Set();
const reset = (overrides = {}) => {
  files.delete("mindmaps.json");
  Object.assign(state, {
    annotations: [structuredClone(A1), structuredClone(A2), structuredClone(A3), structuredClone(A4), annotation("other", "别的文档", 0, { path: "/other.md" })],
    ensured: [], outlines: [], updates: [], opened: [], written: [], ensureError: null,
    sections: SECTIONS,
    ...overrides,
  });
};
const broadcast = () => { for (const listener of listeners) listener({ version: 1, annotations: structuredClone(state.annotations) }); };
const annotationsStub = {
  readAnnotations: async (path) => structuredClone(state.annotations.filter((item) => path === undefined || item.path === path)),
  subscribeAnnotations: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  updateAnnotation: async (id, patch, expectedNote) => {
    state.updates.push({ id, patch, expectedNote });
    const index = state.annotations.findIndex((item) => item.id === id);
    state.annotations[index] = { ...state.annotations[index], ...patch, updatedAt: Date.now() };
    broadcast();
    return state.annotations[index];
  },
};
const fakeApi = {
  knowledgeOutline: async (input) => {
    state.outlines.push(structuredClone(input));
    const placements = input.sources.map((source) => PLACEMENTS.get(source.annotationId) ?? (source.annotationId === "a5" ? "s-end" : null));
    return { fileName: "灯塔.md", documentHash: "h", sections: state.sections, placements };
  },
  writeOutput: async (path, base64Data) => { state.written.push({ path, bytes: Buffer.from(base64Data, "base64") }); return { path, bytes: 0 }; },
};
let savePath = "/tmp/灯塔 导图.md";
const { MindmapView } = loadTs("src/components/MindmapView.tsx", {
  "@tauri-apps/plugin-dialog": { save: async () => savePath },
  "../lib/annotations": annotationsStub,
  "../lib/annotationExport": loadTs("src/lib/annotationExport.ts", { "./reviewSchedule": loadTs("src/lib/reviewSchedule.ts") }),
  "../lib/api": { api: fakeApi },
  "../lib/knowledgeService": { knowledgeEnsureDocument: async (path, options) => {
    state.ensured.push({ path, priority: options?.priority, allowPartial: options?.allowPartial });
    if (state.ensureError) throw new Error(state.ensureError);
    return {};
  } },
  "../lib/mindmap": mindmap,
  "../lib/readingAi": { sourceFromAnnotation: (item) => ({ path: item.path, quote: item.quote, start: item.start, end: item.end, prefix: item.prefix, suffix: item.suffix, heading: "", annotationId: item.id, ...(item.pdf ? { pdf: item.pdf } : {}) }) },
  "../lib/selectionToolbar": { annotationStyleClass: (prefix, color) => `${prefix}${color}` },
  "../lib/useFocusTrap": loadTs("src/lib/useFocusTrap.ts"),
});

const { createRoot } = await import("react-dom/client");
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
let host;
let root;
const text = () => host.textContent ?? "";
const button = (label) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
const excerpt = (id) => [...host.querySelectorAll(".mm-excerpt")].find((item) => item.getAttribute("title") === state.annotations.find((a) => a.id === id)?.quote);
const chapterNode = (title) => [...host.querySelectorAll(".mm-chapter")].find((item) => item.querySelector(".mm-title")?.textContent === title);
const branchOf = (title) => chapterNode(title)?.parentElement;
const click = async (element) => { await act(async () => { element?.click(); }); await settle(); };
const setValue = async (element, value) => {
  const prototype = element.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : element.tagName === "SELECT" ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
    element.dispatchEvent(new dom.window.Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
  await settle();
};
const drag = async (type, element) => {
  const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
  event.dataTransfer = { effectAllowed: "", dropEffect: "", setData: () => {}, getData: () => "" };
  await act(async () => { element.dispatchEvent(event); });
  await settle();
};
const mount = async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(React.createElement(MindmapView, {
      path: PATH,
      onClose: () => {},
      onOpenSource: async (item) => { state.opened.push(item.id); return true; },
    }));
  });
  await settle();
  await settle();
};

// 1. 打开：先等提取，再按摘录顺序请求章节定位
reset();
await mount();
ok("先等这篇文档提取完成（优先、不用半成品）", state.ensured.length === 1 && state.ensured[0].path === PATH && state.ensured[0].priority === true && state.ensured[0].allowPartial === false);
ok("只发这篇文档的摘录去定位", state.outlines.length === 1 && state.outlines[0].path === PATH && state.outlines[0].sources.map((item) => item.annotationId).join(",") === "a1,a2,a3,a4");
ok("根节点是文档名（去扩展名），统计已归入的摘录", host.querySelector(".mm-root")?.textContent === "灯塔" && text().includes("4 条摘录 · 3 条已归入章节"));
ok("摘录挂在所在章节下，另有「未归入章节」", branchOf("航标")?.querySelectorAll(".mm-excerpt").length === 2 && branchOf("未归入章节")?.textContent.includes("找不到章节的一句。"));
ok("章节不多时默认显示空章节", Boolean(chapterNode("引言")) && host.querySelector(".mm-filter input")?.checked === false);
ok("卡片摘录带「卡片」标记，想法显示在节点里", excerpt("a3")?.textContent.includes("卡片") && excerpt("a1")?.textContent.includes("考试重点"));
await click(host.querySelector(".mm-filter input"));
ok("勾选后只显示有摘录的章节", !chapterNode("引言") && !chapterNode("结语") && Boolean(chapterNode("第一部分")));
await click(host.querySelector(".mm-filter input"));
await click(host.querySelector(".mm-toggle"));
ok("可以收起章节", host.querySelectorAll(".mm-toggle")[0]?.getAttribute("aria-expanded") === "false" && !branchOf("第一部分")?.querySelector(".mm-children"));
await click(host.querySelector(".mm-toggle"));

// 2. 三视图同步：在导图里改想法、设卡片，写回同一条标注
await click(excerpt("a2"));
ok("点摘录打开详情：原文、想法、所在章节", host.querySelector(".mm-detail blockquote")?.textContent === "雾天改用雾笛。" && host.querySelector(".mm-detail select")?.value === mindmap.chapterKey(["第一部分", "雾天"]));
await setValue(host.querySelector(".mm-detail textarea"), "听到雾笛要减速");
await click(button("保存想法"));
ok("想法写回标注，并带上旧想法防止覆盖别处的修改", state.updates.length === 1 && state.updates[0].id === "a2" && state.updates[0].patch.note === "听到雾笛要减速" && state.updates[0].expectedNote === "");
ok("标注变化后导图节点同步显示新想法", excerpt("a2")?.textContent.includes("听到雾笛要减速"));
ok("只改想法不重新定位章节", state.outlines.length === 1);
await click(button("加入复习"));
ok("设成卡片写回标注的 isCard", state.updates[1].patch.isCard === true && excerpt("a2")?.textContent.includes("卡片") && Boolean(button("移出复习")));
// 别处（原文或笔记面板）改了想法，导图也跟着变
state.annotations[0] = { ...state.annotations[0], note: "在原文里改的想法" };
await act(async () => { broadcast(); });
await settle();
ok("别处改了标注，导图同步", excerpt("a1")?.textContent.includes("在原文里改的想法"));

// 3. 手动归属：下拉选择与拖放
await setValue(host.querySelector(".mm-detail select"), mindmap.chapterKey(["结语"]));
ok("改所在章节：摘录移到新章节，并标「手动归入」", branchOf("结语")?.textContent.includes("雾天改用雾笛。") && excerpt("a2")?.textContent.includes("手动归入"));
ok("移动记录存到 mindmaps.json，不改标注位置", JSON.parse(files.get("mindmaps.json")).documents[PATH].moves.a2 === mindmap.chapterKey(["结语"]) && !state.updates.some((item) => "start" in item.patch));
await click(button("恢复自动归属"));
ok("恢复自动归属：回到索引定位的章节，删除记录", branchOf("雾天")?.textContent.includes("雾天改用雾笛。") && !(PATH in JSON.parse(files.get("mindmaps.json")).documents));
await drag("dragstart", excerpt("a4"));
await drag("dragover", chapterNode("引言"));
ok("拖到章节上时高亮目标", chapterNode("引言")?.classList.contains("is-drop"));
await drag("drop", chapterNode("引言"));
ok("拖放把摘录移到章节", branchOf("引言")?.textContent.includes("找不到章节的一句。") && !branchOf("未归入章节")?.querySelector(".mm-children"));
await drag("dragstart", excerpt("a1"));
await drag("dragover", chapterNode("未归入章节"));
await drag("drop", chapterNode("未归入章节"));
ok("也能拖回「未归入章节」", branchOf("未归入章节")?.textContent.includes("灯塔用闪光周期区分航道。"));

// 4. 新划线：重新定位章节，但不再等一次提取
state.annotations.push(annotation("a5", "结语里的新划线。", 200));
await act(async () => { broadcast(); });
await settle();
await settle();
ok("新增摘录后重新定位，不重复等待提取", state.outlines.length === 2 && state.ensured.length === 1 && branchOf("结语")?.textContent.includes("结语里的新划线。"));

// 5. 打开原文与导出
await click(excerpt("a3"));
await click(button("打开原文"));
ok("打开原文交给宿主，带上这条标注", state.opened.join(",") === "a3");
savePath = "/tmp/灯塔 导图.md";
await click(button("导出 Markdown"));
const exportedMarkdown = state.written[0]?.bytes.toString("utf8") ?? "";
ok("导出 Markdown 写到所选位置，包含手动归属后的结构", state.written[0]?.path === savePath && exportedMarkdown.startsWith("# 灯塔\n") && exportedMarkdown.includes("## 引言\n\n- 找不到章节的一句。"));
savePath = "/tmp/灯塔 导图.xmind";
await click(button("导出 XMind"));
const exportedSheets = misc.parseXmindDocument(new TextDecoder().decode((await fflateShim.fflate.unzip(new Uint8Array(state.written[1].bytes)))["content.json"]));
ok("导出 XMind：查看器能读回，章节与摘录都在", state.written[1].path.endsWith(".xmind") && exportedSheets[0].root.children.some((item) => item.title === "结语" && item.children.some((child) => child.title === "结语里的新划线。")));
ok("导出成功有提示", text().includes("已导出 XMind。"));

// 6. 读不到章节：摘录都放进「未归入章节」，说明原因
reset({ ensureError: "这个格式不能提取正文" });
await mount();
ok("读不到章节时说明原因", text().includes("没有读到章节") && text().includes("这个格式不能提取正文"));
ok("摘录仍然可见，都在「未归入章节」", branchOf("未归入章节")?.querySelectorAll(".mm-excerpt").length === 4 && state.outlines.length === 0);

// 7. 章节很多（例如 PDF 没有目录时按页）：默认只显示有摘录的章节
reset({ sections: [...SECTIONS, ...Array.from({ length: mindmap.MANY_CHAPTERS }, (_, index) => section(`p${index}`, [`PDF 第 ${index + 1} 页`]))] });
await mount();
ok("章节很多时默认只显示有摘录的章节", host.querySelector(".mm-filter input")?.checked === true && !chapterNode("PDF 第 1 页") && Boolean(chapterNode("航标")));

await act(async () => { root.unmount(); });
finish();
