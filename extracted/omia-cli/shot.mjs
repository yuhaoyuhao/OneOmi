// omia shot —— 要一张「用户眼前这块长什么样」的图。
//
// 🔴 什么时候才该用它：先看 styles 里的精确数值（色值/字号/对比度），
//    那些够诊断颜色、字号、对比度这类问题。**只有「整体布局乱」「排版怪」
//    这种非看不可的才要图** —— 一张图几十上百 KB，进上下文很贵。
//
// 用法：
//   omia shot                # 截选中那块所在的区域（默认）
//   omia shot --full         # 截整个视口
//   omia shot --out x.jpg    # 指定落在哪
//
// 输出一个 JSON，path 就是落盘的图，用你的读图能力打开它。

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";

const HOME = homedir();
const OMIA_DIR = process.env.OMIA_HOME || join(HOME, ".omia");
const REQ = join(OMIA_DIR, "shot-request.json");
const RES = join(OMIA_DIR, "shot-latest.txt");

/** Omia 每 1.5 秒扫一轮，截图本身也要点时间。 */
const WAIT_MS = 20_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main(argv) {
  const full = argv.includes("--full");
  const oi = argv.indexOf("--out");
  const out = oi >= 0 ? argv[oi + 1] : join(tmpdir(), `omia-shot-${Date.now()}.jpg`);

  mkdirSync(OMIA_DIR, { recursive: true });
  // 上一次的结果留着会被当成这次的，先清掉
  try { rmSync(RES, { force: true }); } catch { /* 没有就算了 */ }

  writeFileSync(REQ, JSON.stringify({
    at: new Date().toISOString(),
    scope: full ? "full" : "selection",
  }, null, 2));

  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(400);
    if (!existsSync(RES)) continue;
    const raw = readFileSync(RES, "utf8");

    if (raw.startsWith("ERROR:")) {
      console.error(`❌ Omia 截图失败：${raw.slice(6).trim()}`);
      process.exit(1);
    }
    const m = raw.match(/^data:image\/(\w+);base64,(.+)$/s);
    if (!m) continue;                       // 还没写完整，再等一轮

    const buf = Buffer.from(m[2], "base64");
    writeFileSync(out, buf);
    console.log(JSON.stringify({
      path: out,
      bytes: buf.length,
      scope: full ? "full" : "selection",
      hint: "用你的读图能力打开 path 看这张图",
    }, null, 2));
    return;
  }

  console.error("⏳ Omia 没在 20 秒内给出截图——它八成没开着，或者当前画面截不出来。");
  process.exit(2);
}

await main(process.argv.slice(2));
