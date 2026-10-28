// Trusted reader bridge. Publication scripts never enter this opaque-origin frame.
(() => {
  let token = null;
  let initialized = false;
  let scrollTimer;
  const send = (type, values = {}) => parent.postMessage({ type, token, ...values }, "*");
  const locate = (fragment) => {
    if (!fragment) return false;
    let id;
    try { id = decodeURIComponent(fragment); } catch { id = fragment; }
    const target = document.getElementById(id) || [...document.getElementsByName(id)][0];
    if (!target) return false;
    target.scrollIntoView({ block: "start" });
    return true;
  };
  const style = document.createElement("style");
  document.head.append(style);
  addEventListener("message", (event) => {
    if (event.source !== parent || !event.data || typeof event.data !== "object") return;
    const data = event.data;
    if (data.type === "oneomi-epub-init") {
      if (typeof data.token !== "string" || (token && token !== data.token)) return;
      token = data.token;
    } else if (!token || data.token !== token) return;
    if (data.type === "oneomi-epub-init" || data.type === "oneomi-epub-style") {
      const fonts = ["Georgia, 'Times New Roman', serif", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif", "'PingFang SC', 'Hiragino Sans GB', sans-serif", "'STKaiti', KaiTi, serif"];
      const family = fonts.includes(data.fontFamily) ? data.fontFamily : fonts[0];
      const size = Number.isFinite(data.fontSize) ? Math.max(12, Math.min(30, data.fontSize)) : 18;
      style.textContent = `html{font-size:${size}px}body{font-family:${family};font-size:1rem;line-height:1.72}img,svg,video{max-width:100%;height:auto}pre{max-width:100%;overflow-x:auto;white-space:pre-wrap}a{color:#3569a8}`;
      if (!initialized) {
        initialized = true;
        requestAnimationFrame(() => {
          if (!locate(typeof data.fragment === "string" ? data.fragment : "")) {
            const top = Number.isFinite(data.scrollTop) ? Math.max(0, data.scrollTop) : 0;
            (document.scrollingElement || document.documentElement).scrollTop = top;
          }
        });
      }
    } else if (data.type === "oneomi-epub-locate" && typeof data.fragment === "string") {
      locate(data.fragment);
    } else if (data.type === "oneomi-epub-print") {
      print();
    }
  });
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a");
    if (!link) return;
    event.preventDefault();
    if (!token) return;
    const href = link.getAttribute("data-epub-href");
    const external = link.getAttribute("data-external-href");
    if (href) send("oneomi-epub-link", { href });
    else if (external && /^https?:\/\//i.test(external)) send("oneomi-epub-external", { url: external });
  }, true);
  document.addEventListener("scroll", () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (token) send("oneomi-epub-scroll", { top: (document.scrollingElement || document.documentElement).scrollTop });
    }, 160);
  }, { passive: true });
  send("oneomi-epub-ready");
})();
