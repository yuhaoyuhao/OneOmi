// 读 Omia 的数据面 —— 侧栏那棵树的真相源。
//
// 🔴 这份是 `omia ls` 与 `scripts/omia-tag.mjs` 的共用底座。
//    两边各写一份迟早漂移（一边改了读法另一边没跟上），所以抽在这里。
//
// 数据在哪：
//   标签      ~/.omia/tags.json（普通 JSON，Omia 每 3 秒重读一次，写完不用重启）
//   最近/文件夹 WebKit 的 localStorage（键 omon.recent / omon.folders）

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, dirname } from "node:path";
import { execFileSync } from "node:child_process";

const HOME = homedir();
export const TAGS_PATH = join(HOME, ".omia", "tags.json");
const WEBKIT_ROOT = join(HOME, "Library", "WebKit", "com.jane.xiaoeromon", "WebsiteData", "Default");

/**
 * 读 Omia 的 localStorage。
 * 🔴 值是 UTF-16LE：`sqlite3` 的 `cast(value as text)` 会在第一个 null 字节处截断，
 *    必须取 hex 再解码。这个坑踩过一次，别再用 cast。
 */
export function readLocalStorage(key) {
  let db = null;
  const walk = (dir) => {
    if (db || !existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (db) return;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "localstorage.sqlite3") db = p;
    }
  };
  walk(WEBKIT_ROOT);
  if (!db) return null;

  let hex;
  try {
    hex = execFileSync("sqlite3", [db, `select hex(value) from ItemTable where key='${key}';`])
      .toString().trim();
  } catch { return null; }
  if (!hex) return null;

  const buf = Buffer.from(hex, "hex");
  for (const enc of ["utf16le", "utf8"]) {
    try {
      const parsed = JSON.parse(buf.toString(enc));
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* 换下一种 */ }
  }
  return null;
}

export function loadTags() {
  if (!existsSync(TAGS_PATH)) return { version: 1, tags: [], files: {} };
  try {
    const ix = JSON.parse(readFileSync(TAGS_PATH, "utf8"));
    return {
      version: 1,
      tags: Array.isArray(ix.tags) ? ix.tags : [],
      files: ix.files && typeof ix.files === "object" ? ix.files : {},
    };
  } catch {
    return { version: 1, tags: [], files: {} };
  }
}

/** 挂进来的文件夹：递归到 3 层，和 Omia 的 list_dir_deep 对齐。 */
const SKIP_EXT = new Set(["ds_store", "localized"]);
export function scanDir(dir, depth = 0, out = []) {
  if (depth > 3 || out.length >= 2000) return out;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) scanDir(p, depth + 1, out);
    else if (!SKIP_EXT.has(e.name.split(".").pop()?.toLowerCase() ?? "")) out.push(p);
  }
  return out;
}

/**
 * Omia「看得见」的全部文件：最近打开过的 + 挂进来的文件夹里的 + **已经打了标签的**。
 *
 * 🔴 第三类不能漏。打过标签的文件可能既不在 recent 也不在挂载文件夹里
 *（用户打完标签过阵子，它就从最近列表挤出去了），但 Omia 侧栏的标签页照样显示它。
 * 漏了它会让 agent 得出「一个标签都没打过」的错误结论，进而重新造一套标签体系。
 */
export function collectVisible(ix = loadTags()) {
  const seen = new Map();
  const add = (path, name, source) => {
    if (!seen.has(path)) seen.set(path, { path, name, source });
  };
  for (const it of readLocalStorage("omon.recent") ?? []) {
    if (it?.path) add(it.path, it.name ?? basename(it.path), "recent");
  }
  for (const f of readLocalStorage("omon.folders") ?? []) {
    if (f?.linkedPath) for (const p of scanDir(f.linkedPath)) add(p, basename(p), "linked");
  }
  for (const [p, e] of Object.entries(ix.files ?? {})) {
    if (e?.tags?.length) add(p, e.name ?? basename(p), "tagged");
  }
  return [...seen.values()];
}

/** 一个文件的完整画像（给 agent 判断用）。 */
export function profile(f, ix) {
  const ext = (f.name.split(".").pop() ?? "").toLowerCase();
  let size = -1, mtime = 0;
  try { const st = statSync(f.path); size = st.size; mtime = Math.floor(st.mtimeMs / 1000); } catch { /* 文件没了 */ }
  return {
    path: f.path,
    name: f.name,
    dir: basename(dirname(f.path)),
    ext,
    size,
    mtime,
    source: f.source,
    tags: ix.files[f.path]?.tags ?? [],
    exists: size >= 0,
  };
}
