// `oneomi see --page`（QA-07）：PDF 的 kind 是 "pdf"，同样要能跳页；超出总页数报错；
// 没有分页的文件照旧提示 --page 已忽略。
//
// 用一个假的 App 在临时 ONEOMI_HOME 里应答控制请求和 goto 请求，真实运行 cli/see.mjs。

import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createChecks, ROOT } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const home = mkdtempSync(join(tmpdir(), "oneomi-see-page-"));
const docs = mkdtempSync(join(tmpdir(), "oneomi-see-docs-"));

const DOCS = {
  "paper.pdf": { kind: "pdf", pageCount: 3 },
  "slides.pptx": { kind: "paged", pageCount: 5 },
  "note.md": { kind: "text", pageCount: 0 },
};
for (const name of Object.keys(DOCS)) writeFileSync(join(docs, name), "x");

// ── 假 App ──
const app = { path: null, kind: null, page: 0, pageCount: 0, loadingSnapshots: 0, gotos: [] };
const handled = new Set();
const writeJson = (name, value) => writeFileSync(join(home, name), JSON.stringify(value));
const context = () => ({ path: app.path, kind: app.kind, page: app.page || null, pageCount: app.pageCount || null, loading: app.loadingSnapshots > 0, selection: null });
const timer = setInterval(() => {
  let request = null;
  try { request = JSON.parse(readFileSync(join(home, "agent-control-request.json"), "utf8")); } catch { /* 没有或正在写 */ }
  if (request?.id && !handled.has(request.id)) {
    handled.add(request.id);
    if (request.op === "open") {
      // Windows control requests carry drive-letter paths with backslashes.
      // `split("/")` works on POSIX but returns the whole path on Windows.
      const doc = DOCS[basename(request.path)];
      if (!doc) return;
      // PDF 打开后头两次快照还在加载，总页数要等加载完才有。
      Object.assign(app, { path: request.path, kind: doc.kind, page: doc.pageCount ? 1 : 0, pageCount: 0, loadingSnapshots: 2, pending: doc.pageCount });
    } else if (app.loadingSnapshots > 0) {
      app.loadingSnapshots -= 1;
      if (app.loadingSnapshots === 0) app.pageCount = app.pending;
    }
    writeJson(`agent-control-result-${request.id}.json`, { id: request.id, ok: true, context: context(), controls: [] });
  }
  for (const name of readdirSync(home)) {
    if (!name.startsWith("app-request-") || !name.endsWith(".json")) continue;
    let req;
    try { req = JSON.parse(readFileSync(join(home, name), "utf8")); } catch { continue; }
    if (handled.has(req.id)) continue;
    handled.add(req.id);
    if (req.op === "goto") {
      app.gotos.push(req.page);
      app.page = Math.min(req.page, app.pageCount);
    }
    writeJson(`app-result-${req.id}.json`, { id: req.id, ok: true });
  }
}, 25);

const see = (file, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [join(ROOT, "cli/see.mjs"), "see", join(docs, file), ...args], { env: { ...process.env, ONEOMI_HOME: home }, timeout: 40_000 },
    (error, stdout, stderr) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* 失败时没有 JSON */ }
      resolve({ code: error ? error.code ?? 1 : 0, json, stderr });
    });
});

console.log("\noneomi see --page\n");

let result = await see("paper.pdf", "--page", "3");
ok("PDF：--page 3 跳到第 3 页", result.code === 0 && result.json?.kind === "pdf" && result.json.page === 3 && result.json.pageCount === 3, JSON.stringify(result));
ok("PDF：等加载完再判断，不报「没有分页」", result.json?.warnings.length === 0 && app.gotos.at(-1) === 3, JSON.stringify(result.json?.warnings));

result = await see("paper.pdf", "--page", "2");
ok("PDF：--page 2 跳到第 2 页", result.json?.page === 2);

const gotosBefore = app.gotos.length;
result = await see("paper.pdf", "--page", "4");
ok("PDF：超出总页数时报错退出", result.code === 1 && /第 4 页超出范围/.test(result.stderr) && /共 3 页/.test(result.stderr), JSON.stringify(result));
ok("PDF：越界时不发跳页请求", app.gotos.length === gotosBefore);

result = await see("slides.pptx", "--page", "2");
ok("其他分页格式照旧跳页", result.json?.kind === "paged" && result.json.page === 2);

result = await see("note.md", "--page", "2");
ok("没有分页的文件照旧提示 --page 已忽略", result.code === 0 && /没有分页，--page 已忽略/.test(result.json?.warnings[0] ?? ""), JSON.stringify(result));

clearInterval(timer);
rmSync(home, { recursive: true, force: true });
rmSync(docs, { recursive: true, force: true });
finish();
