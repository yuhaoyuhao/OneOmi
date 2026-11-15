// 工作现场恢复数据层的回归测试。
// 覆盖严格解析、缺失文件、读失败保护、去抖写入、CAS 写失败重试和标签过滤。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(ROOT, "src/lib/workspaceSession.ts");
const source = readFileSync(sourcePath, "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  fileName: sourcePath,
}).outputText;

function loadModule(api) {
  const mod = { exports: {} };
  const factory = vm.runInThisContext("(function(require,module,exports){\n" + compiled + "\n})", { filename: sourcePath });
  factory((specifier) => {
    if (specifier === "./api") return { api };
    throw new Error("workspace-session-test 不认识依赖：" + specifier);
  }, mod, mod.exports);
  return mod.exports;
}

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log("  ✓ " + name);
  } else {
    fail += 1;
    console.log("  ✗ " + name + (detail ? " — " + detail : ""));
  }
};

function transport(initial = {}) {
  const state = {
    content: initial.content ?? null,
    exists: initial.exists ?? (initial.content !== undefined && initial.content !== null),
    fingerprint: Object.prototype.hasOwnProperty.call(initial, "fingerprint")
      ? initial.fingerprint
      : (initial.exists || initial.content !== undefined ? "fp-1" : undefined),
    writes: [],
    readError: initial.readError ?? null,
    writeError: null,
    writeGate: null,
  };
  return {
    state,
    api: {
      readAppData: async (name) => {
        if (state.readError) throw state.readError;
        return { name, content: state.content, exists: state.exists, fingerprint: state.fingerprint };
      },
      writeAppData: async (name, content, expectedFingerprint) => {
        if (state.writeGate) await state.writeGate;
        if (state.writeError) {
          const error = state.writeError;
          state.writeError = null;
          throw error;
        }
        state.writes.push({ name, content, expectedFingerprint });
        state.content = content;
        state.exists = true;
        state.fingerprint = "fp-" + (state.writes.length + 1);
        return { name, fingerprint: state.fingerprint };
      },
    },
  };
}

const base = loadModule({ readAppData: async () => ({ exists: false, content: null }), writeAppData: async () => ({}) });
console.log("\n工作现场解析");
const parsed = base.parseWorkspaceSession(JSON.stringify({
  version: 1,
  tabs: [
    { path: "/a.md", title: "A", page: 4, pageCount: 10, reading: { progress: 0.4, at: 12, kind: "markdown" } },
    { path: "/a.md", title: "duplicate" },
    { path: "/b.pdf", page: 0 },
  ],
  activePath: null,
  layout: { sidebarWidth: 999, chatWidth: 1, showReaderNotes: true, readerPanelOpen: true },
  savedAt: 42,
}));
ok("保存 activePath=null，支持回到首页时保留标签", parsed.activePath === null);
ok("标签去重并保留页面与阅读进度", parsed.tabs.length === 2 && parsed.tabs[0].page === 4 && parsed.tabs[0].reading?.path === "/a.md");
ok("布局宽度被夹到安全范围", parsed.layout.sidebarWidth === 380 && parsed.layout.chatWidth === 280 && parsed.layout.showReaderNotes && parsed.layout.readerPanelOpen);
let invalidTabs = false;
try { base.parseWorkspaceSession(JSON.stringify({ version: 1, tabs: {}, activePath: null })); } catch { invalidTabs = true; }
ok("损坏的 tabs 拒绝解析，避免空数组覆盖", invalidTabs);

const filtered = await base.filterExistingWorkspaceTabs(parsed, (path) => path === "/a.md");
ok("恢复前过滤不存在文件", filtered.tabs.length === 1 && filtered.tabs[0].path === "/a.md");
ok("过滤后 activePath=null 仍保持首页现场", filtered.activePath === null);

console.log("\n工作现场存储");
{
  const t = transport();
  const store = base.createWorkspaceSessionStore(t.api, 60000);
  const loaded = await store.load();
  await store.save({ tabs: [{ path: "/a.md", page: 2 }], activePath: "/a.md", layout: { sidebarVisible: false } });
  ok("新文件可加载且写入有去抖", loaded.writable && t.state.writes.length === 0);
  await store.flush();
  const written = JSON.parse(t.state.writes[0].content);
  ok("flush 写入最新标签、活动文件和布局", written.activePath === "/a.md" && written.tabs[0].page === 2 && written.layout.sidebarVisible === false);
  ok("新文件写入不携带不存在的指纹", t.state.writes[0].expectedFingerprint === null);
}

{
  const t = transport({ readError: new Error("读取失败") });
  const store = base.createWorkspaceSessionStore(t.api, 0);
  const loaded = await store.load();
  let refused = false;
  try { await store.save({ tabs: [{ path: "/never.md" }] }); } catch { refused = true; }
  ok("读取失败时明确标记不可写", !loaded.writable && loaded.retryable && refused && t.state.writes.length === 0);
}

{
  const t = transport({ exists: true, content: JSON.stringify({ version: 1, tabs: [], activePath: null }), fingerprint: undefined });
  const store = base.createWorkspaceSessionStore(t.api, 0);
  const loaded = await store.load();
  let refused = false;
  try { await store.save({ layout: { focusMode: true } }); } catch { refused = true; }
  ok("已有文件缺指纹时拒绝覆盖", !loaded.writable && !loaded.retryable && refused && t.state.writes.length === 0);
}

{
  const t = transport({ content: JSON.stringify({ version: 1, tabs: [], activePath: null }), fingerprint: "fp-old" });
  const store = base.createWorkspaceSessionStore(t.api, 0);
  await store.load();
  await store.save({ tabs: [{ path: "/first.md" }] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.state.writeGate = gate;
  const firstFlush = store.flush();
  await Promise.resolve();
  await store.save({ tabs: [{ path: "/first.md" }, { path: "/second.md" }], activePath: "/second.md" });
  release();
  await firstFlush;
  await store.flush();
  ok("写入期间的新现场不会被旧快照抹掉", t.state.writes.length === 2 && JSON.parse(t.state.writes[1].content).activePath === "/second.md");
}

{
  const t = transport({ content: JSON.stringify({ version: 1, tabs: [], activePath: null }), fingerprint: "fp-old" });
  const errors = [];
  const store = base.createWorkspaceSessionStore(t.api, 0, (message) => errors.push(message));
  await store.load();
  await store.save({ tabs: [{ path: "/retry.md" }] });
  t.state.writeError = new Error("CAS 冲突");
  let failed = false;
  try { await store.flush(); } catch { failed = true; }
  await store.flush();
  ok("CAS 写失败保留 pending，显式 flush 可重试", failed && t.state.writes.length === 1 && JSON.parse(t.state.writes[0].content).tabs[0].path === "/retry.md");
  ok("延迟写失败通过回调通知界面", errors.some((message) => message.includes("CAS 冲突")));
}

if (fail > 0) {
  console.error("\n" + fail + " 项失败");
  process.exitCode = 1;
} else {
  console.log("\n" + pass + " 项通过");
}

