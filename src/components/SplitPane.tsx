import type { ReactNode, RefObject } from "react";
import type { FileProbe, ViewerKind } from "../lib/types";
import { ViewerRoleContext } from "../lib/viewerRole";
import { PageNavigation } from "./PageNavigation";

/** 分屏右边能打开的文件类型：有阅读视图、可以只读并排显示的那几类。 */
export const SPLIT_KINDS: readonly ViewerKind[] = ["markdown", "html", "data", "pdf", "epub", "code"];

/** HTML 预览与 EPUB 章节在 iframe 里滚动，收不到滚动事件，不能同步。 */
export function splitSyncAvailable(kind: ViewerKind): boolean {
  return kind !== "html" && kind !== "epub";
}

export interface SplitFile {
  path: string;
  name: string;
  kind: ViewerKind;
  page: number;
  pageCount: number;
}

export interface SplitPaneProps {
  file: SplitFile;
  hidden?: boolean;
  /** 下拉框里可选的文件：打开的标签（含左边这篇，用来对照同一篇的两处）。 */
  options: ReadonlyArray<Pick<FileProbe, "path" | "name" | "kind">>;
  sync: boolean;
  bodyRef: RefObject<HTMLDivElement>;
  onChoose: (path: string) => void;
  onPickOther: () => void;
  onPage: (page: number) => Promise<boolean>;
  onSync: (sync: boolean) => void;
  onClose: () => void;
  children: ReactNode;
}

/**
 * 2.0 G1：分屏对照。左边是当前文档，右边是另一篇文档或同一篇的另一处。
 * 右边是「副视图」：只读，不写阅读进度与位置，不响应工具栏命令。
 */
export function SplitPane({ file, hidden, options, sync, bodyRef, onChoose, onPickOther, onPage, onSync, onClose, children }: SplitPaneProps) {
  const choices = options.some((option) => option.path === file.path)
    ? options
    : [{ path: file.path, name: file.name, kind: file.kind }, ...options];
  const canSync = splitSyncAvailable(file.kind);
  return (
    <section className="split-pane" aria-label="分屏对照" hidden={hidden}>
      <header className="split-pane-head">
        <select aria-label="右侧文档" value={file.path} onChange={(event) => onChoose(event.target.value)}>
          {choices.map((option) => (
            <option key={option.path} value={option.path} disabled={!SPLIT_KINDS.includes(option.kind)}>{option.name}</option>
          ))}
        </select>
        <button type="button" className="tool-btn" onClick={onPickOther}>其他文件…</button>
        {file.pageCount > 0 && <PageNavigation page={file.page} count={file.pageCount} onChange={onPage} />}
        <span className="split-pane-spacer" />
        <label className="split-pane-sync" title={canSync ? "一边滚动时另一边跟着滚动" : "HTML 预览与 EPUB 在独立页面里滚动，不能同步"}>
          <input type="checkbox" checked={sync && canSync} disabled={!canSync} onChange={(event) => onSync(event.target.checked)} />
          同步滚动
        </label>
        <button type="button" className="tool-btn split-pane-close" aria-label="关闭分屏" title="关闭分屏" onClick={onClose}>×</button>
      </header>
      <div className="split-pane-body" ref={bodyRef}>
        <ViewerRoleContext.Provider value="secondary">{children}</ViewerRoleContext.Provider>
      </div>
    </section>
  );
}
