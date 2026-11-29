// cli 内部共用的小工具 —— 零依赖，**无副作用**（import 它不会跑任何命令）。
//
// 收在这里的都是「同一个坑要挡两次以上」的东西：
//   escHtml / safeHref / mdToHtml   —— 转义与链接协议白名单（write + convert 共用一份）
//   parseCsv                        —— RFC4180 引号解析（CSV→JSON 不能再用 split(",")）
//   withinDir / checkVersionId      —— 路径闸门（versions + MCP 共用一份）
//   readIndexFile / snapshotFile     —— 数据文件读写的保守策略（folder / tag / versions 共用）
//
// 🔴 本文件不允许 import channel.mjs —— 它被 channel 之外的脚本引用，
//    一旦反向依赖，那些脚本就会连带把通道拉起来。

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export function appDataDir() {
  return process.env.ONEOMI_HOME ?? join(homedir(), ".oneomi");
}

/**
 * 数据锁超过这个时长算陈旧。与 channel.mjs 的 LOCK_STALE_MS、Rust 的 store::LOCK_STALE 相同，
 * 出处是 resources/agent-channel.json 的 lockStaleMs（cli-selftest-test 核对）。
 * 🔴 不从 channel.mjs 导入：channel.mjs 在加载时就按 ONEOMI_HOME 定下数据目录，
 *    从这里导入会让它提前加载。
 */
export const DATA_LOCK_STALE_MS = 60_000;

// ─────────────────────────── HTML ───────────────────────────

/**
 * 🔴 属性值必须连引号一起转义。
 *    只转 & < > 的话，`[x](/a" onmouseover="alert(1))` 里的引号能闭合属性，
 *    生成的 HTML 就带上了事件处理器 —— 转义规则不是「差不多够用」。
 */
export function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SAFE_SCHEME = /^(https?|mailto):/;

function decodeEntities(text) {
  return String(text)
    .replace(/&#(\d+|x[0-9a-f]+);/gi, (_, reference) => {
      const code = reference[0].toLowerCase() === "x"
        ? Number.parseInt(reference.slice(1), 16)
        : Number(reference);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
        ? "\uFFFD"
        : String.fromCodePoint(code);
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/**
 * HTML → 纯文本/Markdown 的最小可用转换。
 * 🔴 不能把原始 HTML 当 .md/.txt 写出去：调用方会以为“转换成功”，
 *    拿到的却是一整页标签。这里只保留标题、列表、链接和换行。
 */
export function htmlToText(html) {
  let text = String(html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  text = text
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => `\n${"#".repeat(Number(level))} ${inner.replace(/<[^>]+>/g, "")}\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, "")}`)
    .replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const safe = safeHref(decodeEntities(href));
      return safe ? `[${label.replace(/<[^>]+>/g, "")}](${safe})` : label.replace(/<[^>]+>/g, "");
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|ul|ol|blockquote|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 链接协议白名单：http/https/mailto 与相对路径放行，其余（javascript:、data:、
 * vbscript:、协议相对的 //host）一律返回 null —— 调用方降级成纯文本。
 *
 * 🔴 判协议前先去掉控制字符与空白：`java\tscript:` 这种在浏览器里同样会执行。
 */
export function safeHref(url) {
  const raw = String(url ?? "");
  const probe = raw.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  if (!probe) return null;
  const m = /^([a-z][a-z0-9+.-]*):/.exec(probe);
  if (m) return SAFE_SCHEME.test(probe) ? raw : null;
  if (probe.startsWith("//")) return null;   // 协议相对：能换协议绕过白名单
  return raw;                                // 相对路径 / 锚点
}

/**
 * markdown → 一份自足 HTML。write.mjs 与 convert.mjs 共用这一份实现 ——
 * 🔴 两处各写一遍的时候，漏掉的那一处就是注入口。
 */
export function mdToHtml(md, title = "") {
  const lines = String(md).split("\n");
  let inCode = false, inList = false;
  const out = [];
  const inline = (t) => escHtml(t)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
    // 协议不在白名单的链接降级成纯文本标签，不产出 href。
    // URL 里允许一层括号（javascript:alert(1)、wiki 的 Foo_(bar)），
    // 否则括号会把链接切成两半，尾巴 `)` 当正文漏出去。
    .replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (m, label, url) => {
      const href = safeHref(url);
      return href ? `<a href="${href}" rel="noopener noreferrer">${label}</a>` : label;
    });

  for (const raw of lines) {
    if (/^```/.test(raw)) {
      if (inCode) { out.push("</code></pre>"); inCode = false; }
      else { out.push("<pre><code>"); inCode = true; }
      continue;
    }
    if (inCode) { out.push(escHtml(raw)); continue; }

    const h = raw.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      if (inList) { out.push("</ul>"); inList = false; }
      const lvl = h[1].length;
      out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`);
      continue;
    }
    const li = raw.match(/^\s*[-*+]\s+(.*)$/);
    if (li) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inline(li[1])}</li>`);
      continue;
    }
    const bq = raw.match(/^>\s?(.*)$/);
    if (bq) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<blockquote>${inline(bq[1])}</blockquote>`);
      continue;
    }
    if (inList) { out.push("</ul>"); inList = false; }
    if (raw.trim() === "") continue;
    out.push(`<p>${inline(raw)}</p>`);
  }
  if (inCode) out.push("</code></pre>");
  if (inList) out.push("</ul>");

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${escHtml(title)}</title>
<style>
  body{max-width:760px;margin:0 auto;padding:44px 26px;line-height:1.75;
       font:16px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#16181d}
  h1,h2,h3{line-height:1.3;margin:1.6em 0 .6em}
  h1{font-size:1.9em;margin-top:0}
  pre{background:#f5f6f7;padding:14px 16px;border-radius:6px;overflow-x:auto;font-size:13.5px}
  code{background:#f0f1f3;padding:1px 5px;border-radius:3px;font-size:.9em}
  pre code{background:none;padding:0}
  blockquote{margin:1.2em 0;padding-left:16px;border-left:3px solid #ddd;color:#555}
  a{color:#1a5fd0}
  table{border-collapse:collapse;width:100%}
  td,th{border:1px solid #e2e4e8;padding:7px 11px;text-align:left}
</style></head>
<body>
${out.join("\n")}
</body></html>`;
}

// ─────────────────────────── CSV ───────────────────────────

/**
 * RFC4180 CSV 解析（引号、转义 `""`、字段内逗号与换行、CRLF/CR/LF）。
 *
 * 🔴 不能用 split(",")：字段里一个逗号就会让整行错位，而且**不报错** ——
 *    错位的表看起来仍然「像份表」，agent 会把 A 列的值当 B 列用。
 *
 * 返回二维数组；宽松处理（未闭合的引号吃到行尾），宁可多给字符也不丢数据。
 */
export function parseCsv(text) {
  const src = String(text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], field = "", i = 0, quoted = false;
  const endField = () => { row.push(field); field = ""; };
  const endRow = () => { endField(); rows.push(row); row = []; };

  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }   // 转义的双引号
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === "") { quoted = true; i++; continue; }  // 字段起始处的引号
    if (c === ",") { endField(); i++; continue; }
    if (c === "\r") { if (src[i + 1] === "\n") i++; endRow(); i++; continue; }
    if (c === "\n") { endRow(); i++; continue; }
    field += c; i++;
  }
  // 末尾没有换行时补上最后一行；有换行时不产生多余的空行
  if (field !== "" || row.length) endRow();
  return rows;
}

/** 空行（全空字段）不算一行数据。 */
const isBlankRow = (r) => r.every((c) => c.trim() === "");
export const csvRows = (text) => parseCsv(text).filter((r) => !isBlankRow(r));

// ─────────────────────────── 路径闸门 ───────────────────────────

/**
 * target 是否真的落在 dir 里面。
 *
 * 🔴 用 relative 判断而不是 startsWith(dir)：`/a/bc`.startsWith(`/a/b`) 为真，
 *    前缀法会把**同级兄弟目录**误判成内部。
 */
export function withinDir(dir, target) {
  const rel = relative(dir, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 版本 id 形如 `<毫秒>-<8 位指纹>`（同毫秒碰撞时再加 `-<序号>`）。
 * 🔴 只认这一种形状 —— id 是 --id 直接进来的参数，join() 之后 `../` 能跳出快照目录。
 */
export const VERSION_ID_RE = /^\d+-[0-9a-f]{8}(-\d+)?$/;

export function checkVersionId(id) {
  if (!VERSION_ID_RE.test(String(id ?? ""))) {
    throw new Error(
      `非法版本 id：${id}。形如 <毫秒>-<指纹>，从 oneomi versions list 拿。`,
    );
  }
  return String(id);
}

export function isSnapshotTempName(name) {
  return name.startsWith(".") && (name.endsWith(".tmp") || name.includes(".tmp-"));
}

export function isSnapshotId(name) {
  return name.length <= 64 && VERSION_ID_RE.test(name);
}

// ─────────────────────────── 数据文件读写 ───────────────────────────

/** FNV-1a —— 与 Rust 侧 fingerprint 同一算法，指纹才对得上（两边的 id 才能互相认）。 */
export function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * 🔴 读数据文件：**只有文件不存在才返回 undefined**。
 *    解析失败必须抛出去 —— 旧写法是「任何异常都返回空结构」，
 *    随后整体覆盖写就把用户的分组、最近列表、置顶、标签全清空了。
 *    「读不出来」与「里面是空的」是两回事，不能混。
 */
export function readIndexFile(file, label = basename(file)) {
  let raw;
  try { raw = readFileSync(file, "utf8"); }
  catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw new Error(`读不到 ${label}：${e.message}`);
  }
  let value;
  try { value = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch (e) {
    throw new Error(
      `${label} 不是合法 JSON（${e.message}）。已停止，没有写入 —— `
      + "先修好或手工挪走这个文件，别让下一次写操作把它清空。",
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} 的顶层不是对象，文件可能已损坏。已停止，没有写入。`);
  }
  return value;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};

/**
 * 与 Rust `store::lock_app_data` 共用同一把目录锁。
 * CLI 的 read-modify-write 必须整段持锁，rename 本身只能防半截文件。
 */
export function acquireDataFileLock(file, { timeout = 5_000 } = {}) {
  const dir = join(dirname(file), `.${basename(file)}.lock`);
  const token = randomUUID();
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "owner"), JSON.stringify({ pid: process.pid, token, at: Date.now() }));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const owner = JSON.parse(readFileSync(join(dir, "owner"), "utf8"));
          if (owner?.token === token) rmSync(dir, { recursive: true, force: true });
        } catch { /* 锁已被回收 */ }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const owner = JSON.parse(readFileSync(join(dir, "owner"), "utf8"));
        const age = Date.now() - Number(owner?.at ?? 0);
        stale = !pidAlive(Number(owner?.pid)) || !Number.isFinite(age) || age > DATA_LOCK_STALE_MS;
      } catch {
        try { stale = Date.now() - statSync(dir).mtimeMs > DATA_LOCK_STALE_MS; } catch { stale = true; }
      }
      if (stale) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`${basename(file)} 正被另一个进程修改，请稍后重试`);
      sleepSync(50);
    }
  }
}

/** 字段类型不对 = 数据已损坏，同样不能当默认值处理。 */
export function fieldArray(d, k, label) {
  const v = d?.[k];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    throw new Error(`${label} 的 ${k} 不是数组，文件可能已损坏。已停止，没有写入。`);
  }
  return v;
}

/** 标签文件的 files 条目必须保持对象形状，缺失字段继续兼容旧数据。 */
function validateTagFiles(d, label = "tags.json") {
  const files = d?.files;
  if (files === undefined || files === null) return {};
  if (typeof files !== "object" || Array.isArray(files)) {
    throw new Error(`${label} 的 files 不是对象，文件可能已损坏。已停止，没有写入。`);
  }
  for (const [path, entry] of Object.entries(files)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label} 的 files[${path}] 不是对象，文件可能已损坏。已停止，没有写入。`);
    }
    if (entry.tags !== undefined && entry.tags !== null
      && (!Array.isArray(entry.tags) || entry.tags.some((tag) => typeof tag !== "string"))) {
      throw new Error(`${label} 的 files[${path}].tags 不是字符串数组，文件可能已损坏。已停止，没有写入。`);
    }
  }
  return files;
}

/** Tags and `ls` share one reader so both commands fail closed on the same data. */
export function readTagsIndex(file, label = "tags.json") {
  const data = readIndexFile(file, label);
  if (data === undefined) return { version: 1, tags: [], files: {} };
  const tags = fieldArray(data, "tags", label);
  if (tags.some((tag) => typeof tag !== "string")) {
    throw new Error(`${label} 的 tags 必须是字符串数组，文件可能已损坏。已停止，没有写入。`);
  }
  return { version: data.version ?? 1, tags, files: validateTagFiles(data, label) };
}

/**
 * 写之前把当前内容存进 `.snapshots/<文件名>/<毫秒>-<指纹>/` —— 与 versions.mjs
 * 同一套目录与命名，所以 `oneomi versions list/restore` 能直接看到并退回。
 * 同内容不重复存（快照列表要能当「改了什么」看，不是备份仓库）。
 */
export function snapshotFile(file) {
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  if (!bytes.length) return null;
  const dir = snapshotDirOf(file);
  mkdirSync(dir, { recursive: true });
  const digest = fnv1a(bytes);
  try {
    for (const f of readdirSync(dir)) {
      if (isSnapshotTempName(f) || !isSnapshotId(f)) continue;
      const parts = f.split("-");
      if (parts[1] === digest) return join(dir, f);
    }
  } catch { /* 目录读不到就当没有 */ }
  const p = join(dir, uniqueSnapshotId(dir, digest));
  replaceFile(p, bytes);
  pruneSnapshotDir(dir);
  return p;
}

/** Keep the historical `<millis>-<fingerprint>` shape, adding a sequence only on collision. */
export function uniqueSnapshotId(dir, digest, stamp = Date.now()) {
  const base = `${stamp}-${digest}`;
  if (!existsSync(join(dir, base))) return base;
  for (let sequence = 0; sequence <= 1000; sequence += 1) {
    const candidate = `${base}-${sequence}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
  throw new Error("快照命名反复冲突，放弃保存");
}

/** 单个文件保留的快照上限，与应用一致（src-tauri/resources/data-contract.json）。 */
export const SNAPSHOT_CAP_PER_FILE = 20;
export const SNAPSHOT_BYTES_PER_FILE = 64 * 1024 * 1024;

/**
 * 新增快照后收敛这个文件的快照目录：按修改时间保留最近 20 份且合计不超过 64MB，
 * 最新的一份无论多大都保留。规则与应用的 store::prune_dir 相同 ——
 * 以前 CLI 只写不清，要等应用下一次写入才收敛。
 */
export function pruneSnapshotDir(dir) {
  let entries;
  try {
    entries = readdirSync(dir).map((name) => {
      if (isSnapshotTempName(name) || !isSnapshotId(name)) return null;
      const path = join(dir, name);
      const stat = statSync(path);
      return stat.isFile() ? { path, mtimeMs: stat.mtimeMs, size: stat.size } : null;
    }).filter(Boolean);
  } catch { return 0; }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0, totalBytes = 0;
  entries.forEach((entry, index) => {
    const overCount = index >= SNAPSHOT_CAP_PER_FILE;
    const overBytes = index > 0 && totalBytes + entry.size > SNAPSHOT_BYTES_PER_FILE;
    if (overCount || overBytes) {
      try { rmSync(entry.path, { force: true }); removed += 1; } catch { /* 已不在 */ }
    } else {
      totalBytes += entry.size;
    }
  });
  return removed;
}

/**
 * 数据文件名校验 —— 与应用的 paths::check_data_name 同一套规则：
 * 1 到 128 个字符，只含字母、数字、点、下划线、连字符，且不是 `.` 或 `..`。
 */
export function checkDataName(name) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(name) || name === "." || name === "..") {
    throw new Error(`非法数据文件名：${name}`);
  }
  return name;
}

/**
 * 快照目录名：`<父目录真实路径的指纹>-<文件名>`，与应用的 store::snapshot_key_for 相同。
 * 两边算出不同的名字，同一个文件的历史就会分裂到两个目录里。
 */
export function snapshotKey(realParent, name) {
  return `${fnv1a(Buffer.from(realParent, "utf8"))}-${name}`;
}

/**
 * 快照目录：`<数据目录>/.snapshots/<父目录指纹>-<文件名>` —— 与 Rust 侧
 * store::snapshot_key 同一键。父目录取真实路径后按 UTF-8 字节做 fnv1a。
 */
export function snapshotDirOf(file, dataDir = appDataDir()) {
  const abs = resolve(file);
  const parent = (() => { try { return realpathSync(dirname(abs)); } catch { return dirname(abs); } })();
  const dir = join(dataDir, ".snapshots", snapshotKey(parent, basename(abs)));
  migrateLegacySnapshots(dataDir, abs, dir);
  return dir;
}

/** 旧版只按文件名分目录。数据目录里的文件父目录确定，可精确迁移；其余保持原样。 */
function migrateLegacySnapshots(dataDir, abs, newDir) {
  try {
    if (existsSync(newDir)) return;
    if (realpathSync(dirname(abs)) !== realpathSync(dataDir)) return;
    const legacy = join(dataDir, ".snapshots", basename(abs));
    if (existsSync(legacy)) renameSync(legacy, newDir);
  } catch { /* 迁移失败不影响写入 */ }
}

/**
 * 覆盖写一个产物文件：已存在且内容不同就先存一份 `.bak`。
 * 🔴 返回的是「备份落在哪」——agent 必须能拿回退路，而不是丢一个整文件。
 */
export function writeOutFile(target, body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  let backedUp = null, existed = false, unchanged = false;
  if (existsSync(target)) {
    existed = true;
    const old = readFileSync(target);
    unchanged = old.equals(bytes);
    if (!unchanged) {
      backedUp = `${target}.bak`;
      writeFileSync(backedUp, old);
    }
  }
  replaceFile(target, bytes);
  return { backedUp, existed, unchanged };
}

/** 调用方持有数据锁时，先留快照，再原子替换索引。 */
export function writeIndexFile(file, value) {
  snapshotFile(file);
  replaceFile(file, JSON.stringify(value, null, 2));
}

export function replaceFile(target, contents) {
  // 同目录临时文件 + rename：进程被杀或磁盘写满时，目标仍是旧的完整文件。
  // 临时文件放在同一目录，才能依赖 rename 的原子语义（跨设备 rename 不成立）。
  const temp = join(dirname(target), `.${basename(target)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(temp, contents);
    renameSync(temp, target);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}
