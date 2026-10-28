#!/usr/bin/env node
import { readFile } from "node:fs/promises";
// omia MCP server —— CLI 之上的一层薄壳。
//
// 装：claude mcp add omia -- node <这个文件的绝对路径>
// 之后新开的会话里就自带 see / open / tag 三个工具，不用谁去告诉 agent。
//
// 🔴 这里**不实现任何能力**，只做协议翻译。能力全在 CLI（omia.mjs + 各子命令），
//    因为 Hermes 这类 agent 未必支持 MCP 但都能跑 shell —— CLI 才是最大公约数。
//    工具清单直接取自 omia.mjs 的 COMMANDS，加子命令时这里一行都不用改。
//
// 协议：stdio + 换行分隔的 JSON-RPC 2.0（每条消息单行，不含内嵌换行）。
// 不用 @modelcontextprotocol/sdk —— 协议面只有 initialize/tools.list/tools.call
// 这几个方法，手写零依赖，将来随 Omia 分发时不用打包 node_modules。

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, LIMITS, describe } from "../omia.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_INFO = { name: "omia", version: "0.1.0" };
// 客户端请求哪个版本就回哪个（我们只做协议里最稳的那几个方法，各版本一致）；
// 客户端没说就用这个默认。
const FALLBACK_PROTOCOL = "2025-06-18";

/** 🔴 只写 stdout，且必须单行 —— 任何调试信息都得走 stderr，否则会污染协议流。 */
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
const log = (...a) => process.stderr.write(`[omia-mcp] ${a.join(" ")}\n`);

function toolList() {
  const d = describe();
  return Object.entries(d).map(([name, c]) => ({
    name,
    title: c.summary,
    // 把 usage / detail / 边界一起塞进 description —— agent 只看得到这一段，
    // 它得能据此判断「该不该用、怎么用、什么别指望」。
    description: [
      c.summary,
      c.detail,
      `命令行等价写法: ${c.usage}`,
      `做不了的: ${Object.entries(LIMITS).map(([k, v]) => `${k}(${v})`).join(" / ")}`,
    ].join("\n\n"),
    inputSchema: c.input,
  }));
}

/** 跑一个子命令，把 stdout/stderr/退出码收回来。 */
function runCommand(name, args) {
  const cmd = COMMANDS[name];
  const argv = [...(cmd.argv0 ? [cmd.argv0] : []), ...cmd.toArgv(args ?? {})];
  return new Promise((res) => {
    const p = spawn(process.execPath, [resolve(join(HERE, ".."), cmd.script), ...argv],
      { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (err += b));
    p.on("error", (e) => res({ code: 1, out: "", err: e.message }));
    p.on("close", (code) => res({ code: code ?? 1, out, err }));
  });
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
        "omia 让你看见并操作 Omia 里的文件。\n" +
        "🔴 先用不带 png 的 see 拿文字（便宜）；只有要判断「排版崩没崩、图压扁没有」时才开 png（一张图上千 token）。\n" +
        "🔴 读 see 的输出先看 kind：paged→pages[] · image→image{} · tree→tree{}。\n" +
        "🔴 docx 按浏览器实测版心分页，字体替换可能使分页不同于 Word。新增原生格式先 ui snapshot 查看结构，--png 读实际视图。\n" +
        "干完活可以用 open 直接把文件弹给用户看，别只报路径。",
    };
  }

  if (method === "tools/list") return { tools: toolList() };

  if (method === "tools/call") {
    const name = params?.name;
    if (!COMMANDS[name]) {
      return { content: [{ type: "text", text: `没有名为 ${name} 的工具` }], isError: true };
    }
    const { code, out, err } = await runCommand(name, params?.arguments);
    // 失败时把 stderr 交回去 —— 那里面写着「为什么做不了」，比一句失败有用
    const content = [{ type: "text", text: (code === 0 ? out : err || out).trim() || "(无输出)" }];
    if (code === 0 && params?.arguments?.png) {
      try { for (const path of JSON.parse(out).png?.slice(0, 3) || []) {
        const bytes = await readFile(path); if (bytes.length <= 4 * 1024 * 1024) content.push({type: "image", mimeType: "image/png", data: bytes.toString("base64")});
      } } catch { /* Text result still contains the local artifact paths. */ }
    }
    return {
      content,
      isError: code !== 0,
    };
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
  try { msg = JSON.parse(s); } catch { return log("收到非 JSON，忽略"); }

  // 通知（没有 id）不需要回响应
  if (msg.id === undefined || msg.id === null) return;

  try {
    send({ jsonrpc: "2.0", id: msg.id, result: await handle(msg) });
  } catch (e) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: e.rpcCode ?? -32603, message: e.message } });
  }
});

log(`已就绪，工具: ${Object.keys(COMMANDS).join(", ")}`);
