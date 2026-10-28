/**
 * 可接入的本地 agent 名单。
 *
 * 🔴 这份名单散过三处（CLI 的 watch 参数、前端的 API 类型、右侧面板的命令
 *    列表）。改一处忘另一处，就会出现"面板里能复制、CLI 却不认"的空档。
 *    单独放一个没有 Tauri 依赖的模块，测试里 mock 掉 api 也不会丢。
 */
export const AGENT_NAMES = ["codex", "claude", "minimax", "hermes"] as const;

export type AgentName = (typeof AGENT_NAMES)[number];

/** agent 名 → 用户看得懂的名字。 */
export const AGENT_LABELS: Record<AgentName, string> = {
  codex: "Codex",
  claude: "Claude Code",
  minimax: "MiniMax Code（需先安装 mcode CLI）",
  hermes: "Hermes",
};
