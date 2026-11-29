// 2.0 G1：分屏对照。
// - 同步滚动：按增量联动，两边长度不同时按比例换算，程序设置的滚动不反传；
// - 分屏面板：文档下拉、翻页、同步开关（HTML 与 EPUB 不能同步）、关闭；
// - 副视图：不写阅读进度与位置、不登记双语、不响应工具栏的查找 / 目录命令。
import React, { act } from "react";
import { bilingualModules, createChecks, installDom, loadTs, nativeRequire } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const dom = installDom({ globals: ["Event", "MouseEvent", "CustomEvent", "HTMLSelectElement", "HTMLInputElement"] });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

console.log("\n同步滚动\n");
const S = loadTs("src/lib/splitScroll.ts");
ok("增量按两边可滚动长度换算", S.syncedScrollTop(100, { range: 1000 }, { top: 50, range: 2000 }) === 250);
ok("结果限制在可滚动范围内", S.syncedScrollTop(-500, { range: 1000 }, { top: 50, range: 2000 }) === 0 && S.syncedScrollTop(5000, { range: 1000 }, { top: 50, range: 2000 }) === 2000);
ok("任一边不能滚动时不动", S.syncedScrollTop(100, { range: 0 }, { top: 7, range: 500 }) === 7);

/** jsdom 没有布局：给元素装上可写的 scrollTop 与固定的高度。 */
function scrollable(element, { scrollHeight, clientHeight }) {
  let top = 0;
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(element, "scrollTop", { configurable: true, get: () => top, set: (value) => { top = value; } });
  element.style.overflowY = "auto";
  return element;
}
const doc = dom.window.document;
const paneA = doc.createElement("div");
const paneB = doc.createElement("div");
const wrapA = doc.createElement("section");
const scrollerA = scrollable(doc.createElement("div"), { scrollHeight: 2000, clientHeight: 1000 });
const scrollerB = scrollable(doc.createElement("div"), { scrollHeight: 3000, clientHeight: 1000 });
const decoy = scrollable(doc.createElement("div"), { scrollHeight: 100, clientHeight: 100 });
wrapA.append(decoy, scrollerA);
paneA.append(wrapA);
paneB.append(scrollerB);
doc.body.append(paneA, paneB);
ok("找到区域里真正在滚动的元素（跳过内容没有超出的）", S.findScroller(paneA) === scrollerA && S.findScroller(paneB) === scrollerB);
const hidden = scrollable(doc.createElement("div"), { scrollHeight: 900, clientHeight: 100 });
hidden.style.overflowY = "hidden";
const holder = doc.createElement("div");
holder.append(hidden);
ok("overflow 为 hidden 的元素不算", S.findScroller(holder) === null);

const fire = (element) => element.dispatchEvent(new dom.window.Event("scroll"));
const unlink = S.linkScrolling(paneA, paneB);
scrollerA.scrollTop = 100;
fire(scrollerA);
ok("左边往下滚 100，右边按比例滚 200", scrollerB.scrollTop === 200);
fire(scrollerB);
ok("程序设置的滚动不反传", scrollerA.scrollTop === 100);
scrollerB.scrollTop = 100;
fire(scrollerB);
ok("右边往上滚 100，左边按比例滚 50", scrollerA.scrollTop === 50);
fire(scrollerA);
ok("反向同步同样不来回弹", scrollerB.scrollTop === 100);
unlink();
scrollerA.scrollTop = 600;
fire(scrollerA);
ok("解除后不再联动", scrollerB.scrollTop === 100);

// 同一篇文档开两处：两边长度一样，保持原来的距离一起走。
const same = scrollable(doc.createElement("div"), { scrollHeight: 2000, clientHeight: 1000 });
const sameOther = scrollable(doc.createElement("div"), { scrollHeight: 2000, clientHeight: 1000 });
const samePaneA = doc.createElement("div");
const samePaneB = doc.createElement("div");
samePaneA.append(same);
samePaneB.append(sameOther);
doc.body.append(samePaneA, samePaneB);
same.scrollTop = 100;
sameOther.scrollTop = 700;
const unlinkSame = S.linkScrolling(samePaneA, samePaneB);
same.scrollTop = 250;
fire(same);
ok("同一篇文档的两处：保持距离一起滚", sameOther.scrollTop === 850);
unlinkSame();

console.log("\n分屏面板\n");
const role = loadTs("src/lib/viewerRole.ts");
const readerCommands = loadTs("src/lib/readerCommands.ts", { react: nativeRequire("react") });
const split = loadTs("src/components/SplitPane.tsx", {
  "../lib/viewerRole": role,
  "./PageNavigation": loadTs("src/components/PageNavigation.tsx"),
});
ok("分屏支持的类型：Markdown、HTML、数据、代码、PDF、EPUB", ["markdown", "html", "data", "code", "pdf", "epub"].every((kind) => split.SPLIT_KINDS.includes(kind)) && !split.SPLIT_KINDS.includes("image"));
ok("HTML 与 EPUB 不能同步滚动", !split.splitSyncAvailable("html") && !split.splitSyncAvailable("epub") && split.splitSyncAvailable("pdf") && split.splitSyncAvailable("markdown"));

const { createRoot } = await import("react-dom/client");
const host = doc.createElement("div");
doc.body.appendChild(host);
const root = createRoot(host);
const calls = [];
function RoleProbe() {
  return React.createElement("p", { className: "role-probe" }, role.useSecondaryViewer() ? "副视图" : "主视图");
}
const bodyRef = React.createRef();
const renderPane = async (file, extra = {}) => {
  await act(async () => {
    root.render(React.createElement(split.SplitPane, {
      file,
      options: [
        { path: "/notes/a.md", name: "a.md", kind: "markdown" },
        { path: "/notes/photo.png", name: "photo.png", kind: "image" },
      ],
      sync: true,
      bodyRef,
      onChoose: (path) => calls.push(["choose", path]),
      onPickOther: () => calls.push(["pick"]),
      onPage: async (page) => { calls.push(["page", page]); return true; },
      onSync: (value) => calls.push(["sync", value]),
      onClose: () => calls.push(["close"]),
      ...extra,
    }, React.createElement(RoleProbe)));
  });
  await act(async () => { await tick(); });
};
await renderPane({ path: "/papers/b.pdf", name: "b.pdf", kind: "pdf", page: 2, pageCount: 9 });
const select = host.querySelector('select[aria-label="右侧文档"]');
const optionLabels = [...select.options].map((option) => `${option.textContent}${option.disabled ? "(禁用)" : ""}`);
ok("下拉框列出当前文件与打开的标签；不支持的类型禁用", optionLabels.join(",") === "b.pdf,a.md,photo.png(禁用)" && select.value === "/papers/b.pdf");
ok("右边的视图是副视图", host.querySelector(".role-probe")?.textContent === "副视图" && bodyRef.current === host.querySelector(".split-pane-body"));
ok("有页数时显示翻页", host.querySelector(".page-navigation span")?.textContent === "/ 9");
await act(async () => {
  Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set.call(select, "/notes/a.md");
  select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
});
await act(async () => { host.querySelector('button[aria-label="下一页"]').click(); });
const syncBox = host.querySelector(".split-pane-sync input");
await act(async () => { syncBox.click(); });
await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === "其他文件…").click(); });
await act(async () => { host.querySelector('button[aria-label="关闭分屏"]').click(); });
ok("换文档、翻页、同步开关、选其他文件、关闭都交给 App", JSON.stringify(calls) === JSON.stringify([["choose", "/notes/a.md"], ["page", 3], ["sync", false], ["pick"], ["close"]]));
await renderPane({ path: "/books/c.epub", name: "c.epub", kind: "epub", page: 1, pageCount: 0 });
const epubSync = host.querySelector(".split-pane-sync input");
ok("EPUB：同步开关禁用并说明原因；没有页数时不显示翻页", epubSync.disabled && !epubSync.checked
  && host.querySelector(".split-pane-sync").title.includes("不能同步") && !host.querySelector(".page-navigation"));
ok("当前文件不在标签里时也列在下拉框第一项", host.querySelector('select[aria-label="右侧文档"]').options[0].textContent === "c.epub");
await act(async () => { root.render(null); });

console.log("\n副视图不写阅读状态\n");
const recorder = { surfaces: new Map(), changed: [] };
const stubs = bilingualModules(recorder);
const positions = [];
const records = [];
const annotatedProps = [];
const DocModule = loadTs("src/viewers/DocViewer.tsx", {
  "../lib/api": { api: { readTextFile: async (path) => ({ path, size: 20, lines: 3, text: "# 标题\n\n正文一段。" }) } },
  "../lib/markdown": { renderMarkdown: async () => ({ html: "<h1>标题</h1><p>正文一段。</p>", images: 0, missing: [], skipped: [] }) },
  "../components/AnnotatedMarkdown": { AnnotatedMarkdown: (props) => { annotatedProps.push(props); return React.createElement("div", { dangerouslySetInnerHTML: { __html: props.html } }); } },
  "../components/ImageLightbox": { ImageLightbox: () => null },
  "../components/MarkdownOutline": { MarkdownOutline: () => null, OUTLINE_PANEL_ID: "outline" },
  "../lib/readerSettings": {
    useReaderSettings: () => ({ settings: {}, ready: true, error: null }),
    settingsToCss: () => ({}),
    useReadingPalette: () => ({ id: "white", background: "#fff", text: "#222", muted: "#666", link: "#353", dark: false }),
    paletteToCss: () => ({}),
  },
  "../lib/readingProgress": { useReadingProgress: () => ({ records: [], ready: true, error: null, record: (item) => records.push(item), flush: () => {} }), fileNameOf: (path) => path.split("/").pop() },
  "./markdown-reader.css": {},
  "../lib/readingAiTypes": {},
  ...stubs,
  "../lib/readingPosition": { reportReadingPosition: (path) => positions.push(path) },
  "../lib/viewerRole": role,
  react: nativeRequire("react"),
  "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
});
const showDoc = async (secondary) => {
  const element = React.createElement(DocModule.DocViewer, { path: "/notes/a.md" });
  await act(async () => { root.render(secondary ? React.createElement(role.ViewerRoleContext.Provider, { value: "secondary" }, element) : element); });
  for (let index = 0; index < 6; index += 1) await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
};
const findOpen = () => Boolean(host.querySelector(".markdown-findbar"));
const scrollReader = async () => {
  const viewport = host.querySelector(".viewer-wrap.markdown-reader");
  if (!viewport) return false;
  scrollable(viewport, { scrollHeight: 3000, clientHeight: 500 });
  viewport.scrollTop = 900;
  await act(async () => { viewport.dispatchEvent(new dom.window.Event("scroll")); });
  return true;
};
await showDoc(false);
ok("主视图：上报阅读位置，把双语路径交给正文", positions.includes("/notes/a.md") && annotatedProps.at(-1)?.bilingualPath === "/notes/a.md");
ok("主视图：滚动时写续读进度", await scrollReader() && records.some((item) => item.path === "/notes/a.md"));
await act(async () => { dom.window.dispatchEvent(new dom.window.CustomEvent("oneomi:reader-command", { detail: "unknown" })); });
ok("未知命令不打开查找栏", !findOpen());
await act(async () => { readerCommands.dispatchReaderCommand("search"); });
ok("主视图：响应工具栏的查找命令", findOpen());
await act(async () => { root.render(null); });
positions.length = 0;
records.length = 0;
await showDoc(true);
const scrolledSecondary = await scrollReader();
ok("副视图：不上报阅读位置，滚动也不写续读进度", scrolledSecondary && positions.length === 0 && records.length === 0);
ok("副视图：不把双语路径交给正文（双语只属于主视图）", annotatedProps.at(-1)?.bilingualPath === undefined);
await act(async () => { dom.window.dispatchEvent(new dom.window.CustomEvent("oneomi:reader-command", { detail: "search" })); });
ok("副视图：不响应工具栏的查找命令", !findOpen());

await act(async () => { root.unmount(); });
finish();
