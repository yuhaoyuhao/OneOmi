/** Agent 对话面板。
 *
 * 对话文件由 Rust 通道负责读写。这里仅负责会话选择、上下文采集和渲染，
 * 不启动外部 agent，也不把文件路径当成会话 id。
 */

import DOMPurify from "dompurify";
import { AGENT_LABELS, AGENT_NAMES } from "../lib/agentNames";
import { marked } from "marked";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { ChatMessage } from "../lib/types";
import "./chat.css";

interface Props {
  /** 当前正在阅读的文件路径，不是聊天会话 id。 */
  current: string | null;
  page: number;
  agentOnline: boolean;
  busy: boolean;
  onTagContext: (ctx: any) => void;
  onClose?: () => void;
  /** 父层常驻组件时只切换可见性，保留草稿和已选会话。 */
  visible?: boolean;
}

/** 单次渲染最多铺开的历史消息。会话文件不会被截断。 */
const MAX_IN_MEMORY = 500;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;


function makeSessionId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `session-${uuid}`;
  } catch {
    // 旧 WebView 没有 randomUUID 时走下面的确定性回退。
  }
  return `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function fileName(path: string | null): string {
  if (!path) return "未打开文件";
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function shortSession(id: string): string {
  const label = id.replace(/^session-/, "");
  return label.length > 22 ? `${label.slice(0, 22)}…` : label;
}

function errorMessage(error: unknown): string {
  const text = String((error as { message?: unknown })?.message ?? error ?? "未知错误");
  return text.replace(/^Error:\s*/i, "").trim() || "请求失败";
}

/** marked 只做语法解析，最终 HTML 必须再过 DOMPurify。 */
function safeMarkdown(text: string): string {
  try {
    const html = marked.parse(text, { async: false, gfm: true, breaks: true }) as string;
    return DOMPurify.sanitize(html, {
      // 默认允许的 URL 协议已经会拦截 javascript: 等危险协议；这里再明确收紧。
      ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|#|data:image\/(?:png|gif|jpe?g|webp);)/i,
      // 🔴 DOMPurify 默认**放行** <style>。模型输出与文档内容都是不可信输入，
      //    一段 <style> 就能改掉整页外观，还能借 title="完整文件路径"
      //    这类属性选择器配合 url() 把本机路径外泄出去。
      FORBID_TAGS: ["style", "link"],
      FORBID_ATTR: ["style"],
    }).replace(/<img\b[^>]*\bsrc\s*=\s*"(?:https?:|\/\/)[^"]*"[^>]*>/gi, (tag) => {
      // 🔴 远程图片同样不放行：渲染时联网会泄露 IP 与 Referer，
      //    顺带把「这份文档能不能出网」也告诉了对方。
      const alt = /\balt\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? "远程图片";
      return `<span class="chat-blocked-image" role="img" aria-label="${alt.replace(/"/g, "&quot;")}">（已拦截的远程图片）</span>`;
    });
  } catch {
    // 异常内容仍以纯文本显示，绝不把未经清洗的字符串注入 DOM。
    return DOMPurify.sanitize(text.replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch] ?? ch)));
  }
}

function messageKey(message: ChatMessage, index: number): string {
  return `${message.at}-${message.role}-${index}`;
}

export function ChatPanel({
  current,
  page,
  agentOnline,
  busy,
  onTagContext,
  onClose,
  visible = true,
}: Props) {
  const [msgs, setMsgs] = useState<ChatMessage[]>([]);
  const [sessions, setSessions] = useState<string[]>([]);
  // 只存后端返回或本组件生成的合法 id，绝不会初始化为 current 文件路径。
  const [sid, setSid] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const [selectionPreview, setSelectionPreview] = useState("");

  const panelRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const sidRef = useRef<string | null>(null);
  const draftSessionRef = useRef(false);
  const deadRef = useRef(false);
  const pollGenerationRef = useRef(0);
  const pollRunningRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const conversationRevisionRef = useRef(0);
  const selectionRef = useRef("");
  const composingRef = useRef(false);

  // `visible=false` only pauses polling; the component stays mounted and an
  // in-flight send must still settle its UI state. This ref is reserved for
  // the actual unmount path so hiding the panel cannot leave sending=true.
  useEffect(() => {
    deadRef.current = false;
    return () => { deadRef.current = true; };
  }, []);

  const updateSid = useCallback((next: string | null) => {
    sidRef.current = next;
    setSid(next);
  }, []);

  const loadConversation = useCallback(async (id: string, generation = pollGenerationRef.current) => {
    const seq = ++loadSeqRef.current;
    const revision = conversationRevisionRef.current;
    try {
      const result = await api.readConversation(id);
      if (
        deadRef.current ||
        generation !== pollGenerationRef.current ||
        seq !== loadSeqRef.current ||
        revision !== conversationRevisionRef.current ||
        sidRef.current !== id ||
        draftSessionRef.current
      ) return;
      setMsgs(result.messages.slice(-MAX_IN_MEMORY));
      setReadError(null);
    } catch (error) {
      if (
        !deadRef.current &&
        generation === pollGenerationRef.current &&
        seq === loadSeqRef.current &&
        revision === conversationRevisionRef.current &&
        sidRef.current === id
      ) {
        // 读取失败时保留已有消息，避免一次通道抖动把内容清空。
        setReadError(`会话读取失败：${errorMessage(error)}`);
      }
    }
  }, []);

  const refreshSessions = useCallback(async (generation = pollGenerationRef.current) => {
    // 同一轮轮询只允许一个 list → read 链路；慢的后端读不能和下一 tick
    // 重叠，否则旧快照可能在发送成功后把刚显示的消息覆盖掉。
    if (pollRunningRef.current === generation) return;
    pollRunningRef.current = generation;
    try {
      const result = await api.listSessions();
      const available = result.sessions.filter((id) => SESSION_ID_RE.test(id));
      if (deadRef.current || generation !== pollGenerationRef.current) return;
      setSessions(available);

      // 新会话在第一次发送成功前还没有文件，轮询不能把它抢回最新会话。
      if (draftSessionRef.current) return;

      const selected = sidRef.current;
      const next = selected && available.includes(selected) ? selected : (available[0] ?? null);
      if (next !== selected) {
        updateSid(next);
        setMsgs([]);
        setReadError(null);
      }
      if (next) await loadConversation(next, generation);
    } catch (error) {
      if (!deadRef.current && generation === pollGenerationRef.current) {
        setReadError(`连接会话失败：${errorMessage(error)}`);
      }
    } finally {
      if (pollRunningRef.current === generation) pollRunningRef.current = null;
    }
  }, [loadConversation, updateSid]);

  useEffect(() => {
    if (!visible) {
      // 隐藏期间不继续触发 Tauri 轮询；使进行中的读在重新打开后失效，
      // 避免旧结果把打开前的快照写回面板。
      pollGenerationRef.current += 1;
      return;
    }
    const generation = ++pollGenerationRef.current;
    deadRef.current = false;
    void refreshSessions(generation);
    const timer = window.setInterval(() => { void refreshSessions(generation); }, 1000);
    return () => {
      // StrictMode 会先清理第一轮 effect，再挂载第二轮。generation 让
      // 第一轮已经发出的异步读在第二轮回来时失效，避免旧快照覆盖新消息。
      if (pollGenerationRef.current === generation) {
        pollGenerationRef.current += 1;
      }
      window.clearInterval(timer);
    };
  }, [refreshSessions, visible]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [msgs.length, sid]);

  /** 选中文字后点击输入框，pointerdown 发生在浏览器清掉选区之前。 */
  const captureSelection = useCallback(() => {
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    const anchor = selection?.anchorNode;
    if (!text || (anchor && panelRef.current?.contains(anchor))) return;
    selectionRef.current = text;
    setSelectionPreview(text);
  }, []);

  useEffect(() => {
    document.addEventListener("selectionchange", captureSelection);
    return () => document.removeEventListener("selectionchange", captureSelection);
  }, [captureSelection]);

  useEffect(() => {
    // 文件切换后，旧文档的选区不能悄悄挂到新文件上。
    selectionRef.current = "";
    setSelectionPreview("");
  }, [current]);

  const chooseSession = useCallback(async (id: string) => {
    if (!id || !SESSION_ID_RE.test(id)) return;
    draftSessionRef.current = false;
    updateSid(id);
    setMsgs([]);
    setSendError(null);
    setReadError(null);
    await loadConversation(id);
  }, [loadConversation, updateSid]);

  const startNewSession = useCallback(() => {
    const id = makeSessionId();
    draftSessionRef.current = true;
    updateSid(id);
    setMsgs([]);
    setDraft("");
    setSendError(null);
    setReadError(null);
    textareaRef.current?.focus();
  }, [updateSid]);

  const copyCommand = useCallback(async (agent: string) => {
    const command = `oneomi watch --agent ${agent}`;
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommand(agent);
      window.setTimeout(() => setCopiedCommand((value) => value === agent ? null : value), 1800);
    } catch {
      setSendError("无法访问剪贴板，请手动选中并复制命令。");
    }
  }, []);

  const send = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending) return;

    // 没有历史会话时先生成合法 id，再交给 Rust 创建 chat-user 文件。
    let targetSid = sidRef.current;
    if (!targetSid || !SESSION_ID_RE.test(targetSid)) {
      targetSid = makeSessionId();
      draftSessionRef.current = true;
      updateSid(targetSid);
    }

    const selection = selectionRef.current || null;
    const styleTarget = document.querySelector(".doc-body, .code-view");
    const styles: Record<string, string> = {};
    if (styleTarget) {
      const computed = getComputedStyle(styleTarget);
      styles.color = computed.color;
      styles.fontSize = computed.fontSize;
      styles.lineHeight = computed.lineHeight;
      styles.fontFamily = computed.fontFamily.slice(0, 90);
    }
    const ctx = {
      path: current,
      page: current && page > 0 ? page : null,
      selection,
      styles,
      at: new Date().toISOString(),
    };
    onTagContext(ctx);
    setSending(true);
    setSendError(null);

    try {
      const result = await api.userSay(targetSid, text, ctx);
      if (deadRef.current) return;
      conversationRevisionRef.current += 1;
      draftSessionRef.current = false;
      sidRef.current = result.id;
      setSid(result.id);
      setSessions((items) => [result.id, ...items.filter((id) => id !== result.id)]);
      setMsgs((items) => [...items, result.message].slice(-MAX_IN_MEMORY));
      // 只有后端确认写入成功才清稿；失败时保留原文供重试。
      setDraft("");
      setSelectionPreview("");
      selectionRef.current = "";
    } catch (error) {
      setSendError(`发送失败：${errorMessage(error)}。草稿已保留，可直接重试。`);
    } finally {
      if (!deadRef.current) setSending(false);
    }
  }, [current, draft, onTagContext, page, sending, updateSid]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // nativeEvent.isComposing 兼容 macOS 中文输入法，避免候选词上屏时误发。
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      if (event.nativeEvent.isComposing || composingRef.current) return;
      event.preventDefault();
      void send();
    }
  };

  const contextFile = current ? fileName(current) : null;
  const contextPage = current && page > 0 ? page : null;
  const visibleSessionIds = sid && !sessions.includes(sid) ? [sid, ...sessions] : sessions;
  const statusLabel = busy ? "处理中" : agentOnline ? "已接入" : "未接入";

  return (
    <aside className="chat-panel" ref={panelRef} aria-label="Agent 对话面板" hidden={!visible}>
      <div className="chat-head">
        <span className={`dot ${busy ? "busy" : agentOnline ? "on" : ""}`} aria-hidden="true" />
        <div className="chat-title-wrap">
          <strong>Agent</strong>
          <span className="chat-status" role="status" aria-live="polite">{statusLabel}</span>
        </div>
        {onClose && (
          <button className="chat-icon-btn" type="button" onClick={onClose} aria-label="关闭 Agent 面板">×</button>
        )}
      </div>

      <div className="chat-session-bar">
        <label className="chat-session-label" htmlFor="chat-session-select">会话</label>
        <select
          id="chat-session-select"
          className="chat-session-select"
          value={sid ?? ""}
          onChange={(event) => void chooseSession(event.target.value)}
          aria-label="选择聊天会话"
        >
          {!sid && <option value="">暂无会话</option>}
          {visibleSessionIds.map((id) => (
            <option key={id} value={id}>{id === sid && !sessions.includes(id) ? "新会话 · " : ""}{shortSession(id)}</option>
          ))}
        </select>
        <button className="chat-new-btn" type="button" onClick={startNewSession}>新会话</button>
      </div>

      <div className="chat-log" ref={logRef}>
        {!agentOnline && (
          <div className="chat-offline" role="note">
            <div className="chat-offline-title"><span className="chat-offline-dot" />Agent 未接入</div>
            <div className="chat-offline-copy">在终端运行任一命令接入本地 agent（Codex / Claude Code / MiniMax Code / Hermes）：</div>
            <div className="chat-command-list">
              {AGENT_NAMES.map((agent) => {
                const command = `oneomi watch --agent ${agent}`;
                return (
                  <button
                    key={agent}
                    type="button"
                    className="chat-command"
                    onClick={() => void copyCommand(agent)}
                    title={`${AGENT_LABELS[agent]} · 点击复制`}
                  >
                    <code>{command}</code>
                    <span>{copiedCommand === agent ? "已复制" : "复制"}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {readError && <div className="chat-read-error" role="alert">{readError}</div>}
        {msgs.length === 0 && !readError && (
          <div className="chat-empty">
            <span className="chat-empty-mark">⌁</span>
            <span>在这里描述你要处理的文件或问题。</span>
            <span>发送时会附带当前文件、页码和选中文字。</span>
          </div>
        )}
        {msgs.length >= MAX_IN_MEMORY && (
          <div className="chat-history-note">只显示最近 {MAX_IN_MEMORY} 条，完整历史保存在会话文件中。</div>
        )}
        {msgs.map((message, index) => (
          <div key={messageKey(message, index)} className={`bubble ${message.role}`}>
            {message.role === "agent" ? (
              <div className="chat-markdown" dangerouslySetInnerHTML={{ __html: safeMarkdown(message.text) }} />
            ) : (
              <div className="chat-plain-text">{message.text}</div>
            )}
            {(message.opened || message.context?.path || message.context?.page || message.context?.selection) && (
              <div className="chat-message-context">
                {message.opened && <span className="chat-chip">已打开 · {fileName(message.opened)}</span>}
                {message.context?.path && <span className="chat-chip">文件 · {fileName(message.context.path)}</span>}
                {message.context?.page && <span className="chat-chip">第 {message.context.page} 页</span>}
                {message.context?.selection && <span className="chat-chip chat-chip-selection">选中 · {message.context.selection.slice(0, 54)}</span>}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="chat-composer">
        {(contextFile || contextPage || selectionPreview) && (
          <div className="chat-context-row" aria-label="本次消息上下文">
            {contextFile && <span className="chat-context-chip" title={current ?? undefined}>文件 · {contextFile}</span>}
            {contextPage && <span className="chat-context-chip">第 {contextPage} 页</span>}
            {selectionPreview && <span className="chat-context-chip chat-context-selection">选中 · {selectionPreview.slice(0, 42)}</span>}
          </div>
        )}
        {sendError && (
          <div className="chat-send-error" role="alert">
            <span>{sendError}</span>
            <button type="button" onClick={() => void send()} disabled={!draft.trim() || sending}>重试</button>
          </div>
        )}
        <div className="chat-input">
          <textarea
            ref={textareaRef}
            value={draft}
            rows={2}
            placeholder="说点什么…（⌘↵ / Ctrl↵ 发送）"
            aria-label="发送给 Agent 的消息"
            aria-keyshortcuts="Control+Enter Meta+Enter"
            onPointerDown={captureSelection}
            onChange={(event) => { setDraft(event.target.value); if (sendError) setSendError(null); }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={handleKeyDown}
          />
          <button className="chat-send" type="button" onClick={() => void send()} disabled={!draft.trim() || sending}>
            {sending ? "发送中" : "发送"}
          </button>
        </div>
      </div>
    </aside>
  );
}
