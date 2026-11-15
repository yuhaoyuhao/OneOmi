// 构建前置检查：离线 embedding 资源必须齐全且逐字节匹配固定值。
// 放在 beforeBuildCommand 里，让全新的 checkout 在 Tauri 开始编译前
// 就得到可操作的错误，而不是等 build.rs 在 rustc 深处 panic。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_MODEL_REVISION,
  EMBEDDING_MODEL_SHA256,
  EMBEDDING_REQUIRED_FILES,
  EMBEDDING_RUNTIME,
  EMBEDDING_RUNTIME_SHA256,
  EMBEDDING_TOKENIZER_SHA256,
} from "./embedding-pins.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EMBEDDING_ROOT = join(ROOT, "vendor", "embedding");

function fail(message) {
  console.error(`prepare-embedding-runtime: ${message}`);
  process.exit(1);
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  if (result.error) return null;
  if (result.status !== 0) return null;
  return result.stdout;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function printMissing(missing) {
  console.error("缺少离线 embedding 资源：");
  for (const name of missing) console.error(`  ${join(EMBEDDING_ROOT, name)}`);
  console.error("");
  console.error("在 macOS arm64 上用固定版本的模型与 ONNX Runtime 重新生成：");
  console.error("  node scripts/embedding-runtime.mjs build \\");
  console.error("    --ort-root /path/to/onnxruntime-1.20.1 \\");
  console.error("    --model /path/to/embedding-model.onnx \\");
  console.error("    --tokenizer /path/to/embedding-tokenizer.json \\");
  console.error("    --rpath @loader_path/Frameworks \\");
  console.error("    --out vendor/embedding");
  console.error("");
  console.error("生成后把模型与运行时的许可证文本放进 vendor/embedding/：");
  console.error("  LICENSE-MODEL.txt  MODEL-PROVENANCE.txt");
  console.error("  LICENSE-ONNXRUNTIME.txt  ThirdPartyNotices-ONNXRUNTIME.txt");
  console.error("这些文件受 .gitignore 保护，不会随仓库分发。");
}

if (process.platform !== "darwin") {
  fail(`离线 embedding 资源只随 macOS 构建分发；当前平台 ${process.platform}/${process.arch}`);
}

const missing = EMBEDDING_REQUIRED_FILES.filter((name) => !existsSync(join(EMBEDDING_ROOT, name)));
if (missing.length > 0) {
  printMissing(missing);
  process.exit(1);
}

for (const name of EMBEDDING_REQUIRED_FILES) {
  if (!statSync(join(EMBEDDING_ROOT, name)).isFile()) fail(`不是普通文件：${join(EMBEDDING_ROOT, name)}`);
}

const modelHash = sha256(join(EMBEDDING_ROOT, "embedding-model.onnx"));
const tokenizerHash = sha256(join(EMBEDDING_ROOT, "embedding-tokenizer.json"));
const runtimeHash = sha256(join(EMBEDDING_ROOT, "Frameworks", "libonnxruntime.1.20.1.dylib"));
if (modelHash !== EMBEDDING_MODEL_SHA256) fail(`模型 SHA-256 不匹配：期望 ${EMBEDDING_MODEL_SHA256}，实际 ${modelHash}`);
if (tokenizerHash !== EMBEDDING_TOKENIZER_SHA256) fail(`分词器 SHA-256 不匹配：期望 ${EMBEDDING_TOKENIZER_SHA256}，实际 ${tokenizerHash}`);
if (runtimeHash !== EMBEDDING_RUNTIME_SHA256) fail(`ONNX Runtime SHA-256 不匹配：期望 ${EMBEDDING_RUNTIME_SHA256}，实际 ${runtimeHash}`);

let manifest;
try {
  manifest = JSON.parse(readFileSync(join(EMBEDDING_ROOT, "embedding-manifest.json"), "utf8"));
} catch (error) {
  fail(`embedding-manifest.json 无法解析：${String(error)}`);
}
if (manifest.model_sha256 !== modelHash || manifest.tokenizer_sha256 !== tokenizerHash || manifest.runtime_sha256 !== runtimeHash) {
  fail("embedding-manifest.json 与资源实际哈希不一致");
}
if (manifest.model_revision !== EMBEDDING_MODEL_REVISION || manifest.runtime !== EMBEDDING_RUNTIME) {
  fail(`embedding-manifest.json 的模型版本或运行时版本不是固定值：${JSON.stringify(manifest)}`);
}

const helper = join(EMBEDDING_ROOT, "oneomi-embedding");
const helperDeps = run("otool", ["-L", helper]);
if (helperDeps === null) fail("无法运行 otool -L（需要 Xcode Command Line Tools）");
const pinnedRuntime = "libonnxruntime.1.20.1.dylib";
if (!helperDeps.includes(`@rpath/${pinnedRuntime}`)) {
  fail(`embedding helper 没有链接固定版本的 ${pinnedRuntime}`);
}
const helperRpaths = run("otool", ["-l", helper]) ?? "";
if (!helperRpaths.includes("@loader_path/Frameworks")) {
  fail("embedding helper 的 rpath 没有指向 @loader_path/Frameworks");
}
const arch = run("file", [helper]);
if (arch === null || !arch.includes("arm64")) fail(`embedding helper 不是 arm64：${arch ?? "file 失败"}`);

for (const path of [helper, join(EMBEDDING_ROOT, "Frameworks", pinnedRuntime)]) {
  if (run("codesign", ["--verify", "--strict", path]) === null) fail(`代码签名校验失败：${path}`);
}
for (const line of helperDeps.split("\n").slice(1)) {
  const dependency = line.trim().split(" ")[0];
  if (!dependency || dependency.startsWith("/usr/lib/") || dependency.startsWith("/System/Library/")) continue;
  if (dependency === `@rpath/${pinnedRuntime}`) continue;
  fail(`embedding helper 有未批准的依赖：${dependency}`);
}

console.log(`prepare-embedding-runtime: 已校验 ${EMBEDDING_REQUIRED_FILES.length} 个资源（模型 ${modelHash.slice(0, 12)}…，运行时 ${runtimeHash.slice(0, 12)}…）`);
