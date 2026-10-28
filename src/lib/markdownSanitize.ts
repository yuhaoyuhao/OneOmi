import DOMPurify from "dompurify";

const REMOTE_RESOURCE_TAGS = new Set(["IMG", "SOURCE", "VIDEO", "AUDIO"]);
const REMOTE_RESOURCE_ATTRS = ["src", "poster", "srcset"] as const;

function isRemoteResource(value: string): boolean {
  // Browsers normalize ASCII whitespace and backslashes while resolving URLs.
  // Normalize only this security check; preserve the original value when it is
  // a local resource so filenames are not changed as a side effect.
  const url = value.trim().replace(/[\t\n\r]/g, "").replace(/\\/g, "/");
  if (!url || url.startsWith("data:") || url.startsWith("blob:")) return false;
  return url.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(url);
}

/**
 * Sanitization is used at more than one HTML boundary. Keep the hooks here so
 * a viewer cannot accidentally omit the remote-resource and noopener rules.
 */
function installSanitizeHooks(): void {
  if (typeof DOMPurify.addHook !== "function") return;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (typeof node.getAttribute !== "function") return;

    if (node.nodeName === "A" && node.getAttribute("target")?.toLowerCase() === "_blank") {
      const rel = new Set((node.getAttribute("rel") ?? "").split(/\s+/).filter(Boolean));
      rel.add("noopener");
      rel.add("noreferrer");
      node.setAttribute("rel", Array.from(rel).join(" "));
    }

    if (!REMOTE_RESOURCE_TAGS.has(node.nodeName)) return;
    for (const attr of REMOTE_RESOURCE_ATTRS) {
      const value = node.getAttribute(attr);
      if (attr === "srcset") {
        if (!value) continue;
        // A data URI contains its own comma. In normal srcset formatting the
        // candidate separator is followed by whitespace, so preserve the data
        // URI while still filtering remote candidates.
        const candidates = value.split(/,\s+/);
        const safe = candidates.filter((candidate) => {
          const url = candidate.trim().split(/\s+/)[0] ?? "";
          return url && !isRemoteResource(url);
        });
        if (safe.length === candidates.length) continue;
        if (safe.length > 0) {
          node.setAttribute(attr, safe.join(", "));
        } else {
          node.removeAttribute(attr);
        }
        node.setAttribute("data-blocked-srcset", value.slice(0, 200));
        continue;
      }
      if (!value || !isRemoteResource(value)) continue;
      node.removeAttribute(attr);
      node.setAttribute(`data-blocked-${attr}`, value.slice(0, 200));
      if (node.nodeName === "IMG" && !node.getAttribute("alt")) {
        node.setAttribute("alt", "（已拦截的远程图片）");
      }
    }
  });
}

installSanitizeHooks();

/** Viewer and index must retain exactly the same text nodes. */
export function sanitizeMarkdownHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ["target", "loading"],
    FORBID_TAGS: ["style", "link"],
    FORBID_ATTR: ["style"],
  });
}
