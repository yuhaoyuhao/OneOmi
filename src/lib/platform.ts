/**
 * 平台判断与快捷键文案。
 *
 * 项目没有 plugin-os，WebView2 的 userAgent 带 "Windows"，用它判断就够了。
 * 键盘事件本身一直同时认 metaKey 与 ctrlKey，这里只管「屏幕上写什么」。
 */

export function isWindows(): boolean {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent ?? "");
}

const WINDOWS_KEY_NAMES: Record<string, string> = {
  "⌘": "Ctrl",
  "⌃": "Ctrl",
  "⇧": "Shift",
  "⌥": "Alt",
  "↵": "Enter",
};

/**
 * 快捷键文案统一按 macOS 写法书写（`⌘K`、`⌘ ⇧ F`、`⌘ ↵`），
 * macOS 上原样返回；Windows 上转成 `Ctrl+K`、`Ctrl+Shift+F`、`Ctrl+Enter`。
 */
export function shortcutLabel(combo: string): string {
  if (!isWindows()) return combo;
  return Array.from(combo.replace(/\s+/g, ""), (key) => WINDOWS_KEY_NAMES[key] ?? key).join("+");
}

/** 给 `<html>` 打上 `data-platform`，让 CSS 按平台调整（目前只有 windows）。 */
export function applyPlatformAttribute(root: HTMLElement = document.documentElement): void {
  if (isWindows()) root.dataset.platform = "windows";
}
