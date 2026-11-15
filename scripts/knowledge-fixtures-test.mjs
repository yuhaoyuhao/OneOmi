// Phase 0 fixture contract checks. This validates the gold corpus and extraction
// shape only; it does not claim that retrieval or an AI model has passed.
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(join(fileURLToPath(import.meta.url), "../.."));
const FIXTURE_ROOT = join(ROOT, "examples", "knowledge-validation");
const MANIFEST_PATH = join(ROOT, "examples", "knowledge-validation-cases.json");
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

let pass = 0;
let fail = 0;
let skipped = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

const stableRef = (item) => JSON.stringify({
  sourcepath: item.sourcepath,
  page: item.page ?? null,
  quote: item.quote,
  role: item.role,
  expectedAvailability: item.expectedAvailability,
});

const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return { ...result, text: `${result.stdout ?? ""}${result.stderr ?? ""}` };
};

const normalizeFragment = (value) => value
  .normalize("NFKC")
  .toLocaleLowerCase()
  .replace(/\s+/gu, " ")
  .replace(/\s*-\s*/gu, "-")
  .trim();

const extractionSnapshotPath = "/private/tmp/oneomi-knowledge-extractions-native.json";
let extractionSnapshot = null;
if (existsSync(extractionSnapshotPath)) {
  try {
    extractionSnapshot = JSON.parse(readFileSync(extractionSnapshotPath, "utf8"));
  } catch {
    extractionSnapshot = null;
  }
}
const snapshotDocuments = new Map((extractionSnapshot?.documents ?? []).map((item) => [item.relativePath, item]));
const canonicalSourceText = (relativePath) => {
  const sourcePath = join(FIXTURE_ROOT, relativePath);
  if (relativePath.startsWith("materials/")) return readFileSync(sourcePath, "utf8");
  const snapshot = snapshotDocuments.get(relativePath);
  if (snapshot) {
    const pageSegments = (snapshot.document?.pages ?? []).flatMap((page) => page.segments ?? []);
    if (pageSegments.length > 0) return pageSegments.map((segment) => segment.text ?? "").join(" ");
    return (snapshot.document?.sections ?? []).map((section) => section.renderedText ?? "").join(" ");
  }
  return run("pdftotext", ["-layout", sourcePath, "-"]).stdout ?? "";
};

console.log("\nKnowledge-validation fixture contract\n");
ok("manifest schema version", manifest.schema_version === "knowledge-validation.v2");
ok("pre-tuning contract is frozen", manifest.contract_version === "phase0-pre-tuning-v2" && manifest.frozen_before_retrieval_tuning === true && manifest.freeze_date === "2026-10-17");
ok("scoring excludes unavailable evidence", manifest.scoring_contract?.retrievable_denominator_only === true && manifest.scoring_contract?.unavailable_evidence_is_not_retrieval_success === true && manifest.scoring_contract?.unavailable_critical_evidence_blocks_complete_status === true);
ok("gold manifest is outside runtime fixture directory", relative(FIXTURE_ROOT, MANIFEST_PATH).startsWith(".."));
ok("manifest has at least 30 cases", Array.isArray(manifest.cases) && manifest.cases.length >= 30, String(manifest.cases?.length));
ok("manifest declares 36 cases", manifest.counts?.total === manifest.cases?.length && manifest.cases?.length === 36);
ok("development split is 24", manifest.counts?.development === 24 && manifest.cases.filter((item) => item.split === "development").length === 24);
ok("holdout split is 12", manifest.counts?.holdout === 12 && manifest.cases.filter((item) => item.split === "holdout").length === 12);
ok("holdout is approximately one third", manifest.counts?.holdout / manifest.counts?.total >= 0.25 && manifest.counts?.holdout / manifest.counts?.total <= 0.4);

const caseIds = new Set();
for (const item of manifest.cases) {
  const prefix = item.case_id ?? "missing-case-id";
  ok(`${prefix}: unique case id`, !caseIds.has(item.case_id));
  caseIds.add(item.case_id);
  const required = ["sourcepath", "mode", "understanding", "expected_checks", "required_evidence", "critical_evidence", "split"];
  ok(`${prefix}: required fields`, required.every((field) => Object.hasOwn(item, field)));
  ok(`${prefix}: relative source path`, typeof item.sourcepath === "string" && !item.sourcepath.startsWith("/") && !item.sourcepath.includes(".."));
  ok(`${prefix}: mode and split`, ["selection", "whole"].includes(item.mode) && ["development", "holdout"].includes(item.split));
  ok(`${prefix}: non-empty understanding`, typeof item.understanding === "string" && item.understanding.trim().length > 12);
  ok(`${prefix}: selection quote present when needed`, item.mode !== "selection" || (typeof item.selectionquote === "string" && item.selectionquote.length > 0));
  if (item.mode === "selection" && typeof item.selectionquote === "string") {
    const canonical = canonicalSourceText(item.sourcepath);
    // 扫描 PDF 没有文字层，原文只存在于本机 native OCR 提取快照里。快照缺失且文字层为空时无法判断，标为跳过而不是失败。
    if (!snapshotDocuments.has(item.sourcepath) && !item.sourcepath.startsWith("materials/") && canonical.trim() === "") {
      skipped += 1;
      console.log(`  - ${prefix}: selectionquote is canonical source text — skipped：${item.sourcepath} 无文字层，且缺少 ${extractionSnapshotPath}`);
    } else {
      ok(`${prefix}: selectionquote is canonical source text`, normalizeFragment(canonical).includes(normalizeFragment(item.selectionquote)), `${item.selectionquote.slice(0, 90)}`);
    }
  }
  ok(`${prefix}: required evidence array`, Array.isArray(item.required_evidence) && item.required_evidence.length > 0);
  ok(`${prefix}: critical evidence array`, Array.isArray(item.critical_evidence) && item.critical_evidence.length > 0);
  const criticalRequired = item.required_evidence.filter((ref) => ref.critical);
  const criticalGold = new Set((item.critical_evidence ?? []).map(stableRef));
  ok(`${prefix}: critical evidence agrees`, criticalRequired.length === criticalGold.size && criticalRequired.every((ref) => criticalGold.has(stableRef(ref))));

  const runtimeSetup = item.runtimeSetup;
  const readyPaths = new Set(runtimeSetup?.readyPaths ?? []);
  const pendingPaths = new Set(runtimeSetup?.pendingPaths ?? []);
  const unavailablePaths = new Set(runtimeSetup?.unavailablePaths ?? []);
  const hasUnavailableCritical = item.critical_evidence.some((ref) => ref.expectedAvailability === "unavailable");
  ok(`${prefix}: unavailable critical blocks complete status`, !hasUnavailableCritical || item.expected_checks.coverage !== "complete");
  ok(`${prefix}: ready and pending paths are disjoint`, [...readyPaths].every((path) => !pendingPaths.has(path)));
  ok(`${prefix}: runtime setup is independent when needed`, !item.required_evidence.some((ref) => ref.expectedAvailability === "unavailable") || Boolean(runtimeSetup));
  const libraryPaths = runtimeSetup?.libraryPaths ?? runtimeSetup?.knowledge_paths ?? [];
  ok(`${prefix}: runtime setup paths are scoped`, !runtimeSetup || [...readyPaths, ...pendingPaths, ...unavailablePaths].every((path) => libraryPaths.includes(path)));
  ok(`${prefix}: evidence is within runtime scope`, !runtimeSetup || item.required_evidence.every((ref) => libraryPaths.includes(ref.sourcepath)));
  ok(`${prefix}: runtime setup has no hidden budget inference`, !runtimeSetup?.budget || (Number.isInteger(runtimeSetup.budget.firstRoundInputTokens) && Number.isInteger(runtimeSetup.budget.cumulativeInputTokens)));

  for (const ref of item.required_evidence ?? []) {
    const sourcePath = join(FIXTURE_ROOT, ref.sourcepath);
    ok(`${prefix}: evidence path ${ref.sourcepath}`, ref.sourcepath.startsWith("materials/") || ref.sourcepath.startsWith("pdf/"));
    ok(`${prefix}: evidence exists ${ref.sourcepath}`, existsSync(sourcePath));
    ok(`${prefix}: evidence quote and role`, typeof ref.quote === "string" && ref.quote.length > 8 && typeof ref.role === "string" && ref.role.length > 0);
    ok(`${prefix}: evidence page`, ref.page === null || (Number.isInteger(ref.page) && ref.page > 0));
    ok(`${prefix}: expected availability`, ["retrievable", "unavailable"].includes(ref.expectedAvailability));
    ok(`${prefix}: unavailable evidence is explicitly out of scope`, ref.expectedAvailability !== "unavailable" || unavailablePaths.has(ref.sourcepath));
    ok(`${prefix}: retrievable evidence is not marked unavailable`, ref.expectedAvailability !== "retrievable" || !unavailablePaths.has(ref.sourcepath));
    ok(`${prefix}: no chunk id dependency`, !Object.hasOwn(ref, "chunkid") && !Object.hasOwn(ref, "chunk_id"));
    if (ref.sourcepath.startsWith("materials/") && existsSync(sourcePath)) {
      const text = readFileSync(sourcePath, "utf8");
      ok(`${prefix}: quote is exact text`, text.includes(ref.quote), `${ref.sourcepath}: ${ref.quote.slice(0, 70)}`);
    }
  }
  ok(`${prefix}: no case labels in user material`, !/case[_ -]?id|kv-\d{3}|fixture[_ -]?case/i.test(item.understanding));
}

// ── poppler 依赖 ──
// pdfinfo / pdftotext 来自 poppler-utils（brew install poppler）。
// 早先没装时，每条 PDF 用例都以一种看不懂的方式红掉（status=null、
// stdout 是 undefined），最后还会在 `text.stdout.trim()` 上崩掉 ——
// 看上去像夹具坏了，其实只是环境缺工具。这里先探测一次，缺了就给一句
// 能照着做的提示，并跳过 PDF 用例（仍然记一次失败：那部分确实没验到）。
const missingTools = ["pdfinfo", "pdftotext"].filter((tool) => spawnSync(tool, ["-v"], { encoding: "utf8" }).error?.code === "ENOENT");
const popplerReady = missingTools.length === 0;
// 开发机默认跳过（可见地跳过，不伪装成通过）；发布/CI 设置
// ONEOMI_REQUIRE_POPPLER=1 后，缺工具就是失败。
const requirePoppler = process.env.ONEOMI_REQUIRE_POPPLER === "1" || process.argv.includes("--require-poppler");

const expectedPdfs = [
  ["pdf/native-lumen-observatory.pdf", [true, true, true]],
  ["pdf/scanned-river-glyphs.pdf", [false, false]],
  ["pdf/mixed-orbit-gardens.pdf", [true, false, true]],
  ["pdf/low-ocr-mosaic.pdf", [false]],
];

if (!popplerReady) {
  skipped += 1;
  console.log(`\n  ⚠ 缺少 poppler-utils：${missingTools.join(", ")} 不存在（ENOENT）。`);
  console.log("    PDF 页数与「哪些页有文字层」这组用例已跳过 —— 这是环境缺失，不是夹具回归。");
  console.log("    安装后重跑：brew install poppler");
  if (requirePoppler) {
    console.log("    ONEOMI_REQUIRE_POPPLER=1：要求 PDF 用例必须运行，计为失败。");
    fail += 1;
  }
} else {
  for (const [relativePath, expectedTextPages] of expectedPdfs) {
    const pdfPath = join(FIXTURE_ROOT, relativePath);
    ok(`${relativePath}: 夹具文件存在`, existsSync(pdfPath), pdfPath);
    const info = run("pdfinfo", [pdfPath]);
    ok(`${relativePath}: pdfinfo succeeds`, info.status === 0, info.text.trim());
    const pageMatch = info.text.match(/Pages:\s+(\d+)/);
    ok(`${relativePath}: page count`, Boolean(pageMatch) && Number(pageMatch[1]) === expectedTextPages.length, pageMatch?.[1]);
    for (let index = 0; index < expectedTextPages.length; index += 1) {
      const text = run("pdftotext", ["-f", String(index + 1), "-l", String(index + 1), pdfPath, "-"]);
      const stdout = String(text.stdout ?? "");
      const hasText = text.status === 0 && stdout.trim().length > 0;
      ok(`${relativePath}: page ${index + 1} text-layer state`, hasText === expectedTextPages[index], stdout.trim().slice(0, 90));
    }
  }
}

// 🔴 这一条早先只对 `find` 的输出（也就是**文件路径**）做正则，
//    夹具正文里写满 case-id 标记它照样绿。这里真的把每个文件读出来查。
const materialFiles = run("find", [FIXTURE_ROOT, "-type", "f", "-not", "-path", "*/pdf/*"]);
const materialPaths = materialFiles.status === 0 ? materialFiles.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
ok("列出夹具正文文件", materialFiles.status === 0 && materialPaths.length > 0, materialFiles.text.trim());
{
  const marker = /case[_ -]?id|kv-\d{3}|fixture[_ -]?case/i;
  const offenders = [];
  for (const filePath of materialPaths) {
    let body;
    try { body = readFileSync(filePath); }
    catch (error) { offenders.push(`${filePath}: 读不出来（${error.code ?? error.message}）`); continue; }
    const text = body.toString("utf8");
    const hit = marker.exec(text);
    if (hit) {
      const at = text.slice(0, hit.index).split("\n").length;
      offenders.push(`${filePath}:${at} 正文含标记 ${JSON.stringify(hit[0])} — ${text.slice(Math.max(0, hit.index - 30), hit.index + 30).replace(/\s+/g, " ")}`);
    }
  }
  ok(`source bodies contain no case-id markers（逐个读取 ${materialPaths.length} 个文件正文）`,
    offenders.length === 0, offenders.join("\n"));
}

console.log(`\n${pass} passed · ${fail} failed${skipped ? ` · ${skipped} skipped` : ""}\n`);
process.exit(fail === 0 ? 0 : 1);
