#!/usr/bin/env node
// oneomi ls —— 看见 OneOmi 里到底有什么文件（整理的第一步）。
//
// 🔴 优先读 App 导出的 `sidebar.json` —— **这是跨平台的那条路**。
//    回退才去啃 WebKit 的私有 localstorage.sqlite3：那是在读别人的
//    内部格式（人家改结构我们就瞎），只为兼容旧版。
//
//   oneomi ls [--untagged] [--limit N] [--json]

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";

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

function readJson(name) {
  try {
    const raw = readFileSync(join(HOME, name), "utf8");
    return JSON.parse(raw);
  } catch { return null; }
}

/** macOS 回退：WebKit localStorage（只读，仅为兼容旧版 App）。 */
function readWebkitLocalStorage(key) {
  const root = join(homedir(), "Library", "WebKit", "com.oneomi.app", "WebsiteData", "Default");
  const found = findDb(root);
  if (!found) return null;
  try {
    const hex = execFileSync("sqlite3", [
      found, `select hex(value) from ItemTable where key='${key}';`,
    ]).toString().trim();
    if (!hex) return null;
    const buf = Buffer.from(hex, "hex");
    for (const enc of ["utf16le", "utf8"]) {
      try {
        const p = JSON.parse(buf.toString(enc));
        if (p && typeof p === "object") return p;
      } catch { /* 换下一种 */ }
    }
  } catch { /* sqlite3 不在或表结构变了 */ }
  return null;
}

function findDb(dir) {
  let db = null;
  const walk = (d) => {
    if (db || !existsSync(d)) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      if (db) return;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "localstorage.sqlite3") db = p;
    }
  };
  walk(dir);
  return db;
}

function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const untagged = argv.includes("--untagged");
  const li = argv.indexOf("--limit");
  let limit = 200;
  if (li >= 0) {
    const raw = argv[li + 1];
    if (!raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new Error(`--limit 要一个正整数，收到 ${raw ?? "(空)"}`);
    }
    limit = Number(raw);
  }

  // 最近打开
  let recent = [];
  const sidebar = readJson("sidebar.json");
  if (sidebar?.recent) {
    recent = sidebar.recent;
  } else {
    recent = readWebkitLocalStorage("oneomi.recent") ?? [];
  }

  // 标签
  const tags = readJson("tags.json") ?? { version: 1, tags: [], files: {} };

  // 合并：recent + tags 里的文件
  const all = new Map();
  for (const p of recent) {
    all.set(p, { path: p, name: p.split("/").pop() ?? p, ext: extOf(p), tags: [] });
  }
  for (const [p, e] of Object.entries(tags.files ?? {})) {
    const cur = all.get(p);
    if (cur) cur.tags = e.tags ?? [];
    else all.set(p, { path: p, name: e.name ?? p.split("/").pop() ?? p, ext: extOf(p), tags: e.tags ?? [] });
  }

  let list = Array.from(all.values());
  if (untagged) list = list.filter((f) => (f.tags ?? []).length === 0);
  list = list.slice(0, limit);

  if (asJson) {
    process.stdout.write(JSON.stringify({
      total: all.size,
      showing: list.length,
      untagged: untagged || undefined,
      taxonomy: tags.tags ?? [],
      files: list,
    }, null, 2) + "\n");
    return;
  }

  if (list.length === 0) {
    process.stdout.write(untagged ? "没有未打标签的文件。\n" : "OneOmi 里还没有文件。先用 oneomi open 打开一个。\n");
    return;
  }

  const byTag = new Map();
  for (const f of list) {
    const key = (f.tags ?? []).length ? f.tags.join("+") : "（未打标签）";
    if (!byTag.has(key)) byTag.set(key, []);
    byTag.get(key).push(f);
  }
  for (const [tag, files] of byTag) {
    process.stdout.write(`\n${tag} · ${files.length}\n`);
    for (const f of files) {
      const ic = f.ext.toUpperCase().slice(0, 4).padEnd(4);
      process.stdout.write(`  ${ic}  ${f.name}\n`);
    }
  }
  process.stdout.write(`\n共 ${all.size} 个文件，本次显示 ${list.length} 个。\n`);
}

function extOf(p) {
  const n = p.split("/").pop() ?? p;
  const i = n.lastIndexOf(".");
  return i > 0 ? n.slice(i + 1).toLowerCase() : "";
}

main();
