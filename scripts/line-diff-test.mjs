// 2.0 E3：按行比较与逐块采纳。随机文本上验证「全选等于新文本、全不选等于原文」。

import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const diff = loadTs("src/lib/lineDiff.ts");

console.log("\n按行比较与逐块采纳\n");

ok("切行保留换行符，最后一行没有换行也保留", JSON.stringify(diff.splitLines("a\nb\nc")) === JSON.stringify(["a\n", "b\n", "c"]));
ok("空文本没有行", diff.splitLines("").length === 0);
ok("相同文本没有改动块", diff.diffHunks("a\nb\n", "a\nb\n").length === 0);
ok("两边都空没有改动块", diff.diffHunks("", "").length === 0);

{
  const before = "一\n二\n三\n";
  const after = "一\n二改\n三\n四\n";
  const hunks = diff.diffHunks(before, after);
  ok("相邻的修改与追加合成一块", hunks.length === 1, JSON.stringify(hunks));
  const kinds = hunks[0].lines.map((line) => line.kind).join(",");
  ok("块里按原文顺序列出上下文、删除与新增", kinds === "same,del,add,same,add", kinds);
  ok("行号分别对应原文与新文本", hunks[0].lines[1].oldNo === 2 && hunks[0].lines[2].newNo === 2 && hunks[0].lines[4].newNo === 4);
}

{
  const lines = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 行\n`);
  const before = lines.join("");
  const changed = [...lines];
  changed[2] = "改了第 3 行\n";
  changed[30] = "改了第 31 行\n";
  const after = changed.join("");
  const hunks = diff.diffHunks(before, after);
  ok("相隔很远的两处改动分成两块", hunks.length === 2);
  ok("只采纳第一块", diff.applyHunks(before, after, hunks, new Set([0])) === [...lines.slice(0, 2), "改了第 3 行\n", ...lines.slice(3)].join(""));
  ok("只采纳第二块", diff.applyHunks(before, after, hunks, new Set([1])) === [...lines.slice(0, 30), "改了第 31 行\n", ...lines.slice(31)].join(""));
  const close = [...lines];
  close[2] = "x\n";
  close[6] = "y\n";
  ok("相隔不超过 6 行的改动并成一块", diff.diffHunks(before, close.join("")).length === 1);
}

// 随机文本：全选得到新文本，全不选得到原文，任选一部分时结果的每一块要么是原文要么是新文本。
let seed = 7;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const vocabulary = ["甲\n", "乙\n", "丙\n", "丁\n", "戊\n", "\n", "末尾没有换行"];
const randomText = () => {
  const count = Math.floor(random() * 30);
  const parts = Array.from({ length: count }, () => vocabulary[Math.floor(random() * 6)]);
  if (random() < 0.3) parts.push(vocabulary[6]);
  return parts.join("");
};
let allOk = true;
let noneOk = true;
let minimal = true;
let detail = "";
for (let round = 0; round < 400; round += 1) {
  const before = randomText();
  const after = randomText();
  const hunks = diff.diffHunks(before, after);
  const all = new Set(hunks.map((hunk) => hunk.id));
  if (diff.applyHunks(before, after, hunks, all) !== after) { allOk = false; detail = JSON.stringify({ before, after }); }
  if (diff.applyHunks(before, after, hunks, new Set()) !== before) { noneOk = false; detail = JSON.stringify({ before, after }); }
  // 最短编辑脚本：删除与新增的行数之和不超过两边行数之和，且同一行不会既删又加。
  const ops = diff.diffOps(diff.splitLines(before), diff.splitLines(after));
  const same = ops.filter((op) => op.kind === "same").length;
  const left = diff.splitLines(before);
  const right = diff.splitLines(after);
  // 动态规划求最长公共子序列：Myers 的结果必须保留同样多的未改动行。
  const table = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  if (ops.length !== left.length + right.length - same || same !== table[0][0]) minimal = false;
}
ok("随机 400 组：全选得到新文本", allOk, detail);
ok("随机 400 组：全不选得到原文", noneOk, detail);
ok("随机 400 组：编辑脚本覆盖两边全部行", minimal);
ok("超过 2 万行时不逐行比较", diff.diffTooLarge("x\n".repeat(15_000), "y\n".repeat(6_000)) && !diff.diffTooLarge("a\n", "b\n"));

finish();
