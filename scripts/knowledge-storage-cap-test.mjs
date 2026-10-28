// Persistence caps must fail explicitly instead of silently deleting old
// knowledge history or deep jobs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(fileURLToPath(new URL("..", import.meta.url)));
const compile = (path, map) => {
  const source = readFileSync(join(ROOT, path), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, isolatedModules: true }, fileName: path }).outputText;
  const nativeRequire = createRequire(import.meta.url);
  const localModule = { exports: {} };
  const localRequire = (specifier) => map[specifier] ?? nativeRequire(specifier);
  const factory = vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: path });
  factory(localRequire, localModule, localModule.exports);
  return localModule.exports;
};
const ok = (name, value) => { if (value) console.log(`  ✓ ${name}`); else { console.log(`  ✗ ${name}`); process.exitCode = 1; } };

const state = { deep: null, checks: null };
const api = { readAppData: async (name) => ({ name, content: name === "knowledge-deep-jobs.json" ? state.deep : state.checks, exists: true }), writeAppData: async (name, content) => { if (name === "knowledge-deep-jobs.json") state.deep = content; else state.checks = content; return { name, bytes: content.length, fingerprint: "test", snapshot: null }; } };
const checkModule = compile("src/lib/knowledgeChecks.ts", { "./api": { api } });
const deepModule = compile("src/lib/knowledgeDeepJobs.ts", { "./api": { api }, "./knowledgeChecks": checkModule });
const { makeKnowledgeCheckRecord, checkHistoryKey, deleteKnowledgeCheck, saveKnowledgeCheck } = checkModule;
const { createDeepJob, saveDeepJob } = deepModule;

const evidence = { id: "e-1", docId: "doc-1", docHash: "a".repeat(64), extractionVersion: "extract-v1", fileName: "article.md", section: "全文", page: null, text: "先观察再行动。", sourceKind: "unlabeled", role: "currentClaim", path: "/docs/article.md", start: 0, end: "先观察再行动。".length, quote: "先观察再行动。", prefix: "", suffix: "" };
const taskFor = (requestId) => ({ contractVersion: 2, requestId, mode: "selection", source: { path: evidence.path, quote: evidence.quote, start: 0, end: evidence.quote.length, prefix: "", suffix: "", heading: "全文" }, sourceVersion: { documentHash: evidence.docHash, extractionVersion: evidence.extractionVersion }, understanding: "先观察再行动。", libraryIds: [], scopeVersionHash: "scope-1", packet: { contractVersion: 1, requestId, scopeVersionHash: "scope-1", evidence: [evidence], coverage: { extraction: { status: "complete", documentCount: 1, pageCount: { ready: 0, total: null }, sectionCount: { ready: 1, total: 1 }, gaps: [] }, selectedEvidence: { status: "complete", evidenceIds: [evidence.id], roles: [{ role: "currentClaim", count: 1 }], gaps: [] } }, estimatedTokens: 20, queries: [], gaps: [] }, selectedEvidenceIds: [evidence.id], budget: { firstRoundInputTokens: 8000, cumulativeInputTokens: 16000, maxAppCalls: 2 } });
const responseFor = (task) => ({ contractVersion: 2, requestId: task.requestId, scopeVersionHash: task.scopeVersionHash, status: { kind: "complete" }, answer: "完成", questions: [], limitations: [], sources: [], checks: [{ kind: "correct", text: "正确", sources: [{ evidenceId: evidence.id, exactQuote: evidence.quote }], suggestion: "" }], supplements: [], gaps: [], packet: task.packet, coverage: task.packet.coverage, usage: null, rounds: [{ kind: "initial", evidenceIds: [evidence.id], estimatedInputTokens: 20, status: { kind: "completed", usage: null } }] });

console.log("\nKnowledge storage caps\n");
const historyRecords = [];
for (let index = 0; index < 500; index += 1) { const task = taskFor(`history-${index}`); const record = makeKnowledgeCheckRecord(task, responseFor(task), index + 1); historyRecords.push(record); }
state.checks = JSON.stringify({ version: 1, records: historyRecords });
const intactChecks = state.checks;
state.checks = "";
let emptyRejected = false;
try {
  const task = taskFor("empty-file-must-not-clear-history");
  await saveKnowledgeCheck(makeKnowledgeCheckRecord(task, responseFor(task), 501));
} catch (error) {
  emptyRejected = error?.code === "invalid-knowledge-checks";
}
ok("空的已有历史文件拒绝写入且保持原样", emptyRejected && state.checks === "");
state.checks = intactChecks;
let historyRejected = false;
let historyError = null;
try { const task = taskFor("history-500"); await saveKnowledgeCheck(makeKnowledgeCheckRecord(task, responseFor(task), 501)); } catch (error) { historyError = error; historyRejected = true; }
ok("501st history record is rejected without dropping old snapshots", historyRejected
  && historyError?.code === "invalid-knowledge-checks"
  && /删除一条/.test(historyError.message)
  && JSON.parse(state.checks).records.length === 500);
ok("a user can delete one history snapshot to release the cap", await deleteKnowledgeCheck("history-0-analysis") && JSON.parse(state.checks).records.length === 499);
const releasedTask = taskFor("history-500");
await saveKnowledgeCheck(makeKnowledgeCheckRecord(releasedTask, responseFor(releasedTask), 501));
ok("deleting one history snapshot allows a new record", JSON.parse(state.checks).records.length === 500
  && JSON.parse(state.checks).records.some((record) => record.id === "history-500-analysis"));

const deepInput = (id) => ({ id, source: { path: "/docs/article.md", quote: "", start: 0, end: 0, prefix: "", suffix: "", heading: "全文" }, sourceVersion: { documentHash: evidence.docHash, extractionVersion: evidence.extractionVersion }, understanding: "理解", libraryIds: [], scopeVersionHash: "scope-1", budget: { maxInputTokens: 1000, maxAppCalls: 2, maxBatches: 1 }, batches: [{ id: `${id}-batch`, index: 0, sectionId: "section-1", evidenceIds: [], task: null, attempts: [], status: { kind: "pending" } }] });
for (let index = 0; index < 50; index += 1) await createDeepJob(deepInput(`deep-${index}`));
let deepRejected = false;
let deepError = null;
try { await createDeepJob(deepInput("deep-50")); } catch (error) { deepError = error; deepRejected = true; }
ok("51st deep job is rejected without deleting existing jobs", deepRejected
  && deepError?.code === "invalid-knowledge-checks"
  && /上限/.test(deepError.message)
  && JSON.parse(state.deep).jobs.length === 50);
const existing = JSON.parse(state.deep).jobs[0];
await saveDeepJob({ ...existing, status: { kind: "paused", pausedAt: Date.now(), reason: "user" } });
ok("updating an existing deep job remains allowed at the cap", JSON.parse(state.deep).jobs[0].status.kind === "paused");

console.log(`\n${process.exitCode ? "0" : "all"} cap checks complete\n`);
