// 2.0 E5 统一权限闸：每个 agent 的两条红线（删除文件、往外发数据）由什么来守。
//
// 依据是 cli/chat.mjs 里各 agent 的启动参数，改了那边必须同步这里：
// - codex：系统沙箱（--sandbox workspace-write，沙箱里关掉联网），只能写审阅副本与 OneOmi 数据目录。
// - claude：--disallowed-tools 禁掉删除与联网命令，文件工具不能改原目录。命令黑名单不全，Bash 仍能写原目录。
// - minimax（--permission full）、hermes（--yolo）：进程层面拦不住，红线只写在给模型的提示词里。

import type { AgentName } from "./agentNames";

export type GuardLevel = "sandbox" | "tool" | "prompt";

export interface AgentGuard {
  level: GuardLevel;
  /** 徽标上的短名。 */
  label: string;
  /** 一句话说明这两条红线怎么守。 */
  summary: string;
}

export const GUARD_LABELS: Record<GuardLevel, string> = {
  sandbox: "系统沙箱",
  tool: "工具级拦截",
  prompt: "仅提示词约束",
};

export const AGENT_GUARDS: Record<AgentName, AgentGuard> = {
  codex: {
    level: "sandbox",
    label: GUARD_LABELS.sandbox,
    summary: "在操作系统沙箱里运行：只能写审阅副本和任务目录，沙箱里不能联网。",
  },
  claude: {
    level: "tool",
    label: GUARD_LABELS.tool,
    summary: "删除命令（rm 等）和外发命令（curl、ssh、git push 等）被禁用，文件工具不能改原目录。命令黑名单不完整，只防误操作。",
  },
  minimax: {
    level: "prompt",
    label: GUARD_LABELS.prompt,
    summary: "OneOmi 无法在进程层面拦截它的操作。不删除文件、不往外发数据这两条只写在提示词里，模型可以不遵守。",
  },
  hermes: {
    level: "prompt",
    label: GUARD_LABELS.prompt,
    summary: "OneOmi 无法在进程层面拦截它的操作。不删除文件、不往外发数据这两条只写在提示词里，模型可以不遵守。",
  },
};

/** 不认识的 agent 按最弱的一档处理。 */
export function guardOf(agent: string): AgentGuard {
  return (AGENT_GUARDS as Record<string, AgentGuard>)[agent] ?? {
    level: "prompt",
    label: GUARD_LABELS.prompt,
    summary: "OneOmi 不认识这个 agent，无法拦截它的操作。",
  };
}

/** 只受提示词约束的 agent 连接前必须由用户确认。 */
export function needsGuardAck(agent: string): boolean {
  return guardOf(agent).level === "prompt";
}

export const GUARD_ACK_KEY = "oneomi.agent-guard-ack.v1";

function readAcks(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(GUARD_ACK_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
  } catch {
    return {};
  }
}

/** 用户是否已经确认过这个 agent 只受提示词约束。存不了时按没确认处理。 */
export function readGuardAck(agent: string): boolean {
  if (!needsGuardAck(agent)) return true;
  return typeof readAcks()[agent] === "string";
}

export function writeGuardAck(agent: string, acknowledged: boolean): void {
  try {
    const acks = readAcks();
    if (acknowledged) acks[agent] = new Date().toISOString();
    else delete acks[agent];
    localStorage.setItem(GUARD_ACK_KEY, JSON.stringify(acks));
  } catch {
    // 存不了：下次连接时再问一次。
  }
}
