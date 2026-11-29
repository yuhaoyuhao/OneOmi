import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { LEFT_WIDTH, limitLeftWidth } from "../lib/workspaceLayout";
import { extIcon } from "../lib/display";
import { basename, dirname, separatorOf, stripVerbatimPrefix } from "../lib/paths";
import { shortcutLabel } from "../lib/platform";

/** 由构建期注入；测试里没有这个全局，回落到不带版本号。 */
const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";

export type Theme = "light" | "dark" | "system";

export function Icon({ name, size = 18 }: { name: "sidebar" | "plus" | "settings" | "folder" | "file" | "arrow" | "ear" | "home" | "cards"; size?: number }) {
  const paths: Record<typeof name, ReactNode> = {
    sidebar: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16" /></>,
    cards: <><rect x="6" y="6" width="15" height="15" rx="2" /><path d="M16 3H5a2 2 0 0 0-2 2v11M10 11h7M10 15h5" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    settings: <><path d="m10 3-.7 2.2-2 .9-2.2-.7-2 3.4 1.6 1.7v2.4L3.1 15l2 3.4 2.2-.7 2 .9L10 21h4l.7-2.4 2-.9 2.2.7 2-3.4-1.6-2.1v-2.4l1.6-1.7-2-3.4-2.2.7-2-.9L14 3Z" /><circle cx="12" cy="12" r="3" /></>,
    folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10H3Z" />,
    file: <><path d="M6 3h8l4 4v14H6Z" /><path d="M14 3v5h4M9 12h6M9 16h6" /></>,
    arrow: <path d="m9 5 7 7-7 7" />,
    home: <><path d="m3 10 9-7 9 7M5 9v12h14V9M9 21v-8h6v8" /></>,
    ear: <><path d="M6 10a6 6 0 0 1 12 0c0 4-4 4-4 8a3 3 0 0 1-6 0" /><path d="M9 10a3 3 0 0 1 6 0c0 2-3 2-3 5" /></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

/** 首页标题旁的日期，例如「11月18日 星期三」。 */
export function homeDateLabel(now: Date): string {
  return now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
}

/**
 * 首页（2.0 F1）。读过文件以后是资料库首页：今日复习、知识库、继续阅读、最近标注、最近产物；
 * 第一次打开时仍是欢迎页，看板放在入口按钮下面。
 */
export function Home({ recent, onOpen, onResume, onPick, onFolder, onNew, dashboard, children }: {
  recent: string[]; onOpen: (path: string) => void; onResume?: (path: string) => void; onPick: () => void; onFolder: () => void; onNew: () => void; dashboard?: ReactNode; children?: ReactNode;
}) {
  const returning = recent.length > 0;
  const actions = <div className={`welcome-actions${returning ? " is-row" : ""}`}>
    <button onClick={onPick}><Icon name="file" size={returning ? 18 : 23} /><span>打开文件<small>文档、图片、代码与更多格式</small></span><kbd>{shortcutLabel("⌘ O")}</kbd></button>
    <button onClick={onNew}><Icon name="plus" size={returning ? 18 : 23} /><span>写点什么<small>新建 Markdown，记录一个想法</small></span><kbd>{shortcutLabel("⌘ N")}</kbd></button>
    <button onClick={onFolder}><Icon name="folder" size={returning ? 18 : 23} /><span>打开文件夹<small>把本地资料整理到工作台</small></span><Icon name="arrow" size={14} /></button>
  </div>;
  const continueReading = returning ? <div className="welcome-recent"><h2>继续阅读</h2>{recent.slice(0, 5).map(path => <button key={path} onClick={() => (onResume ?? onOpen)(path)} title={path}>
    <span className="file-type">{extIcon(path.split(".").pop() ?? "")}</span><span>{basename(path) || path}<small>{dirname(path) === "." ? "" : dirname(path)}</small></span><Icon name="arrow" size={14} />
  </button>)}</div> : <div className="welcome-empty"><strong>从第一份资料开始</strong><span>打开文件后，最近阅读和进度会出现在这里。也可以把文件直接拖进窗口。</span></div>;
  if (returning) {
    return <div className="welcome-scroll">{children}<section className="welcome is-home">
      <header className="home-head"><h1>One<span>Omi</span></h1><p>{homeDateLabel(new Date())}</p></header>
      {dashboard}
      {continueReading}
      {actions}
      <footer>本地文件 · 离线阅读 · 按需连接 AI</footer>
    </section></div>;
  }
  return <div className="welcome-scroll">{children}<section className="welcome">
    <div className="welcome-kicker">OPEN ANYTHING · MAKE IT YOURS</div>
    <h1>Welcome to <span>OneOmi</span></h1>
    <p className="welcome-subtitle">你的文件，你的想法。都在这里。</p>
    <div className="welcome-rule" />
    {actions}
    <p className="drop-hint">也可以将文件或文件夹直接拖到窗口中</p>
    {continueReading}
    {dashboard}
    <footer>本地文件 · 离线阅读 · 按需连接 AI</footer>
  </section></div>;
}

export function PathBreadcrumb({ path, folder = false }: { path: string; folder?: boolean }) {
  const shown = stripVerbatimPrefix(path);
  const sep = separatorOf(shown);
  const name = basename(shown) || shown;
  const parent = dirname(shown) === "." ? "" : dirname(shown);
  const parentParts = parent.split(/[\\/]/).filter(Boolean);
  const parentShort = parentParts.length > 2 ? `…${sep}${parentParts.slice(-2).join(sep)}` : parent;
  return (
    <span className="crumb path-breadcrumb" title={path}>
      <Icon name={folder ? "folder" : "file"} size={13} />
      {parentShort && <span className="path-breadcrumb-parent">{parentShort}{/[\\/]$/.test(parentShort) ? "" : sep}</span>}
      <strong className="path-breadcrumb-name">{name}</strong>
    </span>
  );
}

export function Settings({ theme, onTheme, onClose, onVersions, onDataBackup, onCheckUpdate, onAgentSetup, onModelSettings, onShortcuts, onKnowledge, onNotes, onFocusMode, focusMode }: {
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onClose: () => void;
  onVersions: () => void;
  onDataBackup?: () => void;
  onCheckUpdate?: () => void;
  onAgentSetup?: () => void;
  onModelSettings?: () => void;
  onShortcuts?: () => void;
  onKnowledge?: () => void;
  onNotes?: () => void;
  onFocusMode?: () => void;
  focusMode?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const click = (e: PointerEvent) => { if (e.target instanceof Node && !ref.current?.contains(e.target) && !(e.target instanceof Element && e.target.closest('[aria-label="设置"]'))) onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", click);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", click); document.removeEventListener("keydown", key); };
  }, [onClose]);
  return <div className="settings-popover" role="dialog" aria-label="外观与设置" ref={ref} tabIndex={-1}>
    <div className="settings-heading">设置<button className="tool-btn" onClick={onClose} aria-label="关闭设置">×</button></div>
    <section className="settings-section">
      <p>外观</p>
      <div className="theme-options">{([['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] satisfies [Theme, string][]).map(([value, label]) => <button key={value} aria-pressed={theme === value} onClick={() => onTheme(value)}>{label}</button>)}</div>
    </section>
    <section className="settings-section">
      <p>工作台</p>
      {onFocusMode && <button className="settings-row" onClick={onFocusMode}>{focusMode ? "退出专注阅读" : "进入专注阅读"}<kbd>{shortcutLabel("⌘⇧F")}</kbd></button>}
      {onKnowledge && <button className="settings-row" onClick={onKnowledge}>本地知识库<Icon name="arrow" size={13} /></button>}
      {onNotes && <button className="settings-row" onClick={onNotes}>我的笔记<Icon name="arrow" size={13} /></button>}
      <button className="settings-row" onClick={onVersions}>文件分组与标签的版本历史<Icon name="arrow" size={13} /></button>
      {onDataBackup && <button className="settings-row" onClick={onDataBackup}>导出与恢复数据（标注、卡片、复习、会话）<Icon name="arrow" size={13} /></button>}
    </section>
    <section className="settings-section">
      <p>AI 与隐私</p>
      {onModelSettings && <button className="settings-row" onClick={onModelSettings}>模型设置（Codex、API key、本机模型）<Icon name="arrow" size={13} /></button>}
      {onAgentSetup && <button className="settings-row" onClick={onAgentSetup}>Agent 接入与连接检查<Icon name="arrow" size={13} /></button>}
      <div className="settings-privacy"><strong>资料留在本机</strong><span>文件、标注和知识库默认不离开设备；只有你主动发起检查时，才会把当时展示的证据发送到你在模型设置里选的服务。</span></div>
    </section>
    <section className="settings-section">
      <p>快捷键</p>
      <div className="settings-shortcuts"><span>全局搜索<kbd>{shortcutLabel("⌘ K")}</kbd></span><span>打开文件<kbd>{shortcutLabel("⌘ O")}</kbd></span><span>新建文档<kbd>{shortcutLabel("⌘ N")}</kbd></span><span>显示侧栏<kbd>{shortcutLabel("⌘ B")}</kbd></span><span>保存文档<kbd>{shortcutLabel("⌘ S")}</kbd></span></div>
      {onShortcuts && <button className="settings-row settings-all-shortcuts" onClick={onShortcuts}>查看全部快捷键<Icon name="arrow" size={13} /></button>}
    </section>
    {onCheckUpdate && <section className="settings-section">
      <p>更新</p>
      <button className="settings-row" onClick={onCheckUpdate}>检查更新（只在点击时联网）<Icon name="arrow" size={13} /></button>
    </section>}
    <footer>{APP_VERSION ? `OneOmi ${APP_VERSION}` : "OneOmi"} · 本地工作台</footer>
  </div>;
}

export function ResizeHandle({ width, onChange }: { width: number; onChange: (width: number) => void }) {
  const [dragging, setDragging] = useState(false);
  const startRef = useRef({ x: 0, width });
  return <div className={`sidebar-resizer${dragging ? " dragging" : ""}`} role="separator" aria-label="调整侧栏宽度" aria-orientation="vertical" aria-valuenow={width} aria-valuemin={LEFT_WIDTH.min} aria-valuemax={LEFT_WIDTH.max} tabIndex={0}
    onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); onChange(limitLeftWidth(width + (e.key === "ArrowLeft" ? -10 : 10))); } }}
    onPointerDown={e => { startRef.current = { x: e.clientX, width }; e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); }}
    onPointerMove={e => { if (dragging) onChange(limitLeftWidth(startRef.current.width + e.clientX - startRef.current.x)); }}
    onPointerUp={() => setDragging(false)} onLostPointerCapture={() => setDragging(false)} />;
}

export function workspaceStyle(sidebarWidth: number): CSSProperties {
  return { "--sidebar-w": `${sidebarWidth}px` } as CSSProperties;
}
