#!/usr/bin/env node
// oneomi shot —— 要一张「用户眼前这块长什么样」的图。
//
//   oneomi shot [--full] [--out <png-file>] [--from <file>]
//
// 🔴 贵。需要判断「排版崩没崩」「图压扁没有」时才开 —— 颜色、字号、
//    对比度这类问题，用户消息里的 styles 字段给的是**精确值**，用不着看图。

import { writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { submitControlRequest } from "./channel.mjs";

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


const selfName = (basename(fileURLToPath(import.meta.url)) ?? "").replace(/\.mjs$/, "");
if (selfName !== "shot") {
  await import("./see.mjs");
} else {
  await main();
}

async function main() {
  const argv = process.argv.slice(2);
  const full = argv.includes("--full");
  const out = valOf(argv, "--out");
  const from = valOf(argv, "--from");

  if (from) {
    // 🔴 绝对化再发：App 按自己的 cwd 解析，相对路径会打开另一个文件，
    //    截出来的是别的东西，而下面的比较永远不成立（12 秒后报「没切到」）。
    const abs = resolve(from);
    await submitControlRequest({ op: "open", path: abs });
    // 等 App 真的切过去，否则截到的是上一个文件
    const deadline = Date.now() + 12_000;
    for (;;) {
      const s = await submitControlRequest({ op: "snapshot" });
      if (s.context?.path === abs) break;
      if (Date.now() > deadline) throw new Error(`OneOmi 12 秒内没切到 ${abs}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  const snap = await submitControlRequest({ op: "snapshot", png: true, full });

  if (!snap.image) {
    // 文档类场景 App 侧可能不产 WebGL 截图 —— 明确说出来，别假装成功
    throw new Error(
      "OneOomi 没有返回截图。当前是 "
      + `${snap.context?.kind ?? "未知"} 类，`
      + "只有三维/CAD 场景会直接产出 WebGL 画面。文档类请用 oneomi see --png。",
    );
  }

  const path = out ?? join(tmpdir(), `oneomi-shot-${Date.now()}`, full ? "full.png" : "view.png");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.from(snap.image.replace(/^data:image\/png;base64,/, ""), "base64"));

  process.stdout.write(JSON.stringify({
    path,
    kind: snap.context?.kind ?? null,
    page: snap.context?.page ?? null,
    full,
    note: "一张图很贵 —— 先看 styles 里的精确色值与字号，只有布局类问题才需要看图。",
  }, null, 2) + "\n");
}

function valOf(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
}
