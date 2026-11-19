// Deterministic large-document extraction/retrieval stress input.
//
// --prepare writes the synthetic source, real extraction upserts, and a
// gold-free native input under /private/tmp. Assertions are kept beside the
// input in a separate metadata file and are only read by --score.
// --score validates native packets produced for that exact input. It does not
// call a model and it never mutates the source corpus or application files.

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";

const ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const STRESS_ROOT = "/private/tmp/oneomi-knowledge-stress";
const SOURCE_PATH = join(STRESS_ROOT, "long-stress.md");
const DEFAULT_INPUT = "/private/tmp/oneomi-knowledge-stress-input.json";
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const option = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index < 0 ? fallback : args[index + 1];
};
const inputPath = resolve(option("--input", DEFAULT_INPUT));
const metadataPath = `${inputPath}.assertions.json`;

const CLAIM = "The opening claim says the lantern index proves slow reed recovery whenever the blue marker appears.";
const DEFINITION = "The lantern index is the ratio of observed recovery time to the same station's five-day median.";
const CONDITION = "The index is valid only when the station, tide class, and sediment grade remain unchanged.";
const NEGATION = "A high index does not prove slower biological recovery and does not forecast the next tide.";
const COUNTEREXAMPLE = "At North Reed inlet, a fresh sand layer raised the index while the reed roots recovered normally.";
const CHILD_QUOTE = "The child section records a calibration exception that is outside the lantern index rule.";

function hashText(text) {
  return createHash("sha256").update(text).digest("hex");
}

function compileExtraction() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  for (const key of ["window", "document", "Node", "NodeFilter", "DOMParser"]) {
    globalThis[key] = key === "window" ? dom.window : dom.window[key];
  }
  const sourcePath = join(ROOT, "src/lib/documentExtraction.ts");
  const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      isolatedModules: true,
    },
    fileName: sourcePath,
  }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const module = { exports: {} };
  const sanitizer = { exports: {} };
  const sanitizerJs = ts.transpileModule(readFileSync(join(ROOT, "src/lib/markdownSanitize.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", sanitizerJs)(nativeRequire, sanitizer, sanitizer.exports);
  const extensions = { exports: {} };
  const extensionsJs = ts.transpileModule(readFileSync(join(ROOT, "src/lib/markdownExtensions.ts"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", extensionsJs)(nativeRequire, extensions, extensions.exports);
  const localRequire = (specifier) => specifier === "./api"
    ? { api: new Proxy({}, { get() { return () => { throw new Error("unexpected native API in stress extraction"); }; } }) }
    : specifier === "./markdownSanitize" ? sanitizer.exports
    : specifier === "./markdownExtensions" ? extensions.exports
    : nativeRequire(specifier);
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, module, module.exports);
  return module.exports;
}

function filler(section, repeat = 28) {
  const seed = `Section ${section} records a fictional observation with a neutral label. `
    + "This filler sentence is unrelated to the user's opening claim and exists only to exercise long-document batching. ";
  return Array.from({ length: repeat }, (_, index) => `${seed}Record ${section}-${index + 1} remains local and descriptive.`).join("\n");
}

function buildMarkdown() {
  const parts = [
    "# Synthetic Harbor Relay Stress Article",
    "",
    "## Section 01 - Opening claim",
    "",
    CLAIM,
    "The opening paragraph is intentionally short so a selection request can anchor near offset zero.",
  ];
  for (let section = 2; section <= 36; section += 1) {
    parts.push("", `## Section ${String(section).padStart(2, "0")} - Filler record`, "", filler(section));
  }
  parts.push(
    "",
    "## Section 37 - Lantern definition",
    "",
    DEFINITION,
    "The definition is local to this article and should remain distinct from the opening claim.",
    "",
    "## Section 38 - Conditions and negations",
    "",
    CONDITION,
    NEGATION,
    "The section supplies the conditions and explicit limits needed to evaluate the opening claim.",
    "",
    "## Section 39 - Counterexample",
    "",
    COUNTEREXAMPLE,
    "The counterexample is intentionally late so a short first-round selection search must expand beyond nearby text.",
    "",
    "### Child calibration note",
    "",
    CHILD_QUOTE,
    "",
    "## Section 40 - Closing scope",
    "",
    "The article concludes that the relay claim requires the definition, conditions, negation, and counterexample together.",
  );
  return `${parts.join("\n")}\n`;
}

function sourceTextFromDocument(document, upserts) {
  const segments = upserts.flatMap((upsert) => upsert.segments).slice().sort((a, b) => a.locator.start - b.locator.start);
  if (segments.length === 0) return "";
  return segments.map((segment) => segment.text).join("");
}

function sourceForQuote(document, upserts, quote) {
  const text = sourceTextFromDocument(document, upserts);
  const start = text.indexOf(quote);
  if (start < 0) throw new Error(`stress quote not found: ${quote}`);
  return {
    path: SOURCE_PATH,
    quote,
    start,
    end: start + quote.length,
    prefix: text.slice(Math.max(0, start - 64), start),
    suffix: text.slice(start + quote.length, start + quote.length + 64),
    heading: "Section 01 - Opening claim",
  };
}

function requestBase(requestId, mode, source, budget, maxEvidence, focusSectionId) {
  return {
    contractVersion: 1,
    requestId,
    mode,
    ...(focusSectionId === undefined ? {} : { focusSectionId }),
    source,
    sourceVersion: { documentHash: null, extractionVersion: null },
    understanding: "The opening claim should be checked against the article's definition, conditions, negation, and late counterexample.",
    libraryIds: [],
    scopeVersionHash: "",
    budget: { firstRoundInputTokens: budget, cumulativeInputTokens: budget * 2, maxAppCalls: 2 },
    retrieval: { method: "hybrid", maxCandidates: 240, maxEvidence },
  };
}

async function prepare() {
  mkdirSync(STRESS_ROOT, { recursive: true });
  const markdown = buildMarkdown();
  writeFileSync(SOURCE_PATH, markdown, "utf8");
  const extraction = compileExtraction();
  const transport = {
    readTextFile: async (path) => ({ path, size: Buffer.byteLength(markdown), lines: markdown.split("\n").length, text: markdown }),
    readBinaryFile: async (path) => ({ path, size: 0, base64: "" }),
    recognizePdfPage: async () => { throw new Error("stress fixture is Markdown-only"); },
  };
  const result = await extraction.extractDocument(SOURCE_PATH, { transport, collectResult: true });
  const document = result.document;
  const upserts = result.upserts;
  const section37 = document.sections.find((section) => section.heading === "Section 37 - Lantern definition");
  const section38 = document.sections.find((section) => section.heading === "Section 38 - Conditions and negations");
  const section02 = document.sections.find((section) => section.heading === "Section 02 - Filler record");
  if (!section37 || !section38 || !section02) throw new Error("stress sections were not extracted");
  const source = sourceForQuote(document, upserts, CLAIM);
  source.heading = "Section 01 - Opening claim";
  const wholeSource = { path: SOURCE_PATH, quote: "", start: 0, end: 0, prefix: "", suffix: "", heading: document.name };
  const input = {
    libraries: [{ root: STRESS_ROOT, name: "Synthetic stress library", exclusions: [] }],
    documents: [{ path: SOURCE_PATH, upserts }],
    cases: [
      { libraryRoots: [STRESS_ROOT], request: {
        ...requestBase("stress-selection", "selection", source, 8_000, 24),
        sourceVersion: { documentHash: document.hash, extractionVersion: document.extractionVersion },
      } },
      { libraryRoots: [STRESS_ROOT], request: {
        ...requestBase("stress-whole-cap", "document", wholeSource, 16_000, 1),
        sourceVersion: { documentHash: document.hash, extractionVersion: document.extractionVersion },
      } },
      { libraryRoots: [STRESS_ROOT], request: {
        ...requestBase("stress-focus-short", "document", wholeSource, 16_000, 24, section38.id),
        sourceVersion: { documentHash: document.hash, extractionVersion: document.extractionVersion },
      } },
      { libraryRoots: [STRESS_ROOT], request: {
        ...requestBase("stress-invalid-focus", "document", wholeSource, 16_000, 24, "markdown-section-invalid-focus"),
        sourceVersion: { documentHash: document.hash, extractionVersion: document.extractionVersion },
      } },
      { libraryRoots: [STRESS_ROOT], request: {
        ...requestBase("stress-focus-large-cap", "document", wholeSource, 16_000, 1, section02.id),
        sourceVersion: { documentHash: document.hash, extractionVersion: document.extractionVersion },
      } },
    ],
  };
  const inputText = JSON.stringify(input, null, 2);
  const assertions = {
    schema: "oneomi-knowledge-stress.v1",
    sourcePath: SOURCE_PATH,
    sourceHash: document.hash,
    extractionVersion: document.extractionVersion,
    charCount: markdown.length,
    sectionCount: document.sections.length,
    sections: { shortFocus: section38.id, largeFocus: section02.id, parentDefinition: section37.id },
    cases: {
      "stress-selection": { critical: [{ quote: DEFINITION, role: "definition" }, { quote: CONDITION, role: "condition" }, { quote: NEGATION, role: "limitation" }, { quote: COUNTEREXAMPLE, role: "counterexample" }] },
      "stress-whole-cap": { maxEvidence: 1, mustBePartial: true },
      "stress-focus-short": { focusSectionId: section38.id, ownQuotes: [CONDITION, NEGATION], mustKeepFocusBody: true },
      "stress-invalid-focus": { invalidFocus: true },
      "stress-focus-large-cap": { focusSectionId: section02.id, maxEvidence: 1, mustBePartial: true },
    },
  };
  const inputHash = hashText(inputText);
  const assertionText = JSON.stringify(assertions, null, 2);
  writeFileSync(inputPath, inputText, "utf8");
  writeFileSync(metadataPath, JSON.stringify({ ...assertions, inputHash, assertionsHash: hashText(assertionText) }, null, 2), "utf8");
  console.log(`Prepared ${markdown.length} ASCII characters, ${document.sections.length} sections, input=${inputPath}`);
  console.log(`Assertions metadata=${metadataPath}`);
}

function canonicalTextFromInput(input) {
  const segments = input.documents.flatMap((document) => document.upserts.flatMap((upsert) => upsert.segments)).sort((a, b) => a.locator.start - b.locator.start);
  return segments.map((segment) => segment.text).join("");
}

function score() {
  const resultPath = resolve(option("--results", `${inputPath}.results.json`));
  const outputPath = resolve(option("--out", `${resultPath}.score.json`));
  const input = JSON.parse(readFileSync(inputPath, "utf8"));
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  const inputText = readFileSync(inputPath, "utf8");
  const results = JSON.parse(readFileSync(resultPath, "utf8"));
  const failures = [];
  if (hashText(inputText) !== metadata.inputHash || results.inputHash !== metadata.inputHash) failures.push("input hash mismatch");
  const frozenAssertions = {
    schema: metadata.schema,
    sourcePath: metadata.sourcePath,
    sourceHash: metadata.sourceHash,
    extractionVersion: metadata.extractionVersion,
    charCount: metadata.charCount,
    sectionCount: metadata.sectionCount,
    sections: metadata.sections,
    cases: metadata.cases,
  };
  if (hashText(JSON.stringify(frozenAssertions, null, 2)) !== metadata.assertionsHash) failures.push("assertions metadata changed after prepare");
  if (metadata.charCount < 150_000 || metadata.charCount > 250_000) failures.push(`stress source size ${metadata.charCount} outside 150k..250k`);
  const packets = new Map((results.packets ?? []).map((packet) => [packet.requestId, packet]));
  const errors = new Map((results.errors ?? []).map((error) => [error.requestId, error]));
  const document = input.documents[0];
  const sourceText = canonicalTextFromInput(input);
  const sourceHash = document.upserts[0]?.documentHash;
  const extractionVersion = document.upserts[0]?.extractionVersion;
  const validLocator = (evidence) => evidence.docHash === sourceHash
    && evidence.extractionVersion === extractionVersion
    && evidence.end - evidence.start === evidence.quote.length
    && evidence.start >= 0
    && evidence.end <= sourceText.length
    && sourceText.slice(evidence.start, evidence.end) === evidence.quote;
  const exactEvidence = (packet, quote) => {
    const start = sourceText.indexOf(quote);
    if (start < 0) return false;
    const end = start + quote.length;
    const intervals = (packet?.evidence ?? [])
      .filter(validLocator)
      .map((evidence) => [Math.max(start, evidence.start), Math.min(end, evidence.end)])
      .filter(([left, right]) => right > left)
      .sort((left, right) => left[0] - right[0]);
    let cursor = start;
    for (const [left, right] of intervals) {
      if (left > cursor && [...sourceText.slice(cursor, left)].some((character) => !/\s/u.test(character))) return false;
      cursor = Math.max(cursor, right);
    }
    return cursor >= end || ![...sourceText.slice(cursor, end)].some((character) => !/\s/u.test(character));
  };
  const perCase = [];
  for (const requestCase of input.cases) {
    const id = requestCase.request.requestId;
    const assertion = metadata.cases[id];
    const packet = packets.get(id);
    const itemFailures = [];
    if (assertion.invalidFocus) {
      if (!errors.has(id)) itemFailures.push("invalid focus did not reject");
    } else if (!packet) {
      itemFailures.push("missing native packet");
    } else {
      const evidence = packet.evidence ?? [];
      if (evidence.some((item) => !validLocator(item))) itemFailures.push("invalid canonical locator/hash/version");
      if (assertion.maxEvidence !== undefined && evidence.length > assertion.maxEvidence) itemFailures.push("maxEvidence exceeded");
      if (assertion.critical && assertion.critical.some((item) => !exactEvidence(packet, item.quote))) itemFailures.push("selection critical evidence missing");
      if (assertion.mustBePartial && packet.coverage?.selectedEvidence?.status === "complete" && !packet.gaps?.some((gap) => gap.kind === "budget")) itemFailures.push("budget cap falsely reported complete");
      if (assertion.mustKeepFocusBody && assertion.ownQuotes.some((quote) => !exactEvidence(packet, quote))) itemFailures.push("focus section lost own body");
    }
    perCase.push({ requestId: id, passed: itemFailures.length === 0, failures: itemFailures, evidenceCount: packet?.evidence?.length ?? 0 });
    failures.push(...itemFailures.map((failure) => `${id}: ${failure}`));
  }
  const report = { schema: "oneomi-knowledge-stress-score.v1", input: inputPath, results: resultPath, sourceChars: metadata.charCount, cases: perCase, failures, passed: failures.length === 0 };
  writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = failures.length === 0 ? 0 : 1;
}

if (has("--prepare")) await prepare();
else if (has("--score")) score();
else {
  console.error("Usage: node scripts/knowledge-stress-test.mjs --prepare [--input PATH] | --score --input PATH --results PATH");
  process.exitCode = 2;
}
