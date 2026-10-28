// Markdown 图片路径解析自检 —— 纯逻辑，不依赖 Tauri。
//
// 🔴 覆盖最容易回归的那条：相对路径以 **Markdown 文件所在目录** 为基准。
//    这个坑读代码看不出来 —— marked.parse 单独跑是对的，
//    `<img src="photo.png">` 看着也没问题。问题出在它被塞进
//    `tauri://localhost` 之后：浏览器按虚拟根目录解析，用户看到裂图。
//    所以断言必须盯「最终输出的 img src」，而不是盯中间产物。
//
// 🔴 这里断言的是**真实的 src/lib/markdown.ts**（transpile 后加载，
//    只把 api.readImage 换成替身）。早先这个文件把 isExternal /
//    resolveAgainst / isSvg 在测试里又抄了一遍，于是源码改坏它不报、
//    改注释它误报 —— 那版断言等于没测。现在断言全部落在
//    renderMarkdown 的返回值上：最终 HTML 里的 img src、以及后端
//    实际被请求的绝对路径。

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { marked } from "marked";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// dompurify 在 import 时就抓取全局 window，所以先把 jsdom 装上去。
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://oneomi.test/" });
for (const key of ["window", "document", "navigator", "Node", "Element", "DocumentFragment", "DOMParser", "HTMLTemplateElement", "NodeFilter", "NamedNodeMap", "HTMLFormElement", "FormData", "trustedTypes"]) {
  if (dom.window[key] !== undefined) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
const DOMPurify = createRequire(import.meta.url)("dompurify");
// 独立实例，只给下面的纯 sanitize 用例用，与 renderMarkdown 走的
// 全局实例（含远程图片拦截 hook）互不干扰。
const purify = DOMPurify(new JSDOM("").window);

let pass = 0, fail = 0;
const ok = (n, c, d = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n} ${d}`); } };

/* ── 真实实现：src/lib/markdown.ts，只 mock 掉 api.readImage ── */
const readImageCalls = [];
const missingPaths = new Set();
let delayedImageReads = false;
let activeImageReads = 0;
let maxActiveImageReads = 0;
const fakeApi = {
  readImage: async (path) => {
    readImageCalls.push(path);
    if (missingPaths.has(path)) throw new Error(`模拟文件不存在：${path}`);
    if (delayedImageReads) {
      activeImageReads += 1;
      maxActiveImageReads = Math.max(maxActiveImageReads, activeImageReads);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeImageReads -= 1;
    }
    return {
      path,
      // 把被请求的路径编进 data URI：这样断言既能证明「换了 data URI」，
      // 也能证明「换的是**这个**绝对路径对应的字节」。
      dataUri: `data:image/png;base64,${Buffer.from(`oneomi:${path}`, "utf8").toString("base64")}`,
      width: 800,
      height: 600,
    };
  },
};

function compileModule(sourcePath, requireMap) {
  const source = readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, isolatedModules: true, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const localModule = { exports: {} };
  const localRequire = (specifier) => specifier === "./markdownSanitize"
    ? compileModule(join(ROOT, "src/lib/markdownSanitize.ts"), {})
    : (Object.hasOwn(requireMap, specifier) ? requireMap[specifier] : nativeRequire(specifier));
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
}

const { renderMarkdown } = compileModule(join(ROOT, "src/lib/markdown.ts"), { "../lib/api": { api: fakeApi } });
const { sanitizeMarkdownHtml } = compileModule(join(ROOT, "src/lib/markdownSanitize.ts"), {});
ok("renderMarkdown 可从真实源码加载", typeof renderMarkdown === "function");

/** 取出渲染结果里第一个 <img> 的 src（DOMPurify 输出单引号/双引号都可能）。
 *  🔴 必须要求 src 前面是空白：净化后的属性名是 `data-blocked-src`，
 *     用 `\bsrc` 会把它的值当成 src 读出来。 */
const imgSrc = (html) => html.match(/<img\b[^>]*?\ssrc\s*=\s*["']([^"']*)["']/i)?.[1];
const imgSrcs = (html) => [...html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]);
const dataUriOf = (src) => {
  const match = /^data:image\/png;base64,(.+)$/.exec(src ?? "");
  return match ? Buffer.from(match[1], "base64").toString("utf8") : null;
};

console.log("\nMarkdown 图片路径解析自检\n");

/** 跑一次渲染，返回 { html, src, requested, out }，并清掉请求记录。 */
const render = async (mdPath, text) => {
  readImageCalls.length = 0;
  const out = await renderMarkdown(mdPath, text);
  return { html: out.html, src: imgSrc(out.html), requested: [...readImageCalls], out };
};

// ── 1. 相对路径以 md 所在目录为基准（核心契约）──
{
  const r = await render("/notes/doc.md", "![a](photo.png)");
  ok("相对路径按 md 所在目录请求后端", r.requested.length === 1 && r.requested[0] === "/notes/photo.png", r.requested.join(","));
  ok("最终 img src 是 data URI（不是裸相对路径）", String(r.src).startsWith("data:image/png;base64,"), String(r.src).slice(0, 60));
  ok("data URI 里的字节就是被解析后的绝对路径", dataUriOf(r.src) === "oneomi:/notes/photo.png", String(dataUriOf(r.src)));
  ok("images 计数为 1", r.out.images === 1, String(r.out.images));
  ok("没有缺失项", r.out.missing.length === 0, r.out.missing.join(","));
}

// ── 2. `..` 必须被压平，不能把未解析的路径交给后端 ──
{
  const r = await render("/a/b/c/doc.md", "![a](../img/x.png)");
  ok("多级相对路径规范化", r.requested.length === 1 && r.requested[0] === "/a/b/img/x.png", r.requested.join(","));
  ok("规范化后不留 `..`", r.requested.every((p) => !p.includes("..")), r.requested.join(","));
}
{
  const r = await render("/x/y/z/deep/doc.md", "![a](i/a.png)");
  ok("深层 md 的相对路径", r.requested.length === 1 && r.requested[0] === "/x/y/z/deep/i/a.png", r.requested.join(","));
}
{
  const r = await render("/a/doc.md", "![a](/abs/x.png)");
  ok("根相对路径不被改写", r.requested.length === 1 && r.requested[0] === "/abs/x.png", r.requested.join(","));
}

// ── 3. marked 会 encodeURI，中文名/带空格必须解码后再解析 ──
//    这是「文件明明在磁盘上却被判成缺失」的真正原因。
//    （注意：Markdown 里裸空格必须写成 %20，否则 marked 根本不会把它
//    当成图片 —— `![a](中文 图.png)` 会原样输出成文本。）
{
  const r = await render("/notes/doc.md", "![a](中文%20图.png)");
  ok("中文名 + 空格解码后请求真实文件名", r.requested.length === 1 && r.requested[0] === "/notes/中文 图.png", JSON.stringify(r.requested));
  ok("中文名图片也能内联成 data URI", String(r.src).startsWith("data:image/png;base64,") && r.out.images === 1, String(r.src).slice(0, 40));
  ok("中文名图片的 src 不再是百分号编码的残骸", !String(r.src).includes("%E4%B8%AD"), String(r.src).slice(0, 60));
}
{
  const r = await render("/notes/doc.md", "![a](sub/%E4%B8%AD%E6%96%87.png)");
  ok("已经百分号编码的路径也解码", r.requested.length === 1 && r.requested[0] === "/notes/sub/中文.png", JSON.stringify(r.requested));
}
{
  // 名字里真有裸 % 时 decodeURIComponent 会抛错，必须原样放行而不是崩掉。
  const r = await render("/notes/doc.md", "![a](100%.png)");
  ok("裸 % 不会让解码抛错", r.requested.length === 1 && r.requested[0] === "/notes/100%.png", JSON.stringify(r.requested));
}

// ── 3b. 原始 HTML 的属性空格、单引号与伪属性边界 ──
{
  const r = await render("/notes/doc.md", '<img src = "my%20image.png" alt="a">');
  ok("HTML 合法的 src = 空格属性也会解析", r.requested.length === 1 && r.requested[0] === "/notes/my image.png", JSON.stringify(r.requested));
  ok("HTML 编码路径最终换成 data URI", String(r.src).startsWith("data:image/png;base64,"), String(r.src).slice(0, 50));
}
{
  const r = await render(
    "/notes/doc.md",
    '<!-- <img src="comment.png"> --><script>const fake = "<img src=\\"script.png\\">";</script><img src="real.png">',
  );
  ok("注释和脚本字符串里的伪属性不触发 readImage", r.requested.length === 1 && r.requested[0] === "/notes/real.png", JSON.stringify(r.requested));
  ok("真实 HTML 属性仍被替换", imgSrcs(r.html).every((src) => src.startsWith("data:image/png;base64,")), r.html.slice(0, 180));
}

// ── 4. query / fragment ──
//    query 与 anchor 属于 URL、不属于磁盘路径；断言真实源码会先切掉
//    它们，再把路径交给 readImage，避免把合法文件判成缺失。
{
  const r = await render("/n/d.md", "![a](sub/p.png?v=1)");
  ok("query 被剥掉，不带进 read_image 的路径", r.requested.length === 1 && r.requested[0] === "/n/sub/p.png", JSON.stringify(r.requested));
  const frag = await render("/n/d.md", "![a](sub/p.png#fig)");
  ok("fragment 同样被剥掉", frag.requested.length === 1 && frag.requested[0] === "/n/sub/p.png", JSON.stringify(frag.requested));
  const both = await render("/n/d.md", "![a](sub/p.png?v=2#fig)");
  ok("query + fragment 一起被剥掉", both.requested.length === 1 && both.requested[0] === "/n/sub/p.png", JSON.stringify(both.requested));
  // 🔴 文件名里真有裸 ? 或 # 时不能被剥掉
  const real = await render("/n/d.md", "![a](sub/p%23q.png?v=1)");
  ok("文件名里的 # 被解码后保留，不会被当成 anchor 剥掉", real.requested.length === 1 && real.requested[0] === "/n/sub/p#q.png", JSON.stringify(real.requested));
}

// ── 5. 外部链接一律不碰后端 ──
const EXTERNAL_DATA = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
{
  const r = await render("/notes/doc.md", `![a](${EXTERNAL_DATA})`);
  ok("data URI 原样保留、不请求后端", r.requested.length === 0 && r.src === EXTERNAL_DATA, `${r.requested.join(",")} | ${String(r.src).slice(0, 40)}`);
}
for (const external of ["https://example.com/a.png", "http://example.com/b.png"]) {
  const r = await render("/notes/doc.md", `![a](${external})`);
  ok(`远程图片不内联、不请求后端：${external.slice(0, 30)}`, r.requested.length === 0 && r.out.images === 0, r.requested.join(","));
  ok(`远程图片被降级为占位而不是发出去加载：${external.slice(0, 30)}`, !imgSrc(r.html) && r.html.includes("data-blocked-src"), r.html.slice(0, 120));
}
{
  // 协议相对 URL 同样算「外部」：不内联、不问后端。但净化 hook 的判定
  // 是「有没有 scheme」，`//host/...` 没有 scheme，所以不会被换成占位 ——
  // 这里只钉住「不内联、不问后端」这个真正的契约。
  const r = await render("/notes/doc.md", "![a](//cdn.example.com/c.png)");
  ok("协议相对 URL 不内联、不请求后端", r.requested.length === 0 && r.out.images === 0, r.requested.join(","));
}
{
  const r = await render("/notes/doc.md", "![a](blob:abc)");
  ok("blob: 原样保留", r.requested.length === 0, r.requested.join(","));
}

// ── 6. SVG 不内联（安全）──
for (const [name, src] of [["icon.svg", "icon.svg"], ["带 query", "icon.svg?v=2"], ["大写", "ICON.SVG"]]) {
  const r = await render("/n/doc.md", `![a](${src})`);
  ok(`SVG 不内联（${name}）`, r.requested.length === 0 && r.out.images === 0, r.requested.join(","));
  ok(`SVG 计入 skipped（${name}）而不是误报缺失`, r.out.skipped.length === 1 && r.out.skipped[0] === src && r.out.missing.length === 0, `${r.out.skipped.join(",")} | ${r.out.missing.join(",")}`);
}
{
  const r = await render("/n/doc.md", "![a](svg-guide.png)");
  ok("名字含 svg 但不是 svg 不拦", r.requested.length === 1 && r.requested[0] === "/n/svg-guide.png", r.requested.join(","));
}

// ── 7. 读不到的文件：保留原 src 并计入 missing，不能静默变成空 ──
{
  missingPaths.add("/notes/gone.png");
  const r = await render("/notes/doc.md", "![a](gone.png)");
  ok("读不到的图片计入 missing", r.out.missing.length === 1 && r.out.missing[0] === "gone.png", r.out.missing.join(","));
  ok("读不到的图片原样保留 src（不换成空 data URI）", r.src === "gone.png", String(r.src));
  ok("读不到时 images 不计数", r.out.images === 0, String(r.out.images));
  missingPaths.clear();
}

// ── 8. 同一张图出现多次只读一次 ──
{
  const r = await render("/notes/doc.md", "![a](photo.png)\n\n![b](photo.png)");
  ok("重复图片只请求后端一次", r.requested.length === 1, r.requested.join(","));
  ok("重复图片两处都换成 data URI", imgSrcs(r.html).length === 2 && imgSrcs(r.html).every((s) => s.startsWith("data:image/png;base64,")), imgSrcs(r.html).join(","));
  ok("重复图片只计一次 images", r.out.images === 1, String(r.out.images));
}

// ── 9a. 多张独立图片最多并发 4 次 IPC，不再逐张串行等待 ──
{
  delayedImageReads = true;
  activeImageReads = 0;
  maxActiveImageReads = 0;
  const r = await render("/notes/doc.md", Array.from({ length: 8 }, (_, i) => `![${i}](p${i}.png)`).join("\n\n"));
  delayedImageReads = false;
  ok("多图读取有并发上限", maxActiveImageReads > 1 && maxActiveImageReads <= 4, `max=${maxActiveImageReads}`);
  ok("并发读取仍全部内联", r.out.images === 8 && r.out.missing.length === 0, `images=${r.out.images}`);
}

// ── 9. 确认问题根源：marked 输出裸相对路径 ──
{
  const h = marked.parse("![a](photo.png)", { async: false });
  ok("marked 确实输出裸相对路径（问题根源）", imgSrc(h) === "photo.png", imgSrcs(h).join(","));
}

// ── 10. 真实实现里的消毒规则（renderMarkdown 自己那份 SANITIZE_CONFIG）──
{
  const r = await render("/n/d.md", '<img src="x.png" onerror="alert(1)">');
  ok("renderMarkdown 清掉 onerror", !/onerror/i.test(r.html), r.html.slice(0, 120));
  const styled = await render("/n/d.md", '<img src="x.png" style="position:fixed;inset:0;z-index:99999">');
  ok("renderMarkdown 清掉内联 style", !/position:\s*fixed/.test(styled.html), styled.html.slice(0, 160));
  const withStyle = await render("/n/d.md", "<style>body{display:none}</style><p>hi</p>");
  ok("renderMarkdown 禁掉 <style> 标签", !/<style/i.test(withStyle.html), withStyle.html.slice(0, 120));
  ok("renderMarkdown 保留正常内容", withStyle.html.includes("hi"));
}

// ── 11. 纯 sanitize 行为（独立实例，不带远程拦截 hook）──
ok("title 保留", purify.sanitize(marked.parse('![t](https://x/y.png "标题")', { async: false })).includes("标题"));
ok("onerror 被清", !/onerror/i.test(purify.sanitize('<img src="x.png" onerror="alert(1)">')));
ok("script 被清", !/<script/i.test(purify.sanitize("<script>alert(1)</script>")));
ok("javascript: 伪协议被清", !/href="javascript:/i.test(purify.sanitize('<a href="javascript:alert(1)">x</a>')));

// ── 12. GFM 仍工作（不能为了修图片把表格弄坏）──
const g = purify.sanitize(marked.parse("| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done", { async: false }));
ok("表格", g.includes("<table>"));
ok("任务列表", g.includes("checkbox"));
// marked v14 已移除脚注支持（它换成了 breaks）。这里改验我们真正
// 依赖的两个开关确实生效 —— 顺带钉住「脚注不会被渲染」这个事实，
// 免得以后有人以为它能用。
ok("breaks 生效（单换行不断段）",
  purify.sanitize(marked.parse("第一行\n第二行", { async: false, breaks: true })).includes("<br"));
ok("gfm 生效（删除线）",
  purify.sanitize(marked.parse("~~删~~", { async: false, gfm: true })).includes("<del>"));
ok("marked v14 不再渲染脚注（避免误以为可用）",
  !purify.sanitize(marked.parse("脚注[^1]\n\n[^1]: 说明", { async: false })).includes("<sup"));

// ── 13. 远程媒体与新窗口链接在所有净化入口都受同一套规则保护 ──
{
  const r = await render("/n/d.md", '<video src="https://tracker.example/v.mp4" poster="//tracker.example/p.jpg"></video><audio src="http://tracker.example/a.mp3"></audio><img srcset="local.png 1x, https://tracker.example/remote.png 2x"><a target="_blank" href="https://example.com">open</a>');
  ok("远程 video/audio、poster 与 srcset 都被拦截", !/<(?:img|source|video|audio)\b[^>]*\s(?:src|poster|srcset)=/i.test(r.html) && r.html.includes("data-blocked-src") && r.html.includes("data-blocked-poster"), r.html.slice(0, 300));
  ok("新窗口链接补 noopener noreferrer", /rel="[^"]*noopener[^"]*"/.test(r.html) && /rel="[^"]*noreferrer[^"]*"/.test(r.html), r.html.slice(0, 240));
}

for (const [label, src] of [["折行 scheme", "h\nttps://tracker.example/a.png"], ["反斜杠 host", "\\\\tracker.example\\a.png"]]) {
  const html = sanitizeMarkdownHtml(`<img src="${src}">`);
  ok(`${label} 也被 DOMPurify 边界拦截`, html.includes("data-blocked-src") && !/\s+src=/i.test(html), html);
}

// ── 14. 非图片资源的 src 也一起解析 ──
{
  const r = await render("/n/d.md", '<video src="clip.mp4"></video><audio src="a.mp3"></audio>');
  ok("video/audio 的 src 也按 md 目录解析", r.requested.length === 2 && r.requested[0] === "/n/clip.mp4" && r.requested[1] === "/n/a.mp3", r.requested.join(","));
}
{
  // 🔴 真实行为：srcset 里的每个候选都会被解析并去后端读盘，但换成的
  //    data URI 会被 DOMPurify 的 srcset URI 校验整条丢掉（base64 不在
  //    它的允许形态里）。也就是说 srcset 目前是「读了再扔」。
  //    这里只钉住「候选确实按 md 目录解析」——那才是 resolve 的契约；
  //    最终 HTML 里 srcset 存不存在属于 markdown.ts 的待决问题，
  //    不在测试里写死，免得有人修好它反而把测试弄红。
  const r = await render("/n/d.md", '<img srcset="a.png 1x, b.png 2x">');
  ok("srcset 里的每个候选都被解析", r.requested.length === 2 && r.requested.includes("/n/a.png") && r.requested.includes("/n/b.png"), r.requested.join(","));
  ok("srcset 的候选也计入 images", r.out.images === 2, String(r.out.images));
}

console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
