// Markdown 渲染 —— marked 转 HTML，并把**相对路径引用**解析成本地文件。
//
// 🔴 为什么必须做这一步（这是实际踩到的问题）：
//    Markdown 里的 `![图](photo.png)` 经 marked 变成 `<img src="photo.png">`，
//    而这段 HTML 是用 `dangerouslySetInnerHTML` 注入到 `tauri://localhost`
//    这个 origin 下的。浏览器于是按 `tauri://localhost/photo.png` 去解析 ——
//    那是 App 自己的虚拟根目录，不是 Markdown 文件所在目录。
//    结果：用户看到一堆裂图，而文件本身完全正常。
//
//    做法与 htmlinline.rs 同源：把本地图片转成 data URI，
//    但**只处理渲染后 HTML 里的资源**，不动原始 Markdown 文本
//    （改了原文会破坏「查看源码」与后续再转换）。

import { sanitizeMarkdownHtml } from "./markdownSanitize";
import { marked } from "marked";
import { api } from "../lib/api";

const MAX_IMG = 24 * 1024 * 1024;
const MAX_TOTAL = 96 * 1024 * 1024;

type ResourceAttribute =
  | { kind: "single"; start: number; end: number; value: string }
  | { kind: "srcset"; start: number; end: number; value: string };

type HtmlTag = {
  end: number;
  nameStart: number;
  nameEnd: number;
  closing: boolean;
};

const RESOURCE_TAGS = new Set(["img", "source", "video", "audio"]);

export interface RenderResult {
  html: string;
  images: number;
  missing: string[];
  /** Local SVGs are intentionally left for the image viewer; they are skipped, not missing. */
  skipped: string[];
  bytes: number;
}

/** 远程/data/blob 链接原样保留 —— 它们本来就能加载。 */
function isExternal(url: string): boolean {
  const u = url.trim().toLowerCase();
  return (
    u.startsWith("http://") || u.startsWith("https://") || u.startsWith("//") ||
    u.startsWith("data:") || u.startsWith("blob:") || u.startsWith("mailto:") ||
    u.startsWith("#") || u === ""
  );
}

/**
 * 以 Markdown 文件所在目录为基准解析相对路径，并**规范化 `..`**。
 *
 * 🔴 必须规范化：`/a/b/c/doc.md` 里的 `../img/x.png` 朴素拼出来是
 *    `/a/b/c/../img/x.png`。这个字符串传给后端时，多数系统会正确处理，
 *    但一旦中间有符号链接或路径比较，就会变成「能不能读到」的玄学。
 *    这里在字符串层面就把它压平，行为可预期。
 */
function resolveAgainst(mdPath: string, src: string): string {
  const slash = mdPath.lastIndexOf("/");
  const base = slash >= 0 ? mdPath.slice(0, slash) : ".";
  const joined = src.startsWith("/") ? src : `${base}/${src}`;
  const isAbs = joined.startsWith("/");
  const out: string[] = [];
  for (const seg of joined.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") { out.pop(); continue; }
    out.push(seg);
  }
  return (isAbs ? "/" : "") + out.join("/");
}

/** 取 URL 里 ?query 与 #anchor 之前的部分。 */
function cleanUrl(u: string): string {
  return u.split("?")[0].split("#")[0].trim();
}

/**
 * 把 marked 编码过的路径还原成磁盘上的真实文件名。
 *
 * 🔴 marked 的 image renderer 会对 href 做 `encodeURI`（marked.esm.js:81），
 *    所以 `![](中文 图.png)` 到这里已经是 `%E4%B8%AD%E6%96%87%20%E5%9B%BE.png`。
 *    而 resolveAgainst 只拼字符串、不解码，Rust 的 read_image 也不解码，
 *    于是文件明明躺在磁盘上，却被判成「缺失」——中文名和带空格的图片全裂。
 *    必须**先解码再解析路径**。data:/远程链接保持原样；
 *    名字里真有裸 `%`（如 `100%.png`）时 decodeURIComponent 会抛错，此时原样返回。
 *
 * 🔴 本地路径还要剥掉 `?query` 与 `#anchor`：Markdown 里写 `![](p.png?v=1)`
 *    是合法写法，但 query 属于 URL、不属于磁盘路径。不剥的话拼出来的
 *    `/dir/p.png?v=1` 拿去 read_image 必然找不到，而图明明躺在磁盘上。
 *    🔴 顺序不能反：必须**先按未编码的 ? 与 # 切分、再解码**。反过来的话，
 *       文件名里真有 `#`（写成 `p%23q.png`）会先解码成 `p#q.png`，再被
 *       当成 anchor 从中间截断。URL 分隔符在编码状态下是安全的，%23 不是。
 */
function decodePath(url: string): string {
  const trimmed = url.trim();
  if (isExternal(trimmed)) return trimmed;
  try { return decodeURIComponent(cleanUrl(trimmed)); } catch { return cleanUrl(trimmed); }
}

function isHtmlSpace(ch: string): boolean {
  return ch !== "" && /\s/.test(ch);
}

function isTagNameStart(ch: string): boolean {
  return ch !== "" && /[A-Za-z]/.test(ch);
}

function isTagNameChar(ch: string): boolean {
  return ch !== "" && /[A-Za-z0-9:-]/.test(ch);
}

function isAttrNameChar(ch: string): boolean {
  return ch !== "" && /[A-Za-z0-9:_.-]/.test(ch);
}

function findTagEnd(html: string, start: number): number | null {
  let quote = "";
  for (let i = start + 1; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return null;
}

function findClosingTag(html: string, from: number, name: string): number | null {
  const needle = `</${name}`;
  let cursor = from;
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor);
    if (start < 0) return null;
    if (html.slice(start, start + needle.length).toLowerCase() === needle) {
      const next = html[start + needle.length] ?? "";
      if (isHtmlSpace(next) || next === ">" || next === "/") return start;
    }
    cursor = start + 1;
  }
  return null;
}

function findHtmlTags(html: string): HtmlTag[] {
  const tags: HtmlTag[] = [];
  let cursor = 0;
  while (cursor < html.length) {
    if (html.startsWith("<!--", cursor)) {
      const end = html.indexOf("-->", cursor + 4);
      cursor = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[cursor] !== "<") {
      cursor++;
      continue;
    }
    let nameStart = cursor + 1;
    const closing = html[nameStart] === "/";
    if (closing) nameStart++;
    if (!isTagNameStart(html[nameStart])) {
      cursor++;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (isTagNameChar(html[nameEnd])) nameEnd++;
    const end = findTagEnd(html, cursor);
    if (end === null) break;
    tags.push({ end, nameStart, nameEnd, closing });
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    cursor = end;
    if (!closing && (name === "script" || name === "style")) {
      cursor = findClosingTag(html, cursor, name) ?? html.length;
    }
  }
  return tags;
}

function findTagAttributes(html: string, tag: HtmlTag): Array<{ name: string; start: number; end: number }> {
  if (tag.closing) return [];
  const attrs: Array<{ name: string; start: number; end: number }> = [];
  const limit = tag.end - 1;
  let cursor = tag.nameEnd;
  while (cursor < limit) {
    while (cursor < limit && (isHtmlSpace(html[cursor]) || html[cursor] === "/")) cursor++;
    const nameStart = cursor;
    while (cursor < limit && isAttrNameChar(html[cursor])) cursor++;
    if (nameStart === cursor) {
      cursor++;
      continue;
    }
    const name = html.slice(nameStart, cursor).toLowerCase();
    while (cursor < limit && isHtmlSpace(html[cursor])) cursor++;
    if (cursor >= limit || html[cursor] !== "=") continue;
    cursor++;
    while (cursor < limit && isHtmlSpace(html[cursor])) cursor++;
    if (cursor >= limit) break;
    let start = cursor;
    let end = cursor;
    const quote = html[cursor] === '"' || html[cursor] === "'" ? html[cursor] : "";
    if (quote) {
      start++;
      cursor = start;
      while (cursor < limit && html[cursor] !== quote) cursor++;
      if (cursor >= limit) break;
      end = cursor;
      cursor++;
    } else {
      while (cursor < limit && !isHtmlSpace(html[cursor]) && html[cursor] !== ">") cursor++;
      end = cursor;
      if (end === limit && html[end - 1] === "/") end--;
    }
    if (end > start) attrs.push({ name, start, end });
  }
  return attrs;
}

function findResourceAttributes(html: string): ResourceAttribute[] {
  const refs: ResourceAttribute[] = [];
  for (const tag of findHtmlTags(html)) {
    if (tag.closing) continue;
    const tagName = html.slice(tag.nameStart, tag.nameEnd).toLowerCase();
    if (!RESOURCE_TAGS.has(tagName)) continue;
    for (const attr of findTagAttributes(html, tag)) {
      if (attr.name === "src" || attr.name === "poster") {
        refs.push({ kind: "single", start: attr.start, end: attr.end, value: html.slice(attr.start, attr.end) });
      } else if (attr.name === "srcset") {
        refs.push({ kind: "srcset", start: attr.start, end: attr.end, value: html.slice(attr.start, attr.end) });
      }
    }
  }
  return refs;
}

function dataUriByteLength(dataUri: string): number {
  const comma = dataUri.indexOf(",");
  if (comma < 0) return dataUri.length;
  const payload = dataUri.slice(comma + 1);
  if (!/;base64/i.test(dataUri.slice(0, comma))) return payload.length;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(payload.length * 0.75) - padding);
}

/** 渲染 Markdown，并把能读到的本地图片换成 data URI。 */
export async function renderMarkdown(mdPath: string, text: string): Promise<RenderResult> {
  const html = await marked.parse(text, { async: false, gfm: true, breaks: true });

  // 只在真实媒体标签的资源属性上动刀；脚本、注释里的伪属性不应触发 IPC。
  const resourceRefs = findResourceAttributes(html);
  const sources: string[] = [];
  for (const ref of resourceRefs) {
    if (ref.kind === "single") {
      if (!isExternal(ref.value)) sources.push(ref.value);
      continue;
    }
    for (const part of ref.value.split(",")) {
      const u = part.trim().split(/\s+/)[0];
      if (u && !isExternal(u)) sources.push(u);
    }
  }

  if (sources.length === 0) {
    return { html: sanitizeMarkdownHtml(html), images: 0, missing: [], skipped: [], bytes: 0 };
  }

  const missing: string[] = [];
  const skipped: string[] = [];
  const cache = new Map<string, string | null>();
  let total = 0;
  let ok = 0;

  // Read several independent resources at once, while keeping a small cap so
  // a document with hundreds of images does not create hundreds of IPC calls.
  const uniqueSources = [...new Set(sources)];
  let nextSource = 0;
  const loadSources = async () => {
    while (nextSource < uniqueSources.length) {
      const raw = uniqueSources[nextSource++];
      if (cache.has(raw)) continue;
      if (total >= MAX_TOTAL) { missing.push(raw); cache.set(raw, null); continue; }

      // 🔴 相对路径以 **Markdown 文件所在目录** 为基准 —— 这是作者写
      //    ![](photo.png) 时的本意，而不是 WebView 的虚拟根目录。
      // 🔴 SVG 不内联成 data URI。
      //    内联本身在 <img> 里是安全的（img 上下文没有脚本权限），
      //    但 SVG 里能带 <foreignObject> 与外链引用，一份「看起来无害」的
      //    SVG 会被我们原样搬进页面 —— 用户信的是自己的文件，不是攻击者。
      //    SVG 交给 ImageViewer 直接看（那边有沙箱），这里只标记为跳过。
      if (/\.svg(\|\?|#|$)/i.test(cleanUrl(raw))) {
        skipped.push(raw);
        cache.set(raw, null);
        continue;
      }

      const abs = resolveAgainst(mdPath, decodePath(raw));
      try {
        // 🔴 图片走 read_image 而不是 read_binary_file：
        //    后者返回裸 base64，前端还要再解一次 Uint8Array，白费一轮；
        //    前者直接给可用的 dataUri，还顺带带回真实像素尺寸。
        const r = await api.readImage(abs);
        const imageBytes = dataUriByteLength(r.dataUri);
        if (imageBytes > MAX_IMG || total + imageBytes > MAX_TOTAL) {
          missing.push(raw);
          cache.set(raw, null);
          continue;
        }
        cache.set(raw, r.dataUri);
        total += imageBytes;
        ok++;
      } catch {
        missing.push(raw);
        cache.set(raw, null);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, uniqueSources.length) }, () => loadSources()));

  // 逐项逆序替换，只改属性值，不碰标签的其它部分或脚本字符串。
  let out = html;
  for (const ref of [...resourceRefs].sort((left, right) => right.start - left.start)) {
    let replacement: string | null = null;
    if (ref.kind === "single") {
      const uri = cache.get(ref.value) ?? cache.get(cleanUrl(ref.value));
      if (uri) replacement = uri;
    } else {
      let changed = false;
      const parts = ref.value.split(",").map((part) => {
        const bits = part.trim().split(/\s+/);
        const uri = cache.get(bits[0]) ?? cache.get(cleanUrl(bits[0]));
        if (!uri) return part.trim();
        changed = true;
        return [uri, ...bits.slice(1)].join(" ");
      });
      if (changed) replacement = parts.join(", ");
    }
    if (replacement === null) continue;
    out = `${out.slice(0, ref.start)}${replacement}${out.slice(ref.end)}`;
  }

  return {
    html: sanitizeMarkdownHtml(out),
    images: ok,
    missing: [...new Set(missing)],
    skipped: [...new Set(skipped)],
    bytes: total,
  };
}
