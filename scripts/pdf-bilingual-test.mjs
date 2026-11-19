// 2.0 D2：PDF 对照翻译。
// - 文字项合成行、行合成段落：行尾标记、基线、词间空格、段间距、字号、分栏、句末短行、断词；
// - 页面上一点落在哪个段落；要翻译的原文去重；
// - 右侧对照面板：有译文显示译文，没有译文显示灰色原文；悬停、点击交给阅读器。
import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const P = loadTs("src/lib/pdfParagraphs.ts");

// 页面 600×800（PDF 单位，原点在左下）；显示坐标 y 向下，与 pdf.js 的视口一致。
const W = 600;
const H = 800;
const toViewport = ([x1, y1, x2, y2]) => [x1, H - y1, x2, H - y2];
const item = (str, x, y, width, size = 10, hasEOL = false) => ({ str, transform: [size, 0, 0, size, x, y], width, height: size, hasEOL });

console.log("\n文字项合成行\n");
const lineItems = [
  { type: "beginMarkedContent" },
  item("Hello", 50, 700, 30),
  item("world", 84, 700, 30, 10, true),
  item("Next", 50, 686, 25),
  item(" ", 75, 686, 3),
  item("line", 78, 686, 20),
  item("Jump", 50, 600, 25),
];
const lines = P.pdfLinesFromItems(lineItems, toViewport, W, H);
ok("行尾标记结束一行；基线变了也换行", lines.length === 3 && lines[0].text === "Hello world" && lines[1].text === "Next line" && lines[2].text === "Jump");
ok("字之间有空隙才补空格，原文已有空格不重复", lines[0].text === "Hello world" && !lines[1].text.includes("  "));
ok("行的范围换成 0..1 的显示坐标", Math.abs(lines[0].left - 50 / W) < 1e-9 && Math.abs(lines[0].right - 114 / W) < 1e-9
  && Math.abs(lines[0].top - (H - 710) / H) < 1e-9 && Math.abs(lines[0].bottom - (H - 700) / H) < 1e-9);
ok("标记内容与空字符串不成行", P.pdfLinesFromItems([{ type: "beginMarkedContent" }, item("", 1, 1, 0, 10, true), item("  ", 1, 1, 2)], toViewport, W, H).length === 0);

console.log("\n行合成段落\n");
// 正文：字号 10、行距 14；段落之间多空 10。
const body = (text, y, x = 50, width = 500, size = 10) => item(text, x, y, width, size, true);
const page = [
  body("A Study of Lighthouses", 740, 50, 300, 18),
  body("Lighthouses guide ships with a fixed flash pattern that each", 700),
  body("crew learns before the voyage. Every light has its own rhy-", 686),
  body("thm and colour.", 672, 50, 120),
  body("In fog the light is useless, so stations add a horn that", 640),
  body("sounds on a timer.", 626, 50, 140),
  body("42", 300, 290, 20),
];
const paragraphs = P.groupPdfParagraphs(P.pdfLinesFromItems(page, toViewport, W, H), 3);
ok("标题、两段正文各成一段，页码不算", paragraphs.length === 3, JSON.stringify(paragraphs.map((p) => p.text)));
ok("字号变大的行单独成段（标题）", paragraphs[0].text === "A Study of Lighthouses");
ok("跨行断词接上，行之间补空格", paragraphs[1].text === "Lighthouses guide ships with a fixed flash pattern that each crew learns before the voyage. Every light has its own rhythm and colour.");
ok("段间距大于行距时分段", paragraphs[2].text === "In fog the light is useless, so stations add a horn that sounds on a timer.");
ok("段落 id 是「页码:序号」，每行一个矩形", paragraphs[1].id === "3:1" && paragraphs[1].page === 3 && paragraphs[1].rects.length === 3);

const tight = P.groupPdfParagraphs(P.pdfLinesFromItems([
  body("The first paragraph ends on a short line.", 700, 50, 300),
  body("The second one starts right below without extra space and", 686),
  body("continues here.", 672, 50, 110),
  body("Indented start after a full stop.", 658, 80, 250),
], toViewport, W, H), 1);
ok("没有段间距时：句末短行之后分段", tight.length === 3 && tight[0].text === "The first paragraph ends on a short line.");
ok("没有段间距时：句末之后下一行首行缩进也分段", tight[2]?.text === "Indented start after a full stop.");

const columns = P.groupPdfParagraphs(P.pdfLinesFromItems([
  body("Left column line one keeps going", 700, 40, 240),
  body("left column line two", 686, 40, 240),
  body("Right column starts at the top", 700, 320, 240),
  body("right column line two", 686, 320, 240),
], toViewport, W, H), 1);
ok("两栏：回到页面上方的另一栏另起一段", columns.length === 2 && columns[0].text.startsWith("Left") && columns[1].text.startsWith("Right"));

const cjk = P.groupPdfParagraphs(P.pdfLinesFromItems([
  body("灯塔用闪光周期区分航道，", 700, 50, 500),
  body("船员出航前都要记住。", 686, 50, 200),
], toViewport, W, H), 1);
ok("中文跨行不加空格", cjk.length === 1 && cjk[0].text === "灯塔用闪光周期区分航道，船员出航前都要记住。");
ok("行连接：连字符后是小写才去掉，中文之间不加空格", P.joinLines("well-", "Known") === "well- Known" && P.joinLines("rhy-", "thm") === "rhythm" && P.joinLines("中文", "继续") === "中文继续");

const long = Array.from({ length: 80 }, (_, index) => body(`${"word ".repeat(10)}line ${index}`, 780 - index * 9, 50, 500, 7));
const capped = P.groupPdfParagraphs(P.pdfLinesFromItems(long, toViewport, W, H), 1);
ok("超长段落按上限切开，每段不超过 3500 字", capped.length > 1 && capped.every((p) => p.text.length <= P.MAX_PARAGRAPH_CHARS));

const ocrLine = P.lineFromRect("Scanned line", { x: 0.1, y: 0.2, width: 0.5, height: 0.02 });
ok("OCR 行直接用矩形", ocrLine.left === 0.1 && Math.abs(ocrLine.bottom - 0.22) < 1e-9 && ocrLine.text === "Scanned line");

console.log("\n命中与去重\n");
const hit = P.paragraphAt(paragraphs, 0.2, paragraphs[1].rects[1].y + 0.005);
ok("页面上一点落在哪个段落", hit?.id === "3:1");
ok("段落之外的点不命中", P.paragraphAt(paragraphs, 0.95, 0.95) === null);
const nested = [
  { id: "big", page: 1, text: "big", rects: [{ x: 0, y: 0, width: 1, height: 1 }] },
  { id: "small", page: 1, text: "small", rects: [{ x: 0.4, y: 0.4, width: 0.1, height: 0.1 }] },
];
ok("几个段落都包含时取范围最小的", P.paragraphAt(nested, 0.45, 0.45)?.id === "small");
ok("要翻译的原文按顺序去重", JSON.stringify(P.translatableTexts([{ paragraphs: [{ text: "a" }, { text: "b" }] }, { paragraphs: [{ text: "a" }, { text: "c" }] }])) === JSON.stringify(["a", "b", "c"]));

console.log("\n对照面板\n");
const dom = installDom({ globals: ["MouseEvent", "KeyboardEvent", "FocusEvent"] });
const docState = { status: "ready", total: 3, translated: 1, missingChars: 120, skipped: 0, auto: false, error: null, sent: 0, provider: null, usage: null };
const { PdfBilingualPane } = loadTs("src/viewers/PdfBilingualPane.tsx", {
  "../components/BilingualPanel": { bilingualStatusText: (_mode, state) => `${state.translated} / ${state.total} 段有译文` },
  "../lib/bilingual": { useBilingualState: () => docState },
});
const { createRoot } = await import("react-dom/client");
const host = dom.window.document.createElement("div");
dom.window.document.body.appendChild(host);
const root = createRoot(host);
const events = [];
const scrolled = [];
dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.dataset.paraId); };
const render = async (props = {}) => {
  await act(async () => {
    root.render(React.createElement(PdfBilingualPane, {
      path: "/paper.pdf",
      pages: [{ page: 3, paragraphs }],
      translations: new Map([[paragraphs[1].text, "灯塔用固定的闪光节奏引导船只……"]]),
      activeId: null,
      activeFromPage: false,
      pinnedId: null,
      onHover: (id) => events.push(["hover", id]),
      onPick: (id) => events.push(["pick", id]),
      ...props,
    }));
  });
};
await render();
const items = [...host.querySelectorAll(".omi-pdf-para")];
ok("每个段落一项，顺序与页面一致", items.length === 3 && items.map((node) => node.dataset.paraId).join(",") === "3:0,3:1,3:2");
ok("有译文显示译文，没有译文显示灰色原文", items[1].textContent === "灯塔用固定的闪光节奏引导船只……" && !items[1].classList.contains("is-pending")
  && items[0].textContent === "A Study of Lighthouses" && items[0].classList.contains("is-pending"));
ok("状态与提示：还有几段没有译文、怎么发送", host.textContent.includes("1 / 3 段有译文") && host.textContent.includes("还有 2 段没有译文"));
await act(async () => { items[1].dispatchEvent(new dom.window.MouseEvent("mouseover", { bubbles: true })); });
await act(async () => { items[1].click(); });
await act(async () => { items[2].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
ok("悬停与点击、回车都交给阅读器", JSON.stringify(events) === JSON.stringify([["hover", "3:1"], ["pick", "3:1"], ["pick", "3:2"]]));
await act(async () => { host.querySelector(".omi-pdf-bilingual-scroll").dispatchEvent(new dom.window.MouseEvent("mouseout", { bubbles: true, relatedTarget: dom.window.document.body })); });
ok("移出面板时取消悬停", JSON.stringify(events.at(-1)) === JSON.stringify(["hover", null]));
await render({ activeId: "3:2", activeFromPage: true, pinnedId: "3:1" });
ok("高亮来自页面时，面板滚到对应段落并标出", scrolled.at(-1) === "3:2" && host.querySelector('[data-para-id="3:2"]').classList.contains("is-active")
  && host.querySelector('[data-para-id="3:1"]').getAttribute("aria-pressed") === "true");
await render({ pages: [{ page: 4, paragraphs: [] }, { page: 5, paragraphs: [] }] });
ok("多页时按页分组；没有文字的页说明原因", host.querySelectorAll("h4").length === 2 && host.textContent.includes("这一页没有可翻译的文字"));

await act(async () => { root.unmount(); });
finish();
