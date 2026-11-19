// Markdown 的公式、脚注与 Mermaid（2.0 G2）。
//
// 阅读器和知识库提取共用 markdownToHtml，两边的 textContent 必须一致：
// 标注、证据和导图都按 textContent 的字符偏移定位。
//
// 公式与 Mermaid 只在 HTML 里留一个宿主元素，元素的文字就是源码
// （`$x^2$`、```mermaid 代码块）。阅读器挂载后在宿主的 shadow root 里
// 画出公式或图，源码留在 light DOM 但不显示。这样 textContent 不变，
// 选区复制出来的是源码。
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char] ?? char);
}

const FOOTNOTE_LABEL = /^[^\]\s^]{1,64}$/;

interface FootnoteState {
  /** 词法阶段记下的定义标签；渲染引用时据此判断引用是否有效。 */
  labels: Set<string>;
  /** 渲染后的定义正文。 */
  bodies: Map<string, string>;
  /** 按第一次引用的顺序编号。 */
  order: string[];
}

function createMarkdown(): { parse: (text: string) => string } {
  let footnotes: FootnoteState = { labels: new Set(), bodies: new Map(), order: [] };

  const mathBlock: TokenizerAndRendererExtension = {
    name: "omiMathBlock",
    level: "block",
    start: (src) => src.match(/^ {0,3}(?:\$\$|\\\[)/m)?.index,
    tokenizer(src) {
      const match = /^ {0,3}(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])[ \t]*(?:\n|$)/.exec(src);
      if (!match) return undefined;
      return { type: "omiMathBlock", raw: match[0], text: match[1] };
    },
    renderer: (token) => `<div class="omi-math is-display" data-omi-math="display">${escapeHtml(String(token.text))}</div>\n`,
  };

  const mathInline: TokenizerAndRendererExtension = {
    name: "omiMathInline",
    level: "inline",
    start(src) {
      const dollar = src.indexOf("$");
      const paren = src.indexOf("\\(");
      const candidates = [dollar, paren].filter((index) => index >= 0);
      return candidates.length ? Math.min(...candidates) : undefined;
    },
    tokenizer(src) {
      // Pandoc 的规则：开头的 $ 后面不是空白，结尾的 $ 前面不是空白、后面不是数字。
      // 「$5 和 $10」因此不会被当成公式。公式里不允许反引号，行内代码优先。
      const match = /^\$\$(?!\s)([^\n`]+?)(?<!\s)\$\$/.exec(src)
        ?? /^\$(?![\s$])((?:\\.|[^\\$\n`])+?)(?<![\s\\])\$(?!\d)/.exec(src)
        ?? /^\\\(([^\n]+?)\\\)/.exec(src);
      if (!match) return undefined;
      const display = match[0].startsWith("$$");
      return { type: "omiMathInline", raw: match[0], text: match[0], display };
    },
    renderer: (token) => `<span class="omi-math${token.display ? " is-display" : ""}" data-omi-math="${token.display ? "display" : "inline"}">${escapeHtml(String(token.text))}</span>`,
  };

  const footnoteDefinition: TokenizerAndRendererExtension = {
    name: "omiFootnoteDefinition",
    level: "block",
    start: (src) => src.match(/^ {0,3}\[\^/m)?.index,
    tokenizer(src) {
      const match = /^ {0,3}\[\^([^\]\n]+)\]:[ \t]*([^\n]*(?:\n(?: {2,}|\t)[^\n]*)*)(?:\n|$)/.exec(src);
      if (!match || !FOOTNOTE_LABEL.test(match[1])) return undefined;
      const body = match[2].replace(/\n(?: {2,}|\t)/g, "\n").trim();
      footnotes.labels.add(match[1]);
      return { type: "omiFootnoteDefinition", raw: match[0], label: match[1], tokens: this.lexer.inlineTokens(body) };
    },
    renderer(token) {
      const label = String(token.label);
      if (!footnotes.bodies.has(label)) footnotes.bodies.set(label, this.parser.parseInline(token.tokens ?? []));
      return "";
    },
  };

  const footnoteReference: TokenizerAndRendererExtension = {
    name: "omiFootnoteReference",
    level: "inline",
    start: (src) => {
      const index = src.indexOf("[^");
      return index >= 0 ? index : undefined;
    },
    tokenizer(src) {
      const match = /^\[\^([^\]\s^]{1,64})\](?!:)/.exec(src);
      if (!match) return undefined;
      return { type: "omiFootnoteReference", raw: match[0], label: match[1] };
    },
    renderer(token) {
      const label = String(token.label);
      if (!footnotes.labels.has(label)) return escapeHtml(String(token.raw));
      let index = footnotes.order.indexOf(label);
      const first = index < 0;
      if (first) {
        footnotes.order.push(label);
        index = footnotes.order.length - 1;
      }
      const number = index + 1;
      const id = first ? ` id="omi-fnref-${number}"` : "";
      return `<sup class="omi-fn-ref"><a href="#omi-fn-${number}"${id} data-omi-footnote="${number}">${number}</a></sup>`;
    },
  };

  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    extensions: [mathBlock, footnoteDefinition, mathInline, footnoteReference],
    renderer: {
      code(token: Tokens.Code) {
        if ((token.lang ?? "").trim().toLowerCase() !== "mermaid") return false;
        return `<div class="omi-mermaid" data-omi-mermaid="1"><pre><code class="language-mermaid">${escapeHtml(token.text)}</code></pre></div>\n`;
      },
    },
    hooks: {
      preprocess(markdown) {
        footnotes = { labels: new Set(), bodies: new Map(), order: [] };
        return markdown;
      },
      postprocess(html) {
        if (footnotes.order.length === 0) return html;
        const items = footnotes.order.map((label, index) => {
          const number = index + 1;
          const body = footnotes.bodies.get(label) ?? "";
          return `<li id="omi-fn-${number}">${body} <a href="#omi-fnref-${number}" class="omi-fn-back" data-omi-footnote-back="${number}" aria-label="回到正文">↩</a></li>`;
        });
        return `${html}<section class="omi-footnotes" aria-label="脚注"><ol>${items.join("")}</ol></section>`;
      },
    },
  });
  return { parse: (text) => instance.parse(text, { async: false }) as string };
}

let shared: { parse: (text: string) => string } | null = null;

/** 把 Markdown 转成未清洗的 HTML。调用方必须再经过 sanitizeMarkdownHtml。 */
export function markdownToHtml(text: string): string {
  shared ??= createMarkdown();
  return shared.parse(text);
}

/** 取出公式宿主里的 TeX：去掉 `$$`、`$`、`\[`、`\(` 定界符。 */
export function texOfMathSource(source: string): { tex: string; display: boolean } {
  const trimmed = source.trim();
  for (const [open, close, display] of [["$$", "$$", true], ["\\[", "\\]", true], ["\\(", "\\)", false], ["$", "$", false]] as const) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close) && trimmed.length >= open.length + close.length) {
      return { tex: trimmed.slice(open.length, trimmed.length - close.length).trim(), display };
    }
  }
  return { tex: trimmed, display: false };
}
