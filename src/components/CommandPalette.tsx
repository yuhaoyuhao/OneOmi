import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { shortcutLabel } from "../lib/platform";
import { readAnnotations, type Annotation } from "../lib/annotations";
import { mergeChatSessionMeta, readChatSessionMeta, type ChatSessionMeta } from "../lib/chatSessions";
import { bodySearchDetail, searchBody, type BodySearchResult } from "../lib/bodySearch";
import type { ReadingRecord } from "../lib/readingProgress";
import type { SidebarState, TagsState } from "../lib/types";
import { useFocusTrap } from "../lib/useFocusTrap";
import { attachmentFromAnnotation, attachmentFromBodyResult, type ChatAttachment } from "../lib/chatAttachments";
import "./command-palette.css";

export interface CommandPaletteProps {
  open: boolean;
  sidebar: SidebarState;
  tags: TagsState;
  reading: ReadingRecord[];
  onClose: () => void;
  onOpenPath: (path: string) => void;
  /** Optional precise jump for a body hit. The path fallback keeps older hosts working. */
  onOpenBodyResult?: (result: BodySearchResult) => void;
  currentPath?: string;
  onOpenNotes: (query?: string) => void;
  onOpenKnowledge: () => void;
  onOpenChat: (sessionId?: string) => void;
  onNew: () => void;
  onPickFile: () => void;
  onOpenFolder: () => void;
  onOpenSettings: () => void;
  onOpenAgentSetup: () => void;
  onOpenModelSettings?: () => void;
  onOpenDataBackup?: () => void;
  onCheckUpdate?: () => void;
  onOpenLibraryQa?: () => void;
  /** 和当前文档对话；没有可对话的文档时宿主不传。 */
  onOpenDocChat?: () => void;
  onOpenPresets?: () => void;
  /** 今日复习（2.0 B4）。 */
  onOpenReview?: () => void;
  /** 工作室：摘要、测验与闪卡（2.0 C1）。 */
  onOpenStudio?: () => void;
  /** 当前文档的导图（2.0 B3）；当前文档没有章节结构可读时宿主不传。 */
  onOpenMindmap?: () => void;
  /** ⌥↵ 或 ⌥ 点击：把文件、笔记、正文结果交给 Agent 对话作为附件。 */
  onAttachToChat?: (attachment: ChatAttachment) => void;
  onShowShortcuts: () => void;
  onToggleSidebar: () => void;
  onToggleFocus: () => void;
}

type ResultKind = "file" | "body" | "note" | "knowledge" | "session" | "command";
type SearchScope = "all" | "body" | "metadata";

interface ResultItem {
  id: string;
  kind: ResultKind;
  title: string;
  detail?: string;
  keywords?: string;
  action: () => void;
  /** 可以作为附件交给 Agent 对话的结果才有。 */
  attachment?: ChatAttachment | null;
}

const KIND_LABELS: Record<ResultKind, string> = {
  command: "操作",
  file: "文件",
  body: "正文",
  note: "我的笔记",
  knowledge: "知识库",
  session: "Agent 会话",
};

function normalize(value: string): string {
  return value.toLocaleLowerCase().trim();
}

function Highlight({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  if (!needle) return <>{text}</>;
  const at = text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark>{text.slice(at, at + needle.length)}</mark>{text.slice(at + needle.length)}</>;
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export function CommandPalette({
  open,
  sidebar,
  tags,
  reading,
  onClose,
  onOpenPath,
  onOpenBodyResult,
  currentPath,
  onOpenNotes,
  onOpenKnowledge,
  onOpenChat,
  onNew,
  onPickFile,
  onOpenFolder,
  onOpenSettings,
  onOpenAgentSetup,
  onOpenModelSettings,
  onOpenDataBackup,
  onCheckUpdate,
  onOpenLibraryQa,
  onOpenReview,
  onOpenStudio,
  onOpenMindmap,
  onOpenDocChat,
  onOpenPresets,
  onAttachToChat,
  onShowShortcuts,
  onToggleSidebar,
  onToggleFocus,
}: CommandPaletteProps) {
  const panelRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<SearchScope>("all");
  const [active, setActive] = useState(0);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [knowledge, setKnowledge] = useState<Array<{ id: string; name: string; path: string }>>([]);
  const [sessions, setSessions] = useState<ChatSessionMeta[]>([]);
  const [bodyResults, setBodyResults] = useState<BodySearchResult[]>([]);
  const [bodySearchState, setBodySearchState] = useState<"idle" | "searching" | "ready" | "unavailable" | "error">("idle");
  const [bodySearchMessage, setBodySearchMessage] = useState<string | null>(null);
  const [bodySearchRevision, setBodySearchRevision] = useState(0);
  const bodySearchGeneration = useRef(0);

  useFocusTrap(panelRef, open, onClose);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setScope("all");
    setActive(0);
    setBodyResults([]);
    setBodySearchState("idle");
    setBodySearchMessage(null);
    let dead = false;
    void readAnnotations().then((items) => { if (!dead) setAnnotations(items); }).catch(() => {});
    void api.knowledgeDocuments().then((items) => {
      if (!dead) setKnowledge(items.map((item) => ({ id: item.id, name: item.name, path: item.path })));
    }).catch(() => {});
    void api.listSessions().then(({ sessions: ids }) => {
      if (dead) return;
      // 只显示后端真实存在的会话；本地元数据只用来补标题/置顶。
      setSessions(mergeChatSessionMeta(ids));
    }).catch(() => { if (!dead) setSessions(readChatSessionMeta()); });
    return () => { dead = true; };
  }, [open]);

  useEffect(() => {
    const trimmed = query.trim();
    const generation = ++bodySearchGeneration.current;
    if (!open || scope === "metadata" || trimmed.length < 1) {
      setBodyResults([]);
      setBodySearchState("idle");
      setBodySearchMessage(null);
      return;
    }
    setBodyResults([]);
    setBodySearchState("searching");
    setBodySearchMessage(null);
    const timer = window.setTimeout(() => {
      void searchBody(trimmed, currentPath).then((response) => {
        if (generation !== bodySearchGeneration.current) return;
        setBodyResults(response.results);
        setBodySearchState(response.status);
        setBodySearchMessage(response.status === "unavailable" ? response.reason : response.warning ?? null);
      }).catch((reason: unknown) => {
        if (generation !== bodySearchGeneration.current) return;
        setBodyResults([]);
        setBodySearchState("error");
        setBodySearchMessage(String((reason as { message?: unknown })?.message ?? reason).replace(/^Error:\s*/i, ""));
      });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [bodySearchRevision, currentPath, open, query, scope]);

  const allFiles = useMemo(() => {
    const seen = new Set<string>();
    const paths: string[] = [];
    const add = (path: string) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      paths.push(path);
    };
    sidebar.recent.forEach(add);
    sidebar.pinned.forEach(add);
    sidebar.folders.forEach((folder) => (folder.files ?? []).forEach(add));
    Object.keys(tags.files ?? {}).forEach(add);
    reading.forEach((record) => add(record.path));
    return paths;
  }, [reading, sidebar, tags.files]);

  const commands = useMemo<ResultItem[]>(() => [
    { id: "cmd-open", kind: "command", title: "打开文件…", detail: "从本机选择文件", keywords: "open file 文件", action: () => { onClose(); onPickFile(); } },
    { id: "cmd-folder", kind: "command", title: "打开文件夹…", detail: "把整个目录放进工作台", keywords: "folder directory 文件夹 目录", action: () => { onClose(); onOpenFolder(); } },
    { id: "cmd-new", kind: "command", title: "新建 Markdown", detail: "记录一个想法", keywords: "new markdown 新建", action: () => { onClose(); onNew(); } },
    { id: "cmd-notes", kind: "command", title: "打开我的笔记", detail: "标注、卡片、理解检查与修订", keywords: "notes cards 笔记 卡片 标注", action: () => { onClose(); onOpenNotes(); } },
    ...(onOpenReview ? [{ id: "cmd-review", kind: "command" as const, title: "今日复习", detail: "逐张遮挡回忆，记录保存在本机", keywords: "review flashcard recall 复习 闪卡 卡片 回忆", action: () => { onClose(); onOpenReview(); } }] : []),
    ...(onOpenStudio ? [{ id: "cmd-studio", kind: "command" as const, title: "摘要、测验与闪卡", detail: "工作室：按范围生成，结果带出处", keywords: "studio summary quiz flashcard 工作室 摘要 测验 闪卡", action: () => { onClose(); onOpenStudio(); } }] : []),
    ...(onOpenMindmap ? [{ id: "cmd-mindmap", kind: "command" as const, title: "当前文档的导图", detail: "按章节整理本篇摘录，可导出 XMind", keywords: "mindmap outline xmind 导图 思维导图 大纲 章节", action: () => { onClose(); onOpenMindmap(); } }] : []),
    { id: "cmd-knowledge", kind: "command", title: "打开本地知识库", keywords: "knowledge 知识库 索引", action: () => { onClose(); onOpenKnowledge(); } },
    { id: "cmd-agent", kind: "command", title: "与 Agent 对话", detail: "带着当前文件上下文提问", keywords: "agent ai chat 对话 ai", action: () => { onClose(); onOpenChat(); } },
    { id: "cmd-agent-setup", kind: "command", title: "设置 Agent 接入", detail: "检测并连接本机 Agent", keywords: "agent setup connect 接入 安装", action: () => { onClose(); onOpenAgentSetup(); } },
    ...(onOpenLibraryQa ? [{ id: "cmd-library-qa", kind: "command" as const, title: "全库问答", detail: "在知识库里找证据，带出处回答", keywords: "library qa ask question knowledge 问答 提问 知识库 出处", action: () => { onClose(); onOpenLibraryQa(); } }] : []),
    ...(onOpenDocChat ? [{ id: "cmd-doc-chat", kind: "command" as const, title: "文档对话", detail: "和当前文档连续对话，回答带出处", keywords: "document chat ask question 文档 对话 提问 问这篇", action: () => { onClose(); onOpenDocChat(); } }] : []),
    ...(onOpenPresets ? [{ id: "cmd-presets", kind: "command" as const, title: "编辑预设动作", detail: "解释、总结、翻译等一键提问", keywords: "preset prompt action 预设 动作 提示词 解释 翻译 总结", action: () => { onClose(); onOpenPresets(); } }] : []),
    ...(onOpenModelSettings ? [{ id: "cmd-model-settings", kind: "command" as const, title: "模型设置", detail: "Codex、API key 或本机模型", keywords: "model api key ollama lm studio claude openai 模型 密钥", action: () => { onClose(); onOpenModelSettings(); } }] : []),
    ...(onOpenDataBackup ? [{ id: "cmd-data-backup", kind: "command" as const, title: "导出与恢复数据", detail: "标注、卡片、复习记录与会话", keywords: "backup export restore 备份 导出 恢复 迁移", action: () => { onClose(); onOpenDataBackup(); } }] : []),
    ...(onCheckUpdate ? [{ id: "cmd-check-update", kind: "command" as const, title: "检查更新", detail: "只请求版本清单，校验签名后再安装", keywords: "update upgrade version 更新 升级 版本", action: () => { onClose(); onCheckUpdate(); } }] : []),
    { id: "cmd-sidebar", kind: "command", title: "显示或隐藏侧栏", keywords: "sidebar layout 侧栏", action: () => { onClose(); onToggleSidebar(); } },
    { id: "cmd-focus", kind: "command", title: "切换专注阅读", detail: "收起侧栏、面板与浮动控件", keywords: "focus zen 专注", action: () => { onClose(); onToggleFocus(); } },
    { id: "cmd-settings", kind: "command", title: "外观与设置", keywords: "settings theme 设置 主题", action: () => { onClose(); onOpenSettings(); } },
    { id: "cmd-shortcuts", kind: "command", title: "查看全部快捷键", keywords: "shortcut keyboard 快捷键", action: () => { onClose(); onShowShortcuts(); } },
  ], [onClose, onNew, onOpenAgentSetup, onOpenChat, onOpenFolder, onOpenKnowledge, onOpenLibraryQa, onOpenDocChat, onOpenModelSettings, onOpenDataBackup, onCheckUpdate, onOpenNotes, onOpenPresets, onOpenReview, onOpenStudio, onOpenMindmap, onOpenSettings, onPickFile, onShowShortcuts, onToggleFocus, onToggleSidebar]);

  const items = useMemo<ResultItem[]>(() => {
    const needle = normalize(query);
    const matches = (values: Array<string | undefined>) => !needle || values.some((value) => normalize(value ?? "").includes(needle));
    const fileItems = allFiles
      .filter((path) => matches([path, basename(path), ...(tags.files[path]?.tags ?? [])]))
      .slice(0, needle ? 10 : 6)
      .map<ResultItem>((path) => ({
        id: `file:${path}`,
        kind: "file",
        title: basename(path),
        detail: path,
        keywords: (tags.files[path]?.tags ?? []).join(" "),
        action: () => { onClose(); onOpenPath(path); },
        attachment: { kind: "file", path },
      }));
    const noteItems = annotations
      .filter((item) => matches([item.quote, item.note, item.path, basename(item.path)]))
      .slice(0, needle ? 8 : 0)
      .map<ResultItem>((item) => ({
        id: `note:${item.id}`,
        kind: "note",
        title: item.note.trim() || item.quote,
        detail: `${basename(item.path)}${item.isCard ? " · 卡片" : " · 标注"}`,
        keywords: item.quote,
        action: () => { onClose(); onOpenNotes(item.note.trim() || item.quote); },
        attachment: attachmentFromAnnotation(item),
      }));
    const knowledgeItems = knowledge
      .filter((item) => matches([item.name, item.path]))
      .slice(0, needle ? 6 : 0)
      .map<ResultItem>((item) => ({
        id: `knowledge:${item.id}`,
        kind: "knowledge",
        title: item.name,
        detail: item.path,
        action: () => { onClose(); onOpenPath(item.path); },
        attachment: { kind: "file", path: item.path },
      }));
    const sessionItems = sessions
      .filter((item) => matches([item.title, item.id]))
      .slice(0, needle ? 6 : 0)
      .map<ResultItem>((item) => ({
        id: `session:${item.id}`,
        kind: "session",
        title: item.title || item.id,
        detail: item.id,
        action: () => { onClose(); onOpenChat(item.id); },
      }));
    const bodyItems = bodyResults
      .map<ResultItem>((item) => ({
        id: `body:${item.id}`,
        kind: "body",
        title: item.quote || item.text,
        detail: bodySearchDetail(item),
        keywords: `${item.path} ${item.section ?? ""}`,
        action: () => {
          onClose();
          if (onOpenBodyResult) onOpenBodyResult(item);
          else onOpenPath(item.path);
        },
        attachment: attachmentFromBodyResult(item),
      }));
    const commandItems = commands.filter((item) => matches([item.title, item.detail, item.keywords]));
    const metadataItems = [
      ...commandItems.slice(0, needle ? 5 : commands.length),
      ...fileItems,
      ...noteItems,
      ...knowledgeItems,
      ...sessionItems,
    ];
    return scope === "body"
      ? bodyItems
      : scope === "metadata"
        ? metadataItems
        : [...metadataItems, ...bodyItems];
  }, [allFiles, annotations, bodyResults, commands, knowledge, onClose, onOpenBodyResult, onOpenChat, onOpenNotes, onOpenPath, query, scope, sessions, tags.files]);

  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-result-index="${active}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const groups = items.reduce<Record<string, Array<{ item: ResultItem; index: number }>>>((acc, item, index) => {
    (acc[item.kind] ??= []).push({ item, index });
    return acc;
  }, {});
  const order: ResultKind[] = ["command", "file", "body", "note", "knowledge", "session"];

  const attachItem = (item: ResultItem): boolean => {
    if (!onAttachToChat || !item.attachment) return false;
    onClose();
    onAttachToChat(item.attachment);
    return true;
  };
  const run = (item: ResultItem, attach = false) => {
    if (attach && attachItem(item)) return;
    item.action();
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((value) => Math.min(items.length - 1, value + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((value) => Math.max(0, value - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = items[active];
      if (item) run(item, event.altKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  return (
    <div className="command-mask" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section ref={panelRef} className="command-palette" role="dialog" aria-modal="true" aria-label="全局搜索" tabIndex={-1}>
        <div className="command-search">
          <span className="command-icon" aria-hidden="true">⌕</span>
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="搜索文件、笔记、知识库、会话或操作"
            aria-label="全局搜索"
            aria-controls="command-results"
            aria-activedescendant={items[active] ? `command-result-${active}` : undefined}
          />
          {query ? <button type="button" className="command-clear" onClick={() => setQuery("")} aria-label="清空搜索">×</button> : <kbd>{shortcutLabel("⌘K")}</kbd>}
        </div>
        <div className="command-scope-tabs" role="tablist" aria-label="搜索范围">
          {([['all', '全部'], ['body', '正文'], ['metadata', '文件与操作']] as const).map(([value, label]) => (
            <button
              type="button"
              key={value}
              role="tab"
              aria-selected={scope === value}
              className={scope === value ? "is-active" : ""}
              onClick={() => { setScope(value); setActive(0); }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="command-results" id="command-results" role="listbox" aria-label="搜索结果" ref={listRef}>
          {items.length === 0 && !(scope !== "metadata" && query.trim().length >= 1) ? (
            <div className="command-empty">
              <strong>没有找到“{query}”</strong>
              <span>可以试试文件名、原文片段、标签或直接输入“打开”“笔记”“Agent”。</span>
            </div>
          ) : order.map((kind) => {
            const group = groups[kind];
            if (!group?.length) return null;
            return (
              <section className="command-group" key={kind} aria-label={KIND_LABELS[kind]}>
                <h2>{KIND_LABELS[kind]}</h2>
                {group.map(({ item, index }) => (
                  <button
                    type="button"
                    key={item.id}
                    id={`command-result-${index}`}
                    data-result-index={index}
                    role="option"
                    aria-selected={active === index}
                    className={`command-result${active === index ? " is-active" : ""}`}
                    onMouseEnter={() => setActive(index)}
                    onClick={(event) => run(item, event.altKey)}
                  >
                    <span className={`command-result-kind is-${item.kind}`} aria-hidden="true">
                      {kind === "command" ? "⌘" : kind === "file" ? "▤" : kind === "body" ? "⌕" : kind === "note" ? "✎" : kind === "knowledge" ? "◫" : "⌁"}
                    </span>
                    <span className="command-result-copy">
                      <span className="command-result-title"><Highlight text={item.title} query={query} /></span>
                      {item.detail && <span className="command-result-detail" title={item.detail}><Highlight text={item.detail} query={query} /></span>}
                    </span>
                    {active === index && <span className="command-enter">↵</span>}
                  </button>
                ))}
              </section>
            );
          })}
          {scope !== "metadata" && query.trim().length >= 1 && bodySearchState === "searching" && (
            <section className="command-group command-body-status" aria-label="正文搜索">
              <h2>正文</h2>
              <div className="command-status-row" role="status"><span className="spin" />正在搜索已建立索引的正文…</div>
            </section>
          )}
          {scope !== "metadata" && query.trim().length >= 1 && bodySearchState === "unavailable" && (
            <section className="command-group command-body-status" aria-label="正文搜索">
              <h2>正文</h2>
              <div className="command-status-row"><span>{bodySearchMessage ?? "还没有可搜索的本地正文索引"}</span><button type="button" onClick={() => { onClose(); onOpenKnowledge(); }}>去建立索引</button></div>
            </section>
          )}
          {scope !== "metadata" && query.trim().length >= 1 && bodySearchState === "error" && (
            <section className="command-group command-body-status" aria-label="正文搜索">
              <h2>正文</h2>
              <div className="command-status-row" role="alert"><span>正文搜索失败：{bodySearchMessage ?? "未知错误"}</span><button type="button" onClick={() => setBodySearchRevision((value) => value + 1)}>重试</button></div>
            </section>
          )}
          {scope !== "metadata" && query.trim().length >= 1 && bodySearchState === "ready" && bodySearchMessage && (
            <section className="command-group command-body-status" aria-label="正文搜索状态">
              <h2>正文</h2>
              <div className="command-status-row" role="status">{bodySearchMessage}</div>
            </section>
          )}
          {scope !== "metadata" && query.trim().length >= 1 && bodySearchState === "ready" && bodyResults.length === 0 && !bodySearchMessage && (
            <section className="command-group command-body-status" aria-label="正文搜索">
              <h2>正文</h2>
              <div className="command-status-row">正文里没有找到“{query.trim()}”</div>
            </section>
          )}
        </div>

        <footer className="command-footer">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>↵</kbd> 打开</span>
          {onAttachToChat && items[active]?.attachment && <span><kbd>{shortcutLabel("⌥↵")}</kbd> 加到 Agent 对话</span>}
          <span><kbd>Esc</kbd> 关闭</span>
          <span className="command-scope">搜索范围：{scope === "body" ? "正文" : scope === "metadata" ? "文件与操作" : "全部"}</span>
        </footer>
      </section>
    </div>
  );
}
