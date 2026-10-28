// omia convert / goto —— 两件只有 Omia 干得了的事。
//
//   omia convert --to pdf --out /abs/x.pdf    把**当前打开的文件**转成别的格式
//   omia goto 5                               跳到第 5 页
//
// 🔴 convert 吃的是**当前打开的那个文件**：Omia 的转换能力建立在 viewer 已经把它
//    解析出来的基础上（命令行没有这个能力）。所以先 `omia open <文件>` 再转。
//
// 通道和 folder-ops 一样走文件：写 app-request.json，Omia 执行后写 app-result.json。

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, isAbsolute, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

const OMIA_DIR = process.env.OMIA_HOME || join(homedir(), ".omia");
const REQ = join(OMIA_DIR, "app-request.json");
const RES = join(OMIA_DIR, "app-result.json");
const WAIT_MS = 30_000;      // 转 PDF 这类要渲染，给足时间
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function submit(req, asJson) {
  mkdirSync(OMIA_DIR, { recursive: true });
  try { rmSync(RES, { force: true }); } catch { /* 没有就算了 */ }

  const at = new Date().toISOString();
  writeFileSync(REQ, JSON.stringify({ at, ...req }, null, 2));

  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(400);
    if (!existsSync(RES)) continue;
    let doc;
    try { doc = JSON.parse(readFileSync(RES, "utf8")); } catch { continue; }
    if (doc?.at !== at) continue;                 // 上一次的回执，继续等

    if (asJson) console.log(JSON.stringify(doc, null, 2));
    else console.log(`${doc.ok ? "✅" : "❌"} ${doc.detail}`);
    process.exit(doc.ok ? 0 : 1);
  }

  const msg = "Omia 没在 30 秒内响应——它八成没开着。";
  if (asJson) console.log(JSON.stringify({ ok: false, pending: true, detail: msg }, null, 2));
  else console.error(`⏳ ${msg}`);
  process.exit(2);
}

export async function main(argv) {
  const asJson = argv.includes("--json");
  const a = argv.filter((x) => x !== "--json");
  const [cmd, ...rest] = a;

  if (cmd === "goto") {
    const page = Number(rest[0]);
    if (!Number.isFinite(page) || page < 1) {
      console.error("用法：omia goto 5"); process.exit(1);
    }
    return submit({ op: "goto", page }, asJson);
  }

  if (cmd === "convert") {
    const ti = rest.indexOf("--to");
    const oi = rest.indexOf("--out");
    const to = ti >= 0 ? rest[ti + 1] : null;
    if (!to) {
      console.error('用法：omia convert --to pdf [--out /abs/out.pdf]\n'
        + "🔴 转的是**当前打开的文件**，先 omia open 一次");
      process.exit(1);
    }
    // 不给 out 就落在临时目录，总之必须是绝对路径（相对路径会落进 app 的工作目录，用户找不到）
    let out = oi >= 0 ? rest[oi + 1] : join(tmpdir(), `omia-convert-${Date.now()}.${to.replace(/^\./, "")}`);
    if (!isAbsolute(out)) out = resolve(process.cwd(), out);
    return submit({ op: "convert", to, out }, asJson);
  }

  console.error(`不认识的子命令：${cmd}\n用法：omia convert --to pdf | omia goto 5`);
  process.exit(1);
}

await main(process.argv.slice(2));
