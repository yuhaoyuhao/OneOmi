// 2.0 I5 自动更新：前端文案与面板流程、签名脚本与 Rust 侧的消息格式。
// 检查、下载、验签与「请求不带用户标识」在 Rust 单元测试里：src-tauri/src/updater.rs。

import React, { act } from "react";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { createChecks, installDom, loadTs } from "./lib/harness.mjs";
import { PLATFORMS, SIGNATURE_DOMAIN, mergeManifest, publicKeyBase64, signAsset, signedMessage } from "./update-manifest.mjs";

installDom({ globals: ["Element", "HTMLElement", "Event", "MouseEvent", "FocusEvent", "KeyboardEvent"] });
const { createRoot } = await import("react-dom/client");
const { Simulate } = await import("react-dom/test-utils");

const { ok, finish } = createChecks();
const pure = { compilerOptions: { isolatedModules: true } };
const updates = loadTs("src/lib/updates.ts", {}, pure);
const backup = loadTs("src/lib/dataBackup.ts", {}, pure);

console.log("\n自动更新\n");

// ── 规则 ──
{
  ok("进度：没有总量时为 0", updates.progressPercent(null) === 0 && updates.progressPercent({ downloaded: 5, total: 0 }) === 0);
  ok("进度：四舍五入并限制在 0–100", updates.progressPercent({ downloaded: 1, total: 3 }) === 33 && updates.progressPercent({ downloaded: 9, total: 4 }) === 100);
  ok("安装提示按平台区分", updates.installHint("darwin-aarch64").includes("应用程序") && updates.installHint("windows-x86_64").includes("安装程序") && updates.installHint("linux-x86_64").includes("重新打开"));
}

// ── 签名脚本 ──
{
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const bytes = Buffer.from("OneOmi 安装包内容");
  const asset = signAsset(privateKey, { platform: "darwin-aarch64", version: "2.0.1", url: "https://example.invalid/OneOmi.dmg", bytes });
  ok("条目带字节数与小写 SHA-256", asset.size === bytes.length && /^[0-9a-f]{64}$/.test(asset.sha256));
  const message = Buffer.from(signedMessage("darwin-aarch64", "2.0.1", asset.size, asset.sha256));
  ok("签名能用公钥验证", verify(null, message, publicKey, Buffer.from(asset.signature, "base64")));
  ok("改了版本号就验不过", !verify(null, Buffer.from(signedMessage("darwin-aarch64", "2.0.2", asset.size, asset.sha256)), publicKey, Buffer.from(asset.signature, "base64")));
  ok("改了平台就验不过", !verify(null, Buffer.from(signedMessage("windows-x86_64", "2.0.1", asset.size, asset.sha256)), publicKey, Buffer.from(asset.signature, "base64")));

  const raw = Buffer.from(publicKeyBase64(privateKey), "base64");
  ok("公钥导出为 32 字节原始值", raw.length === 32);
  const rebuilt = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
  ok("原始公钥能还原并验签", verify(null, message, rebuilt, Buffer.from(asset.signature, "base64")));

  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  ok("拒绝未知平台", throws(() => signAsset(privateKey, { platform: "linux-x86_64", version: "2.0.1", url: "https://a/b", bytes })));
  ok("拒绝非 https 地址", throws(() => signAsset(privateKey, { platform: "darwin-aarch64", version: "2.0.1", url: "http://a/b", bytes })));
  ok("拒绝无效版本号", throws(() => signAsset(privateKey, { platform: "darwin-aarch64", version: "latest", url: "https://a/b", bytes })));

  const first = mergeManifest(null, { version: "2.0.1", notes: "修复", pubDate: "2026-11-18", platform: "darwin-aarch64", asset });
  const second = mergeManifest(first, { version: "2.0.1", platform: "windows-x86_64", asset });
  ok("同一版本合并时保留其他平台与说明", Object.keys(second.platforms).sort().join(",") === "darwin-aarch64,windows-x86_64" && second.notes === "修复" && second.pubDate === "2026-11-18");
  const next = mergeManifest(second, { version: "2.0.2", pubDate: "2026-12-01", platform: "darwin-aarch64", asset });
  ok("版本变了换成新清单", Object.keys(next.platforms).join(",") === "darwin-aarch64" && next.notes === "");
}

// ── 与 Rust 侧一致 ──
{
  const rust = readFileSync("src-tauri/src/updater.rs", "utf8");
  ok("签名前缀与 Rust 一致", rust.includes(`"${SIGNATURE_DOMAIN}`));
  ok("平台名与 Rust 的拼法一致", rust.includes('format!("{os}-{}", std::env::consts::ARCH)') && PLATFORMS.every((name) => {
    const [os, arch] = name.split("-");
    return rust.includes(`"${os}"`) && ["aarch64", "x86_64"].includes(arch);
  }));
  ok("Rust 请求不带 Cookie 与授权头", !/header\("(cookie|authorization)"/i.test(rust));
  const ts = readFileSync("src/lib/updates.ts", "utf8");
  ok("进度事件名与 Rust 一致", rust.includes(`"${updates.UPDATE_PROGRESS_EVENT}"`) && ts.includes(updates.UPDATE_PROGRESS_EVENT));
}

// ── 面板 ──
const calls = { check: 0, download: [], install: [], close: 0 };
let checkResult = null;
let checkError = null;
let downloadError = null;
let installError = null;
let progressHandler = null;
let unlistened = 0;
const panelApi = {
  updateCheck: async () => { calls.check += 1; if (checkError) throw checkError; return checkResult; },
  updateDownload: async (version) => {
    calls.download.push(version);
    progressHandler?.({ payload: { downloaded: 50, total: 200 } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (downloadError) throw new Error(downloadError);
    return { version, path: `/home/.oneomi/updates/${version}/OneOmi.dmg`, size: 200 };
  },
  updateInstall: async (version) => { calls.install.push(version); if (installError) throw installError; },
};
const { UpdatePanel } = loadTs("src/components/UpdatePanel.tsx", {
  "@tauri-apps/api/event": { listen: async (_name, handler) => { progressHandler = handler; return () => { unlistened += 1; progressHandler = null; }; } },
  "../lib/api": { api: panelApi },
  "../lib/useFocusTrap": { useFocusTrap: () => {} },
  "../lib/dataBackup": backup,
  "../lib/updates": updates,
  "./data-backup.css": {},
}, pure);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(UpdatePanel, { onClose: () => { calls.close += 1; } }));
    await settle();
  });
  const button = (text) => [...container.querySelectorAll("button")].find((item) => item.textContent.startsWith(text));
  const click = async (text) => { await act(async () => { Simulate.click(button(text)); await settle(); }); };
  return { container, root, button, click };
}

{
  checkResult = { configured: false, current: "2.0.0", platform: "darwin-aarch64", update: null };
  const view = await mount();
  ok("打开面板时检查一次", calls.check === 1);
  ok("对话框有标题与关闭按钮", view.container.querySelector('[role="dialog"]')?.getAttribute("aria-labelledby") === "update-title" && view.button("×")?.getAttribute("aria-label") === "关闭检查更新");
  ok("没有更新源时说明，且不给下载按钮", view.container.textContent.includes("没有配置更新源") && !view.button("下载并校验") && !view.button("重新检查"));
  await act(async () => { view.root.unmount(); });
}

{
  checkResult = { configured: true, current: "2.0.0", platform: "darwin-aarch64", update: null };
  const view = await mount();
  ok("已是最新版本", view.container.textContent.includes("已是最新版本（2.0.0）"));
  checkResult = { configured: true, current: "2.0.0", platform: "darwin-aarch64", update: { version: "2.0.1", notes: "修复若干问题", pubDate: "2026-11-18", size: 3 * 1024 * 1024 } };
  await view.click("重新检查");
  ok("重新检查再请求一次", calls.check === 3);
  ok("显示新版本、日期、大小与说明", view.container.textContent.includes("当前 2.0.0 → 新版本 2.0.1 · 2026-11-18 · 3.0 MB") && view.container.textContent.includes("修复若干问题"));

  downloadError = "签名校验失败：安装包可能被篡改";
  await view.click("下载并校验");
  ok("下载请求带版本号", calls.download.at(-1) === "2.0.1");
  ok("验签失败时报错并回到可重试", view.container.querySelector('[role="alert"]')?.textContent.includes("签名校验失败") && Boolean(view.button("下载并校验")));

  downloadError = null;
  await view.click("下载并校验");
  ok("下载并验签后显示路径", view.container.textContent.includes("已下载并通过签名校验") && view.container.textContent.includes("/updates/2.0.1/"));
  ok("错误提示已清除", !view.container.querySelector('[role="alert"]'));

  installError = "无法打开安装包";
  await view.click("安装");
  ok("安装失败时报错并保留安装按钮", view.container.querySelector('[role="alert"]')?.textContent.includes("无法打开安装包") && Boolean(view.button("安装")));
  installError = null;
  await view.click("安装");
  ok("安装请求带版本号", calls.install.join(",") === "2.0.1,2.0.1");
  ok("安装后给平台对应的提示", view.container.textContent.includes("应用程序"));

  Simulate.click(view.button("×"));
  ok("关闭按钮调用 onClose", calls.close === 1);
  await act(async () => { view.root.unmount(); });
}

{
  checkError = "更新源返回 404";
  const view = await mount();
  ok("检查失败时显示原因", view.container.querySelector('[role="alert"]')?.textContent === "更新源返回 404");
  await act(async () => { view.root.unmount(); });
  checkError = null;
}

{
  checkResult = { configured: true, current: "2.0.0", platform: "windows-x86_64", update: { version: "2.0.1", notes: null, pubDate: null, size: 100 } };
  let release;
  panelApi.updateDownload = (version) => new Promise((resolve) => { release = () => resolve({ version, path: "C:\\OneOmi\\updates\\2.0.1\\OneOmi.msi", size: 100 }); });
  const view = await mount();
  await act(async () => { Simulate.click(view.button("下载并校验")); await settle(); });
  await act(async () => { progressHandler?.({ payload: { downloaded: 25, total: 100 } }); await settle(); });
  const bar = view.container.querySelector('[role="progressbar"]');
  ok("下载中显示进度条与百分比", bar?.getAttribute("aria-valuenow") === "25" && view.button("正在下载")?.textContent.includes("25%") && view.button("正在下载")?.disabled);
  const before = unlistened;
  await act(async () => { release(); await settle(); });
  ok("下载结束后取消进度监听", unlistened === before + 1 && progressHandler === null);
  await view.click("安装");
  ok("Windows 安装提示", view.container.textContent.includes("安装程序已启动"));
  await act(async () => { view.root.unmount(); });
}

finish();
