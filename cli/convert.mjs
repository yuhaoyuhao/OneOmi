#!/usr/bin/env node
// oneomi convert —— 格式转换（走 App 侧，App 才有解析好的内容）。
//
//   oneomi convert --to pdf [--out /abs/x.pdf] [--from <file>]
//
// 🔴 为什么必须有 App 在跑：转换建立在 viewer **已经解析出内容**的基础上。
//    命令行里没有那份结构，硬做等于重新实现一套解析器 —— 那是另一件事，
//    而且会与 App 的排版结果不一致（用户看到的和转换出来的会对不上）。

import { mkdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { submitAppRequest, submitControlRequest } from "./channel.mjs";
import { csvRows, htmlToText, mdToHtml, writeOutFile } from "./common.mjs";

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


const selfName = (fileURLToPath(import.meta.url).split("/").pop() ?? "").replace(/\.mjs$/, "");
if (selfName !== "convert") {
  // 被 see.mjs 复用时，转交给它
  await import("./see.mjs");
} else {
  await main();
}

async function main() {
  const argv = process.argv.slice(2);
  const to = valOf(argv, "--to");
  const out = valOf(argv, "--out");
  const from = valOf(argv, "--from");

  if (!to) {
    process.stderr.write(
      "用法：oneomi convert --to pdf|md|txt|html|csv|json|png|glb [--out /abs/x] [--from <file>]\n",
    );
    process.exit(1);
  }

  // 默认转当前打开的文件；给了 --from 就先打开它
  let source = from ?? null;
  if (source) {
    // 🔴 绝对化：App 按自己的 cwd 解析相对路径，源文件会指向别的东西
    source = resolve(source);
  } else {
    const snap = await submitControlRequest({ op: "snapshot" });
    source = snap.context?.path ?? null;
    if (source) source = resolve(source);
    if (!source) {
      throw new Error(
        "还没打开任何文件。给 --from <文件>，或先用 oneomi open 打开一个。",
      );
    }
  }

  const srcExt = (extname(source) ?? "").slice(1).toLowerCase();
  // 常见别名收敛到规范扩展名，避免 `--to markdown --out x.md` 被
  // 当成“扩展名不一致”拒绝。
  const alias = { markdown: "md", text: "txt", htm: "html", jpeg: "jpg" };
  const rawDst = to.replace(/^\./, "").toLowerCase();
  const dstExt = alias[rawDst] ?? rawDst;
  // 目标必须是绝对路径：相对路径会落进 App 的工作目录，用户根本找不到
  let target = out ?? join(tmpdir(), `oneomi-convert-${Date.now()}.${dstExt}`);
  if (!isAbsolute(target)) target = resolve(process.cwd(), target);
  // 🔴 App 会在 out 缺少目标扩展名时自动补一个；CLI 却按原路径 stat，
  //    于是 `--out /tmp/report` 会“转换成功但没有产物”。这里提前对齐。
  const targetExt = extname(target).slice(1).toLowerCase();
  if (!targetExt) target = `${target}.${dstExt}`;
  else if (targetExt !== dstExt) {
    throw new Error(`--out 的扩展名 .${targetExt} 与 --to ${dstExt} 不一致；请去掉扩展名或改成 .${dstExt}。`);
  }
  mkdirSync(dirname(target), { recursive: true });

  // ── 本地转换：不依赖 App 的部分 ──
  // 🔴 这些是真的转换，不是占位。CAD → glb 走 OCCT，md/txt/html 走文本管线。
  const how = await tryLocalConvert(source, srcExt, dstExt, target);
  if (how) {
    done(target, dstExt, how);
    return;
  }

  // ── 其余交给 App（需要 viewer 的解析结果）──
  // 🔴 submitAppRequest 只等回执，成败与输出都在这里判 ——
  //    它以前自己 process.exit，下面这行 if 是死代码。
  const r = await submitAppRequest({
    op: "convert",
    from: source,
    to: dstExt,
    out: target,
  });
  if (!r.ok) throw new Error(`转换失败：${r.detail ?? "未知原因"}`);
  done(target, dstExt, "App 转换");
}

function valOf(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
}

function done(target, fmt, how) {
  // 🔴 读到产物才能报成功：App 回 ok 但文件没落地（中途写盘失败、
  //    viewer 崩溃后仍回执、磁盘满）时，调用方拿到 exit 0 + 一个不存在
  //    的路径，会直接告诉用户"已转换完成"—— 这就是不伪造成功要防的形态。
  let size;
  try { size = statSync(target).size; } catch { throw new Error(`转换没有产物：${target}（App 回执成功但文件不存在）`); }
  process.stdout.write(
    JSON.stringify({ out: target, format: fmt, bytes: size, via: how }, null, 2) + "\n",
  );
}

/**
 * 本地可完成的转换。返回**这次是怎么做的**（给人看的 via），null 表示做不到。
 *
 * 🔴 刻意只做「有确定语义」的那些：文本到文本、CAD 到 glb。
 *    涉及重排版的（docx→pdf、xlsx→csv）交给 App —— 那边的排版结果
 *    才是用户正在看的版本。
 */
async function tryLocalConvert(src, srcExt, dst, target) {
  // STEP / BREP → glb（OCCT 三角化，与 App 预览走同一条管线）
  if (dst === "glb" && ["step", "stp", "brep", "brp"].includes(srcExt)) {
    await cadToGlb(src, target);
    return "App 转换（CAD 三角化）";
  }

  // 文本族互转
  const textSrc = ["md", "markdown", "txt", "text", "html", "htm", "csv", "json", "log"].includes(srcExt);
  if (textSrc && ["md", "txt", "html", "json"].includes(dst)) {
    const raw = readFileSync(src, "utf8");
    const htmlSrc = srcExt === "html" || srcExt === "htm";
    const plain = htmlSrc ? htmlToText(raw) : raw;
    const body =
      dst === "html" ? (htmlSrc ? raw : mdToHtml(raw, basenameNoExt(src)))
      : dst === "json" ? (htmlSrc ? JSON.stringify({ text: plain }, null, 2) : textToJson(raw, srcExt))
      : dst === "txt" ? stripMd(plain)
      : plain;
    // 🔴 目标已存在就先留一份 .bak —— 转换结果覆盖掉用户的原文件是不可逆的
    writeOutFile(target, body);
    return "本地转换";
  }

  // 图片 → png（sips 在 macOS 上是系统自带的）
  if (["png", "jpg", "jpeg", "tiff", "tif", "heic", "gif", "bmp"].includes(srcExt) && dst === "png") {
    return (await sipsConvert(src, target)) ? "本地转换（sips）" : null;
  }

  return null;
}

function basenameNoExt(p) {
  const n = p.split("/").pop() ?? p;
  const i = n.lastIndexOf(".");
  return i > 0 ? n.slice(0, i) : n;
}

async function cadToGlb(src, target) {
  // glTF 三角化走 App 侧的 OCCT 桥（CLI 不重复链接内核）
  const r = await submitControlRequest({ op: "open", path: src });
  void r;
  const res = await submitAppRequest({
    op: "convert-cad",
    from: src,
    to: "glb",
    out: target,
  });
  if (!res?.ok) throw new Error(`CAD 转换失败：${res?.detail ?? "未知原因"}`);
}

async function sipsConvert(src, target) {
  const { execFileSync } = await import("node:child_process");
  try {
    execFileSync("/usr/bin/sips", ["-s", "format", "png", src, "--out", target],
      { stdio: "pipe" });
    return existsSync(target);
  } catch {
    return false;
  }
}

function stripMd(md) {
  return md
    .replace(/^```[\s\S]*?```$/gm, (b) => b.replace(/^```\w*\n?|```$/g, ""))
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^>\s?/gm, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/^\s*[-*+]\s+/gm, "• ");
}

function textToJson(raw, srcExt) {
  if (srcExt === "json") return JSON.stringify(JSON.parse(raw), null, 2);
  if (srcExt === "csv") {
    // 🔴 不能 split(",") —— 引号字段里一个逗号就会让整行列错位，
    //    而且**不报错**：错位的表看着仍然像份表，agent 会把 A 列当 B 列用。
    const rows = csvRows(raw);
    if (!rows.length) return "[]";
    // 表头由解析器去引号；空列名给个 columnN，免得几列互相覆盖成一个键
    const head = rows[0].map((h, i) => h.trim() || `column${i + 1}`);
    return JSON.stringify(
      rows.slice(1).map((cells) =>
        Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? "").trim()]))),
      null, 2,
    );
  }
  return JSON.stringify({ text: raw }, null, 2);
}
