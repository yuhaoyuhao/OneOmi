/** Agent 对话面板。
 *
 * 对话文件由 Rust 通道负责读写。这里仅负责会话选择、上下文采集和渲染，
 * 不启动外部 agent，也不把文件路径当成会话 id。
 */

import DOMPurify from "dompurify";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { AGENT_LABELS, AGENT_NAMES } from "../lib/agentNames";
import { marked } from "marked";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { isWindows, shortcutLabel } from "../lib/platform";
import {
  addWorkdir,
  autoTitleSession,
  mergeChatSessionMeta,
  readChatDraft,
  sessionWorkdirs,
  updateChatSessionMeta,
  writeChatDraft,
  type ChatSessionMeta,
} from "../lib/chatSessions";
import { openTask, type AgentTask, type TaskControl } from "../lib/agentTasks";
import { sessionTrash, type DeletedSession } from "../lib/sessionTrash";
import type { ChatMessage } from "../lib/types";
import { AgentGuardBadge } from "./AgentGuardBadge";
import { AgentReview } from "./AgentReview";
import { AgentTaskCard } from "./AgentTaskCard";
import { ArtifactCards, artifactPaths } from "./ArtifactCards";
import {
  addAttachment,
  attachmentKey,
  describeAttachment,
  dragMayHaveAttachment,
  readAttachmentDrag,
  subscribeChatAttachments,
  type ChatAttachment,
} from "../lib/chatAttachments";
import "./chat.css";

interface Props {
  /** 当前正在阅读的文件路径，不是聊天会话 id。 */
  current: string | null;
  page: number;
  agentOnline: boolean;
  /** 在线 agent 的名字（心跳里的 name）。用来显示权限约束方式（2.0 E5）。 */
  agentName?: string | null;
  busy: boolean;
  onTagContext: (ctx: any) => void;
  onClose?: () => void;
  /** 父层常驻组件时只切换可见性，保留草稿和已选会话。 */
  visible?: boolean;
  requestedSession?: { id: string; nonce: number } | null;
  width?: number;
  onWidthChange?: (width: number) => void;
  onOpenSetup?: () => void;
  onNotify?: (message: string) => void;
  /** 在标签页里打开 agent 生成的文件；不传时不显示文件卡片。 */
  onOpenFile?: (path: string) => void;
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

function formatTrashDate(stamp: string): string {
  const milliseconds = Number(stamp);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "删除时间未知";
  return new Date(milliseconds).toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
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
  agentName = null,
  busy,
  onTagContext,
  onClose,
  visible = true,
  requestedSession,
  width,
  onWidthChange,
  onOpenSetup,
  onNotify,
  onOpenFile,
}: Props) {
  const openedHasCard = (message: ChatMessage) => Boolean(onOpenFile) && artifactPaths(message).includes(message.opened?.trim() ?? "");
  const [msgs, setMsgs] = useState<ChatMessage[]>([]);
  const [sessions, setSessions] = useState<string[]>([]);
  const [sessionMeta, setSessionMeta] = useState<ChatSessionMeta[]>([]);
  // 只存后端返回或本组件生成的合法 id，绝不会初始化为 current 文件路径。
  const [sid, setSid] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [awaitingAgent, setAwaitingAgent] = useState(false);
  const [activityNow, setActivityNow] = useState(Date.now());
  const [sendStartedAt, setSendStartedAt] = useState<number | null>(null);
  const [replyNotice, setReplyNotice] = useState<string | null>(null);
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const [selectionPreview, setSelectionPreview] = useState("");
  const [contextFields, setContextFields] = useState({ file: true, page: true, selection: true });
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const attachmentsRef = useRef<ChatAttachment[]>([]);
  attachmentsRef.current = attachments;
  const attach = useCallback((attachment: ChatAttachment | null) => {
    if (!attachment) { setAttachNotice("拖进来的内容不能作为附件。"); return; }
    const next = addAttachment(attachmentsRef.current, attachment);
    attachmentsRef.current = next.list;
    setAttachments(next.list);
    setAttachNotice(next.error);
  }, []);
  useEffect(() => subscribeChatAttachments(attach), [attach]);
  const [sessionMenu, setSessionMenu] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const [savedDraftNotice, setSavedDraftNotice] = useState<string | null>(null);
  const [renamingSession, setRenamingSession] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deletePending, setDeletePending] = useState<string | null>(null);
  const [deletedSessions, setDeletedSessions] = useState<DeletedSession[]>([]);
  const [showTrash, setShowTrash] = useState(false);
  const [restoringSession, setRestoringSession] = useState<string | null>(null);
  const [resizing, setResizing] = useState(false);
  /** 2.0 E2/E3：当前会话的 agent 任务（新的在前）。 */
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [taskPending, setTaskPending] = useState<TaskControl | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [workdirError, setWorkdirError] = useState<string | null>(null);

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
  const sendSeqRef = useRef(0);
  const selectionRef = useRef("");
  const composingRef = useRef(false);
  const lastAgentAtRef = useRef<string | null>(null);
  /** 会话刚加载的一轮消息只用来对齐基线，不触发「Agent 已回复」。 */
  const switchedSessionRef = useRef(true);
  const resizeStartRef = useRef({ x: 0, width: width ?? 360 });
  /** 当前草稿的最新值，供不能依赖 draft 的 effect 读取。 */
  const draftRef = useRef("");
  draftRef.current = draft;
  /** 只有用户真的编辑过或恢复过草稿，才允许把空内容写回本地备份。 */
  const draftTouchedRef = useRef(false);
  /** 已处理过的外部会话跳转，避免面板重新显示时重复抢占当前会话。 */
  const handledSessionRequestRef = useRef<number | null>(null);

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

  const sessionTitle = useCallback((id: string) => {
    return sessionMeta.find((item) => item.id === id)?.title || shortSession(id);
  }, [sessionMeta]);

  const patchSessionMeta = useCallback((id: string, patch: Partial<Pick<ChatSessionMeta, "title" | "pinned" | "updatedAt" | "manualTitle" | "workdirs">>) => {
    setSessionMeta(updateChatSessionMeta(id, patch));
  }, []);

  const refreshTasks = useCallback(async (id: string | null) => {
    if (!id || !SESSION_ID_RE.test(id)) { setTasks([]); return; }
    try {
      const result = await api.agentTasks(id);
      if (!deadRef.current && sidRef.current === id) setTasks(result.tasks);
    } catch {
      // 旧版宿主没有任务命令：不显示任务卡，对话照常可用。
    }
  }, []);

  useEffect(() => {
    setTasks([]);
    setTaskError(null);
    setReviewing(null);
    if (!visible || !sid) return;
    void refreshTasks(sid);
    const timer = window.setInterval(() => { void refreshTasks(sid); }, 1500);
    return () => window.clearInterval(timer);
  }, [refreshTasks, sid, visible]);

  const controlTask = useCallback(async (id: string, action: TaskControl) => {
    setTaskPending(action);
    setTaskError(null);
    try {
      await api.agentTaskControl(id, action);
      // watch 每 0.4 秒取一次控制文件；稍等再刷新，状态才会变。
      window.setTimeout(() => { void refreshTasks(sidRef.current); setTaskPending(null); }, 900);
    } catch (error) {
      setTaskError(`${{ pause: "暂停", resume: "继续", cancel: "取消" }[action]}失败：${errorMessage(error)}`);
      setTaskPending(null);
    }
  }, [refreshTasks]);

  const refreshDeletedSessions = useCallback(async () => {
    try {
      const result = await sessionTrash.list();
      const valid = result.sessions.filter((item) => SESSION_ID_RE.test(item.id) && /^\d{1,32}$/.test(item.stamp));
      setDeletedSessions(valid);
    } catch {
      // Older host builds do not expose the optional recovery commands yet.
      // The normal session manager remains usable in that case.
      setDeletedSessions([]);
    }
  }, []);

  useEffect(() => {
    if (sessionMenu) void refreshDeletedSessions();
  }, [refreshDeletedSessions, sessionMenu]);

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
      const firstUser = result.messages.find((message) => message.role === "user" && message.text.trim());
      if (firstUser) setSessionMeta(autoTitleSession(id, firstUser.text));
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
      const meta = mergeChatSessionMeta(available);
      setSessions(available);
      const ordered = [...available].sort((left, right) => {
        const a = meta.find((item) => item.id === left);
        const b = meta.find((item) => item.id === right);
        return Number(b?.pinned ?? false) - Number(a?.pinned ?? false) || (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0);
      });

      // 新会话在第一次发送成功前还没有文件，轮询不能把它抢回最新会话，
      // 也不能用后端列表覆盖掉它刚写入的「新会话」标题。
      if (draftSessionRef.current) return;
      setSessionMeta(meta);

      const selected = sidRef.current;
      const next = selected && available.includes(selected) ? selected : (ordered[0] ?? null);
      if (next !== selected) {
        // 当前会话文件已经消失（例如被 CLI 删除）：把草稿留在它自己的
        // 备份里，然后清空输入框，避免把旧会话的文字带进自动选中的新会话。
        if (selected) {
          if (draftTouchedRef.current) writeChatDraft(selected, draftRef.current);
          setDraft("");
          draftTouchedRef.current = false;
          setAwaitingAgent(false);
          setSendStartedAt(null);
          lastAgentAtRef.current = null;
          switchedSessionRef.current = true;
        }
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
    setContextFields((value) => ({ ...value, selection: true }));
  }, []);

  useEffect(() => {
    document.addEventListener("selectionchange", captureSelection);
    return () => document.removeEventListener("selectionchange", captureSelection);
  }, [captureSelection]);

  useEffect(() => {
    // 文件切换后，旧文档的选区不能悄悄挂到新文件上。
    selectionRef.current = "";
    setSelectionPreview("");
    setContextFields({ file: true, page: true, selection: true });
  }, [current]);

  useEffect(() => {
    if (!sid) {
      setSavedDraftNotice(null);
      return;
    }
    const saved = readChatDraft(sid);
    setSavedDraftNotice(saved && saved !== draft ? saved : null);
    // Only inspect when the selected session changes; typing must not resurface the old copy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  useEffect(() => {
    if (!sid || !draftTouchedRef.current) return;
    const timer = window.setTimeout(() => writeChatDraft(sid, draft), 500);
    return () => window.clearTimeout(timer);
  }, [draft, sid]);

  useEffect(() => {
    if (!sending && !awaitingAgent && !busy) return;
    setActivityNow(Date.now());
    const timer = window.setInterval(() => setActivityNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [awaitingAgent, busy, sending]);

  useEffect(() => {
    if (!awaitingAgent) return;
    const timer = window.setTimeout(() => setAwaitingAgent(false), 10 * 60 * 1000);
    return () => window.clearTimeout(timer);
  }, [awaitingAgent]);

  useEffect(() => {
    const lastAgent = [...msgs].reverse().find((message) => message.role === "agent");
    if (!lastAgent) return;
    if (switchedSessionRef.current) {
      switchedSessionRef.current = false;
      lastAgentAtRef.current = lastAgent.at;
      return;
    }
    if (lastAgent.at !== lastAgentAtRef.current && (awaitingAgent || busy || sending)) {
      lastAgentAtRef.current = lastAgent.at;
      setAwaitingAgent(false);
      setReplyNotice("Agent 已回复");
      onNotify?.("Agent 已回复");
      window.setTimeout(() => setReplyNotice(null), 2600);
      return;
    }
    lastAgentAtRef.current = lastAgent.at;
  }, [awaitingAgent, busy, msgs, onNotify, sending]);

  useEffect(() => {
    if (!requestedSession?.id || !visible) return;
    if (handledSessionRequestRef.current === requestedSession.nonce) return;
    handledSessionRequestRef.current = requestedSession.nonce;
    // 已经在目标会话里：只把面板打开，不重置等待状态或消息。
    if (requestedSession.id === sidRef.current) {
      setSessionMenu(false);
      return;
    }
    // 外部跳转同样要先保存当前会话的草稿，再清空输入框；
    // 否则上一个会话未发送的文字会被带进新会话，甚至发错对象。
    if (sidRef.current && draftTouchedRef.current) {
      writeChatDraft(sidRef.current, draftRef.current);
    }
    if (sidRef.current) {
      setDraft("");
      draftTouchedRef.current = false;
    }
    switchedSessionRef.current = true;
    draftSessionRef.current = false;
    setSessionMenu(false);
    setAwaitingAgent(false);
    setSendStartedAt(null);
    setReplyNotice(null);
    setSendError(null);
    setReadError(null);
    lastAgentAtRef.current = null;
    updateSid(requestedSession.id);
    setMsgs([]);
    void loadConversation(requestedSession.id);
  }, [loadConversation, requestedSession?.id, requestedSession?.nonce, updateSid, visible]);

  const chooseSession = useCallback(async (id: string) => {
    if (!id || !SESSION_ID_RE.test(id)) return;
    if (sidRef.current !== id) {
      // 只有用户真的编辑过才写回，否则会把目标会话已保存的草稿清空。
      if (sidRef.current && draftTouchedRef.current) writeChatDraft(sidRef.current, draftRef.current);
      if (sidRef.current) {
        setDraft("");
        draftTouchedRef.current = false;
      }
      switchedSessionRef.current = true;
      draftSessionRef.current = false;
      setAwaitingAgent(false);
      setSendStartedAt(null);
      setReplyNotice(null);
      lastAgentAtRef.current = null;
    }
    setSessionMenu(false);
    updateSid(id);
    setMsgs([]);
    setSendError(null);
    setReadError(null);
    await loadConversation(id);
  }, [loadConversation, updateSid]);

  const startNewSession = useCallback(() => {
    if (sidRef.current && draftTouchedRef.current) writeChatDraft(sidRef.current, draftRef.current);
    const id = makeSessionId();
    draftSessionRef.current = true;
    switchedSessionRef.current = true;
    lastAgentAtRef.current = null;
    updateSid(id);
    setMsgs([]);
    setDraft("");
    draftTouchedRef.current = false;
    setSendError(null);
    setReadError(null);
    setAwaitingAgent(false);
    setSendStartedAt(null);
    setReplyNotice(null);
    setSessionMenu(false);
    setSessionMeta(updateChatSessionMeta(id, { title: "新会话", updatedAt: Date.now() }));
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
    const submittedDraft = draft;
    const sendSeq = ++sendSeqRef.current;
    conversationRevisionRef.current += 1;

    const selection = contextFields.selection ? (selectionRef.current || null) : null;
    const styleTarget = document.querySelector(".doc-body, .code-view");
    const styles: Record<string, string> = {};
    if (styleTarget && contextFields.file) {
      const computed = getComputedStyle(styleTarget);
      styles.color = computed.color;
      styles.fontSize = computed.fontSize;
      styles.lineHeight = computed.lineHeight;
      styles.fontFamily = computed.fontFamily.slice(0, 90);
    }
    const submittedAttachments = attachmentsRef.current;
    // 2.0 E6：每条消息都带上会话授权的目录，watch 只把这些目录交给 agent。
    const grant = sessionWorkdirs(sessionMeta.find((item) => item.id === targetSid), current);
    const ctx = {
      ...(contextFields.file && current ? { path: current } : {}),
      ...(contextFields.file && current && contextFields.page && page > 0 ? { page } : {}),
      ...(selection ? { selection } : {}),
      ...(contextFields.file && Object.keys(styles).length ? { styles } : {}),
      ...(submittedAttachments.length ? { attachments: submittedAttachments } : {}),
      workdirs: grant.dirs,
      at: new Date().toISOString(),
    };
    onTagContext(ctx);
    setSending(true);
    setSendError(null);
    setSendStartedAt(Date.now());
    setActivityNow(Date.now());
    // 记录发送前最后一条 Agent 消息：新回复只要 at 不同就提示。
    // 新会话没有历史消息时用空串占位，避免把第一条回复当成「已读」。
    switchedSessionRef.current = false;
    lastAgentAtRef.current = [...msgs].reverse().find((message) => message.role === "agent")?.at ?? "";

    try {
      const result = await api.userSay(targetSid, text, ctx);
      if (deadRef.current || sendSeq !== sendSeqRef.current) return;
      conversationRevisionRef.current += 1;
      setSessions((items) => [result.id, ...items.filter((id) => id !== result.id)]);
      setSessionMeta(autoTitleSession(result.id, submittedDraft));
      // updatedAt 必须写进本地存储；只改 React state 会在下一次轮询合并时丢失。
      // 默认目录在第一次交给 agent 时固定下来：之后换文件不会悄悄改变授权范围，
      // 审阅写回时也按这份记录核对。
      setSessionMeta(updateChatSessionMeta(result.id, {
        updatedAt: Date.now(),
        ...(grant.isDefault && grant.dirs.length ? { workdirs: grant.dirs } : {}),
      }));
      if (agentOnline) setAwaitingAgent(true);
      // 请求返回前用户可能已切到别的会话；只在仍停留在发起会话时更新当前面板。
      if (sidRef.current === targetSid) {
        draftSessionRef.current = false;
        updateSid(result.id);
        setMsgs((items) => [...items, result.message].slice(-MAX_IN_MEMORY));
        setSelectionPreview("");
        selectionRef.current = "";
      }
      // 只清掉真正提交的那一版；等待期间新输入的草稿必须保留。
      setDraft((current) => current === submittedDraft ? "" : current);
      // 附件同理：只移除已经随这条消息发出的，等待期间新加的保留。
      const sentKeys = new Set(submittedAttachments.map(attachmentKey));
      const remaining = attachmentsRef.current.filter((item) => !sentKeys.has(attachmentKey(item)));
      attachmentsRef.current = remaining;
      setAttachments(remaining);
      setAttachNotice(null);
    } catch (error) {
      setSendError(`发送失败：${errorMessage(error)}。草稿已保留，可直接重试。`);
      setAwaitingAgent(false);
    } finally {
      if (!deadRef.current) setSending(false);
      if (!agentOnline) setSendStartedAt(null);
    }
  }, [agentOnline, contextFields, current, draft, msgs, onTagContext, page, sending, sessionMeta, updateSid]);

  /** 改会话授权的目录。还没有会话时先建一个草稿会话，目录记在它名下。 */
  const changeWorkdirs = useCallback((next: string[]) => {
    let target = sidRef.current;
    if (!target || !SESSION_ID_RE.test(target)) {
      target = makeSessionId();
      draftSessionRef.current = true;
      updateSid(target);
    }
    setWorkdirError(null);
    patchSessionMeta(target, { workdirs: next });
  }, [patchSessionMeta, updateSid]);

  const pickWorkdir = useCallback(async (dirs: string[]) => {
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "选择 agent 可以读写的目录" });
      if (typeof picked !== "string") return;
      const result = addWorkdir(dirs, picked);
      if (result.error) { setWorkdirError(result.error); return; }
      changeWorkdirs(result.dirs);
    } catch (error) {
      setWorkdirError(`选择目录失败：${errorMessage(error)}`);
    }
  }, [changeWorkdirs]);

  const dragHasAttachment = (event: React.DragEvent) => dragMayHaveAttachment(Array.from(event.dataTransfer.types ?? []));
  const onComposerDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!dragHasAttachment(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dropActive) setDropActive(true);
  };
  const onComposerDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDropActive(false);
  };
  const onComposerDrop = (event: React.DragEvent<HTMLDivElement>) => {
    setDropActive(false);
    if (!dragHasAttachment(event)) return;
    event.preventDefault();
    attach(readAttachmentDrag(event.dataTransfer, current));
  };
  const removeAttachment = (key: string) => {
    const next = attachmentsRef.current.filter((item) => attachmentKey(item) !== key);
    attachmentsRef.current = next;
    setAttachments(next);
    setAttachNotice(null);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // nativeEvent.isComposing 兼容 macOS 中文输入法，避免候选词上屏时误发。
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      if (event.nativeEvent.isComposing || composingRef.current) return;
      event.preventDefault();
      void send();
    }
  };

  const commitRename = (id: string) => {
    const title = renameValue.trim();
    if (!title) {
      setRenamingSession(null);
      return;
    }
    patchSessionMeta(id, { title, manualTitle: true, updatedAt: Date.now() });
    setRenamingSession(null);
    setRenameValue("");
  };

  const deleteSession = async (id: string) => {
    if (deletePending !== id) {
      setDeletePending(id);
      return;
    }
    setDeletePending(null);
    try {
      await api.deleteSession(id);
      const wasCurrent = sidRef.current === id;
      const remaining = sessions.filter((item) => item !== id);
      setSessions(remaining);
      // Keep the local title/pin metadata while the JSONL files are in the
      // recoverable trash. Restoring the session can then bring its label back.
      if (wasCurrent) {
        setDraft("");
        draftTouchedRef.current = false;
        if (remaining[0]) await chooseSession(remaining[0]);
        else startNewSession();
      }
      // chooseSession / startNewSession 会用切换前的 draft 再写一次备份；
      // 删除的场景要把它清掉，避免回收站里的会话还留着可恢复草稿。
      writeChatDraft(id, "");
      await refreshDeletedSessions();
      if (wasCurrent) {
        setSessionMenu(true);
        setShowTrash(true);
        setReplyNotice("当前会话已移入回收站，可在这里恢复");
        window.setTimeout(() => setReplyNotice(null), 4200);
      }
    } catch (reason) {
      setReadError(`删除会话失败：${errorMessage(reason)}`);
    }
  };

  const restoreSession = async (entry: DeletedSession) => {
    const key = `${entry.id}:${entry.stamp}`;
    if (restoringSession) return;
    setRestoringSession(key);
    setReadError(null);
    try {
      await sessionTrash.restore(entry.id, entry.stamp);
      setSessions((items) => [entry.id, ...items.filter((id) => id !== entry.id)]);
      setSessionMeta((items) => mergeChatSessionMeta([entry.id, ...items.map((item) => item.id)]));
      await refreshDeletedSessions();
      setShowTrash(false);
      await chooseSession(entry.id);
      onNotify?.("会话已恢复");
    } catch (reason) {
      setReadError(`恢复会话失败：${errorMessage(reason)}`);
    } finally {
      setRestoringSession(null);
    }
  };

  const contextFile = current ? fileName(current) : null;
  const contextPage = current && page > 0 ? page : null;
  const visibleSessionIds = sid && !sessions.includes(sid) ? [sid, ...sessions] : sessions;
  const filteredSessions = visibleSessionIds.filter((id) => {
    const needle = sessionQuery.trim().toLocaleLowerCase();
    return !needle || sessionTitle(id).toLocaleLowerCase().includes(needle) || id.toLocaleLowerCase().includes(needle);
  });
  const grant = sessionWorkdirs(sid ? sessionMeta.find((item) => item.id === sid) : undefined, current);
  const activeTask = openTask(tasks);
  const reviewTask = reviewing ? tasks.find((task) => task.id === reviewing) ?? null : null;
  const statusLabel = busy ? "正在操作" : awaitingAgent ? "等待回复" : agentOnline ? "已接入" : "未接入";
  const elapsed = sendStartedAt ? Math.max(0, Math.floor((activityNow - sendStartedAt) / 1000)) : 0;
  const activity = resizing ? null : busy
    ? "Agent 正在操作界面"
    : sending
      ? "正在提交当前上下文"
      : awaitingAgent
        ? (elapsed >= 60 ? `仍在等待 Agent · ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : `等待 Agent 处理 · ${elapsed} 秒`)
        : null;

  return (
    <aside
      className={`chat-panel${resizing ? " is-resizing" : ""}`}
      ref={panelRef}
      aria-label="Agent 对话面板"
      hidden={!visible}
      style={width ? { width } : undefined}
    >
      {onWidthChange && (
        <div
          className="chat-resize-handle"
          role="separator"
          aria-label="调整 Agent 面板宽度"
          aria-orientation="vertical"
          aria-valuenow={width}
          aria-valuemin={280}
          aria-valuemax={620}
          tabIndex={0}
          onPointerDown={(event) => {
            resizeStartRef.current = { x: event.clientX, width: width ?? 360 };
            event.currentTarget.setPointerCapture(event.pointerId);
            setResizing(true);
          }}
          onPointerMove={(event) => {
            if (!resizing) return;
            onWidthChange(Math.max(280, Math.min(620, resizeStartRef.current.width + resizeStartRef.current.x - event.clientX)));
          }}
          onPointerUp={() => setResizing(false)}
          onLostPointerCapture={() => setResizing(false)}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            onWidthChange(Math.max(280, Math.min(620, (width ?? 360) + (event.key === "ArrowLeft" ? -20 : 20))));
          }}
        />
      )}
      <div className="chat-head">
        <span className={`dot ${busy || awaitingAgent ? "busy" : agentOnline ? "on" : ""}`} aria-hidden="true" />
        <div className="chat-title-wrap">
          <strong title={sid ? sessionTitle(sid) : "Agent"}>{sid ? sessionTitle(sid) : "Agent"}</strong>
          <span className="chat-status" role="status" aria-live="polite">{statusLabel}</span>
        </div>
        {agentOnline && agentName && <AgentGuardBadge agent={agentName} compact />}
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
            <option key={id} value={id}>{sessionMeta.find((item) => item.id === id)?.pinned ? "★ " : ""}{id === sid && !sessions.includes(id) ? "新会话 · " : ""}{sessionTitle(id)}</option>
          ))}
        </select>
        <button className="chat-new-btn" type="button" onClick={startNewSession}>新会话</button>
        <button className={`chat-manage-btn${sessionMenu ? " is-on" : ""}`} type="button" aria-expanded={sessionMenu} onClick={() => setSessionMenu((value) => !value)}>管理</button>
      </div>

      {sessionMenu && (
        <div className="chat-session-manager" aria-label="会话管理">
          <div className="chat-session-manager-head">
            <input
              value={sessionQuery}
              onChange={(event) => setSessionQuery(event.target.value)}
              placeholder="搜索会话"
              aria-label="搜索会话"
              autoFocus
            />
            <button type="button" onClick={() => setSessionMenu(false)} aria-label="关闭会话管理">×</button>
          </div>
          <div className="chat-session-manager-list">
            {filteredSessions.length === 0 ? <div className="chat-session-manager-empty">还没有可管理的会话。在下方输入框发出第一条消息后，会话会出现在这里。</div> : filteredSessions.map((id) => {
              const meta = sessionMeta.find((item) => item.id === id);
              return (
                <div key={id} className={`chat-session-row${id === sid ? " is-current" : ""}`}>
                  {renamingSession === id ? (
                    <input
                      className="chat-session-rename"
                      value={renameValue}
                      onChange={(event) => setRenameValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") commitRename(id);
                        if (event.key === "Escape") setRenamingSession(null);
                      }}
                      onBlur={() => commitRename(id)}
                      autoFocus
                      aria-label="会话名称"
                    />
                  ) : (
                    <button type="button" className="chat-session-open" onClick={() => void chooseSession(id)} title={id}>
                      <strong>{sessionTitle(id)}</strong>
                      <small>{meta?.manualTitle ? "已命名" : id}</small>
                    </button>
                  )}
                  <div className="chat-session-actions">
                    <button type="button" title={meta?.pinned ? "取消置顶" : "置顶会话"} aria-label={meta?.pinned ? "取消置顶会话" : "置顶会话"} onClick={() => patchSessionMeta(id, { pinned: !meta?.pinned, updatedAt: Date.now() })}>{meta?.pinned ? "★" : "☆"}</button>
                    <button type="button" title="重命名" aria-label="重命名会话" onClick={() => { setRenamingSession(id); setRenameValue(sessionTitle(id)); }}>✎</button>
                    <button type="button" className={deletePending === id ? "is-danger" : ""} title={deletePending === id ? "再次点击确认删除" : "删除会话"} aria-label={deletePending === id ? "确认删除会话" : "删除会话"} onClick={() => void deleteSession(id)}>{deletePending === id ? "确认" : "×"}</button>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="chat-trash-toggle">
            <button type="button" onClick={() => { setShowTrash((value) => !value); void refreshDeletedSessions(); }} aria-expanded={showTrash}>
              {showTrash ? "隐藏回收站" : `回收站${deletedSessions.length ? ` · ${deletedSessions.length}` : ""}`}
            </button>
          </div>
          {showTrash && (
            <div className="chat-trash-list" aria-label="会话回收站">
              {deletedSessions.length === 0 ? <div className="chat-session-manager-empty">回收站是空的。</div> : deletedSessions.map((entry) => {
                const key = `${entry.id}:${entry.stamp}`;
                return <div className="chat-trash-row" key={key}>
                  <div><strong>{sessionMeta.find((item) => item.id === entry.id)?.title || shortSession(entry.id)}</strong><small>删除于 {formatTrashDate(entry.stamp)}</small></div>
                  <button type="button" onClick={() => void restoreSession(entry)} disabled={restoringSession !== null}>{restoringSession === key ? "恢复中…" : "恢复"}</button>
                </div>;
              })}
            </div>
          )}
          <p className="chat-session-manager-note">会话名称只保存在本机。删除会移除该会话的对话记录。</p>
        </div>
      )}

      {activity && (
        <div className="chat-activity" role="status" aria-live="polite">
          <span className="chat-activity-pulse" aria-hidden="true" />
          <span>{activity}</span>
          {awaitingAgent && <button type="button" onClick={() => { setAwaitingAgent(false); setSendStartedAt(null); }}>停止等待</button>}
        </div>
      )}
      {replyNotice && <div className="chat-reply-notice" role="status">{replyNotice}</div>}
      {activeTask && (
        <AgentTaskCard
          task={activeTask}
          canPause={!isWindows()}
          pending={taskPending}
          error={taskError}
          onControl={(action) => void controlTask(activeTask.id, action)}
          onReview={() => setReviewing(activeTask.id)}
          guard={<AgentGuardBadge agent={activeTask.agent} compact />}
        />
      )}

      <div className="chat-log" ref={logRef}>
        {!agentOnline && (
          <div className="chat-offline" role="note">
            <div className="chat-offline-title"><span className="chat-offline-dot" />Agent 未接入</div>
            <div className="chat-offline-copy">接入后，Agent 能看见当前文件、页码和选中文字。环境检查和连接测试都可以在应用里完成。</div>
            {onOpenSetup && <button type="button" className="chat-setup-primary" onClick={onOpenSetup}>打开接入向导</button>}
            <details className="chat-command-details">
              <summary>手动连接命令</summary>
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
            </details>
          </div>
        )}

        {readError && <div className="chat-read-error" role="alert">{readError}</div>}
        {msgs.length === 0 && !readError && (
          <div className="chat-empty">
            <span className="chat-empty-mark">⌁</span>
            <span>在这里描述你要处理的文件或问题。</span>
            <span>发送时会附带当前文件、页码和选中文字。</span>
            <span>可以把侧栏文件、选中的文字和笔记拖到输入框，随消息一起发送。</span>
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
            {onOpenFile && <ArtifactCards message={message} onOpen={onOpenFile} />}
            {((message.opened && !openedHasCard(message)) || message.context?.path || message.context?.page || message.context?.selection || (message.context?.attachments?.length ?? 0) > 0) && (
              <div className="chat-message-context">
                {message.opened && !openedHasCard(message) && <span className="chat-chip">已打开 · {fileName(message.opened)}</span>}
                {message.context?.path && <span className="chat-chip">文件 · {fileName(message.context.path)}</span>}
                {message.context?.page && <span className="chat-chip">第 {message.context.page} 页</span>}
                {message.context?.selection && <span className="chat-chip chat-chip-selection">选中 · {message.context.selection.slice(0, 54)}</span>}
                {Array.isArray(message.context?.attachments) && message.context.attachments.map((attachment, attachmentIndex) => {
                  const { label, text } = describeAttachment(attachment);
                  return <span key={attachmentIndex} className="chat-chip chat-chip-attachment" title={text}>附带{label} · {text.slice(0, 40)}</span>;
                })}
              </div>
            )}
          </div>
        ))}
      </div>

      <div
        className={`chat-composer${dropActive ? " is-drop-target" : ""}`}
        onDragOver={onComposerDragOver}
        onDragLeave={onComposerDragLeave}
        onDrop={onComposerDrop}
      >
        {dropActive && <div className="chat-drop-hint" aria-hidden="true">松开鼠标，作为附件随下一条消息发送</div>}
        {attachments.length > 0 && (
          <section className="chat-attachments" aria-label="本次将附带的内容">
            <div className="chat-attachments-head">
              <span>发送时将附带 {attachments.length} 项</span>
              <button type="button" onClick={() => { attachmentsRef.current = []; setAttachments([]); setAttachNotice(null); }}>全部移除</button>
            </div>
            <ul>
              {attachments.map((attachment) => {
                const key = attachmentKey(attachment);
                const { label, text } = describeAttachment(attachment);
                return (
                  <li key={key} title={attachment.kind === "file" ? attachment.path : text}>
                    <span className="chat-attachment-label">{label}</span>
                    <span className="chat-attachment-text">{text}</span>
                    <button type="button" onClick={() => removeAttachment(key)} aria-label={`移除附件：${label} ${text.slice(0, 30)}`}>×</button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        {attachNotice && <div className="chat-attach-notice" role="status">{attachNotice}</div>}
        <div className="chat-workdirs" role="group" aria-label="Agent 可以读写的目录">
          <span className="chat-workdirs-label">可读写目录</span>
          {grant.dirs.length === 0 && (
            <span className="chat-workdirs-none">未授权 · agent 只能在任务输出目录里写文件</span>
          )}
          {grant.dirs.map((dir) => (
            <span key={dir} className="chat-workdir-chip" title={dir}>
              <span>{fileName(dir)}</span>
              {grant.isDefault && <small>当前文件所在目录</small>}
              <button
                type="button"
                onClick={() => changeWorkdirs(grant.dirs.filter((item) => item !== dir))}
                aria-label={`取消授权目录 ${dir}`}
              >×</button>
            </span>
          ))}
          <button type="button" className="chat-context-add" onClick={() => void pickWorkdir(grant.dirs)}>＋ 目录</button>
          {workdirError && <span className="chat-workdirs-error" role="alert">{workdirError}</span>}
        </div>
        {savedDraftNotice && (
          <div className="chat-draft-notice">
            <span>发现上次未发送的草稿</span>
            <button type="button" onClick={() => { setDraft(savedDraftNotice); draftTouchedRef.current = true; setSavedDraftNotice(null); textareaRef.current?.focus(); }}>恢复</button>
            <button type="button" aria-label="忽略上次草稿" onClick={() => { if (sid) writeChatDraft(sid, ""); setSavedDraftNotice(null); }}>×</button>
          </div>
        )}
        {(contextFile || contextPage || selectionPreview) && (
          <div className="chat-context-row" aria-label="本次消息上下文">
            {contextFields.file && contextFile ? (
              <span className="chat-context-chip" title={current ?? undefined}>
                文件 · {contextFile}
                <button type="button" onClick={() => setContextFields((value) => ({ ...value, file: false, page: false, selection: false }))} aria-label="移除文件上下文">×</button>
              </span>
            ) : contextFile ? (
              <button type="button" className="chat-context-add" onClick={() => setContextFields((value) => ({ ...value, file: true }))}>＋ 文件</button>
            ) : null}
            {contextFields.file && contextPage ? (
              <span className="chat-context-chip">
                第 {contextPage} 页
                <button type="button" onClick={() => setContextFields((value) => ({ ...value, page: false }))} aria-label="移除页码上下文">×</button>
              </span>
            ) : contextPage ? (
              <button type="button" className="chat-context-add" onClick={() => setContextFields((value) => ({ ...value, file: true, page: true }))}>＋ 页码</button>
            ) : null}
            {contextFields.file && contextFields.selection && selectionPreview ? (
              <span className="chat-context-chip chat-context-selection" title={selectionPreview}>
                选中 · {selectionPreview.slice(0, 42)}
                <button type="button" onClick={() => setContextFields((value) => ({ ...value, selection: false }))} aria-label="移除选中文字上下文">×</button>
              </span>
            ) : selectionPreview ? (
              <button type="button" className="chat-context-add" onClick={() => setContextFields((value) => ({ ...value, file: true, selection: true }))}>＋ 选中文字</button>
            ) : null}
            {contextFields.file && !selectionPreview && selectionRef.current && (
              <button type="button" className="chat-context-add" onClick={() => { setSelectionPreview(selectionRef.current); setContextFields((value) => ({ ...value, selection: true })); }}>＋ 当前选中</button>
            )}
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
            placeholder={`${activeTask ? "追加说明，交给当前任务" : "说点什么"}…（${isWindows() ? shortcutLabel("⌘↵") : "⌘↵ / Ctrl↵"} 发送）`}
            aria-label="发送给 Agent 的消息"
            aria-keyshortcuts="Control+Enter Meta+Enter"
            onPointerDown={captureSelection}
            onChange={(event) => { draftTouchedRef.current = true; setDraft(event.target.value); if (sendError) setSendError(null); }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={handleKeyDown}
          />
          <button className="chat-send" type="button" onClick={() => void send()} disabled={!draft.trim() || sending}>
            {sending ? "发送中" : "发送"}
          </button>
        </div>
      </div>
      {reviewTask && (
        <AgentReview
          task={reviewTask}
          authorized={grant.dirs}
          onClose={() => setReviewing(null)}
          onFinished={(message) => {
            setReviewing(null);
            setReplyNotice(message);
            window.setTimeout(() => setReplyNotice((value) => value === message ? null : value), 5200);
            void refreshTasks(sidRef.current);
          }}
        />
      )}
    </aside>
  );
}
