#!/usr/bin/env node
// omia open —— 让 agent 干完活直接把文件弹到 Jane 面前，而不是甩一句「文件在 XX 路径」。
//
//   node tools/omia-see/open.mjs <file>              # 弹到前台
//   node tools/omia-see/open.mjs <file> --background  # 后台打开，不抢焦点
//
// 打开后用 omia goto 跳页，omia ui snapshot 查看当前窗口。

import { spawn } from "node:child_process";
import { existsSync, statSync, mkdirSync, writeFileSync, renameSync, readFileSync, unlinkSync } from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

/** 请求 Omia 刷新的通道。与 src/lib/folderOps.ts 的 OPEN_REQUEST_FILE 对应。 */
const OMIA_DIR = process.env.OMIA_HOME ?? join(homedir(), ".omia");
const OPEN_REQUEST = join(OMIA_DIR, "open-request.json");
export const OPEN_PROTOCOL_VERSION = 1;

function protocolFileName(kind, requestId) {
  if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) {
    throw new Error("invalid open requestId");
  }
  return `open-${kind}-${requestId}.json`;
}

export const openRequestPath = (requestId) => join(OMIA_DIR, protocolFileName("request", requestId));
export const openResultPath = (requestId) => join(OMIA_DIR, protocolFileName("result", requestId));

export function createOpenRequest(path, { requestId = randomUUID(), now = new Date() } = {}) {
  if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) {
    throw new Error("invalid open requestId");
  }
  return {
    version: OPEN_PROTOCOL_VERSION,
    requestId,
    path,
    at: now.toISOString(),
  };
}

export function parseOpenResult(raw, expected) {
  if (!raw) return null;
  let result;
  try { result = JSON.parse(raw); } catch { return null; }
  const requestId = typeof expected === "string" ? expected : expected?.requestId;
  if (result?.version !== OPEN_PROTOCOL_VERSION || result.requestId !== requestId) return null;
  if (!['applied', 'conflict', 'failed'].includes(result.status)) return null;
  if (typeof result.path !== "string" || !result.path || !Number.isFinite(Date.parse(result.requestAt))) return null;
  if (!Number.isFinite(Date.parse(result.completedAt)) || Date.parse(result.completedAt) < Date.parse(result.requestAt)) return null;
  if (typeof expected !== "string" && (result.path !== expected.path || result.requestAt !== expected.at)) return null;
  if (result.status === "applied"
    && (!result.documentId || !Number.isInteger(result.generation) || result.generation < 1 || !result.fingerprint)) return null;
  if (result.status !== "applied"
    && (typeof result.code !== "string" || !result.code || typeof result.reason !== "string" || !result.reason)) return null;
  return result;
}

export async function waitForOpenResult({
  request,
  requestId = request?.requestId,
  timeoutMs = 20_000,
  pollMs = 150,
  readResult = () => {
    try { return readFileSync(openResultPath(requestId), "utf8"); } catch { return ""; }
  },
  sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
  now = () => Date.now(),
} = {}) {
  const startedAt = now();
  while (true) {
    const result = parseOpenResult(readResult(), request ?? requestId);
    if (result) return result;
    const elapsed = now() - startedAt;
    if (elapsed >= timeoutMs) return null;
    const delay = Math.min(pollMs, timeoutMs - elapsed);
    await sleep(delay);
  }
}

/** Omia 的 bundle id。用 id 而不是路径 —— 不依赖装在哪。 */
export const OMIA_BUNDLE_ID = "com.jane.xiaoeromon";

/**
 * 构造 `open` 的参数。**单独抽出来是为了能测** —— 真去弹窗会抢用户焦点，
 * 不适合放进日常测试。
 */
/**
 * 拉起 Omia 的命令。**分平台**：
 *   macOS  `open -b <bundleid> [-g] <file>`
 *   Windows `cmd /c start "" <file>` —— 用默认程序打开
 *
 * 🔴 Windows 上没法像 macOS 那样按 bundle id 精确点名 Omia，只能交给系统默认。
 *    但这不要紧：真正让 Omia 刷新的是 open-request.json 那条通道（跨平台），
 *    这个命令只在 **Omia 根本没开着** 时才派上用场。
 */
export function buildOpenCmd(file, { background = false, platform = process.platform, appPath = null } = {}) {
  if (platform === "win32") {
    // start 的第一个引号参数是窗口标题，不能省，否则带空格的路径会被当成标题
    return { cmd: "cmd", args: ["/c", "start", "", file] };
  }
  const args = appPath ? ["-a", appPath] : ["-b", OMIA_BUNDLE_ID];
  if (background) args.push("-g");   // 打开但不激活，不抢焦点
  args.push(file);
  return { cmd: "open", args };
}

/** 老名字留着，现有测试和调用点不用改。 */
export function buildOpenArgs(file, opts = {}) {
  return buildOpenCmd(file, opts).args;
}

export function validate(file) {
  const abs = resolve(file);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    const e = new Error(`找不到文件: ${abs}`);
    e.code = 1;
    throw e;
  }
  return abs;
}

async function main() {
  const argv = process.argv.slice(2);
  const background = argv.includes("--background") || argv.includes("-g");
  let file;
  let requestId;
  let timeoutMs = 20_000;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--background" || arg === "-g") continue;
    if (arg === "--request-id") { requestId = argv[++index]; continue; }
    if (arg.startsWith("--request-id=")) { requestId = arg.slice("--request-id=".length); continue; }
    if (arg === "--timeout-ms") { timeoutMs = Number(argv[++index]); continue; }
    if (arg.startsWith("--timeout-ms=")) { timeoutMs = Number(arg.slice("--timeout-ms=".length)); continue; }
    if (!arg.startsWith("-") && file == null) file = arg;
  }
  if (!file) {
    const e = new Error("用法: omia open <file> [--background] [--timeout-ms N]");
    e.code = 1;
    throw e;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 120_000) {
    throw Object.assign(new Error("--timeout-ms 必须是 0–120000"), { code: 1 });
  }

  const abs = validate(file);
  const ownBundle = fileURLToPath(import.meta.url).match(/^(.*\.app)\/Contents\/Resources\//)?.[1];
  const preferredApp = ownBundle || "/Applications/Xiaoer Omia.app";
  const appPath = process.platform === "darwin" && existsSync(preferredApp) ? preferredApp : null;
  const { cmd: openCmd, args } = buildOpenCmd(abs, { background, appPath });
  // A completed requestId is immutable. An explicit retry returns that exact terminal outcome;
  // reusing the same id for another path is a protocol collision, never a fresh open.
  if (requestId) {
    let prior = null;
    try { prior = parseOpenResult(readFileSync(openResultPath(requestId), "utf8"), requestId); } catch { /* absent */ }
    if (prior) {
      if (prior.path !== abs) throw Object.assign(new Error("requestId 已被另一个路径占用"), { code: 1 });
      process.stdout.write(JSON.stringify({ ...prior, app: OMIA_BUNDLE_ID, background }, null, 2) + "\n");
      if (prior.status === "conflict") process.exitCode = 2;
      else if (prior.status === "failed") process.exitCode = 1;
      return;
    }
  }
  let request = createOpenRequest(abs, requestId ? { requestId } : undefined);

  // ① 先写请求文件：Omia 每 1.5 秒读一次，看到就自己刷新。
  // 🔴 这条路是为沙箱里的 agent 准备的 —— Codex 默认不许启动外部 app，
  //    实测它改完文件却刷不出来，用户看着还是旧内容。写文件谁都做得到。
  let viaFile = false;
  try {
    mkdirSync(OMIA_DIR, { recursive: true });
    const requestPath = openRequestPath(request.requestId);
    let body;
    if (existsSync(requestPath)) {
      let existing;
      try { existing = JSON.parse(readFileSync(requestPath, "utf8")); } catch {
        throw Object.assign(new Error("requestId 对应的请求文件已损坏"), { code: 1, protocol: true });
      }
      if (existing.version !== OPEN_PROTOCOL_VERSION || existing.requestId !== request.requestId
        || existing.path !== request.path || !Number.isFinite(Date.parse(existing.at))) {
        throw Object.assign(new Error("requestId 已被另一个请求占用"), { code: 1, protocol: true });
      }
      request = existing;
      body = JSON.stringify(request, null, 2);
    } else {
      body = JSON.stringify(request, null, 2);
      const temporaryPath = `${requestPath}.${process.pid}.tmp`;
      try {
        writeFileSync(temporaryPath, body, { flag: "wx" });
        renameSync(temporaryPath, requestPath);
      } catch (error) {
        try { unlinkSync(temporaryPath); } catch { /* absent */ }
        throw error;
      }
    }
    // Backward-compatible singleton: old Omia ignores the extra fields and still opens the file.
    // New Omia deduplicates this body with the requestId-specific file.
    writeFileSync(OPEN_REQUEST, body);
    viaFile = true;
  } catch (error) {
    if (error?.protocol) throw error;
    /* 写不了就只能靠下面的 open 命令 */
  }

  // ② 再试 `open`：Omia 没开着时它能把 app 拉起来，这是文件通道做不到的。
  //    但沙箱里这一步常被拒——只要 ① 成了就不算失败。
  const spawned = process.env.OMIA_NO_LAUNCH === "1" ? false : await new Promise((res) => {
    const p = spawn(openCmd, args, { stdio: "ignore" });
    p.on("error", () => res(false));
    p.on("exit", (code) => res(code === 0));
  });

  if (!spawned && !viaFile) {
    throw Object.assign(new Error("既写不了请求文件，也起不动 open（Omia 装了吗？）"), { code: 1 });
  }

  const terminal = await waitForOpenResult({ request, timeoutMs });
  const output = terminal ?? {
    version: OPEN_PROTOCOL_VERSION,
    requestId: request.requestId,
    path: abs,
    status: "timeout",
    code: "ack-timeout",
    reason: `Omia did not return a terminal acknowledgement within ${timeoutMs}ms`,
    retryable: true,
  };
  process.stdout.write(JSON.stringify({ ...output, app: OMIA_BUNDLE_ID, background }, null, 2) + "\n");
  if (output.status === "conflict") process.exitCode = 2;
  else if (output.status === "timeout") process.exitCode = 3;
  else if (output.status === "failed") process.exitCode = 1;
}

// 只在直接执行时跑 main，被 import 时不跑（测试要 import buildOpenArgs）
if (process.argv[1] && process.argv[1].endsWith("open.mjs")) {
  main().catch((e) => {
    process.stderr.write(`omia open: ${e.message}\n`);
    process.exit(typeof e.code === "number" ? e.code : 1);
  });
}
