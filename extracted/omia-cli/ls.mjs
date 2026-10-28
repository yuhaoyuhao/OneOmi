#!/usr/bin/env node
// omia ls —— 让 agent 看见「Omia 里到底有什么文件」。
//
// 这是「整理」链条上缺的第一环：agent 得先看得见全景，才谈得上分类。
//   ls（看见有什么） → see（读不认识的那些） → tag（打标签，长出左侧那棵树）
//
//   omia ls                  # 全景
//   omia ls --untagged       # 只看还没打标签的（最常用：要整理的就是这些）
//   omia ls --ext pptx,docx  # 只看某几种格式
//   omia ls --limit 50       # 默认 200，别一次灌爆上下文
//
// stdout 只出 JSON。

import { collectVisible, loadTags, profile, TAGS_PATH } from "./omiaData.mjs";

function parseArgs(argv) {
  const o = { untagged: false, ext: null, limit: 200, missing: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--untagged") o.untagged = true;
    else if (a === "--missing") o.missing = true;
    else if (a === "--ext") o.ext = (argv[++i] ?? "").toLowerCase().split(",").filter(Boolean);
    else if (a === "--limit") {
      const v = argv[++i];
      if (!/^\d+$/.test(String(v))) { const e = new Error(`--limit 要正整数，收到 ${v}`); e.code = 1; throw e; }
      o.limit = Number(v);
    } else if (a.startsWith("--")) {
      const e = new Error(`不认识的参数 ${a}\n用法: omia ls [--untagged] [--ext pptx,docx] [--limit N] [--missing]`);
      e.code = 1;
      throw e;
    }
  }
  return o;
}

export function build(opts) {
  const ix = loadTags();
  const all = collectVisible(ix).map((f) => profile(f, ix));

  let rows = all.filter((f) => f.exists);          // 默认只给还在的
  const missing = all.filter((f) => !f.exists);    // 失效条目单独报，别混进列表
  if (opts.missing) rows = missing;
  if (opts.untagged) rows = rows.filter((f) => f.tags.length === 0);
  if (opts.ext) rows = rows.filter((f) => opts.ext.includes(f.ext));

  // 新的排前面 —— agent 要整理的通常是最近碰过的
  rows.sort((a, b) => b.mtime - a.mtime);

  const byFormat = {};
  for (const f of all) if (f.exists) byFormat[f.ext || "(无扩展名)"] = (byFormat[f.ext || "(无扩展名)"] ?? 0) + 1;

  const tagged = all.filter((f) => f.exists && f.tags.length).length;
  const shown = rows.slice(0, opts.limit);

  return {
    tagsPath: TAGS_PATH,
    tags: ix.tags,
    stats: {
      visible: all.filter((f) => f.exists).length,
      tagged,
      untagged: all.filter((f) => f.exists).length - tagged,
      missing: missing.length,
    },
    // 格式分布按数量倒序 —— 一眼看出「这堆文件主要是什么」
    byFormat: Object.fromEntries(Object.entries(byFormat).sort((a, b) => b[1] - a[1])),
    files: shown,
    truncated: rows.length > shown.length
      ? `还有 ${rows.length - shown.length} 个没列出来，用 --limit 调大或加过滤条件`
      : null,
  };
}

if (process.argv[1] && process.argv[1].endsWith("ls.mjs")) {
  try {
    process.stdout.write(JSON.stringify(build(parseArgs(process.argv.slice(2))), null, 2) + "\n");
  } catch (e) {
    process.stderr.write(`omia ls: ${e.message}\n`);
    process.exit(typeof e.code === "number" ? e.code : 1);
  }
}

export { parseArgs };
