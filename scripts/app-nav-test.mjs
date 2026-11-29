// 标题栏的四个页面标签（src/components/AppNav.tsx）与整页外层。
//
// 知识库、我的笔记、复习是同一个窗口里的整页，不是弹窗：标签标出当前页，
// 内容按标签的左右顺序滑入。这里测标签组件本身，以及三个页面不再带弹窗语义。

import React, { act } from "react";
import { createChecks, installDom, loadTs, readSource } from "./lib/harness.mjs";

const dom = installDom({ globals: ["Element", "Event", "MouseEvent"] });
const { createRoot } = await import("react-dom/client");
const { ok, finish } = createChecks();
const { AppNav, APP_VIEWS, viewDirection } = loadTs("src/components/AppNav.tsx", {}, { compilerOptions: { isolatedModules: true } });

console.log("\n页面标签\n");

const host = dom.window.document.createElement("div");
dom.window.document.body.append(host);
const root = createRoot(host);
const selected = [];
const render = (view, reviewCount = 0) => act(async () => {
  root.render(React.createElement(AppNav, { view, reviewCount, onSelect: (next) => selected.push(next) }));
});
const items = () => [...host.querySelectorAll(".app-nav-item")];
const current = () => items().filter((item) => item.getAttribute("aria-current") === "page").map((item) => item.textContent);

await render("files");
ok("四个标签按固定顺序排列", JSON.stringify(items().map((item) => item.textContent)) === JSON.stringify(["文件", "知识库", "我的笔记", "复习"]));
ok("只有当前页带 aria-current", JSON.stringify(current()) === JSON.stringify(["文件"]));
await render("notes", 12);
ok("切换后当前页随之变化", JSON.stringify(current()) === JSON.stringify(["我的笔记"]) && items()[2].classList.contains("is-active"));
ok("复习标签显示今天的张数", host.querySelector(".app-nav-count")?.textContent === "12" && host.querySelector(".app-nav-count")?.getAttribute("aria-label") === "今天 12 张");
await render("notes", 0);
ok("没有要复习的卡片时不显示张数", !host.querySelector(".app-nav-count"));
for (const item of items()) await act(async () => { item.click(); });
ok("点标签把对应页面交给 App", JSON.stringify(selected) === JSON.stringify(APP_VIEWS));

ok("往右边的标签切：内容从右边滑入", viewDirection("files", "review") === "forward" && viewDirection("knowledge", "notes") === "forward");
ok("往左边的标签切：内容从左边滑入", viewDirection("review", "files") === "back" && viewDirection("notes", "knowledge") === "back");

await act(async () => { root.unmount(); });

// ── 三个页面不再是弹窗 ──
for (const [file, label] of [["ThoughtCards", "我的笔记"], ["ReviewSession", "今日复习"], ["KnowledgeManager", "本地知识库"]]) {
  const source = readSource(`src/components/${file}.tsx`);
  ok(`${label}：整页语义，没有弹窗语义和关闭按钮`, source.includes(`role="region" aria-label="${label}"`) && !/role="dialog"|aria-modal/.test(source) && !/-close"/.test(source));
}

// ── App：一个内容区里换页，文件页不卸载 ──
const app = readSource("src/App.tsx");
const css = readSource("src/workspace.css");
ok("三个页面渲染在内容区里的同一个整页容器中", /<div className="app-page" key=\{view\} data-view=\{view\} data-dir=\{navigation\.dir\}>/.test(app)
  && /view === "knowledge" && <KnowledgeManager/.test(app) && /view === "notes" && <ThoughtCards/.test(app) && /view === "review" && <ReviewSession/.test(app));
ok("整页显示时文件页只隐藏，不卸载", /\$\{view !== "files" \? " has-page" : ""\}/.test(app) && /\.body\.has-page > :not\(\.app-page\) \{ visibility: hidden; \}/.test(css));
ok("离开笔记页前先问页面（草稿与保存中）", /leaveRef=\{notesLeaveRef\}/.test(app) && /const showFiles = useCallback\(async \(\) => \{\s*if \(!await leaveNotes\(\)\) return false;/.test(app));
ok("「文件」在别的页面上只切回文件页，不关文档", /else if \(current !== "files"\) void showFiles\(\);\s*else void goHome\(\);/.test(app));
ok("⌘1–⌘4 切换四个页面", /\{ "1": "files", "2": "notes", "3": "knowledge", "4": "review" \}/.test(app));
ok("切换动效只在允许动态效果时启用", /@media \(prefers-reduced-motion: no-preference\) \{\s*\.app-page \{ animation: app-page-in/.test(css));

finish();
