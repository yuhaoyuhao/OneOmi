// 读 Omia 的侧边栏现状（文件夹 / 最近打开 / 置顶 / 排序）。
//
// 🔴 优先读 app 导出的 `~/.omia/sidebar.json` —— **这是跨平台的那条路**。
//    Omia 每次侧边栏变动都会吐一份出来（见 src/lib/folderOps.ts 的 SIDEBAR_FILE）。
//
// 回退才去啃 WebKit 的私有 localstorage.sqlite3：只在 macOS 成立，
// 而且是在读别人的内部格式（人家改结构我们就瞎）。留着只为兼容还没升级的旧 app。
// Windows 版跑的是 WebView2 + LevelDB，这条回退在那儿根本不适用——所以那边
// 必须靠 sidebar.json。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";

const HOME = homedir();
const SIDEBAR_JSON = join(HOME, ".omia", "sidebar.json");

const WEBKIT_ROOT = join(HOME, "Library", "WebKit", "com.jane.xiaoeromon", "WebsiteData", "Default");

function findDb() {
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
  return db;
}

export function readLocalStorage(key) {
  const db = findDb();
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

/** app 导出的那份。跨平台，且不依赖任何内部格式。 */
function readExported() {
  if (!existsSync(SIDEBAR_JSON)) return null;
  try {
    const d = JSON.parse(readFileSync(SIDEBAR_JSON, "utf8"));
    if (!Array.isArray(d?.folders)) return null;
    return {
      folders: d.folders,
      recent: Array.isArray(d.recent) ? d.recent : [],
      pinned: Array.isArray(d.pinned) ? d.pinned : [],
      sorts: d.sorts && typeof d.sorts === "object" ? d.sorts : {},
      source: "export",
    };
  } catch { return null; }
}

/** 侧边栏现状：文件夹 + 最近打开。agent 派活前先看这个，才知道有哪些文件可以整理。 */
export function readSidebar() {
  const exported = readExported();
  if (exported) return exported;

  // 回退：老版本 app 还没导出过，只能去啃 WebKit 的 sqlite（仅 macOS）
  const folders = readLocalStorage("omon.folders") ?? [];
  const recent = readLocalStorage("omon.recent") ?? [];
  return {
    folders: Array.isArray(folders) ? folders : [],
    recent: Array.isArray(recent) ? recent : [],
    pinned: readLocalStorage("omon.pinned") ?? [],
    sorts: readLocalStorage("omon.folderSort") ?? {},
    source: "webkit-sqlite",
  };
}
