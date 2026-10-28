// 用真实文件验证内联逻辑（不启 App，直接跑路径解析 + 读文件）
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dirname } from "node:path";

const mdPath = "/tmp/oneomi-md/doc.md";
const md = readFileSync(mdPath, "utf8");

// 与 src/lib/markdown.ts 相同的 resolveAgainst
function resolveAgainst(mdPath, src) {
  const base = mdPath.replace(/\/[^/]*$/, "");
  const joined = src.startsWith("/") ? src : `${base}/${src}`;
  const isAbs = joined.startsWith("/");
  const out = [];
  for (const seg of joined.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") { out.pop(); continue; }
    out.push(seg);
  }
  return (isAbs ? "/" : "") + out.join("/");
}

const { marked } = await import("marked");
const html = marked.parse(md, { async: false, gfm: true, breaks: true });
const srcs = [...html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*"([^"]*)"/gi)].map(m => m[1]);

console.log("Markdown 里的图片引用：");
let ok = 0, skip = 0;
for (const s of srcs) {
  if (s.startsWith("http")) { console.log(`  ⊘ 远程（保留）: ${s}`); skip++; continue; }
  const clean = s.split("?")[0].split("#")[0];
  if (/\.svg(\\|\?|#|$)/i.test(clean)) { console.log(`  ⊘ SVG（拦下）: ${clean}`); skip++; continue; }
  const abs = resolveAgainst(mdPath, clean);
  try {
    const size = readFileSync(abs).length;
    console.log(`  ✓ ${clean}\n      → ${abs}  (${size} 字节，会转成 data URI)`);
    ok++;
  } catch (e) {
    console.log(`  ✗ ${clean} → ${abs}  读不到`);
  }
}
console.log(`\n${ok} 张会内联，${skip} 张保留/拦下`);
