// npm test 的入口：发现 scripts/ 下全部 *-test.mjs，交给 Node 自带的测试运行器并行执行。
//
// 用法：
//   node scripts/run-tests.mjs            跑全部
//   node scripts/run-tests.mjs pdf chat   只跑文件名含 pdf 或 chat 的
//
// 新增测试只要命名为 scripts/<名字>-test.mjs 就会被跑到，不需要再登记。

import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));

// 这三个是带参数的离线工具，名字以 -test 结尾但不能无参运行。
// 它们的用法见各自文件头部与 docs/embedding-runtime.md、docs/knowledge-validation-results.md。
const NEEDS_ARGUMENTS = new Set([
  "embedding-tokenizer-test.mjs",
  "knowledge-stress-test.mjs",
  "knowledge-wire-test.mjs",
]);

const filters = process.argv.slice(2);
const files = readdirSync(SCRIPTS)
  .filter((name) => name.endsWith("-test.mjs") && !NEEDS_ARGUMENTS.has(name))
  .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
  .sort()
  .map((name) => join(SCRIPTS, name));

if (files.length === 0) {
  console.error(`没有匹配的测试文件：${filters.join(" ")}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
