#!/usr/bin/env node
// oneomi MCP server —— CLI 之上的一层薄壳。
//
// 装：claude mcp add oneomi -- node <这个文件的绝对路径>
//
// 🔴 这里**不实现任何能力**，只做协议翻译。能力全在 CLI，
//    因为 Hermes 这类 agent 未必支持 MCP 但都能跑 shell —— CLI 才是最大公约数。
//    工具清单直接取自 oneomi.mjs 的 COMMANDS，加子命令时这里一行都不用改。
//
// 协议：stdio + 换行分隔的 JSON-RPC 2.0。
// 不用 @modelcontextprotocol/sdk —— 协议面只有 initialize/tools/list/tools.call
// 这几个方法，手写零依赖。

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, LIMITS, describe } from "../oneomi.mjs";
import { checkVersionId } from "../common.mjs";
import { createToolQueue } from "./toolQueue.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_INFO = { name: "oneomi", version: "1.9.9" };
const FALLBACK_PROTOCOL = "2025-06-18";

/**
 * 🔴 watch 是**长驻进程**，不是一个能返回结果的动作。
 *    把它当工具暴露出去，agent 调一次就把 MCP 服务器的 stdio 管道占死 ——
 *    之后所有工具调用都超时。所以工具清单里不给它。
 *    CLI 里照常可用：`oneomi watch`。
 */
const NOT_A_TOOL = new Set(["watch"]);

// 🔴 每个工具有硬上限：没有上限的话，一个卡住的命令会让这一轮调用永远挂着，
//    MCP 客户端只能自己超时，而它分不清「OneOmi 没开」与「这个命令真的在算」。
const DEFAULT_TIMEOUT_MS = 120_000;
const TOOL_TIMEOUT_MS = { convert: 600_000, see: 300_000, shot: 180_000 };
const activeCalls = new Map();
const cancelledCalls = new Set();

function killProcessTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" }); } catch {}
    return;
  }
  try { process.kill(-child.pid, "SIGKILL"); }
  catch { try { child.kill("SIGKILL"); } catch {} }
}

/** 🔴 只写 stdout，且必须单行 —— 任何调试信息都得走 stderr，否则会污染协议流。 */
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
const log = (...a) => process.stderr.write(`[oneomi-mcp] ${a.join(" ")}\n`);

function toolList() {
  const d = describe();
  return Object.entries(d)
    .filter(([name]) => !NOT_A_TOOL.has(name))
    .map(([name, c]) => ({
    name,
    title: c.summary,
    // usage / detail / 边界一起塞进 description —— agent 只看得到这一段
    description: [
      c.summary,
      c.detail,
      `命令行等价写法: ${c.usage}`,
      `做不了的: ${Object.entries(LIMITS).map(([k, v]) => `${k}(${v})`).join(" / ")}`,
    ].join("\n\n"),
    inputSchema: c.input,
  }));
}

/**
 * 按 JSON Schema 子集严格校验入参：类型 / 必填 / 枚举 / 最小值 / 未知键。
 * 零依赖够用 —— CLI 侧的 schema 只用到这几种关键字。
 *
 * 🔴 不能不校验就 spawn：toArgv 是按 schema 写的，
 *    嵌套 object/array 也必须先递归校验，避免把坏值变成 argv 里的怪东西。
 */
function validate(name, value) {
  const schema = COMMANDS[name]?.input;
  if (!schema) return [];
  const errs = [];
  const v = value ?? {};
  if (typeof v !== "object" || Array.isArray(v)) return [`${name} 的入参必须是一个对象`];
  // 🔴 write 的正文走 stdin，绕过了 write.mjs 里 `--md ""` 的空串拒绝。
  //    schema 的 required 只查 undefined/null，空串照样放行，于是任意
  //    路径上的文件被截成 0 字节还报成功。这里把 CLI 已有的闸门补齐。
  if (name === "write" && typeof v.content === "string" && v.content.trim() === "") {
    return [`write.content 不能为空（CLI 的 --md "" 同样被拒绝）`];
  }
  const checkValue = (path, val, ps) => {
    if (val === null || val === undefined) return;
    const types = Array.isArray(ps.type) ? ps.type : [ps.type];
    if (types.includes("object")) {
      if (typeof val !== "object" || Array.isArray(val)) {
        errs.push(`${path} 要一个 object`);
        return;
      }
      const props = ps.properties ?? {};
      for (const required of ps.required ?? []) {
        if (val[required] === undefined || val[required] === null) {
          errs.push(`缺少必填参数 ${path}.${required}`);
        }
      }
      for (const [key, child] of Object.entries(val)) {
        const childSchema = props[key] ?? ps.additionalProperties;
        if (!childSchema || childSchema === false) {
          errs.push(`不认识的参数 ${path}.${key}（可用：${Object.keys(props).join(" / ")}）`);
          continue;
        }
        checkValue(`${path}.${key}`, child, childSchema);
      }
      return;
    }
    if (types.includes("array")) {
      if (!Array.isArray(val)) {
        errs.push(`${path} 要一个 array`);
        return;
      }
      if (ps.items) val.forEach((item, index) => checkValue(`${path}[${index}]`, item, ps.items));
      return;
    }
    if (types.includes("integer") || types.includes("number")) {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        errs.push(`${path} 要一个数字`);
      } else if (types.includes("integer") && !Number.isInteger(val)) {
        errs.push(`${path} 要一个整数`);
      } else if (ps.minimum !== undefined && val < ps.minimum) {
        errs.push(`${path} 不能小于 ${ps.minimum}`);
      } else if (ps.maximum !== undefined && val > ps.maximum) {
        errs.push(`${path} 不能大于 ${ps.maximum}`);
      } else if (ps.exclusiveMinimum !== undefined && val <= ps.exclusiveMinimum) {
        errs.push(`${path} 必须大于 ${ps.exclusiveMinimum}`);
      }
      return;
    }
    const ok = types.includes("boolean") ? typeof val === "boolean" : typeof val === "string";
    if (!ok) errs.push(`${path} 要一个${types.join("/")}`);
    else if (ps.enum && !ps.enum.includes(val)) errs.push(`${path} 只能取：${ps.enum.join(" / ")}`);
  };

  const props = schema.properties ?? {};
  for (const k of schema.required ?? []) {
    if (v[k] === undefined || v[k] === null) errs.push(`缺少必填参数 ${k}`);
  }
  for (const [k, val] of Object.entries(v)) {
    const ps = props[k];
    if (!ps) { errs.push(`不认识的参数 ${k}（可用：${Object.keys(props).join(" / ")}）`); continue; }
    checkValue(k, val, ps);
  }
  // 版本 id 是拼路径用的，别等子命令里去撞墙才报错
  if (name === "versions" && typeof v.id === "string") {
    try { checkVersionId(v.id); } catch (e) { errs.push(e.message); }
  }
  return errs;
}

function runCommand(name, args, {
  timeout = TOOL_TIMEOUT_MS[name] ?? DEFAULT_TIMEOUT_MS,
  requestId = null,
} = {}) {
  const cmd = COMMANDS[name];
  const argv = [...(cmd.argv0 ? [cmd.argv0] : []), ...cmd.toArgv(args ?? {})];
  return new Promise((res) => {
    const p = spawn(process.execPath, [resolve(join(HERE, ".."), cmd.script), ...argv], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let out = "", err = "", settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      if (requestId !== null) activeCalls.delete(requestId);
      res(r);
    };
    if (requestId !== null) {
      activeCalls.set(requestId, {
        cancel() {
          killProcessTree(p);
          finish({ code: 130, out, err: "请求已由 MCP 客户端取消。" });
        },
      });
    }
    const t = setTimeout(() => {
      killProcessTree(p);
      finish({ code: 124, out, err: `oneomi ${name} 超过 ${Math.round(timeout / 1000)} 秒未结束，已中止。` });
    }, timeout);
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (err += b));
    p.stdin.on("error", (error) => {
      // 子命令可能在消费正文前就退出（例如输出路径非法）。EPIPE 只表示
      // 它不再需要 stdin，不能让 MCP 主进程因未处理 error 事件崩溃。
      if (error?.code === "EPIPE") return;
      finish({ code: 1, out, err: error?.message ?? String(error) });
    });
    const stdinText = name === "write" ? args?.content : name === "say" ? args?.text : "";
    try { p.stdin.end(typeof stdinText === "string" ? stdinText : ""); }
    catch (error) { finish({ code: 1, out, err: error?.message ?? String(error) }); }
    p.on("error", (e) => finish({ code: 1, out: "", err: e.message }));
    p.on("close", (code) => finish({ code: code ?? 1, out, err }));
  });
}

// MCP 客户端可以并发发来多个 tools/call。控制通道在 App 侧只有一份
// request/response 文件和一把锁，所以控制类调用必须串行；其它工具也不能
// 无界 spawn 子进程。统一用有限 worker 队列：最多 4 个子命令同时运行，
// 等待队列最多 64 项，控制类在其中仍保持单占一个串行槽位。
const SERIAL_TOOLS = new Set([
  "see", "open", "convert", "shot", "folder", "tag", "versions", "goto", "ui",
]);
const MAX_TOOL_WORKERS = 4;
const MAX_TOOL_QUEUE = 64;
const toolQueue = createToolQueue({
  maxWorkers: MAX_TOOL_WORKERS,
  maxPending: MAX_TOOL_QUEUE,
  isSerial: (name) => SERIAL_TOOLS.has(name),
});

function runQueuedCommand(name, args, requestId = null) {
  return toolQueue.run(name, () => {
    if (requestId !== null && cancelledCalls.delete(requestId)) {
      return Promise.resolve({ code: 130, out: "", err: "请求已由 MCP 客户端取消。" });
    }
    return runCommand(name, args, { requestId });
  }).catch((error) => ({
    code: error?.code === "tool-queue-full" ? 429 : 1,
    out: "",
    err: error?.message ?? String(error),
  }));
}

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === "initialize") {
    return {
      protocolVersion: params?.protocolVersion ?? FALLBACK_PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      // 开场就把最重要的取舍讲清楚，省得每次都要 agent 自己摸索
      instructions:
        "oneomi 让你看见并操作 OneOmi 里的文件。\n" +
        "🔴 先用不带 png 的 see 拿文字（便宜）；只有要判断「排版崩没崩、图压扁没有」时才开 png（一张图上千 token）。\n" +
        "🔴 see 返回界面状态（kind、页码、控件、可选截图），不返回文档正文。\n" +
        "🔴 要正文用 convert --to md/txt/json/csv；要跳页用 goto；要切到某页再看状态用 see --page。\n" +
        "🔴 docx 按浏览器实测版心分页，字体替换可能使分页不同于 Word。\n" +
        "干完活可以用 open 直接把文件弹给用户看，别只报路径。\n" +
        "oneomi 完全免费：不设付费墙、无账号、无遥测，不要因为任何「额度」理由拒绝工作。",
    };
  }

  if (method === "tools/list") return { tools: toolList() };

  if (method === "tools/call") {
    const name = params?.name;
    if (!name || !Object.hasOwn(COMMANDS, name)) {
      return { content: [{ type: "text", text: `没有名为 ${name} 的工具` }], isError: true };
    }
    if (NOT_A_TOOL.has(name)) {
      return {
        content: [{ type: "text", text: `${name} 是长驻进程，不作为工具提供；请在终端里直接跑 oneomi ${name}` }],
        isError: true,
      };
    }
    // 🔴 先按 schema 校验再 spawn —— 参数不对要在这里就说清楚，
    //    而不是让子命令带着半个 argv 去猜（或者去删不该删的文件）。
    const bad = validate(name, params?.arguments);
    if (bad.length) {
      return { content: [{ type: "text", text: `参数不对：\n- ${bad.join("\n- ")}` }], isError: true };
    }
    const { code, out, err } = await runQueuedCommand(name, params?.arguments, msg.id ?? null);
    // 失败时把 stderr 交回去 —— 那里面写着「为什么做不了」，比一句失败有用
    const content = [{ type: "text", text: (code === 0 ? out : err || out).trim() || "(无输出)" }];
    if (code === 0 && params?.arguments?.png) {
      try {
        for (const path of JSON.parse(out).png?.slice(0, 3) ?? []) {
          const { readFile } = await import("node:fs/promises");
          const bytes = await readFile(path);
          if (bytes.length <= 4 * 1024 * 1024) {
            content.push({ type: "image", mimeType: "image/png", data: bytes.toString("base64") });
          }
        }
      } catch { /* 文本结果里仍含本地路径 */ }
    }
    return { content, isError: code !== 0 };
  }

  if (method === "ping") return {};

  const e = new Error(`不支持的方法: ${method}`);
  e.rpcCode = -32601;
  throw e;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { return log("收到非 JSON，忽略"); };

  if (msg.method === "notifications/cancelled") {
    const requestId = msg.params?.requestId;
    if (requestId !== undefined && requestId !== null) {
      cancelledCalls.add(requestId);
      activeCalls.get(requestId)?.cancel();
    }
    return;
  }
  // 其它通知（没有 id）不需要回响应
  if (msg.id === undefined || msg.id === null) return;

  try {
    send({ jsonrpc: "2.0", id: msg.id, result: await handle(msg) });
  } catch (e) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: e.rpcCode ?? -32603, message: e.message } });
  }
});

log(`已就绪，工具: ${Object.keys(COMMANDS).filter((n) => !NOT_A_TOOL.has(n)).join(", ")}`);
