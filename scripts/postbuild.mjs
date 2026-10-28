// 打包后只读验证：Tauri 的 bundle.macOS.frameworks 已负责把 OCCT
// dylib 放进 App/Contents/Frameworks。这里不再复制或重签名，避免在
// Tauri 完成签名后修改 bundle 导致 DMG 签名失效。

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CONFIG_DIR = join(ROOT, "src-tauri");
const CONFIG_PATH = join(CONFIG_DIR, "tauri.conf.json");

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

function run(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : String(error);
    fail(`${command} ${args.join(" ")} 失败：${stderr}`);
  }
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

/**
 * 从 `otool -L` 的输出里抽出**所有** Mach-O 依赖及其形态。
 *
 * 🔴 CLI-17：早先这里只挑 `@rpath/` 开头的，于是主程序与 Frameworks/ 里
 *    指向绝对路径的依赖（例如构建机上遗留的 `/opt/homebrew/...`）被静默
 *    放过 —— 换台机器就 load 不出来。现在把非系统库、非 @rpath 的
 *    依赖一律列出来，由调用方判定失败。
 */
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

function isSystemDependency(name) {
  return name.startsWith("/usr/lib/")
    || name.startsWith("/System/Library/")
    || name.startsWith("/System/");
}

function verifyRpathClosure(appPath, productName, expectedNames) {
  const frameworkDir = join(appPath, "Contents", "Frameworks");
  if (!existsSync(frameworkDir)) fail(`找不到 ${frameworkDir}`);

  const missingConfigured = expectedNames.filter((name) => !existsSync(join(frameworkDir, name)));
  if (missingConfigured.length) {
    fail(`App 缺少配置的 framework：${missingConfigured.join(", ")}`);
  }

  const dylibs = readdirSync(frameworkDir)
    .filter((name) => name.endsWith(".dylib"))
    .map((name) => join(frameworkDir, name));
  const executable = mainExecutable(appPath, productName);
  const macosDir = join(appPath, "Contents", "MacOS");
  const helpers = readdirSync(macosDir).map(name => join(macosDir, name)).filter(path => statSync(path).isFile());
  const queue = [executable, ...helpers, ...dylibs];
  const inspected = new Set();
  const missing = [];
  // 🔴 不在 @rpath/ 下、也不是系统库的依赖 —— 绝对路径依赖就是靠这条抓。
  const unpinned = [];

  while (queue.length) {
    const owner = queue.shift();
    if (inspected.has(owner)) continue;
    inspected.add(owner);
    const raw = run("otool", ["-L", owner]);
    for (const name of machODependencies(raw)) {
      if (name.startsWith("@rpath/")) {
        const bare = name.slice("@rpath/".length);
        const target = join(frameworkDir, bare);
        if (!existsSync(target)) {
          missing.push(`${owner} -> ${name}`);
        } else if (!inspected.has(target)) {
          queue.push(target);
        }
        continue;
      }
      if (name.startsWith("@executable_path/") || name.startsWith("@loader_path/")) continue;
      if (isSystemDependency(name)) continue;
      // 剩下的：@rpath 之外的绝对路径 / 相对路径 / @executable_path 变体。
      unpinned.push(`${owner} -> ${name}`);
    }
  }

  if (missing.length) {
    fail(`@rpath dylib 依赖不完整：\n${missing.map((item) => `  ${item}`).join("\n")}`);
  }
  if (unpinned.length) {
    fail(`Mach-O 依赖没有钉在 App 的 Frameworks 里（换机器就 load 不出来）：\n${unpinned.map((item) => `  ${item}`).join("\n")}`);
  }
  return { executable, inspected: inspected.size };
}

function verifySignature(appPath) {
  run("codesign", ["--verify", "--deep", "--strict", appPath]);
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
  const expectedModel = "783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672";
  const expectedTokenizer = "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8";
  const expectedRuntime = "530cdb5a0de774677d369a83ec8912b0242e9769acd12d34b61412ee6ae368ae";
  const modelHash = sha256(model);
  const tokenizerHash = sha256(tokenizer);
  const runtimeHash = sha256(runtime);
  if (modelHash !== expectedModel || manifest.model_sha256 !== modelHash) fail(`embedding model SHA-256 mismatch: ${modelHash}`);
  if (tokenizerHash !== expectedTokenizer || manifest.tokenizer_sha256 !== tokenizerHash) fail(`embedding tokenizer SHA-256 mismatch: ${tokenizerHash}`);
  // 🔴 CLI-16：expectedRuntime 之前声明了却**从没被用到** —— 运行时哈希只跟
  //    manifest 比对，而 manifest 与 dylib 是在同一次构建里一起生成的。
  //    也就是说 ORT 运行时实际上没有被任何钉死的值约束住：dylib 被换掉、
  //    manifest 跟着重新生成，校验照样通过。这里让钉死值真正参与判定。
  if (runtimeHash !== expectedRuntime) {
    fail(`embedding runtime SHA-256 mismatch: expected pinned ${expectedRuntime}, got ${runtimeHash}`);
  }
  if (manifest.runtime_sha256 !== runtimeHash) {
    fail(`embedding manifest does not match the pinned runtime: manifest=${manifest.runtime_sha256} actual=${runtimeHash}`);
  }
  if (manifest.model_revision !== "e8f8c211226b894fcb81acc59f3b34ba3efd5f42" || manifest.runtime !== "onnxruntime-1.20.1") {
    fail("embedding manifest model/runtime revision mismatch");
  }
  const helperDeps = run("otool", ["-L", helper]);
  if (!helperDeps.includes("@rpath/libonnxruntime.1.20.1.dylib")) fail("embedding helper does not link the pinned ORT dylib");
  const helperRpaths = run("otool", ["-l", helper]);
  if (!helperRpaths.includes("@loader_path/Frameworks")) fail("embedding helper rpath does not target nested Frameworks");
  for (const [owner, deps] of [[helper, helperDeps], [runtime, run("otool", ["-L", runtime])]]) {
    for (const line of deps.split("\n").slice(1)) {
      const dependency = line.trim().split(" ")[0];
      if (!dependency || dependency.startsWith("/usr/lib/") || dependency.startsWith("/System/Library/") || dependency === "@rpath/libonnxruntime.1.20.1.dylib") continue;
      fail(`embedding Mach-O ${owner} has an unapproved dependency: ${dependency}`);
    }
  }
  const architecture = run("file", [helper]);
  if (!architecture.includes("arm64")) fail(`embedding helper is not arm64: ${architecture.trim()}`);
  run("codesign", ["--verify", "--strict", helper]);
  run("codesign", ["--verify", "--strict", runtime]);
  console.log(`postbuild: embedding resources verified (model ${modelHash.slice(0, 12)}…, runtime ${runtimeHash.slice(0, 12)}…)`);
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
  const productName = config.productName || config.package?.productName;
  const expectedNames = configuredFrameworks(config);
  const appPath = appPathFor(config);
  if (!existsSync(join(appPath, "Contents"))) {
    fail(`找不到 ${appPath} —— 请先完成 tauri release 打包`);
  }

  run(process.execPath, [join(ROOT, "scripts", "check-version.mjs"), "--bundle", appPath]);
  console.log(`postbuild: 只读验证 ${appPath}`);
  for (const helper of config.bundle.externalBin ?? []) {
    const name = basename(helper);
    if (!existsSync(join(appPath, "Contents", "MacOS", name))) fail(`缺少辅助程序 ${name}`);
  }
  console.log(`postbuild: 配置声明 ${expectedNames.length} 个 framework`);
  const closure = verifyRpathClosure(appPath, productName, expectedNames);
  console.log(`postbuild: otool -L 已检查 ${closure.inspected} 个 Mach-O 文件，@rpath 闭包完整`);
  verifyEmbeddingResources(appPath);
  verifyCliResources(appPath);
  verifySignature(appPath);
  console.log("postbuild: codesign --verify --deep --strict 通过");
}

try {
  verify();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
