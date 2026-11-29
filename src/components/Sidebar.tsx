/**
 * Omia 风格的文件侧栏。
 *
 * 侧栏只管理 app_data 中的索引：置顶、最近和虚拟分组都不会触碰真实文件。
 * 目录内容则由 FolderGrid 负责展示，打开动作继续交给 App。
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { api } from "../lib/api";
import { extIcon, formatSize, formatTime } from "../lib/display";
import { emptySidebar, emptyTags, store } from "../lib/store";
import { shortcutLabel } from "../lib/platform";
import type { DirEntry, SidebarFolder, SidebarState, TagsState } from "../lib/types";
import { progressLabel, relativeTime, useReadingProgress } from "../lib/readingProgress";
import "./sidebar.css";

interface Props {
  sidebar: SidebarState;
  tags: TagsState;
  current: string | null;
  onSelectFile: (path: string) => void;
  /**
   * 「继续阅读」的打开入口。与 onSelectFile 分开是有意的：点这里要跳回
   * 上次的阅读位置，而从文件树点开同一个文件时用户多半想从头看。
   */
  onResumeFile?: (path: string) => void;
  /** 旧 API：保留给现有 App 使用。 */
  onSelectFolder: (f: SidebarFolder) => void;
  onChanged: () => void;
  onTagFile: (path: string) => void;
  /** 新 API：用于让 App 在主区打开整个分组网格。 */
  onOpenFolder?: (f: SidebarFolder) => void;
  /** 可选的首页/全部文件入口。 */
  onHome?: () => void;
  onSearchGlobal?: () => void;
  onPickFile?: () => void;
  /**
   * 可选的共享写入通道：由 App 提供，与 App 自己写 sidebar.json 的路径共用
   * 一条串行队列。缺省时 Sidebar 用自己的队列（单组件内仍然串行）。
   */
  commitSidebar?: (mutate: SidebarMutation) => void;
  /**
   * 三栏布局的「目录」视图：给了内容，标签行就多一个「目录」。
   * 是否选中由 App 持有，因为它要随工作现场保存。
   */
  outline?: ReactNode;
  outlineSelected?: boolean;
  onOutlineSelected?: (selected: boolean) => void;
  /** 2.0 F3/F4「信息」视图：给了内容，标签行就多一个「信息」。选中状态同样由 App 持有。 */
  info?: ReactNode;
  infoSelected?: boolean;
  onInfoSelected?: (selected: boolean) => void;
}

type SidebarMutation = (state: SidebarState) => SidebarState;
type TagsMutation = (state: TagsState) => TagsState;

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function lower(value: string): string {
  return value.toLocaleLowerCase();
}

function safeSidebar(state: SidebarState | null | undefined): SidebarState {
  if (!state) return emptySidebar();
  return {
    ...state,
    folders: Array.isArray(state?.folders) ? state!.folders : [],
    recent: Array.isArray(state?.recent) ? state!.recent : [],
    pinned: Array.isArray(state?.pinned) ? state!.pinned : [],
    sorts: state?.sorts && typeof state.sorts === "object" ? state.sorts : {},
  };
}

function safeTags(state: TagsState | null | undefined): TagsState {
  if (!state) return emptyTags();
  return {
    version: state?.version ?? 1,
    tags: Array.isArray(state?.tags) ? state!.tags : [],
    files: state?.files && typeof state.files === "object" ? state.files : {},
  };
}

/**
 * 「继续阅读」：最近读过的文档 + 读到哪了。
 *
 * 🔴 点一条只是打开文件，**跳转由各自的 viewer 完成** —— Markdown
 *    按记录的比例还原滚动位置，PDF 跳到记录的页码。侧栏不该知道
 *    每个 viewer 内部怎么定位，位置口径也不统一（比例 vs 页码）。
 * 🔴 移除只删这条记录，不动文件本身，所以按钮的 title 要说清楚，
 *    免得用户以为把文件删了。
 */
function ContinueReading({ current, onOpen }: { current: string | null; onOpen: (path: string) => void }) {
  const { records, error, remove, clear } = useReadingProgress();
  const [collapsed, setCollapsed] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  if (!records.length && !error) return null;

  return (
    <section className="omi-continue" aria-label="继续阅读">
      <div className="omi-continue-head">
        <button
          type="button"
          className="omi-continue-title"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((value) => !value)}
        >
          <span className="omi-continue-caret" aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
          继续阅读
          <span className="omi-continue-count">{records.length}</span>
        </button>
        <button
          type="button"
          className="omi-continue-clear"
          title="清空阅读记录（不会删除任何文件）"
          aria-label="清空阅读记录"
          onClick={() => (confirmClear ? (clear(), setConfirmClear(false)) : setConfirmClear(true))}
          onBlur={() => setConfirmClear(false)}
        >{confirmClear ? "确定？" : "清空"}</button>
      </div>

      {error && <p className="omi-error" role="alert">阅读记录暂不可用：{error}</p>}

      {!collapsed && records.length > 0 && (
        <ul className="omi-continue-list">
          {records.map((record) => (
            <li key={record.path} className={`omi-continue-item${record.path === current ? " is-current" : ""}`}>
              <button
                type="button"
                className="omi-continue-open"
                title={`${record.path}\n${progressLabel(record)} · ${relativeTime(record.at)}\n点击打开并跳到上次读的位置`}
                onClick={() => onOpen(record.path)}
              >
                <span className="omi-continue-icon" aria-hidden="true">{record.kind === "pdf" ? "▤" : record.kind === "markdown" ? "M↓" : "≡"}</span>
                <span className="omi-continue-main">
                  <span className="omi-continue-name">{record.title}</span>
                  <span className="omi-continue-meta">
                    <span>{progressLabel(record)}</span>
                    <span className="omi-continue-track" aria-hidden="true">
                      <span style={{ width: `${Math.min(100, record.progress * 100)}%` }} />
                    </span>
                    <span className="omi-continue-time">{relativeTime(record.at)}</span>
                  </span>
                </span>
              </button>
              <button
                type="button"
                className="omi-continue-remove"
                title="从阅读记录移除（不会删除文件）"
                aria-label={`从阅读记录移除 ${record.title}`}
                onClick={() => remove(record.path)}
              >×</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function Sidebar({
  sidebar,
  tags,
  current,
  onSelectFile,
  onSelectFolder,
  onChanged,
  onTagFile,
  onOpenFolder,
  onHome,
  onSearchGlobal,
  onPickFile,
  commitSidebar,
  onResumeFile,
  outline,
  outlineSelected = false,
  onOutlineSelected,
  info,
  infoSelected = false,
  onInfoSelected,
}: Props) {
  const [tab, setTab] = useState<"files" | "tags">("files");
  const showInfo = info !== undefined && infoSelected;
  const showOutline = outline !== undefined && outlineSelected && !showInfo;
  /** 「文件」「标签」之外的视图：选中其一时文件区不显示。 */
  const showExtra = showOutline || showInfo;
  const selectView = (next: "files" | "tags") => { setTab(next); onOutlineSelected?.(false); onInfoSelected?.(false); };
  const moreRef = useRef<HTMLDetailsElement>(null);
  const [query, setQuery] = useState("");
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [confirmClearRecent, setConfirmClearRecent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);

  /**
   * 所有侧栏写入串行化，并在写入前重新读取后端状态。
   * 这样快速置顶/移除或拖拽时不会用旧 props 覆盖上一笔写入。
   *
   * 🔴 App 侧（打开文件时记 recent / attachFolder）也写同一个文件，
   *    所以 App 存在时把活交给它的共享队列：两条写路径各排各的队时，
   *    一边 listDirDeep 扫描几千个文件的那几秒里，另一边的置顶/改名
   *    会被先读后写的老快照整个盖掉。
   */
  const mutateSidebar = (update: SidebarMutation) => {
    setError(null);
    if (commitSidebar) { commitSidebar(update); return; }
    // A failed read must abort this mutation. Falling back to the possibly
    // stale prop snapshot could overwrite newer pins/recent entries on disk.
    store.mutateSidebar((latest) => safeSidebar(update(safeSidebar(latest)))).then(
      () => onChanged(),
      (reason: unknown) => setError(`侧栏操作失败：${errorMessage(reason)}`),
    );
  };

  /** 标签写入走 App/API 的全局队列，和打开文件、标签弹窗共用同一条读改写链。 */
  const mutateTags = (update: TagsMutation) => {
    setError(null);
    void store.mutateTags(async (latest) => safeTags(await update(safeTags(latest))))
      .then(() => onChanged())
      .catch((reason: unknown) => setError(`标签操作失败：${errorMessage(reason)}`));
  };

  const addFolder = () => {
    const name = newFolder?.trim();
    if (!name) {
      setNewFolder(null);
      return;
    }
    const id = `f-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    mutateSidebar((latest) => ({
      ...latest,
      folders: [...latest.folders, { id, name, files: [] }],
    }));
    setNewFolder(null);
  };

  const toggleFolderPin = (folder: SidebarFolder) => {
    mutateSidebar((latest) => ({
      ...latest,
      folders: latest.folders.map((item) =>
        item.id === folder.id ? { ...item, pinned: !item.pinned } : item),
    }));
  };

  const toggleFilePin = (path: string) => {
    mutateSidebar((latest) => {
      const pinned = latest.pinned ?? [];
      const already = pinned.includes(path);
      return {
        ...latest,
        pinned: already ? pinned.filter((item) => item !== path) : [path, ...pinned],
      };
    });
  };

  const removeRecent = (path: string) => {
    mutateSidebar((latest) => ({
      ...latest,
      // 这里只移除索引，不删除真实文件，也不影响置顶或分组。
      recent: latest.recent.filter((item) => item !== path),
    }));
  };

  const clearRecent = () => {
    setConfirmClearRecent(false);
    mutateSidebar((latest) => ({
      ...latest,
      // 清空的是最近索引；置顶、分组和真实文件都保持不变。
      recent: [],
    }));
  };

  const renameFolder = (id: string, name: string) => {
    mutateSidebar((latest) => ({
      ...latest,
      folders: latest.folders.map((item) => item.id === id ? { ...item, name } : item),
    }));
  };

  const removeFolder = (id: string) => {
    mutateSidebar((latest) => ({
      ...latest,
      // 分组是虚拟索引，移除它不会删除文件，也会保留最近记录。
      folders: latest.folders.filter((item) => item.id !== id),
    }));
  };

  const addToFolder = (folder: SidebarFolder, path: string) => {
    if (folder.linked) return;
    mutateSidebar((latest) => ({
      ...latest,
      folders: latest.folders.map((item) => {
        if (item.id !== folder.id) return item;
        const files = item.files ?? [];
        return files.includes(path) ? item : { ...item, files: [...files, path] };
      }),
    }));
  };

  const assignTags = (paths: string[], tag: string) => {
    const cleanTag = tag.trim();
    if (!cleanTag || paths.length === 0) return;
    mutateTags((latest) => {
      const files = { ...latest.files };
      const allTags = new Set(latest.tags ?? []);
      allTags.add(cleanTag);
      for (const path of paths) {
        const previous = files[path];
        const fileTags = new Set(previous?.tags ?? []);
        fileTags.add(cleanTag);
        files[path] = {
          name: previous?.name ?? basename(path),
          size: previous?.size ?? 0,
          mtime: previous?.mtime ?? 0,
          tags: Array.from(fileTags),
        };
      }
      return { ...latest, tags: Array.from(allTags), files };
    });
  };

  const batchSetPinned = (pinned: boolean) => {
    const paths = Array.from(selectedPaths);
    if (paths.length === 0) return;
    mutateSidebar((latest) => {
      const set = new Set(latest.pinned ?? []);
      for (const path of paths) {
        if (pinned) set.add(path);
        else set.delete(path);
      }
      return { ...latest, pinned: Array.from(set) };
    });
    setSelectedPaths(new Set());
  };

  const batchRemoveRecent = () => {
    const paths = selectedPaths;
    if (paths.size === 0) return;
    mutateSidebar((latest) => ({ ...latest, recent: latest.recent.filter((path) => !paths.has(path)) }));
    setSelectedPaths(new Set());
  };

  const batchAssignTags = (tag: string) => {
    const paths = Array.from(selectedPaths);
    if (!tag || paths.length === 0) return;
    assignTags(paths, tag);
    setSelectedPaths(new Set());
  };

  const togglePathSelected = (path: string) => {
    setSelectedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const removeTag = (path: string, tag: string) => {
    mutateTags((latest) => {
      const previous = latest.files[path];
      if (!previous) return latest;
      return {
        ...latest,
        files: {
          ...latest.files,
          [path]: { ...previous, tags: (previous.tags ?? []).filter((item) => item !== tag) },
        },
      };
    });
  };

  const search = lower(query.trim());
  const tagFiles = tags.files ?? {};
  const matchesPath = (path: string) => {
    if (!search) return true;
    const fileTags = tagFiles[path]?.tags ?? [];
    return [path, basename(path), ...fileTags].some((value) => lower(value).includes(search));
  };
  const matchesFolder = (folder: SidebarFolder) => {
    if (!search) return true;
    return lower(folder.name).includes(search) || (folder.files ?? []).some(matchesPath);
  };

  const visibleRecent = (sidebar.recent ?? []).filter(matchesPath);
  const visiblePinned = (sidebar.pinned ?? []).filter(matchesPath);
  const pinnedPaths = new Set(sidebar.pinned ?? []);
  const recentPaths = new Set(sidebar.recent ?? []);
  const openFolder = onOpenFolder ?? onSelectFolder;
  const matchingFolders = sidebar.folders.filter(matchesFolder);
  const pinnedFolders = matchingFolders.filter((folder) => folder.pinned);
  const regularFolders = matchingFolders.filter((folder) => !folder.pinned);
  const folderNode = (folder: SidebarFolder) => {
    const folderMatches = !search || lower(folder.name).includes(search);
    const files = (folder.files ?? []).filter((path) => folderMatches || matchesPath(path));
    return (
      <FolderNode
        key={folder.id}
        folder={folder}
        files={files}
        current={current}
        tags={tagFiles}
        onSelectFile={onSelectFile}
        onOpenFolder={openFolder}
        onTag={onTagFile}
        onTogglePin={() => toggleFolderPin(folder)}
        onRename={renameFolder}
        onRemove={removeFolder}
        onDropFile={addToFolder}
        isPinnedFile={(path) => pinnedPaths.has(path)}
        isRecentFile={(path) => recentPaths.has(path)}
        onToggleFilePin={toggleFilePin}
        onRemoveRecent={removeRecent}
        selectMode={selectMode}
        selectedPaths={selectedPaths}
        onToggleSelected={togglePathSelected}
      />
    );
  };

  return (
    <aside className="sidebar omi-sidebar">
      <div className="omi-sidebar-header">
        <div className="omi-tab-switch" role="tablist" aria-label="侧栏视图">
          <button
            type="button"
            className={!showExtra && tab === "files" ? "is-active" : ""}
            role="tab"
            aria-selected={!showExtra && tab === "files"}
            onClick={() => selectView("files")}
          >文件</button>
          <button
            type="button"
            className={!showExtra && tab === "tags" ? "is-active" : ""}
            role="tab"
            aria-selected={!showExtra && tab === "tags"}
            onClick={() => selectView("tags")}
          >标签</button>
          {outline !== undefined && (
            <button
              type="button"
              className={showOutline ? "is-active" : ""}
              role="tab"
              aria-selected={showOutline}
              onClick={() => { onInfoSelected?.(false); onOutlineSelected?.(true); }}
            >目录</button>
          )}
          {info !== undefined && (
            <button
              type="button"
              className={showInfo ? "is-active" : ""}
              role="tab"
              aria-selected={showInfo}
              onClick={() => { onOutlineSelected?.(false); onInfoSelected?.(true); }}
            >信息</button>
          )}
        </div>
        {!showExtra && tab === "files" && (selectMode
          ? <button type="button" className="omi-select-toggle is-on" onClick={() => { setSelectMode(false); setSelectedPaths(new Set()); }}>完成</button>
          : (
            <details className="omi-sidebar-more" ref={moreRef}>
              <summary aria-label="更多操作" title="更多操作">⋯</summary>
              <div className="omi-sidebar-more-menu">
                <button type="button" onClick={() => { setSelectMode(true); setSelectedPaths(new Set()); if (moreRef.current) moreRef.current.open = false; }}>多选</button>
              </div>
            </details>
          ))}
      </div>

      {showInfo ? <div className="omi-sidebar-outline omi-sidebar-info">{info}</div> : showOutline ? <div className="omi-sidebar-outline">{outline}</div> : <>
      <div className="omi-search-wrap">
        <span className="omi-search-icon" aria-hidden="true">⌕</span>
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") setQuery(""); }}
          placeholder="筛选文件、标签"
          aria-label="搜索文件和标签"
        />
        {query ? (
          <button type="button" className="omi-search-clear" onClick={() => setQuery("")} aria-label="清除搜索">×</button>
        ) : onSearchGlobal ? (
          <button type="button" className="omi-search-global" onClick={onSearchGlobal} title="搜索文件、笔记、知识库与操作">{shortcutLabel("⌘K")}</button>
        ) : <kbd>{shortcutLabel("⌘K")}</kbd>}
      </div>

      {selectMode && tab === "files" && (
        <div className="omi-batch-bar" role="toolbar" aria-label="文件批量操作">
          <span>{selectedPaths.size > 0 ? `已选 ${selectedPaths.size} 个` : "勾选文件后操作"}</span>
          <div className="omi-batch-actions">
            <button type="button" disabled={selectedPaths.size === 0} onClick={() => batchSetPinned(true)}>置顶</button>
            <button type="button" disabled={selectedPaths.size === 0} onClick={() => batchSetPinned(false)}>取消置顶</button>
            <button type="button" disabled={selectedPaths.size === 0} onClick={batchRemoveRecent}>移出最近</button>
            {tags.tags.length > 0 && (
              <select defaultValue="" disabled={selectedPaths.size === 0} onChange={(event) => { batchAssignTags(event.target.value); event.currentTarget.value = ""; }} aria-label="批量添加标签">
                <option value="">加标签…</option>
                {tags.tags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
              </select>
            )}
          </div>
        </div>
      )}

      {error && (
        <div className="omi-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="关闭错误">×</button>
        </div>
      )}

      <ContinueReading current={current} onOpen={(path) => (onResumeFile ?? onSelectFile)(path)} />

      <div className="omi-sidebar-scroll">
        {onHome && (
          <button type="button" className="omi-home-row" onClick={onHome}>
            <span className="omi-home-icon" aria-hidden="true">⌂</span>
            <span>全部文件</span>
          </button>
        )}

        {tab === "files" ? (
          <>
            <SidebarSection
              title="最近"
              count={visibleRecent.length}
              action={(
                <button
                  type="button"
                  className="omi-section-action omi-clear-recent-action"
                  disabled={(sidebar.recent ?? []).length === 0}
                  onClick={() => setConfirmClearRecent(true)}
                  title="清空最近记录（不会删除文件）"
                  aria-label="清空最近记录"
                >清空</button>
              )}
            >
              {confirmClearRecent && (sidebar.recent ?? []).length > 0 && (
                <div className="omi-recent-clear-confirm" role="alertdialog" aria-label="确认清空最近记录">
                  <span>清空全部最近记录？</span>
                  <span className="omi-recent-clear-actions">
                    <button type="button" className="is-primary" onClick={clearRecent} aria-label="确认清空最近">清空</button>
                    <button type="button" onClick={() => setConfirmClearRecent(false)} aria-label="取消清空最近">取消</button>
                  </span>
                </div>
              )}
              {visibleRecent.length === 0 ? (
                <EmptyRow text={search ? "没有匹配的最近文件" : "还没有打开过文件"} actionLabel={!search && onPickFile ? "打开文件" : undefined} onAction={onPickFile} />
              ) : visibleRecent.slice(0, 60).map((path) => (
                <FileRow
                  key={`recent:${path}`}
                  path={path}
                  current={current}
                  tags={tagFiles[path]?.tags}
                  isPinned={pinnedPaths.has(path)}
                  isRecent={recentPaths.has(path)}
                  onSelect={onSelectFile}
                  onTag={onTagFile}
                  onTogglePin={toggleFilePin}
                  onRemoveRecent={removeRecent}
                  selectMode={selectMode}
                  selected={selectedPaths.has(path)}
                  onToggleSelected={togglePathSelected}
                />
              ))}
            </SidebarSection>

            <SidebarSection title="置顶" count={visiblePinned.length}>
              {visiblePinned.length === 0 ? (
                <EmptyRow text={search ? "没有匹配的置顶文件" : "在文件行上点 ☆ 置顶，常用文件会显示在这里"} />
              ) : visiblePinned.slice(0, 60).map((path) => (
                <FileRow
                  key={`pinned:${path}`}
                  path={path}
                  current={current}
                  tags={tagFiles[path]?.tags}
                  isPinned
                  isRecent={recentPaths.has(path)}
                  onSelect={onSelectFile}
                  onTag={onTagFile}
                  onTogglePin={toggleFilePin}
                  onRemoveRecent={recentPaths.has(path) ? removeRecent : undefined}
                  selectMode={selectMode}
                  selected={selectedPaths.has(path)}
                  onToggleSelected={togglePathSelected}
                />
              ))}
            </SidebarSection>

            {pinnedFolders.length > 0 && (
              <SidebarSection title="置顶分组" count={pinnedFolders.length}>
                {pinnedFolders.map(folderNode)}
              </SidebarSection>
            )}

            <SidebarSection
              title="分组"
              count={regularFolders.length}
              action={(
                <button
                  type="button"
                  className="omi-section-action"
                  onClick={() => setNewFolder("")}
                  title="新建分组"
                  aria-label="新建分组"
                >＋</button>
              )}
            >
              {newFolder !== null && (
                <div className="omi-new-folder">
                  <input
                    autoFocus
                    value={newFolder}
                    placeholder="输入分组名"
                    aria-label="新分组名称"
                    onChange={(event) => setNewFolder(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") addFolder();
                      if (event.key === "Escape") setNewFolder(null);
                    }}
                    onBlur={() => { if (!newFolder?.trim()) setNewFolder(null); }}
                  />
                </div>
              )}
              {regularFolders.length === 0 ? (
                <EmptyRow text={search ? "没有匹配的分组" : "用分组整理常用文件"} actionLabel={!search ? "新建分组" : undefined} onAction={() => setNewFolder("")} />
              ) : regularFolders.map(folderNode)}
            </SidebarSection>
          </>
        ) : (
          <TagPanel
            tags={tags}
            current={current}
            query={query}
            onSelect={onSelectFile}
            onTag={onTagFile}
            onRemoveTag={removeTag}
            onAssignTags={assignTags}
          />
        )}
      </div>

      <div className="omi-sidebar-footer">
        <button type="button" className="omi-new-group-button" onClick={() => { setTab("files"); setNewFolder(""); }}>
          <span aria-hidden="true">＋</span>
          <span>新建分组</span>
        </button>
        <span className="omi-sidebar-version">OneOmi</span>
      </div>
      </>}
    </aside>
  );
}

function errorMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  return "请稍后重试";
}

function SidebarSection({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="omi-section">
      <div className="omi-section-header">
        <span>{title}</span>
        {typeof count === "number" && <span className="omi-section-count">{count}</span>}
        <span className="omi-section-spacer" />
        {action}
      </div>
      <div className="omi-section-body">{children}</div>
    </section>
  );
}

function EmptyRow({ text, actionLabel, onAction }: { text: string; actionLabel?: string; onAction?: () => void }) {
  return <div className="omi-empty-row"><span>{text}</span>{actionLabel && onAction && <button type="button" onClick={onAction}>{actionLabel}</button>}</div>;
}

interface FileRowProps {
  path: string;
  current: string | null;
  tags?: string[];
  isPinned?: boolean;
  isRecent?: boolean;
  onSelect: (path: string) => void;
  onTag?: (path: string) => void;
  onTogglePin?: (path: string) => void;
  onRemoveRecent?: (path: string) => void;
  indented?: boolean;
  selectMode?: boolean;
  selected?: boolean;
  onToggleSelected?: (path: string) => void;
}

function FileRow({
  path,
  current,
  tags = [],
  isPinned = false,
  isRecent = false,
  onSelect,
  onTag,
  onTogglePin,
  onRemoveRecent,
  indented = false,
  selectMode = false,
  selected = false,
  onToggleSelected,
}: FileRowProps) {
  const [dragging, setDragging] = useState(false);
  const name = basename(path);
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  const shortTags = tags.slice(0, 2);
  return (
    <div
      className={`omi-file-row${current === path ? " is-active" : ""}${dragging ? " is-dragging" : ""}${indented ? " is-indented" : ""}${selected ? " is-selected" : ""}`}
      onClick={() => selectMode ? onToggleSelected?.(path) : onSelect(path)}
      // 键盘也能打开文件（2.0 H13）：回车或空格打开，菜单键或 Shift+F10 打标签。
      // 多选模式下行内的复选框负责键盘操作，行本身不进 Tab 顺序。
      role={selectMode ? undefined : "link"}
      tabIndex={selectMode ? undefined : 0}
      aria-current={current === path ? "page" : undefined}
      onKeyDown={(event) => {
        if (selectMode || event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(path);
        } else if (onTag && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
          event.preventDefault();
          onTag(path);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onTag?.(path);
      }}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("text/oneomi-path", path);
        event.dataTransfer.setData("text/plain", path);
        setDragging(true);
      }}
      onDragEnd={() => setDragging(false)}
      title={path}
    >
      {selectMode && <input type="checkbox" className="omi-file-select" checked={selected} onChange={() => onToggleSelected?.(path)} onClick={(event) => event.stopPropagation()} aria-label={`选择 ${name}`} />}
      <span className="omi-file-icon" aria-hidden="true">{extIcon(ext)}</span>
      <span className="omi-file-main">
        <span className="omi-file-name">{name}</span>
        {shortTags.length > 0 && (
          <span className="omi-file-tags">
            {shortTags.map((tag) => <span key={tag}>{tag}</span>)}
            {tags.length > shortTags.length && <span>+{tags.length - shortTags.length}</span>}
          </span>
        )}
      </span>
      {!selectMode && <span className="omi-file-actions">
        {onTogglePin && (
          <button
            type="button"
            className={`omi-file-action${isPinned ? " is-on" : ""}`}
            onClick={(event) => { event.stopPropagation(); onTogglePin(path); }}
            title={isPinned ? "取消置顶" : "置顶文件"}
            aria-label={isPinned ? "取消置顶" : "置顶文件"}
          >{isPinned ? "★" : "☆"}</button>
        )}
        {isRecent && onRemoveRecent && (
          <button
            type="button"
            className="omi-file-action"
            onClick={(event) => { event.stopPropagation(); onRemoveRecent(path); }}
            title="从最近移除（不会删除文件）"
            aria-label="从最近移除"
          >×</button>
        )}
      </span>}
    </div>
  );
}

interface FolderNodeProps {
  folder: SidebarFolder;
  files: string[];
  current: string | null;
  tags: Record<string, { tags?: string[] }>;
  onSelectFile: (path: string) => void;
  onOpenFolder: (folder: SidebarFolder) => void;
  onTag: (path: string) => void;
  onTogglePin: () => void;
  onRename: (id: string, name: string) => void;
  onRemove: (id: string) => void;
  onDropFile: (folder: SidebarFolder, path: string) => void;
  isPinnedFile: (path: string) => boolean;
  isRecentFile: (path: string) => boolean;
  onToggleFilePin: (path: string) => void;
  onRemoveRecent: (path: string) => void;
  selectMode: boolean;
  selectedPaths: Set<string>;
  onToggleSelected: (path: string) => void;
}

function FolderNode({
  folder,
  files,
  current,
  tags,
  onSelectFile,
  onOpenFolder,
  onTag,
  onTogglePin,
  onRename,
  onRemove,
  onDropFile,
  isPinnedFile,
  isRecentFile,
  onToggleFilePin,
  onRemoveRecent,
  selectMode,
  selectedPaths,
  onToggleSelected,
}: FolderNodeProps) {
  const [open, setOpen] = useState(folder.pinned ?? false);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(folder.name);
  const [renameError, setRenameError] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const nameClickAt = useRef(0);

  useEffect(() => {
    if (!renaming) setDraftName(folder.name);
  }, [folder.name, renaming]);

  const finishRename = () => {
    const name = draftName.trim();
    if (!name) {
      setRenameError(true);
      return;
    }
    if (name !== folder.name) onRename(folder.id, name);
    setRenameError(false);
    setRenaming(false);
  };

  const cancelRename = () => {
    setDraftName(folder.name);
    setRenameError(false);
    setRenaming(false);
  };

  const enterRename = () => {
    nameClickAt.current = 0;
    setRenameError(false);
    setRenaming(true);
  };

  const handleNameClick = (event: MouseEvent<HTMLButtonElement>) => {
    // 浏览器会先派发第二次 click 再派发 dblclick。detail 不可靠时用时间窗兜底，
    // 让双击只打开分组一次，随后进入重命名态。
    const now = Date.now();
    if (event.detail > 1 || now - nameClickAt.current < 360) {
      nameClickAt.current = 0;
      return;
    }
    nameClickAt.current = now;
    setOpen(true);
    onOpenFolder(folder);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (folder.linked) return;
    const path = event.dataTransfer.getData("text/oneomi-path") || event.dataTransfer.getData("text/plain");
    if (path) onDropFile(folder, path);
  };

  return (
    <div
      className={`omi-folder${dragOver ? " is-drag-over" : ""}`}
      onDragOver={(event) => {
        if (folder.linked) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <div className="omi-folder-row" title={folder.linked ? `链接到 ${folder.linkedPath}` : folder.name}>
        <button
          type="button"
          className="omi-folder-disclosure"
          onClick={() => setOpen((value) => !value)}
          aria-label={open ? "收起分组" : "展开分组"}
        >{open ? "⌄" : "›"}</button>
        {renaming ? (
          <input
            autoFocus
            className="omi-folder-rename"
            value={draftName}
            aria-label={`重命名分组 ${folder.name}`}
            aria-invalid={renameError}
            onChange={(event) => setDraftName(event.target.value)}
            onInput={(event) => { setDraftName(event.currentTarget.value); setRenameError(false); }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Enter") finishRename();
              if (event.key === "Escape") cancelRename();
            }}
            onBlur={finishRename}
          />
        ) : (
          <button
            type="button"
            className="omi-folder-name"
            onClick={handleNameClick}
            onDoubleClick={(event) => { event.preventDefault(); enterRename(); }}
            title={`${folder.name}（双击重命名）`}
          >
            <span>{folder.name}</span>
            {folder.linked && <small>已挂载</small>}
          </button>
        )}
        <span className="omi-folder-count">{files.length}</span>
        <span className="omi-folder-actions">
          <button
            type="button"
            className={`omi-folder-action${folder.pinned ? " is-on" : ""}`}
            onClick={onTogglePin}
            title={folder.pinned ? "取消置顶分组" : "置顶分组"}
            aria-label={folder.pinned ? "取消置顶分组" : "置顶分组"}
          >{folder.pinned ? "★" : "☆"}</button>
          <button
            type="button"
            className="omi-folder-action omi-folder-rename-action"
            onClick={enterRename}
            title="重命名分组（也可双击名称）"
            aria-label="重命名分组"
          >✎</button>
          <button
            type="button"
            className="omi-folder-action is-danger"
            onClick={() => onRemove(folder.id)}
            title="移除分组（不会删除文件）"
            aria-label="移除分组"
          >×</button>
        </span>
      </div>
      {renaming && renameError && <div className="omi-folder-rename-error" role="alert">分组名不能为空</div>}
      {open && files.length > 0 && (
        <div className="omi-folder-files">
          {files.map((path) => (
            <FileRow
              key={path}
              path={path}
              current={current}
              tags={tags[path]?.tags}
              isPinned={isPinnedFile(path)}
              isRecent={isRecentFile(path)}
              onSelect={onSelectFile}
              onTag={onTag}
              onTogglePin={onToggleFilePin}
              onRemoveRecent={onRemoveRecent}
              indented
              selectMode={selectMode}
              selected={selectedPaths.has(path)}
              onToggleSelected={onToggleSelected}
            />
          ))}
        </div>
      )}
      {open && files.length === 0 && <div className="omi-folder-empty">拖入文件到这里</div>}
    </div>
  );
}

function TagPanel({
  tags,
  current,
  query,
  onSelect,
  onTag,
  onRemoveTag,
  onAssignTags,
}: {
  tags: TagsState;
  current: string | null;
  query: string;
  onSelect: (path: string) => void;
  onTag: (path: string) => void;
  onRemoveTag: (path: string, tag: string) => void;
  onAssignTags: (paths: string[], tag: string) => void;
}) {
  const search = lower(query.trim());
  const files = tags.files ?? {};
  const groups = new Map<string, string[]>();
  for (const [path, entry] of Object.entries(files)) {
    for (const tag of entry.tags ?? []) {
      const list = groups.get(tag) ?? [];
      list.push(path);
      groups.set(tag, list);
    }
  }
  const untagged = Object.entries(files)
    .filter(([, entry]) => (entry.tags ?? []).length === 0)
    .map(([path]) => path);
  const hit = (path: string) => {
    if (!search) return true;
    const entry = files[path];
    return [path, basename(path), ...(entry?.tags ?? [])].some((value) => lower(value).includes(search));
  };
  const visibleGroups = Array.from(groups.entries())
    .filter(([tag, paths]) => !search || lower(tag).includes(search) || paths.some(hit))
    .sort(([a], [b]) => a.localeCompare(b, "zh-CN"));
  const visibleUntagged = untagged.filter(hit);
  const selectableTags = Array.from(new Set(tags.tags ?? [])).sort((a, b) => a.localeCompare(b, "zh-CN"));

  return (
    <>
      {visibleGroups.length === 0 && visibleUntagged.length === 0 && (
        <EmptyRow text={search ? "没有匹配的标签或文件" : "右键文件（键盘：选中后按 Shift+F10）添加标签"} />
      )}
      {visibleGroups.map(([tag, paths]) => {
        const visiblePaths = paths.filter(hit).slice(0, 80);
        return (
          <section key={tag} className="omi-tag-group">
            <div className="omi-tag-heading">
              <span className="omi-tag-chip">{tag}</span>
              <span>{visiblePaths.length}/{paths.length}</span>
            </div>
            {visiblePaths.map((path) => (
              <div key={`${tag}:${path}`} className="omi-tag-file-row">
                <FileRow
                  path={path}
                  current={current}
                  tags={files[path]?.tags}
                  isPinned={false}
                  onSelect={onSelect}
                  onTag={onTag}
                />
                <button
                  type="button"
                  className="omi-tag-remove"
                  onClick={() => onRemoveTag(path, tag)}
                  title={`移除标签 ${tag}`}
                  aria-label={`移除标签 ${tag}`}
                >×</button>
              </div>
            ))}
          </section>
        );
      })}
      {visibleUntagged.length > 0 && (
        <section className="omi-tag-group">
          <div className="omi-tag-heading"><span>未打标签</span><span>{visibleUntagged.length}</span></div>
          {visibleUntagged.slice(0, 80).map((path) => (
            <FileRow key={path} path={path} current={current} onSelect={onSelect} onTag={onTag} />
          ))}
          {selectableTags.length > 0 && (
            <select
              className="omi-batch-tag"
              defaultValue=""
              onChange={(event) => {
                const value = event.target.value;
                if (value) onAssignTags(visibleUntagged.slice(0, 200), value);
                event.currentTarget.value = "";
              }}
              aria-label="批量添加标签"
            >
              <option value="">批量添加标签…</option>
              {selectableTags.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
            </select>
          )}
        </section>
      )}
    </>
  );
}

/** 目录内容网格/列表视图，排序与过滤只影响当前目录展示。 */
export function FolderGrid({
  dir,
  entries,
  current,
  onOpen,
}: {
  dir: string;
  entries: DirEntry[];
  current: string | null;
  onOpen: (p: string) => void;
}) {
  const [layout, setLayout] = useState<"grid" | "list">("grid");
  const [sort, setSort] = useState<"name" | "mtime" | "size">("name");
  const [filter, setFilter] = useState("");

  const visibleEntries = useMemo(() => {
    const needle = lower(filter.trim());
    const next = (entries ?? []).filter((entry) => !needle || lower(`${entry.name} ${entry.path}`).includes(needle));
    return next.sort((a, b) => {
      if (sort === "mtime") return (b.mtime ?? 0) - (a.mtime ?? 0) || a.name.localeCompare(b.name, "zh-CN");
      if (sort === "size") return (b.size ?? 0) - (a.size ?? 0) || a.name.localeCompare(b.name, "zh-CN");
      if (Boolean(a.isDir) !== Boolean(b.isDir)) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" });
    });
  }, [entries, filter, sort]);

  return (
    <div className="omi-folder-view">
      <div className="omi-folder-breadcrumb" title={dir}>{dir}</div>
      <div className="omi-folder-toolbar">
        <div className="omi-folder-filter">
          <span aria-hidden="true">⌕</span>
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="筛选当前文件夹" aria-label="筛选当前文件夹" />
          {filter && <button type="button" onClick={() => setFilter("")} aria-label="清除筛选">×</button>}
        </div>
        <label className="omi-folder-sort">
          <span>排序</span>
          <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)} aria-label="目录排序">
            <option value="name">名称</option>
            <option value="mtime">修改时间</option>
            <option value="size">大小</option>
          </select>
        </label>
        <div className="omi-layout-switch" role="group" aria-label="目录布局">
          <button type="button" className={layout === "grid" ? "is-active" : ""} onClick={() => setLayout("grid")} aria-label="网格视图">▦</button>
          <button type="button" className={layout === "list" ? "is-active" : ""} onClick={() => setLayout("list")} aria-label="列表视图">☷</button>
        </div>
      </div>
      {visibleEntries.length === 0 ? (
        <div className="omi-folder-empty-view"><h2>{filter ? "没有匹配的文件" : "这个文件夹是空的"}</h2></div>
      ) : (
        <div className={`file-grid${layout === "list" ? " is-list" : ""}`}>
          {visibleEntries.map((entry) => (
            <button
              type="button"
              key={entry.path}
              className={`file-card${current === entry.path ? " is-current" : ""}`}
              onClick={() => onOpen(entry.path)}
              title={entry.path}
            >
              <span className={`ico${entry.isDir ? " is-dir" : ""}`} aria-hidden="true">
                {entry.isDir ? "DIR" : extIcon(entry.name.split(".").pop() ?? "")}
              </span>
              <span className="fname">{entry.name}</span>
              <span className="file-card-meta">
                {entry.isDir ? "文件夹" : formatSize(entry.size)}
                {entry.mtime ? ` · ${formatTime(entry.mtime)}` : ""}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 选中文件夹时扫一次其内容，写进 sidebar.json（跨平台唯一来源）。
 *
 * 🔴 重选同一个目录时**必须原位替换**：先过滤掉旧项再 push 到末尾，
 *    会顺手丢掉用户设置的 pinned / sort 与改过的显示名，还把分组挪到列表最后。
 *    这里按下标换掉内容，没动过的项保持原有顺序与字段。
 */
export async function attachFolder(sidebar: SidebarState, linkedPath: string): Promise<SidebarState> {
  const r = await api.listDirDeep(linkedPath, 5, 4000);
  const id = `linked:${linkedPath}`;
  const safe = safeSidebar(sidebar);
  const next: SidebarFolder = {
    id,
    name: basename(linkedPath) || linkedPath,
    linked: true,
    linkedPath,
    files: r.files.map((file) => file.path),
  };
  const at = safe.folders.findIndex((folder) => folder.id === id);
  if (at < 0) return { ...safe, folders: [...safe.folders, next] };
  const previous = safe.folders[at];
  const merged: SidebarFolder = {
    ...next,
    // 用户改过的名字、置顶状态和排序方式都属于用户，不是这次扫描的产物。
    ...(previous.name !== next.name ? { name: previous.name } : {}),
    ...(previous.pinned ? { pinned: previous.pinned } : {}),
    ...(previous.sort !== undefined ? { sort: previous.sort } : {}),
  };
  const folders = [...safe.folders];
  folders[at] = merged;
  return { ...safe, folders };
}
