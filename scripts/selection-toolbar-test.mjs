// 选区工具条（2.0 H4）：定位规则、颜色白名单、共用组件的复制与跟随滚动。
//
// 两个阅读器接入后的行为在 annotations-test.mjs 与 pdf-viewer-test.mjs。

import React, { act } from "react";
import { createChecks, installDom, selectionToolbarModules } from "./lib/harness.mjs";

const dom = installDom({ globals: ["Element", "Event", "MouseEvent"] });
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
const { createRoot } = await import("react-dom/client");

const modules = selectionToolbarModules();
const lib = modules["../lib/selectionToolbar"];
const { SelectionToolbar, HighlightColorPicker, toolbarPresets } = modules["./SelectionToolbar"];
const { ok, finish } = createChecks();
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

console.log("\n选区工具条\n");

// ── 定位规则 ──
const viewport = { width: 1000, height: 800 };
const size = { width: 300, height: 40 };
const middle = lib.placeToolbar({ left: 400, top: 400, right: 600, bottom: 420 }, size, viewport);
ok("优先放在选区上方，不压住选中的文字", middle.placement === "above" && middle.top === 400 - 8 - 40 && middle.top + 40 <= 400);
ok("水平居中对齐选区", middle.left === 500 - 150);
const nearTop = lib.placeToolbar({ left: 400, top: 20, right: 600, bottom: 40 }, size, viewport);
ok("上方放不下时放到下方", nearTop.placement === "below" && nearTop.top === 48 && nearTop.top >= 40);
const tall = lib.placeToolbar({ left: 100, top: 10, right: 900, bottom: 790 }, size, viewport);
ok("选区比视口还高时贴着视口顶部", tall.placement === "pinned" && tall.top === 8);
const leftEdge = lib.placeToolbar({ left: 0, top: 400, right: 20, bottom: 420 }, size, viewport);
const rightEdge = lib.placeToolbar({ left: 980, top: 400, right: 1000, bottom: 420 }, size, viewport);
ok("靠左右边缘时不超出视口", leftEdge.left === 8 && rightEdge.left === 1000 - 300 - 8);
ok("选区滚出视口时隐藏", lib.placeToolbar({ left: 0, top: -100, right: 10, bottom: -80 }, size, viewport).hidden
  && lib.placeToolbar({ left: 0, top: 900, right: 10, bottom: 920 }, size, viewport).hidden
  && !middle.hidden);

// ── 颜色 ──
ok("五种划线颜色，黄色在第一位", lib.HIGHLIGHT_COLORS.length === 5 && lib.HIGHLIGHT_COLORS[0].id === "yellow");
ok("已知样式原样转成类名", lib.annotationStyleClass("omi-annotation-", "green") === "omi-annotation-green"
  && lib.annotationStyleClass("omi-pdf-annotation-", "underline") === "omi-pdf-annotation-underline"
  && lib.annotationStyleClass("omi-annotation-", "card") === "omi-annotation-card");
ok("不认识的颜色按黄色", lib.annotationStyleClass("omi-annotation-", "red; x") === "omi-annotation-yellow");
ok("isHighlightColor 只认五种颜色", lib.isHighlightColor("purple") && !lib.isHighlightColor("underline"));

// ── 组件 ──
const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);
const calls = [];
let anchor = { left: 400, top: 400, right: 600, bottom: 420 };
const props = (overrides = {}) => ({
  className: "omi-annotation-toolbar",
  dismissClassName: "omi-annotation-dismiss",
  ariaLabel: "添加标注",
  quote: "被选中的一段",
  getAnchor: () => anchor,
  fallback: { left: 11, top: 22 },
  disabled: false,
  presets: [{ id: "explain", label: "解释", prompt: "解释。", pinned: true }],
  onHighlight: (color) => calls.push(["highlight", color]),
  onUnderline: () => calls.push(["underline"]),
  onNote: () => calls.push(["note"]),
  onCard: () => calls.push(["card"]),
  onPreset: (preset) => calls.push(["preset", preset.id]),
  onAsk: () => calls.push(["ask"]),
  onClose: () => calls.push(["close"]),
  ...overrides,
});
Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
const toolbarNode = () => host.querySelector(".omi-selection-toolbar");
const button = (text) => [...host.querySelectorAll("button")].find((node) => node.textContent === text || node.getAttribute("aria-label") === text);

await act(async () => { root.render(React.createElement(SelectionToolbar, props())); await wait(); });
const labels = [...host.querySelectorAll("button")].map((node) => node.textContent || node.getAttribute("aria-label"));
ok("动作顺序：颜色、划线、标注、卡片、预设、问这段、复制、取消",
  JSON.stringify(labels) === JSON.stringify(["黄色划线", "绿色划线", "蓝色划线", "粉色划线", "紫色划线", "划线", "标注", "思考卡片", "解释", "问这段", "复制", "×"]), JSON.stringify(labels));
ok("取消按钮有可读名称", host.querySelector(".omi-annotation-dismiss")?.getAttribute("aria-label") === "取消");
ok("工具条在选区上方", Number.parseFloat(toolbarNode().style.top) < 400, toolbarNode().style.top);
ok("保留阅读器原有类名", toolbarNode().classList.contains("omi-annotation-toolbar"));

const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
toolbarNode().dispatchEvent(mouseDown);
ok("按下工具条不清掉选区", mouseDown.defaultPrevented);

for (const text of ["紫色划线", "划线", "标注", "思考卡片", "解释", "问这段", "取消"]) {
  await act(async () => { button(text).click(); await wait(); });
}
ok("每个按钮调用对应动作", JSON.stringify(calls) === JSON.stringify([["highlight", "purple"], ["underline"], ["note"], ["card"], ["preset", "explain"], ["ask"], ["close"]]), JSON.stringify(calls));

// 跟随滚动
anchor = { left: 400, top: 30, right: 600, bottom: 50 };
await act(async () => { window.dispatchEvent(new window.Event("scroll")); await wait(40); });
ok("滚动后重新定位：上方放不下改到下方", Number.parseFloat(toolbarNode().style.top) === 58, toolbarNode().style.top);
anchor = { left: 400, top: -200, right: 600, bottom: -180 };
await act(async () => { window.dispatchEvent(new window.Event("resize")); await wait(40); });
ok("选区滚出视口时隐藏", toolbarNode().style.visibility === "hidden");
anchor = null;
await act(async () => { window.dispatchEvent(new window.Event("scroll")); await wait(40); });
ok("拿不到选区位置时退回初始位置", toolbarNode().style.left === "11px" && toolbarNode().style.top === "22px" && toolbarNode().style.visibility !== "hidden");

// 复制
const copied = [];
Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied.push(text); } } });
await act(async () => { button("复制").click(); await wait(); });
ok("复制选中的原文", JSON.stringify(copied) === JSON.stringify(["被选中的一段"]));
ok("复制后提示已复制", Boolean(button("已复制")));
Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("denied"); } } });
await act(async () => { root.render(React.createElement(SelectionToolbar, props({ quote: "另一段" }))); await wait(1500); });
await act(async () => { button("复制").click(); await wait(); });
ok("复制失败时写明", Boolean(button("复制失败")));

await act(async () => { root.render(React.createElement(SelectionToolbar, props({ disabled: true, onPreset: undefined, onAsk: undefined }))); await wait(); });
ok("没有阅读 AI 时不显示预设和问这段", !button("解释") && !button("问这段"));
ok("保存中时动作按钮不可用，复制仍可用", button("划线").disabled && button("绿色划线").disabled && !host.querySelector(".omi-selection-copy").disabled);

// 2.0 D4：工具条自带「翻译」时，同名预设不再进工具条（默认预设里的「翻译」也勾了工具条）。
const translatePreset = { id: "translate", label: "翻译", prompt: "翻译。", pinned: true };
const withTranslatePreset = { presets: [props().presets[0], translatePreset] };
await act(async () => { root.render(React.createElement(SelectionToolbar, props({ ...withTranslatePreset, onTranslate: () => calls.push(["translate"]) }))); await wait(); });
const translateButtons = [...host.querySelectorAll("button")].filter((node) => node.textContent === "翻译");
ok("有划词翻译时只有一个「翻译」按钮", translateButtons.length === 1, String(translateButtons.length));
calls.length = 0;
await act(async () => { translateButtons[0]?.click(); await wait(); });
ok("唯一的「翻译」打开划词翻译，不发预设", JSON.stringify(calls) === JSON.stringify([["translate"]]), JSON.stringify(calls));
ok("其他预设照常显示", Boolean(button("解释")));
await act(async () => { root.render(React.createElement(SelectionToolbar, props(withTranslatePreset))); await wait(); });
calls.length = 0;
await act(async () => { button("翻译")?.click(); await wait(); });
ok("没有划词翻译时，同名预设照常显示并发给阅读 AI", JSON.stringify(calls) === JSON.stringify([["preset", "translate"]]), JSON.stringify(calls));
ok("toolbarPresets 只去掉同名预设", JSON.stringify(toolbarPresets([translatePreset, { ...translatePreset, id: "t2", label: " 翻译 " }, props().presets[0]], true).map((preset) => preset.id)) === JSON.stringify(["explain"]));

// 改色
const picks = [];
await act(async () => { root.render(React.createElement(HighlightColorPicker, { current: "green", disabled: false, onPick: (color) => picks.push(color) })); await wait(); });
ok("当前颜色标为选中且不可点", button("改为绿色").disabled && button("改为绿色").getAttribute("aria-pressed") === "true");
await act(async () => { button("改为粉色").click(); await wait(); });
ok("点其他颜色交回该颜色", JSON.stringify(picks) === JSON.stringify(["pink"]));

await act(async () => { root.unmount(); });
finish({ exit: true });
