// Markdown 的公式、脚注与 Mermaid（2.0 G2）：语法识别、清洗后保留、shadow root 绘制、正文文字不变。
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const dom = installDom();
const extensions = loadTs("src/lib/markdownExtensions.ts");
const { sanitizeMarkdownHtml } = loadTs("src/lib/markdownSanitize.ts");
const enhance = loadTs("src/lib/markdownEnhance.ts", { "./markdownExtensions": extensions });
const { markdownToHtml, texOfMathSource } = extensions;

const mount = (markdown) => {
  const root = dom.window.document.createElement("div");
  root.innerHTML = sanitizeMarkdownHtml(markdownToHtml(markdown));
  dom.window.document.body.appendChild(root);
  return root;
};

console.log("\n语法\n");
const inline = mount("质能方程 $E=mc^2$ 与 \\(a_1+b_1\\)。价格从 $5 涨到 $10。代码 `$x$` 不算。");
const hosts = [...inline.querySelectorAll("[data-omi-math]")];
ok("行内公式：$…$ 与 \\(…\\) 生成宿主，源码原样保留", hosts.length === 2 && hosts[0].textContent === "$E=mc^2$" && hosts[1].textContent === "\\(a_1+b_1\\)");
ok("金额「$5 涨到 $10」不当成公式", inline.textContent.includes("价格从 $5 涨到 $10"));
ok("代码里的 $ 不当成公式", inline.querySelector("code")?.textContent === "$x$");
ok("下标里的下划线不再被当成强调", !inline.querySelector("em"));
const block = mount("前文\n\n$$\n\\int_0^1 x\\,dx\n$$\n\n后文");
const display = block.querySelector("[data-omi-math=display]");
ok("块级公式生成 div 宿主", display?.tagName === "DIV" && display.textContent.startsWith("$$") && texOfMathSource(display.textContent).tex === "\\int_0^1 x\\,dx" && texOfMathSource(display.textContent).display);
const notes = mount("第一处[^b]，第二处[^a]，再提第一处[^b]，未定义[^x]。\n\n[^a]: 注释 A，带 **粗体**。\n[^b]: 注释 B\n  第二行。");
const refs = [...notes.querySelectorAll("sup.omi-fn-ref a")];
ok("脚注按第一次引用编号，重复引用用同一编号", refs.map((item) => item.textContent).join(",") === "1,2,1");
ok("未定义的脚注保留原文", notes.textContent.includes("未定义[^x]"));
const items = [...notes.querySelectorAll(".omi-footnotes li")];
ok("脚注区按编号列出定义，支持行内格式与续行", items.length === 2 && items[0].id === "omi-fn-1" && items[0].textContent.includes("注释 B") && items[0].querySelector("br") !== null && items[0].textContent.includes("第二行") && items[1].querySelector("strong")?.textContent === "粗体");
ok("脚注回链指向第一次引用", items[0].querySelector("a.omi-fn-back")?.getAttribute("href") === "#omi-fnref-1" && notes.querySelector("#omi-fnref-1") === refs[0]);
ok("定义行不留在正文里", !notes.textContent.includes("[^a]:"));
const chart = mount("```mermaid\ngraph TD; A-->B\n```\n\n```js\nconst a = 1;\n```");
ok("mermaid 代码块包进宿主，源码保留", chart.querySelector("[data-omi-mermaid] code.language-mermaid")?.textContent === "graph TD; A-->B\n" || chart.querySelector("[data-omi-mermaid] code")?.textContent.startsWith("graph TD; A-->B"));
ok("其他语言的代码块不变", chart.querySelector("code.language-js")?.textContent.startsWith("const a = 1;") && !chart.querySelector("code.language-js").closest("[data-omi-mermaid]"));
ok("连续解析互不影响：脚注编号每次从 1 开始", mount("x[^n]\n\n[^n]: y").querySelector("sup a")?.textContent === "1");

console.log("\n绘制\n");
const textBefore = block.textContent + inline.textContent;
const result = await enhance.enhanceMarkdown(inline, { dark: false });
await enhance.enhanceMarkdown(block, { dark: false });
ok("KaTeX 输出 MathML 到 shadow root", result.math === 2 && inline.querySelector("[data-omi-math]").shadowRoot?.querySelector("math") !== null);
ok("块级公式用 display 模式", block.querySelector("[data-omi-math]").shadowRoot?.querySelector("math")?.getAttribute("display") === "block");
ok("绘制后正文文字不变（标注偏移不受影响）", block.textContent + inline.textContent === textBefore);
const again = await enhance.enhanceMarkdown(inline, { dark: false });
ok("重复调用不重复绘制", again.math === 0 && again.failed === 0);
const broken = mount("坏公式 $\\frac{1$ 结束");
await enhance.enhanceMarkdown(broken, { dark: false });
ok("语法错误的公式显示错误样式，不抛异常", Boolean(broken.querySelector("[data-omi-math]")?.shadowRoot?.querySelector(".katex-error")));

let renders = 0;
const configs = [];
const fakeMermaid = {
  initialize: (config) => configs.push(config),
  render: async (_id, source) => {
    renders += 1;
    if (source.includes("bad")) throw new Error("Parse error on line 1");
    return { svg: `<svg data-source="${source.length}"><text>图</text></svg>` };
  },
};
const charts = mount("```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\nbad\n```");
const chartText = charts.textContent;
const drawn = await enhance.enhanceMarkdown(charts, { dark: false, loadMermaid: async () => fakeMermaid });
const chartHosts = [...charts.querySelectorAll("[data-omi-mermaid]")];
ok("Mermaid 以 strict 安全级别初始化", configs[0]?.securityLevel === "strict" && configs[0]?.theme === "default");
ok("相同源码只渲染一次，结果放进 shadow root", drawn.diagrams === 2 && renders === 2 && chartHosts[1].shadowRoot?.querySelector("svg") !== null);
ok("渲染失败时标出原因并保留源码", drawn.failed === 1 && chartHosts[2].dataset.omiMermaidError?.includes("Parse error") && !chartHosts[2].shadowRoot);
ok("图的文字不进入正文", charts.textContent === chartText);
await enhance.enhanceMarkdown(charts, { dark: true, loadMermaid: async () => fakeMermaid });
ok("切到深色后按深色主题重画", configs.at(-1)?.theme === "dark" && chartHosts[0].dataset.omiMermaidTheme === "dark");
const noLoader = mount("```mermaid\ngraph LR; X-->Y\n```");
await enhance.enhanceMarkdown(noLoader, { dark: false, loadMermaid: async () => { throw new Error("chunk failed"); } });
ok("组件加载失败时说明原因", noLoader.querySelector("[data-omi-mermaid]").dataset.omiMermaidError === "图表组件加载失败");

console.log("\n脚注跳转\n");
let scrolled = null;
dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled = this; };
ok("点脚注编号滚到脚注", enhance.followFootnoteLink(notes, refs[1]) && scrolled?.id === "omi-fn-2" && scrolled.classList.contains("omi-footnote-flash"));
ok("点回链滚回正文", enhance.followFootnoteLink(notes, items[0].querySelector("a.omi-fn-back")) && scrolled?.id === "omi-fnref-1");
ok("普通链接不处理", !enhance.followFootnoteLink(notes, notes.querySelector("strong")));

finish();
