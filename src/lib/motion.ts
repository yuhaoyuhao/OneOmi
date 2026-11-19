/**
 * 系统「减少动态效果」（2.0 H13）。
 *
 * CSS 里的过渡与动画由 styles.css 末尾的 `prefers-reduced-motion` 规则统一关掉；
 * 但 JS 里写明 `behavior: "smooth"` 的滚动不受 CSS 控制，必须改用这里的 `scrollMotion()`。
 */

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** 定位与跳转时的滚动方式：减少动态效果时直接跳到位置。 */
export function scrollMotion(): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : "smooth";
}
