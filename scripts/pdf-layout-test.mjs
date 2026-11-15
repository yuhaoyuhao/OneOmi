// PDF 布局契约检查。
//
// 抓的是「DOM 断言看不见、但一改就坏」的那类回归：
//   · 侧栏展开时正文被挤成窄栏（.omi-pdf-main 没撑满剩余宽度）；
//   · sticky 工具条透明，页面从按钮底下穿过去；
//   · 跳页后页顶藏到工具条后面（没有 scroll-margin）。
//
// 这些是 CSS 规则，jsdom 算不出布局，只能把规则本身钉住。
// 凡是「修一次就再没复发」的坑，都该在这里留一条断言。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

/** 取某个选择器的规则块正文（只认精确选择器行，避免匹配到后缀变体）。 */
function rule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^\\s*${escaped}\\s*\\{([\\s\\S]*?)\\}`, "m").exec(css);
  return match ? match[1] : null;
}

const css = readFileSync(join(ROOT, "src/viewers/pdf.css"), "utf8");
const viewer = readFileSync(join(ROOT, "src/viewers/PdfViewer.tsx"), "utf8");

console.log("\nPDF 布局契约\n");

const main = rule(css, ".omi-pdf-main");
ok("正文列撑满侧栏之外的剩余宽度",
  Boolean(main) && main.includes("flex: 1 1 auto") && main.includes("min-width: 0"),
  main ?? "找不到 .omi-pdf-main 规则");
ok("正文列不按内容宽度收缩（宽度塌陷的根因）",
  Boolean(main) && !/flex:\s*0\s+1\s+auto/.test(main),
  main ?? "找不到 .omi-pdf-main 规则");

const nav = rule(css, ".omi-pdf-nav");
ok("工具条不透明：页面不会从按钮底下穿过去",
  Boolean(nav) && /background:\s*var\(--bg\)/.test(nav),
  nav ?? "找不到 .omi-pdf-nav 规则");

const slot = rule(css, ".omi-pdf-page-slot");
ok("页顶留出工具条高度（跳页不会藏到工具条后面）",
  Boolean(slot) && slot.includes("scroll-margin-top"),
  slot ?? "找不到 .omi-pdf-page-slot 规则");

ok("双页连续有独立排版规则", css.includes('[data-layout="scroll-double"]'));

// 🔴 配对规则只留一份：CSS 不再自己按页码奇偶猜左右列，
//    否则 JS 与 CSS 各写一套，改一边另一边就错位。
ok("CSS 不再自行判断双页左右列",
  !css.includes("nth-child(2n)"),
  "还有 nth-child(2n) 之类的页序猜测");
ok("左右列由 JS 标注 data-col 决定",
  viewer.includes("dataset.col") && viewer.includes("spreadColumn"));

// 连续布局的分支必须走同一个判断函数：漏一处就会让新布局退回单页行为。
// 允许按钮高亮里出现字面量（那是 UI 状态），但逻辑分支不许再各写各的。
const withoutHelper = viewer.replace(/const isContinuousLayout[\s\S]*?;\n/, "");
const literalScrollLines = withoutHelper.split("\n").filter((line) => line.includes('layout === "scroll"'));
ok("连续布局判断只有一处（没有残留的 layout === \"scroll\" 逻辑分支）",
  literalScrollLines.every((line) => line.includes("className")),
  literalScrollLines.filter((line) => !line.includes("className")).join(" | "));
ok("新增布局会走统一的连续布局判断",
  viewer.includes("isContinuousLayout(layout)"));

ok("页的 fit 比例只有一处实现",
  (viewer.match(/pageFitScale\(/g) ?? []).length === 3,
  `pageFitScale 出现 ${(viewer.match(/pageFitScale\(/g) ?? []).length} 次（定义 1 + 调用 2）`);

// 阅读时点哪都是翻页/选字，不能一碰就弹灯箱；放大必须是显式按钮。
ok("单击页面不再直接打开整页灯箱",
  !viewer.includes("onClick={openPageShot}"),
  "页面容器仍然绑定了 openPageShot");
ok("整页预览是显式、可键盘到达的按钮",
  viewer.includes("整页预览") && viewer.includes("openPageShot(visiblePage || page)"));
ok("缩放区分适宽、整页与实际大小",
  viewer.includes("适宽") && viewer.includes("整页") && viewer.includes("实际")
  && viewer.includes("fitMode") && viewer.includes("actualPercent"));
ok("缩放百分比按实际倍率显示，而不是相对适宽的倍率",
  viewer.includes("fitMetrics?.width") && viewer.includes("aria-valuetext"),
  "缩放读数仍然把适宽当成 100%");

if (fail > 0) { console.error(`\n${pass} 通过 · ${fail} 失败`); process.exitCode = 1; }
else console.log(`\n${pass} 通过 · 0 失败`);
