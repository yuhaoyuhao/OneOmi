// 2.0 D1 双语对照的 DOM 部分。一份源码，三处使用：
// - 主窗口的 Markdown 阅读：bilingualDom.ts 以副作用方式引入；
// - EPUB 章节 iframe：以 `?url` 作为第二个受信脚本加载，CSP 只放行这两个脚本；
// - HTML 预览 iframe：以 `?raw` 内联进预览拦截脚本。
// 约束：不引用外部变量，只用 Safari 14 支持的语法。
//
// 译文放进宿主元素的 shadow root。宿主没有 light DOM 子节点，所以正文的
// textContent、文字节点与标注偏移都不变；查找、标注、阅读位置照常工作。
// 「仅译文」把段落自己的内容收进一个 display:none 的包裹元素，没有译文的段落
// 不包裹，继续显示原文。
(function (scope) {
  "use strict";
  if (scope.OneOmiBilingual) return;

  var SEGMENT_SELECTOR = "p,h1,h2,h3,h4,h5,h6,li,dt,dd,td,th,blockquote,figcaption,caption,summary,div";
  var NESTED_BLOCK = /^(P|UL|OL|DL|DIV|PRE|BLOCKQUOTE|TABLE|H[1-6]|SECTION|ARTICLE|ASIDE|FIGURE|HR|DETAILS|FORM|HEADER|FOOTER|NAV|MAIN|ADDRESS|FIELDSET)$/;
  var SKIP_ANCESTOR = "pre,code,script,style,svg,math,textarea,noscript,template,.omi-mermaid,.omi-math,.omi-tr,[data-omi-tr-skip]";
  var LETTER = /\p{L}/u;
  var MAX_TEXT = 4000;
  var SRC_CLASS = "omi-tr-src";
  var HOST_CLASS = "omi-tr";
  var STYLE =
    ":host{display:block;margin:.3em 0 0;font-size:.95em;color:var(--omi-tr-color,inherit);opacity:var(--omi-tr-opacity,.82);font-style:normal}" +
    ":host([data-mode=translation]){margin:0;font-size:1em;opacity:1;color:inherit}" +
    ".t{white-space:pre-wrap}";

  function normalize(text) {
    return String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  }

  function directChild(block, className) {
    for (var child = block.firstElementChild; child; child = child.nextElementSibling) {
      if (child.classList.contains(className)) return child;
    }
    return null;
  }

  function hasNestedBlock(element) {
    for (var child = element.firstElementChild; child; child = child.nextElementSibling) {
      if (NESTED_BLOCK.test(child.tagName)) return true;
    }
    return false;
  }

  /** 段落自己的节点：遇到第一个块级子元素为止（列表项里的子列表单独成段）。 */
  function ownNodes(block) {
    var nodes = [];
    for (var child = block.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1) {
        if (child.classList.contains(HOST_CLASS)) continue;
        if (NESTED_BLOCK.test(child.tagName)) break;
      }
      nodes.push(child);
    }
    return nodes;
  }

  function ownText(block) {
    var wrapper = directChild(block, SRC_CLASS);
    if (wrapper) return normalize(wrapper.textContent);
    var nodes = ownNodes(block);
    var text = "";
    for (var index = 0; index < nodes.length; index += 1) text += nodes[index].textContent || "";
    return normalize(text);
  }

  function translatable(text) {
    return text.length >= 2 && text.length <= MAX_TEXT && LETTER.test(text);
  }

  function blocks(root) {
    var found = [];
    var list = root.querySelectorAll(SEGMENT_SELECTOR);
    for (var index = 0; index < list.length; index += 1) {
      var block = list[index];
      if (block.closest(SKIP_ANCESTOR)) continue;
      // div 只在没有块级子元素时算一段：常见网页把正文直接写在 div 里。
      if (block.tagName === "DIV" && hasNestedBlock(block)) continue;
      var text = ownText(block);
      if (translatable(text)) found.push({ block: block, text: text });
    }
    return found;
  }

  /** 页面里需要翻译的段落原文：已规范化、去重、按文档顺序。 */
  function collect(root) {
    var seen = new Set();
    var texts = [];
    var found = blocks(root);
    for (var index = 0; index < found.length; index += 1) {
      if (!seen.has(found[index].text)) {
        seen.add(found[index].text);
        texts.push(found[index].text);
      }
    }
    return texts;
  }

  function unwrap(block) {
    var host = directChild(block, HOST_CLASS);
    if (host) block.removeChild(host);
    var wrapper = directChild(block, SRC_CLASS);
    if (!wrapper) return;
    while (wrapper.firstChild) block.insertBefore(wrapper.firstChild, wrapper);
    block.removeChild(wrapper);
  }

  function ensure(block, doc) {
    var wrapper = directChild(block, SRC_CLASS);
    if (!wrapper) {
      var nodes = ownNodes(block);
      wrapper = doc.createElement("span");
      wrapper.className = SRC_CLASS;
      block.insertBefore(wrapper, nodes[0] || block.firstChild);
      for (var index = 0; index < nodes.length; index += 1) wrapper.appendChild(nodes[index]);
    }
    var host = directChild(block, HOST_CLASS);
    if (!host) {
      host = doc.createElement("span");
      host.className = HOST_CLASS;
      host.setAttribute("data-omi-tr-skip", "");
      var shadow = host.attachShadow({ mode: "open" });
      var style = doc.createElement("style");
      style.textContent = STYLE;
      shadow.appendChild(style);
      var text = doc.createElement("span");
      text.className = "t";
      shadow.appendChild(text);
    }
    if (host.previousSibling !== wrapper) block.insertBefore(host, wrapper.nextSibling);
    return { wrapper: wrapper, host: host };
  }

  /**
   * 按原文查译文并画到页面上。entries 是 [原文, 译文] 数组；返回显示了译文的段数。
   * mode 为 original 时等同 clear。
   */
  function apply(root, entries, mode, options) {
    if (mode === "original") {
      clear(root);
      return 0;
    }
    var doc = root.ownerDocument || document;
    var map = new Map(entries || []);
    var lang = options && typeof options.lang === "string" ? options.lang : "";
    var shown = 0;
    root.setAttribute("data-omi-bilingual", mode);
    var found = blocks(root);
    for (var index = 0; index < found.length; index += 1) {
      var block = found[index].block;
      var translation = map.get(found[index].text);
      if (typeof translation !== "string" || !translation) {
        unwrap(block);
        continue;
      }
      var parts = ensure(block, doc);
      parts.wrapper.style.display = mode === "translation" ? "none" : "contents";
      parts.host.setAttribute("data-mode", mode);
      if (lang) parts.host.setAttribute("lang", lang);
      var node = parts.host.shadowRoot.querySelector(".t");
      if (node.textContent !== translation) node.textContent = translation;
      shown += 1;
    }
    return shown;
  }

  function clear(root) {
    var hosts = root.querySelectorAll("." + HOST_CLASS);
    for (var index = 0; index < hosts.length; index += 1) hosts[index].parentNode.removeChild(hosts[index]);
    var wrappers = root.querySelectorAll("." + SRC_CLASS);
    for (var position = wrappers.length - 1; position >= 0; position -= 1) {
      var wrapper = wrappers[position];
      var parent = wrapper.parentNode;
      while (wrapper.firstChild) parent.insertBefore(wrapper.firstChild, wrapper);
      parent.removeChild(wrapper);
    }
    root.removeAttribute("data-omi-bilingual");
  }

  scope.OneOmiBilingual = { version: 1, normalize: normalize, collect: collect, apply: apply, clear: clear };
})(typeof globalThis !== "undefined" ? globalThis : window);
