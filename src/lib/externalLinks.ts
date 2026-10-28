import { api } from "./api";

/** 链接状态提示事件：由需要展示反馈的组件（如编辑器）监听。 */
export const LINK_STATUS_EVENT = "oneomi-link-status";

function report(message: string) {
  window.dispatchEvent(new CustomEvent(LINK_STATUS_EVENT, { detail: message }));
}

/**
 * 应用内所有 <a> 点击一律交给系统浏览器，不让 WebView 整页导航。
 *
 * 🔴 必须在 document 捕获阶段拦截：Markdown 渲染区、聊天面板、标注视图
 *    都用 dangerouslySetInnerHTML 注入内容，普通 <a> 一点就会整页导航，
 *    未保存的内容当场丢失。HTML 预览在独立 iframe 内，不受此处影响。
 */
export function installExternalLinkGuard(): () => void {
  const onClick = (event: MouseEvent) => {
    const anchor = (event.target as Element | null)?.closest?.("a");
    if (!anchor) return;
    const raw = anchor.getAttribute("href") ?? "";
    // 页内锚点不离开当前文档，放行。
    if (!raw || raw.startsWith("#")) return;
    event.preventDefault();
    let target: string;
    try {
      target = new URL(raw, window.location.href).toString();
    } catch {
      report(`链接无法解析：${raw.slice(0, 120)}`);
      return;
    }
    if (!/^https?:/i.test(target)) {
      report("已拦截非网页链接：只允许 http/https 交给系统浏览器打开。");
      return;
    }
    void api.openUrl(target).catch((error: unknown) => {
      report(`无法用系统浏览器打开：${error instanceof Error ? error.message : String(error)}`);
    });
  };
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}
