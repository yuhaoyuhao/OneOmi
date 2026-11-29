// 无障碍静态检查（2.0 H13）：扫描 TSX，找出读屏软件读不出名字的按钮、没有标签的输入框、
// 只能用鼠标点的元素。规则刻意保守：动态内容（{表达式}）一律视为有名字，只报确定的问题。

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const NAME_ATTRS = ["aria-label", "aria-labelledby", "title"];
const INTERACTIVE_ROLES = new Set(["button", "link", "option", "tab", "menuitem", "menuitemradio", "menuitemcheckbox", "checkbox", "radio", "switch", "row", "gridcell", "treeitem", "slider", "spinbutton", "textbox", "combobox", "separator"]);
const NON_INTERACTIVE = new Set(["div", "span", "li", "section", "article", "p", "img", "svg", "header", "footer", "main", "aside", "ul", "ol", "tr", "td", "label", "figure", "pre", "code", "strong", "small", "h1", "h2", "h3", "h4"]);
/** 只有符号、没有文字：读屏读出来是「乘号」「左指单尖括号」，不是动作。 */
const SYMBOL_ONLY = /^[\s×✕✖⋯…·•←→↑↓‹›«»↻⟳⤢⤡＋+−\-–—✓✔☆★▾▸▴◂▲▼◀▶⌄⌃⏎↵|/\\:;,.()[\]{}<>!?#%*=_~^`'"0-9]*$/;

function attrs(node) {
  const out = new Map();
  for (const prop of node.attributes.properties) {
    if (ts.isJsxAttribute(prop)) {
      const name = prop.name.getText();
      let value = true;
      if (prop.initializer && ts.isStringLiteral(prop.initializer)) value = prop.initializer.text;
      else if (prop.initializer) value = { expression: prop.initializer.getText() };
      out.set(name, value);
    } else {
      // {...props}：名字可能来自展开，按有名字处理。
      out.set("...spread", true);
    }
  }
  return out;
}

function hasName(map) {
  return map.has("...spread") || NAME_ATTRS.some((name) => {
    const value = map.get(name);
    return value !== undefined && value !== "" ;
  });
}

/** 子节点里是否有可读的文字。表达式与组件（除 Icon 外）都按有文字处理。 */
function childrenText(element) {
  if (!ts.isJsxElement(element)) return { readable: false, symbols: "" };
  let readable = false;
  let symbols = "";
  const visit = (child) => {
    if (ts.isJsxText(child)) {
      const text = child.getText().trim();
      if (!text) return;
      if (SYMBOL_ONLY.test(text)) symbols += text;
      else readable = true;
    } else if (ts.isJsxExpression(child)) {
      if (child.expression) {
        if (ts.isStringLiteral(child.expression)) {
          const text = child.expression.text.trim();
          if (text && !SYMBOL_ONLY.test(text)) readable = true;
          else symbols += text;
        } else {
          readable = true;
        }
      }
    } else if (ts.isJsxSelfClosingElement(child)) {
      const tag = child.tagName.getText();
      const map = attrs(child);
      if (tag === "Icon" || tag === "svg" || tag === "img") {
        if (map.has("aria-label") || (tag === "img" && typeof map.get("alt") === "string" && map.get("alt"))) readable = true;
      } else {
        readable = true;
      }
    } else if (ts.isJsxElement(child)) {
      const tag = child.openingElement.tagName.getText();
      const map = attrs(child.openingElement);
      if (map.get("aria-hidden") === "true" || map.get("aria-hidden") === true) return;
      if (tag === "svg") return;
      if (/^[A-Z]/.test(tag) && tag !== "Icon") { readable = true; return; }
      child.children.forEach(visit);
    } else if (ts.isJsxFragment(child)) {
      child.children.forEach(visit);
    }
  };
  element.children.forEach(visit);
  return { readable, symbols };
}

function insideLabel(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isJsxElement(current) && current.openingElement.tagName.getText() === "label") return true;
  }
  return false;
}

export function scanSource(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const issues = [];
  const report = (node, kind, detail) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    issues.push({ file, line: line + 1, kind, detail });
  };
  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = opening.tagName.getText();
      const map = attrs(opening);
      const role = typeof map.get("role") === "string" ? map.get("role") : null;
      if (tag === "button" || role === "button" || role === "tab" || role === "menuitem") {
        if (!hasName(map)) {
          const { readable, symbols } = childrenText(node);
          if (!readable) report(opening, "button-name", symbols ? `只有符号「${symbols}」` : "没有文字");
        }
      }
      if (tag === "input" || tag === "textarea" || tag === "select") {
        const type = map.get("type");
        const hidden = type === "hidden" || map.has("hidden");
        if (!hidden && !hasName(map) && !map.has("id") && !insideLabel(node)) report(opening, "field-label", `<${tag}${typeof type === "string" ? ` type="${type}"` : ""}> 没有标签`);
      }
      // 只阻止冒泡的 onClick（弹窗本体防止点穿遮罩）不是动作，不需要键盘入口。
      const click = map.get("onClick");
      const stopOnly = typeof click === "object" && /^\{\s*\(?\s*\w*\s*\)?\s*=>\s*\w+\.stopPropagation\(\)\s*\}$/.test(click.expression);
      if (NON_INTERACTIVE.has(tag) && map.has("onClick") && !stopOnly) {
        const keyboard = map.has("onKeyDown") || map.has("onKeyUp");
        const focusable = map.has("tabIndex");
        const interactiveRole = role && INTERACTIVE_ROLES.has(role);
        if (role !== "presentation" && role !== "none" && !(interactiveRole && focusable) && !keyboard) {
          const className = typeof map.get("className") === "string" ? map.get("className") : "";
          report(opening, "click-only", `<${tag}${className ? ` class="${className}"` : ""}> 有 onClick，键盘无法触发`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return issues;
}

export function scanTree(root) {
  const issues = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tsx")) {
        // Keep exception paths stable across POSIX and Windows runners.
        const relative = path.relative(process.cwd(), full).split(path.sep).join("/");
        issues.push(...scanSource(relative, fs.readFileSync(full, "utf8")));
      }
    }
  };
  walk(root);
  return issues;
}

/** WCAG 2 相对亮度与对比度。只接受 #rgb / #rrggbb。 */
export function luminance(hex) {
  const value = hex.replace("#", "");
  const full = value.length === 3 ? [...value].map((c) => c + c).join("") : value;
  const channel = (index) => {
    const c = parseInt(full.slice(index, index + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** 从 styles.css 取三套主题的颜色变量：浅色、跟随系统的深色、手动深色。深色未覆盖的沿用浅色。 */
export function themeTokens(css) {
  const block = (pattern) => {
    const start = css.search(pattern);
    if (start < 0) return {};
    const open = css.indexOf("{", start);
    let depth = 0;
    let end = open;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      if (css[i] === "}") { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    const tokens = {};
    for (const match of css.slice(open + 1, end).matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) tokens[match[1]] = match[2].trim();
    return tokens;
  };
  const light = block(/^:root\s*\{/m);
  const systemDark = { ...light, ...block(/:root:not\(\[data-theme="light"\]\)\s*\{/) };
  const manualDark = { ...light, ...block(/^:root\[data-theme="dark"\]\s*\{/m) };
  return { light, systemDark, manualDark };
}
