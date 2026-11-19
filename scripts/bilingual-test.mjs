// 2.0 D1、D5：双语对照。
// - bilingual-dom.js：分段、画译文、仅译文、清除；正文文字与标注不受影响；
// - HTML 预览与 EPUB 章节里的消息桥；
// - 控制器：先查本机缓存，用户点「翻译」后才发送，只发没有译文的段落，可取消；
// - 偏好与模型分配的兼容处理。
import { createChecks, loadTs, nativeRequire, readSource } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const { JSDOM } = await import("jsdom");
const domSource = readSource("src/lib/bilingual-dom.js");
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function pageWith(body) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { url: "http://oneomi.test/", runScripts: "outside-only" });
  dom.window.eval(domSource);
  return { window: dom.window, document: dom.window.document, B: dom.window.OneOmiBilingual };
}

// ───────── 分段 ─────────
console.log("\n分段与渲染\n");
const ARTICLE = `<article id="root">
  <h2>Getting started</h2>
  <p>The <em>first</em> paragraph explains <mark data-annotation-id="a1">the idea</mark>.</p>
  <p>The <em>first</em> paragraph explains <mark data-annotation-id="a1">the idea</mark>.</p>
  <ul><li>Outer item<ul><li>Inner item</li></ul></li></ul>
  <blockquote><p>Quoted line here.</p></blockquote>
  <pre><code>const skip = "code";</code></pre>
  <p>2024 — 42</p>
  <table><tr><td>Cell text</td><td>17</td></tr></table>
  <div class="omi-mermaid"><p>diagram source</p></div>
  <p>中文段落已经是目标语言。</p>
</article>`;
const page = pageWith(ARTICLE);
const root = page.document.getElementById("root");
const originalHtml = root.innerHTML;
const originalText = root.textContent;
const texts = page.B.collect(root);
ok("按文档顺序列出段落，重复的原文只列一次", JSON.stringify(texts.slice(0, 4)) === JSON.stringify(["Getting started", "The first paragraph explains the idea.", "Outer item", "Inner item"]));
ok("列表项的子列表单独成段，外层只取自己的文字", texts.includes("Outer item") && !texts.some((text) => text.includes("Outer item Inner")));
ok("引用里的段落按段落算，代码块与图表源码不算", texts.includes("Quoted line here.") && !texts.some((text) => text.includes("skip")) && !texts.includes("diagram source"));
ok("只有数字和符号的段落不算，表格单元格算", !texts.includes("2024 — 42") && texts.includes("Cell text") && !texts.includes("17"));
ok("分段不改动页面", root.innerHTML === originalHtml);

const entries = [
  ["Getting started", "入门"],
  ["The first paragraph explains the idea.", "第一段解释这个想法。"],
  ["Outer item", "外层项"],
  ["Quoted line here.", "这是引用。"],
];
const shown = page.B.apply(root, entries, "bilingual", { lang: "zh-Hans" });
const hosts = [...root.querySelectorAll(".omi-tr")];
ok("对照：每个有译文的段落一个宿主，重复段落各自显示", shown === 5 && hosts.length === 5);
ok("对照：正文 textContent 不变（译文在 shadow root 里）", root.textContent === originalText);
ok("对照：译文文字在 shadow root 里，带目标语言", hosts[1].shadowRoot.querySelector(".t").textContent === "第一段解释这个想法。" && hosts[1].getAttribute("lang") === "zh-Hans");
ok("对照：原文仍然显示，标注元素原样保留", root.querySelector(".omi-tr-src").style.display === "contents" && root.querySelectorAll("mark[data-annotation-id='a1']").length === 2);
const outer = root.querySelector("ul > li");
ok("列表项的译文插在子列表之前", outer.children[1].classList.contains("omi-tr") && outer.children[2].tagName === "UL");

page.B.apply(root, entries, "bilingual", { lang: "zh-Hans" });
ok("重复画不会多出宿主", root.querySelectorAll(".omi-tr").length === 5 && root.querySelectorAll(".omi-tr-src").length === 5);

page.B.apply(root, [...entries.slice(1), ["Getting started", "开始使用"]], "translation", { lang: "zh-Hans" });
const heading = root.querySelector("h2");
ok("仅译文：原文包裹隐藏，译文更新", heading.querySelector(".omi-tr-src").style.display === "none" && heading.querySelector(".omi-tr").shadowRoot.textContent.includes("开始使用"));
ok("仅译文：宿主标记为 translation", heading.querySelector(".omi-tr").getAttribute("data-mode") === "translation");
const inner = root.querySelector("ul ul li");
ok("仅译文：没有译文的段落照常显示原文", !inner.querySelector(".omi-tr-src") && inner.textContent === "Inner item");
ok("仅译文：textContent 仍然不变", root.textContent === originalText);

page.B.apply(root, entries.slice(1), "bilingual");
ok("译文被移除的段落恢复原样", !heading.querySelector(".omi-tr") && heading.innerHTML === "Getting started");

page.B.apply(root, entries, "original");
ok("原文模式：清除全部宿主与包裹，HTML 与最初完全一致", root.innerHTML === originalHtml && !root.hasAttribute("data-omi-bilingual"));

// ───────── HTML 预览桥 ─────────
console.log("\nHTML 预览桥\n");
const React = nativeRequire("react");
const docModule = loadTs("src/viewers/DocViewer.tsx", {
  "../lib/api": { api: {} },
  "../lib/markdown": { renderMarkdown: async () => ({ html: "", images: 0, missing: [] }) },
  "../components/AnnotatedMarkdown": { AnnotatedMarkdown: () => null },
  "../components/ImageLightbox": { ImageLightbox: () => null },
  "../components/MarkdownOutline": { MarkdownOutline: () => null, OUTLINE_PANEL_ID: "outline" },
  "../lib/readerSettings": { useReaderSettings: () => ({ settings: {}, ready: true, error: null }), settingsToCss: () => ({}), useReadingPalette: () => ({}), paletteToCss: () => ({}) },
  "../lib/readingProgress": {},
  "../lib/readingPosition": { reportReadingPosition: () => {} },
  "../lib/readingAiTypes": {},
  "../lib/bilingual": { registerBilingualSurface: () => () => {} },
  "../lib/bilingual-dom.js?raw": { __esModule: true, default: domSource },
  "../lib/viewerRole": loadTs("src/lib/viewerRole.ts"),
  "./markdown-reader.css": {},
  react: React,
  "react/jsx-runtime": nativeRequire("react/jsx-runtime"),
});
const guarded = docModule.injectPreviewGuard('<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Hello world</h1><p>Second line of text.</p><script>window.pageRan = true;</script></body></html>');
ok("预览守卫带上双语脚本，且仍在页面脚本之前", guarded.indexOf("OneOmiBilingual") > 0 && guarded.indexOf("OneOmiBilingual") < guarded.indexOf("window.pageRan"));
ok("预览守卫的 CSP 仍禁止联网", /connect-src 'none'/.test(guarded));
const preview = new JSDOM(guarded, { url: "http://oneomi.test/preview", runScripts: "dangerously" });
const previewWindow = preview.window;
const outgoing = [];
previewWindow.postMessage = (message) => outgoing.push(message);
const toPreview = (data, source = previewWindow) => previewWindow.dispatchEvent(new previewWindow.MessageEvent("message", { source, data: { channel: "oneomi-bilingual", nonce: "n1", ...data } }));
toPreview({ type: "collect" });
const blocks = outgoing.find((message) => message.type === "blocks");
ok("collect：回传段落清单与 nonce", blocks?.nonce === "n1" && JSON.stringify(blocks.texts) === JSON.stringify(["Hello world", "Second line of text."]));
toPreview({ type: "apply", mode: "bilingual", lang: "zh-Hans", entries: [["Hello world", "你好，世界"]] });
ok("apply：页面里画出译文", previewWindow.document.querySelector("h1 .omi-tr")?.shadowRoot.textContent.includes("你好，世界"));
outgoing.length = 0;
toPreview({ type: "collect", nonce: 7 });
toPreview({ type: "collect" }, null);
ok("缺 nonce 或不是父窗口发来的消息被忽略", outgoing.length === 0);
toPreview({ type: "clear" });
ok("clear：恢复原文", !previewWindow.document.querySelector(".omi-tr"));

// ───────── EPUB 章节桥 ─────────
console.log("\nEPUB 章节桥\n");
const epub = new JSDOM("<!doctype html><html><head></head><body><h1>Chapter One</h1><p id=\"p1\">The lighthouse <em>flashes</em> twice.</p></body></html>", { url: "http://oneomi.test/epub", runScripts: "outside-only", pretendToBeVisual: true });
const epubWindow = epub.window;
const sent = [];
const highlights = new Map();
epubWindow.postMessage = (message) => sent.push(message);
epubWindow.CSS = { highlights };
epubWindow.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
epubWindow.eval(domSource);
epubWindow.eval(readSource("public/epub-frame.js"));
const toEpub = (data) => epubWindow.dispatchEvent(new epubWindow.MessageEvent("message", { source: epubWindow, data: { token: "tok", ...data } }));
toEpub({ type: "oneomi-epub-init", fontSize: 18 });
await tick(30);
const p1 = epubWindow.document.getElementById("p1");
toEpub({ type: "oneomi-epub-marks", items: [{ id: "m1", style: "yellow", quote: "flashes", prefix: "The lighthouse ", suffix: " twice.", start: 15, end: 22 }] });
const markRangeBefore = highlights.get("oneomi-mark-yellow")?.ranges?.[0]?.toString();
toEpub({ type: "oneomi-epub-bilingual-collect", nonce: "c1" });
const epubBlocks = sent.find((message) => message.type === "oneomi-epub-bilingual-blocks");
ok("EPUB collect：带令牌与 nonce 回传本章段落", epubBlocks?.token === "tok" && epubBlocks.nonce === "c1" && epubBlocks.texts.includes("The lighthouse flashes twice."));
toEpub({ type: "oneomi-epub-bilingual-apply", mode: "translation", lang: "zh-Hans", entries: [["The lighthouse flashes twice.", "灯塔闪两次。"]] });
ok("EPUB apply：仅译文隐藏原文、显示译文", p1.querySelector(".omi-tr-src").style.display === "none" && p1.querySelector(".omi-tr").shadowRoot.textContent.includes("灯塔闪两次。"));
const markRangeAfter = highlights.get("oneomi-mark-yellow")?.ranges?.[0]?.toString();
ok("EPUB apply：包裹段落后按原数据重建标注范围", markRangeBefore === "flashes" && markRangeAfter === "flashes");
toEpub({ type: "oneomi-epub-bilingual-apply", mode: "bilingual", entries: [["The lighthouse flashes twice.", "灯塔闪两次。"]], token: "other" });
ok("EPUB：令牌不对的消息被忽略", p1.querySelector(".omi-tr").getAttribute("data-mode") === "translation");
toEpub({ type: "oneomi-epub-bilingual-clear" });
ok("EPUB clear：恢复原文", !p1.querySelector(".omi-tr") && p1.innerHTML === "The lighthouse <em>flashes</em> twice.");

// ───────── 控制器 ─────────
console.log("\n控制器\n");
const calls = [];
let cacheStore = new Map([["zh-Hans\u0000Alpha", "甲"]]);
let failNext = null;
let holdTranslate = null;
const fakeApi = {
  translationCached: async (target, segments) => {
    calls.push({ command: "cached", target, texts: segments.map((item) => item.text) });
    const translations = segments.filter((item) => cacheStore.has(`${target}\u0000${item.text}`)).map((item) => ({ id: item.id, text: cacheStore.get(`${target}\u0000${item.text}`) }));
    return { translations, missing: [] };
  },
  translateSegments: async (task) => {
    calls.push({ command: "translate", requestId: task.requestId, target: task.target, texts: task.segments.map((item) => item.text) });
    if (holdTranslate) await holdTranslate;
    if (failNext) { const error = failNext; failNext = null; throw new Error(error); }
    const translations = task.segments.map((item) => ({ id: item.id, text: `译:${item.text}` }));
    for (const item of task.segments) cacheStore.set(`${task.target}\u0000${item.text}`, `译:${item.text}`);
    return { requestId: task.requestId, translations, cached: 0, sent: task.segments.length, providerInfo: { kind: "openaiCompatible", label: "本机", model: "qwen" }, usage: null };
  },
  cancelReadingAi: async (requestId) => { calls.push({ command: "cancel", requestId }); },
};
const types = loadTs("src/lib/translationTypes.ts");
const bilingual = loadTs("src/lib/bilingual.ts", { "./api": { api: fakeApi }, "./translationTypes": types, react: React });

let surfaceTexts = ["Alpha", "Beta", "Gamma"];
const painted = [];
let cleared = 0;
const surface = {
  collect: () => surfaceTexts,
  apply: (items, mode, target) => painted.push({ items, mode, target }),
  clear: () => { cleared += 1; },
};
const unregister = bilingual.registerBilingualSurface("/doc.md", surface);
await tick();
ok("原文模式：只清除，不查缓存也不发送", cleared === 1 && calls.length === 0);

bilingual.setBilingualPreferences({ mode: "bilingual", target: "zh-Hans" });
await tick();
const afterCache = bilingual.bilingualStateOf("/doc.md");
ok("对照：先查本机缓存，命中的段落立即显示", calls.length === 1 && calls[0].command === "cached" && JSON.stringify(painted.at(-1).items) === JSON.stringify([["Alpha", "甲"]]));
ok("对照：没有点翻译之前不发送", !calls.some((call) => call.command === "translate") && afterCache.translated === 1 && afterCache.total === 3 && afterCache.missingChars === 9);
ok("待发送的只有没有译文的段落", JSON.stringify(bilingual.pendingTexts("/doc.md")) === JSON.stringify(["Beta", "Gamma"]));

bilingual.startBilingualTranslation("/doc.md");
await tick(20);
const translateCalls = calls.filter((call) => call.command === "translate");
ok("点翻译后只发送没有译文的段落", translateCalls.length === 1 && JSON.stringify(translateCalls[0].texts) === JSON.stringify(["Beta", "Gamma"]) && /^tr-/.test(translateCalls[0].requestId));
const doneState = bilingual.bilingualStateOf("/doc.md");
ok("翻译完成：全部段落有译文，记录发送数与服务名", doneState.translated === 3 && doneState.status === "ready" && doneState.sent === 2 && doneState.provider === "本机 · qwen" && doneState.auto);

surfaceTexts = ["Alpha", "Beta", "Delta"];
bilingual.bilingualSurfaceChanged("/doc.md");
await tick(200);
const autoCalls = calls.filter((call) => call.command === "translate");
ok("同一文档内容变化后：只自动发送新出现的段落", autoCalls.length === 2 && JSON.stringify(autoCalls[1].texts) === JSON.stringify(["Delta"]));

let release;
holdTranslate = new Promise((resolve) => { release = resolve; });
surfaceTexts = ["Alpha", "Epsilon"];
bilingual.bilingualSurfaceChanged("/doc.md");
await tick(200);
ok("翻译进行中状态为 translating", bilingual.bilingualStateOf("/doc.md").status === "translating");
const pendingRequest = calls.filter((call) => call.command === "translate").at(-1).requestId;
bilingual.cancelBilingualTranslation("/doc.md");
release();
holdTranslate = null;
await tick(20);
ok("停止：用同一个 requestId 取消，并停止自动发送", calls.some((call) => call.command === "cancel" && call.requestId === pendingRequest) && !bilingual.bilingualStateOf("/doc.md").auto);
ok("停止后返回的结果不再画到页面上", !painted.at(-1).items.some(([text]) => text === "Epsilon"));

failNext = "模型请求超时";
cacheStore.delete("zh-Hans\u0000Epsilon");
bilingual.forgetTranslations();
await tick(20);
bilingual.startBilingualTranslation("/doc.md");
await tick(20);
const failed = bilingual.bilingualStateOf("/doc.md");
ok("失败：显示错误并停止自动发送", failed.status === "error" && failed.error.includes("模型请求超时") && !failed.auto);

bilingual.setBilingualPreferences({ mode: "translation", target: "en" });
await tick(20);
const enCache = calls.filter((call) => call.command === "cached").at(-1);
ok("换目标语言：按新语言重新查缓存，显示方式随之更新", enCache.target === "en" && painted.at(-1).mode === "translation" && painted.at(-1).target === "en");

ok("分批：段数与字数都有上限，单段超限也至少成一批", JSON.stringify(bilingual.takeBatch(["aa", "bb", "cc"], 2, 100)) === JSON.stringify(["aa", "bb"])
  && JSON.stringify(bilingual.takeBatch(["aaaa", "bbbb"], 10, 6)) === JSON.stringify(["aaaa"])
  && JSON.stringify(bilingual.takeBatch(["x".repeat(50)], 10, 6)) === JSON.stringify(["x".repeat(50)]));

unregister();
ok("注销表面后不再有挂着的表面", !bilingual.hasBilingualSurface("/doc.md"));

// ───────── 偏好与模型分配 ─────────
console.log("\n偏好与模型分配\n");
ok("偏好：未知值回落到「原文、中文」", JSON.stringify(types.coerceBilingual({ mode: "side", target: "fr" })) === JSON.stringify({ mode: "original", target: "zh-Hans" })
  && JSON.stringify(types.coerceBilingual({ mode: "translation", target: "en" })) === JSON.stringify({ mode: "translation", target: "en" }));
const settingsModule = loadTs("src/lib/readerSettings.ts", { "./api": { api: {} }, "./translationTypes": types, react: React });
const migrated = settingsModule.coercePreferences({ version: 2, profiles: {}, theme: {} });
ok("阅读偏好文件没有 bilingual 字段时补默认值", migrated.bilingual.mode === "original" && migrated.bilingual.target === "zh-Hans");
const model = loadTs("src/lib/modelSettings.ts");
const settings = {
  version: 1,
  profiles: [{ id: "local", label: "Ollama", kind: "openaiCompatible", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen", proxy: null, requiresKey: false }],
  assignments: { reading: "local", knowledgeCheck: "codex" },
};
ok("翻译没有单独指定时跟随阅读 AI", model.assignedProfileId(settings, "translation") === "local" && model.describeDestination({ settings, keys: {} }, "translation").includes("本机模型"));
const withTranslation = { ...settings, assignments: { ...settings.assignments, translation: "local" } };
const removed = model.withoutProfile(withTranslation, "local");
ok("删除翻译指向的配置后回到「跟随阅读 AI」", !("translation" in removed.assignments) && removed.assignments.reading === "codex");
ok("删除别的配置时保留翻译分配", model.withoutProfile(withTranslation, "other").assignments.translation === "local");

finish();
