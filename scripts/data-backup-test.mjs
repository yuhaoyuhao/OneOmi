// 2.0 F10 数据导出与恢复：前端规则（时间戳、分类、摘要）与面板行为。
// 导出与恢复本身（清单、SHA-256 校验、恢复前另存）在 Rust 单元测试里：src-tauri/src/data_backup.rs。

import React, { act } from "react";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";

installDom({ globals: ["Element", "HTMLElement", "Event", "MouseEvent", "FocusEvent", "KeyboardEvent"] });
const { createRoot } = await import("react-dom/client");
const { Simulate } = await import("react-dom/test-utils");

const { ok, finish } = createChecks();
const pure = { compilerOptions: { isolatedModules: true } };
const backup = loadTs("src/lib/dataBackup.ts", {}, pure);

console.log("\n数据导出与恢复\n");

// ── 规则 ──
{
  ok("时间戳按本地时间补零", backup.backupStamp(new Date(2026, 0, 2, 3, 4, 5)) === "20260102-030405");
  ok("标注与回收站归为标注", backup.backupCategory("annotations.json") === "annotations" && backup.backupCategory("annotations-trash.json") === "annotations");
  ok("卡片与复习记录", backup.backupCategory("cards.json") === "cards" && backup.backupCategory("reviews.json") === "reviews");
  ok("Agent 会话与文档对话归为会话", backup.backupCategory("chat-user-s1.jsonl") === "sessions" && backup.backupCategory("chat-agent-s1.jsonl") === "sessions" && backup.backupCategory("doc-chat-ab12.json") === "sessions");
  ok("其他文件归为设置与其他", backup.backupCategory("doc-meta.json") === "other" && backup.backupCategory("chat-user.json") === "other");
  const summary = backup.summarizeBackup([
    { name: "tags.json", bytes: 1, exists: false },
    { name: "chat-user-a.jsonl", bytes: 1, exists: true },
    { name: "annotations.json", bytes: 1, exists: true },
    { name: "chat-agent-a.jsonl", bytes: 1, exists: false },
  ]);
  ok("摘要按固定顺序，只列有文件的类别", summary.map((item) => item.label).join(",") === "标注,会话,设置与其他", JSON.stringify(summary));
  ok("摘要统计覆盖个数", summary[1].files === 2 && summary[1].overwrites === 1);
  ok("字节数换算", backup.formatBytes(512) === "512 B" && backup.formatBytes(2048) === "2.0 KB" && backup.formatBytes(3 * 1024 * 1024) === "3.0 MB");
  ok("时间未知时说明", backup.formatBackupTime(0) === "时间未知");
}

// ── 面板 ──
const calls = { export: [], inspect: [], restore: [], reload: 0, close: 0 };
let picks = [];
let restoreError = null;
const info = {
  dir: "/backups/OneOmi-备份-20261118-201500",
  createdAt: 1_790_000_000,
  appVersion: "1.9.9",
  dataVersion: 1,
  currentDataVersion: 2,
  bytes: 4096,
  files: [
    { name: "annotations.json", bytes: 2048, exists: true },
    { name: "cards.json", bytes: 1024, exists: false },
    { name: "chat-user-s1.jsonl", bytes: 1024, exists: true },
  ],
  removes: [],
};
// 恢复前自动保存的副本：撤销时要删掉上次恢复新建的文件（QA-02）。
const undoInfo = {
  ...info,
  dir: "/home/.oneomi/backups/pre-restore-1",
  dataVersion: 2,
  files: [{ name: "cards.json", bytes: 10, exists: true }],
  removes: ["annotations.json", "reviews.json"],
};
const panelApi = {
  dataExport: async (dir, stamp) => { calls.export.push({ dir, stamp }); return { dir: `${dir}/OneOmi-备份-${stamp}`, files: 5, bytes: 4096 }; },
  dataBackupInspect: async (dir) => { calls.inspect.push(dir); if (dir === "/not-a-backup") throw "这个目录里没有 manifest.json：它不是 OneOmi 导出的备份，或者导出没有完成"; return dir === undoInfo.dir ? undoInfo : info; },
  dataRestore: async (dir) => { calls.restore.push(dir); if (restoreError) throw new Error(restoreError); return { restored: 3, removed: 2, backup: "/home/.oneomi/backups/pre-restore-1", rewoundTo: 1 }; },
};
const { DataBackupPanel } = loadTs("src/components/DataBackupPanel.tsx", {
  "@tauri-apps/plugin-dialog": { open: async () => picks.shift() ?? null },
  "../lib/api": { api: panelApi },
  "../lib/useFocusTrap": { useFocusTrap: () => {} },
  "../lib/dataBackup": backup,
  "./data-backup.css": {},
}, pure);

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
await act(async () => {
  root.render(React.createElement(DataBackupPanel, { onClose: () => { calls.close += 1; }, onReload: () => { calls.reload += 1; } }));
  await settle();
});
const button = (text) => [...container.querySelectorAll("button")].find((item) => item.textContent === text);
const click = async (text) => { await act(async () => { Simulate.click(button(text)); await settle(); }); };

ok("对话框有标题与关闭按钮", container.querySelector('[role="dialog"]')?.getAttribute("aria-labelledby") === "data-backup-title" && button("×")?.getAttribute("aria-label") === "关闭导出与恢复");

picks = [null];
await click("选择目录并导出…");
ok("取消选择目录时不导出", calls.export.length === 0 && !container.querySelector('[role="alert"]'));

picks = ["/Users/me/Backups"];
await click("选择目录并导出…");
ok("导出到选择的目录，带本地时间戳", calls.export.length === 1 && calls.export[0].dir === "/Users/me/Backups" && /^\d{8}-\d{6}$/.test(calls.export[0].stamp));
ok("导出完成后显示文件数与位置", /已导出 5 个文件（4\.0 KB）/.test(container.querySelector('[role="status"]')?.textContent ?? "") && container.textContent.includes("/Users/me/Backups/OneOmi-备份-"));

picks = ["/not-a-backup"];
await click("选择备份目录…");
ok("不是备份的目录给出原因", /没有 manifest\.json/.test(container.querySelector('[role="alert"]')?.textContent ?? "") && !container.querySelector('[data-testid="data-backup-review"]'));

picks = [info.dir];
await click("选择备份目录…");
const review = container.querySelector('[data-testid="data-backup-review"]');
ok("恢复前列出备份内容", review && /OneOmi 1\.9\.9/.test(review.textContent) && /标注1 个文件，覆盖现有 1 个/.test(review.textContent) && /卡片1 个文件/.test(review.textContent) && /会话1 个文件，覆盖现有 1 个/.test(review.textContent), review?.textContent);
ok("恢复前写明覆盖几个现有文件", /恢复会覆盖 2 个现有文件；备份里没有的文件保持不变/.test(review.textContent));
ok("旧数据版本提示重启迁移", /较旧的数据版本（1）/.test(review.textContent));
ok("选择备份不会直接恢复", calls.restore.length === 0);

await click("取消");
ok("取消后收起确认区", !container.querySelector('[data-testid="data-backup-review"]') && calls.restore.length === 0);

picks = [undoInfo.dir];
await click("选择备份目录…");
const undoReview = container.querySelector('[data-testid="data-backup-review"]')?.textContent ?? "";
ok("撤销副本写明要删除上次恢复新建的文件", /恢复会覆盖 1 个现有文件，并删除上次恢复新建的 2 个文件（annotations\.json、reviews\.json）；备份里没有的其他文件保持不变/.test(undoReview), undoReview);
await click("取消");

picks = [info.dir];
await click("选择备份目录…");
restoreError = "恢复 cards.json 失败：磁盘已满";
await click("恢复这份备份");
ok("恢复失败显示错误，确认区保留", /磁盘已满/.test(container.querySelector('[role="alert"]')?.textContent ?? "") && container.querySelector('[data-testid="data-backup-review"]'));

restoreError = null;
await click("恢复这份备份");
ok("确认后按所选目录恢复", calls.restore.at(-1) === info.dir && calls.restore.length === 2);
const done = container.querySelector('[role="status"]:last-of-type');
ok("恢复后写明撤销方法与迁移提示", /已恢复 3 个文件，删除上次恢复新建的 2 个文件/.test(container.textContent) && container.textContent.includes("/home/.oneomi/backups/pre-restore-1") && /重新打开 OneOmi，完成数据迁移/.test(container.textContent), done?.textContent);
ok("恢复后不再显示选择备份按钮", !button("选择备份目录…"));
ok("恢复后关闭按钮改为重新载入", button("×")?.getAttribute("aria-label") === "关闭并重新载入");
await click("×");
ok("恢复后关闭会重新载入", calls.reload === 1 && calls.close === 0);
await click("重新载入");
ok("重新载入按钮", calls.reload === 2);

await act(async () => { root.unmount(); });

// ── 入口 ──
{
  const fs = await import("node:fs");
  const app = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const workspace = fs.readFileSync(new URL("../src/components/Workspace.tsx", import.meta.url), "utf8");
  const palette = fs.readFileSync(new URL("../src/components/CommandPalette.tsx", import.meta.url), "utf8");
  ok("设置里有导出与恢复入口", /onDataBackup && <button className="settings-row" onClick=\{onDataBackup\}>导出与恢复数据/.test(workspace) && /onDataBackup=\{\(\) => \{ setShowSettings\(false\); setShowDataBackup\(true\); \}\}/.test(app));
  ok("命令面板有导出与恢复入口", /cmd-data-backup/.test(palette) && /onOpenDataBackup=\{\(\) => setShowDataBackup\(true\)\}/.test(app));
}

finish();
