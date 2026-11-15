#!/usr/bin/env node
// oneomi versions —— 版本历史。
//
// 🔴 与 folder 的分工：folder 改 sidebar.json 的**结构**（分组），
//    versions 管的是它的**内容回退**。两者都直接写数据目录，
//    不需要 App 在跑 —— 版本数据本来就是 App 下次渲染要读的东西。
//
// 🔴 红线：rm 只删历史副本。当前内容永远不受影响。

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, renameSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDataFileLock, checkVersionId, fnv1a as fp, snapshotDirOf, withinDir } from "./common.mjs";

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


// 🔴 常量必须在 main() 调用之前声明 —— 函数声明会提升，const 不会。
//    这个坑看起来像"路径有中文"，实际是执行顺序问题，容易跑偏。
const DATA_DIR = process.env.ONEOMI_HOME ?? join(homedir(), ".oneomi");

/** 数据文件名校验 —— 与 Rust 侧 check_data_name 同一套字符集。 */
function checkName(n) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(n) || n === "." || n === "..") {
    throw new Error(`非法数据文件名：${n}`);
  }
  return n;
}

const fileOf = (n) => join(DATA_DIR, checkName(n));
const snapDir = (n) => snapshotDirOf(join(DATA_DIR, checkName(n)), DATA_DIR);
const TRASH_VERSIONS = join(DATA_DIR, ".trash-versions");

function pruneTrash() {
  if (!existsSync(TRASH_VERSIONS)) return;
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const entry of readdirSync(TRASH_VERSIONS)) {
    const path = join(TRASH_VERSIONS, entry);
    try {
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
    } catch { /* 已不在 */ }
  }
}

function trashVersion(name, id, path) {
  pruneTrash();
  mkdirSync(TRASH_VERSIONS, { recursive: true });
  const target = join(TRASH_VERSIONS, `${Date.now()}-${checkName(name)}-${checkVersionId(id)}`);
  renameSync(path, target);
  return target;
}

/**
 * 🔴 `--id` 拼快照路径前必须过两道闸：形状 + 落点。
 *    只查形状不够（`../../x` 有可能被宽松的形状放过），只查落点也不够
 *    （报错信息会泄露路径存在性）。resolve 之后再用 relative 判断 containment ——
 *    前缀比较会把 `/a/bc` 当成 `/a/b` 的内部。
 */
function snapPathOf(name, id) {
  const dir = snapDir(name);
  const p = resolve(dir, checkVersionId(id));
  if (!withinDir(dir, p)) throw new Error(`版本 id 指到了快照目录之外：${id}`);
  return p;
}

const selfName = (fileURLToPath(import.meta.url).split("/").pop() ?? "").replace(/\.mjs$/, "");
if (selfName !== "versions") {
  await import("./see.mjs");
} else {
  // 🔴 顶层必须兜住：路径非法之类的错误若以未捕获异常抛出，
  //    agent 拿到的是 Node 的堆栈而不是我们写好的原因。
  try {
    main();
  } catch (e) {
    process.stderr.write(`oneomi versions: ${e.message}
`);
    process.exit(1);
  }
}

/** FNV-1a 在 common.mjs（与 Rust 侧 fingerprint 同一算法，id 两边才对得上）。 */

function nowMs() {
  return Date.now();
}

function listVersions(name) {
  const dir = snapDir(name);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((f) => {
      const p = join(dir, f);
      const st = statSync(p);
      // id 形如 `<毫秒>-<指纹>` 或 `<毫秒>-<指纹>-<序号>`
      //（序号是同毫秒碰撞的兜底，Rust 侧 write_with_snapshot_locked 也会加）
      const parts = f.split("-");
      return {
        id: f,
        fingerprint: parts.length >= 2 ? parts[1] : "",
        size: st.size,
        at: st.mtimeMs,
      };
    })
    .sort((a, b) => b.at - a.at);
}

function main() {
  const argv = process.argv.slice(2).filter((a) => a !== "--json");
  const asJson = process.argv.slice(2).includes("--json");
  const action = argv[0];
  const name = val(argv, "--name") ?? "sidebar.json";
  const id = val(argv, "--id") ?? argv[1];
  // 🔴 --keep 必须是 1..20。`Number("abc")` 是 NaN，`slice(NaN)` 等价 `slice(0)`
  //    —— prune 会把**全部**历史快照删掉，而它自己还报告 ok:true；
  //    20 以上也与 App 侧的全局单文件上限冲突。
  const rawKeep = val(argv, "--keep");
  if (rawKeep !== null && (!/^[1-9]\d*$/.test(rawKeep) || Number(rawKeep) > 20)) {
    throw new Error(`--keep 要 1 到 20 的正整数，收到 ${rawKeep}（0 会清空全部历史，已拒绝）`);
  }
  const keep = Number(rawKeep ?? 20);

  if (!action || action === "list") {
    const vs = listVersions(name);
    if (asJson) { console.log(JSON.stringify({ name, count: vs.length, versions: vs }, null, 2)); return; }
    if (!vs.length) { console.log(`${name} 还没有历史版本。`); return; }
    console.log(`${name} · ${vs.length} 个版本\n`);
    for (const v of vs) {
      console.log(`  ${new Date(v.at).toLocaleString("zh-CN")}  ${v.fingerprint}  ${v.size} B  ${v.id}`);
    }
    return;
  }

  if (action === "usage") {
    const root = join(DATA_DIR, ".snapshots");
    let files = 0, bytes = 0, tracked = 0;
    if (existsSync(root)) {
      for (const sub of readdirSync(root)) {
        const d = join(root, sub);
        if (!statSync(d).isDirectory()) continue;
        tracked++;
        for (const f of readdirSync(d)) {
          const st = statSync(join(d, f));
          files++;
          bytes += st.size;
        }
      }
    }
    const r = { files, bytes, filesTracked: tracked };
    if (asJson) { console.log(JSON.stringify(r, null, 2)); return; }
    console.log(`${files} 份快照 · ${(bytes / 1024).toFixed(1)} KB · 覆盖 ${tracked} 个文件`);
    return;
  }

  const target = fileOf(name);

  if (action === "save") {
    if (!existsSync(target)) throw new Error(`没有这个数据文件：${name}`);
    const bytes = readFileSync(target);
    if (bytes.length === 0) throw new Error("文件是空的，没有可存的版本");
    const digest = fp(bytes);
    const dir = snapDir(name);
    mkdirSync(dir, { recursive: true });

    // 同一内容不重复存 —— 快照列表要能当"改了什么"看，不是备份仓库
    for (const v of listVersions(name)) {
      if (v.fingerprint === digest) {
        console.log(JSON.stringify({ ok: false, skipped: true, reason: "内容与现有版本相同", id: v.id }, null, 2));
        return;
      }
    }
    const id2 = `${nowMs()}-${digest}`;
    writeFileSync(join(dir, id2), bytes);
    console.log(JSON.stringify({ ok: true, id: id2, fingerprint: digest, bytes: bytes.length }, null, 2));
    return;
  }

  if (action === "restore") {
    if (!id) throw new Error("restore 需要版本 id（先 oneomi versions list 拿）");
    const snap = snapPathOf(name, id);
    if (!existsSync(snap)) throw new Error("这个版本不存在");
    const bytes = readFileSync(snap);

    // 读当前→备份→覆盖是读-改-写，rename 只防半截文件，防不了并发覆盖。
    const releaseLock = acquireDataFileLock(target);
    process.once("exit", releaseLock);

    // 🔴 恢复之前先备份当前内容 —— 恢复也是一次修改，不留退路两头空
    let backup = null;
    if (existsSync(target)) {
      const cur = readFileSync(target);
      if (fp(cur) !== fp(bytes) && cur.length > 0) {
        const dir = snapDir(name);
        mkdirSync(dir, { recursive: true });
        backup = `${nowMs()}-${fp(cur)}`;
        writeFileSync(join(dir, backup), cur);
      }
    }

    // 原子写
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, bytes);
      renameSync(tmp, target);
    } catch (error) {
      // rename 失败时清掉临时文件：否则每次失败的恢复都在数据目录里
      // 留一个孤儿 .tmp，用户清理时也分不清它是什么。
      try { unlinkSync(tmp); } catch { /* 已经没了更好 */ }
      throw error;
    }

    console.log(JSON.stringify({
      ok: true,
      restored: id,
      bytes: bytes.length,
      backup,
      note: backup
        ? `覆盖前的版本已存为 ${backup}`
        : "内容与该版本相同，无需备份",
    }, null, 2));
    return;
  }

  if (action === "rm") {
    if (!id) throw new Error("rm 需要版本 id");
    const snap = snapPathOf(name, id);
    if (!existsSync(snap)) throw new Error("这个版本不存在");
    // 🔴 只移动副本，当前内容一个字都不动；保留 30 天可恢复。
    const trashed = trashVersion(name, id, snap);
    console.log(JSON.stringify({
      ok: true, deleted: id, trashed,
      note: "历史副本已移到可恢复区（30 天后清理），当前内容未受影响。",
    }, null, 2));
    return;
  }

  if (action === "prune") {
    const vs = listVersions(name);
    if (vs.length <= keep) {
      console.log(JSON.stringify({ ok: true, pruned: 0, keep }, null, 2));
      return;
    }
    let n = 0;
    for (const v of vs.slice(keep)) {
      try { trashVersion(name, v.id, join(snapDir(name), v.id)); n++; } catch { /* 已经没了 */ }
    }
    console.log(JSON.stringify({
      ok: true, pruned: n, keep,
      note: "历史副本已移到可恢复区（30 天后清理）。",
    }, null, 2));
    return;
  }

  process.stderr.write(`oneomi versions: 不认识的子命令 ${action}\n`);
  process.exit(1);
}

function val(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
}
