// 三栏布局（2.0 H5）：栏宽与标签规则、旧工作现场的兼容、左右栏组件、文档目录。
//
// 挂载真实 App 后右栏的恢复与切换在 workspace-test.mjs。

import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const dom = installDom({ globals: ["Element", "Event", "MouseEvent", "KeyboardEvent", "CustomEvent", "MutationObserver"] });
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
const { createRoot } = await import("react-dom/client");

const options = { compilerOptions: { isolatedModules: true } };
const layout = loadTs("src/lib/workspaceLayout.ts", {}, options);
const session = loadTs("src/lib/workspaceSession.ts", { "./api": { api: {} }, "./workspaceLayout": layout }, options);
const panes = loadTs("src/components/WorkspacePanes.tsx", { "../lib/workspaceLayout": layout }, options);
const { ok, finish } = createChecks();
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

console.log("\n三栏布局\n");

// ── 规则 ──
ok("右栏三个标签：笔记、对话、工作室", JSON.stringify(layout.RIGHT_PANE_TABS.map((tab) => tab.label)) === JSON.stringify(["笔记", "对话", "工作室"]));
ok("左栏两个标签：资料、目录", JSON.stringify(layout.LEFT_PANE_TABS.map((tab) => tab.label)) === JSON.stringify(["资料", "目录"]));
ok("栏宽限制在范围内，非数字用默认值",
  layout.clampWidth(100, layout.RIGHT_WIDTH) === 320 && layout.clampWidth(9999, layout.RIGHT_WIDTH) === 760
  && layout.clampWidth("abc", layout.RIGHT_WIDTH) === 440 && layout.clampWidth(500.4, layout.RIGHT_WIDTH) === 500);
ok("键盘调宽：左键加宽、右键变窄、其他键不处理",
  layout.nudgeRightWidth(440, "ArrowLeft") === 460 && layout.nudgeRightWidth(440, "ArrowRight") === 420
  && layout.nudgeRightWidth(760, "ArrowLeft") === 760 && layout.nudgeRightWidth(440, "Enter") === null);
ok("标签取值只认已知的值", layout.isRightPaneTab("studio") && !layout.isRightPaneTab("cards") && layout.isLeftPaneTab("outline") && !layout.isLeftPaneTab("tags"));

ok("旧工作现场开着文档笔记：右栏打开在笔记", JSON.stringify(layout.rightPaneFromLayout({ showReaderNotes: true })) === JSON.stringify({ open: true, tab: "notes" }));
ok("旧工作现场没开笔记：右栏收起", JSON.stringify(layout.rightPaneFromLayout({ showReaderNotes: false })) === JSON.stringify({ open: false, tab: "notes" }));
ok("新字段优先于旧字段", JSON.stringify(layout.rightPaneFromLayout({ showReaderNotes: true, rightPaneOpen: false, rightPaneTab: "chat" })) === JSON.stringify({ open: false, tab: "chat" }));

const normalized = session.normalizeWorkspaceLayout({ rightPaneOpen: true, rightPaneTab: "studio", leftPaneTab: "outline", readingAiWidth: 999 });
ok("工作现场保存右栏开合、标签与左栏标签", normalized.rightPaneOpen === true && normalized.rightPaneTab === "studio" && normalized.leftPaneTab === "outline");
ok("工作现场里的右栏宽度同样受范围限制", normalized.readingAiWidth === 760);
const legacy = session.normalizeWorkspaceLayout({ rightPaneOpen: "yes", rightPaneTab: "cards", leftPaneTab: 1, showReaderNotes: true });
ok("坏值不写进工作现场，旧字段原样保留", !("rightPaneOpen" in legacy) && !("rightPaneTab" in legacy) && !("leftPaneTab" in legacy) && legacy.showReaderNotes === true);

// ── 目录提取 ──
const sample = document.createElement("div");
sample.innerHTML = `
  <h1>  第一章 \n 总论 </h1><p>正文</p><h2>1.1 背景</h2><h3>细节</h3><h5>太深的标题</h5>
  <div role="dialog"><h2>面板里的标题</h2></div>
  <div hidden><h2>隐藏的标题</h2></div>
  <h4></h4>
  <h2>${"很长的标题".repeat(30)}</h2>`;
const outline = layout.collectOutline(sample);
ok("收集 h1–h4，空白合并", JSON.stringify(outline.entries.slice(0, 3).map((entry) => [entry.level, entry.text])) === JSON.stringify([[1, "第一章 总论"], [2, "1.1 背景"], [3, "细节"]]), JSON.stringify(outline.entries));
ok("跳过面板、隐藏区域和空标题", !outline.entries.some((entry) => /面板|隐藏/.test(entry.text)) && outline.entries.length === 4);
ok("长标题截断到 120 字", outline.entries[3].text.length === 120 && outline.entries[3].text.endsWith("…"));
ok("条目与元素一一对应", outline.elements.length === outline.entries.length && outline.elements[1].textContent === "1.1 背景");
ok("超过上限时只取前面的", layout.collectOutline(sample, 2).entries.length === 2);
ok("没有正文时目录为空", layout.collectOutline(null).entries.length === 0);
ok("相同目录判为相同", layout.sameOutline(outline.entries, layout.collectOutline(sample).entries) && !layout.sameOutline(outline.entries, outline.entries.slice(1)));
ok("PDF、EPUB、Office 自带目录", ["pdf", "epub", "docx", "pptx", "xlsx"].every(layout.viewerHasOwnOutline) && !layout.viewerHasOwnOutline("markdown") && !layout.viewerHasOwnOutline(null));

// ── 右栏 ──
const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
const calls = [];
let mounts = 0;
function Counter({ label }) {
  React.useEffect(() => { mounts += 1; }, []);
  return React.createElement("p", { className: `slot-${label}` }, label);
}
const rightProps = (overrides = {}) => ({
  open: true,
  tab: "notes",
  width: 440,
  badges: { chat: true },
  onTab: (tab) => calls.push(["tab", tab]),
  onOpen: (tab) => calls.push(["open", tab]),
  onCollapse: () => calls.push(["collapse"]),
  onWidthChange: (width) => calls.push(["width", width]),
  notes: React.createElement(Counter, { label: "notes" }),
  chat: React.createElement(Counter, { label: "chat" }),
  studio: React.createElement(Counter, { label: "studio" }),
  ...overrides,
});
const button = (text) => [...host.querySelectorAll("button")].find((node) => node.textContent === text || node.getAttribute("aria-label") === text);
const pane = () => host.querySelector(".right-pane");

await act(async () => { root.render(React.createElement(panes.RightPane, rightProps())); await wait(); });
const tabs = [...host.querySelectorAll(".right-pane [role='tab']")];
ok("右栏标签按顺序显示", JSON.stringify(tabs.map((node) => node.textContent)) === JSON.stringify(["笔记", "对话", "工作室"]));
ok("当前标签标为选中", tabs[0].getAttribute("aria-selected") === "true" && tabs[1].getAttribute("aria-selected") === "false");
ok("只显示当前标签的内容", !host.querySelector("#right-pane-panel-notes").hidden && host.querySelector("#right-pane-panel-chat").hidden);
ok("三块内容同时挂着", mounts === 3 && Boolean(host.querySelector(".slot-chat")));
ok("右栏宽度用记住的值", pane().style.width === "440px");
ok("对话标签显示在线圆点", Boolean(tabs[1].querySelector(".pane-badge")) && !tabs[2].querySelector(".pane-badge"));
ok("打开时没有收起后的窄边", !host.querySelector(".right-rail"));

await act(async () => { tabs[2].click(); await wait(); });
await act(async () => { root.render(React.createElement(panes.RightPane, rightProps({ tab: "studio" }))); await wait(); });
ok("点标签交回该标签", JSON.stringify(calls.at(-1)) === JSON.stringify(["tab", "studio"]));
ok("切换标签不重新挂载内容", mounts === 3 && host.querySelector("#right-pane-panel-notes").hidden && !host.querySelector("#right-pane-panel-studio").hidden);

const separator = host.querySelector(".right-pane-resizer");
await act(async () => { separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); await wait(); });
ok("分隔条用左键加宽", JSON.stringify(calls.at(-1)) === JSON.stringify(["width", 460]));
ok("分隔条写明宽度范围", separator.getAttribute("aria-valuemin") === "320" && separator.getAttribute("aria-valuemax") === "760" && separator.getAttribute("aria-valuenow") === "440");

await act(async () => { button("收起右栏").click(); await wait(); });
ok("收起按钮交回收起", JSON.stringify(calls.at(-1)) === JSON.stringify(["collapse"]));
await act(async () => { root.render(React.createElement(panes.RightPane, rightProps({ open: false, tab: "studio" }))); await wait(); });
ok("收起后右栏隐藏，内容仍挂着", pane().hidden && mounts === 3 && Boolean(host.querySelector(".slot-studio")));
const rail = [...host.querySelectorAll(".right-rail button")];
ok("收起后留一条窄边，三个入口", rail.length === 3 && rail.map((node) => node.textContent).join("|") === "笔记|对话|工作室");
await act(async () => { button("展开右栏：对话").click(); await wait(); });
ok("点窄边上的入口展开到该标签", JSON.stringify(calls.at(-1)) === JSON.stringify(["open", "chat"]));

// ── 左栏 ──
calls.length = 0;
await act(async () => {
  root.render(React.createElement(panes.LeftPane, {
    tab: "files",
    onTab: (tab) => calls.push(["left", tab]),
    onCollapse: () => calls.push(["left-collapse"]),
    files: React.createElement("p", { className: "files-body" }, "文件树"),
    outline: React.createElement("p", { className: "outline-body" }, "目录内容"),
  }));
  await wait();
});
const leftTabs = [...host.querySelectorAll(".left-pane [role='tab']")];
ok("左栏标签：资料、目录", leftTabs.map((node) => node.textContent).join("|") === "资料|目录" && leftTabs[0].getAttribute("aria-selected") === "true");
ok("左栏只显示资料，目录挂着但隐藏", !host.querySelector("#left-pane-panel-files").hidden && host.querySelector("#left-pane-panel-outline").hidden && Boolean(host.querySelector(".outline-body")));
await act(async () => { leftTabs[1].click(); button("收起左栏").click(); await wait(); });
ok("左栏切换与收起交回 App", JSON.stringify(calls) === JSON.stringify([["left", "outline"], ["left-collapse"]]));

// ── 目录 ──
const stage = document.createElement("div");
document.body.appendChild(stage);
stage.innerHTML = "<h1>标题一</h1><p>…</p><h2>小节</h2>";
const scrolled = [];
dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.textContent); };
const commands = [];
const outlineProps = (overrides = {}) => ({
  docKey: "/docs/a.md",
  kind: "markdown",
  active: true,
  getRoot: () => stage,
  onOpenViewerOutline: () => commands.push("outline"),
  ...overrides,
});

await act(async () => { root.render(React.createElement(panes.DocumentOutline, outlineProps({ docKey: null }))); await wait(); });
ok("没有文档时写明", host.textContent.includes("打开一篇文档后"));
await act(async () => { root.render(React.createElement(panes.DocumentOutline, outlineProps())); await wait(); });
const items = () => [...host.querySelectorAll(".doc-outline-item")];
ok("列出正文标题与层级", items().map((node) => `${node.className.match(/is-h\d/)[0]}:${node.textContent}`).join("|") === "is-h1:标题一|is-h2:小节");
await act(async () => { items()[1].click(); await wait(); });
ok("点目录滚到对应标题并标为当前", JSON.stringify(scrolled) === JSON.stringify(["小节"]) && items()[1].getAttribute("aria-current") === "location");
await act(async () => { stage.insertAdjacentHTML("beforeend", "<h2>后来渲染的小节</h2>"); await wait(400); });
ok("正文后来渲染出的标题会补进目录", items().map((node) => node.textContent).includes("后来渲染的小节"));
ok("Markdown 不显示阅读器目录入口", !button("打开阅读器的目录"));

const pdfStage = document.createElement("div");
await act(async () => { root.render(React.createElement(panes.DocumentOutline, outlineProps({ docKey: "/docs/b.pdf", kind: "pdf", getRoot: () => pdfStage }))); await wait(); });
ok("PDF 正文没有标题时说明目录在阅读器里", host.textContent.includes("这类文档的目录在阅读器里"));
await act(async () => { button("打开阅读器的目录").click(); await wait(); });
ok("点入口打开阅读器自带的目录", JSON.stringify(commands) === JSON.stringify(["outline"]));
await act(async () => { root.render(React.createElement(panes.DocumentOutline, outlineProps({ docKey: "/docs/c.txt", kind: "code", getRoot: () => pdfStage }))); await wait(); });
ok("没有标题的其他文档写明无法生成目录", host.textContent.includes("没有标题，无法生成目录"));

await act(async () => { root.unmount(); });
finish({ exit: true });
