#!/usr/bin/env node
// oneomi write —— 把干完的活写成人能打开的文件（出口）。
//
//   oneomi write out.md --md "内容"
//   cat 大内容 | oneomi write out.html --title "报告" --stdin
//
// 🔴 长内容一律走 stdin —— 几万字的翻译放不进命令行参数，
//    而且拼进 argv 会撞上引号与长度限制。

import { basename, resolve } from "node:path";
import { mdToHtml, writeOutFile } from "./common.mjs";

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


/** 读 stdin 直到 EOF。管道与文件重定向都能正常收尾。 */
async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/** 取第一个位置参数；跳过 `--flag value` 里的值，别把 --md 的正文当路径。 */
function positional(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") return argv[i + 1] ?? null;
    if (!arg.startsWith("--")) return arg;
    if (arg !== "--stdin") i += 1; // --md / --title 都带一个值
  }
  return null;
}

async function main() {
  const argv = process.argv.slice(2);
  const out = positional(argv);
  if (!out) {
    process.stderr.write(
      "用法：oneomi write <out.md|.txt|.html> [--stdin | --md <文本>] [--title X]\n",
    );
    process.exit(1);
  }
  const si = argv.indexOf("--stdin");
  const mi = argv.indexOf("--md");
  const ti = argv.indexOf("--title");

  let content = "";
  if (mi >= 0) {
    // 🔴 --md 缺值或空串必须报错，不能拿空串把原文件覆盖掉。
    //    "写了个空文件"与"参数写错了"在结果上长得一模一样，事后无法分辨。
    content = argv[mi + 1] ?? "";
    // 空值以及「后面紧跟另一个已知参数」都视为漏写正文；
    // 不能一概拒绝以 -- 开头的正文（`--md "--help 是参数"` 是合法的）。
    if (content === "" || ["--stdin", "--md", "--title"].includes(content)) {
      process.stderr.write(
        `oneomi write: --md 后面要有内容（--md "" 会把 ${out} 清空，已拒绝）。\n`
        + "内容多就改用 --stdin 管道，别塞命令行参数。\n",
      );
      process.exit(1);
    }
  } else {
    // 🔴 读 stdin 用异步 API：`readFileSync(0)` 在管道未关闭时会阻塞，
    //    而且 TTY 下永远返回空。异步读能正确区分「管道已写完」与「终端等待输入」。
    content = await readStdin();
  }
  // 🔴 空 stdin 与「参数写错」必须一样报错：否则 `printf '' | oneomi write
  //    x.md --stdin` 会把原文件清成 0 字节还回 exit 0。
  if (!content.trim()) {
    process.stderr.write(
      `oneomi write: 正文为空，已拒绝写入 ${out}（不会清空原文件）。\n`
      + "内容多就改用 --stdin 管道，别塞命令行参数。\n",
    );
    process.exit(1);
  }
  const title = ti >= 0 ? (argv[ti + 1] ?? "") : (basename(out) ?? "");

  const ext = (out.split(".").pop() ?? "md").toLowerCase();
  const body = ext === "html" ? mdToHtml(content, title) : content;

  const target = resolve(out);
  // 🔴 覆盖已有文件前先留一份 .bak —— 上一版内容没了就再也回不来。
  //    （agent 反复 write 同一个文件名是常态，不是意外。）
  const { backedUp, existed, unchanged } = writeOutFile(target, body);
  process.stdout.write(
    JSON.stringify({
      out: target, format: ext, bytes: Buffer.byteLength(body, "utf8"),
      overwrote: existed, unchanged, backup: backedUp,
    }, null, 2) + "\n",
  );
}

await main();