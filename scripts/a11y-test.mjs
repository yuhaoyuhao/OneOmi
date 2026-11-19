// 2.0 H13 无障碍：按钮有名字、输入框有标签、能点的元素键盘也能触发、
// 三套主题的文字对比度不低于 4.5:1、系统「减少动态效果」时关掉动画与平滑滚动。

import fs from "node:fs";
import { createChecks, loadTs } from "./lib/harness.mjs";
import { contrast, scanSource, scanTree, themeTokens } from "./lib/a11yScan.mjs";

const { ok, finish } = createChecks();
console.log("\n无障碍\n");

// ── 扫描规则本身 ──
{
  const issues = (source) => scanSource("sample.tsx", source).map((issue) => issue.kind);
  ok("只有 × 的按钮报出", issues(`const a = <button onClick={close}>×</button>;`).join() === "button-name");
  ok("只有图标的按钮报出", issues(`const a = <button onClick={go}><Icon name="x" /></button>;`).join() === "button-name");
  ok("有 aria-label 的符号按钮不报", issues(`const a = <button aria-label="关闭" onClick={close}>×</button>;`).length === 0);
  ok("有文字或表达式的按钮不报", issues(`const a = <><button>保存</button><button>{label}</button></>;`).length === 0);
  ok("没有标签的输入框报出", issues(`const a = <input value={v} placeholder="搜索" />;`).join() === "field-label");
  ok("包在 label 里、有 aria-label 或 id 的输入框不报", issues(`const a = <><label>名字<input /></label><input aria-label="x" /><input id="y" /><input type="hidden" /></>;`).length === 0);
  ok("只有 onClick 的 div 报出", issues(`const a = <div onClick={go}>行</div>;`).join() === "click-only");
  ok("有角色与 tabIndex、或有键盘处理的 div 不报", issues(`const a = <><div role="button" tabIndex={0} onClick={go}>行</div><div onClick={go} onKeyDown={key}>行</div></>;`).length === 0);
  ok("遮罩与只阻止冒泡的弹窗本体不报", issues(`const a = <div role="presentation" onClick={close}><div onClick={(e) => e.stopPropagation()}>x</div></div>;`).length === 0);
}

// ── 全部组件 ──
{
  // 例外必须写明原因；条目不再命中时测试失败，提醒删掉过期的例外。
  const ALLOWED = [
    { file: "src/components/TextEditor.tsx", detail: /editor-preview/, reason: "点预览里的图片放大是鼠标快捷方式；图片已在正文中原样显示，链接由全局守卫处理" },
    { file: "src/viewers/DocViewer.tsx", detail: /^<div> 有 onClick/, reason: "点正文图片放大是鼠标快捷方式；图片已在正文中原样显示" },
  ];
  const all = scanTree("src");
  const allowed = (issue) => ALLOWED.find((entry) => entry.file === issue.file && entry.detail.test(issue.detail));
  const problems = all.filter((issue) => !allowed(issue));
  ok("所有按钮都有名字", !problems.some((issue) => issue.kind === "button-name"), problems.filter((issue) => issue.kind === "button-name").map((issue) => `${issue.file}:${issue.line} ${issue.detail}`).join("\n"));
  ok("所有输入框都有标签", !problems.some((issue) => issue.kind === "field-label"), problems.filter((issue) => issue.kind === "field-label").map((issue) => `${issue.file}:${issue.line} ${issue.detail}`).join("\n"));
  ok("能点的元素键盘也能触发", !problems.some((issue) => issue.kind === "click-only"), problems.filter((issue) => issue.kind === "click-only").map((issue) => `${issue.file}:${issue.line} ${issue.detail}`).join("\n"));
  const stale = ALLOWED.filter((entry) => !all.some((issue) => issue.file === entry.file && entry.detail.test(issue.detail)));
  ok("例外清单没有过期条目", stale.length === 0, stale.map((entry) => entry.file).join(", "));
  ok("例外都写明原因", ALLOWED.every((entry) => entry.reason.length > 8));
}

// ── 对比度 ──
{
  const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const themes = themeTokens(css);
  const TEXT = ["text", "text-dim", "text-faint", "accent", "danger", "warn"];
  const SURFACES = ["bg", "bg-sunken", "bg-raised"];
  for (const [theme, tokens] of Object.entries(themes)) {
    const failures = [];
    for (const fg of TEXT) {
      for (const bg of SURFACES) {
        const ratio = contrast(tokens[fg], tokens[bg]);
        if (!(ratio >= 4.5)) failures.push(`${fg} on ${bg} = ${ratio.toFixed(2)}`);
      }
    }
    ok(`${theme}：文字色在三种底色上都不低于 4.5:1`, failures.length === 0, failures.join("; "));
    const onAccent = contrast(tokens["on-accent"], tokens.accent);
    ok(`${theme}：主按钮文字不低于 4.5:1`, onAccent >= 4.5, onAccent.toFixed(2));
  }
}

// ── 减少动态效果 ──
{
  const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  ok("样式在减少动态效果时关掉动画与过渡", css.includes("@media (prefers-reduced-motion: reduce)") && /animation-duration:\s*0\.01ms !important/.test(block) && /transition-duration:\s*0\.01ms !important/.test(block));
  const smooth = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      // motion.ts 是 scrollMotion() 本身，注释里提到了这种写法。
      else if (/\.(ts|tsx)$/.test(entry.name) && full !== "src/lib/motion.ts" && /behavior:\s*["']smooth["']/.test(fs.readFileSync(full, "utf8"))) smooth.push(full);
    }
  };
  walk("src");
  ok("JS 平滑滚动都经过 scrollMotion()", smooth.length === 0, smooth.join(", "));

  const media = { matches: false };
  globalThis.window = { matchMedia: () => media };
  const motion = loadTs("src/lib/motion.ts");
  ok("默认平滑滚动", motion.scrollMotion() === "smooth");
  media.matches = true;
  ok("减少动态效果时直接跳到位置", motion.scrollMotion() === "auto" && motion.prefersReducedMotion() === true);
  globalThis.window = { matchMedia: () => { throw new Error("不支持"); } };
  ok("matchMedia 出错时按默认处理", motion.scrollMotion() === "smooth");
  delete globalThis.window;
}

finish();
