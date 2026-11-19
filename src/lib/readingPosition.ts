// 当前阅读位置（2.0 H6）：阅读器上报，沉浸模式的边缘浮条读取。只在内存里，不写盘；
// 续读位置仍由 readingProgress.ts 保存。
import { useEffect, useState } from "react";

export interface ReadingPosition {
  /** 全文进度，0–1。 */
  ratio: number;
  /** 位置说明，例如「第 3 / 12 章」。 */
  label?: string;
}

const positions = new Map<string, ReadingPosition>();
const listeners = new Set<() => void>();

export function reportReadingPosition(path: string, position: ReadingPosition) {
  const ratio = Number.isFinite(position.ratio) ? Math.min(1, Math.max(0, position.ratio)) : 0;
  const previous = positions.get(path);
  if (previous && Math.abs(previous.ratio - ratio) < 0.001 && previous.label === position.label) return;
  positions.set(path, { ratio, ...(position.label ? { label: position.label } : {}) });
  for (const listener of [...listeners]) listener();
}

export function readingPositionOf(path: string): ReadingPosition | null {
  return positions.get(path) ?? null;
}

export function useReadingPosition(path: string | null): ReadingPosition | null {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((value) => value + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return path ? readingPositionOf(path) : null;
}

/** 沉浸模式浮条上的文字：页码优先，其次是阅读器给的说明，最后是百分比。 */
export function immersiveLabel(options: { page?: number; pageCount?: number; position: ReadingPosition | null; pageUnit?: "页" | "章" }): { text: string; ratio: number | null } {
  const { page, pageCount, position, pageUnit = "页" } = options;
  if (position) {
    const percent = `${Math.round(position.ratio * 100)}%`;
    return { text: position.label ? `${position.label} · ${percent}` : percent, ratio: position.ratio };
  }
  if (page && pageCount && pageCount > 0) {
    const ratio = pageCount > 1 ? (page - 1) / (pageCount - 1) : 1;
    return { text: `第 ${page} / ${pageCount} ${pageUnit} · ${Math.round(ratio * 100)}%`, ratio };
  }
  return { text: "", ratio: null };
}
