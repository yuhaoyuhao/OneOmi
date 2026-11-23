import { useEffect, useRef, useState } from "react";
import { AGENT_LABELS, AGENT_NAMES, type AgentName } from "../lib/agentNames";
import { api, type AgentHostStatus, type AgentSetupStatus } from "../lib/api";
import { logTime, readAgentChoice, readAutoConnect, writeAgentChoice, writeAutoConnect } from "../lib/agentConnection";
import { guardOf, needsGuardAck, readGuardAck, writeGuardAck } from "../lib/agentGuards";
import { useFocusTrap } from "../lib/useFocusTrap";
import { AgentGuardBadge } from "./AgentGuardBadge";
import "./agent-setup.css";

interface Props {
  onClose: () => void;
  onConnected?: () => void;
}

const AGENT_NOTES: Record<AgentName, string> = {
  codex: "推荐。阅读 AI 与右侧工作台都使用本机 Codex CLI。",
  claude: "删除与外发命令在工具层被禁用，适合需要长期工作的任务。",
  minimax: "通过 mcode 无头模式接入，需要本机已安装并登录。",
  hermes: "通过命令行接入，操作权限由该 Agent 自己管理。",
};

/** 应用内连接时，轮询 watch 状态与日志的间隔。 */
const HOST_POLL_MS = 1_000;

function message(error: unknown): string {
  return String((error as { message?: unknown })?.message ?? error).replace(/^Error:\s*/i, "");
}

export function AgentSetupWizard({ onClose, onConnected }: Props) {
  const panelRef = useRef<HTMLElement>(null);
  const logRef = useRef<HTMLPreElement>(null);
  const [agent, setAgent] = useState<AgentName>(readAgentChoice);
  const [status, setStatus] = useState<AgentSetupStatus | null>(null);
  const [host, setHost] = useState<AgentHostStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [autoConnect, setAutoConnect] = useState(readAutoConnect);
  const [logOpen, setLogOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<number | null>(null);
  /** 2.0 E5：只受提示词约束的 agent 连接前要确认一次。 */
  const [ackPending, setAckPending] = useState(false);
  // 快速切换 Agent 时，较早发出的检测可能更晚返回；只采纳最后一次请求。
  const checkSeqRef = useRef(0);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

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
    } catch (reason) {
      if (seq !== checkSeqRef.current) return;
      setError(`连接检查失败：${message(reason)}`);
    } finally {
      if (seq === checkSeqRef.current) setChecking(false);
    }
  };

  useEffect(() => {
    setStatus(null);
    setAckPending(false);
    writeAgentChoice(agent);
    void check(agent);
  }, [agent]);

  // watch 的状态和日志由 App 持有；对话框打开期间每秒刷新一次。
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      api.agentHostStatus().then((next) => { if (alive) setHost(next); }).catch(() => { /* 下一轮再试 */ });
    };
    refresh();
    const timer = window.setInterval(refresh, HOST_POLL_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  const hosted = host?.hosted ?? null;
  const lastExit = host?.lastExit ?? null;
  const connected = Boolean(status?.online || host?.online);
  const managed = Boolean(hosted);
  const external = connected && !managed;
  const failedExit = !hosted && lastExit && !lastExit.requested ? lastExit : null;
  const logLines = host?.log ?? [];

  useEffect(() => { if (connected) onConnectedRef.current?.(); }, [connected]);
  // watch 自己退出时（CLI 没装、已有 Agent 在线），原因在日志里：自动展开。
  useEffect(() => { if (failedExit) setLogOpen(true); }, [failedExit?.at]);
  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [logLines.length, logOpen]);

  const command = status?.command;
  const copy = async () => {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch (reason) {
      setError(`复制失败：${message(reason)}。请选中命令后手动复制。`);
    }
  };

  const connect = async (acknowledged = false) => {
    if (acknowledged) writeGuardAck(agent, true);
    else if (!readGuardAck(agent)) { setAckPending(true); return; }
    setAckPending(false);
    setConnecting(true);
    setError(null);
    try {
      setHost(await api.agentHostStart(agent, readGuardAck(agent)));
    } catch (reason) {
      setError(`连接失败：${message(reason)}`);
      setLogOpen(true);
      api.agentHostStatus().then(setHost).catch(() => {});
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    setStopping(true);
    setError(null);
    try {
      setHost(await api.agentHostStop());
      void check();
    } catch (reason) {
      setError(`断开失败：${message(reason)}`);
    } finally {
      setStopping(false);
    }
  };

  const toggleAutoConnect = (enabled: boolean) => {
    setAutoConnect(enabled);
    writeAutoConnect(enabled);
  };

  const envReady = Boolean(status?.nodeAvailable && status.nodeSupported && status.cliAvailable);
  const clientReady = Boolean(status?.agentCliAvailable);
  const canConnect = envReady && clientReady && !connected && !managed && !connecting;
  const waiting = managed && !connected;
  const stage = connected ? 3 : clientReady ? 2 : envReady ? 1 : 0;

  const connectionText = connected
    ? managed
      ? `由 OneOmi 运行 ${AGENT_LABELS[hosted!.agent] ?? hosted!.agent}，关闭 OneOmi 时一起退出`
      : "已收到终端里 watch 的心跳。在那个终端按 Ctrl+C 可以断开"
    : waiting
      ? "watch 已启动，正在等待第一次心跳…"
      : failedExit
        ? `连接已中断（${failedExit.code === null ? "被系统终止" : `退出码 ${failedExit.code}`}），原因见下方日志`
        : status
          ? "还没有连接。点「连接」，或改用终端命令"
          : "等待环境检查完成";

  return (
    <div className="agent-setup-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="agent-setup" role="dialog" aria-modal="true" aria-label="设置 Agent 接入" tabIndex={-1}>
        <header className="agent-setup-head">
          <div>
            <p>AGENT SETUP · 3 STEPS</p>
            <h1>{connected ? "Agent 已连接" : "把 Agent 接进 OneOmi"}</h1>
            <span>检查环境、选择 Agent、点「连接」。阅读和标注完全不依赖这一步。</span>
          </div>
          <button type="button" className="agent-setup-close" onClick={onClose} aria-label="关闭 Agent 设置">×</button>
        </header>

        <div className="agent-setup-progress" aria-label="接入进度">
          {["检查环境", "选择 Agent", "连接"].map((label, index) => (
            <div key={label} className={`agent-setup-step${index < stage ? " is-done" : index === stage ? " is-current" : ""}`}>
              <span>{index < stage ? "✓" : index + 1}</span>
              <strong>{label}</strong>
            </div>
          ))}
        </div>

        <div className="agent-setup-body">
          <section className="agent-setup-agents" aria-label="选择 Agent">
            <div className="agent-setup-section-head">
              <div><h2>使用哪个 Agent？</h2><p>{managed ? "断开后可以换别的 Agent。" : "OneOmi 只负责连接和上下文，不替你安装第三方工具。"}</p></div>
            </div>
            <div className="agent-setup-agent-grid" role="radiogroup" aria-label="Agent 类型">
              {AGENT_NAMES.map((name) => (
                <button
                  type="button"
                  key={name}
                  role="radio"
                  aria-checked={agent === name}
                  disabled={managed && agent !== name}
                  className={`agent-setup-agent${agent === name ? " is-active" : ""}`}
                  onClick={() => setAgent(name)}
                >
                  <span className="agent-setup-radio" aria-hidden="true" />
                  <span className="agent-setup-agent-name">
                    <strong>{AGENT_LABELS[name]}</strong>
                    <AgentGuardBadge agent={name} compact />
                  </span>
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
              <div className={`agent-setup-check${connected ? " is-ok" : failedExit ? " is-missing" : ""}`} data-testid="agent-connection">
                <span className="agent-setup-check-icon">{connected ? "✓" : waiting ? "…" : failedExit || status ? "!" : "…"}</span>
                <div><strong>OneOmi 连接</strong><small>{connectionText}</small></div>
              </div>
            </div>

            {error && <div className="agent-setup-error" role="alert">{error}</div>}

            <p className="agent-guard-summary" data-testid="agent-guard-summary">
              <AgentGuardBadge agent={agent} /> {guardOf(agent).summary}
            </p>
            {ackPending && (
              <div className="agent-guard-confirm" role="alertdialog" aria-labelledby="agent-guard-confirm-title" aria-describedby="agent-guard-confirm-body">
                <strong id="agent-guard-confirm-title">{AGENT_LABELS[agent]} 只受提示词约束</strong>
                <div id="agent-guard-confirm-body">
                  <p>OneOmi 不能在进程层面拦截它。下面两条只写在给它的提示词里，模型可以不遵守：</p>
                  <ul>
                    <li>不删除文件</li>
                    <li>不把你的数据发到外部</li>
                  </ul>
                  <p>它改的文件仍先放进审阅副本，但它能直接读写本机其他位置。需要这两条硬性生效时，改用 Codex 或 Claude Code。</p>
                </div>
                <div className="agent-guard-confirm-actions">
                  <button type="button" className="agent-setup-primary" onClick={() => void connect(true)}>我了解，继续连接</button>
                  <button type="button" className="agent-setup-secondary" onClick={() => setAckPending(false)}>取消</button>
                </div>
              </div>
            )}

            <div className="agent-setup-connect-row">
              {managed ? (
                <button type="button" className="agent-setup-secondary" disabled={stopping} onClick={() => void disconnect()}>{stopping ? "正在断开…" : "断开"}</button>
              ) : (
                <button type="button" className="agent-setup-primary" disabled={!canConnect || ackPending} onClick={() => void connect()}>{connecting ? "正在连接…" : external ? "已通过终端连接" : `连接 ${AGENT_LABELS[agent]}`}</button>
              )}
              <label className="agent-setup-auto">
                <input type="checkbox" checked={autoConnect} onChange={(event) => toggleAutoConnect(event.target.checked)} />
                启动 OneOmi 时自动连接
              </label>
            </div>
            {autoConnect && needsGuardAck(agent) && !readGuardAck(agent) && (
              <p className="agent-guard-summary">{AGENT_LABELS[agent]} 要先手动连接并确认一次，之后才会自动连接。</p>
            )}

            <details className="agent-setup-log" open={logOpen} onToggle={(event) => setLogOpen((event.currentTarget as HTMLDetailsElement).open)}>
              <summary>连接日志{logLines.length ? ` · ${logLines.length} 行` : ""}</summary>
              {logLines.length ? (
                <pre ref={logRef} aria-label="watch 日志">
                  {logLines.map((line, index) => (
                    <span key={index} className={`is-${line.stream}`}>{logTime(line.at)}  {line.text}{"\n"}</span>
                  ))}
                </pre>
              ) : (
                <p>还没有日志。由 OneOmi 连接后，这里显示 watch 的输出。终端方式的输出在终端里。</p>
              )}
            </details>

            <details className="agent-setup-terminal">
              <summary>改用终端连接</summary>
              {command ? (
                <div className="agent-setup-command">
                  <div className="agent-setup-command-head"><span>在终端运行，并保持窗口打开</span><button type="button" onClick={() => void copy()}>{copied ? "已复制" : "复制命令"}</button></div>
                  <code>{command}</code>
                </div>
              ) : (
                <div className="agent-setup-command is-empty">环境检查完成后会显示连接命令。</div>
              )}
            </details>
          </section>
        </div>

        <footer className="agent-setup-foot">
          <span className={connected ? "is-connected" : ""}>{connected ? "Agent 已可用" : managed ? "正在等待 watch 心跳" : "环境就绪后，点「连接」"}</span>
          <div>
            <button type="button" className="agent-setup-secondary" onClick={onClose}>{connected ? "开始使用" : "稍后设置"}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}
