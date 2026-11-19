import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import "./pages.css";

/**
 * 标题栏的四个页面标签：文件、知识库、我的笔记、复习。
 * 四个都是同一个窗口里的整页，不是弹窗；选中标记是一块在标签之间滑动的底。
 */
export type AppView = "files" | "knowledge" | "notes" | "review";

export const APP_VIEWS: readonly AppView[] = ["files", "knowledge", "notes", "review"];

const LABELS: Record<AppView, string> = { files: "文件", knowledge: "知识库", notes: "我的笔记", review: "复习" };

/** 从 from 切到 to 时内容的滑入方向：标签在右边就从右边进来。 */
export function viewDirection(from: AppView, to: AppView): "forward" | "back" {
  return APP_VIEWS.indexOf(to) >= APP_VIEWS.indexOf(from) ? "forward" : "back";
}

export interface AppNavProps {
  view: AppView;
  /** 今天要复习的张数；0 不显示。 */
  reviewCount: number;
  onSelect: (view: AppView) => void;
}

export function AppNav({ view, reviewCount, onSelect }: AppNavProps) {
  const navRef = useRef<HTMLElement>(null);
  const [marker, setMarker] = useState<{ left: number; width: number } | null>(null);

  const measure = useCallback(() => {
    const active = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!active || active.offsetWidth === 0) return;
    setMarker((current) => (current && current.left === active.offsetLeft && current.width === active.offsetWidth
      ? current
      : { left: active.offsetLeft, width: active.offsetWidth }));
  }, []);

  // 复习张数变化会改变标签宽度，所以它也是依赖。
  useLayoutEffect(measure, [measure, view, reviewCount]);
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  return (
    <nav ref={navRef} className="app-nav" aria-label="工作台导航">
      {marker && <span className="app-nav-marker" aria-hidden="true" style={{ width: marker.width, transform: `translateX(${marker.left}px)` }} />}
      {APP_VIEWS.map((item) => (
        <button
          key={item}
          type="button"
          className={`app-nav-item${item === view ? " is-active" : ""}`}
          aria-current={item === view ? "page" : undefined}
          title={item === "review" ? "今日复习" : undefined}
          onClick={() => onSelect(item)}
        >
          {LABELS[item]}
          {item === "review" && reviewCount > 0 && <span className="app-nav-count" aria-label={`今天 ${reviewCount} 张`}>{reviewCount}</span>}
        </button>
      ))}
    </nav>
  );
}
