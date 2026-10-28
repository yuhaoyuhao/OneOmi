// PDF anchor persistence and reading-AI transport contract checks.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const pdf = (page, documentHash = hashA, textSource = "text") => ({
  page,
  documentHash,
  textSource,
  rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
});

function compileModule(sourcePath, requireMap) {
  const source = readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, isolatedModules: true },
    fileName: sourcePath,
  }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const localModule = { exports: {} };
  const localRequire = (specifier) => requireMap[specifier] ?? nativeRequire(specifier);
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
}

const annotationState = { content: null, writes: [] };
const annotationApi = {
  readAppData: async (name) => ({ name, content: annotationState.content, exists: annotationState.content !== null }),
  writeAppData: async (name, content) => {
    annotationState.writes.push(content);
    annotationState.content = content;
    return { name, bytes: content.length, fingerprint: "test", snapshot: null };
  },
};
const annotations = compileModule(join(ROOT, "src/lib/annotations.ts"), { "./api": { api: annotationApi } });

console.log("\nAnnotation PDF metadata\n");
const legacy = {
  id: "legacy",
  path: "/notes/read.md",
  quote: "旧记录",
  start: 0,
  end: 3,
  prefix: "",
  suffix: "",
  note: "",
  isCard: false,
  color: "yellow",
  createdAt: 1,
  updatedAt: 1,
};
annotationState.content = JSON.stringify({ version: 1, annotations: [legacy] });
const legacyRead = await annotations.readAnnotations();
ok("旧 Markdown 记录仍可读取", legacyRead.length === 1 && legacyRead[0].quote === "旧记录");

const created = await annotations.createAnnotation({
  path: "/docs/book.pdf",
  quote: "PDF 文字",
  start: 0,
  end: 7,
  pdf: pdf(3),
});
ok("合法 PDF anchor 可保存", created.pdf?.page === 3 && JSON.parse(annotationState.content).annotations.at(-1).pdf.page === 3);
const returned = await annotations.readAnnotations("/docs/book.pdf");
returned[0].pdf.rects[0].x = 0.9;
const reread = await annotations.readAnnotations("/docs/book.pdf");
ok("读取结果深拷贝 rects", reread[0].pdf.rects[0].x === 0.1);

const invalidPdfs = [
  pdf(0),
  { ...pdf(1), documentHash: "bad" },
  { ...pdf(1), textSource: "scan" },
  { ...pdf(1), rects: [] },
  { ...pdf(1), rects: [{ x: -0.1, y: 0, width: 0.2, height: 0.1 }] },
  { ...pdf(1), rects: [{ x: 0.9, y: 0, width: 0.2, height: 0.1 }] },
];
for (const [index, invalidPdf] of invalidPdfs.entries()) {
  let rejected = false;
  try {
    await annotations.createAnnotation({ path: "/bad.pdf", quote: "x", start: 0, end: 1, pdf: invalidPdf });
  } catch {
    rejected = true;
  }
  ok(`非法 PDF metadata ${index + 1} 被拒绝`, rejected);
}

const readingState = { content: null, annotations: [], createCalls: [], updateCalls: [] };
const readingApi = {
  readAppData: async (name) => ({ name, content: readingState.content, exists: readingState.content !== null }),
  writeAppData: async (name, content) => {
    readingState.content = content;
    return { name, bytes: content.length, fingerprint: "test", snapshot: null };
  },
};
const makeAnnotation = (input, id) => ({
  id,
  path: input.path,
  quote: input.quote,
  start: input.start,
  end: input.end,
  prefix: input.prefix ?? "",
  suffix: input.suffix ?? "",
  note: input.note ?? "",
  isCard: input.isCard ?? false,
  color: input.color ?? "yellow",
  ...(input.pdf === undefined ? {} : { pdf: clone(input.pdf) }),
  createdAt: 1,
  updatedAt: 1,
});
const fakeAnnotations = {
  createAnnotation: async (input) => {
    readingState.createCalls.push(clone(input));
    const annotation = makeAnnotation(input, `created-${readingState.createCalls.length}`);
    readingState.annotations.push(annotation);
    return clone(annotation);
  },
  readAnnotations: async () => clone(readingState.annotations),
  updateAnnotation: async (id, patch) => {
    readingState.updateCalls.push({ id, patch: clone(patch) });
    const annotation = readingState.annotations.find((item) => item.id === id);
    if (!annotation) return null;
    Object.assign(annotation, patch, { updatedAt: Date.now() });
    return clone(annotation);
  },
};
const reading = compileModule(join(ROOT, "src/lib/readingAi.ts"), {
  "./api": { api: readingApi },
  "./annotations": fakeAnnotations,
});

console.log("\nReading AI PDF source contract\n");
const source = {
  path: "/docs/book.pdf",
  quote: "PDF 文字",
  start: 0,
  end: 7,
  prefix: "",
  suffix: "",
  heading: "第三页",
  pdf: pdf(3),
};
const response = (requestId) => ({
  requestId,
  provider: "codex",
  result: {
    answer: "回答",
    claims: [{ kind: "source", text: "原文内容", evidence: [source.quote] }],
    checks: [],
    questions: [],
    limitations: [],
  },
});
const task = { requestId: "pdf-contract", mode: "ask", question: "这段是什么意思？", source };
const saved = await reading.saveReadingAnalysis(task, response(task.requestId));
const savedRead = await reading.readReadingAnalyses();
ok("阅读分析保留 PDF page/hash/rects", saved.task.source.pdf.page === 3 && savedRead[0].task.source.pdf.documentHash === hashA && savedRead[0].task.source.pdf.rects[0].width === 0.3);
savedRead[0].task.source.pdf.rects[0].width = 0.8;
ok("分析读取结果深拷贝 rects", (await reading.readReadingAnalyses())[0].task.source.pdf.rects[0].width === 0.3);

const pageOne = makeAnnotation({ ...source, pdf: pdf(1) }, "page-one");
const pageThreePdf = pdf(3);
pageThreePdf.rects[0].x += 0.0000001;
const pageThree = makeAnnotation({ ...source, pdf: pageThreePdf }, "page-three");
readingState.annotations = [pageOne, pageThree];
readingState.updateCalls.length = 0;
const card = await reading.saveAnalysisToCard(saved.id);
ok("相同 quote 不会跨 PDF 页复用卡片", card.id === "page-three" && readingState.updateCalls.at(-1)?.id === "page-three");
ok("缩放 rect 微差仍复用且保留 PDF rects", card.pdf?.page === 3 && card.pdf.rects[0].x === pageThreePdf.rects[0].x);

const ocrTask = { ...task, requestId: "pdf-ocr", source: { ...source, pdf: pdf(4, hashB, "ocr") } };
const ocrSaved = await reading.saveReadingAnalysis(ocrTask, response(ocrTask.requestId));
readingState.annotations = [];
readingState.createCalls.length = 0;
const ocrCard = await reading.saveAnalysisToCard(ocrSaved.id);
ok("新建思考卡片保留 OCR anchor", ocrCard.pdf?.page === 4 && ocrCard.pdf.textSource === "ocr" && readingState.createCalls[0].pdf.documentHash === hashB);

let invalidReading = false;
try {
  reading.validateResponse({ ...task, source: { ...source, pdf: { ...pdf(1), rects: [] } } }, response(task.requestId));
} catch {
  invalidReading = true;
}
ok("阅读 AI 拒绝非法 PDF metadata", invalidReading);

console.log(`\n${pass} 通过 · ${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
