// 按行比较两段文本，切成可以逐块接受的改动块（2.0 E3 改动审阅）。
//
// 用 Myers 的 O(ND) 算法求最短编辑脚本。相邻的增删合成一块；块与块之间
// 隔着不少于 2 × CONTEXT 行未改动的内容时分开，方便逐块决定。

export type DiffLine = { kind: "same" | "del" | "add"; text: string; oldNo: number | null; newNo: number | null };

export interface DiffHunk {
  id: number;
  /** 这块在原文里替换的行：[oldStart, oldStart + oldLines)，从 0 起。 */
  oldStart: number;
  oldLines: number;
  /** 这块在新文本里的行。 */
  newStart: number;
  newLines: number;
  /** 含前后各 CONTEXT 行上下文，用于显示。 */
  lines: DiffLine[];
}

export const CONTEXT = 3;
/** 超过这么多行的文本不逐行比较，只能整份接受或拒绝。 */
export const MAX_DIFF_LINES = 20_000;

/** 按换行切行，保留每行末尾的换行符；这样拼回去与原文逐字节一致。 */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.match(/[^\n]*\n|[^\n]+$/g);
  return lines ?? [];
}

type Op = { kind: "same" | "del" | "add"; oldIndex: number; newIndex: number };

/** 最短编辑脚本。返回逐行操作，按出现顺序。 */
export function diffOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = max === 0;
  for (let d = 0; d <= max && !found; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = true; break; }
    }
  }
  if (max === 0) return [];
  trace.push(v.slice());
  // 回溯：从终点沿 trace 逆推每一步。
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0; d -= 1) {
    const vd = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[offset + k - 1] < vd[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : vd[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1; y -= 1;
      ops.push({ kind: "same", oldIndex: x, newIndex: y });
    }
    if (d === 0) break;
    if (x === prevX) { y -= 1; ops.push({ kind: "add", oldIndex: x, newIndex: y }); }
    else { x -= 1; ops.push({ kind: "del", oldIndex: x, newIndex: y }); }
  }
  while (x > 0 && y > 0) { x -= 1; y -= 1; ops.push({ kind: "same", oldIndex: x, newIndex: y }); }
  return ops.reverse();
}

/** 两段文本的改动块。完全相同时返回空数组。 */
export function diffHunks(before: string, after: string): DiffHunk[] {
  const a = splitLines(before);
  const b = splitLines(after);
  const ops = diffOps(a, b);
  const hunks: DiffHunk[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index].kind === "same") { index += 1; continue; }
    // 找到这一段改动的范围，把间隔不超过 2 × CONTEXT 行的改动并进来。
    let end = index;
    for (;;) {
      while (end < ops.length && ops[end].kind !== "same") end += 1;
      let gap = end;
      while (gap < ops.length && ops[gap].kind === "same") gap += 1;
      if (gap < ops.length && gap - end <= 2 * CONTEXT) { end = gap; continue; }
      break;
    }
    const first = ops[index];
    const changed = ops.slice(index, end);
    const oldLines = changed.filter((op) => op.kind !== "add").length;
    const newLines = changed.filter((op) => op.kind !== "del").length;
    const before = ops.slice(Math.max(0, index - CONTEXT), index);
    let afterEnd = end;
    while (afterEnd < ops.length && afterEnd < end + CONTEXT && ops[afterEnd].kind === "same") afterEnd += 1;
    const after = ops.slice(end, afterEnd);
    const toLine = (op: Op): DiffLine => ({
      kind: op.kind,
      text: op.kind === "add" ? b[op.newIndex] : a[op.oldIndex],
      oldNo: op.kind === "add" ? null : op.oldIndex + 1,
      newNo: op.kind === "del" ? null : op.newIndex + 1,
    });
    hunks.push({
      id: hunks.length,
      oldStart: first.oldIndex,
      oldLines,
      newStart: first.newIndex,
      newLines,
      lines: [...before, ...changed, ...after].map(toLine),
    });
    index = end;
  }
  return hunks;
}

/**
 * 只采纳选中的改动块，其余保持原文。全部选中时结果等于 after，全不选时等于 before。
 * hunks 必须是 diffHunks(before, after) 的结果。
 */
export function applyHunks(before: string, after: string, hunks: DiffHunk[], accepted: ReadonlySet<number>): string {
  const a = splitLines(before);
  const b = splitLines(after);
  const out: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    out.push(...a.slice(cursor, hunk.oldStart));
    if (accepted.has(hunk.id)) out.push(...b.slice(hunk.newStart, hunk.newStart + hunk.newLines));
    else out.push(...a.slice(hunk.oldStart, hunk.oldStart + hunk.oldLines));
    cursor = hunk.oldStart + hunk.oldLines;
  }
  out.push(...a.slice(cursor));
  return out.join("");
}

/** 行数太多时不逐行比较。 */
export function diffTooLarge(before: string, after: string): boolean {
  return splitLines(before).length + splitLines(after).length > MAX_DIFF_LINES;
}
