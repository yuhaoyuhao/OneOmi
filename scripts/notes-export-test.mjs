// 我的笔记（2.0 B1、B11）与首页（F1）：标注标签的存储、跨文档筛选、五种导出格式、首页看板。
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

console.log("\n标注标签存储\n");
const files = new Map();
const fingerprint = (content) => createHash("sha256").update(content).digest("hex");
const fakeApi = {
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
const store = loadTs("src/lib/annotations.ts", {
  "./jsonStore": loadTs("src/lib/jsonStore.ts", { "./api": { api: fakeApi } }),
  "./storageValidators": loadTs("src/lib/storageValidators.ts"),
});
const a = await store.createAnnotation({ path: "/docs/灯塔.md", quote: "闪光周期", start: 0, end: 4, tags: ["#航标", "航标", " 雾天 "] });
ok("新建时规整标签：去 #、去重、去空白", a.tags.join(",") === "航标,雾天");
const b = await store.createAnnotation({ path: "/docs/潮汐.md", quote: "大潮", start: 0, end: 2 });
ok("没有标签的标注不写 tags 字段", !("tags" in JSON.parse(files.get("annotations.json")).annotations[1]));
const changed = await store.retagAnnotations([a.id, b.id, "missing"], { add: ["复习"] });
ok("批量加标签：一次写盘，跳过不存在的 id", changed.length === 2 && (await store.readAnnotations()).every((item) => item.tags.includes("复习")));
const removed = await store.retagAnnotations([a.id, b.id], { remove: ["复习"] });
ok("批量去标签：没有标签后删掉字段", removed.length === 2 && !("tags" in JSON.parse(files.get("annotations.json")).annotations[1]));
ok("没有变化时不写盘", (await store.retagAnnotations([b.id], { remove: ["不存在"] })).length === 0);
const updated = await store.updateAnnotation(a.id, { tags: ["新标签", "新标签"] });
ok("单条改标签", updated.tags.join(",") === "新标签");
let tooMany = null;
try { await store.updateAnnotation(a.id, { tags: Array.from({ length: 21 }, (_, index) => `t${index}`) }); } catch (error) { tooMany = error; }
ok("超过 20 个标签时拒绝", tooMany instanceof store.AnnotationStorageError);
files.set("annotations.json", JSON.stringify({ version: 1, annotations: [{ ...a, tags: ["重复", "重复"] }] }));
let invalid = null;
try { await store.readAnnotations(); } catch (error) { invalid = error; }
ok("磁盘上未规整的标签拒绝读入", invalid instanceof store.AnnotationStorageError);

console.log("\n跨文档筛选\n");
const filters = loadTs("src/lib/noteFilters.ts");
const now = new Date(2026, 10, 18, 15, 0, 0).getTime();
const day = 86_400_000;
const item = (id, overrides) => ({ id, path: "/docs/a.md", quote: id, start: 0, end: 1, prefix: "", suffix: "", note: "", isCard: false, color: "yellow", createdAt: now, updatedAt: now, ...overrides });
const notes = [
  item("今天黄", { tags: ["航标"] }),
  item("昨天绿", { color: "green", updatedAt: now - day, tags: ["航标", "雾天"] }),
  item("上月卡片", { color: "card", isCard: true, updatedAt: now - 40 * day, path: "/docs/b.md", note: "关于潮汐" }),
];
const pick = (filter) => notes.filter((note) => filters.matchesFilter(note, { ...filters.EMPTY_FILTER, ...filter }, now)).map((note) => note.id).join(",");
ok("按标签", pick({ tag: "雾天" }) === "昨天绿");
ok("没有标签", pick({ tag: "none" }) === "上月卡片");
ok("按颜色", pick({ color: "green" }) === "昨天绿");
ok("今天", pick({ date: "today" }) === "今天黄");
ok("近 7 天", pick({ date: "7d" }) === "今天黄,昨天绿");
ok("按文件", pick({ file: "/docs/b.md" }) === "上月卡片");
ok("文字搜索包括想法与 #标签", pick({ query: "潮汐" }) === "上月卡片" && pick({ query: "#雾" }) === "昨天绿");
ok("标签按使用次数排序", filters.collectTags(notes).map((entry) => `${entry.tag}${entry.count}`).join(",") === "航标2,雾天1");
ok("标签输入按空格、逗号、顿号拆分", filters.parseTagInput("a, b，c、#d  e").join(",") === "a,b,c,d,e");

console.log("\n导出格式\n");
const exporter = loadTs("src/lib/annotationExport.ts", { "./reviewSchedule": loadTs("src/lib/reviewSchedule.ts") });
const exportNotes = [
  item("x1", { path: "/private/user/灯塔.md", quote: "灯塔用闪光周期区分航道", note: "关键,\"区分\"", tags: ["航标"], start: 5, isCard: true, prefix: "前文", suffix: "后文" }),
  item("x2", { path: "/private/user/灯塔.md", quote: "雾天改用雾笛", start: 1 }),
  item("x3", { path: "/private/user/报告.pdf", quote: "第三页的话", pdf: { page: 3, documentHash: "a".repeat(64), textSource: "ocr", rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.02 }] } }),
];
const byDoc = exporter.markdownByDocument(exportNotes, { now });
const lighthouseSection = byDoc.slice(byDoc.indexOf("## 灯塔.md"));
ok("按文档：每篇一节，节内按原文位置", byDoc.includes("## 灯塔.md") && byDoc.includes("## 报告.pdf") && byDoc.split("\n## ").length === 3 && lighthouseSection.indexOf("雾天改用雾笛") < lighthouseSection.indexOf("灯塔用闪光周期"));
ok("默认不写本机完整路径", !byDoc.includes("/private/user"));
ok("勾选后写完整路径", exporter.markdownByDocument(exportNotes, { now, includeAbsolutePaths: true }).includes("## /private/user/灯塔.md"));
const byTag = exporter.markdownByTag(exportNotes, { now });
ok("按标签：有标签的一节，没有的另一节", byTag.includes("## #航标") && byTag.includes("## 未加标签") && byTag.indexOf("## #航标") < byTag.indexOf("## 未加标签"));
const notesOut = exporter.obsidianNotes([...exportNotes, item("x4", { path: "/other/灯塔.md", quote: "同名" })], { now });
ok("Obsidian：每篇文档一个笔记，同名加序号", notesOut.map((note) => note.fileName).join(",") === "灯塔 2.md,报告.md,灯塔.md" || notesOut.map((note) => note.fileName).sort().join(",") === "报告.md,灯塔 2.md,灯塔.md");
const lighthouse = notesOut.find((note) => note.content.includes("灯塔用闪光周期"));
ok("Obsidian：YAML 属性、quote 标注框、标签", lighthouse.content.startsWith("---\nsource: \"灯塔.md\"") && lighthouse.content.includes("tags: [\"oneomi\", \"航标\"]") && lighthouse.content.includes("> [!quote]") && lighthouse.content.includes("> #航标"));
ok("文件名去掉非法字符", exporter.safeFileName("a/b:c?*.md") === "a b c .md");
const csv = exporter.readwiseCsv(exportNotes);
ok("Readwise CSV：表头与转义", csv.startsWith("Highlight,Title,Author,URL,Note,Location,Date\r\n") && csv.includes("\"关键,\"\"区分\"\"\"") && csv.includes("第三页的话,报告,,,,3,"));
const anki = exporter.ankiTsv(exportNotes.filter((note) => note.isCard), [{ id: "s", front: "问<题>", back: "答\n二行", origin: "quiz", createdAt: 1, updatedAt: 1 }]);
const ankiLines = anki.trim().split("\n");
ok("Anki：文件头声明分隔符、牌组与标签列", ankiLines.slice(0, 5).join("|") === "#separator:tab|#html:true|#notetype:Basic|#deck:OneOmi|#tags column:3");
ok("Anki：标注卡正面遮住摘录，背面是摘录", ankiLines[5].split("\t")[0].includes("<b>[…]</b>") && !ankiLines[5].split("\t")[0].includes("灯塔用闪光周期") && ankiLines[5].split("\t")[1] === "灯塔用闪光周期区分航道" && ankiLines[5].split("\t")[2] === "OneOmi 航标");
ok("Anki：问答卡转义 HTML 与换行", ankiLines[6] === "问&lt;题&gt;\t答<br>二行\tOneOmi OneOmi::quiz");

console.log("\n首页看板\n");
const dom = installDom({ html: "<!doctype html><html><body><div id='root'></div></body></html>" });
const { createRoot } = await import("react-dom/client");
const libraries = [
  { id: "l1", name: "资料", paused: false, scan: { kind: "ready", counts: { discoveredFiles: 5, supportedFiles: 4, processedFiles: 4, failedFiles: 0 } } },
  { id: "l2", name: "论文", paused: false, scan: { kind: "scanning", counts: { discoveredFiles: 9, supportedFiles: 8, processedFiles: 3, failedFiles: 0 } } },
];
const homeAnnotations = Array.from({ length: 7 }, (_, index) => item(`h${index}`, { quote: `第${index}条`, updatedAt: now + index }));
const homeArtifacts = [
  { id: "art-2", output: "quiz", title: "灯塔.md · 测验", scope: "当前文档 · 灯塔.md", createdAt: now },
  { id: "art-1", output: "summary", title: "资料 · 分层摘要", scope: "知识库 · 资料", createdAt: now - day },
];
const { HomeDashboard, summarizeLibraries } = loadTs("src/components/HomeDashboard.tsx", {
  "../lib/annotations": { readAnnotations: async () => homeAnnotations, subscribeAnnotations: () => () => {} },
  "../lib/api": { api: { knowledgeLibraries: async () => libraries } },
  "../lib/selectionToolbar": loadTs("src/lib/selectionToolbar.ts"),
  "../lib/studio": { outputLabel: (output) => ({ quiz: "测验", summary: "分层摘要" })[output] },
  "../lib/studioArtifacts": { readStudioArtifacts: async () => homeArtifacts, subscribeStudio: () => () => {} },
});
ok("知识库汇总", JSON.stringify(summarizeLibraries(libraries)) === JSON.stringify({ total: 2, processed: 7, supported: 12, scanning: true, failed: 0 }));
const opened = [];
const openedArtifacts = [];
let reviews = 0;
const root = createRoot(document.getElementById("root"));
await act(async () => {
  root.render(React.createElement(HomeDashboard, {
    review: { due: 3, fresh: 2, cards: 9, ready: true },
    onReview: () => { reviews += 1; },
    onOpenAnnotation: (annotation) => opened.push(annotation.id),
    onOpenNotes: () => {},
    onOpenKnowledge: () => {},
    onOpenArtifact: (id) => openedArtifacts.push(id),
  }));
});
await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const homeText = document.getElementById("root").textContent;
ok("今日复习：总数与到期、新卡", homeText.includes("5 张") && homeText.includes("到期 3 · 新卡 2"));
ok("知识库状态", homeText.includes("2 个") && homeText.includes("已索引 7 / 12 个文件 · 正在索引"));
const recentButtons = [...document.querySelectorAll("[aria-label='最近标注'] li button")];
ok("最近标注：最新的 5 条在前", recentButtons.length === 5 && recentButtons[0].textContent.includes("第6条"));
const artifactButtons = [...document.querySelectorAll("[aria-label='最近产物'] li button")];
ok("最近产物：标题与类型，点开打开工作室里的那一份", artifactButtons.length === 2 && artifactButtons[0].textContent.includes("灯塔.md · 测验") && artifactButtons[0].textContent.includes("测验 ·"));
await act(async () => { artifactButtons[1].click(); });
ok("点产物传产物 id", openedArtifacts[0] === "art-1");
await act(async () => { recentButtons[0].click(); });
await act(async () => { document.querySelector(".home-primary").click(); });
ok("点标注回到原文，点开始复习打开复习", opened[0] === "h6" && reviews === 1);
await act(async () => { root.unmount(); });

const { homeDateLabel } = loadTs("src/components/Workspace.tsx", {
  "../lib/workspaceLayout": loadTs("src/lib/workspaceLayout.ts"),
  "../lib/display": { extIcon: () => "MD" },
  "../lib/paths": loadTs("src/lib/paths.ts"),
  "../lib/platform": { shortcutLabel: (value) => value },
});
ok("首页日期写成中文月日与星期", homeDateLabel(new Date(2026, 10, 18)) === "11月18日星期三" || homeDateLabel(new Date(2026, 10, 18)) === "11月18日 星期三");
void dom;

finish();
