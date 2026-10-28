// omia folder —— 让 agent 整理 Omia 左侧的文件夹。
//
// 为什么不直接写 localStorage：那是 WebView 内部的东西，命令行写了会被内存里的
// state 盖掉。所以这里只把指令写进 ~/.omia/folder-ops.json，Omia 每 3 秒读一次、
// 自己执行、再把结果写回 folder-ops-done.json。这边等回执，等到了就报给 agent。
//
// 用法：
//   omia folder list                          看现状（有哪些文件夹、哪些文件可整理）
//   omia folder add "报价单" /a.pdf /b.docx    塞进去（文件夹不存在就顺手建）
//   omia folder new "报价单"                   只建空文件夹
//   omia folder out /a.pdf                     移回顶层
//   omia folder rename "旧名" "新名"
//   omia folder rm "报价单"                    只解散分组，磁盘文件不动
//   omia folder sort "报价单" mtime-desc       改排序（name-asc/desc, mtime-, ctime-）
//   omia folder pin <文件...>                  置顶
//   omia folder unpin <文件...>                取消置顶
//
// 加 --json 输出机器可读的结果。

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { readSidebar } from "./localStore.mjs";

const HOME = homedir();
const OMIA_DIR = join(HOME, ".omia");
const OPS = join(OMIA_DIR, "folder-ops.json");
const DONE = join(OMIA_DIR, "folder-ops-done.json");

/** Omia 每 3 秒扫一轮，给足两轮多一点。等不到多半是 Omia 没开着。 */
const WAIT_MS = 12_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const opId = () => `op-${Date.now().toString(36)}-${seq++}`;

function usage() {
  console.log(`omia folder —— 整理 Omia 左侧文件夹

  omia folder list                          看现状
  omia folder add "报价单" <文件...>         塞进文件夹（不存在就顺手建）
  omia folder new "报价单"                   只建空文件夹
  omia folder out <文件...>                  移回顶层
  omia folder rename "旧名" "新名"
  omia folder rm "报价单"                    解散分组（磁盘文件不动）
  omia folder sort "报价单" mtime-desc       改排序
  omia folder pin / unpin <文件...>          置顶 / 取消置顶

排序可选：name-asc name-desc mtime-desc mtime-asc ctime-desc ctime-asc

要 Omia 开着才会执行——它每 3 秒读一次指令。加 --json 输出机器可读结果。`);
}

/** 现状：文件夹 + 顶层还没归类的文件。agent 靠这个决定往哪儿塞。 */
function list(asJson) {
  const { folders, recent } = readSidebar();
  const grouped = new Set(folders.flatMap((f) => f.paths ?? []));
  const loose = recent.filter((r) => r?.path && !grouped.has(r.path));

  if (asJson) {
    console.log(JSON.stringify({
      folders: folders.map((f) => ({
        name: f.name,
        linked: !!f.linkedPath,     // 链接文件夹内容来自磁盘，塞不进东西
        linkedPath: f.linkedPath,
        files: f.paths ?? [],
      })),
      ungrouped: loose.map((r) => ({ path: r.path, name: r.name })),
    }, null, 2));
    return;
  }

  if (!folders.length) console.log("（还没有文件夹）");
  for (const f of folders) {
    const tag = f.linkedPath ? "  ← 链接文件夹，内容来自磁盘，塞不进东西" : "";
    console.log(`📁 ${f.name}（${(f.paths ?? []).length}）${tag}`);
    for (const p of f.paths ?? []) console.log(`   ${p}`);
  }
  console.log(`\n未归类（${loose.length}）：`);
  for (const r of loose) console.log(`   ${r.path}`);
}

/** 下指令 + 等 Omia 回执。 */
async function submit(ops, asJson) {
  mkdirSync(OMIA_DIR, { recursive: true });
  // 回执是上一次的残留就会误判成功，先清掉。
  try { rmSync(DONE, { force: true }); } catch { /* 没有就算了 */ }

  const withIds = ops.map((o) => ({ id: opId(), ...o }));
  writeFileSync(OPS, JSON.stringify({ version: 1, ops: withIds }, null, 2));

  const want = new Set(withIds.map((o) => o.id));
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(400);
    if (!existsSync(DONE)) continue;
    let doc;
    try { doc = JSON.parse(readFileSync(DONE, "utf8")); } catch { continue; }
    const results = Array.isArray(doc?.results) ? doc.results : [];
    if (!results.some((r) => want.has(r.id))) continue;   // 是更早那批的回执，继续等

    const mine = results.filter((r) => want.has(r.id));
    if (asJson) { console.log(JSON.stringify({ ok: mine.every((r) => r.ok), results: mine }, null, 2)); }
    else { for (const r of mine) console.log(`${r.ok ? "✅" : "❌"} ${r.detail}`); }
    process.exit(mine.every((r) => r.ok) ? 0 : 1);
  }

  const msg = "Omia 没有在 12 秒内执行——它八成没开着。指令已经排在 "
    + `${OPS}，等 Omia 打开就会自动执行。`;
  if (asJson) console.log(JSON.stringify({ ok: false, pending: true, detail: msg }, null, 2));
  else console.error(`⏳ ${msg}`);
  process.exit(2);
}

export async function main(argv) {
  const asJson = argv.includes("--json");
  const a = argv.filter((x) => x !== "--json");
  const [cmd, ...rest] = a;

  switch (cmd) {
    case "list": case undefined:
      if (cmd === undefined) { usage(); return; }
      return list(asJson);

    case "new":
      if (!rest[0]) { console.error("要给文件夹起个名字：omia folder new \"报价单\""); process.exit(1); }
      return submit([{ op: "create", name: rest[0] }], asJson);

    case "add": {
      const [name, ...paths] = rest;
      if (!name || !paths.length) {
        console.error("用法：omia folder add \"报价单\" /路径/a.pdf /路径/b.docx"); process.exit(1);
      }
      return submit([{ op: "move", paths, to: name }], asJson);
    }

    case "out":
      if (!rest.length) { console.error("用法：omia folder out /路径/a.pdf"); process.exit(1); }
      return submit([{ op: "move", paths: rest, to: null }], asJson);

    case "rename":
      if (rest.length < 2) { console.error("用法：omia folder rename \"旧名\" \"新名\""); process.exit(1); }
      return submit([{ op: "rename", from: rest[0], to: rest[1] }], asJson);

    case "rm":
      if (!rest[0]) { console.error("用法：omia folder rm \"报价单\""); process.exit(1); }
      return submit([{ op: "delete", name: rest[0] }], asJson);

    case "sort":
      if (rest.length < 2) {
        console.error('用法：omia folder sort "报价单" mtime-desc\n'
          + "可选：name-asc name-desc mtime-desc mtime-asc ctime-desc ctime-asc");
        process.exit(1);
      }
      return submit([{ op: "sort", name: rest[0], by: rest[1] }], asJson);

    case "pin": case "unpin":
      if (!rest.length) { console.error(`用法：omia folder ${cmd} /路径/a.pdf`); process.exit(1); }
      return submit([{ op: "pin", paths: rest, on: cmd === "pin" }], asJson);

    default:
      console.error(`不认识的子命令：${cmd}\n`); usage(); process.exit(1);
  }
}

await main(process.argv.slice(2));
