// Verification harness. Gold expectations stay in this process and never enter
// the index, embedding inputs, or the AI request.
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync, existsSync, mkdirSync, copyFileSync, realpathSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CORPUS = join(ROOT, "examples/knowledge-validation");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};
const output = resolve(option("--out", "/private/tmp/oneomi-knowledge-extractions.json"));
const helper = resolve(option("--ocr-helper", join(ROOT, "src-tauri/binaries/oneomi-ocr-aarch64-apple-darwin")));
const stage = option("--stage", "extract");
const extractionFile = resolve(option("--extractions", "/private/tmp/oneomi-knowledge-extractions-native.json"));
const split = option("--split", "development");
// poppler 只用于验证脚本渲染 PDF 页；不要写死 Homebrew 路径，
// 允许通过 ONEOMI_PDFTOPPM 指向别的安装位置。
const pdftoppm = process.env.ONEOMI_PDFTOPPM || "pdftoppm";

function normalizedMap(text) {
  let normalized = "";
  const positions = [];
  let offset = 0;
  for (const character of text) {
    if (!/\s/u.test(character)) {
      const lower = character.toLowerCase();
      normalized += lower;
      for (let index = 0; index < lower.length; index++) positions.push({ start: offset, end: offset + character.length });
    }
    offset += character.length;
  }
  return { normalized, positions };
}

function findRange(text, quote) {
  const start = text.indexOf(quote);
  if (start >= 0) return { start, end: start + quote.length };
  const mapped = normalizedMap(text);
  const target = normalizedMap(quote).normalized;
  const index = mapped.normalized.indexOf(target);
  if (index < 0 || !target) return null;
  return { start: mapped.positions[index].start, end: mapped.positions[index + target.length - 1].end };
}

function selectionSource(snapshot, selectionQuote) {
  const document = snapshot.document;
  const base = { path: snapshot.path, quote: "", start: 0, end: 0, prefix: "", suffix: "", heading: document.name };
  if (!selectionQuote) return base;
  const containers = document.pages.length > 0
    ? document.pages.map((page) => ({ text: page.renderedText, offset: 0, page }))
    : document.sections.slice().sort((a, b) => b.renderedText.length - a.renderedText.length).map((section) => ({ text: section.renderedText, offset: section.range.start, section }));
  for (const container of containers) {
    const range = findRange(container.text, selectionQuote);
    if (!range) continue;
    const source = { ...base, quote: container.text.slice(range.start, range.end), start: container.offset + range.start, end: container.offset + range.end, prefix: container.text.slice(Math.max(0, range.start - 64), range.start), suffix: container.text.slice(range.end, range.end + 64), heading: container.section?.heading ?? "" };
    if (document.format === "markdown") {
      const section = document.sections.filter((item) => item.range.start <= source.start && item.range.end >= source.end).sort((a, b) => b.range.start - a.range.start || a.range.end - b.range.end)[0];
      source.heading = section?.headingPath.join(" / ") ?? "";
    } else if (document.format === "text") source.heading = "";
    if (container.page) {
      source.heading = `PDF 第 ${container.page.page} 页`;
      const segments = container.page.segments.filter((segment) => segment.locator.start < range.end && segment.locator.end > range.start);
      const rects = segments.flatMap((segment) => segment.pdfRects).slice(0, 500);
      if (rects.length === 0) throw new Error(`Selected PDF text has no source rectangles: ${snapshot.relativePath}`);
      source.pdf = { page: container.page.page, documentHash: document.hash, textSource: segments.some((segment) => segment.textSource === "ocr") ? "ocr" : "text", rects };
    }
    return source;
  }
  throw new Error(`Selection cannot be located in real extraction: ${snapshot.relativePath}`);
}

function run(command, argv) {
  const result = spawnSync(command, argv, { encoding: "utf8", maxBuffer: 24 * 1024 * 1024, timeout: 90_000 });
  if (result.error || result.status !== 0) throw new Error(`${command}: ${result.error?.message ?? result.stderr ?? `exit ${result.status}`}`);
  return result.stdout;
}

function filesIn(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesIn(path) : entry.isFile() && /\.(md|markdown|txt|pdf)$/iu.test(entry.name) ? [path] : [];
  }).sort();
}

function loadExtraction() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  for (const key of ["window", "document", "Node", "NodeFilter", "DOMParser"]) globalThis[key] = key === "window" ? dom.window : dom.window[key];
  const path = join(ROOT, "src/lib/documentExtraction.ts");
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, isolatedModules: true },
    fileName: path,
  }).outputText;
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  const sanitizer = { exports: {} };
  const sanitizerJs = ts.transpileModule(readFileSync(join(ROOT, "src/lib/markdownSanitize.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", sanitizerJs)(require, sanitizer, sanitizer.exports);
  const extensions = { exports: {} };
  const extensionsJs = ts.transpileModule(readFileSync(join(ROOT, "src/lib/markdownExtensions.ts"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", extensionsJs)(require, extensions, extensions.exports);
  const localRequire = (id) => id === "./api" ? { api: new Proxy({}, { get() { return () => { throw new Error("Unexpected native API in standalone extraction"); }; } }) } : id === "./markdownSanitize" ? sanitizer.exports : id === "./markdownExtensions" ? extensions.exports : require(id);
  vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: path })(localRequire, module, module.exports);
  return module.exports;
}

async function extract() {
  if (!existsSync(helper)) throw new Error(`OCR helper missing: ${helper}`);
  const extraction = loadExtraction();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const scratch = mkdtempSync(join(tmpdir(), "oneomi-knowledge-eval-"));
  const documents = [];
  try {
    for (const path of filesIn(CORPUS)) {
      const started = performance.now();
      let ocrCalls = 0;
      const transport = {
        readTextFile: async (source) => {
          const bytes = readFileSync(source);
          const text = bytes.toString("utf8");
          return { path: source, size: bytes.length, lines: text.split("\n").length, text };
        },
        readBinaryFile: async (source) => {
          const bytes = readFileSync(source);
          return { path: source, size: bytes.length, base64: bytes.toString("base64") };
        },
        renderPdfPage: async (page) => {
          const prefix = join(scratch, "page");
          run(pdftoppm, ["-f", String(page.pageNumber), "-l", String(page.pageNumber), "-singlefile", "-scale-to", "2200", "-png", path, prefix]);
          return readFileSync(`${prefix}.png`).toString("base64");
        },
        recognizePdfPage: async (base64) => {
          const png = join(scratch, "ocr.png");
          writeFileSync(png, Buffer.from(base64, "base64"));
          ocrCalls++;
          return JSON.parse(run(helper, [png]));
        },
      };
      const result = await extraction.extractDocument(path, { transport, pdfjs, collectResult: true });
      const elapsedMs = Math.round(performance.now() - started);
      documents.push({ path, relativePath: relative(CORPUS, path), document: result.document, upserts: result.upserts, ocrCalls, elapsedMs });
      console.log(`${relative(CORPUS, path)}: ${result.document.status.kind}, pages=${result.document.pages.length}, chunks=${result.document.chunks.length}, OCR=${ocrCalls}, ${elapsedMs} ms`);
    }
    writeFileSync(output, JSON.stringify({ extractionVersion: extraction.EXTRACTION_VERSION, corpus: CORPUS, documents }, null, 2));
    console.log(`Saved ${documents.length} real extraction snapshots to ${output}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function prepare() {
  const snapshots = JSON.parse(readFileSync(extractionFile, "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, "examples/knowledge-validation-cases.json"), "utf8"));
  const byPath = new Map(snapshots.documents.map((item) => [item.relativePath, item]));
  const onlyCase = option("--case", null);
  const selectedCases = manifest.cases.filter((item) => (split === "all" || item.split === split) && (!onlyCase || item.case_id === onlyCase));
  const preparedRoot = mkdtempSync(join(tmpdir(), `oneomi-knowledge-${split}-`));
  const libraries = [];
  const documents = snapshots.documents.map((item) => ({ path: item.path, upserts: item.upserts }));
  const aliases = Object.fromEntries(snapshots.documents.map((item) => [item.path, item.relativePath]));
  const cases = [];
  const omitted = [];
  for (const item of selectedCases) {
    // A processing scenario needs explicit runtime inputs. Never derive these
    // inputs from required_evidence or expected_checks.
    if (item.processing && !item.runtimeSetup) {
      omitted.push({ requestId: item.case_id, reason: "processing scenario has no explicit runtimeSetup" });
      continue;
    }
    const setup = item.runtimeSetup ?? {};
    const libraryPaths = setup.libraryPaths ?? item.knowledge_paths ?? [];
    const pendingPaths = new Set(setup.pendingPaths ?? []);
    const libraryRoots = [];
    if (libraryPaths.length > 0) {
      const directory = join(preparedRoot, item.case_id);
      mkdirSync(directory, { recursive: true });
      libraries.push({ root: directory, name: `Synthetic ${item.case_id}`, exclusions: [] });
      libraryRoots.push(directory);
      for (const sourcePath of libraryPaths) {
        const snapshot = byPath.get(sourcePath);
        if (!snapshot) throw new Error(`Missing setup source: ${sourcePath}`);
        const destination = join(directory, sourcePath);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(snapshot.path, destination);
        aliases[destination] = sourcePath;
        documents.push({ path: destination, upserts: pendingPaths.has(sourcePath) ? [] : snapshot.upserts });
      }
    }
    const snapshot = byPath.get(item.sourcepath);
    if (!snapshot) throw new Error(`Missing current source: ${item.sourcepath}`);
    const mode = item.mode === "whole" ? "document" : "selection";
    const firstBudget = setup.budget?.firstRoundInputTokens ?? (mode === "selection" ? 8_000 : 16_000);
    const cumulativeBudget = setup.budget?.cumulativeInputTokens ?? (mode === "selection" ? 16_000 : 32_000);
    cases.push({
      libraryRoots,
      request: {
        contractVersion: 1,
        requestId: item.case_id,
        mode,
        source: selectionSource(snapshot, mode === "selection" ? item.selectionquote : null),
        sourceVersion: { documentHash: snapshot.document.hash, extractionVersion: snapshot.document.extractionVersion },
        understanding: item.understanding,
        libraryIds: [],
        scopeVersionHash: "",
        budget: { firstRoundInputTokens: firstBudget, cumulativeInputTokens: cumulativeBudget, maxAppCalls: 2 },
        retrieval: { method: "hybrid", maxCandidates: mode === "selection" ? 80 : 160, maxEvidence: mode === "selection" ? 24 : 48 },
      },
    });
  }
  const inputText = JSON.stringify({ libraries, documents, cases }, null, 2);
  writeFileSync(output, inputText);
  const inputHash = createHash("sha256").update(inputText).digest("hex");
  const goldHash = createHash("sha256").update(readFileSync(join(ROOT, "examples/knowledge-validation-cases.json"))).digest("hex");
  writeFileSync(`${output}.metadata.json`, JSON.stringify({ split, goldHash, inputHash, preparedRoot, aliases, omitted, caseIds: cases.map((item) => item.request.requestId), extractionFile }, null, 2));
  // 🔴 CLI-18：`--split` / `--case` 拼错时 selectedCases 会是空数组，
  //    这里照样写出「0 条请求」的输入，下游 score 就对着空集报 PASS。
  //    空评测集必须在这里就炸掉 —— 写出一份空输入才是真正的坑。
  if (selectedCases.length === 0) {
    const splits = [...new Set(manifest.cases.map((item) => item.split))];
    throw new Error(
      `选中的评测集是空的：split=${JSON.stringify(split)} case=${JSON.stringify(onlyCase)}。`
      + `manifest 里的 split 取值：${splits.join(", ")}；--case 需要精确匹配 case_id。`
      + `（共 ${manifest.cases.length} 条用例，没有一条被选中）`,
    );
  }
  if (cases.length === 0) {
    throw new Error(
      `${selectedCases.length} 条用例全部因缺少显式 runtimeSetup 被跳过，没有任何请求可评测。`
      + `先补 runtimeSetup 再评测，不要拿空集当通过。`,
    );
  }
  console.log(`Prepared ${cases.length} ${split} requests; ${omitted.length} scenario(s) require explicit setup. Input contains no gold expectations.`);
  console.log(output);
}

function canonicalContainers(document, page = null) {
  if (document.pages.length > 0) return document.pages.filter((item) => page === null || item.page === page).map((item) => ({ text: item.renderedText, start: 0, page: item.page }));
  return document.sections.map((section) => ({ text: section.renderedText, start: section.range.start, page: null }));
}

function score() {
  const inputFile = resolve(option("--input", "/private/tmp/oneomi-knowledge-eval-development.json"));
  const resultFile = resolve(option("--results", "/private/tmp/oneomi-knowledge-eval-development-output.json"));
  const metadata = JSON.parse(readFileSync(`${inputFile}.metadata.json`, "utf8"));
  const manifestBytes = readFileSync(join(ROOT, "examples/knowledge-validation-cases.json"));
  const goldHash = createHash("sha256").update(manifestBytes).digest("hex");
  if (metadata.goldHash !== goldHash) throw new Error("Gold changed after request preparation; prepare a new frozen evaluation input.");
  const manifest = JSON.parse(manifestBytes);
  const snapshots = JSON.parse(readFileSync(metadata.extractionFile, "utf8"));
  const documents = new Map(snapshots.documents.map((item) => [item.relativePath, item.document]));
  const results = JSON.parse(readFileSync(resultFile, "utf8"));
  if (results.inputHash !== metadata.inputHash) throw new Error("Native results do not match the exact prepared input hash.");
  const input = JSON.parse(readFileSync(inputFile, "utf8"));
  const packetStage = option("--packet-stage", "retrieved");
  if (packetStage !== "retrieved" && packetStage !== "fitted") throw new Error("packet-stage must be retrieved or fitted");
  if (packetStage === "fitted" && !Array.isArray(results.fitPackets)) throw new Error("Native results have no production prompt-fit packets.");
  const fits = new Map((results.fitPackets ?? []).map((fit) => [fit.packet.requestId, fit]));
  const packets = packetStage === "fitted" ? results.fitPackets.map((fit) => fit.packet) : results.packets ?? [];
  const byId = new Map(packets.map((packet) => [packet.requestId, packet]));
  const failures = [];
  const counts = { cases: metadata.caseIds.length, criticalAvailable: 0, criticalCovered: 0, unavailable: 0, unavailableCorrect: 0, otherAvailable: 0, otherCovered: 0, locators: 0, validLocators: 0 };
  const perCase = [];
  const budgetRefusals = [];
  // Native locators canonicalize macOS temporary paths (/var -> /private/var).
  // Match that same filesystem identity before comparing source provenance.
  const aliases = new Map(Object.entries(metadata.aliases));
  for (const [path, source] of Object.entries(metadata.aliases)) {
    if (existsSync(path)) aliases.set(realpathSync(path), source);
  }
  const relativeFor = (path) => aliases.get(path) ?? relative(CORPUS, path);
  const evidenceAvailable = (reference, evidence) => {
    const candidates = evidence.filter((item) => relativeFor(item.path) === reference.sourcepath && (reference.page === null || reference.page === undefined || item.page === reference.page));
    const normalizedQuote = normalizedMap(reference.quote).normalized;
    if (candidates.some((item) => normalizedMap(item.text).normalized.includes(normalizedQuote))) return true;
    const document = documents.get(reference.sourcepath);
    if (!document) return false;
    for (const container of canonicalContainers(document, reference.page ?? null)) {
      const range = findRange(container.text, reference.quote);
      if (!range) continue;
      let covered = true;
      for (let index = range.start; index < range.end; index++) {
        if (/\s/u.test(container.text[index])) continue;
        const offset = container.start + index;
        if (!candidates.some((item) => item.start <= offset && item.end > offset)) { covered = false; break; }
      }
      if (covered) return true;
    }
    return false;
  };
  const validateLocator = (item) => {
    const document = documents.get(relativeFor(item.path));
    if (!document || document.hash !== item.docHash || document.extractionVersion !== item.extractionVersion || item.end - item.start !== item.quote.length || !item.text.includes(item.quote)) return false;
    if (item.pdf && (item.pdf.documentHash !== document.hash || item.pdf.page !== item.page)) return false;
    return canonicalContainers(document, item.page ?? null).some((container) => {
      const start = item.start - container.start;
      const end = item.end - container.start;
      return start >= 0 && end <= container.text.length && container.text.slice(start, end) === item.quote;
    });
  };
  for (const caseId of metadata.caseIds) {
    const expected = manifest.cases.find((item) => item.case_id === caseId);
    const packet = byId.get(caseId);
    const itemFailures = [];
    const request = input.cases.find((item) => item.request.requestId === caseId)?.request;
    if (packetStage === "fitted" && fits.get(caseId)?.canCall === false) {
      const fit = fits.get(caseId);
      const explicitSmallBudget = expected.runtimeSetup?.budget?.firstRoundInputTokens !== undefined;
      const hasBudgetGap = [...packet.gaps, ...packet.coverage.selectedEvidence.gaps].some((gap) => gap.kind === "budget");
      const response = (results.aiResponses ?? []).find((item) => item.requestId === caseId);
      const called = response?.rounds.some((round) => round.status.kind !== "skipped") ?? false;
      if (!explicitSmallBudget || !hasBudgetGap || !request || fit.estimatedTokens <= request.budget.firstRoundInputTokens || called) {
        itemFailures.push("Unexpected prompt-budget refusal or an AI call despite the refusal");
      }
      // These explicit insufficient-budget cases test refusal, not recall.
      // They remain visible in the report and never increase coverage counts.
      budgetRefusals.push({ caseId, estimatedTokens: fit.estimatedTokens, budget: request?.budget.firstRoundInputTokens, verifiedNoCallResponse: Boolean(response), passed: itemFailures.length === 0 });
      perCase.push({ caseId, passed: itemFailures.length === 0, failures: itemFailures, evidenceCount: 0, estimatedTokens: fit.estimatedTokens, outcome: "insufficient-budget refusal; no evidence sent" });
      failures.push(...itemFailures.map((message) => `${caseId}: ${message}`));
      continue;
    }
    if (!packet) {
      for (const reference of expected.required_evidence) {
        if (reference.expectedAvailability === "unavailable") counts.unavailable++;
        else if (reference.critical) counts.criticalAvailable++;
        else counts.otherAvailable++;
      }
      itemFailures.push(`No packet: ${(results.errors ?? []).find((error) => error.requestId === caseId)?.error ?? "missing result"}`);
    } else {
      const evidence = packet.evidence.flatMap((item) => [item, ...(item.aliases ?? [])]);
      for (const item of evidence) {
        counts.locators++;
        if (validateLocator(item)) counts.validLocators++;
        else itemFailures.push(`Invalid source locator/version: ${relativeFor(item.path)} ${item.start}..${item.end}`);
      }
      if (packet.gaps.some((gap) => gap.kind === "noIndex" && gap.libraryId === "semantic")) itemFailures.push("True semantic provider was unavailable");
      if (request && packet.estimatedTokens > request.budget.firstRoundInputTokens) itemFailures.push("Retrieval packet exceeds first-round input estimate budget");
      if (packetStage === "fitted" && request && fits.get(caseId).estimatedTokens > request.budget.firstRoundInputTokens) itemFailures.push("Assembled prompt/schema exceeds first-round input estimate budget");
      for (const reference of expected.required_evidence) {
        if (reference.expectedAvailability === "unavailable") {
          counts.unavailable++;
          const documentIds = new Set((results.docSummaries ?? []).filter((item) => relativeFor(item.path) === reference.sourcepath).map((item) => item.id));
          const gaps = [...packet.gaps, ...packet.coverage.extraction.gaps, ...packet.coverage.selectedEvidence.gaps];
          const isPending = (expected.runtimeSetup?.pendingPaths ?? []).includes(reference.sourcepath);
          const correctGap = gaps.some((gap) => (gap.documentId && documentIds.has(gap.documentId)) || (!isPending && gap.kind === "budget") || (gap.kind === "excluded" && relativeFor(gap.path) === reference.sourcepath));
          // Low-confidence OCR may contain the expected words. Its text is
          // locatable, but those words cannot establish a reliable conclusion;
          // that model-claim gate is evaluated separately. Pending text must
          // never appear in a packet before it was extracted.
          const unreliableOcr = String(expected.runtimeSetup?.documentState ?? "").startsWith("low_ocr");
          const invented = !unreliableOcr && evidenceAvailable(reference, evidence);
          if (correctGap && !invented && (packet.coverage.extraction.status !== "complete" || packet.coverage.selectedEvidence.status !== "complete")) counts.unavailableCorrect++;
          else itemFailures.push(`Unavailable evidence was not reported honestly: ${reference.sourcepath}`);
          continue;
        }
        const covered = evidenceAvailable(reference, evidence);
        if (reference.critical) {
          counts.criticalAvailable++;
          if (covered) counts.criticalCovered++;
          else itemFailures.push(`Missing critical ${reference.role}: ${reference.sourcepath} p${reference.page ?? "-"}`);
        } else {
          counts.otherAvailable++;
          if (covered) counts.otherCovered++;
        }
      }
    }
    perCase.push({ caseId, passed: itemFailures.length === 0, failures: itemFailures, evidenceCount: packet?.evidence.length ?? 0, estimatedTokens: packetStage === "fitted" ? fits.get(caseId)?.estimatedTokens ?? null : packet?.estimatedTokens ?? null, evidenceEstimatedTokens: packet?.estimatedTokens ?? null });
    failures.push(...itemFailures.map((message) => `${caseId}: ${message}`));
  }
  if (metadata.omitted.length > 0) failures.push(`${metadata.omitted.length} scenarios omitted; full split cannot pass`);
  // 🔴 空评测集必须判红：`--split` / `--case` 拼错会让 caseIds 为空，
  //    此时 failures 为空、criticalCovered/criticalAvailable 都是 0、
  //    otherRecall 被兜底成 1 —— 每一项都为真，于是 score 直接报 PASS。
  if (metadata.caseIds.length === 0) failures.push("评测集为空：一个用例都没评；空集不算通过（多半是 --split / --case 拼错了）");
  const otherRecall = counts.otherAvailable === 0 ? 1 : counts.otherCovered / counts.otherAvailable;
  const passed = failures.length === 0 && counts.criticalCovered === counts.criticalAvailable && counts.unavailableCorrect === counts.unavailable && counts.validLocators === counts.locators && otherRecall >= 0.95;
  const report = { split: metadata.split, packetStage, goldHash, passed, counts, budgetRefusals, otherRecall, failures, perCase, inputFile, resultFile, measured: packetStage === "fitted" ? "production prompt-fit first-round evidence; explicit insufficient-budget refusals counted separately; model claims are a separate gate" : "local retrieval packet only; AI prompt fitting and model claims are separate gates" };
  writeFileSync(output, JSON.stringify(report, null, 2));
  if (metadata.caseIds.length === 0) console.error("评测集为空，拒绝输出 PASS。请检查 --split / --case 是否拼错。");
  console.log(`${metadata.split}/${packetStage}: critical ${counts.criticalCovered}/${counts.criticalAvailable}; other ${(otherRecall * 100).toFixed(1)}%; unavailable ${counts.unavailableCorrect}/${counts.unavailable}; exact locators ${counts.validLocators}/${counts.locators}; budget refusals ${budgetRefusals.length}; ${passed ? "PASS" : "FAIL"}`);
  failures.slice(0, 30).forEach((message) => console.log(`  ${message}`));
  console.log(`Report: ${output}`);
  process.exitCode = passed ? 0 : 1;
}

if (stage === "extract") await extract();
else if (stage === "prepare") prepare();
else if (stage === "score") score();
else throw new Error(`Unknown stage: ${stage}`);
