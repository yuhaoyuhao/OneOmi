// 应用内连接（2.0 E1）的本机偏好与启动时自动连接。
//
// 偏好只存在本机 localStorage：选了哪个 Agent、启动 OneOmi 时是否自动连接。
// 读写失败（隐私模式、存储被禁）时按默认值处理，不影响手动连接。

import { readGuardAck } from "./agentGuards";
import { AGENT_NAMES, type AgentName } from "./agentNames";
import type { AgentHostStatus } from "./api";

export const AGENT_CHOICE_KEY = "oneomi.agent-choice";
export const AUTO_CONNECT_KEY = "oneomi.agent-autoconnect";

export function readAgentChoice(): AgentName {
  try {
    const saved = localStorage.getItem(AGENT_CHOICE_KEY);
    if (saved && (AGENT_NAMES as readonly string[]).includes(saved)) return saved as AgentName;
  } catch { /* 只是本机偏好 */ }
  return "codex";
}

export function writeAgentChoice(agent: AgentName): void {
  try { localStorage.setItem(AGENT_CHOICE_KEY, agent); } catch { /* 只是本机偏好 */ }
}

export function readAutoConnect(): boolean {
  try { return localStorage.getItem(AUTO_CONNECT_KEY) === "1"; } catch { return false; }
}

export function writeAutoConnect(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(AUTO_CONNECT_KEY, "1");
    else localStorage.removeItem(AUTO_CONNECT_KEY);
  } catch { /* 只是本机偏好 */ }
}

interface HostApi {
  agentHostStatus: () => Promise<AgentHostStatus>;
  agentHostStart: (agent: AgentName, acknowledgedPromptOnly: boolean) => Promise<AgentHostStatus>;
}

/**
 * 启动时按偏好自动连接。已有 Agent 在线（包括终端方式）或 App 已经在管理 watch 时不做事。
 * 失败不抛出：用户仍可以在接入向导里手动连接，并在日志里看原因。
 */
export async function autoConnectAgent(host: HostApi): Promise<"disabled" | "skipped" | "needs-ack" | "started" | "failed"> {
  if (!readAutoConnect()) return "disabled";
  const agent = readAgentChoice();
  // 2.0 E5：只受提示词约束的 agent 没有确认过就不自动连接，等用户在接入向导里确认。
  if (!readGuardAck(agent)) return "needs-ack";
  try {
    const current = await host.agentHostStatus();
    if (current.online || current.hosted) return "skipped";
    await host.agentHostStart(agent, true);
    return "started";
  } catch {
    return "failed";
  }
}

/** 日志行前的时间：本地时区的时:分:秒。 */
export function logTime(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
