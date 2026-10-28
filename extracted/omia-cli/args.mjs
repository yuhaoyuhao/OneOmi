// omia see 的参数解析与文件校验。
// 这一层只管「用户敲了什么、文件在不在」，不碰渲染。

import { existsSync, statSync } from "node:fs";
import { resolve, extname } from "node:path";

/** 加格式要同步改三处：这里 + main.tsx 的 VIEWERS + extract.mjs 的 FORMATS。 */
export const SUPPORTED = ["pptx", "docx", "xlsx", "xlsm", "xls", "html", "htm", "md", "markdown", "psd", "xmind", "pdf"];

/**
 * 明确做不了的格式，以及**为什么** —— 给出这个比干巴巴一句「不支持」有用得多，
 * 免得下次有人（包括我自己）再花一轮去试。
 */
export const CANT_DO = {};

const USAGE = `用法: omia see <file> [--page N] [--png] [--out <dir>]`;

/** 带退出码的错误 —— cli.mjs 直接拿 .code 当 process.exit 的参数。 */
function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function parseArgs(argv) {
  const out = { file: "", page: null, png: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--png") { out.png = true; continue; }
    if (a === "--page") {
      const v = argv[++i];
      // 只收正整数：0 和负数在「第几页」里没有意义，
      // 静默接受会让 agent 拿到空结果还以为成功
      if (!/^\d+$/.test(String(v)) || Number(v) < 1) {
        throw fail(1, `--page 要一个正整数，收到 ${v}\n${USAGE}`);
      }
      out.page = Number(v);
      continue;
    }
    if (a === "--out") {
      const v = argv[++i];
      if (!v) throw fail(1, `--out 后面要跟目录\n${USAGE}`);
      out.out = v;
      continue;
    }
    if (a.startsWith("--")) throw fail(1, `不认识的参数 ${a}\n${USAGE}`);
    if (out.file) throw fail(1, `只能给一个文件，已经有 ${out.file} 又来了 ${a}\n${USAGE}`);
    out.file = a;
  }
  if (!out.file) throw fail(1, USAGE);
  return out;
}

export function validateFile(file) {
  const abs = resolve(file);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw fail(1, `找不到文件: ${abs}`);
  }
  const ext = extname(abs).slice(1).toLowerCase();
  return { abs, ext };
}
