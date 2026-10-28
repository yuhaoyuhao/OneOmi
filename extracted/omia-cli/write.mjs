#!/usr/bin/env node
// omia write —— 出口。AI 干完活把结果写成人能打开的文件。
//
// 这是 `see → 我干活 → ??? → open` 里缺的那一环。补上之后整条链闭合：
//   omia see 报告.docx        我读到全文
//   [我翻译/改写/总结]
//   omia write 报告-en.pdf    写回去
//   omia open 报告-en.pdf     弹给人看
//
//   omia write out.md   --stdin           # 长内容一律走 stdin
//   omia write out.pdf  --md "# 标题"      # 短内容可以直接给
//   omia write out.html --html "<h1>x</h1>"
//
// 🔴 长内容必须用 --stdin：翻译一份文档动辄几万字，命令行参数放不下
//    （ARG_MAX 撑不住，且 shell 转义容易出错）。
//
// 出什么格式看扩展名：
//   .md .txt      直接写
//   .html         直接写（给的是 md 就先转成 html）
//   .pdf          headless Chrome 打印 —— 用真浏览器排版，CSS/中文/分页都保真

import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { startServer } from "./server.mjs";
import { launch } from "./chrome.mjs";

export const WRITABLE = ["md", "txt", "html", "pdf"];

function fail(code, msg) { const e = new Error(msg); e.code = code; return e; }

export function parseArgs(argv) {
  const o = { out: "", src: null, kind: null, title: null, landscape: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--stdin") { o.kind = o.kind ?? "stdin"; continue; }
    if (a === "--landscape") { o.landscape = true; continue; }
    if (a === "--title") { o.title = argv[++i]; continue; }
    if (a === "--md" || a === "--html" || a === "--text") {
      o.kind = a.slice(2);
      o.src = argv[++i];
      if (o.src === undefined) throw fail(1, `${a} 后面要跟内容`);
      continue;
    }
    if (a.startsWith("--")) throw fail(1, `不认识的参数 ${a}`);
    if (o.out) throw fail(1, `只能给一个输出文件，已经有 ${o.out} 又来了 ${a}`);
    o.out = a;
  }
  if (!o.out) throw fail(1, "用法: omia write <out-file> [--stdin | --md <文本> | --html <文本> | --text <文本>]");
  const ext = extname(o.out).slice(1).toLowerCase();
  if (!WRITABLE.includes(ext)) {
    throw fail(1, `写不了 .${ext}，目前能写: ${WRITABLE.join(", ")}`);
  }
  return { ...o, ext };
}

const readStdin = () => new Promise((res) => {
  let s = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (s += d));
  process.stdin.on("end", () => res(s));
});

/** md → html。够用就行：标题/粗斜体/代码/列表/链接/段落。 */
export function mdToHtml(md) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  const out = [];
  let inCode = false, listType = null;
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };

  for (const raw of md.split("\n")) {
    if (raw.trim().startsWith("```")) {
      closeList();
      out.push(inCode ? "</code></pre>" : "<pre><code>");
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(esc(raw)); continue; }

    const h = raw.match(/^(#{1,6})\s+(.*)$/);
    if (h) { closeList(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    const ul = raw.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) {
      if (listType !== "ul") { closeList(); out.push("<ul>"); listType = "ul"; }
      out.push(`<li>${inline(ul[1])}</li>`); continue;
    }
    const ol = raw.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) {
      if (listType !== "ol") { closeList(); out.push("<ol>"); listType = "ol"; }
      out.push(`<li>${inline(ol[1])}</li>`); continue;
    }
    if (!raw.trim()) { closeList(); continue; }
    closeList();
    out.push(`<p>${inline(raw)}</p>`);
  }
  closeList();
  if (inCode) out.push("</code></pre>");
  return out.join("\n");
}

/** 套一层排版壳 —— 出口是给人看的，裸 HTML 打出来的 PDF 很难看。 */
export function wrapHtml(body, title = "") {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${title}</title><style>
  @page { size: A4; }
  body { font: 15px/1.9 -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
         color: #2b2b2b; max-width: 46em; margin: 0 auto; }
  h1,h2,h3,h4 { line-height: 1.4; margin: 1.6em 0 .6em; }
  h1 { font-size: 1.9em; border-bottom: 1px solid #e6e5e0; padding-bottom: .3em; }
  h2 { font-size: 1.45em; } h3 { font-size: 1.2em; }
  p { margin: .85em 0; } li { margin: .3em 0; }
  code { background: #f3f2ee; padding: .12em .4em; border-radius: 4px; font-size: .9em; }
  pre { background: #f3f2ee; padding: 1em 1.2em; border-radius: 8px; overflow-x: auto; }
  pre code { background: none; padding: 0; }
  a { color: #4a8f2c; }
  /* 标题不要孤零零留在页底 */
  h1,h2,h3 { break-after: avoid; }
</style></head><body>
${body}
</body></html>`;
}

async function htmlToPdf(html, { landscape }) {
  // 走本地 HTTP 而不是 data: URL —— data URL 有长度上限，长文档会截断
  const srv = await startServer(null, { inlineHtml: html });
  let s = null;
  try {
    s = await launch(`http://127.0.0.1:${srv.port}/__inline.html`);
    await new Promise((r) => setTimeout(r, 250));  // 等字体落定
    return await s.printPDF({ landscape });
  } finally {
    if (s) await s.close();
    await srv.close();
  }
}

export async function write(opts, content) {
  const abs = resolve(opts.out);
  mkdirSync(dirname(abs), { recursive: true });

  const asHtml = () => {
    const body = opts.kind === "html" ? content
      : opts.kind === "text" ? `<pre>${content.replace(/</g, "&lt;")}</pre>`
      : mdToHtml(content);
    return opts.kind === "html" && /<html[\s>]/i.test(content)
      ? content                                   // 已经是完整文档就别再套壳
      : wrapHtml(body, opts.title ?? "");
  };

  if (opts.ext === "md" || opts.ext === "txt") {
    writeFileSync(abs, content, "utf8");
  } else if (opts.ext === "html") {
    writeFileSync(abs, asHtml(), "utf8");
  } else if (opts.ext === "pdf") {
    writeFileSync(abs, await htmlToPdf(asHtml(), { landscape: opts.landscape }));
  }
  return abs;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const content = opts.kind === "stdin" || opts.kind === null
    ? await readStdin()
    : opts.src;
  if (!content || !content.trim()) {
    throw fail(1, "没有内容可写。长内容用 --stdin，短的用 --md/--html/--text。");
  }
  // stdin 进来的默认按 markdown 解释 —— AI 产出最常见的就是 md
  if (opts.kind === "stdin" || opts.kind === null) opts.kind = "md";

  const abs = await write(opts, content);
  const { statSync } = await import("node:fs");
  process.stdout.write(JSON.stringify({
    written: abs,
    format: opts.ext,
    bytes: statSync(abs).size,
    next: `omia open ${abs}`,
  }, null, 2) + "\n");
}

if (process.argv[1] && process.argv[1].endsWith("write.mjs")) {
  main().catch((e) => {
    process.stderr.write(`omia write: ${e.message}\n`);
    process.exit(typeof e.code === "number" ? e.code : 1);
  });
}
