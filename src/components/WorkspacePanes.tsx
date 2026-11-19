import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  RIGHT_PANE_TABS,
  RIGHT_WIDTH,
  clampWidth,
  collectOutline,
  nudgeRightWidth,
  sameOutline,
  viewerHasOwnOutline,
  type OutlineEntry,
  type RightPaneTab,
} from "../lib/workspaceLayout";
import { scrollMotion } from "../lib/motion";
import "./panes.css";

/**
 * 三栏布局（2.0 H5）的右栏与左栏的「目录」。
 *
 * 右栏在「笔记」「对话」「工作室」之间切换。左栏的标签行在 Sidebar 里，这里只提供目录内容。
 * 切换标签和收起右栏都不卸载内容：对话进行到一半、阅读 AI 的结果、未保存的想法都留着。
 * 收起与展开用标题栏的开关或快捷键；收起后右边留一条图标窄边。
 */

const RAIL_ICONS: Record<RightPaneTab, ReactNode> = {
  notes: <><path d="M6 3h9l4 4v14H6Z" /><path d="M15 3v4h4M9 12h6M9 16h4" /></>,
  chat: <path d="M4 5h16v11H10l-5 4v-4H4Z" />,
  studio: <><path d="m11 4 1.7 4.8L17.5 10.5l-4.8 1.7L11 17l-1.7-4.8L4.5 10.5l4.8-1.7Z" /><path d="m18.5 15 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z" /></>,
};

function RailIcon({ tab }: { tab: RightPaneTab }) {
  return <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{RAIL_ICONS[tab]}</svg>;
}

export function RightPane({ open, tab, width, badges, railFooter, onTab, onOpen, onWidthChange, notes, chat, studio }: {
  open: boolean;
  tab: RightPaneTab;
  width: number;
  /** 标签上的小圆点：对话有 Agent 在线、工作室有内容。 */
  badges?: Partial<Record<RightPaneTab, boolean>>;
  /** 窄边底部的内容：App 把「交给 AI」按钮放在这里。 */
  railFooter?: ReactNode;
  onTab: (tab: RightPaneTab) => void;
  onOpen: (tab: RightPaneTab) => void;
  onWidthChange: (width: number) => void;
  notes: ReactNode;
  chat: ReactNode;
  studio: ReactNode;
}) {
  const [resizing, setResizing] = useState(false);
  const startRef = useRef({ x: 0, width });
  const slots: Record<RightPaneTab, ReactNode> = { notes, chat, studio };
  return (
    <>
      {!open && (
        <nav className="right-rail" aria-label="右栏（已收起）">
          {RIGHT_PANE_TABS.map((item) => (
            <button type="button" key={item.id} className="right-rail-tab" title={item.label} aria-label={`展开右栏：${item.label}`} onClick={() => onOpen(item.id)}>
              <RailIcon tab={item.id} />{badges?.[item.id] && <i className="pane-badge" aria-hidden="true" />}
            </button>
          ))}
          {railFooter && <div className="right-rail-footer">{railFooter}</div>}
        </nav>
      )}
      <aside className={`right-pane${resizing ? " is-resizing" : ""}`} aria-label="右栏" hidden={!open} style={{ width }}>
        <div
          className="right-pane-resizer"
          role="separator"
          aria-label="调整右栏宽度"
          aria-orientation="vertical"
          aria-valuenow={width}
          aria-valuemin={RIGHT_WIDTH.min}
          aria-valuemax={RIGHT_WIDTH.max}
          tabIndex={0}
          onPointerDown={(event) => {
            startRef.current = { x: event.clientX, width };
            event.currentTarget.setPointerCapture?.(event.pointerId);
            setResizing(true);
          }}
          onPointerMove={(event) => {
            if (!resizing) return;
            onWidthChange(clampWidth(startRef.current.width + startRef.current.x - event.clientX, RIGHT_WIDTH));
          }}
          onPointerUp={() => setResizing(false)}
          onLostPointerCapture={() => setResizing(false)}
          onKeyDown={(event) => {
            const next = nudgeRightWidth(width, event.key);
            if (next === null) return;
            event.preventDefault();
            onWidthChange(next);
          }}
        />
        <div className="pane-head">
          <div className="pane-tabs" role="tablist" aria-label="右栏视图">
            {RIGHT_PANE_TABS.map((item) => (
              <button
                type="button"
                key={item.id}
                role="tab"
                id={`right-pane-tab-${item.id}`}
                aria-selected={tab === item.id}
                aria-controls={`right-pane-panel-${item.id}`}
                className={tab === item.id ? "is-active" : ""}
                onClick={() => onTab(item.id)}
              >{item.label}{badges?.[item.id] && <i className="pane-badge" aria-hidden="true" />}</button>
            ))}
          </div>
        </div>
        {RIGHT_PANE_TABS.map((item) => (
          <div key={item.id} className="pane-slot" role="tabpanel" id={`right-pane-panel-${item.id}`} aria-labelledby={`right-pane-tab-${item.id}`} hidden={tab !== item.id}>
            {slots[item.id]}
          </div>
        ))}
      </aside>
    </>
  );
}

/** 栏里没有内容时的说明与入口。 */
export function PaneEmpty({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <div className="pane-empty">
      <strong>{title}</strong>
      <p>{text}</p>
      {children && <div className="pane-empty-actions">{children}</div>}
    </div>
  );
}

/**
 * 左栏「目录」：从正文里收集 h1–h4。
 *
 * 正文是异步渲染的，用 MutationObserver 跟着更新。PDF、EPUB 与 Office 预览自带目录面板，
 * 这里给出打开它的入口。
 */
export function DocumentOutline({ docKey, kind, active, getRoot, onOpenViewerOutline }: {
  /** 当前文档的标识；没有文档时为 null。 */
  docKey: string | null;
  kind: string | null;
  /** 目录可见时才监听正文变化。 */
  active: boolean;
  getRoot: () => ParentNode | null;
  onOpenViewerOutline: () => void;
}) {
  const [entries, setEntries] = useState<OutlineEntry[]>([]);
  const [current, setCurrent] = useState<number | null>(null);
  const elementsRef = useRef<Element[]>([]);
  const getRootRef = useRef(getRoot);
  getRootRef.current = getRoot;

  useEffect(() => {
    setCurrent(null);
    if (!active || !docKey) {
      elementsRef.current = [];
      setEntries([]);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      const result = collectOutline(getRootRef.current());
      elementsRef.current = result.elements;
      setEntries((value) => (sameOutline(value, result.entries) ? value : result.entries));
    };
    refresh();
    const root = getRootRef.current();
    if (!root || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(refresh, 250);
    });
    observer.observe(root as Node, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [active, docKey]);

  if (!docKey) return <PaneEmpty title="目录" text="打开一篇文档后，这里显示它的标题目录。" />;
  const ownOutline = viewerHasOwnOutline(kind);
  return (
    <div className="doc-outline">
      {entries.length > 0
        ? <nav aria-label="文档目录">
            <ol>
              {entries.map((entry) => (
                <li key={`${entry.index}-${entry.text}`}>
                  <button
                    type="button"
                    className={`doc-outline-item is-h${entry.level}`}
                    aria-current={current === entry.index ? "location" : undefined}
                    title={entry.text}
                    onClick={() => {
                      setCurrent(entry.index);
                      elementsRef.current[entry.index]?.scrollIntoView?.({ block: "start", behavior: scrollMotion() });
                    }}
                  >{entry.text}</button>
                </li>
              ))}
            </ol>
          </nav>
        : <p className="doc-outline-empty">{ownOutline ? "这类文档的目录在阅读器里。" : "这篇文档没有标题，无法生成目录。Markdown 里以 # 开头的行会成为标题。"}</p>}
      {ownOutline && <button type="button" className="tool-btn doc-outline-viewer" onClick={onOpenViewerOutline}>打开阅读器的目录</button>}
    </div>
  );
}
