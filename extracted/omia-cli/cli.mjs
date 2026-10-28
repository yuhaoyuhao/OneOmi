#!/usr/bin/env node
// omia see —— 让 AI 看见它读不了的格式。
//
//   omia see deck.pptx                    → 页数 + 每页文字（便宜，默认）
//   omia see deck.pptx --page 5 --png     → 那一页的真实渲染图（贵，按需）
//
// 🔴 stdout 只出 JSON，一个字节杂音都不许有 —— agent 直接 JSON.parse。
//    日志、进度、错误一律 stderr。

import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, validateFile, SUPPORTED } from "./args.mjs";
import { startServer } from "./server.mjs";
import { launch } from "./chrome.mjs";
import {
  waitStable,
  extractContent,
  extractCanvas,
  extractPptxFontAudit,
  shotPage,
  FORMATS,
} from "./extract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, "dist");

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { abs, ext } = validateFile(opts.file);
  if (!SUPPORTED.includes(ext)) {
    const { nativeSee } = await import("./native-see.mjs");
    process.stdout.write(JSON.stringify(await nativeSee(abs, ext, opts), null, 2) + "\n");
    return;
  }

  if (!existsSync(join(DIST, "index.html"))) {
    const e = new Error(`渲染页还没构建。先跑: npm run omia-see:build`);
    e.code = 1;
    throw e;
  }

  const srv = await startServer(DIST);
  let session = null;
  try {
    const url = `http://127.0.0.1:${srv.port}/?path=${encodeURIComponent(abs)}`;
    session = await launch(url);

    const { kind, unit } = FORMATS[ext];
    const { pageCount } = await waitStable(session, ext);
    const content = await extractContent(session, ext);
    const canvas = await extractCanvas(session, ext);
    const fontAudit = ext === "pptx" ? await extractPptxFontAudit(session) : undefined;

    const result = {
      file: abs,
      format: ext,
      // kind 告诉 agent 该怎么读下面的字段：
      //   paged → pages[]（每页文字）· image → image{} · tree → tree{}
      kind,
      pageCount,
      // pageCount 数的是什么单位 —— pptx 是「幻灯片」（=你看到的页），
      // docx 是「节」，由分页符决定，**不等于 Word 里的页码**：整篇文档
      // 常常只有 1 节。不写清楚 agent 会把「1 节」当成「这文档只有一页」。
      unit,
      canvas,
      ...content,
      ...(fontAudit ? { fontAudit } : {}),
      warnings: ext === "docx" && pageCount === 1
        ? ["DOCX 按浏览器实测版心自然分页；字体替换时，分页点可能与 Word 略有差异。"]
        : [],
    };

    if (opts.page && kind !== "paged") {
      result.warnings.push(`.${ext} 是「${kind}」类，没有分页，--page 已忽略`);
    } else if (opts.page) {
      result.pages = content.pages.filter((p) => p.page === opts.page);
      if (result.pages.length === 0) {
        const e = new Error(`没有第 ${opts.page} ${unit}，这份一共 ${pageCount} ${unit}`);
        e.code = 1;
        throw e;
      }
    }

    if (opts.png) {
      const outDir = opts.out ?? join(tmpdir(), `omia-see-${process.pid}`);
      mkdirSync(outDir, { recursive: true });
      // image / tree 只有一张图；paged 才有多页
      const targets = kind !== "paged"
        ? [1]
        : (opts.page ? [opts.page] : content.pages.map((p) => p.page));
      result.png = [];
      for (const p of targets) {
        const { png, warnings } = await shotPage(session, ext, p);
        const f = join(outDir, `p${p}.png`);
        writeFileSync(f, png);
        result.png.push(f);
        result.warnings.push(...warnings);
      }
    }

    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally {
    if (session) await session.close();
    await srv.close();
  }
}

main().catch((e) => {
  process.stderr.write(`omia see: ${e.message}\n`);
  process.exit(typeof e.code === "number" ? e.code : 1);
});
