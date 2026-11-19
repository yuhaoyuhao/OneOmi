/** 2.0 E5：agent 的权限约束方式徽标。「仅提示词约束」用警示色。 */

import { guardOf } from "../lib/agentGuards";
import "./agent-guard.css";

export function AgentGuardBadge({ agent, compact = false }: { agent: string; compact?: boolean }) {
  const guard = guardOf(agent);
  return (
    <span className={`agent-guard is-${guard.level}${compact ? " is-compact" : ""}`} title={guard.summary}>
      <span aria-hidden="true">{guard.level === "prompt" ? "⚠" : "🛡"}</span>
      {guard.label}
      <span className="sr-only">：{guard.summary}</span>
    </span>
  );
}
