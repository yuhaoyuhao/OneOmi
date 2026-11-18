import { useEffect, useRef, useState } from "react";
import { api, type AgentSetupStatus } from "../lib/api";
import { ONBOARDING_FILE, type OnboardingState, EMPTY_ONBOARDING, parseOnboarding } from "../lib/onboarding";


function errorMessage(error: unknown): string {
  return String((error as { message?: string })?.message ?? error);
}


function statusText(status: AgentSetupStatus | null, error: string | null): { label: string; detail: string } {
  if (error) return { label: "状态未知", detail: error };
  if (!status) return { label: "正在检查", detail: "只读本机环境，不会启动 agent 或调用模型。" };
  if (!status.nodeAvailable) return { label: "缺少 Node.js", detail: "右侧 Agent 接入需要 Node.js 20 或更新版本。阅读和标注不受影响。" };
  if (!status.nodeSupported) return { label: "Node.js 需要升级", detail: `当前 ${status.nodeVersion ?? "版本未知"}，需要 Node.js 20 或更新版本。` };
  if (!status.cliAvailable) return { label: "缺少 CLI", detail: "没有找到随包 CLI，请重新安装应用或报告问题。" };
  if (!status.online) return { label: "Agent 未接入", detail: "环境已就绪。复制下方命令，在终端运行后回来刷新。" };
  return { label: "Agent 已接入", detail: "已收到本机心跳。发送一条消息可以验证它是否能实际处理请求。" };
}

export function Onboarding({ onOpenSample, onOpenAgentSetup, practice = false }: { onOpenSample: (path: string) => Promise<boolean>; onOpenAgentSetup?: () => void; practice?: boolean }) {
  const [state, setState] = useState<OnboardingState>(EMPTY_ONBOARDING);
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [step, setStep] = useState(0);
  const [status, setStatus] = useState<AgentSetupStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fingerprint = useRef<string | null>(null);
  // 快速连点“下一步/结束”时不能把第二次保存直接丢掉：串行排队，
  // 每次写入都使用上一次返回的新指纹。
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());

  const saveState = (next: OnboardingState): Promise<boolean> => {
    const work = saveQueue.current.then(async () => {
      if (fingerprint.current === null) {
        setNotice("引导进度未能安全读取，已停止写入以保护原文件。请重启后重试。");
        return false;
      }
      try {
        const result = await api.writeAppData(ONBOARDING_FILE, JSON.stringify(next, null, 2), fingerprint.current);
        fingerprint.current = result.fingerprint;
        setState(next);
        return true;
      } catch (error) {
        setNotice(`暂时无法保存引导进度：${errorMessage(error)}`);
        return false;
      }
    });
    saveQueue.current = work.then(() => undefined, () => undefined);
    return work;
  };

  useEffect(() => {
    let alive = true;
    void api.readAppData(ONBOARDING_FILE).then((result) => {
      if (!alive) return;
      if (result.exists && !result.content?.trim()) throw new Error("引导进度文件为空，已保留原文件。");
      const loaded = parseOnboarding(result.content);
      if (result.exists && !result.fingerprint) throw new Error("缺少引导进度文件指纹。");
      fingerprint.current = result.exists ? result.fingerprint ?? "" : "";
      setState(loaded);
      setStep(loaded.lastStep);
      setOpen(!loaded.completed && !loaded.skipped);
    }).catch((error) => {
      if (alive) setNotice(`读取引导进度失败：${errorMessage(error)}`);
    });
    return () => { alive = false; };
  }, []);

  const refreshStatus = async () => {
    setStatus(null);
    setStatusError(null);
    try {
      setStatus(await api.agentSetupStatus("codex"));
    } catch (error) {
      setStatusError(`环境检查失败：${errorMessage(error)}`);
    }
  };

  useEffect(() => {
    if (!open || practice) return;
    void refreshStatus();
  }, [open, practice]);

  const openSample = async () => {
    setOpening(true);
    setNotice(null);
    try {
      const sample = await api.prepareOnboardingSample();
      if (!await saveState({ ...state, completed: false, skipped: false, lastStep: Math.max(1, step) })) return;
      if (!await onOpenSample(sample.path)) throw new Error("示例未能打开，请重试。");
      setOpen(false);
    } catch (error) {
      setNotice(`无法准备练习：${errorMessage(error)}`);
    } finally {
      setOpening(false);
    }
  };

  const finish = (completed: boolean) => {
    void saveState({ ...state, completed, skipped: !completed, lastStep: 4 }).then((saved) => { if (saved) setOpen(false); });
  };

  if (practice) {
    if (!open) return null;
    const instructions = ["打开示例，先读一遍正文。", "选中正文的一句话，点击“标注”，写下想法并保存。", "点击“检查整篇”，用自己的话写下理解。", "AI 可选：先“准备证据”，核对后再“开始检查”；也可跳过。", "在检查结果里写下修订，保存为思考卡片；在卡片页导出。没有 AI 时，也可直接导出自己的标注卡片。"];
    return <section className="onboarding-thread" aria-label="练习进度"><div><strong>新人练习 · {step + 1}/5</strong><span>{instructions[step]}</span>{notice && <p role="alert">{notice}</p>}</div>
      {step < 4 && <button type="button" className="tool-btn" onClick={() => { const next = Math.min(4, step + 1); void saveState({ ...state, lastStep: next }).then((saved) => { if (saved) setStep(next); }); }}>下一步</button>}
      <button type="button" className="tool-btn" onClick={() => finish(true)}>结束练习</button></section>;
  }

  if (!open) {
    return (
      <section className="onboarding-thread" aria-label="新人引导">
        <div>
          <strong>第一次用 OneOmi？</strong>
          <span>用一篇示例完成阅读、标注和保存。</span>
        </div>
        <button type="button" className="tool-btn" onClick={() => { if (state.completed || state.skipped) setStep(0); setOpen(true); }}>
          {state.completed || state.skipped ? "重新打开练习" : "开始练习"}
        </button>
        {notice && <p className="onboarding-notice" role="alert">{notice}</p>}
      </section>
    );
  }

  const agent = statusText(status, statusError);
  return (
    <section className="onboarding-panel" aria-label="新人练习">
      <header>
        <div>
          <p className="onboarding-kicker">FIRST RUN · 3 STEPS</p>
          <h2>先完成一条真正的阅读路径</h2>
          <p>练习会打开一篇可编辑的本地示例。阅读、标注和保存都能离线完成。</p>
        </div>
        <button type="button" className="tool-btn" onClick={() => void saveState({ ...state, lastStep: step }).then((saved) => { if (saved) setOpen(false); })}>
          稍后继续
        </button>
      </header>

      <ol className="onboarding-quick-steps" aria-label="快速开始">
        {[
          ["打开一篇示例", "不碰你的现有资料"],
          ["留下第一条想法", "选中正文，划线或写笔记"],
          ["确认你的理解", "先看证据，再决定是否用 AI"],
        ].map(([title, detail], index) => {
          const current = step < 2 ? 0 : step < 4 ? 1 : 2;
          return (
            <li key={title} className={current === index ? "is-current" : current > index ? "is-done" : ""}>
              <span>{current > index ? "✓" : index + 1}</span>
              <div><strong>{title}</strong><small>{detail}</small></div>
            </li>
          );
        })}
      </ol>

      <div className="onboarding-actions">
        <button type="button" className="onboarding-primary" onClick={() => void openSample()} disabled={opening}>
          {opening ? "正在准备示例…" : step === 0 ? "打开示例开始练习" : "打开示例继续"}
        </button>
        {practice && <button type="button" className="tool-btn" onClick={() => setStep((value) => Math.min(4, value + 1))} disabled={step === 4}>
          下一步
        </button>}
        <button type="button" className="tool-btn" onClick={() => finish(false)}>
          跳过练习
        </button>
        {practice && <button type="button" className="tool-btn onboarding-later" onClick={() => finish(true)}>
          结束练习
        </button>}
      </div>

      <details className="onboarding-advanced">
        <summary>可选：接入 Agent 与阅读 AI</summary>
        <section className="onboarding-status" aria-live="polite">
          <div>
            <strong>右侧 Agent</strong>
            <span>{agent.label}</span>
            <p>{agent.detail}</p>
          </div>
          <div className="onboarding-status-actions">
            {onOpenAgentSetup && <button type="button" className="tool-btn" onClick={onOpenAgentSetup}>打开接入向导</button>}
            <button type="button" className="tool-btn" onClick={() => void refreshStatus()}>刷新状态</button>
          </div>
          {status?.command && <div className="onboarding-command"><code>{status.command}</code><button type="button" className="tool-btn" onClick={() => void navigator.clipboard.writeText(status.command ?? "").then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }).catch((error) => setNotice(`复制失败：${errorMessage(error)}`))}>{copied ? "已复制" : "复制命令"}</button></div>}
        </section>
        {status && !status.codexCliAvailable && (
          <section className="onboarding-reading-ai-status" aria-label="阅读 AI 连接说明">
            <strong>阅读 AI 尚未就绪</strong>
            <span>没有找到本机 Codex CLI。可以安装并登录 Codex，也可以在「设置 → 模型设置」里改用自己的 API key 或本机模型（Ollama、LM Studio）。此处不会后台调用模型。</span>
          </section>
        )}
        {status?.codexCliAvailable && (
          <section className="onboarding-reading-ai-status is-ready" aria-label="阅读 AI 连接说明">
            <strong>已找到 Codex CLI</strong>
            <span>登录状态尚未核实；进行第一次检查时会给出明确结果，不会把可执行文件当成已验证登录。</span>
          </section>
        )}
      </details>
      {notice && <p className="onboarding-notice" role="alert">{notice}</p>}
    </section>
  );
}
