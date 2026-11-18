import { useEffect, useRef } from "react";
import { shortcutLabel } from "../lib/platform";
import "./ai-actions.css";

interface Props {
  open: boolean;
  agentOnline: boolean;
  canCheckDocument: boolean;
  onClose: () => void;
  onChat: () => void;
  onCheckDocument: () => void;
  onNotes: () => void;
  onKnowledge: () => void;
  onSetup: () => void;
}

export function AiActionsMenu({
  open,
  agentOnline,
  canCheckDocument,
  onClose,
  onChat,
  onCheckDocument,
  onNotes,
  onKnowledge,
  onSetup,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !ref.current?.contains(event.target) && !(event.target instanceof Element && event.target.closest(".agent-fab"))) onClose();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose, open]);

  if (!open) return null;

  return (
    <div ref={ref} className="ai-actions" role="menu" aria-label="AI 操作">
      <div className="ai-actions-head">
        <span className={`dot ${agentOnline ? "on" : ""}`} aria-hidden="true" />
        <div><strong>AI 工作台</strong><small>{agentOnline ? "Agent 已接入" : "Agent 尚未接入"}</small></div>
      </div>
      <button type="button" role="menuitem" onClick={() => { onClose(); onChat(); }}>
        <span className="ai-actions-icon">⌁</span><span><strong>和 Agent 对话</strong><small>带着当前文件、页码和选区提问</small></span><kbd>{shortcutLabel("⌘ ↵")}</kbd>
      </button>
      {canCheckDocument && <button type="button" role="menuitem" onClick={() => { onClose(); onCheckDocument(); }}>
        <span className="ai-actions-icon">✓</span><span><strong>检查我对整篇的理解</strong><small>先核对证据与预算，再主动开始</small></span>
      </button>}
      <button type="button" role="menuitem" onClick={() => { onClose(); onNotes(); }}>
        <span className="ai-actions-icon">✎</span><span><strong>打开我的笔记</strong><small>标注、思考卡片与检查记录</small></span>
      </button>
      <button type="button" role="menuitem" onClick={() => { onClose(); onKnowledge(); }}>
        <span className="ai-actions-icon">◫</span><span><strong>使用本地知识库</strong><small>让检查引用你选择的长期资料</small></span>
      </button>
      <div className="ai-actions-separator" />
      <button type="button" role="menuitem" className="is-quiet" onClick={() => { onClose(); onSetup(); }}>
        <span className="ai-actions-icon">⚙</span><span><strong>{agentOnline ? "Agent 连接设置" : "接入本机 Agent"}</strong><small>检测环境、复制命令与测试连接</small></span>
      </button>
    </div>
  );
}
