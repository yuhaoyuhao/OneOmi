#!/usr/bin/env node
// oneomi see / open / goto / ui —— 与运行中的 OneOmi 说话。
//
// 🔴 这些动作**必须由 App 执行**：只有 App 才有已解析的文档内容、
//    已打开的窗口和原生渲染。CLI 只是通道的对面。

import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { submitControlRequest, submitAppRequest } from "./channel.mjs";

/** 🔴 stdout 只出 JSON，一个字节杂音都不许有 —— agent 直接 JSON.parse。日志走 stderr。 */

function parseArgs(argv) {
  const out = { _: [], png: false, page: null, out: null, key: null, amount: null, viewer: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--png") { out.png = true; continue; }
    if (a === "--json") { out.json = true; continue; }
    if (a === "--page" || a === "--key" || a === "--out" || a === "--amount" || a === "--viewer") {
      const v = argv[++i];
      if (v === undefined) {
        const e = new Error(`${a} 后面要跟值`); e.code = 1; throw e;
      }
      if (a === "--page") {
        if (!/^\d+$/.test(v) || Number(v) < 1) {
          const e = new Error(`--page 要一个正整数，收到 ${v}`); e.code = 1; throw e;
        }
        out.page = Number(v);
      } else if (a === "--key") out.key = v;
      else if (a === "--out") out.out = v;
      else if (a === "--amount") out.amount = Number(v);
      else {
        try { out.viewer = JSON.parse(v); }
        catch { const e = new Error("--viewer 要一个 JSON"); e.code = 1; throw e; }
      }
      continue;
    }
    if (a.startsWith("--")) {
      const e = new Error(`不认识的参数 ${a}`); e.code = 1; throw e;
    }
    out._.push(a);
  }
  return out;
}

function saveImage(result, outDir) {
  if (!result.image) return result;
  const dir = outDir ?? join(tmpdir(), `oneomi-ui-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "view.png");
  writeFileSync(path, Buffer.from(result.image.replace(/^data:image\/png;base64,/, ""), "base64"));
  const { image, ...rest } = result;
  return { ...rest, png: [path] };
}

function switchedAway(file, snap) {
  const got = snap.context?.path;
  return new Error(`OneOmi 中途切到了别的文件（${got ?? "没有打开文件"}），不是 ${file}；可能有别的 agent 或用户同时在操作，请重试。`);
}

async function main() {
  // 自身文件名即默认子命令：open.mjs / goto.mjs / ui.mjs / see.mjs 共用本实现。
  //
  // 🔴 转发文件会把自己的名字（ui/goto/open）传进来，而真正的操作参数
  //    （snapshot、PageDown）也会占 argv[0] —— 两者无法靠"值是否已知"
  //    区分。所以转发方必须显式带上 `--as <子命令>`，这里优先认它。
  //    否则 `oneomi ui snapshot` 会把 "snapshot" 当成文件名去打开。
  const selfName = (basename(fileURLToPath(import.meta.url)) ?? "see").replace(/\.mjs$/, "");
  const KNOWN = ["see", "open", "goto", "ui"];
  const raw = process.argv.slice(2);
  const ai = raw.indexOf("--as");
  let sub;
  let rest;
  if (ai >= 0 && KNOWN.includes(raw[ai + 1])) {
    sub = raw[ai + 1];
    rest = [...raw.slice(0, ai), ...raw.slice(ai + 2)];
  } else if (KNOWN.includes(raw[0])) {
    sub = raw[0];
    rest = raw.slice(1);
  } else {
    sub = selfName;
    rest = raw;
  }
  const opts = parseArgs(rest);

  if (sub === "open") {
    const file = opts._[0];
    if (!file) {
      const e = new Error("用法：oneomi open <file>"); e.code = 1; throw e;
    }
    // 🔴 先绝对化：App 按**自己的**工作目录解析相对路径，
    //    CLI 与 App 的 cwd 不一样时，同一条路径在两边指两个文件。
    const abs = resolve(file);
    await submitControlRequest({ op: "open", path: abs });
    // 🔴 等 App 真的切过去再回执 —— 返回发起时的状态会让调用方以为没打开成功
    const deadline = Date.now() + 12_000;
    for (;;) {
      const snap = await submitControlRequest({ op: "snapshot" });
      if (snap.context?.path === abs) break;
      if (Date.now() > deadline) {
        throw new Error(
          `OneOmi 在 12 秒内没有切到这个文件（当前是 ${snap.context?.path ?? "空"}）`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    process.stdout.write(JSON.stringify({ ok: true, opened: abs }, null, 2) + "\n");
    return;
  }

  if (sub === "goto") {
    const p = Number(opts._[0]);
    if (!Number.isFinite(p) || p < 1) {
      const e = new Error("用法：oneomi goto 5"); e.code = 1; throw e;
    }
    // 🔴 submitAppRequest 只负责等回执，打成什么样、退出码多少由这里决定。
    //    （它以前自己 process.exit，本行之后的代码根本走不到。）
    try {
      const r = await submitAppRequest({ op: "goto", page: p });
      if (opts.json) console.log(JSON.stringify(r, null, 2));
      else console.log(`${r.ok ? "✅" : "❌"} ${r.detail}`);
      if (!r.ok) process.exit(1);
    } catch (e) {
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, pending: true, detail: e.message }, null, 2));
      } else {
        console.error(`⏳ ${e.message}`);
      }
      process.exit(typeof e.code === "number" ? e.code : 1);
    }
    return;
  }

  if (sub === "ui") {
    const op = opts._[0] ?? "snapshot";
    const allowed = ["snapshot", "press", "scroll", "viewer"];
    if (!allowed.includes(op)) {
      const e = new Error(`ui 只支持 ${allowed.join(" / ")}`); e.code = 1; throw e;
    }
    const req = { op };
    if (op === "press") {
      if (!opts.key) {
        const e = new Error("press 需要 --key，例如 --key PageDown"); e.code = 1; throw e;
      }
      req.key = opts.key;
    }
    if (op === "scroll") req.amount = opts.amount ?? 320;
    if (op === "viewer") {
      if (!opts.viewer?.action) {
        const e = new Error('viewer 需要 --viewer \'{"action":"fit"}\''); e.code = 1; throw e;
      }
      req.viewer = opts.viewer;
    }
    if (opts.png) req.png = true;

    const r = await submitControlRequest(req);
    process.stdout.write(JSON.stringify(saveImage(r, opts.out), null, 2) + "\n");
    return;
  }

  if (sub === "see") {
    const raw0 = opts._[0];
    if (!raw0) {
      const e = new Error("用法：oneomi see <file> [--page N] [--png] [--out <dir>]");
      e.code = 1;
      throw e;
    }
    // 🔴 同 open：App 那边按自己的 cwd 解析相对路径，
    //    而且下面要把快照回来的**绝对**路径和它比 —— 相对路径永远比不上，
    //    于是报出一句「OneOmi 在 12 秒内没有打开 X」，与真实原因无关。
    const file = resolve(raw0);
    // 先确保文件在 OneOmi 里打开，再取快照。
    // 🔴 open 的回执是**发起时**的状态，不等 App 真正切过去 —— 所以
    //    这里要轮询等它生效。等不到就说实话，而不是拿一个还没加载完
    //    的快照去回答"当前是空"，那会让 agent 以为文件打不开。
    await submitControlRequest({ op: "open", path: file });
    const openDeadline = Date.now() + 12_000;
    let snap = null;
    for (;;) {
      snap = await submitControlRequest({ op: "snapshot", path: file });
      if (snap.context?.path === file) break;
      if (Date.now() > openDeadline) {
        const got = snap.context?.path;
        throw new Error(
          got
            ? `OneOmi 打开了别的文件（${got}），12 秒内没切到 ${file}。`
            : `OneOmi 在 12 秒内没有打开 ${file}。确认它是文件而不是目录，且没有卡在对话框上。`,
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    // 要跳页时先等文档加载完：PDF 的总页数在加载完之后才有。
    if (opts.page) {
      const loadDeadline = Date.now() + 8_000;
      while (snap.context?.loading && Date.now() < loadDeadline) {
        await new Promise((r) => setTimeout(r, 200));
        snap = await submitControlRequest({ op: "snapshot", path: file });
      }
    }
    const kind = snap.context?.kind ?? "unknown";
    // 能不能跳页看 App 报的总页数，不看类型名：PDF 的 kind 是 "pdf"，同样有页。
    const pageCount = Number(snap.context?.pageCount) || 0;
    const warnings = [];
    if (opts.page && pageCount === 0) {
      warnings.push(`.${file.split(".").pop()} 是「${kind}」类，没有分页，--page 已忽略`);
    }
    if (opts.page && pageCount > 0 && opts.page > pageCount) {
      const e = new Error(`第 ${opts.page} 页超出范围：${file} 共 ${pageCount} 页`);
      e.code = 1;
      throw e;
    }
    if (opts.page && pageCount > 0 && snap.context?.page !== opts.page) {
      const moved = await submitAppRequest({ op: "goto", page: opts.page });
      if (!moved.ok) throw new Error(moved.detail || `无法跳到第 ${opts.page} 页`);
      const pageDeadline = Date.now() + 8_000;
      for (;;) {
        snap = await submitControlRequest({ op: "snapshot", path: file });
        if (snap.context?.path !== file) throw switchedAway(file, snap);
        if (snap.context?.page === opts.page) break;
        if (Date.now() > pageDeadline) {
          throw new Error(`已请求跳到第 ${opts.page} 页，但 8 秒内没有切到该页`);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (opts.png) {
      snap = await submitControlRequest({ op: "snapshot", path: file, png: true });
      // 🔴 open、翻页、截图是几次独立的通道请求，中间别的 agent 或用户可能切走了文件；
      //    截图前后不是同一个文件时报错，不把别的文件的画面当成这个文件交出去。
      if (snap.context?.path !== file) throw switchedAway(file, snap);
    }
    const out = {
      file,
      kind: snap.context?.kind ?? kind,
      pageCount: snap.context?.pageCount ?? null,
      page: snap.context?.page ?? null,
      selection: snap.context?.selection ?? null,
      controls: snap.controls ?? [],
      viewer: snap.viewer ?? null,
      warnings,
      textHint: "see 返回的是界面状态；正文/表格文字请用 oneomi convert --to md 或 --to txt 导出。",
    };
    process.stdout.write(JSON.stringify(saveImage({ ...out, ...(snap.image ? { image: snap.image } : {}) }, opts.out), null, 2) + "\n");
    return;
  }

  const e = new Error(`不认识的子命令：${sub}\n用法：oneomi see|open|goto|ui`);
  e.code = 1;
  throw e;
}

// 🔴 stdout 只出 JSON，一个字节杂音都不许有 —— agent 直接 JSON.parse。
//    这里兜住**所有**逃逸路径：未捕获异常、Promise 拒绝、退出前未处理。
//    只在 main().catch 里兜是不够的 —— 被 import 的模块在顶层抛错时
//    根本走不到那里，Node 会把整段堆栈打进 stderr 甚至 stdout。
process.on("uncaughtException", (e) => {
  process.stderr.write(`oneomi: ${e?.message ?? e}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  process.stderr.write(`oneomi: ${e?.message ?? e}\n`);
  process.exit(1);
});

await main().catch((e) => {
  process.stderr.write(`oneomi: ${e.message}\n`);
  process.exit(typeof e.code === "number" ? e.code : 1);
});