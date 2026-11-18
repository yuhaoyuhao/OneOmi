// Agent 接入向导与应用内连接（2.0 E1）：真实挂载组件，API 边界换成内存 stub。
//
// 不启动 watch，不碰 ~/.oneomi。Rust 侧的进程启动、日志和停止由
// src-tauri/src/agent_host.rs 的单元测试覆盖。

import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

const dom = installDom({ globals: ["Element", "Event", "MouseEvent", "localStorage", "HTMLDetailsElement"] });
dom.window.HTMLElement.prototype.attachEvent = () => {};
dom.window.HTMLElement.prototype.detachEvent = () => {};
const { createRoot } = await import("react-dom/client");

const pure = (path, resolve = () => undefined) => loadTs(path, {}, { compilerOptions: { isolatedModules: true }, resolve });
const agentNames = pure("src/lib/agentNames.ts");
const connection = pure("src/lib/agentConnection.ts", (specifier) => (specifier === "./agentNames" ? agentNames : specifier === "./api" ? {} : undefined));

const boundary = {};
const { AgentSetupWizard } = loadTs("src/components/AgentSetupWizard.tsx", {
  "../lib/api": { api: boundary },
  "../lib/agentNames": agentNames,
  "../lib/agentConnection": connection,
  "../lib/useFocusTrap": { useFocusTrap: () => {} },
}, { compilerOptions: { isolatedModules: true } });

const { ok, finish } = createChecks();
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (ms = 0) => { await act(async () => { await wait(ms); }); };

const setup = (overrides = {}) => ({
  agentName: "codex", nodeAvailable: true, nodeVersion: "v22.1.0", nodeSupported: true, cliAvailable: true,
  cliPath: "/app/cli/oneomi.mjs", command: "node /app/cli/oneomi.mjs watch --agent codex", online: false, info: null,
  codexCliAvailable: true, agentCliAvailable: true, ...overrides,
});
const idle = () => ({ hosted: null, lastExit: null, log: [], online: false, info: null });

function stub({ host = idle(), setupOverrides = {}, start, stop } = {}) {
  const state = { host, starts: [], stops: 0 };
  Object.assign(boundary, {
    agentSetupStatus: async (agent) => setup({ agentName: agent, ...setupOverrides }),
    agentStatus: async () => ({ online: state.host.online, info: null }),
    agentHostStatus: async () => structuredClone(state.host),
    agentHostStart: start ?? (async (agent) => {
      state.starts.push(agent);
      state.host = { ...idle(), hosted: { agent, pid: 42, startedAt: "2026-11-18T00:00:00.000Z" }, log: [{ at: "2026-11-18T00:00:00.000Z", stream: "app", text: `正在启动 ${agent} 的 watch …` }] };
      return structuredClone(state.host);
    }),
    agentHostStop: stop ?? (async () => {
      state.stops += 1;
      state.host = { ...idle(), lastExit: { agent: "codex", code: 0, at: "2026-11-18T00:00:05.000Z", requested: true }, log: [{ at: "2026-11-18T00:00:05.000Z", stream: "app", text: "已断开。" }] };
      return structuredClone(state.host);
    }),
  });
  return state;
}

async function mount(props = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(AgentSetupWizard, { onClose: () => {}, ...props })); await wait(10); });
  return { root, container };
}
async function unmount(view) {
  await act(async () => { view.root.unmount(); });
  view.container.remove();
}
const buttonByText = (container, text) => [...container.querySelectorAll("button")].find((button) => button.textContent.includes(text));
const connectionText = (container) => container.querySelector("[data-testid='agent-connection']")?.textContent ?? "";

console.log("\nAgent 接入向导 · 应用内连接\n");

// 1. 环境就绪：点「连接」由 App 启动 watch，收到心跳后可以断开。
{
  localStorage.clear();
  const state = stub();
  let connectedCalls = 0;
  const view = await mount({ onConnected: () => { connectedCalls += 1; } });
  const connect = buttonByText(view.container, "连接 Codex");
  ok("环境就绪时「连接」可用", Boolean(connect) && !connect.disabled, view.container.textContent.slice(0, 200));
  await act(async () => { connect.click(); await wait(10); });
  ok("点「连接」启动所选 Agent 的 watch", JSON.stringify(state.starts) === JSON.stringify(["codex"]));
  ok("启动后等待心跳", connectionText(view.container).includes("正在等待第一次心跳"));
  ok("启动后显示「断开」", Boolean(buttonByText(view.container, "断开")));
  ok("运行中不能换别的 Agent", [...view.container.querySelectorAll("[role='radio']")].filter((button) => button.disabled).length === 3);
  state.host = { ...state.host, online: true, log: [...state.host.log, { at: "2026-11-18T00:00:01.000Z", stream: "err", text: "[oneomi] codex 已接入" }] };
  await settle(1_100);
  ok("收到心跳后显示由 OneOmi 运行", connectionText(view.container).includes("由 OneOmi 运行 Codex"));
  ok("连接成功通知宿主", connectedCalls >= 1);
  const summary = view.container.querySelector(".agent-setup-log summary");
  ok("日志写出行数", summary?.textContent.includes("2 行"), summary?.textContent);
  ok("日志包含 watch 的输出", view.container.querySelector(".agent-setup-log pre")?.textContent.includes("codex 已接入"));
  await act(async () => { buttonByText(view.container, "断开").click(); await wait(10); });
  ok("点「断开」停止 watch", state.stops === 1);
  ok("断开后可以重新连接", Boolean(buttonByText(view.container, "连接 Codex")));
  await unmount(view);
}

// 2. 终端方式已在线：不接管，也不提供断开。
{
  stub({ host: { ...idle(), online: true } });
  const view = await mount();
  const button = buttonByText(view.container, "已通过终端连接");
  ok("终端方式在线时按钮不可用", Boolean(button?.disabled));
  ok("终端方式在线时不显示「断开」", !buttonByText(view.container, "断开"));
  ok("说明在终端里断开", connectionText(view.container).includes("Ctrl+C"));
  ok("终端命令仍然保留", view.container.querySelector(".agent-setup-terminal code")?.textContent.includes("watch --agent codex"));
  await unmount(view);
}

// 3. watch 自己退出（例如没装 CLI）：写出退出码，自动展开日志。
{
  stub({ host: { ...idle(), lastExit: { agent: "codex", code: 1, at: "2026-11-18T00:00:02.000Z", requested: false }, log: [{ at: "2026-11-18T00:00:02.000Z", stream: "err", text: "[oneomi] ⚠️ 没找到 codex" }] } });
  const view = await mount();
  await settle(10);
  ok("异常退出写出退出码", connectionText(view.container).includes("退出码 1"));
  ok("异常退出时日志自动展开", view.container.querySelector(".agent-setup-log")?.open === true);
  ok("日志写出原因", view.container.querySelector(".agent-setup-log pre")?.textContent.includes("没找到 codex"));
  await unmount(view);
}

// 4. 启动失败：报错可见，不显示「断开」。
{
  stub({ start: async () => { throw new Error("没有找到 Node.js。请安装 Node.js 20 或更新版本后再连接。"); } });
  const view = await mount();
  await act(async () => { buttonByText(view.container, "连接 Codex").click(); await wait(10); });
  ok("启动失败显示原因", view.container.querySelector("[role='alert']")?.textContent.includes("连接失败：没有找到 Node.js"));
  ok("启动失败后不显示「断开」", !buttonByText(view.container, "断开"));
  await unmount(view);
}

// 5. 缺少 Agent CLI：不能连接，终端方式仍可用。
{
  stub({ setupOverrides: { agentCliAvailable: false } });
  const view = await mount();
  ok("缺少 Agent CLI 时「连接」不可用", Boolean(buttonByText(view.container, "连接 Codex")?.disabled));
  await unmount(view);
}

// 6. 自动连接偏好。
{
  localStorage.clear();
  stub();
  const view = await mount();
  const checkbox = view.container.querySelector(".agent-setup-auto input");
  await act(async () => { checkbox.click(); await wait(); });
  ok("勾选后记住自动连接", localStorage.getItem(connection.AUTO_CONNECT_KEY) === "1");
  await act(async () => { checkbox.click(); await wait(); });
  ok("取消后清除自动连接", localStorage.getItem(connection.AUTO_CONNECT_KEY) === null);
  await unmount(view);

  const calls = [];
  const fakeHost = (status) => ({
    agentHostStatus: async () => status,
    agentHostStart: async (agent) => { calls.push(agent); return status; },
  });
  ok("没勾选时不自动连接", await connection.autoConnectAgent(fakeHost(idle())) === "disabled" && calls.length === 0);
  connection.writeAutoConnect(true);
  connection.writeAgentChoice("claude");
  ok("已有 Agent 在线时跳过", await connection.autoConnectAgent(fakeHost({ ...idle(), online: true })) === "skipped" && calls.length === 0);
  ok("勾选后启动所选 Agent", await connection.autoConnectAgent(fakeHost(idle())) === "started" && calls[0] === "claude");
  const failing = { agentHostStatus: async () => idle(), agentHostStart: async () => { throw new Error("x"); } };
  ok("自动连接失败不抛出", await connection.autoConnectAgent(failing) === "failed");
  localStorage.setItem(connection.AGENT_CHOICE_KEY, "unknown");
  ok("不认识的 Agent 偏好退回 codex", connection.readAgentChoice() === "codex");
  ok("日志时间格式为时:分:秒", /^\d{2}:\d{2}:\d{2}$/.test(connection.logTime("2026-11-18T01:02:03.000Z")) && connection.logTime("坏时间") === "");
  localStorage.clear();
}

finish({ exit: true });
