// 打包后只读验证：Tauri 的 bundle.macOS.frameworks 已负责把 OCCT
// dylib 放进 App/Contents/Frameworks。这里不再复制或重签名，避免在
// Tauri 完成签名后修改 bundle 导致 DMG 签名失效。
//
// 默认模式验证本地构建的结构完整性；`--release` 额外要求
// Developer ID 签名、hardened runtime 与安全时间戳，
// `--notarized` 再验证 stapler 票据与 Gatekeeper 评估。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_MODEL_REVISION,
  EMBEDDING_MODEL_SHA256,
  EMBEDDING_RUNTIME,
  EMBEDDING_RUNTIME_SHA256,
  EMBEDDING_TOKENIZER_SHA256,
} from "./embedding-pins.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CONFIG_DIR = join(ROOT, "src-tauri");
const CONFIG_PATH = join(CONFIG_DIR, "tauri.conf.json");
const RELEASE = process.argv.includes("--release");
const REQUIRE_NOTARIZED = process.argv.includes("--notarized") || process.env.ONEOMI_REQUIRE_NOTARIZED === "1";

function fail(message) {
  throw new Error(`postbuild: ${message}`);
}

function readConfig() {
  if (!existsSync(CONFIG_PATH)) fail(`找不到配置 ${CONFIG_PATH}`);
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (error) {
    fail(`解析 ${CONFIG_PATH} 失败：${String(error)}`);
  }
}

function runResult(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) fail(`${command} 无法启动：${result.error.message}`);
  if (result.status !== 0) {
    const stderr = result.stderr ? String(result.stderr).trim() : String(result.stdout ?? "").trim();
    fail(`${command} ${args.join(" ")} 失败：${stderr}`);
  }
  return result;
}

function run(command, args) {
  return runResult(command, args).stdout;
}

// codesign -d / spctl 把诊断写到 stderr，成功时 stdout 为空。
function runCombined(command, args) {
  const result = runResult(command, args);
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function configuredFrameworks(config) {
  const entries = config?.bundle?.macOS?.frameworks;
  if (!Array.isArray(entries) || entries.length === 0) {
    fail("tauri.conf.json 未配置 bundle.macOS.frameworks");
  }
  const names = [];
  for (const entry of entries) {
    const value = typeof entry === "string" ? entry : entry?.path;
    if (!value || !value.endsWith(".dylib")) fail(`framework 配置项无效：${JSON.stringify(entry)}`);
    const name = basename(value);
    if (!/^lib[^/]+\.dylib$/.test(name)) fail(`framework 文件名无效：${name}`);
    if (names.includes(name)) fail(`framework 重复配置：${name}`);
    names.push(name);

    // 配置源文件缺失时提前报清楚；这里只读，不尝试补拷贝。
    const source = isAbsolute(value) ? value : resolve(CONFIG_DIR, value);
    if (!existsSync(source)) fail(`配置的 framework 源文件不存在：${source}`);
  }
  return names;
}

function appPathFor(config) {
  const override = process.env.ONEOMI_APP_PATH;
  if (override) return isAbsolute(override) ? override : resolve(ROOT, override);
  const productName = config?.productName || config?.package?.productName;
  if (!productName) fail("tauri.conf.json 缺少 productName，无法定位 .app");
  return join(CONFIG_DIR, "target", "release", "bundle", "macos", `${productName}.app`);
}

function mainExecutable(appPath) {
  const name = run("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", join(appPath, "Contents", "Info.plist")]).trim();
  if (!name || basename(name) !== name) fail("CFBundleExecutable 无效");
  const executable = join(appPath, "Contents", "MacOS", name);
  if (!existsSync(executable) || !statSync(executable).isFile()) fail(`缺少主程序 ${executable}`);
  return executable;
}

function machODependencies(output) {
  const deps = [];
  for (const line of output.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const name = trimmed.split(" ")[0];
    if (!name || name.endsWith(":")) continue;
    deps.push(name);
  }
  return deps;
}

function parseRpaths(otoolOutput) {
  const rpaths = [];
  const lines = otoolOutput.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() !== "cmd LC_RPATH") continue;
    for (let probe = index + 1; probe < Math.min(index + 5, lines.length); probe += 1) {
      const match = lines[probe].trim().match(/^path (.+) \(offset \d+\)$/);
      if (match) {
        rpaths.push(match[1]);
        break;
      }
    }
  }
  return rpaths;
}

function expandRpath(value, owner, executableDir) {
  if (value === "@loader_path") return dirname(owner);
  if (value.startsWith("@loader_path/")) return resolve(dirname(owner), value.slice("@loader_path/".length));
  if (value === "@executable_path") return executableDir;
  if (value.startsWith("@executable_path/")) return resolve(executableDir, value.slice("@executable_path/".length));
  return isAbsolute(value) ? value : null;
}

/**
 * 把一条 Mach-O 依赖解析成磁盘路径；解析不到返回 null。
 * 只处理能钉在 bundle 内的三种前缀，绝对路径由调用方判失败。
 */
function resolveDependencyPath(name, owner, executableDir, rpaths) {
  if (name.startsWith("@loader_path/") || name.startsWith("@executable_path/")) {
    const candidate = expandRpath(name, owner, executableDir);
    return candidate && existsSync(candidate) ? candidate : null;
  }
  if (!name.startsWith("@rpath/")) return null;
  const rest = name.slice("@rpath/".length);
  for (const rpath of rpaths) {
    const base = expandRpath(rpath, owner, executableDir);
    if (!base) continue;
    const candidate = resolve(base, rest);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function isSystemDependency(name) {
  return name.startsWith("/usr/lib/")
    || name.startsWith("/System/Library/")
    || name.startsWith("/System/");
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function verifyRpathClosure(appPath, expectedNames) {
  const frameworkDir = join(appPath, "Contents", "Frameworks");
  if (!existsSync(frameworkDir)) fail(`找不到 ${frameworkDir}`);

  const missingConfigured = expectedNames.filter((name) => !existsSync(join(frameworkDir, name)));
  if (missingConfigured.length) {
    fail(`App 缺少配置的 framework：${missingConfigured.join(", ")}`);
  }

  const dylibs = readdirSync(frameworkDir)
    .filter((name) => name.endsWith(".dylib"))
    .map((name) => join(frameworkDir, name));
  const executable = mainExecutable(appPath);
  const executableDir = dirname(executable);
  const macosDir = join(appPath, "Contents", "MacOS");
  const helpers = readdirSync(macosDir).map((name) => join(macosDir, name)).filter((path) => statSync(path).isFile());
  const queue = [executable, ...helpers, ...dylibs];
  const inspected = new Set();
  const missing = [];
  const unpinned = [];
  // 🔴 主程序的 rpath 对整条加载链生效，dylib 自己没写 rpath 时也要能解析。
  const executableRpaths = parseRpaths(run("otool", ["-l", executable]));

  while (queue.length) {
    const owner = queue.shift();
    if (inspected.has(owner)) continue;
    inspected.add(owner);
    const rpaths = [...parseRpaths(run("otool", ["-l", owner])), ...executableRpaths];
    for (const name of machODependencies(run("otool", ["-L", owner]))) {
      if (isSystemDependency(name)) continue;
      if (name.startsWith("@rpath/") || name.startsWith("@loader_path/") || name.startsWith("@executable_path/")) {
        const target = resolveDependencyPath(name, owner, executableDir, rpaths);
        if (!target) {
          missing.push(`${owner} -> ${name}`);
          continue;
        }
        if (!within(appPath, target)) {
          unpinned.push(`${owner} -> ${name}（解析到 App 外：${target}）`);
          continue;
        }
        if (!inspected.has(target)) queue.push(target);
        continue;
      }
      // 绝对路径 / 裸文件名：换台机器就 load 不出来。
      unpinned.push(`${owner} -> ${name}`);
    }
  }

  if (missing.length) {
    fail(`Mach-O 依赖解析不到实体（检查 @rpath / @loader_path / @executable_path）：\n${missing.map((item) => `  ${item}`).join("\n")}`);
  }
  if (unpinned.length) {
    fail(`Mach-O 依赖没有钉在 App 的 Frameworks 里（换机器就 load 不出来）：\n${unpinned.map((item) => `  ${item}`).join("\n")}`);
  }
  return { executable, inspected: inspected.size };
}

function verifySignature(appPath) {
  run("codesign", ["--verify", "--deep", "--strict", appPath]);
  const details = runCombined("codesign", ["-d", "--verbose=4", appPath]);
  const developerId = /^Authority=Developer ID Application:/m.test(details);
  const hardened = /flags=.*\bruntime\b/.test(details);
  const timestamped = /^Timestamp=/m.test(details);
  const team = /^TeamIdentifier=(?!not set)\S+/m.test(details);

  if (RELEASE) {
    if (!developerId) fail("发布构建没有 Developer ID Application 签名");
    if (!hardened) fail("发布构建没有启用 hardened runtime");
    if (!timestamped) fail("发布构建的签名没有安全时间戳");
    if (!team) fail("发布构建的签名没有 TeamIdentifier");
  } else if (!developerId) {
    console.log("postbuild: 本地 ad-hoc 签名 —— 仅供本机运行，不可分发；正式发布请用 npm run release:macos");
  }

  if (REQUIRE_NOTARIZED) {
    if (!RELEASE) fail("--notarized 需要同时指定 --release");
    run("xcrun", ["stapler", "validate", appPath]);
    run("spctl", ["--assess", "--type", "execute", "--verbose=4", appPath]);
    console.log("postbuild: stapler 票据与 Gatekeeper 评估通过");
  }
  return { developerId, hardened, timestamped };
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function verifyEmbeddingResources(appPath) {
  const root = join(appPath, "Contents", "Resources", "embedding");
  const model = join(root, "embedding-model.onnx");
  const tokenizer = join(root, "embedding-tokenizer.json");
  const helper = join(root, "oneomi-embedding");
  const runtime = join(root, "Frameworks", "libonnxruntime.1.20.1.dylib");
  const manifestPath = join(root, "embedding-manifest.json");
  const modelLicense = join(root, "LICENSE-MODEL.txt");
  const modelProvenance = join(root, "MODEL-PROVENANCE.txt");
  const runtimeLicense = join(root, "LICENSE-ONNXRUNTIME.txt");
  const runtimeNotices = join(root, "ThirdPartyNotices-ONNXRUNTIME.txt");
  for (const path of [model, tokenizer, helper, runtime, manifestPath, modelLicense, modelProvenance, runtimeLicense, runtimeNotices]) {
    if (!existsSync(path)) fail(`embedding resource missing: ${path}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    fail(`embedding manifest invalid: ${String(error)}`);
  }
  const modelHash = sha256(model);
  const tokenizerHash = sha256(tokenizer);
  const runtimeHash = sha256(runtime);
  if (modelHash !== EMBEDDING_MODEL_SHA256 || manifest.model_sha256 !== modelHash) fail(`embedding model SHA-256 mismatch: ${modelHash}`);
  if (tokenizerHash !== EMBEDDING_TOKENIZER_SHA256 || manifest.tokenizer_sha256 !== tokenizerHash) fail(`embedding tokenizer SHA-256 mismatch: ${tokenizerHash}`);
  if (runtimeHash !== EMBEDDING_RUNTIME_SHA256) {
    fail(`embedding runtime SHA-256 mismatch: expected pinned ${EMBEDDING_RUNTIME_SHA256}, got ${runtimeHash}`);
  }
  if (manifest.runtime_sha256 !== runtimeHash) {
    fail(`embedding manifest does not match the pinned runtime: manifest=${manifest.runtime_sha256} actual=${runtimeHash}`);
  }
  if (manifest.model_revision !== EMBEDDING_MODEL_REVISION || manifest.runtime !== EMBEDDING_RUNTIME) {
    fail("embedding manifest model/runtime revision mismatch");
  }
  const helperDeps = machODependencies(run("otool", ["-L", helper]));
  const pinnedRuntime = "@rpath/libonnxruntime.1.20.1.dylib";
  if (!helperDeps.includes(pinnedRuntime)) fail("embedding helper does not link the pinned ORT dylib");
  const resolvedRuntime = resolveDependencyPath(pinnedRuntime, helper, dirname(helper), parseRpaths(run("otool", ["-l", helper])));
  if (!resolvedRuntime || resolvedRuntime !== runtime) {
    fail(`embedding helper 的 ORT 运行时没有解析到 Resources/embedding/Frameworks：${resolvedRuntime ?? "解析失败"}`);
  }
  for (const [owner, deps] of [[helper, helperDeps], [runtime, machODependencies(run("otool", ["-L", runtime]))]]) {
    for (const dependency of deps) {
      if (isSystemDependency(dependency) || dependency === pinnedRuntime) continue;
      fail(`embedding Mach-O ${owner} has an unapproved dependency: ${dependency}`);
    }
  }
  const architecture = run("file", [helper]);
  if (!architecture.includes("arm64")) fail(`embedding helper is not arm64: ${architecture.trim()}`);
  run("codesign", ["--verify", "--strict", helper]);
  run("codesign", ["--verify", "--strict", runtime]);
  console.log(`postbuild: embedding resources verified (model ${modelHash.slice(0, 12)}…, runtime ${runtimeHash.slice(0, 12)}…)`);
}

function verifyOfficeResources(appPath) {
  const root = join(appPath, "Contents", "Resources", "office");
  const soffice = join(root, "LibreOffice.app", "Contents", "MacOS", "soffice");
  const manifestPath = join(root, "runtime.json");
  for (const path of [soffice, manifestPath]) {
    if (!existsSync(path)) fail(`Office 资源缺失：${path}`);
  }
  if ((lstatSync(soffice).mode & 0o111) === 0) fail(`Office 引擎不可执行：${soffice}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    fail(`Office 运行时清单无法解析：${String(error)}`);
  }
  if (manifest.schema !== 2 || typeof manifest.digest !== "string" || !/^[0-9a-f]{64}$/.test(manifest.digest)) {
    fail(`Office 运行时清单缺少整树摘要：${JSON.stringify(manifest)}`);
  }
  const architecture = run("file", [soffice]);
  if (!architecture.includes("arm64")) fail(`Office 引擎不是 arm64：${architecture.trim()}`);
  console.log(`postbuild: Office 引擎已打包（整树摘要 ${manifest.digest.slice(0, 12)}…）`);
}

function verifyCliResources(appPath) {
  const root = join(appPath, "Contents", "Resources", "cli");
  const required = [
    join(root, "oneomi.mjs"),
    join(root, "channel.mjs"),
    join(root, "write.mjs"),
    join(root, "chat.mjs"),
    join(root, "mcp", "server.mjs"),
  ];
  for (const path of required) {
    if (!existsSync(path)) fail(`CLI 资源缺失：${path}`);
  }
  console.log(`postbuild: CLI/MCP 资源已打包（${root}）`);
}

function verify() {
  const config = readConfig();
  const expectedNames = configuredFrameworks(config);
  const appPath = appPathFor(config);
  if (!existsSync(join(appPath, "Contents"))) {
    fail(`找不到 ${appPath} —— 请先完成 tauri release 打包`);
  }

  run(process.execPath, [join(ROOT, "scripts", "check-version.mjs"), "--bundle", appPath]);
  console.log(`postbuild: 只读验证 ${appPath}${RELEASE ? "（发布模式）" : ""}`);
  for (const helper of config.bundle.externalBin ?? []) {
    const name = basename(helper);
    if (!existsSync(join(appPath, "Contents", "MacOS", name))) fail(`缺少辅助程序 ${name}`);
  }
  console.log(`postbuild: 配置声明 ${expectedNames.length} 个 framework`);
  const closure = verifyRpathClosure(appPath, expectedNames);
  console.log(`postbuild: otool -L 已检查 ${closure.inspected} 个 Mach-O 文件，依赖闭包完整`);
  verifyEmbeddingResources(appPath);
  verifyOfficeResources(appPath);
  verifyCliResources(appPath);
  verifySignature(appPath);
  console.log("postbuild: codesign --verify --deep --strict 通过");
}

export {
  expandRpath,
  machODependencies,
  parseRpaths,
  resolveDependencyPath,
  verifyRpathClosure,
  verify,
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    verify();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
