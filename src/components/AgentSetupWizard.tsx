import { useEffect, useRef, useState } from "react";
import { AGENT_LABELS, AGENT_NAMES, type AgentName } from "../lib/agentNames";
import { api, type AgentSetupStatus } from "../lib/api";
import { useFocusTrap } from "../lib/useFocusTrap";
import "./agent-setup.css";

interface Props {
  onClose: () => void;
  onConnected?: () => void;
}

const AGENT_NOTES: Record<AgentName, string> = {
  codex: "推荐。阅读 AI 与右侧工作台都使用本机 Codex CLI。",
  claude: "支持进程级权限拦截，适合需要长期工作的任务。",
  minimax: "通过 mcode 无头模式接入，需要本机已安装并登录。",
  hermes: "通过命令行接入，操作权限由该 Agent 自己管理。",
};

const STORAGE_KEY = "oneomi.agent-choice";

function message(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error).replace(/^Error:\s*/i, "");
}

function readAgent(): AgentName {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as AgentName | null;
    if (saved && (AGENT_NAMES as readonly string[]).includes(saved)) return saved;
  } catch { /* local preference only */ }
  return "codex";
}

export function AgentSetupWizard({ onClose, onConnected }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const [agent, setAgent] = useState<AgentName>(readAgent);
  const [status, setStatus] = useState<AgentSetupStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  // 快速切换 Agent 时，较早发出的检测可能更晚返回；只采纳最后一次请求。
  const checkSeqRef = useRef(0);

  useFocusTrap(panelRef, true, onClose);

  const check = async (choice = agent) => {
    const seq = ++checkSeqRef.current;
    setChecking(true);
    setError(null);
    try {
      const [setup, live] = await Promise.all([
        api.agentSetupStatus(choice),
        api.agentStatus().catch(() => ({ online: false, info: null })),
      ]);
      if (seq !== checkSeqRef.current) return;
      setStatus({ ...setup, online: setup.online || live.online });
      setLastChecked(Date.now());
      if (setup.online || live.online) onConnected?.();
    } catch (reason) {
      if (seq !== checkSeqRef.current) return;
      setError(`连接检查失败：${message(reason)}`);
    } finally {
      if (seq === checkSeqRef.current) setChecking(false);
    }
  };

  useEffect(() => {
    setStatus(null);
    try { localStorage.setItem(STORAGE_KEY, agent); } catch { /* preference only */ }
    void check(agent);
  }, [agent]);

  const command = status?.command;
  const copy = async () => {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (reason) {
      setError(`复制失败：${message(reason)}。请展开手动命令后选中复制。`);
    }
  };

  const envReady = Boolean(status?.nodeAvailable && status.nodeSupported && status.cliAvailable);
  const clientReady = Boolean(status?.agentCliAvailable);
  const connected = Boolean(status?.online);
  const complete = connected;
  const stage = complete ? 3 : clientReady ? 2 : envReady ? 1 : 0;

  return (
    <div className="agent-setup-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="agent-setup" role="dialog" aria-modal="true" aria-label="设置 Agent 接入" tabIndex={-1}>
        <header className="agent-setup-head">
          <div>
            <p>AGENT SETUP · 3 STEPS</p>
            <h1>{connected ? "Agent 已连接" : "把 Agent 接进 OneOmi"}</h1>
            <span>检测、复制命令、确认连接。阅读和标注完全不依赖这一步。</span>
          </div>
          <button type="button" className="agent-setup-close" onClick={onClose} aria-label="关闭 Agent 设置">×</button>
        </header>

        <div className="agent-setup-progress" aria-label="接入进度">
          {["检查环境", "选择 Agent", "确认连接"].map((label, index) => (
            <div key={label} className={`agent-setup-step${index < stage ? " is-done" : index === stage ? " is-current" : ""}`}>
              <span>{index < stage ? "✓" : index + 1}</span>
              <strong>{label}</strong>
            </div>
          ))}
        </div>

        <div className="agent-setup-body">
          <section className="agent-setup-agents" aria-label="选择 Agent">
            <div className="agent-setup-section-head">
              <div><h2>使用哪个 Agent？</h2><p>OneOmi 只负责连接和上下文，不替你安装第三方工具。</p></div>
            </div>
            <div className="agent-setup-agent-grid" role="radiogroup" aria-label="Agent 类型">
              {AGENT_NAMES.map((name) => (
                <button
                  type="button"
                  key={name}
                  role="radio"
                  aria-checked={agent === name}
                  className={`agent-setup-agent${agent === name ? " is-active" : ""}`}
                  onClick={() => setAgent(name)}
                >
                  <span className="agent-setup-radio" aria-hidden="true" />
                  <strong>{AGENT_LABELS[name]}</strong>
                  <small>{AGENT_NOTES[name]}</small>
                </button>
              ))}
            </div>
          </section>

          <section className="agent-setup-connection" aria-label="连接状态">
            <div className="agent-setup-section-head">
              <div><h2>连接检查</h2><p>{lastChecked ? `刚刚检测 · ${new Date(lastChecked).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}` : "正在读取本机环境，不会启动 Agent 或调用模型。"}</p></div>
              <button type="button" className="agent-setup-secondary" disabled={checking} onClick={() => void check()}>{checking ? "检测中…" : "重新检测"}</button>
            </div>

            <div className="agent-setup-checks">
              <div className={`agent-setup-check${envReady ? " is-ok" : status ? " is-missing" : ""}`}>
                <span className="agent-setup-check-icon">{envReady ? "✓" : status ? "!" : "…"}</span>
                <div><strong>应用运行环境</strong><small>{status ? (envReady ? `Node.js ${status.nodeVersion ?? ""} 和随包 CLI 已就绪` : !status.nodeAvailable ? "缺少 Node.js 20 或更新版本" : !status.nodeSupported ? `Node.js ${status.nodeVersion ?? ""} 需要升级` : "随包 CLI 未找到，请重新安装应用") : "正在检查 Node.js 与随包 CLI"}</small></div>
              </div>
              <div className={`agent-setup-check${clientReady ? " is-ok" : status ? " is-missing" : ""}`}>
                <span className="agent-setup-check-icon">{clientReady ? "✓" : status ? "!" : "…"}</span>
                <div><strong>{AGENT_LABELS[agent]} CLI</strong><small>{status ? (clientReady ? "已找到可执行文件" : `没有在 PATH 上找到 ${agent}，请先安装并登录`) : "正在检查本机命令"}</small></div>
              </div>
              <div className={`agent-setup-check${connected ? " is-ok" : status ? " is-missing" : ""}`}>
                <span className="agent-setup-check-icon">{connected ? "✓" : status ? "!" : "…"}</span>
                <div><strong>OneOmi 连接</strong><small>{connected ? (status?.info ? "已收到本机心跳，可以开始对话" : "连接已建立") : status ? "还没有收到心跳。复制命令并在终端运行，然后重新检测" : "等待环境检查完成"}</small></div>
              </div>
            </div>

            {error && <div className="agent-setup-error" role="alert">{error}</div>}

            {command ? (
              <div className="agent-setup-command">
                <div className="agent-setup-command-head"><span>在终端运行</span><button type="button" onClick={() => void copy()}>{copied ? "已复制" : "复制命令"}</button></div>
                <code>{command}</code>
              </div>
            ) : (
              <div className="agent-setup-command is-empty">环境检查完成后会显示连接命令。</div>
            )}

            <div className="agent-setup-hint">
              <kbd>提示</kbd>
              <span>命令需要保持终端窗口运行。连接成功后，右侧会显示“已接入”，每次 Agent 完成工作也会回到对话流。</span>
            </div>
          </section>
        </div>

        <footer className="agent-setup-foot">
          <span className={complete ? "is-connected" : ""}>{complete ? "Agent 已可用" : "完成环境准备后，点击“检测连接”"}</span>
          <div>
            <button type="button" className="agent-setup-secondary" onClick={onClose}>{complete ? "开始使用" : "稍后设置"}</button>
            <button type="button" className="agent-setup-primary" disabled={checking} onClick={() => void check()}>{checking ? "正在检测…" : complete ? "再次确认" : "检测连接"}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}
