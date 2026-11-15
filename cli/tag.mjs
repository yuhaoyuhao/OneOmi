#!/usr/bin/env node
// oneomi tag —— 读写 OneOmi 的标签。
//
//   oneomi tag scan [--all]
//   oneomi tag apply '<json>' [--dry-run]
//
// 🔴 分工是**故意的**：脚本只做 IO，语义判断（起什么标签）留给 agent。
//    先 scan 看清现有标签体系再定，能复用就别造新词（整体控制在 20 个以内）。
// 🔴 只处理还没打标签的条目 —— 用户手打的最准，不覆盖。

import { readFileSync, writeFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { acquireDataFileLock, fieldArray, readDataJson, snapshotFile } from "./common.mjs";

// 🔴 stdout 只出 JSON —— 任何未捕获异常都往 stderr 走。
//    Node 默认会把未捕获异常连堆栈一起打进 stderr，那对 agent 是噪音；
//    更糟的是某些路径会打到 stdout，让 JSON.parse 直接失败。
process.on("uncaughtException", (e) => {
  process.stderr.write(`oneomi: ${e?.message ?? e}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  process.stderr.write(`oneomi: ${e?.message ?? e}\n`);
  process.exit(1);
});


const HOME = process.env.ONEOMI_HOME ?? join(homedir(), ".oneomi");
const TAGS_FILE = join(HOME, "tags.json");

const MAX_TAGS = 20;   // 标签体系上限：超了说明在造新词

/**
 * 🔴 **只有文件不存在才返回空标签库**。
 *    以前解析失败也返回空库，apply 随后只把本次计划里的文件写回去 ——
 *    其它文件的手工标签（包括用户自己打的）被一次坏 JSON 全部清空。
 */
function readTags() {
  const d = readDataJson(TAGS_FILE, "tags.json");
  if (d === null) return { version: 1, tags: [], files: {} };
  if (typeof d !== "object" || Array.isArray(d)) {
    throw new Error("tags.json 的顶层不是对象，文件可能已损坏。已停止，没有写入。");
  }
  const files = d.files ?? {};
  if (typeof files !== "object" || Array.isArray(files)) {
    throw new Error("tags.json 的 files 不是对象，文件可能已损坏。已停止，没有写入。");
  }
  return { version: d.version ?? 1, tags: fieldArray(d, "tags", "tags.json"), files };
}

/** 🔴 写之前先存快照 —— 落在 .snapshots/tags.json/，`oneomi versions restore` 能退回。 */
function writeTags(t) {
  snapshotFile(TAGS_FILE);
  // 原子写：写临时文件再 rename，避免 App 读到半截 JSON
  const tmp = `${TAGS_FILE}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(t, null, 2), "utf8");
    // 同卷 rename 是原子的：App 永远读不到半截 JSON
    renameSync(tmp, TAGS_FILE);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 已经没了更好 */ }
    throw error;
  }
}

function statOf(p) {
  try {
    const s = statSync(p);
    if (!s.isFile()) return null;
    return { size: s.size, mtime: Math.floor(s.mtimeMs) };
  } catch { return null; }
}

function main() {
  const argv = process.argv.slice(2);
  const action = argv[0];
  const dryRun = argv.includes("--dry-run");

  if (action === "scan") {
    const all = argv.includes("--all");
    const t = readTags();
    const untagged = Object.entries(t.files).filter(([, e]) => (e.tags ?? []).length === 0);
    const tagged = Object.entries(t.files).filter(([, e]) => (e.tags ?? []).length > 0);
    const shown = all ? [...untagged, ...tagged] : untagged;

    process.stdout.write(JSON.stringify({
      taxonomy: t.tags,
      taxonomySize: t.tags.length,
      taxonomyBudget: MAX_TAGS,
      untagged: untagged.length,
      tagged: tagged.length,
      files: shown.map(([p, e]) => ({
        path: p,
        name: e.name ?? p.split("/").pop(),
        exists: !!statOf(p),
        tags: e.tags ?? [],
      })),
    }, null, 2) + "\n");
    return;
  }

  if (action === "apply") {
    const planJson = argv[1];
    if (!planJson || planJson.startsWith("--")) {
      process.stderr.write(
        "用法：oneomi tag apply '<json>' [--dry-run]\n" +
        '计划形如：{"/abs/path.pdf": ["工作","报销"]}\n',
      );
      process.exit(1);
    }
    let plan;
    try { plan = JSON.parse(planJson); }
    catch (e) {
      process.stderr.write(`计划不是合法 JSON：${e.message}\n`);
      process.exit(1);
    }

    const releaseLock = dryRun ? null : acquireDataFileLock(TAGS_FILE);
    if (releaseLock) process.once("exit", releaseLock);
    const t = readTags();
    const next = { version: t.version, tags: [...t.tags], files: { ...t.files } };
    const applied = [];
    const skipped = [];
    const warnings = [];

    for (const [path, want] of Object.entries(plan)) {
      const st = statOf(path);
      if (!st) { skipped.push({ path, why: "文件不存在或不是普通文件" }); continue; }

      const cur = next.files[path] ?? {
        name: path.split("/").pop() ?? path, ...st, tags: [],
      };

      // 🔴 只补标签，不覆盖用户手打的
      if ((cur.tags ?? []).length > 0) {
        skipped.push({ path, why: `已有标签 [${cur.tags.join(",")}]，不覆盖` });
        continue;
      }
      if (!Array.isArray(want) || want.length === 0) {
        skipped.push({ path, why: "标签必须是非空数组" });
        continue;
      }

      for (const tag of want) {
        if (typeof tag !== "string" || !tag.trim()) {
          warnings.push(`跳过空标签：${path}`);
          continue;
        }
        if (!next.tags.includes(tag)) next.tags.push(tag);
      }
      const tags = want.filter((t) => typeof t === "string" && t.trim());
      if (tags.length === 0) {
        skipped.push({ path, why: "没有有效标签（全是空串或非字符串）" });
        continue;
      }
      next.files[path] = { ...cur, ...st, tags };
      applied.push({ path, tags });
    }

    if (next.tags.length > MAX_TAGS) {
      warnings.push(
        `标签体系已达 ${next.tags.length} 个，超过建议上限 ${MAX_TAGS}。` +
        "先合并同义标签再继续 —— 词太多就等于没有分类。",
      );
    }

    if (!dryRun) {
      writeTags(next);
    }

    // 🔴 区分「写失败」与「写成了但有提醒」。
    //
    //   标签超上限是**建议**，不是错误 —— 数据已经正确落盘了。
    //   之前它会同时把 ok 置 false 并 exit 1，agent 看到失败就会重试，
    //   于是同一个 plan 被应用两遍、标签重复添加。实测过。
    const ok = skipped.length === 0;
    process.stdout.write(JSON.stringify({
      ok,
      dryRun,
      applied,
      skipped,
      taxonomy: next.tags,
      warnings,
    }, null, 2) + "\n");
    process.exit(ok ? 0 : 1);
  }

  process.stderr.write("用法：oneomi tag scan [--all] | oneomi tag apply '<json>' [--dry-run]\n");
  process.exit(1);
}

main();
