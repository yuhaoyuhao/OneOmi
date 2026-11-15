// 检查 OCCT 原生库与 tauri.conf.json 的 bundle.macOS.frameworks 是否一致。
// 以前 build.rs 手写库清单、配置再手写一份，两边漂移时链接器静默跳过，
// 直到运行期才报 dyld 找不到库。这里把 vendor 当作唯一事实来源。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_DIR = join(ROOT, "src-tauri");
const CONFIG_PATH = join(CONFIG_DIR, "tauri.conf.json");
const OCCT_DIR = join(ROOT, "vendor", "occt");
const OCCT_HEADER_CANDIDATES = [
  join(CONFIG_DIR, "vendor", "occt", "include"),
  join(ROOT, ".scratch", "occt-src", "OCCT-7_9_0", "src"),
];

function fail(message) {
  console.error(`check-native-bundle: ${message}`);
  process.exit(1);
}

function otool(args) {
  const result = spawnSync("otool", args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (result.error) fail(`无法运行 otool：${result.error.message}`);
  if (result.status !== 0) fail(`otool ${args.join(" ")} 失败：${String(result.stderr).trim()}`);
  return result.stdout;
}

if (process.platform !== "darwin") {
  fail(`原生 CAD 打包只支持 macOS；当前平台 ${process.platform}/${process.arch}`);
}

let config;
try {
  config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
} catch (error) {
  fail(`无法解析 ${CONFIG_PATH}：${String(error)}`);
}

const configured = (config?.bundle?.macOS?.frameworks ?? []).map((entry) => {
  const value = typeof entry === "string" ? entry : entry?.path;
  if (!value) fail(`framework 配置项无效：${JSON.stringify(entry)}`);
  return basename(value);
});
const configuredSet = new Set(configured);
const vendorLibs = readdirSync(OCCT_DIR)
  .filter((name) => /^lib.+\.7\.9\.dylib$/.test(name))
  .sort();
const vendorSet = new Set(vendorLibs);

const missingFromVendor = configured.filter((name) => !vendorSet.has(name));
const missingFromConfig = vendorLibs.filter((name) => !configuredSet.has(name));
if (missingFromVendor.length) {
  fail(`tauri.conf.json 配置了 vendor/occt 里不存在的库：${missingFromVendor.join(", ")}`);
}
if (missingFromConfig.length) {
  fail(`vendor/occt 里的库没有进 bundle.macOS.frameworks：${missingFromConfig.join(", ")}`);
}
if (vendorLibs.length === 0) fail("vendor/occt 里没有 OCCT dylib");

const noOcct = process.env.ONEOMI_NO_OCCT === "1";
const headers = OCCT_HEADER_CANDIDATES.find((dir) => existsSync(join(dir, "STEPControl")));
if (!noOcct && !headers) {
  fail(
    "缺少 OCCT 头文件，CAD 转换会被静默禁用。\n" +
    `  期望位置：${OCCT_HEADER_CANDIDATES.join(" 或 ")}\n` +
    "  恢复头文件后重试，或显式设置 ONEOMI_NO_OCCT=1 构建不含 CAD 的版本。",
  );
}
if (noOcct) console.log("check-native-bundle: ONEOMI_NO_OCCT=1，跳过 OCCT 头文件检查");

// 每个 dylib 的非系统依赖都必须能在 vendor/occt 里找到，
// 否则打包后会在启动或首次加载时缺库。
const vendorNames = new Set(vendorLibs);
for (const lib of vendorLibs) {
  for (const line of otool(["-L", join(OCCT_DIR, lib)]).split("\n").slice(1)) {
    const dependency = line.trim().split(" ")[0];
    if (!dependency || dependency.startsWith("/usr/lib/") || dependency.startsWith("/System/Library/")) continue;
    const name = dependency.startsWith("@rpath/") ? dependency.slice("@rpath/".length) : basename(dependency);
    if (!vendorNames.has(name)) fail(`${lib} 依赖的 ${dependency} 不在 vendor/occt 里`);
  }
}

for (const entry of config?.bundle?.macOS?.frameworks ?? []) {
  const value = typeof entry === "string" ? entry : entry?.path;
  const source = isAbsolute(value) ? value : resolve(CONFIG_DIR, value);
  if (!existsSync(source)) fail(`framework 源文件不存在：${source}`);
}

console.log(`check-native-bundle: ${vendorLibs.length} 个 OCCT 库与打包清单一致${headers ? `，头文件位于 ${headers}` : ""}`);
