// 正式 macOS 发布：Developer ID 签名 + hardened runtime + 公证 + staple。
//
// 本地 `npm run tauri:build` 仍然走 ad-hoc 签名，只用于本机运行。
// 这个脚本要求显式的发布凭据，避免把"本机能打开"误当成"可以分发"。
//
// 必填：
//   ONEOMI_SIGN_IDENTITY="Developer ID Application: Name (TEAMID)"
// 公证二选一：
//   ONEOMI_NOTARY_PROFILE=<notarytool keychain profile>
//   或 ONEOMI_APPLE_ID / ONEOMI_APPLE_TEAM_ID / ONEOMI_APPLE_PASSWORD
//
// 用法：
//   npm run release:macos -- [--dry-run] [--skip-notarize]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_DIR = join(ROOT, "src-tauri");
const APP_PATH = join(CONFIG_DIR, "target", "release", "bundle", "macos", "OneOmi.app");
const DMG_DIR = join(CONFIG_DIR, "target", "release", "bundle", "dmg");
const DRY_RUN = process.argv.includes("--dry-run");
const SKIP_NOTARIZE = process.argv.includes("--skip-notarize");
// 覆盖配置放在 src-tauri/ 而不是 target/：即使 Tauri 以配置文件所在目录
// 解析相对路径，../vendor 与 ../dist 也仍然指向正确位置。
const OVERRIDE = join(CONFIG_DIR, `.tauri-release-${process.pid}.conf.json`);

const identity = process.env.ONEOMI_SIGN_IDENTITY?.trim();
const profile = process.env.ONEOMI_NOTARY_PROFILE?.trim();
const appleId = process.env.ONEOMI_APPLE_ID?.trim();
const teamId = process.env.ONEOMI_APPLE_TEAM_ID?.trim();
const applePassword = process.env.ONEOMI_APPLE_PASSWORD;
const hasAppleCredentials = Boolean(appleId && teamId && applePassword);
const hasNotaryCredentials = Boolean(profile || hasAppleCredentials);

function fail(message) {
  // fail() 可能在 try 内部被调用；process.exit 不执行 finally，
  // 这里主动清掉临时配置，避免把发布凭据写进源码树。
  try { rmSync(OVERRIDE, { force: true }); } catch { /* 还没创建 */ }
  console.error(`release-macos: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) fail(`${command} 无法启动：${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.join(" ")} 失败（exit ${result.status ?? "signal"}）`);
}

function notaryArgs(artifact) {
  if (profile) {
    return ["notarytool", "submit", artifact, "--keychain-profile", profile, "--wait", "--output-format", "json"];
  }
  // notarytool 支持 @env: 前缀，密码不会出现在进程列表里。
  return [
    "notarytool", "submit", artifact,
    "--apple-id", appleId,
    "--team-id", teamId,
    "--password", "@env:ONEOMI_APPLE_PASSWORD",
    "--wait", "--output-format", "json",
  ];
}

function notarize(artifact) {
  console.log(`\n[release-macos] 公证 ${artifact}`);
  run("xcrun", notaryArgs(artifact));
}

function staple(artifact) {
  run("xcrun", ["stapler", "staple", artifact]);
  run("xcrun", ["stapler", "validate", artifact]);
  console.log(`[release-macos] 已 staple：${artifact}`);
}

function findDmg() {
  if (!existsSync(DMG_DIR)) return null;
  const candidates = readdirSync(DMG_DIR)
    .filter((name) => name.endsWith(".dmg"))
    .map((name) => join(DMG_DIR, name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  return candidates[0] ?? null;
}

if (!identity) {
  fail(
    "缺少 ONEOMI_SIGN_IDENTITY。\n" +
    "  正式发布需要 Developer ID Application 证书；本机试跑请用 npm run tauri:build。",
  );
}
if (!SKIP_NOTARIZE && !hasNotaryCredentials) {
  fail(
    "缺少公证凭据。设置 ONEOMI_NOTARY_PROFILE，或同时设置\n" +
    "  ONEOMI_APPLE_ID / ONEOMI_APPLE_TEAM_ID / ONEOMI_APPLE_PASSWORD。\n" +
    "  仅本机验证签名时可加 --skip-notarize。",
  );
}
if (DRY_RUN && !SKIP_NOTARIZE && hasAppleCredentials && !profile) {
  console.log("[release-macos] 将使用 Apple ID 凭据公证；密码通过 @env: 传入");
}

mkdirSync(dirname(OVERRIDE), { recursive: true });
const override = {
  bundle: {
    macOS: {
      signingIdentity: identity,
      hardenedRuntime: true,
    },
  },
};

try {
  writeFileSync(OVERRIDE, `${JSON.stringify(override, null, 2)}\n`);
  if (DRY_RUN) {
    console.log("[release-macos] dry-run：将使用以下配置覆盖构建");
    console.log(JSON.stringify(override, null, 2));
    console.log(`\n构建后会执行：node scripts/postbuild.mjs --release${SKIP_NOTARIZE ? "" : " --notarized"}`);
  } else {
    const tauriBin = join(ROOT, "node_modules", ".bin", "tauri");
    if (!existsSync(tauriBin)) fail("找不到 node_modules/.bin/tauri，请先 npm ci");
    run(tauriBin, ["build", "--config", OVERRIDE], { cwd: ROOT });
    if (!existsSync(APP_PATH)) fail(`构建结束但找不到 ${APP_PATH}`);

    // 先确认签名与 hardened runtime，再提交公证；失败时不用浪费一次排队。
    run(process.execPath, [join(ROOT, "scripts", "postbuild.mjs"), "--release"], { cwd: ROOT });

    if (!SKIP_NOTARIZE) {
      const zip = join(CONFIG_DIR, "target", `oneomi-notarize-${process.pid}.zip`);
      try {
        run("ditto", ["-c", "-k", "--keepParent", APP_PATH, zip]);
        // notarytool 只接受 zip/dmg/pkg；app 的票据再 stapler 到 .app 上。
        notarize(zip);
        staple(APP_PATH);
      } finally {
        rmSync(zip, { force: true });
      }
      const dmg = findDmg();
      if (dmg) {
        notarize(dmg);
        staple(dmg);
        console.log(`[release-macos] 分发产物：${dmg}`);
      } else {
        console.log(`[release-macos] 未找到 DMG，分发产物为 ${APP_PATH}`);
      }
      run(process.execPath, [join(ROOT, "scripts", "postbuild.mjs"), "--release", "--notarized"], { cwd: ROOT });
    }

    console.log(`\n[release-macos] 完成：${basename(APP_PATH)} 已用 Developer ID 签名`);
  }
} finally {
  rmSync(OVERRIDE, { force: true });
}
