// EPUB reader contract and viewer regression checks.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { strToU8, unzipSync, zipSync } from "fflate";
import { bilingualModules, installDom, loadTs, nativeRequire, readSource } from "./lib/harness.mjs";

const tempRoot = mkdtempSync(join(tmpdir(), "oneomi-epub-reader-"));
const text = (bytes) => new TextDecoder().decode(bytes);
const fixtureBytes = (entries) => zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, typeof value === "string" ? strToU8(value) : value])));
const coverBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const fontBytes = Uint8Array.from([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);

const epub3Entries = {
  mimetype: "application/epub+zip",
  "META-INF/container.xml": `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  "OEBPS/package.opf": `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fixture Three</dc:title><dc:creator>Reader Test</dc:creator><meta property="rendition:layout">reflowable</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/><item id="style" href="Styles/base.css" media-type="text/css"/><item id="chapter-b" href="Text/chapter-b.xhtml" media-type="application/xhtml+xml"/><item id="chapter-a" href="Text/chapter-a.xhtml" media-type="application/xhtml+xml"/><item id="font" href="Fonts/test.woff2" media-type="font/woff2"/></manifest><spine><itemref idref="chapter-b"/><itemref idref="chapter-a"/></spine></package>`,
  "OEBPS/nav.xhtml": `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="Text/chapter-b.xhtml#start-b">第二章</a><ol><li><a href="Text/chapter-a.xhtml#fn1">脚注回链</a></li></ol></li></ol></nav><nav epub:type="landmarks"><ol><li><a href="Text/chapter-a.xhtml">正文</a></li></ol></nav></body></html>`,
  "OEBPS/Styles/base.css": `@import "nested/theme.css"; @font-face{font-family:Fixture;src:url("../Fonts/test.woff2")} body{background:url("../Images/cover.png");}`,
  "OEBPS/Styles/nested/theme.css": ".nested{background-image:url('../../Images/cover.png');}",
  "OEBPS/Text/chapter-b.xhtml": `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="../Styles/base.css"/></head><body><h1 id="start-b">第二章</h1><p>spine second first and nested image.</p><p><a href="#fn-b">脚注</a></p><ol><li id="fn-b">脚注正文</li></ol><img src="../Images/cover.png"/><script>window.bad=true</script><a href="https://example.test/">外链</a></body></html>`,
  "OEBPS/Text/chapter-a.xhtml": `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><style>.local{background:url('../Images/cover.png')}</style></head><body><h1>第一章</h1><p>spine second chapter with searchable needle.</p><p><a href="#fn1">脚注</a></p><p id="fn1">脚注一</p></body></html>`,
  "OEBPS/Images/cover.png": coverBytes,
  "OEBPS/Fonts/test.woff2": fontBytes,
};

const epub2Entries = {
  mimetype: "application/epub+zip",
  "META-INF/container.xml": `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  "OPS/content.opf": `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fixture Two</dc:title><dc:creator>Legacy Reader</dc:creator><meta name="cover" content="cover-image"/><meta name="fixed-layout" content="true"/></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="cover-image" href="images/cover.png" media-type="image/png"/><item id="one" href="text/one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="text/two.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="two"/><itemref idref="one"/></spine></package>`,
  "OPS/toc.ncx": `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint id="n2"><navLabel><text>第二页</text></navLabel><content src="text/two.xhtml"/><navPoint id="n2a"><navLabel><text>第二页脚注</text></navLabel><content src="text/one.xhtml#note"/></navPoint></navPoint></navMap></ncx>`,
  "OPS/text/two.xhtml": "<html><body><h1>第二页</h1><p>Legacy first.</p></body></html>",
  "OPS/text/one.xhtml": "<html><body><h1>第一页</h1><p id=\"note\">Legacy second.</p></body></html>",
  "OPS/images/cover.png": coverBytes,
};

const epub3Path = join(tempRoot, "fixture-3.epub");
const epub2Path = join(tempRoot, "fixture-2.epub");
writeFileSync(epub3Path, fixtureBytes(epub3Entries));
writeFileSync(epub2Path, fixtureBytes(epub2Entries));

const epubViewerSource = readSource("src/viewers/EpubViewer.tsx");
assert(!/minHeight:\s*420/.test(epubViewerSource), "EPUB iframe must not keep a fixed 420px minimum that clips short windows");
assert.match(epubViewerSource, /palette\.background/, "EPUB frame must follow the reading theme");
assert.match(epubViewerSource, /reader\.settings\.readingWidth/, "EPUB must use the shared reading width");
assert.match(epubViewerSource, /oneomi-epub-find/, "EPUB must send exact search locations to the bridge");

const backendSource = readSource("src-tauri/src/epub.rs");
assert.match(backendSource, /pub async fn epub_open/);
assert.match(backendSource, /pub async fn epub_chapter/);
assert.match(backendSource, /pub async fn epub_search/);
assert.match(backendSource, /ZipArchive<File>/);
assert.match(backendSource, /quick_xml::events/);
assert(!backendSource.includes("MAX_EPUB_BYTES"), "total archive size must not reject bounded chapter reads");
assert.match(backendSource, /MAX_CURRENT_CHAPTER_EXPANSION/);
assert(!backendSource.includes("fs::read("), "EPUB backend must not whole-read a package");
assert.match(backendSource, /DRM|加密保护/);
console.log("✓ Rust EPUB contract declares bounded ZipArchive reads, quick-xml parsing, DRM refusal and three commands");

const unzipped3 = unzipSync(fixtureBytes(epub3Entries));
assert.deepEqual(Object.keys(unzipped3).filter((name) => /chapter-[ab]\.xhtml$/.test(name)), ["OEBPS/Text/chapter-b.xhtml", "OEBPS/Text/chapter-a.xhtml"], "fixture spine uses a deliberate non-alphabetical reading order");
assert.match(text(unzipped3["OEBPS/Styles/base.css"]), /@import/);
assert.match(text(unzipped3["OEBPS/Styles/nested/theme.css"]), /\.nested/);
assert.equal(unzipped3["OEBPS/Images/cover.png"][0], 137);
assert.equal(unzipped3["OEBPS/Fonts/test.woff2"][0], 0x77);
assert.match(text(unzipped3["OEBPS/nav.xhtml"]), /脚注回链/);
console.log("✓ EPUB3 fixture covers spine order, nested CSS/font/image references, multi-level TOC and footnote anchors");

const unzipped2 = unzipSync(fixtureBytes(epub2Entries));
assert.match(text(unzipped2["OPS/toc.ncx"]), /navPoint/);
assert.match(text(unzipped2["OPS/toc.ncx"]), /第二页脚注/);
console.log("✓ EPUB2 fixture covers NCX fallback, nested navPoint and fixed-layout metadata");

const dom = installDom({ globals: ["CSS", "localStorage"] });
if (!dom.window.requestAnimationFrame) dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0);

const books = {
  [epub3Path]: {
    title: "Fixture Three", author: "Reader Test", fixedLayout: false, coverHref: "data:image/png;base64,AA==",
    chapters: [{ id: "chapter-b", title: "第二章", href: "OEBPS/Text/chapter-b.xhtml" }, { id: "chapter-a", title: "第一章", href: "OEBPS/Text/chapter-a.xhtml" }],
    toc: [{ title: "第二章", href: "OEBPS/Text/chapter-b.xhtml#start-b", children: [{ title: "脚注回链", href: "OEBPS/Text/chapter-a.xhtml#fn1", children: [] }] }],
  },
  [epub2Path]: {
    title: "Fixture Two", author: "Legacy Reader", fixedLayout: true,
    chapters: [{ id: "two", title: "第二页", href: "OPS/text/two.xhtml" }, { id: "one", title: "第一页", href: "OPS/text/one.xhtml" }],
    toc: [{ title: "第二页", href: "OPS/text/two.xhtml", children: [{ title: "第二页脚注", href: "OPS/text/one.xhtml#note", children: [] }] }],
  },
};
const chapterHtml = {
  "OEBPS/Text/chapter-b.xhtml": "<html><head><style>@font-face{font-family:Fixture;src:url(data:font/woff2;base64,d29mZg==)} body{background-image:url(data:image/png;base64,iVBORw0KGgo=)}</style></head><body><h1 id=\"start-b\">第二章</h1><math><mi>x</mi></math><p>正文 B</p><img src=\"data:image/png;base64,iVBORw0KGgo=\" srcset=\"https://remote.test/a.png 1x, data:image/png;base64,iVBORw0KGgo= 2x\"/><a data-epub-href=\"OEBPS/Text/chapter-a.xhtml#fn1\" href=\"#fn1\">脚注</a><script>window.bad=true</script><img src=\"https://remote.test/blocked.png\"/></body></html>",
  "OEBPS/Text/chapter-a.xhtml": "<html><body><h1 id=\"fn1\">第一章</h1><p>searchable needle</p></body></html>",
  "OPS/text/two.xhtml": "<html><body><h1>第二页</h1><p>正文 2</p></body></html>",
  "OPS/text/one.xhtml": "<html><body><p id=\"note\">脚注 1</p></body></html>",
};
const calls = [];
let openSerial = 0;
let invoke = async (command, args) => {
  calls.push({ command, args });
  if (command === "epub_open") {
    const serial = ++openSerial;
    await new Promise((resolve) => setTimeout(resolve, args.path === epub3Path ? 24 : 2));
    if (serial !== openSerial && args.path === epub3Path) return books[args.path];
    return books[args.path];
  }
  if (command === "epub_chapter") return { html: chapterHtml[args.href] ?? "<html><body>empty</body></html>", href: args.href, skipped: 0 };
  if (command === "epub_search") return { hits: [{ chapter: 2, href: "OEBPS/Text/chapter-a.xhtml#fn1", title: "第一章", excerpt: "searchable needle", occurrence: 0 }], truncated: false };
  if (command === "open_url") return undefined;
  throw new Error(`unexpected invoke ${command}`);
};

const purifier = nativeRequire("dompurify");
const readingPalette = { id: "dark", background: "#1d1f1c", text: "#dadcd4", muted: "#9da296", link: "#a5c391", dark: true };
// 阅读进度的内存假实现：记下 record 调用，不写盘。
const readingRecords = [];
const fakeReading = {
  records: readingRecords, ready: true, error: null,
  record: (input) => { readingRecords.push(input); }, flush: () => {}, remove: () => {}, clear: () => {},
};
function compileViewer() {
  // 标注层（2.0 B8）另有 epub-annotations-test 覆盖；这里只测阅读器本身。
  return loadTs("src/viewers/EpubViewer.tsx", {
    "@tauri-apps/api/core": { invoke: (...args) => invoke(...args) },
    dompurify: purifier,
    "./EpubAnnotationLayer": { EpubAnnotationLayer: () => null },
    "../lib/readerSettings": { useReadingPalette: () => readingPalette },
    "../lib/readingProgress": { useReadingProgress: () => fakeReading, fileNameOf: (path) => path.split("/").pop() },
    ...bilingualModules(),
  });
}

const viewerModule = compileViewer();
const EpubViewer = viewerModule.EpubViewer;
const { parseSavedScroll } = viewerModule;
assert.equal(parseSavedScroll("123").top, 123, "旧版纯数字阅读位置必须继续可读");
assert.equal(parseSavedScroll(JSON.stringify({ top: 9, anchorText: "段落", anchorOffset: 2 })).anchorOffset, 1);
assert.equal(parseSavedScroll("{bad").top, 0);
console.log("✓ EPUB saved position accepts legacy numbers and clamps anchors");
const host = document.createElement("div");
document.body.append(host);
const rootView = (await import("react-dom/client")).createRoot(host);
async function render(props) {
  await act(async () => { rootView.render(React.createElement(EpubViewer, props)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 35)); });
}

await render({ path: epub3Path, onPageCount: (value) => calls.push({ command: "pageCount", value }), onPageChange: (value) => calls.push({ command: "pageChange", value }) });
assert(host.textContent.includes("Fixture Three"));
assert(host.textContent.includes("第二章"));
assert.equal(host.querySelector("iframe")?.getAttribute("sandbox"), "allow-scripts allow-modals");
assert(!host.querySelector("iframe")?.getAttribute("sandbox")?.includes("allow-same-origin"));
const srcdoc = host.querySelector("iframe")?.getAttribute("srcdoc") ?? "";
assert(srcdoc.includes("data-epub-href"));
assert(srcdoc.includes("<style>"), "EPUB style element must survive the EPUB-specific sanitizer");
assert(srcdoc.includes("<math>"), "MathML must survive the EPUB-specific sanitizer");
// 2.0 D1：受信脚本是阅读桥与双语对照两个，出版物自己的脚本一个都不能进。
const scriptSources = [...srcdoc.matchAll(/<script[^>]*src="([^"]+)"/g)].map((match) => match[1]);
assert.equal((srcdoc.match(/<script/g) ?? []).length, 2, "only the trusted bundled scripts may enter the frame");
assert.deepEqual(scriptSources, ["http://oneomi.test/src/lib/bilingual-dom.js", "http://oneomi.test/epub-frame.js"]);
assert(!srcdoc.includes("window.bad"));
assert.match(srcdoc, /script-src http:\/\/oneomi.test\/epub-frame.js http:\/\/oneomi.test\/src\/lib\/bilingual-dom.js;/);
assert(!srcdoc.includes("remote.test"));
assert.match(srcdoc, /style-src ['"]unsafe-inline['"] data:/);
const frameDom = new JSDOM(`<html><head>${srcdoc}</head></html>`, { url: "http://oneomi.test/epub" });
const frameDocument = frameDom.window.document;
assert(frameDocument.querySelector("style")?.sheet, "sanitized EPUB CSS must parse into a stylesheet");
const cssRules = [...(frameDocument.querySelector("style")?.sheet?.cssRules ?? [])].map((rule) => rule.cssText).join("\n");
assert(cssRules.includes("font-face"));
assert(cssRules.includes("data:image/png"));
assert(frameDom.window.getComputedStyle(frameDocument.body).backgroundImage.includes("data:image/png"), "parsed EPUB CSS must reach computed style");
assert(frameDocument.querySelector("math mi")?.textContent === "x");
assert.equal(frameDocument.querySelectorAll("link").length, 0, "remote stylesheet links must not enter the iframe");
assert(calls.some((entry) => entry.command === "epub_open"));
assert(calls.some((entry) => entry.command === "epub_chapter"));
console.log("✓ EpubViewer uses an opaque-origin sandbox and permits only its bundled bridge, not publication scripts");

const frame = host.querySelector("iframe");
const outgoing = [];
frame.contentWindow.postMessage = (message) => outgoing.push(message);
await act(async () => { frame.dispatchEvent(new dom.window.Event("load")); });
const init = outgoing.find((message) => message.type === "oneomi-epub-init");
assert(init?.token);
const isolated = new JSDOM(srcdoc, { url: "http://oneomi.test/epub", runScripts: "outside-only", pretendToBeVisual: true });
const bridgeMessages = [];
isolated.window.postMessage = (message) => bridgeMessages.push(message);
isolated.window.eval(readSource("public/epub-frame.js"));
isolated.window.dispatchEvent(new isolated.window.MessageEvent("message", { source: isolated.window, data: init }));
const footnote = isolated.window.document.querySelector("a[data-epub-href]");
assert(footnote);
await act(async () => {
  const followedDefault = footnote.dispatchEvent(new isolated.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  assert.equal(followedDefault, false, "chapter links must prevent native iframe navigation");
  const link = bridgeMessages.find((message) => message.type === "oneomi-epub-link");
  assert(link);
  window.dispatchEvent(new dom.window.MessageEvent("message", { source: frame.contentWindow, data: { ...link, token: "forged" } }));
  assert(!calls.some((entry) => entry.command === "epub_chapter" && entry.args.href === "OEBPS/Text/chapter-a.xhtml"));
  window.dispatchEvent(new dom.window.MessageEvent("message", { source: window, data: link }));
  assert(!calls.some((entry) => entry.command === "epub_chapter" && entry.args.href === "OEBPS/Text/chapter-a.xhtml"));
  window.dispatchEvent(new dom.window.MessageEvent("message", { source: frame.contentWindow, data: link }));
  await new Promise((resolve) => setTimeout(resolve, 5));
});
assert(calls.some((entry) => entry.command === "epub_chapter" && entry.args.href === "OEBPS/Text/chapter-a.xhtml"));
assert(host.textContent.includes("第一章"));
console.log("✓ Trusted bridge prevents native navigation, validates source/token and opens the linked chapter");
isolated.window.close();

{
  const bridgeSource = readSource("public/epub-frame.js");
  const positioned = new JSDOM(srcdoc, { url: "http://oneomi.test/epub", runScripts: "outside-only", pretendToBeVisual: true });
  const located = [];
  positioned.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { located.push(this); };
  positioned.window.scrollTo = () => { located.push("anchor-scroll"); };
  positioned.window.eval(bridgeSource);
  positioned.window.dispatchEvent(new positioned.window.MessageEvent("message", { source: positioned.window, data: { ...init, fragment: "start-b", anchorText: "正文 B", anchorOffset: 0, scrollTop: 0 } }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(located[0]?.id, "start-b", "目录 fragment 必须优先于上次阅读锚点");
  positioned.window.close();

  const anchored = new JSDOM(srcdoc, { url: "http://oneomi.test/epub", runScripts: "outside-only", pretendToBeVisual: true });
  const restored = [];
  anchored.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { restored.push(this); };
  anchored.window.scrollTo = () => { restored.push("anchor-scroll"); };
  anchored.window.eval(bridgeSource);
  anchored.window.dispatchEvent(new anchored.window.MessageEvent("message", { source: anchored.window, data: { ...init, fragment: "", anchorText: "正文 B", anchorOffset: 0, scrollTop: 0 } }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert(restored.includes("anchor-scroll"), "无 fragment 时仍按锚点恢复阅读位置");
  anchored.window.close();
  console.log("✓ EPUB init prefers the TOC fragment over the saved anchor and still restores anchors without a fragment");

  const folded = new JSDOM("<html><body><p>İİ needle</p></body></html>", { url: "http://oneomi.test/epub", runScripts: "outside-only", pretendToBeVisual: true });
  const highlights = {};
  folded.window.CSS.highlights = { set: (name, value) => { highlights[name] = value; }, delete: (name) => { delete highlights[name]; } };
  folded.window.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  folded.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  folded.window.eval(bridgeSource);
  folded.window.dispatchEvent(new folded.window.MessageEvent("message", { source: folded.window, data: { type: "oneomi-epub-init", token: "fold-token" } }));
  folded.window.dispatchEvent(new folded.window.MessageEvent("message", { source: folded.window, data: { type: "oneomi-epub-find", token: "fold-token", query: "needle", occurrence: 0 } }));
  const foundRange = highlights["oneomi-epub-find"]?.ranges[0];
  assert.equal(foundRange?.toString(), "needle", "İ 折叠后命中偏移必须仍落在原文 needle 上");
  assert.equal(foundRange?.startOffset, 3);
  folded.window.close();
  console.log("✓ EPUB find keeps offsets aligned when lowercasing would expand (İ)");
}

await act(async () => {
  const previousButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "上一章");
  previousButton.click();
  await new Promise((resolve) => setTimeout(resolve, 5));
});

const nextButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "下一章");
assert(nextButton);
await act(async () => { nextButton.click(); await new Promise((resolve) => setTimeout(resolve, 5)); });
assert(host.textContent.includes("第一章"));
assert(calls.some((entry) => entry.command === "pageChange" && entry.value === 2));
// 翻章写进阅读进度（reading-progress.json），不再只存 localStorage。
assert(readingRecords.some((entry) => entry.page === 2 && entry.kind === "document" && entry.pageCount > 0), "翻章必须记入阅读进度");
console.log("✓ Chapter changes are recorded in reading progress");

const searchButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "搜索");
assert(searchButton);
await act(async () => { searchButton.click(); });
const searchInput = host.querySelector('input[aria-label="搜索整本 EPUB"]');
assert(searchInput);
const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
await act(async () => {
  inputSetter?.call(searchInput, "needle");
  searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  searchInput.closest("form")?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await Promise.resolve();
});
assert(host.textContent.includes("searchable needle"));
assert(calls.some((entry) => entry.command === "epub_search"));
const liveFrame = host.querySelector("iframe");
const findMessages = [];
liveFrame.contentWindow.postMessage = (message) => findMessages.push(message);
const hitButton = [...host.querySelectorAll("button")].find((button) => button.textContent.includes("searchable needle"));
assert(hitButton, "search hits must be clickable");
await act(async () => { hitButton.click(); await new Promise((resolve) => setTimeout(resolve, 5)); });
const find = findMessages.find((message) => message.type === "oneomi-epub-find");
assert(find, "clicking a hit must ask the bridge to locate the exact occurrence");
assert.equal(find.query, "needle");
assert.equal(find.occurrence, 0);
console.log("✓ Viewer search returns chapter hits, jumps to the exact occurrence and keeps navigation alive");

await render({ path: epub2Path });
await act(async () => {
  rootView.render(React.createElement(EpubViewer, { path: epub3Path }));
  await Promise.resolve();
  rootView.render(React.createElement(EpubViewer, { path: epub2Path }));
  await new Promise((resolve) => setTimeout(resolve, 48));
});
assert(host.textContent.includes("Fixture Two"));
assert(!host.textContent.includes("Fixture Three"));
assert(host.textContent.includes("固定版式"));
console.log("✓ Switching from a slow EPUB3 open to EPUB2 does not let the old book overwrite the new view");

await act(async () => { rootView.unmount(); });
rmSync(tempRoot, { recursive: true, force: true });
console.log("EPUB reader regression checks passed");
