// Phase 1 full extraction checks. The PDF cases use the real pdf.js parser;
// OCR is injected only at the local recognition boundary so this test stays
// deterministic and never uploads fixture pages.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, createChecks, installDom, loadTs } from "./lib/harness.mjs";

installDom({ url: "about:blank", globals: ["NodeFilter", "DOMParser"] });

const compileModule = (sourcePath, requireMap) => loadTs(sourcePath, requireMap, { compilerOptions: { isolatedModules: true } });

const extractionPath = join(ROOT, "src/lib/documentExtraction.ts");
const markdownSanitize = compileModule(join(ROOT, "src/lib/markdownSanitize.ts"), {});
const fakeApi = {
  readTextFile: async () => { throw new Error("test adapter must provide readTextFile"); },
  readBinaryFile: async () => { throw new Error("test adapter must provide readBinaryFile"); },
  recognizePdfPage: async () => { throw new Error("test adapter must provide recognizePdfPage"); },
  readAppData: async (name) => ({ name, content: null, exists: false }),
  writeAppData: async (name) => ({ name, bytes: 0, fingerprint: "test", snapshot: null }),
};
const extraction = compileModule(extractionPath, { "./api": { api: fakeApi }, "./markdownSanitize": markdownSanitize, "./markdownExtensions": compileModule(join(ROOT, "src/lib/markdownExtensions.ts"), {}) });

const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const pdfFixtures = join(ROOT, "examples/knowledge-validation/pdf");
const textFixtures = join(ROOT, "examples/knowledge-validation/materials");

const { ok, finish } = createChecks();

// 前端写入的提取版本必须是后端认作「当前」的版本，否则后端无法判断哪些旧结果要重建。
const rustCurrentVersion = readFileSync(join(ROOT, "src-tauri/src/knowledge.rs"), "utf8")
  .match(/const CURRENT_EXTRACTION_VERSION: &str = "([^"]+)"/)?.[1];
ok("前端 EXTRACTION_VERSION 与 Rust CURRENT_EXTRACTION_VERSION 一致", extraction.EXTRACTION_VERSION === rustCurrentVersion, `${extraction.EXTRACTION_VERSION} / ${rustCurrentVersion}`);

async function waitFor(label, predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fixtureTransport({ text = {}, binaries = {}, ocrLines = [], failOcrCacheRead = false, onOcrCacheReadFailed = null, failOcrCacheWrite = false, onOcrCacheWriteFailed = null } = {}) {
  let ocrCalls = 0;
  const transport = {
    readTextFile: async (path) => ({ path, size: text[path]?.length ?? 0, lines: (text[path]?.match(/\n/g)?.length ?? 0) + 1, text: text[path] ?? "" }),
    readBinaryFile: async (path) => {
      const bytes = binaries[path] ?? readFileSync(path);
      return { path, size: bytes.length, base64: Buffer.from(bytes).toString("base64") };
    },
    renderPdfPage: async () => "fixture-image",
    recognizePdfPage: async () => {
      const line = ocrLines[Math.min(ocrCalls, ocrLines.length - 1)] ?? "OCR fixture line";
      ocrCalls += 1;
      return {
        version: 1,
        width: 1800,
        height: 2546,
        lines: [{ text: line, confidence: 0.92, rect: { x: 0.08, y: 0.12, width: 0.72, height: 0.04 } }],
      };
    },
  };
  if (failOcrCacheRead || onOcrCacheReadFailed) {
    transport.readOcrCache = async (documentHash, page) => {
      onOcrCacheReadFailed?.(page);
      if (failOcrCacheRead) throw new Error("OCR 缓存读取失败");
      return null;
    };
  }
  // 缓存写失败不能污染页面状态（KL-08），所以这个开关让 writeOcrCache 抛错。
  if (failOcrCacheWrite || onOcrCacheWriteFailed) {
    transport.writeOcrCache = async (documentHash, page) => {
      onOcrCacheWriteFailed?.(page);
      if (failOcrCacheWrite) throw new Error("磁盘空间不足，OCR 缓存写入失败");
    };
  }
  return { calls: () => ocrCalls, transport };
}

function assertLocator(document) {
  return document.pages.every((page) => page.segments.every((segment) =>
    page.renderedText.slice(segment.locator.start, segment.locator.end) === segment.text
    && segment.locator.quote === segment.text
    && segment.locator.end <= page.renderedText.length));
}

// 与 native `validate_extraction_upsert`（src-tauri/src/knowledge.rs:3512）等价的
// 前端校验。提取测试原本只把 upsert 丢给内存桩，绕过了 native 契约，所以
// 前端造出 Rust 拒收的载荷时全部漏检（KL-10）。
const MAX_SECTIONS_PER_UPSERT = 1_000;
const MAX_PAGES_PER_SECTION = 1_000;
const MAX_SEGMENTS_PER_UPSERT = 20_000;
const MAX_HEADING_PATH = 32;
const NATIVE_ID_PATTERN = /^[A-Za-z0-9_.-]+$/u;

/** serde_json 严格拒绝孤立代理项：整个载荷里都不能有半个代理对。 */
function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      // 末尾的高代理项后面是 NaN，不能当成「配对完整」。
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function collectStrings(value, label, out) {
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) out.push(`${label} 含孤立代理项`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${label}[${index}]`, out));
    return;
  }
  if (value && typeof value === "object") {
    Object.entries(value).forEach(([key, item]) => collectStrings(item, `${label}.${key}`, out));
  }
}

function checkLocator(locator, text, label, errors) {
  if (!locator || typeof locator !== "object") {
    errors.push(`${label} 缺少 locator`);
    return;
  }
  if (locator.start >= locator.end) errors.push(`${label} 的 start/end 必须满足 end > start`);
  if (typeof locator.quote !== "string" || locator.quote.length === 0) errors.push(`${label} quote 不能为空`);
  else if (locator.end - locator.start !== locator.quote.length) errors.push(`${label} 的 UTF-16 start/end 与 quote 长度不一致`);
  if (typeof text === "string" && typeof locator.quote === "string" && locator.quote.length > 0 && !text.includes(locator.quote)) {
    errors.push(`${label} quote 不是片段正文的精确子串`);
  }
}

function checkExtractionUpsert(upsert, label, errors) {
  try {
    JSON.stringify(upsert);
  } catch (error) {
    errors.push(`${label} 无法序列化：${error}`);
  }
  collectStrings(upsert, label, errors);
  if (upsert.contractVersion !== 1) errors.push(`${label} contractVersion 不受支持`);
  if (!NATIVE_ID_PATTERN.test(upsert.documentId ?? "")) errors.push(`${label} documentId 不符合 native 字符集`);
  if (!/^[0-9a-f]{64}$/u.test(upsert.documentHash ?? "")) errors.push(`${label} documentHash 无效`);
  if (upsert.totalPages !== null && upsert.totalPages !== undefined) {
    if (upsert.totalPages === 0 || upsert.processedPages > upsert.totalPages) errors.push(`${label} processedPages/totalPages 范围无效`);
  }
  const sections = Array.isArray(upsert.sections) ? upsert.sections : [];
  const segments = Array.isArray(upsert.segments) ? upsert.segments : [];
  if (sections.length > MAX_SECTIONS_PER_UPSERT) errors.push(`${label} sections 超过 ${MAX_SECTIONS_PER_UPSERT} 条`);
  if (segments.length > MAX_SEGMENTS_PER_UPSERT) errors.push(`${label} segments 超过 ${MAX_SEGMENTS_PER_UPSERT} 条`);
  const sectionIds = new Set();
  sections.forEach((section) => {
    if (sectionIds.has(section.id)) errors.push(`${label} sections 有重复 id：${section.id}`);
    sectionIds.add(section.id);
    if (!NATIVE_ID_PATTERN.test(section.id ?? "")) errors.push(`${label} section id 不符合 native 字符集：${section.id}`);
    if (typeof section.heading !== "string" || section.heading.trim().length === 0) errors.push(`${label} section heading 不能为空：${section.id}`);
    if (!Array.isArray(section.headingPath)) errors.push(`${label} headingPath 必须是数组：${section.id}`);
    else {
      if (section.headingPath.length > MAX_HEADING_PATH) errors.push(`${label} headingPath 超出上限：${section.id}`);
      // 稀疏数组经 JSON.stringify 会变成 null，native 的 Vec<String> 必拒。
      // forEach 会跳过空洞，所以这里按下标遍历。
      for (let index = 0; index < section.headingPath.length; index += 1) {
        const item = section.headingPath[index];
        if (typeof item !== "string") errors.push(`${label} headingPath[${index}] 是 ${JSON.stringify(item) ?? "null（空洞）"}，native Vec<String> 会拒收`);
        else if (item.trim().length === 0) errors.push(`${label} headingPath[${index}] 不能为空`);
      }
    }
    if (Array.isArray(section.pageNumbers) && section.pageNumbers.length > MAX_PAGES_PER_SECTION) {
      errors.push(`${label} section ${section.id} 覆盖 ${section.pageNumbers.length} 页，超过 ${MAX_PAGES_PER_SECTION} 页上限`);
    }
  });
  const segmentIds = new Set();
  segments.forEach((segment) => {
    if (segmentIds.has(segment.id)) errors.push(`${label} segments 有重复 id：${segment.id}`);
    segmentIds.add(segment.id);
    if (!NATIVE_ID_PATTERN.test(segment.id ?? "")) errors.push(`${label} segment id 不符合 native 字符集：${segment.id}`);
    if (segment.sectionId !== null && segment.sectionId !== undefined && !sectionIds.has(segment.sectionId)) {
      errors.push(`${label} segment 引用了本次 upsert 未提供的 section：${segment.sectionId}`);
    }
    checkLocator(segment.locator, segment.text, `${label} segment ${segment.id}`, errors);
  });
  (Array.isArray(upsert.issues) ? upsert.issues : []).forEach((issue) => {
    if (typeof issue.detail !== "string" || issue.detail.trim().length === 0) errors.push(`${label} issue detail 不能为空`);
    if (issue.page === 0) errors.push(`${label} issue page 必须是正整数`);
  });
}

/** 把一次提取产生的全部 upsert 送进 native 同款校验，列出前几条错误。 */
function assertUpsertContract(name, upserts) {
  const errors = [];
  upserts.forEach((upsert, index) => checkExtractionUpsert(upsert, `${name} upsert#${index + 1}`, errors));
  return ok(`${name} 的 upsert 满足 native 契约`, errors.length === 0, errors.slice(0, 4).join("；"));
}

/**
 * 一个可编程的 PdfJsAdapter：只实现提取器真正用到的边界，用来覆盖真实
 * pdf.js 夹具覆盖不到的风险路径（大纲未覆盖首页、页面读取失败等）。
 */
function fakePdfJs({ numPages, outline = null, failingPages = [], itemsFor = () => [] }) {
  const failing = new Set(failingPages);
  const page = (number) => ({
    async getTextContent() {
      if (failing.has(number)) throw new Error(`第 ${number} 页读取失败`);
      return { items: itemsFor(number) };
    },
    getViewport() {
      return {
        width: 612,
        height: 792,
        convertToViewportRectangle: ([x0, y0, x1, y1]) => [x0, y0, x1, y1],
      };
    },
    cleanup() {},
  });
  return {
    numPages,
    getDocument: () => ({
      promise: Promise.resolve({
        numPages,
        getOutline: async () => outline,
        getDestination: async () => [1, {}, 1],
        getPage: async (number) => page(number),
        destroy: async () => {},
      }),
      destroy: async () => {},
    }),
  };
}

function fakePdfItem(str, offset) {
  return { str, hasEOL: false, transform: [1, 0, 0, 1, offset, 10], width: Math.max(1, str.length), height: 12 };
}

console.log("\nKnowledge extraction\n");

const markdownPath = join(textFixtures, "aurora-tidal-mapping.md");
const markdownText = readFileSync(markdownPath, "utf8");
const mdAdapter = fixtureTransport({ text: { [markdownPath]: markdownText } });
const mdResult = await extraction.extractDocument(markdownPath, { transport: mdAdapter.transport, collectResult: true });
ok("Markdown produces rendered DOM text", mdResult.document.format === "markdown" && mdResult.document.sections.length >= 5);
ok("Markdown keeps heading hierarchy", mdResult.document.sections.some((section) => section.headingPath.join("/") === "Tidal Mapping in Aurora Estuaries/2. Definition"));
ok("Markdown uses rendered offsets", mdResult.document.chunks.every((chunk) => chunk.locator.quote === chunk.text && chunk.locator.end <= mdResult.document.sections.at(-1).range.end));
ok("Markdown does not extract image markup", !mdResult.document.chunks.some((chunk) => /<img|javascript:/iu.test(chunk.text)));
const mdChunks = mdResult.document.chunks.slice().sort((a, b) => a.locator.start - b.locator.start);
ok("Markdown segments cover canonical rendered text continuously", mdChunks.length > 0 && mdChunks[0].locator.start === 0 && mdChunks.every((chunk, index) => index === 0 || mdChunks[index - 1].locator.end === chunk.locator.start));
const preservedKind = await extraction.extractDocument(markdownPath, { transport: mdAdapter.transport, existing: { ...mdResult.document, sourceKind: "personalNote" }, collectResult: true });
ok("existing sourceKind survives a resumed extraction", preservedKind.document.sourceKind === "personalNote");
assertUpsertContract("aurora-tidal-mapping.md", mdResult.upserts);
assertUpsertContract("aurora-tidal-mapping.md 续跑", preservedKind.upserts);

// 代理对切分：第二段的 suffix 窗口（64 个 UTF-16 单元）会落在某个 emoji 的
// 高代理项上，取窗若不做边界对齐就会产生孤立代理项，serde_json 整次拒收。
const emoji = "🌊";
const surrogateText = `${emoji.repeat(40)}\n\n${emoji.repeat(39)}ZZ\n\nZ${emoji.repeat(40)}\n`;
const surrogatePath = join(textFixtures, "surrogate-window.txt");
const surrogateAdapter = fixtureTransport({ text: { [surrogatePath]: surrogateText } });
const surrogateResult = await extraction.extractDocument(surrogatePath, { transport: surrogateAdapter.transport, collectResult: true });
assertUpsertContract("代理对窗口 TXT", surrogateResult.upserts);
ok("emoji 上下文窗口不产生孤立代理项", !hasLoneSurrogate(surrogateResult.document.chunks.map((chunk) => `${chunk.locator.prefix}${chunk.locator.quote}${chunk.locator.suffix}`).join("")));
ok("emoji 上下文窗口长度保持在契约上限内", surrogateResult.document.chunks.every((chunk) => chunk.locator.prefix.length <= 65 && chunk.locator.suffix.length <= 65));
ok("emoji 段落的 quote 与正文偏移一致", surrogateResult.document.chunks.every((chunk) => surrogateText.slice(chunk.locator.start, chunk.locator.end) === chunk.text));

// KL-01 / KL-03 / TS-05：前言 + 首个标题是 H3 + 跳级 + 真的含图片与 javascript: 的输入。
const riskMarkdown = [
  "前言：这是一段没有标题的中文引言，用来检查首标题之前的正文块有没有自己的节。🌊🌊",
  "",
  "![示意图](assets/aurora.png)",
  "",
  "<img src=\"x\" onerror=\"alert(1)\">",
  "",
  "[点我](javascript:alert(1))",
  "",
  "### 第三章 直接从三级标题开始",
  "",
  "三级标题下面的正文。",
  "",
  "## 1. 回到二级",
  "",
  "二级标题下面的正文。",
  "",
  "# 顶层标题",
  "",
  "跳级之后的正文。",
  "",
].join("\n");
const riskMarkdownPath = join(textFixtures, "preface-h3-markup.md");
const riskAdapter = fixtureTransport({ text: { [riskMarkdownPath]: riskMarkdown } });
const riskResult = await extraction.extractDocument(riskMarkdownPath, { transport: riskAdapter.transport, collectResult: true });
assertUpsertContract("前言 + H3 + 跳级 Markdown", riskResult.upserts);
ok("风险夹具本身含图片标记与 javascript: 前提", /!\[|<img|javascript:/u.test(riskMarkdown));
ok("前言块被分配到真实存在的 markdown-document 节", riskResult.document.sections.some((section) => section.id === "markdown-document") && riskResult.document.chunks.filter((chunk) => /^前言/iu.test(chunk.text)).every((chunk) => chunk.sectionId === "markdown-document"));
ok("跳级标题的 headingPath 不含空洞", riskResult.document.sections.every((section) => JSON.parse(JSON.stringify(section.headingPath)).every((item) => typeof item === "string" && item.length > 0)));
ok("首个标题为 H3 时 headingPath 只含真实祖先", riskResult.document.sections.find((section) => section.heading.startsWith("第三章"))?.headingPath.join("/") === "第三章 直接从三级标题开始");
ok("H1→H3 跳级后 headingPath 保持父子关系", riskResult.document.sections.every((section) => section.headingPath.length <= 2));
ok("Markdown 丢弃图片标记与 javascript: 链接", !riskResult.document.chunks.some((chunk) => /<img|javascript:|onerror=/iu.test(chunk.text)));

const textPath = join(textFixtures, "quiet-harbor-crop.txt");
const textValue = readFileSync(textPath, "utf8");
const txtAdapter = fixtureTransport({ text: { [textPath]: textValue } });
const txtResult = await extraction.extractDocument(textPath, { transport: txtAdapter.transport, collectResult: true });
ok("TXT preserves original UTF-16 text", txtResult.document.sections[0]?.renderedText === textValue);
ok("TXT keeps Chinese and English offsets", txtResult.document.chunks.some((chunk) => chunk.text.includes("回潮阈值")) && txtResult.document.chunks.every((chunk) => chunk.locator.quote === chunk.text));
ok("TXT segments retain paragraph gaps in the canonical stream", txtResult.document.chunks.slice().sort((a, b) => a.locator.start - b.locator.start).map((chunk) => chunk.text).join("") === textValue);
assertUpsertContract("quiet-harbor-crop.txt", txtResult.upserts);

// KL-09：解码整文件时不要同时留着完整 base64、完整 binary string 和完整 bytes。
const memoryBytes = Buffer.from(Array.from({ length: 300_003 }, (_, index) => index % 251));
const memoryBase64 = memoryBytes.toString("base64");
const decodedBytes = extraction.decodeBase64(memoryBase64);
ok("分块 base64 解码结果与一次性解码一致", decodedBytes.length === memoryBytes.length && Buffer.from(decodedBytes).equals(memoryBytes));
ok("分块 base64 解码结果独占整块 buffer", decodedBytes.byteOffset === 0 && decodedBytes.byteLength === decodedBytes.buffer.byteLength);
ok("sha256Hex 对解码结果与源码一致", await extraction.sha256Hex(decodedBytes) === await extraction.sha256Hex(memoryBytes));

const nativePath = join(pdfFixtures, "native-lumen-observatory.pdf");
const nativeAdapter = fixtureTransport({});
const nativeResult = await extraction.extractDocument(nativePath, {
  transport: nativeAdapter.transport,
  pdfjs,
  collectResult: true,
});
ok("real pdf.js parses every native PDF page", nativeResult.document.pages.length === 3 && nativeResult.document.pages.slice(0, 2).every((page) => page.status.kind === "ready"));
ok("native PDF keeps exact page text offsets", assertLocator(nativeResult.document));
ok("native PDF segments carry real PDF rectangles", nativeResult.document.pages.every((page) => page.segments.some((segment) => segment.pdfRects.length > 0)));
ok("native PDF includes known evidence", nativeResult.document.pages[0]?.renderedText.includes("A lumen corridor is the ratio"));
ok("native PDF does not OCR pages without images", nativeAdapter.calls() === 0);

const orbitPath = join(pdfFixtures, "mixed-orbit-gardens.pdf");
const orbitAdapter = fixtureTransport({ ocrLines: ["The ratio is valid only after the matte tile has been dampened for ten minutes."] });
const orbitResult = await extraction.extractDocument(orbitPath, { transport: orbitAdapter.transport, pdfjs, collectResult: true });
ok("mixed PDF vector chart is reported as a layout limitation", orbitResult.document.pages[2]?.status.kind === "partial");

const scanPath = join(pdfFixtures, "scanned-river-glyphs.pdf");
const scanAdapter = fixtureTransport({ ocrLines: [
  "The river glyph score is a visual comparison against the same bank at low water.",
  "A score above 4 is meaningful only when the bank is dry and the camera angle is unchanged.",
] });
const scanResult = await extraction.extractDocument(scanPath, {
  transport: scanAdapter.transport,
  pdfjs,
  collectResult: true,
});
ok("real pdf.js visits every scan page", scanResult.document.pages.length === 2 && scanAdapter.calls() === 2);
ok("scan pages retain OCR source and rectangles", scanResult.document.pages.every((page) => page.textSource === "ocr" && page.segments.some((segment) => segment.textSource === "ocr" && segment.pdfRects.length === 1)));
assertUpsertContract("native-lumen-observatory.pdf", nativeResult.upserts);
assertUpsertContract("mixed-orbit-gardens.pdf", orbitResult.upserts);
assertUpsertContract("scanned-river-glyphs.pdf", scanResult.upserts);

// KL-08：OCR 识别已经成功，只是缓存写失败。页面状态不能因此变成 OCR 不可用，
// 否则「状态 partial + 正文里带着 OCR 文字」互相矛盾。
const cacheFailAdapter = fixtureTransport({
  ocrLines: [
    "The river glyph score is a visual comparison against the same bank at low water.",
    "A score above 4 is meaningful only when the bank is dry and the camera angle is unchanged.",
  ],
  failOcrCacheWrite: true,
});
const cacheFailResult = await extraction.extractDocument(scanPath, {
  transport: cacheFailAdapter.transport,
  pdfjs,
  collectResult: true,
});
assertUpsertContract("OCR 缓存写失败的扫描件", cacheFailResult.upserts);
ok("OCR 缓存写失败不会把页面标成 OCR 不可用", cacheFailResult.document.pages.every((page) => page.status.kind === "ready"));
const cacheFailText = cacheFailResult.document.pages.map((page) => page.renderedText).join("");
ok("OCR 缓存写失败时正文仍使用 OCR 结果", cacheFailResult.document.pages.every((page) => page.textSource === "ocr" && page.renderedText.length > 0) && cacheFailText.includes("river glyph score") && cacheFailText.includes("A score above 4"));
ok("OCR 缓存写失败不会伪造 ocrUnavailable 问题", cacheFailResult.upserts.every((upsert) => upsert.issues.every((issue) => issue.kind !== "ocrUnavailable")));

// KL-15：缓存读取失败只代表缓存不可用，不能把页面当成 OCR 不可用而跳过
// 真正的识别；识别成功后仍应得到正文和 ready 状态。
const cacheReadFailAdapter = fixtureTransport({
  ocrLines: [
    "The river glyph score is recovered after a cache read failure.",
    "Recognition still runs when the OCR cache cannot be read.",
  ],
  failOcrCacheRead: true,
});
const cacheReadFailResult = await extraction.extractDocument(scanPath, {
  transport: cacheReadFailAdapter.transport,
  pdfjs,
  collectResult: true,
});
assertUpsertContract("OCR 缓存读失败的扫描件", cacheReadFailResult.upserts);
ok("OCR 缓存读失败后仍执行识别", cacheReadFailAdapter.calls() === 2);
ok("OCR 缓存读失败不会把页面标成 OCR 不可用", cacheReadFailResult.document.pages.every((page) => page.status.kind === "ready"));
ok("OCR 缓存读失败时正文仍使用 OCR 结果", cacheReadFailResult.document.pages.every((page) => page.textSource === "ocr" && page.renderedText.length > 0)
  && cacheReadFailResult.upserts.every((upsert) => upsert.issues.every((issue) => issue.kind !== "ocrUnavailable")));

// KL-02：大纲从第 2 页开始，第 1 页回退成 pdf-page-1。首个 upsert 必须同时
// 带上当前页的节，否则 segment 引用的 section 不在本次 upsert 里。
const outlinePath = "/outline/uncovered-first-page.pdf";
const outlineAdapter = fixtureTransport({ binaries: { [outlinePath]: Buffer.from("fake pdf bytes") } });
const outlinePdf = fakePdfJs({
  numPages: 3,
  outline: [{ title: "第 1 章", dest: "chapter-1", items: [] }],
  itemsFor: (page) => [fakePdfItem(`第 ${page} 页的正文内容。`, 10)],
});
const outlineResult = await extraction.extractDocument(outlinePath, {
  transport: outlineAdapter.transport,
  pdfjs: outlinePdf,
  collectResult: true,
});
assertUpsertContract("大纲未覆盖首页的 PDF", outlineResult.upserts);
ok("首个 upsert 带上当前页回退出来的节", outlineResult.upserts[0].sections.some((section) => section.id === "pdf-page-1") && outlineResult.upserts[0].segments.every((segment) => segment.sectionId === "pdf-page-1"));
ok("大纲覆盖的页面仍使用大纲节", outlineResult.document.pages.slice(1).every((page) => page.segments.every((segment) => String(segment.sectionId).startsWith("pdf-section-"))));

// KL-02 的规模保护：一个节覆盖超过 1000 页时必须拆分，否则整次 upsert 被拒。
const wideOutlinePath = "/outline/wide-section.pdf";
const wideOutlineAdapter = fixtureTransport({ binaries: { [wideOutlinePath]: Buffer.from("fake pdf bytes") } });
const wideOutlinePdf = fakePdfJs({
  numPages: 1200,
  outline: [{ title: "整本书", dest: "whole", items: [] }],
  itemsFor: (page) => [fakePdfItem(`第 ${page} 页。`, 10)],
});
const wideOutlineResult = await extraction.extractDocument(wideOutlinePath, {
  transport: wideOutlineAdapter.transport,
  pdfjs: wideOutlinePdf,
  collectResult: true,
});
assertUpsertContract("超大章节的 PDF", wideOutlineResult.upserts);
ok("单节页数不超过 native 上限", wideOutlineResult.upserts.every((upsert) => upsert.sections.every((section) => section.pageNumbers.length <= 1_000)));

// KL-06：续跑只带本次 issues 时，native 会把本轮还没碰到的历史 partial 页
// 重算成 ready，前端随后就会跳过它们，缺口永久丢失。
const resumePath = "/resume/partial-pages.pdf";
const resumeAdapter = fixtureTransport({ binaries: { [resumePath]: Buffer.from("fake pdf bytes") } });
const resumePdf = fakePdfJs({
  numPages: 4,
  itemsFor: (page) => [fakePdfItem(`第 ${page} 页的正文。`, 10)],
});
const resumeBaseline = await extraction.extractDocument(resumePath, {
  transport: resumeAdapter.transport,
  pdfjs: resumePdf,
  collectResult: true,
});
const staleIssues = ["ocrUnavailable", "layout"].map((reason) => ({
  kind: "ocrUnavailable",
  page: reason === "ocrUnavailable" ? 3 : 4,
  detail: `第 ${reason === "ocrUnavailable" ? 3 : 4} 页上一次提取留下的缺口`,
  retryable: true,
}));
const resumeExisting = {
  ...resumeBaseline.document,
  pages: resumeBaseline.document.pages.map((page) => (page.page === 3 || page.page === 4
    ? { ...page, status: { kind: "partial", reason: "ocrUnavailable", detail: staleIssues.find((issue) => issue.page === page.page).detail } }
    : page)),
  status: { kind: "partial", reason: "extractionFailure", detail: "上一次提取留下缺口", retryable: true },
};
const resumeController = new AbortController();
const resumeUpserts = [];
let resumeError = null;
try {
  await extraction.extractDocument(resumePath, {
    transport: resumeAdapter.transport,
    pdfjs: resumePdf,
    collectResult: true,
    existing: resumeExisting,
    resumeIssues: staleIssues,
    onUpsert: (upsert) => { resumeUpserts.push(upsert); },
    onProgress: (next) => { if (next.kind === "page" && next.currentPage === 3) resumeController.abort(); },
    signal: resumeController.signal,
  });
} catch (error) {
  resumeError = error;
}
ok("续跑在到达该页之前仍带上历史页的问题", resumeError?.code === "aborted"
  && resumeUpserts.length > 0 && resumeUpserts.every((upsert) => upsert.issues.some((issue) => issue.page === 4)));
assertUpsertContract("续跑的 partial 页", resumeUpserts);

// 段落边界正好切在代理对中间时，两端的引文都不能只取半个 emoji，
// 被上一个段落完全吸收的那一段也不能留下空 quote（native 会拒收）。
const splitPath = "/pdf/split-surrogate-run.pdf";
const splitAdapter = fixtureTransport({ binaries: { [splitPath]: Buffer.from("fake pdf bytes") } });
const wave = "🌊";
const splitPdf = fakePdfJs({
  numPages: 1,
  // 两个文本运行各自只带代理对的一半：真实来源不会这么做，但提取器必须兜住。
  itemsFor: () => [fakePdfItem(wave.slice(0, 1), 10), fakePdfItem(wave.slice(1), 20)],
});
const splitResult = await extraction.extractDocument(splitPath, {
  transport: splitAdapter.transport,
  pdfjs: splitPdf,
  collectResult: true,
});
assertUpsertContract("切在代理对中间的 PDF 段落", splitResult.upserts);
ok("切在代理对中间的段落仍然给出非空引文", splitResult.document.pages[0].segments.length > 0 && splitResult.document.pages[0].segments.every((segment) => segment.locator.quote.length > 0));
ok("切在代理对中间的段落仍然覆盖完整文本", splitResult.document.pages[0].segments.map((segment) => segment.text).join("") === wave);

const mixed = extraction.mergePdfTextAndOcr("native sentence", {
  version: 1,
  width: 100,
  height: 100,
  lines: [
    { text: "native sentence", confidence: 0.99, rect: { x: 0.1, y: 0.1, width: 0.4, height: 0.05 } },
    { text: "image sentence", confidence: 0.91, rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 } },
  ],
});
ok("mixed text deduplicates native OCR overlap", mixed.text === "native sentenceimage sentence" && mixed.spans.length === 2);
ok("mixed text marks OCR suffix", mixed.spans[1]?.source === "ocr" && mixed.spans[1].start === "native sentence".length);
ok("vector layout detector catches dense drawing ops", extraction.hasComplexVectorLayout({ fnArray: Array.from({ length: 22 }, () => 91) }, pdfjs.OPS));

const controller = new AbortController();
controller.abort();
let aborted = false;
try {
  await extraction.extractDocument(textPath, { transport: txtAdapter.transport, signal: controller.signal });
} catch (error) {
  aborted = error?.code === "aborted";
}
ok("cancel before extraction is explicit", aborted);

// Verify the service's typed transport and single-worker queue independently
// of native IPC. The adapter keeps only the upserted state and exposes active
// count, which catches accidental parallel processing.
const servicePath = join(ROOT, "src/lib/knowledgeService.ts");
const storeState = new Map();
const pendingPaths = [];
let active = 0;
let maxActive = 0;
let upsertCount = 0;
const serviceStore = {
  async knowledgeEnsureDocument(path) {
    const existing = [...storeState.values()].find((item) => item.path === path);
    if (!existing) pendingPaths.push(path);
    return existing ?? null;
  },
  async knowledgePendingDocuments() { return []; },
  async knowledgeReadDocument(id) { return storeState.get(id) ?? null; },
  async knowledgeUpsertDocument(upsert) {
    upsertCount += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const current = storeState.get(upsert.documentId) ?? {
      contractVersion: 1,
      id: upsert.documentId,
      path: pendingPaths.shift() ?? markdownPath,
      name: "fixture",
      format: "text",
      hash: upsert.documentHash,
      extractionVersion: upsert.extractionVersion,
      status: { kind: "extracting", completedSegments: 0, totalSegments: null },
      pages: [],
      sections: [],
      chunks: [],
      limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
    };
    current.hash = upsert.documentHash;
    current.extractionVersion = upsert.extractionVersion;
    current.status = upsert.complete ? { kind: "ready" } : { kind: "extracting", completedSegments: upsert.segments.length, totalSegments: null };
    current.sections = [...current.sections, ...upsert.sections].filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index);
    storeState.set(upsert.documentId, current);
    active -= 1;
  },
  async knowledgeFailDocument() {},
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const serviceExtraction = compileModule(extractionPath, { "./api": { api: fakeApi }, "./markdownSanitize": markdownSanitize, "./markdownExtensions": compileModule(join(ROOT, "src/lib/markdownExtensions.ts"), {}) });
const service = compileModule(servicePath, { "./api": { api: fakeApi }, "./documentExtraction": serviceExtraction });
const emptyService = new service.KnowledgeService({ store: serviceStore, extraction: txtAdapter.transport, autoStart: true, syncIntervalMs: 0 });
emptyService.start();
await new Promise((resolve) => setTimeout(resolve, 0));
let lateCompleted = false;
let lateError = null;
try {
  const late = await Promise.race([
    emptyService.ensureDocument("/late/after-empty-drain.txt"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("late ensure timeout")), 1_000)),
  ]);
  lateCompleted = late.status.kind === "ready";
} catch (error) {
  lateError = error;
  lateCompleted = false;
}
ok("late ensure runs after an empty queue drain", lateCompleted && !lateError, String(lateError?.message ?? ""));
emptyService.stop();
const pauseService = new service.KnowledgeService({ store: serviceStore, extraction: txtAdapter.transport, autoStart: false, syncIntervalMs: 0 });
pauseService.start();
pauseService.pause();
pauseService.start();
ok("重复 start 不会解除用户手动暂停", pauseService.status().state === "paused" && pauseService.status().pauseRequested === true);
pauseService.resume();
ok("显式 resume 才会解除手动暂停", pauseService.status().state === "running" && pauseService.status().pauseRequested === false);
pauseService.stop();
const knowledge = new service.KnowledgeService({ store: serviceStore, extraction: txtAdapter.transport, autoStart: true, syncIntervalMs: 0 });
const one = knowledge.ensureDocument(textPath);
const two = knowledge.ensureDocument(markdownPath);
await Promise.all([one, two]);
ok("global queue processes one document at a time", maxActive === 1);
ok("queue returns to idle after documents finish", knowledge.status().currentPath === null && knowledge.status().pendingPaths.length === 0);
const beforeReadyEnsure = upsertCount;
await knowledge.ensureDocument(textPath);
ok("ready document is returned without duplicate extraction", upsertCount === beforeReadyEnsure);

const libraryPath = "/library/pending.txt";
const libraryDocument = {
  contractVersion: 1,
  id: "library-document",
  path: libraryPath,
  name: "pending.txt",
  format: "text",
  hash: "c".repeat(64),
  sourceKind: "unlabeled",
  extractionVersion: null,
  status: { kind: "pending" },
  pages: [],
  sections: [],
  chunks: [],
  limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
};
let libraryPaused = false;
let libraryRemoved = false;
let secondLibraryActive = false;
let blockLibraryRead = true;
let libraryReadStartedResolve;
let releaseLibraryRead;
let libraryReadStarted = new Promise((resolve) => { libraryReadStartedResolve = resolve; });
let libraryReadGate = new Promise((resolve) => { releaseLibraryRead = resolve; });
const librarySummary = () => ({
  contractVersion: 1,
  id: libraryDocument.id,
  path: libraryDocument.path,
  name: libraryDocument.name,
  format: libraryDocument.format,
  hash: libraryDocument.hash,
  sourceKind: libraryDocument.sourceKind,
  extractionVersion: libraryDocument.extractionVersion,
  status: libraryDocument.status,
  pageCount: null,
  sectionCount: libraryDocument.sections.length,
  chunkCount: libraryDocument.chunks.length,
  limits: libraryDocument.limits,
});
const libraryStore = {
  async knowledgeEnsureDocument(path) { return path === libraryPath ? libraryDocument : null; },
  async knowledgePendingDocuments() { return libraryRemoved ? [] : [librarySummary()]; },
  async knowledgeReadDocument(id) { return id === libraryDocument.id ? libraryDocument : null; },
  async knowledgeUpsertDocument() { libraryDocument.status = { kind: "ready" }; libraryDocument.extractionVersion = "oneomi-knowledge-extraction-v2"; },
  async knowledgeFailDocument() { libraryDocument.status = { kind: "failed", error: "test", retryable: true }; },
  async knowledgeLibraries() {
    if (libraryRemoved) return [];
    const base = { contractVersion: 1, root: "/library", name: "Library", exclusions: [], scan: { kind: "ready", counts: { discoveredFiles: 1, supportedFiles: 1, processedFiles: 0, failedFiles: 0 } }, scopeVersionHash: "scope", limits: { maxDepth: null, maxFiles: null, maxBytes: null, truncated: false, reasons: [] } };
    return [{ ...base, id: "library", paused: libraryPaused }, ...(secondLibraryActive ? [{ ...base, id: "library-active", paused: false }] : [])];
  },
  async knowledgeDocuments() { return libraryRemoved ? [] : [librarySummary()]; },
};
const libraryTransport = {
  ...txtAdapter.transport,
  readTextFile: async (path) => {
    if (path === libraryPath && blockLibraryRead) {
      libraryReadStartedResolve?.();
      await libraryReadGate;
    }
    return { path, size: 18, lines: 1, text: "library text" };
  },
};
const libraryService = new service.KnowledgeService({ store: libraryStore, extraction: libraryTransport, autoStart: false, syncIntervalMs: 20 });
libraryService.start();
await libraryReadStarted;
await libraryService.refresh();
ok("refresh returns while extraction is blocked", libraryDocument.status.kind === "pending");
libraryPaused = true;
await libraryService.refresh();
releaseLibraryRead?.();
await waitFor("paused library is reflected in queue status", () => {
  const status = libraryService.status();
  return status.state === "running" && status.currentPath === null && status.pendingPaths.includes(libraryPath);
});
ok("paused library pauses only its background job", libraryService.status().state === "running" && libraryService.status().currentPath === null && libraryService.status().pendingPaths.includes(libraryPath));
libraryPaused = false;
blockLibraryRead = false;
libraryService.stop();
libraryService.start();
await waitFor("unpaused library extraction", () => libraryDocument.status.kind === "ready");
ok("unpausing library resumes its pending job", libraryDocument.status.kind === "ready");
libraryService.stop();
libraryDocument.status = { kind: "pending" };
libraryDocument.extractionVersion = null;
libraryRemoved = false;
libraryPaused = false;
secondLibraryActive = true;
blockLibraryRead = true;
libraryReadStarted = new Promise((resolve) => { libraryReadStartedResolve = resolve; });
libraryReadGate = new Promise((resolve) => { releaseLibraryRead = resolve; });
libraryService.start();
await libraryReadStarted;
await libraryService.refresh();
releaseLibraryRead?.();
await waitFor("sibling library extraction", () => libraryDocument.status.kind === "ready");
ok("a running sibling library keeps a shared path active", libraryDocument.status.kind === "ready");
libraryService.stop();
libraryDocument.status = { kind: "pending" };
libraryDocument.extractionVersion = null;
libraryRemoved = false;
secondLibraryActive = false;
blockLibraryRead = true;
libraryReadStarted = new Promise((resolve) => { libraryReadStartedResolve = resolve; });
libraryReadGate = new Promise((resolve) => { releaseLibraryRead = resolve; });
libraryService.start();
await libraryReadStarted;
libraryRemoved = true;
await libraryService.refresh();
releaseLibraryRead?.();
await waitFor("removed library queue reconciliation", () => {
  const status = libraryService.status();
  return status.currentPath === null && !status.pendingPaths.includes(libraryPath);
});
ok("removed library clears non-explicit queued work", libraryService.status().currentPath === null && !libraryService.status().pendingPaths.includes(libraryPath));
libraryService.stop();

const retryPath = "/retry/permanent.txt";
let retryAttempts = 0;
const retrySummary = {
  contractVersion: 1,
  id: "retry-document",
  path: retryPath,
  name: "permanent.txt",
  format: "text",
  hash: "d".repeat(64),
  sourceKind: "unlabeled",
  extractionVersion: null,
  status: { kind: "failed", error: "permanent", retryable: true },
  pageCount: null,
  sectionCount: 0,
  chunkCount: 0,
  limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
};
const retryStore = {
  async knowledgeEnsureDocument() { retryAttempts += 1; return null; },
  async knowledgePendingDocuments() { return [retrySummary]; },
  async knowledgeReadDocument() { return null; },
  async knowledgeUpsertDocument() { retryAttempts += 1; throw new Error("permanent extraction error"); },
  async knowledgeFailDocument() {},
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const retryTransport = { ...txtAdapter.transport, readTextFile: async (path) => ({ path, size: 8, lines: 1, text: "retry me" }) };
const retryService = new service.KnowledgeService({ store: retryStore, extraction: retryTransport, autoStart: false, syncIntervalMs: 10 });
retryService.start();
await waitFor("retryable failure cap", () => retryService.failureCounts?.get(retryPath) === 3);
retryService.stop();
ok("permanent retryable failures are capped", retryAttempts <= 6 && retryService.failureCounts?.get(retryPath) === 3);

// 窗口不可见时周期同步停下，回到前台立即补一次。每轮同步都要遍历目录并写库，
// 最小化的应用不该每 30 秒做一遍。
{
  let syncRounds = 0;
  const idleStore = { ...retryStore, async knowledgePendingDocuments() { return []; }, async knowledgeLibraries() { syncRounds += 1; return []; } };
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  const idleService = new service.KnowledgeService({ store: idleStore, extraction: txtAdapter.transport, autoStart: false, syncIntervalMs: 10 });
  idleService.start();
  await waitFor("visible window keeps syncing", () => syncRounds >= 3);
  visibility = "hidden";
  await new Promise((resolve) => setTimeout(resolve, 30));
  const roundsWhenHidden = syncRounds;
  await new Promise((resolve) => setTimeout(resolve, 80));
  ok("窗口不可见时不做周期同步", syncRounds === roundsWhenHidden, `${roundsWhenHidden} → ${syncRounds}`);
  visibility = "visible";
  document.dispatchEvent(new window.Event("visibilitychange"));
  await waitFor("becoming visible syncs at once", () => syncRounds > roundsWhenHidden);
  ok("回到前台立即补一次同步", syncRounds > roundsWhenHidden);
  idleService.stop();
  const roundsAfterStop = syncRounds;
  document.dispatchEvent(new window.Event("visibilitychange"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  ok("停止后不再响应可见性变化", syncRounds === roundsAfterStop);
  delete document.visibilityState;
}

// KL-13：提取完成后必须从 native 读回最终文档；读回为空时不能把内存里的
// ready 对象冒充落库成功返回给调用方。
const readbackStore = {
  async knowledgeEnsureDocument() { return null; },
  async knowledgePendingDocuments() { return []; },
  async knowledgeReadDocument() { return null; },
  async knowledgeUpsertDocument() {},
  async knowledgeFailDocument() {},
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const readbackService = new service.KnowledgeService({ store: readbackStore, extraction: txtAdapter.transport, autoStart: true, syncIntervalMs: 0 });
let readbackError = null;
try {
  await readbackService.ensureDocument(textPath);
} catch (error) {
  readbackError = error;
}
ok("提取结果读回为空时拒绝返回伪造成功", /未能从知识库读回/.test(String(readbackError?.message ?? "")));
readbackService.stop();

// KL-14：独立 pending 文档列表读失败时，不能把已有在途任务当成已删除。
const inventoryFailurePath = "/inventory-failure/pending.txt";
const inventorySummary = {
  contractVersion: 1,
  id: "inventory-failure-document",
  path: inventoryFailurePath,
  name: "pending.txt",
  format: "text",
  hash: "e".repeat(64),
  sourceKind: "unlabeled",
  extractionVersion: null,
  status: { kind: "pending" },
  pageCount: null,
  sectionCount: 0,
  chunkCount: 0,
  limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
};
let failInventoryReads = false;
let inventoryReadStartedResolve;
let releaseInventoryRead;
const inventoryReadStarted = new Promise((resolve) => { inventoryReadStartedResolve = resolve; });
const inventoryReadGate = new Promise((resolve) => { releaseInventoryRead = resolve; });
const inventoryFailureStore = {
  async knowledgeEnsureDocument() { return null; },
  async knowledgePendingDocuments() {
    if (failInventoryReads) throw new Error("临时无法读取 pending 文档列表");
    return [inventorySummary];
  },
  async knowledgeReadDocument() { return null; },
  async knowledgeUpsertDocument() {},
  async knowledgeFailDocument() {},
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const inventoryTransport = {
  ...txtAdapter.transport,
  readTextFile: async (path) => {
    if (path === inventoryFailurePath) {
      inventoryReadStartedResolve?.();
      await inventoryReadGate;
    }
    return { path, size: 14, lines: 1, text: "inventory hold" };
  },
};
const inventoryFailureService = new service.KnowledgeService({ store: inventoryFailureStore, extraction: inventoryTransport, autoStart: false, syncIntervalMs: 0 });
inventoryFailureService.start();
await inventoryReadStarted;
failInventoryReads = true;
await inventoryFailureService.refresh();
ok("pending 文档列表读取失败时保留已有在途任务", inventoryFailureService.status().currentPath === inventoryFailurePath);
releaseInventoryRead?.();
await waitFor("inventory failure job cleanup", () => inventoryFailureService.status().currentPath === null);
inventoryFailureService.stop();

const cancelPath = join(textFixtures, "cancel.txt");
let releaseCancelRead;
const cancelTransport = {
  ...txtAdapter.transport,
  readTextFile: async (path) => {
    if (path === cancelPath) await new Promise((resolve) => { releaseCancelRead = resolve; });
    return { path, size: 0, lines: 1, text: "cancel me" };
  },
};
const cancelService = new service.KnowledgeService({ store: serviceStore, extraction: cancelTransport, autoStart: true, syncIntervalMs: 0 });
const cancelPromise = cancelService.ensureDocument(cancelPath);
await Promise.resolve();
cancelService.stop();
let stopRejected = false;
try { await cancelPromise; } catch (error) { stopRejected = error?.code === "aborted"; }
ok("stopping the queue settles waiting callers", stopRejected);
releaseCancelRead?.();

let releaseDeferredEnsure;
let deferredEnsureCalls = 0;
let deferredExtractCalls = 0;
const deferredEnsureGate = new Promise((resolve) => { releaseDeferredEnsure = resolve; });
const deferredStore = {
  async knowledgeEnsureDocument() { deferredEnsureCalls += 1; await deferredEnsureGate; return null; },
  async knowledgePendingDocuments() { return []; },
  async knowledgeReadDocument() { deferredExtractCalls += 1; return null; },
  async knowledgeUpsertDocument() { deferredExtractCalls += 1; },
  async knowledgeFailDocument() { deferredExtractCalls += 1; },
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const deferredService = new service.KnowledgeService({ store: deferredStore, extraction: txtAdapter.transport, autoStart: true, syncIntervalMs: 0 });
const deferredController = new AbortController();
const deferredPromise = deferredService.ensureDocument("/deferred/abort.txt", { signal: deferredController.signal });
await Promise.resolve();
deferredController.abort();
releaseDeferredEnsure?.();
let deferredRejected = false;
try { await deferredPromise; } catch (error) { deferredRejected = error?.code === "aborted"; }
ok("abort during native ensure rejects without creating extraction", deferredRejected && deferredEnsureCalls === 1 && deferredExtractCalls === 0);
deferredService.stop();

// KL-05：最后一个 waiter 取消后，current 上的任务已被置为 cancelled 并移出
// jobs。此时再次 ensureDocument 不能挂到这个已取消的任务上，否则旧 runJob
// 直接 return，等待者的 Promise 永久挂起。
const reenterPath = "/reenter/after-cancel.txt";
let releaseReenterEnsure;
let reenterEnsureCalls = 0;
const reenterGate = new Promise((resolve) => { releaseReenterEnsure = resolve; });
const reenterStore = {
  async knowledgeEnsureDocument() {
    reenterEnsureCalls += 1;
    if (reenterEnsureCalls === 2) await reenterGate;
    return null;
  },
  async knowledgePendingDocuments() { return []; },
  async knowledgeReadDocument(id) {
    return { id, path: reenterPath, status: { kind: "ready" } };
  },
  async knowledgeUpsertDocument() {},
  async knowledgeFailDocument() {},
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const reenterTransport = { ...txtAdapter.transport, readTextFile: async (path) => ({ path, size: 7, lines: 1, text: "reenter" }) };
const reenterService = new service.KnowledgeService({ store: reenterStore, extraction: reenterTransport, autoStart: true, syncIntervalMs: 0 });
const reenterController = new AbortController();
const reenterFirst = reenterService.ensureDocument(reenterPath, { signal: reenterController.signal });
const reenterFirstOutcome = reenterFirst.then(() => null, (error) => error);
await waitFor("首次 reenter ensure 进入 native ensure", () => reenterEnsureCalls >= 1);
reenterController.abort();
const reenterSecond = reenterService.ensureDocument(reenterPath);
releaseReenterEnsure?.();
const reenterOutcome = await Promise.race([
  reenterSecond.then(() => "resolved", (error) => (error?.code === "aborted" ? "aborted" : "rejected")),
  new Promise((resolve) => setTimeout(() => resolve("hung"), 1_000)),
]);
ok("取消后重新 ensure 不会永久挂起", reenterOutcome !== "hung", reenterOutcome);
ok("取消后重新 ensure 会重新执行提取", reenterOutcome === "resolved"
  && reenterEnsureCalls >= 3 && (await reenterFirstOutcome)?.code === "aborted",
JSON.stringify({ outcome: reenterOutcome, ensureCalls: reenterEnsureCalls, first: (await reenterFirstOutcome)?.code }));
reenterService.stop();

// KL-11：stop() 必须把在途任务移出 jobs，否则 start() 会复活同一个 QueueJob，
// 旧 runJob 的 finally 又会清空新分配的 controller，之后 stop() 再也停不下来。
const stopPath = "/stop/inflight.txt";
let releaseStopRead;
const stopTransport = {
  ...txtAdapter.transport,
  readTextFile: async (path) => {
    await new Promise((resolve) => { releaseStopRead = resolve; });
    return { path, size: 4, lines: 1, text: "stop" };
  },
};
const stopService = new service.KnowledgeService({ store: serviceStore, extraction: stopTransport, autoStart: true, syncIntervalMs: 0 });
const stopPromise = stopService.ensureDocument(stopPath);
const stopOutcome = stopPromise.then(() => null, (error) => error);
await waitFor("stop 测试进入 readTextFile", () => stopService.status().currentPath === stopPath);
stopService.stop();
stopService.start();
await waitFor("stop 后队列保持取消状态", () => !stopService.status().pendingPaths.includes(stopPath) && stopService.status().currentPath !== stopPath);
ok("stop 之后重新启动不会复活已取消的任务", !stopService.status().pendingPaths.includes(stopPath) && stopService.status().currentPath !== stopPath, JSON.stringify(stopService.status().pendingPaths));
releaseStopRead?.();
ok("stop 会明确拒绝在途调用方", (await stopOutcome)?.code === "aborted");
stopService.stop();

// KL-12：一个库的 knowledgeDocuments 失败不能中止整轮同步。
const isolationPath = "/library-isolation/pending.txt";
const isolationDocument = {
  contractVersion: 1,
  id: "isolation-document",
  path: isolationPath,
  name: "pending.txt",
  format: "text",
  hash: "e".repeat(64),
  sourceKind: "unlabeled",
  extractionVersion: null,
  status: { kind: "pending" },
  pages: [],
  sections: [],
  chunks: [],
  limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
};
const isolationSummary = {
  contractVersion: 1,
  id: isolationDocument.id,
  path: isolationPath,
  name: "pending.txt",
  format: "text",
  hash: isolationDocument.hash,
  sourceKind: "unlabeled",
  extractionVersion: null,
  status: isolationDocument.status,
  pageCount: null,
  sectionCount: 0,
  chunkCount: 0,
  limits: isolationDocument.limits,
};
const isolationLibrary = (id) => ({
  contractVersion: 1,
  id,
  root: `/${id}`,
  name: id,
  exclusions: [],
  scan: { kind: "ready", counts: { discoveredFiles: 1, supportedFiles: 1, processedFiles: 0, failedFiles: 0 } },
  scopeVersionHash: "scope",
  limits: { maxDepth: null, maxFiles: null, maxBytes: null, truncated: false, reasons: [] },
});
const isolationStore = {
  async knowledgeEnsureDocument(path) { return path === isolationPath ? isolationDocument : null; },
  async knowledgePendingDocuments() { return []; },
  async knowledgeReadDocument(id) { return id === isolationDocument.id ? isolationDocument : null; },
  async knowledgeUpsertDocument() { isolationDocument.status = { kind: "ready" }; isolationDocument.extractionVersion = "oneomi-knowledge-extraction-v2"; },
  async knowledgeFailDocument() { isolationDocument.status = { kind: "failed", error: "isolation", retryable: true }; },
  async knowledgeLibraries() { return [isolationLibrary("library-broken"), isolationLibrary("library-healthy")]; },
  async knowledgeDocuments(libraryId) {
    if (libraryId === "library-broken") throw new Error("目录扫描失败");
    return [{ ...isolationSummary, status: isolationDocument.status }];
  },
};
const isolationService = new service.KnowledgeService({
  store: isolationStore,
  extraction: { ...txtAdapter.transport, readTextFile: async (path) => ({ path, size: 16, lines: 1, text: "isolation text" }) },
  autoStart: false,
  syncIntervalMs: 0,
});
isolationService.start();
await waitFor("healthy library continues after sibling inventory failure", () => isolationDocument.status.kind === "ready");
ok("单个库失败不中止整轮同步", isolationDocument.status.kind === "ready", JSON.stringify(isolationDocument.status));
isolationService.stop();

// KL-06：续跑编排必须把已落库的页级问题一起交给提取层合并。
class FakeExtractionAbortedError extends Error {
  constructor(message) { super(message); this.name = "ExtractionAbortedError"; this.code = "aborted"; }
}
let capturedExtractOptions = null;
const wiringExtraction = {
  ExtractionAbortedError: FakeExtractionAbortedError,
  ExtractionPausedError: class FakeExtractionPausedError extends Error { constructor(message) { super(message); this.code = "paused"; } },
  async extractDocument(path, options) {
    capturedExtractOptions = options;
    const document = {
      contractVersion: 1,
      id: options.documentId ?? "wiring-document",
      path,
      name: "partial.pdf",
      format: "pdf",
      hash: "f".repeat(64),
      sourceKind: "unlabeled",
      extractionVersion: "oneomi-knowledge-extraction-v2",
      status: { kind: "ready" },
      pages: [],
      sections: [],
      chunks: [],
      limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
    };
    await options.onUpsert?.({
      contractVersion: 1,
      documentId: document.id,
      documentHash: document.hash,
      extractionVersion: document.extractionVersion,
      segments: [],
      sections: [],
      processedPages: 1,
      totalPages: 2,
      issues: options.resumeIssues ?? [],
      complete: false,
    });
    return { document, upserts: [] };
  },
};
const wiringService = compileModule(servicePath, { "./api": { api: fakeApi }, "./documentExtraction": wiringExtraction });
const wiringPageReady = { page: 1, extractionVersion: "oneomi-knowledge-extraction-v2", status: { kind: "ready" }, textSource: "text", renderedText: "ready page", renderedTextUtf16Length: 10, segments: [] };
const wiringPagePartial = { page: 2, extractionVersion: "oneomi-knowledge-extraction-v2", status: { kind: "partial", reason: "ocrUnavailable", detail: "第 2 页上一次提取 OCR 不可用" }, textSource: "unavailable", renderedText: "", renderedTextUtf16Length: 0, segments: [] };
const wiringDocument = {
  contractVersion: 1,
  id: "wiring-document",
  path: "/wiring/partial.pdf",
  name: "partial.pdf",
  format: "pdf",
  hash: "f".repeat(64),
  sourceKind: "unlabeled",
  extractionVersion: "oneomi-knowledge-extraction-v2",
  status: { kind: "partial", reason: "extractionFailure", detail: "上一次提取留下缺口", retryable: true },
  pages: [wiringPageReady, wiringPagePartial],
  sections: [],
  chunks: [],
  limits: { maxPages: null, maxSections: null, maxChunks: null, maxTextBytes: null, truncated: false, reasons: [] },
};
const wiringStore = {
  async knowledgeEnsureDocument() { return wiringDocument; },
  async knowledgePendingDocuments() { return []; },
  async knowledgeReadDocument() { return wiringDocument; },
  async knowledgeUpsertDocument() {},
  async knowledgeFailDocument() {},
  async knowledgeLibraries() { return []; },
  async knowledgeDocuments() { return []; },
};
const wiringInstance = new wiringService.KnowledgeService({ store: wiringStore, extraction: txtAdapter.transport, autoStart: false, syncIntervalMs: 0 });
wiringInstance.start();
let wiringError = null;
try {
  await wiringInstance.ensureDocument(wiringDocument.path);
} catch (error) {
  wiringError = error;
}
wiringInstance.stop();
const wiringIssues = capturedExtractOptions?.resumeIssues ?? [];
ok("续跑把已落库的页级问题交给提取层", !wiringError
  && wiringIssues.some((issue) => issue.page === 2 && issue.kind === "ocrUnavailable"),
JSON.stringify(wiringIssues));
ok("续跑不会把 ready 页算成问题", wiringIssues.every((issue) => issue.page !== 1));

// KL-07：按章任务达到上限后仍要有释放路径，不能永远卡在「请先归档」。
const deepAppData = new Map();
const deepApi = {
  async readAppData(name) { return { name, content: deepAppData.get(name) ?? null, exists: deepAppData.has(name) }; },
  async writeAppData(name, content) { deepAppData.set(name, content); return { name, bytes: content.length, fingerprint: "test", snapshot: null }; },
};
const deepJobs = compileModule(join(ROOT, "src/lib/knowledgeDeepJobs.ts"), {
  "./jsonStore": compileModule(join(ROOT, "src/lib/jsonStore.ts"), { "./api": { api: deepApi } }),
  "./storageValidators": compileModule(join(ROOT, "src/lib/storageValidators.ts"), {}),
  "./knowledgeChecks": {
    parseKnowledgeCheckTask: (value) => value,
    parseKnowledgeRetrievalPacket: (value) => value,
    validateKnowledgeCheck: (task) => task,
    KnowledgeCheckStorageError: class DeepStorageError extends Error {},
  },
});
const deepInput = {
  id: "",
  source: { path: "/deep/source.md", quote: "引用", start: 0, end: 2, prefix: "", suffix: "", heading: "" },
  sourceVersion: { documentHash: null, extractionVersion: null },
  understanding: "读懂这一章",
  libraryIds: ["library"],
  scopeVersionHash: "scope",
  budget: { maxInputTokens: 100, maxAppCalls: 2, maxBatches: 2 },
  batches: [],
};
const deepIds = [];
for (let index = 0; index < 50; index += 1) {
  const job = await deepJobs.createDeepJob({ ...deepInput, id: `deep-${index}` });
  deepIds.push(job.id);
}
for (const id of deepIds.slice(0, 49)) {
  const stored = (await deepJobs.readDeepJobs()).find((item) => item.id === id);
  await deepJobs.saveDeepJob({ ...stored, status: { kind: "completed", finishedAt: 1 } });
}
const deepOverflow = await deepJobs.createDeepJob({ ...deepInput, id: "deep-overflow" }).then((job) => job, (error) => error);
ok("按章任务达到上限后仍能新建", deepOverflow?.id === "deep-overflow", String(deepOverflow?.message ?? deepOverflow?.id));
const deepRemaining = (await deepJobs.readDeepJobs()).map((item) => item.id);
ok("超限时按 FIFO 淘汰最早结束的旧任务", deepRemaining.length === 50 && !deepRemaining.includes("deep-0") && deepRemaining.includes("deep-overflow"), deepRemaining.join(","));
const deepAgain = await deepJobs.createDeepJob({ ...deepInput, id: "deep-again" }).then((job) => job, (error) => error);
const deepFinal = (await deepJobs.readDeepJobs()).map((item) => item.id);
ok("连续超限仍能新建，且不淘汰未结束的任务", deepAgain?.id === "deep-again" && deepFinal.includes("deep-49") && !deepFinal.includes("deep-1"), deepFinal.join(","));

finish({ exit: true });
