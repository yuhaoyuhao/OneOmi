/** 「离开前问一声」的唯一判断点。
 *
 * 面板（编辑器、划线笔记、思考卡片、阅读 AI）各自上报两件事：
 *   dirty —— 有还没保存/提交的内容
 *   busy  —— 正在保存或正在等 AI，此时离开会丢数据或丢请求
 * 要不要拦、拦的时候说什么，全部在这里决定；App 只负责把决定显示出来
 * （notice 或确认框）。新增一个带草稿的面板 = 加一个 PanelId，不用改调用方。
 */

export type PanelId = "editor" | "annotations" | "cards" | "readingAi" | "readerNotes";

/** file：切文件/关标签/跳页；app：关闭应用，连卡片与阅读 AI 一起算。 */
export type LeaveScope = "file" | "app";

export type LeaveDecision =
  | { kind: "allow" }
  | { kind: "blocked"; notice: string }
  | {
      kind: "confirm";
      message: string;
      title: string;
      okLabel: string;
      cancelLabel: string;
      dialogKind?: "warning";
    };

interface PanelState {
  dirty: boolean;
  busy: boolean;
}

const PANELS: PanelId[] = ["editor", "annotations", "cards", "readingAi", "readerNotes"];

export class LeaveGuard {
  private readonly panels: Record<PanelId, PanelState> = {
    editor: { dirty: false, busy: false },
    annotations: { dirty: false, busy: false },
    cards: { dirty: false, busy: false },
    readingAi: { dirty: false, busy: false },
    readerNotes: { dirty: false, busy: false },
  };

  report(panel: PanelId, patch: Partial<PanelState>): void {
    Object.assign(this.panels[panel], patch);
  }

  /** 任何面板有草稿或正在忙。关闭窗口时用它决定要不要拦。 */
  anyPending(): boolean {
    return PANELS.some(id => this.panels[id].dirty || this.panels[id].busy);
  }

  /** 用户确认放弃后调用：清掉所有草稿标记（busy 由面板自己结束时上报）。 */
  discardDrafts(): void {
    for (const id of PANELS) this.panels[id].dirty = false;
  }

  evaluate(scope: LeaveScope): LeaveDecision {
    const p = this.panels;
    const includeCards = scope === "app";
    if (includeCards && p.readingAi.busy) {
      return { kind: "blocked", notice: "阅读 AI 仍在处理，请先在面板中取消，再关闭应用。" };
    }
    if (p.editor.busy || p.annotations.busy || p.cards.busy || p.readerNotes.busy) {
      return { kind: "blocked", notice: "正在保存，请稍后再切换文件。" };
    }
    const dirty = p.editor.dirty || p.annotations.dirty || p.readerNotes.dirty || (includeCards && (p.cards.dirty || p.readingAi.dirty));
    if (!dirty) return { kind: "allow" };
    return {
      kind: "confirm",
      message: "当前文档或笔记还有未保存的修改。离开后这些修改会丢失。",
      title: "离开当前内容？",
      okLabel: "放弃修改并离开",
      cancelLabel: "继续编辑",
      dialogKind: "warning",
    };
  }

  /** 关闭或替换阅读 AI 面板前的判断；面板没开时调用方不需要问。 */
  evaluateReadingAiDismiss(): LeaveDecision {
    const state = this.panels.readingAi;
    if (state.busy) return { kind: "blocked", notice: "请先取消或等待当前阅读 AI 请求完成。" };
    if (!state.dirty) return { kind: "allow" };
    return {
      kind: "confirm",
      message: "阅读 AI 中还有未提交的输入，确定离开吗？",
      title: "保留当前输入？",
      okLabel: "放弃输入",
      cancelLabel: "继续编辑",
    };
  }
}
