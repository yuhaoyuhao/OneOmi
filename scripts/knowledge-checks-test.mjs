// Knowledge-check storage and boundary validation tests. They use the real
// TypeScript module with a deterministic app-data transport; no native or AI
// process is started.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const state = { content: null, writes: 0, failWrite: false };
const fakeApi = {
  readAppData: async () => ({ name: "knowledge-checks.json", content: state.content, exists: state.content !== null }),
  writeAppData: async (_name, content) => {
    state.writes += 1;
    if (state.failWrite) throw new Error("write failed");
    state.content = content;
    return { name: "knowledge-checks.json", bytes: content.length, fingerprint: "test", snapshot: null };
  },
};

function compileModule(sourcePath, requireMap) {
  const source = readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, isolatedModules: true }, fileName: sourcePath }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const localModule = { exports: {} };
  const localRequire = (specifier) => requireMap[specifier] ?? nativeRequire(specifier);
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
}

const checks = compileModule(join(ROOT, "src/lib/knowledgeChecks.ts"), { "./api": { api: fakeApi } });
const {
  checkHistoryKey,
  makeKnowledgeCheckRecord,
  readKnowledgeChecks,
  saveKnowledgeCheck,
  validateKnowledgeCheck,
} = checks;

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const evidence = {
  id: "evidence-one",
  docId: "doc-one",
  docHash: "a".repeat(64),
  extractionVersion: "extract-v1",
  fileName: "article.md",
  section: "定义",
  page: null,
  text: "定义：先观察再行动。",
  sourceKind: "unlabeled",
  role: "currentClaim",
  path: "/tmp/article.md",
  start: 0,
  end: "定义：先观察再行动。".length,
  quote: "定义：先观察再行动。",
  prefix: "",
  suffix: "后文说明边界。",
};
const packet = {
  contractVersion: 1,
  requestId: "knowledge-test-1",
  scopeVersionHash: "scope-a",
  evidence: [evidence],
  coverage: {
    extraction: { status: "complete", documentCount: 1, pageCount: { ready: 0, total: null }, sectionCount: { ready: 1, total: 1 }, gaps: [] },
    selectedEvidence: { status: "complete", evidenceIds: [evidence.id], roles: [{ role: "currentClaim", count: 1 }], gaps: [] },
  },
  estimatedTokens: 32,
  queries: ["观察"],
  gaps: [],
};
const task = {
  contractVersion: 2,
  requestId: "knowledge-test-1",
  mode: "selection",
  source: { path: evidence.path, quote: evidence.quote, start: evidence.start, end: evidence.end, prefix: "", suffix: evidence.suffix, heading: evidence.section },
  sourceVersion: { documentHash: evidence.docHash, extractionVersion: evidence.extractionVersion },
  understanding: "我理解为先观察，再行动。",
  libraryIds: ["library-a"],
  scopeVersionHash: packet.scopeVersionHash,
  packet,
  selectedEvidenceIds: [evidence.id],
  budget: { firstRoundInputTokens: 8000, cumulativeInputTokens: 16000, maxAppCalls: 2 },
};
const response = {
  contractVersion: 2,
  requestId: task.requestId,
  scopeVersionHash: task.scopeVersionHash,
  status: { kind: "complete" },
  answer: "检查完成。",
  questions: [],
  limitations: [],
  sources: [{ evidenceId: evidence.id, exactQuote: "定义：先观察" }],
  checks: [{ kind: "correct", text: "顺序理解正确。", sources: [{ evidenceId: evidence.id, exactQuote: evidence.quote }], suggestion: "继续核对边界。" }],
  supplements: [],
  gaps: [],
  packet,
  coverage: packet.coverage,
  usage: null,
  rounds: [{ kind: "initial", evidenceIds: [evidence.id], estimatedInputTokens: 32, status: { kind: "completed", usage: null } }],
};

console.log("\nKnowledge checks\n");
const record = makeKnowledgeCheckRecord(task, response, 1000);
ok("valid task and response create a v2 record", record.sourceKey === checkHistoryKey(task) && record.response.usage === null);
const proof = "sha256:" + "a".repeat(64);
const proofRecord = makeKnowledgeCheckRecord({ ...task, previewFingerprint: proof }, { ...response, assemblyFingerprint: proof }, 1000);
ok("runtime preview proofs do not change the legacy history schema", !("previewFingerprint" in proofRecord.task) && !("assemblyFingerprint" in proofRecord.response) && JSON.stringify(proofRecord) === JSON.stringify(record));
let mismatchedProofRejected = false;
try { makeKnowledgeCheckRecord({ ...task, previewFingerprint: proof }, { ...response, assemblyFingerprint: "sha256:" + "b".repeat(64) }); } catch { mismatchedProofRejected = true; }
ok("mismatched runtime proofs are rejected before stripping them for persistence", mismatchedProofRejected);
const noNewEvidence = makeKnowledgeCheckRecord(task, { ...response, rounds: [...response.rounds, { kind: "supplement", evidenceIds: [], estimatedInputTokens: 0, status: { kind: "skipped", reason: "noNewEvidence", usage: null } }] }, 1000);
ok("a refinement without new evidence is persisted as a skipped call", noNewEvidence.response.rounds[1].status.reason === "noNewEvidence" && noNewEvidence.response.rounds[1].status.usage === null);
const nativePacket = { ...packet, evidence: [{ ...evidence, pdf: null }] };
const nativeNull = makeKnowledgeCheckRecord({ ...task, source: { ...task.source, pdf: null }, packet: nativePacket }, { ...response, packet: nativePacket }, 1000);
ok("native null PDF anchors normalize to absent for Markdown results", nativeNull.task.source.pdf === undefined && nativeNull.response.packet.evidence[0].pdf === undefined);
let malformedPdfRejected = false;
try { makeKnowledgeCheckRecord(task, { ...response, packet: { ...packet, evidence: [{ ...evidence, pdf: 0 }] } }); } catch { malformedPdfRejected = true; }
ok("non-null malformed PDF anchors remain rejected", malformedPdfRejected);
const saved = await saveKnowledgeCheck(record);
ok("history writes to independent knowledge-checks storage", state.writes === 1 && state.content.includes("knowledge-test-1"));
const idempotent = await saveKnowledgeCheck(record);
ok("same request id is idempotent", idempotent.id === saved.id && state.writes === 1);
ok("history parser returns the saved record", (await readKnowledgeChecks()).length === 1);

const persistedContent = state.content;
const originalRecord = makeKnowledgeCheckRecord(task, response, 1000, "这是用户原本写下的理解。");
state.content = null;
const savedOriginal = await saveKnowledgeCheck(originalRecord);
const originalRoundTrip = await readKnowledgeChecks();
ok("original understanding survives save and reload", savedOriginal.originalUnderstanding === "这是用户原本写下的理解。" && originalRoundTrip[0]?.originalUnderstanding === savedOriginal.originalUnderstanding);
state.content = JSON.stringify({ version: 1, records: [record] });
const legacyRoundTrip = await readKnowledgeChecks();
ok("older records without original understanding remain readable", legacyRoundTrip[0]?.originalUnderstanding === undefined);
state.content = persistedContent;

const changedResponse = { ...response, answer: "不同结果" };
let duplicateRejected = false;
try { await saveKnowledgeCheck(makeKnowledgeCheckRecord(task, changedResponse, 1001)); } catch { duplicateRejected = true; }
ok("same request id cannot overwrite a different response", duplicateRejected && (await readKnowledgeChecks()).length === 1);

let quoteRejected = false;
try { validateKnowledgeCheck(task, { ...response, checks: [{ ...response.checks[0], sources: [{ evidenceId: evidence.id, exactQuote: "不在原文" }] }] }); } catch { quoteRejected = true; }
ok("citations must be exact substrings of packet evidence", quoteRejected);

state.content = JSON.stringify({ version: 1, records: [{ ...record, unexpected: true }] });
let unknownRejected = false;
try { await readKnowledgeChecks(); } catch { unknownRejected = true; }
ok("unknown persisted fields are rejected", unknownRejected);

state.content = null;
state.failWrite = true;
let writeRejected = false;
try { await saveKnowledgeCheck(record); } catch { writeRejected = true; }
ok("write failures are surfaced without claiming a saved result", writeRejected && state.content === null);
state.failWrite = false;

const documentTask = { ...task, requestId: "knowledge-test-document", mode: "document", source: { ...task.source, quote: "", start: 0, end: 0, prefix: "", suffix: "" }, libraryIds: ["library-b"] };
const selectionKey = checkHistoryKey(task);
const documentKey = checkHistoryKey(documentTask);
ok("history key separates mode and library scope", selectionKey !== documentKey && selectionKey.includes("library-a") && documentKey.includes("library-b"));

console.log(`\n${pass} passed · ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
