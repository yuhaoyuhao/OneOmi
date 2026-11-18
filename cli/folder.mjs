#!/usr/bin/env node
// oneomi folder —— 整理左侧分组。
//
//   oneomi folder list [--json]
//   oneomi folder new  "报价单"
//   oneomi folder add  "报价单" <文件...>        # 分组不存在会顺手建
//   oneomi folder out  <文件...>                 # 移回顶层
//   oneomi folder rename "旧名" "新名"
//   oneomi folder rm   "分组名"                  # 只解散，不删磁盘文件
//   oneomi folder sort "分组名" name-asc
//   oneomi folder pin/unpin <文件...>
//
// 🔴 所有写操作都**直接改 sidebar.json**（经后端的路径闸门与原子写），
//    不需要 App 在跑 —— 分组数据本来就归 App 读，它下一次渲染就会看到。
//    这是刻意的：整理文件是纯数据操作，让它依赖"窗口开着"只会平添失败原因。
//
// 🔴 rm 只解散分组，磁盘文件一个都不删 —— 这是 app 必须守住的红线。
//    agent 整理文件时最容易出的错就是"顺手删了"，所以这里连 rm 文件的入口都不给。

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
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


// 🔴 常量必须在 main() 调用之前声明 —— 否则是 TDZ ReferenceError。
//    （函数声明会提升，const 不会。这个坑看起来像"路径有中文"，
//      实际是执行顺序问题，排查时容易跑偏。）
const DATA_DIR = process.env.ONEOMI_HOME ?? join(homedir(), ".oneomi");
const FILE = join(DATA_DIR, "sidebar.json");

const selfName = (basename(fileURLToPath(import.meta.url)) ?? "").replace(/\.mjs$/, "");
if (selfName !== "folder") {
  await import("./see.mjs");
} else {
  main();
}

/**
 * 🔴 **只有文件不存在才返回空结构**。
 *    以前是「任何读取/解析异常都吞掉返回空结构」，然后 writeSidebar 整体覆盖 ——
 *    sidebar.json 一旦读不出来（半截 JSON、权限、编码），用户的分组、最近列表、
 *    置顶与排序就被一次 `folder new` 全部抹平，而且不留任何痕迹。
 *    读不出来 ≠ 里面是空的，这两件事必须分开。
 */
function readSidebar() {
  const d = readDataJson(FILE, "sidebar.json");
  if (d === null) return { folders: [], recent: [], pinned: [], sorts: {} };
  if (typeof d !== "object" || Array.isArray(d)) {
    throw new Error("sidebar.json 的顶层不是对象，文件可能已损坏。已停止，没有写入。");
  }
  const sorts = d.sorts ?? {};
  if (typeof sorts !== "object" || Array.isArray(sorts)) {
    throw new Error("sidebar.json 的 sorts 不是对象，文件可能已损坏。已停止，没有写入。");
  }
  return {
    folders: fieldArray(d, "folders", "sidebar.json"),
    recent: fieldArray(d, "recent", "sidebar.json"),
    pinned: fieldArray(d, "pinned", "sidebar.json"),
    sorts,
  };
}

/** 🔴 写之前先存快照 —— 落到 .snapshots/sidebar.json/，`oneomi versions list` 能看到并退回。 */
function writeSidebar(s) {
  mkdirSync(DATA_DIR, { recursive: true });
  snapshotFile(FILE);
  // 原子写：同卷 rename，App 永远读不到半截 JSON
  const tmp = `${FILE}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(s, null, 2), "utf8");
    renameSync(tmp, FILE);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 已经没了更好 */ }
    throw error;
  }
}

function main() {
  // 🔴 --json 可以出现在任意位置，必须先摘掉：
  //    否则 new "--json" 之后的所有参数都会被当成 name / paths。
  const argv = process.argv.slice(2).filter((a) => a !== "--json");
  const asJson = process.argv.slice(2).includes("--json");
  const action = argv[0];

  if (!action) {
    process.stderr.write(
      '用法：oneomi folder list | new "名" | add "名" <文件...> | out <文件...> | rename <旧> <新> | rm "名" | sort <名> <方式>\n',
    );
    process.exit(1);
  }

  const releaseLock = action === "list" ? null : acquireDataFileLock(FILE);
  if (releaseLock) process.once("exit", releaseLock);
  const s = readSidebar();

  if (action === "list") {
    const known = new Set([...s.recent, ...s.folders.flatMap((f) => f.files ?? [])]);
    const out = {
      folders: s.folders.map((f) => ({
        name: f.name,
        linked: !!f.linked,
        linkedPath: f.linkedPath ?? null,
        pinned: !!f.pinned,
        sort: f.sort ?? null,
        count: (f.files ?? []).length,
        missing: (f.files ?? []).filter((p) => !existsSync(p)).length,
      })),
      unfiled: [...known].filter(
        (p) => !s.folders.some((f) => (f.files ?? []).includes(p)),
      ).length,
      recent: s.recent.length,
      pinned: s.pinned.length,
    };
    if (asJson) { console.log(JSON.stringify(out, null, 2)); return; }
    if (!out.folders.length) { console.log("还没有任何分组。oneomi folder new \"名称\" 建一个。"); return; }
    console.log(`${out.folders.length} 个分组 · ${out.unfiled} 个未归类文件\n`);
    for (const f of out.folders) {
      const flags = [f.pinned && "★", f.linked && "链接", f.missing && `${f.missing} 失效`].filter(Boolean).join(" ");
      console.log(`  ${f.name}  ${f.count} 个${flags ? "  [" + flags + "]" : ""}`);
    }
    return;
  }

  if (action === "new") {
    const name = argv[1];
    if (!name) die("用法：oneomi folder new \"名称\"");
    if (s.folders.some((f) => f.name === name)) die(`分组已存在：${name}`);
    s.folders.push({ id: `f${Date.now()}`, name, files: [] });
    writeSidebar(s);
    return ok({ created: name }, asJson);
  }

  if (action === "add") {
    const name = argv[1];
    const paths = argv.slice(2).filter((a) => !a.startsWith("--"));
    if (!name) die('用法：oneomi folder add "分组名" <文件...>');
    if (paths.length === 0) die("要归入哪些文件？没给路径。");

    // 🔴 只有 OneOmi 认得的文件才能移动 —— 它得先在最近列表里。
    //    磁盘上存在但 App 从没见过它，说明用户没在 OneOmi 里用过，
    //    这时"归类"会造成用户以为它被移动了，实际 App 不认。
    const known = new Set([...s.recent, ...s.folders.flatMap((f) => f.files ?? [])]);
    const accepted = [];
    const rejected = [];
    for (const p of paths) {
      if (!existsSync(p)) { rejected.push({ path: p, why: "文件不存在" }); continue; }
      if (!known.has(p)) {
        rejected.push({ path: p, why: "OneOomi 还没见过这个文件（先用 oneomi open 打开一次）" });
        continue;
      }
      accepted.push(p);
    }
    if (accepted.length === 0) {
      // 🔴 失败也要给机器可解析的输出 —— agent 拿到一段人话会去猜，
      //    拿到 rejected[].why 才知道该先 open 一次。
      const msg = { ok: false, accepted, rejected };
      if (asJson) console.log(JSON.stringify(msg, null, 2));
      else {
        console.error("没有可归类的文件：");
        for (const r of rejected) console.error(`  ${r.path} —— ${r.why}`);
      }
      process.exit(1);
    }

    let f = s.folders.find((x) => x.name === name);
    let created = false;
    if (!f) { f = { id: `f${Date.now()}`, name, files: [] }; s.folders.push(f); created = true; }
    if (f.linked) die(`「${name}」是链接分组，内容来自磁盘目录，塞不进东西`);

    // 移出其他分组，避免一个文件同时出现在两处
    for (const other of s.folders) {
      if (other.id !== f.id) other.files = (other.files ?? []).filter((p) => !accepted.includes(p));
    }
    f.files = [...new Set([...(f.files ?? []), ...accepted])];
    writeSidebar(s);
    return ok({ folder: name, created, added: accepted, rejected }, asJson);
  }

  if (action === "out") {
    const paths = argv.slice(1).filter((a) => !a.startsWith("--"));
    if (!paths.length) die("用法：oneomi folder out <文件...>");
    let moved = 0;
    for (const f of s.folders) {
      const before = (f.files ?? []).length;
      f.files = (f.files ?? []).filter((p) => !paths.includes(p));
      moved += before - f.files.length;
    }
    writeSidebar(s);
    return ok({ movedOut: moved }, asJson);
  }

  if (action === "rename") {
    const [from, to] = [argv[1], argv[2]];
    if (!from || !to) die('用法：oneomi folder rename "旧名" "新名"');
    const f = s.folders.find((x) => x.name === from);
    if (!f) die(`没有这个分组：${from}`);
    if (s.folders.some((x) => x.name === to)) die(`分组已存在：${to}`);
    f.name = to;
    writeSidebar(s);
    return ok({ renamed: from, to }, asJson);
  }

  if (action === "rm") {
    const name = argv[1];
    if (!name) die('用法：oneomi folder rm "分组名"');
    const i = s.folders.findIndex((x) => x.name === name);
    if (i < 0) die(`没有这个分组：${name}`);
    // 🔴 只解散，磁盘文件不动 —— 这是 app 必须守住的红线
    const [removed] = s.folders.splice(i, 1);
    const freed = (removed.files ?? []).length;
    s.recent = [ ...new Set([...(removed.files ?? []), ...s.recent]) ].slice(0, 200);
    writeSidebar(s);
    return ok({
      removed: name,
      filesFreed: freed,
      filesDeleted: 0,
      note: "只解散分组，磁盘文件一个都没删。它们回到最近列表。",
    }, asJson);
  }

  if (action === "sort") {
    const [name, by = "name-asc"] = [argv[1], argv[2] ?? "name-asc"];
    const okBy = ["name-asc", "name-desc", "mtime-desc", "mtime-asc", "ctime-desc", "ctime-asc"];
    if (!okBy.includes(by)) die(`排序方式要取自：${okBy.join(" / ")}`);
    const f = s.folders.find((x) => x.name === name);
    if (!f) die(`没有这个分组：${name}`);
    f.sort = by;
    s.sorts[f.id] = by;
    writeSidebar(s);
    return ok({ folder: name, sort: by }, asJson);
  }

  if (action === "pin" || action === "unpin") {
    const paths = argv.slice(1).filter((a) => !a.startsWith("--"));
    if (!paths.length) die(`用法：oneomi folder ${action} <文件...>`);
    const pinned = new Set(s.pinned);
    for (const p of paths) (action === "pin" ? pinned.add(p) : pinned.delete(p));
    s.pinned = [...pinned];
    writeSidebar(s);
    return ok({ pinned: s.pinned.length, changed: paths }, asJson);
  }

  die(`不认识的子命令：${action}`);
}

function die(msg) { process.stderr.write(`oneomi folder: ${msg}\n`); process.exit(1); }
function ok(v, asJson) {
  if (!asJson) { console.log("✅ " + (v.note ?? "完成")); return; }
  console.log(JSON.stringify({ ok: true, ...v }, null, 2));
}
