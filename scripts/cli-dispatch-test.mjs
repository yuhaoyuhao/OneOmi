// CLI 子命令分发自检：用一个假 App 应答通道，真的把 `oneomi <子命令>` 跑一遍。
//
//   node cli/dispatch-test.mjs
//
// 抓的是「单个脚本自检看不出来」的那类错：
//   · oneomi.mjs 传的参数与子脚本自己补的参数重复（goto 曾因此永远报用法）；
//   · 子脚本漏了 import（convert --to glb 曾因此永远报 not defined）。

import { mkdtempSync, mkdirSync, chmodSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createChecks } from "./lib/harness.mjs";

const HOME = mkdtempSync(join(tmpdir(), "oneomi-dispatch-"));
process.env.ONEOMI_HOME = HOME;
const HERE = fileURLToPath(new URL("../cli/", import.meta.url));

const { ok, finish } = createChecks();

const fatalEvents = ["uncaughtException", "unhandledRejection"];
const beforeImport = fatalEvents.map(name => process.listenerCount(name));
const { COMMANDS } = await import("../cli/oneomi.mjs");
ok("读取命令表不会给宿主安装退出处理器", fatalEvents.every((name, i) => process.listenerCount(name) === beforeImport[i]));
for (const expression of ['throw Error("test")', 'Promise.reject("test")']) {
  const result = spawnSync(process.execPath, ["--import", new URL("../cli/errors.mjs", import.meta.url).href, "-e", expression], { encoding: "utf8" });
  ok(`未捕获错误只写一行 stderr：${expression}`, result.status === 1 && result.stdout === "" && result.stderr === "oneomi: test\n");
}

// ── 假 App：只做通道协议要求的最小应答 ──
const seen = { app: [], control: [] };
const answered = new Set();
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const responder = setInterval(() => {
  const requestName = readdirSync(HOME).find((name) => /^app-request-[A-Za-z0-9-]+\.json$/.test(name));
  const app = requestName ? readJson(join(HOME, requestName)) : null;
  if (app?.id && app.op && !answered.has(app.id)) {
    answered.add(app.id);
    seen.app.push(app);
    // 转换/截图这类要落产物的请求，假 App 必须真写文件：CLI 现在会核对
    // 产物是否存在，只回 ok 不写盘的应答等于"骗它报成功"，那不是本意。
    if (app.op === "convert" || app.op === "convert-cad" || app.op === "shot") {
      try { writeFileSync(app.out ?? join(HOME, "fake-output"), "假 App 产物"); } catch {}
    }
    writeFileSync(join(HOME, `app-result-${app.id}.json`), JSON.stringify({
      id: app.id, at: app.at, ok: true, detail: "已完成",
    }));
  }
  const ctl = readJson(join(HOME, "agent-control-request.json"));
  if (ctl?.id && ctl.op && !answered.has(ctl.id)) {
    answered.add(ctl.id);
    seen.control.push(ctl);
    writeFileSync(
      join(HOME, `agent-control-result-${ctl.id}.json`),
      JSON.stringify({ id: ctl.id, ok: true, context: { path: ctl.path ?? null, kind: null }, controls: [], menus: [] }),
    );
  }
}, 40);

function run(args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HERE, "oneomi.mjs"), ...args], {
      env: process.env,
      detached: process.platform !== "win32",
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      } else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

console.log("\nCLI 子命令分发自检\n");

// ── goto ──
{
  const r = await run(["goto", "3"]);
  ok("oneomi goto 3 退出码 0", r.code === 0, `code=${r.code} err=${r.err.trim()}`);
  const req = seen.app.find((a) => a.op === "goto");
  ok("goto 发出的请求页码是 3", req?.page === 3, JSON.stringify(req));
}
{
  const before = seen.app.length;
  const r = await run(["goto", "abc"]);
  ok("goto 给非数字仍报用法而不是发请求",
    r.code === 1 && /用法/.test(r.err) && seen.app.length === before,
    `code=${r.code} err=${r.err.trim()}`);
}

// ── convert --to glb：先 open 再发 convert-cad ──
{
  const before = { app: seen.app.length, control: seen.control.length };
  const r = await run(["convert", "--to", "glb", "--from", join(HOME, "m.step"), "--out", join(HOME, "m.glb")]);
  ok("convert --to glb 不再报 not defined", !/not defined/.test(r.err), r.err.trim());
  ok("convert --to glb 退出码 0", r.code === 0, `code=${r.code} err=${r.err.trim()}`);
  ok("先让 App 打开源文件", seen.control.slice(before.control).some((c) => c.op === "open" && c.path?.endsWith("m.step")));
  const cad = seen.app.slice(before.app).find((a) => a.op === "convert-cad");
  ok("再发出 convert-cad 请求并带目标路径", !!cad && cad.out?.endsWith("m.glb") && cad.from?.endsWith("m.step"), JSON.stringify(cad));
  // 🔴 回归：submitAppRequest 以前自己 process.exit（退出码 0/1），
  //    stdout 只剩一行「✅」，convert 后面那段打 JSON 的代码不可达 ——
  //    agent 因此拿不到产物路径。现在成功必须是结构化 JSON。
  let doc = null;
  try { doc = JSON.parse(r.out); } catch { /* 下面报具体原因 */ }
  ok("🔴 App 转换成功后 stdout 是结构化 JSON", !!doc, r.out.trim().slice(0, 120));
  ok("🔴 JSON 里带 out / bytes / via",
    !!doc && doc.out?.endsWith("m.glb") && typeof doc.bytes === "number" && !!doc.via,
    JSON.stringify(doc));
}

// ── goto --json：stdout 也要是 JSON ──
{
  const r = await run(["goto", "5", "--json"]);
  let doc = null;
  try { doc = JSON.parse(r.out); } catch { /* 下面报具体原因 */ }
  ok("goto --json 的 stdout 可被 JSON.parse", !!doc && doc.at, r.out.trim().slice(0, 120));
}

// ── 不带 --from 的 convert 要先问 App 当前文件 ──
{
  const r = await run(["convert", "--to", "md"]);
  ok("convert 不带 --from 时不再因漏 import 崩溃", !/not defined/.test(r.err), r.err.trim());
}

// ── 静态守卫：子脚本自己补 --as 时，oneomi.mjs 不能再传 argv0 ──
{
  // 直接使用 oneomi 的真实命令元数据，避免用跨对象正则猜测 script/argv0
  // 的归属；对象字段重排、注释或空行都不应让守卫静默变成空检查。
  const argv0Commands = Object.entries(COMMANDS).filter(([, command]) => typeof command.argv0 === "string");
  const missing = argv0Commands
    .filter(([, command]) => !existsSync(join(HERE, command.script)))
    .map(([name, command]) => `${name}→${command.script}`);
  ok("COMMANDS 中带 argv0 的命令脚本都存在", argv0Commands.length > 0 && missing.length === 0,
    `commands=${argv0Commands.length} missing=${missing.join(", ")}`);
  const dup = argv0Commands
    .filter(([, command]) => /"--as"/.test(readFileSync(join(HERE, command.script), "utf8")))
    .map(([name, command]) => `${name}→${command.script}`);
  ok("没有「脚本自带 --as 又传 argv0」的子命令", dup.length === 0, dup.join(", "));
}

// ── 派活失败要能被用户看见 ─────────────────────────────────
// 🔴 CLI 派活失败时 stdout/stderr 都在终端里，App 侧什么也看不到：
//    用户只会觉得"消息发出去了，然后什么也没发生"。
//    这里用一台"没装 mcode"的机器（mcode 未必存在）验证失败提示真的进了对话流。
if (process.platform !== "win32") {
  // 放一个存在但必然失败的 mcode，专门验证“派活失败进对话流”。
  // 不能用“没装 mcode”来测这条：启动自检会在占心跳之前就退出。
  const mockBin = join(HOME, "mock-bin");
  mkdirSync(mockBin, { recursive: true });
  const mockCli = join(mockBin, "mcode");
  writeFileSync(mockCli, "#!/bin/sh\necho 'mock agent failed' >&2\nexit 3\n");
  chmodSync(mockCli, 0o755);

  const sessionId = "dispatch-fail-case";
  const userPath = join(HOME, `chat-user-${sessionId}.jsonl`);
  const agentPath = join(HOME, `chat-agent-${sessionId}.jsonl`);

  const watch = spawn(process.execPath, [join(HERE, "oneomi.mjs"), "watch", "--agent", "minimax"], {
    env: { ...process.env, PATH: `${mockBin}:${process.env.PATH ?? ""}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  watch.stderr.on("data", (chunk) => { stderr += String(chunk); });
  watch.stdout.on("data", () => {});

  // 等它上线再发消息：watch 启动时会把已有消息当历史读掉（不重放），
  // 真实顺序也是"先接 agent，再在 App 里说话"。
  const onlineDeadline = Date.now() + 15_000;
  while (Date.now() < onlineDeadline && !existsSync(join(HOME, "agent-online.json"))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  writeFileSync(userPath, JSON.stringify({
    role: "user",
    at: new Date().toISOString(),
    text: "帮我看看这个 PDF",
    context: { path: null },
  }) + "\n");

  const deadline = Date.now() + 25_000;
  let reply = "";
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    reply = existsSync(agentPath) ? readFileSync(agentPath, "utf8") : "";
    if (reply.includes("派活失败")) break;
  }
  watch.kill("SIGTERM");
  rmSync(join(HOME, "agent-online.json"), { force: true });
  ok("派活失败会写进对话流（用户看得见，不是只在终端飘一行）",
    reply.includes("派活失败"), reply.slice(0, 160) || `stderr=${stderr.slice(0, 160)}`);

  // 分发进程被 SIGKILL 时来不及转发信号：watch 必须自己发现并退出，
  // 不能留下一个一直刷心跳的孤儿进程。
  {
    const orphanParent = spawn(process.execPath, [join(HERE, "oneomi.mjs"), "watch", "--agent", "minimax"], {
      env: { ...process.env, PATH: `${mockBin}:${process.env.PATH ?? ""}` },
      stdio: "ignore",
    });
    const onlineFile = join(HOME, "agent-online.json");
    const readWatcherPid = () => {
      try { return JSON.parse(readFileSync(onlineFile, "utf8")).pid; } catch { return null; }
    };
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let watcherPid = null;
    const upDeadline = Date.now() + 15_000;
    while (Date.now() < upDeadline && !(watcherPid = readWatcherPid())) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    orphanParent.kill("SIGKILL");
    const goneDeadline = Date.now() + 5_000;
    while (watcherPid && Date.now() < goneDeadline && alive(watcherPid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const exited = Boolean(watcherPid) && !alive(watcherPid);
    if (watcherPid && !exited) process.kill(watcherPid, "SIGKILL");
    ok("分发进程被 SIGKILL 后 watch 自行退出", exited && watcherPid !== orphanParent.pid, `watcherPid=${watcherPid}`);
    ok("自行退出时清掉在线标记", !existsSync(onlineFile));
  }

  // 另一条独立路径：CLI 真的不存在时必须在写心跳之前退出，
  // 否则 App 会显示“已接入”而每条消息都派不出去。
  const missing = spawn(process.execPath, [join(HERE, "oneomi.mjs"), "watch", "--agent", "minimax"], {
    env: { ...process.env, PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let missingErr = "";
  missing.stderr.on("data", (chunk) => { missingErr += String(chunk); });
  const exitCode = await new Promise((resolve) => {
    const timer = setTimeout(() => { missing.kill("SIGTERM"); resolve(null); }, 5_000);
    missing.on("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  ok("CLI 缺失时启动就明说，且在写心跳前退出",
    exitCode === 1 && missingErr.includes("没找到 mcode") && !existsSync(join(HOME, "agent-online.json")),
    `code=${exitCode} stderr=${missingErr.slice(0, 200)}`);
}

clearInterval(responder);
rmSync(HOME, { recursive: true, force: true });
finish({ exit: true });
