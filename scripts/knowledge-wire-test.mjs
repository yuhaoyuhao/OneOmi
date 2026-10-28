// Replay actual native output through the production frontend parsers.
// This is an offline contract check; it never starts Codex or writes app data.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const arg = (key) => args[args.indexOf(key) + 1];
// 这个脚本要拿真实的 native 输出才能跑，缺参数不是回归 —— 给一句能照着
// 做的提示，别甩一整页 Node 堆栈。
if (!args.includes("--input") || !args.includes("--results")) {
  console.error("用法：node scripts/knowledge-wire-test.mjs --input input.json --results native-output.json [--out report.json]");
  console.error("  --input   由 knowledge-evaluate.mjs --stage prepare 产出的请求集");
  console.error("  --results 同一批请求的 native 输出（requestId 必须与 input 对应）");
  console.error("注意：这是离线契约检查，需要先跑 prepare 与 native 回放，不在 npm test 链路里。");
  process.exit(2);
}
const inputBytes = readFileSync(arg("--input"));
const input = JSON.parse(inputBytes);
const output = JSON.parse(readFileSync(arg("--results"), "utf8"));
const inputHash = createHash("sha256").update(inputBytes).digest("hex");
if (output.inputHash !== inputHash) throw new Error("Native output belongs to a different input");

const sourcePath = join(root, "src/lib/knowledgeChecks.ts");
const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: sourcePath,
}).outputText;
const module = { exports: {} };
const nativeRequire = createRequire(import.meta.url);
vm.runInThisContext(`(function(require,module,exports){\n${compiled}\n})`, { filename: sourcePath })(
  (name) => name === "./api" ? { api: {} } : nativeRequire(name), module, module.exports,
);

const inputRequestIds = (input.cases ?? []).map((item) => item.request?.requestId);
for (const [name, value] of [["cases", input.cases], ["packets", output.packets], ["aiResponses", output.aiResponses]]) {
  if (!Array.isArray(value)) throw new Error(`Native output/input field is not an array: ${name}`);
}
const failures = [...(output.errors ?? []), ...(output.aiErrors ?? [])];
// 🔴 早先 passed 只看 failures 是否为空，于是**空输出会被判为通过**：
//    packets 与 aiResponses 都是空数组时，两个 for 循环一次都不执行，
//    failures 保持为空 → passed:true、退出码 0。
//    这里把「数量与请求 id 集合」钉死：每个 case 都必须有对应的 packet
//    与 aiResponse，多出来的、重复的、认不出的都算失败。
const packetList = output.packets;
const responseList = output.aiResponses;
const packetIds = packetList.map((packet) => packet.requestId);
const responseIds = responseList.map((response) => response.requestId);
const expectedCount = input.cases.length;
if (expectedCount === 0) failures.push({ requestId: null, error: "input.cases is empty; nothing was verified" });
for (const [name, ids] of [["packets", packetIds], ["aiResponses", responseIds]]) {
  if (ids.length !== expectedCount) {
    failures.push({ requestId: null, error: `${name} count ${ids.length} does not match input.cases count ${expectedCount}` });
  }
  const duplicated = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  if (duplicated.length > 0) {
    failures.push({ requestId: null, error: `${name} contains duplicate requestIds: ${duplicated.join(", ")}` });
  }
  for (const id of ids) {
    if (!inputRequestIds.includes(id)) failures.push({ requestId: id, error: `${name} has a requestId that is not in input.cases` });
  }
}
for (const id of inputRequestIds) {
  if (!packetIds.includes(id)) failures.push({ requestId: id, error: "no packet for this case; the case was silently skipped" });
  if (!responseIds.includes(id)) failures.push({ requestId: id, error: "no aiResponse for this case; the case was silently skipped" });
}

let packets = 0;
let responses = 0;
for (const packet of packetList) {
  try { module.exports.parseKnowledgeRetrievalPacket(packet); packets += 1; }
  catch (error) { failures.push({ requestId: packet.requestId, error: error.message }); }
}
for (const response of responseList) {
  try {
    const item = input.cases.find((item) => item.request.requestId === response.requestId);
    if (!item) throw new Error("Response has no input request");
    const request = item.request;
    const document = input.documents.find((document) => document.path === request.source.path);
    const packet = output.packets.find((packet) => packet.requestId === response.requestId);
    const libraryIds = (item.libraryRoots ?? request.libraryIds).map((id) => output.scopes[id] ?? id);
    const task = {
      contractVersion: 2,
      requestId: response.requestId,
      mode: request.mode,
      ...(request.focusSectionId ? { focusSectionId: request.focusSectionId } : {}),
      source: request.source,
      sourceVersion: {
        documentHash: request.sourceVersion.documentHash,
        extractionVersion: document?.upserts.at(-1)?.extractionVersion ?? request.sourceVersion.extractionVersion,
      },
      understanding: request.understanding,
      libraryIds,
      scopeVersionHash: response.scopeVersionHash,
      packet,
      selectedEvidenceIds: packet.evidence.map((evidence) => evidence.id),
      budget: { ...request.budget, maxAppCalls: 2 },
    };
    module.exports.makeKnowledgeCheckRecord(task, response, 1);
    responses += 1;
  } catch (error) { failures.push({ requestId: response.requestId, error: error.message }); }
}
const report = { inputHash, expectedCases: expectedCount, packets, responses, failures, passed: failures.length === 0 };
if (args.includes("--out")) writeFileSync(arg("--out"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
if (!report.passed) process.exitCode = 1;
