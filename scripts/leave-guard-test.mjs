// LeaveGuard：各面板上报 dirty/busy，guard 决定放行、拦截还是确认。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const sourcePath = join(ROOT, "src/lib/leaveGuard.ts");
const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  fileName: sourcePath,
}).outputText;
const mod = { exports: {} };
vm.runInThisContext(`(function(module,exports){\n${compiled}\n})`, { filename: sourcePath })(mod, mod.exports);
const { LeaveGuard } = mod.exports;

console.log("\nLeaveGuard\n");

{
  const g = new LeaveGuard();
  g.report("readerNotes", { dirty: true });
  ok("阅读笔记草稿拦切文件与退出", g.evaluate("file").kind === "confirm" && g.evaluate("app").kind === "confirm");
  g.report("readerNotes", { busy: true });
  ok("阅读笔记保存中不能切文件", g.evaluate("file").kind === "blocked");
}

{
  const g = new LeaveGuard();
  ok("全空时 file/app 都放行", g.evaluate("file").kind === "allow" && g.evaluate("app").kind === "allow");
  ok("全空时 anyPending 为 false", g.anyPending() === false);
}
{
  const g = new LeaveGuard();
  g.report("editor", { dirty: true });
  const d = g.evaluate("file");
  ok("编辑器有草稿 → 确认框（警告样式）", d.kind === "confirm" && d.dialogKind === "warning" && d.okLabel === "放弃修改并离开");
}
{
  const g = new LeaveGuard();
  g.report("annotations", { dirty: true });
  ok("划线笔记有草稿同样要确认", g.evaluate("file").kind === "confirm");
}
{
  const g = new LeaveGuard();
  g.report("cards", { dirty: true });
  ok("卡片草稿不拦切文件", g.evaluate("file").kind === "allow");
  ok("卡片草稿拦关闭应用", g.evaluate("app").kind === "confirm");
}
{
  const g = new LeaveGuard();
  g.report("readingAi", { dirty: true });
  ok("阅读 AI 草稿不拦切文件", g.evaluate("file").kind === "allow");
  ok("阅读 AI 草稿拦关闭应用", g.evaluate("app").kind === "confirm");
}
{
  const g = new LeaveGuard();
  g.report("editor", { busy: true });
  const d = g.evaluate("file");
  ok("编辑器保存中 → 直接拦截并提示", d.kind === "blocked" && /正在保存/.test(d.notice));
}
{
  const g = new LeaveGuard();
  g.report("cards", { busy: true });
  ok("卡片忙碌即使切文件也拦", g.evaluate("file").kind === "blocked");
}
{
  const g = new LeaveGuard();
  g.report("readingAi", { busy: true });
  ok("阅读 AI 请求中不拦切文件", g.evaluate("file").kind === "allow");
  const d = g.evaluate("app");
  ok("阅读 AI 请求中拦关闭应用，并提示先取消", d.kind === "blocked" && /阅读 AI 仍在处理/.test(d.notice));
}
{
  const g = new LeaveGuard();
  g.report("readingAi", { busy: true });
  g.report("editor", { busy: true });
  ok("关闭应用时阅读 AI 的提示优先于保存提示", /阅读 AI/.test(g.evaluate("app").notice));
}
{
  const g = new LeaveGuard();
  g.report("editor", { dirty: true, busy: true });
  ok("busy 优先于 dirty：先拦截，不弹确认", g.evaluate("file").kind === "blocked");
}
{
  const g = new LeaveGuard();
  ok("阅读 AI 空闲无草稿可直接关闭面板", g.evaluateReadingAiDismiss().kind === "allow");
  g.report("readingAi", { dirty: true });
  const d = g.evaluateReadingAiDismiss();
  ok("阅读 AI 有未提交输入 → 确认放弃", d.kind === "confirm" && d.okLabel === "放弃输入" && d.dialogKind === undefined);
  g.report("readingAi", { busy: true });
  ok("阅读 AI 请求中不能关面板", g.evaluateReadingAiDismiss().kind === "blocked");
}
{
  const g = new LeaveGuard();
  g.report("editor", { dirty: true });
  g.report("cards", { dirty: true });
  g.report("readingAi", { dirty: true });
  ok("有任一草稿时 anyPending 为 true", g.anyPending());
  g.discardDrafts();
  ok("discardDrafts 清掉所有草稿标记", !g.anyPending() && g.evaluate("app").kind === "allow");
  g.report("editor", { busy: true });
  g.discardDrafts();
  ok("discardDrafts 不会清掉 busy", g.anyPending() && g.evaluate("file").kind === "blocked");
}

console.log(`\n${pass} passed · ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
