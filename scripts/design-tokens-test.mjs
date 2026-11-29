// 文档保存全局 token 的用途；主题与数值在样式表中维护。
import assert from "node:assert/strict";
import { readSource } from "./lib/harness.mjs";

const css = readSource("src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
const root = css.match(/^:root\s*\{([^}]+)\}/m)?.[1];
assert.ok(root, "缺少全局 :root 定义");
const names = source => [...source.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]);
const base = names(root);
const docs = readSource("docs/design-tokens.md");
const documented = [...docs.matchAll(/^\|\s*\x60(--[\w-]+)\x60\s*\|/gm)].map(match => match[1]);
assert.equal(new Set(base).size, base.length, ":root 中有重复定义");
assert.deepEqual(documented.sort(), base.sort(), "文档的用途表须与全局 token 一一对应");
for (const block of css.matchAll(/:root(?:\[data-theme="dark"\]|:not\(\[data-theme="light"\]\))\s*\{([^}]+)\}/g)) {
  for (const name of names(block[1])) assert.ok(base.includes(name), "主题覆盖了未定义的 token " + name);
}
console.log(base.length + " 个全局 token 与语义索引一致");
