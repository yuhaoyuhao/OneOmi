#!/usr/bin/env node

// Phase 0 helper for the offline multilingual embedding runtime.  This script
// is a build/probe tool only; the shipped application invokes the compiled
// Swift helper directly and does not require Node.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_ID = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2";
const MODEL_REVISION = "e8f8c211226b894fcb81acc59f3b34ba3efd5f42";
const MODEL_SHA256 = "783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672";
const TOKENIZER_SHA256 = "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8";
const DIMENSION = 384;

function fail(message) {
  console.error(`embedding-runtime: ${message}`);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const result = { command: argv[0] ?? "help" };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument '${arg}'`);
    const key = arg.slice(2).replaceAll("-", "_");
    if (key === "print_vectors") {
      result.printVectors = true;
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
    result[key] = value;
    i += 1;
  }
  return result;
}

function requiredPath(args, key, fallback = undefined) {
  const value = args[key] ?? fallback;
  if (!value) throw new Error(`--${key.replaceAll("_", "-")} is required`);
  const path = resolve(value);
  if (!existsSync(path)) throw new Error(`missing ${key}: ${path}`);
  return path;
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} failed (exit ${result.status})\n${result.stderr ?? ""}`);
  }
  return result;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function checkResourceHashes(modelPath, tokenizerPath) {
  const modelHash = sha256(modelPath);
  const tokenizerHash = sha256(tokenizerPath);
  if (modelHash !== MODEL_SHA256) {
    throw new Error(`model SHA-256 mismatch: expected ${MODEL_SHA256}, got ${modelHash}`);
  }
  if (tokenizerHash !== TOKENIZER_SHA256) {
    throw new Error(`tokenizer SHA-256 mismatch: expected ${TOKENIZER_SHA256}, got ${tokenizerHash}`);
  }
  return { modelHash, tokenizerHash };
}

function build(args) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error(`Phase 0 helper is pinned to macOS arm64; got ${process.platform}/${process.arch}`);
  }
  const ortRoot = requiredPath(args, "ort_root");
  const modelPath = requiredPath(args, "model");
  const tokenizerPath = requiredPath(args, "tokenizer");
  const runtimePath = join(ortRoot, "lib", "libonnxruntime.1.20.1.dylib");
  if (!existsSync(runtimePath)) throw new Error(`missing ONNX Runtime dylib: ${runtimePath}`);
  const outDir = resolve(args.out ?? "/private/tmp/oneomi-embedding-build");
  mkdirSync(outDir, { recursive: true });
  const hashes = checkResourceHashes(modelPath, tokenizerPath);
  const runtimeHash = sha256(runtimePath);
  const objectPath = join(outDir, "embedding_ort.o");
  const binaryPath = join(outDir, "oneomi-embedding");
  const frameworkDir = join(outDir, "Frameworks");
  mkdirSync(frameworkDir, { recursive: true });
  copyFileSync(modelPath, join(outDir, "embedding-model.onnx"));
  copyFileSync(tokenizerPath, join(outDir, "embedding-tokenizer.json"));
  copyFileSync(runtimePath, join(frameworkDir, "libonnxruntime.1.20.1.dylib"));
  run("xcrun", [
    "clang", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
    "-I", join(ortRoot, "include"), "-c", join(ROOT, "native/embedding_ort.c"),
    "-o", objectPath,
  ]);
  run("xcrun", [
    "swiftc", "-O", join(ROOT, "native/knowledge_embedding.swift"), objectPath,
    "-L", join(ortRoot, "lib"), "-lonnxruntime",
    "-Xlinker", "-rpath", "-Xlinker", args.rpath ?? "@executable_path/Frameworks",
    "-o", binaryPath,
  ], {
    env: {
      ...process.env,
      SWIFT_MODULECACHE_PATH: "/private/tmp/oneomi-swift-cache",
      CLANG_MODULE_CACHE_PATH: "/private/tmp/oneomi-swift-cache",
    },
  });
  unlinkSync(objectPath);
  const manifest = {
    model_sha256: hashes.modelHash,
    tokenizer_sha256: hashes.tokenizerHash,
    runtime_sha256: runtimeHash,
    model_revision: MODEL_REVISION,
    runtime: "onnxruntime-1.20.1",
  };
  writeFileSync(join(outDir, "embedding-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify({
    binary: binaryPath,
    model: modelPath,
    tokenizer: tokenizerPath,
    model_bytes: statSync(modelPath).size,
    tokenizer_bytes: statSync(tokenizerPath).size,
    runtime_bytes: statSync(runtimePath).size,
    model_sha256: hashes.modelHash,
    tokenizer_sha256: hashes.tokenizerHash,
    runtime_sha256: runtimeHash,
    manifest: join(outDir, "embedding-manifest.json"),
    model_id: MODEL_ID,
    model_revision: MODEL_REVISION,
  }, null, 2));
}

function cosine(left, right) {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < left.length; i += 1) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

function probe(args) {
  const binaryPath = requiredPath(args, "binary");
  const modelPath = requiredPath(args, "model");
  const tokenizerPath = requiredPath(args, "tokenizer");
  const hashes = checkResourceHashes(modelPath, tokenizerPath);
  const texts = [
    "猫坐在垫子上。",
    "一只猫坐在垫子上。",
    "今天股票市场下跌。",
    "火星探测器进入轨道。",
    "A cat sits on a mat.",
    "A kitten is sitting on the mat.",
    "The stock market fell today.",
    "The spacecraft entered orbit around Mars.",
  ];
  // These IDs are the official tokenizer.json encoding for the fixed probe
  // texts. The application reaches this same embed_tokens boundary through
  // Rust tokenizers; keeping the IDs here lets this standalone probe validate
  // the production path without depending on Python or Node tokenization.
  const tokenIds = [
    [0, 6, 35076, 48533, 174564, 1344, 575, 30, 2],
    [0, 6, 79608, 35076, 48533, 174564, 1344, 575, 30, 2],
    [0, 61168, 50653, 4362, 88220, 30, 2],
    [0, 6, 5505, 7367, 15362, 55960, 5032, 16340, 167161, 30, 2],
    [0, 62, 7515, 1661, 7, 98, 10, 2589, 5, 2],
    [0, 62, 200, 12216, 83, 129842, 98, 70, 2589, 5, 2],
    [0, 581, 31837, 16839, 77736, 18925, 5, 2],
    [0, 581, 32628, 56379, 30957, 297, 103173, 10932, 23342, 5, 2],
  ];
  const padded = tokenIds.map((ids) => ({
    ids: [...ids, ...Array(256 - ids.length).fill(1)],
    mask: [...Array(ids.length).fill(1), ...Array(256 - ids.length).fill(0)],
    types: Array(256).fill(0),
  }));
  const request = JSON.stringify({
    op: "embed_tokens",
    input_ids: padded.map((item) => item.ids),
    attention_mask: padded.map((item) => item.mask),
    token_type_ids: padded.map((item) => item.types),
  });
  const statusRequest = JSON.stringify({ op: "status" });
  const longText = `${"这是一段用于验证边界的中文长文本。".repeat(80)}尾部关键术语：quantum-entanglement-tail-marker`;
  const started = performance.now();
  const result = run(binaryPath, ["--model", modelPath, "--tokenizer", tokenizerPath], {
    input: `${statusRequest}\n${request}\n${request}\n${JSON.stringify({ op: "embed_texts", texts: [longText] })}\n`,
  });
  const processWallMs = performance.now() - started;
  const responses = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const [status, first, second, longResponse] = responses;
  if (!status?.ok || !status.available) throw new Error(`runtime status unavailable: ${JSON.stringify(status)}`);
  if (!first?.ok || !second?.ok) throw new Error(`embedding failed: ${JSON.stringify(first?.error ?? second?.error)}`);
  if (first.dimension !== DIMENSION || first.vectors.length !== texts.length) {
    throw new Error(`unexpected embedding response shape: ${JSON.stringify({ dimension: first.dimension, count: first.vectors.length })}`);
  }
  if (!longResponse?.ok || longResponse.truncated?.[0] !== true) {
    throw new Error(`long input did not expose truncation: ${JSON.stringify(longResponse)}`);
  }
  const norms = first.vectors.map((vector) => Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)));
  const metrics = {
    chinese_synonym: cosine(first.vectors[0], first.vectors[1]),
    chinese_unrelated: cosine(first.vectors[0], first.vectors[2]),
    chinese_cross_language: cosine(first.vectors[0], first.vectors[4]),
    english_synonym: cosine(first.vectors[4], first.vectors[5]),
    english_unrelated: cosine(first.vectors[4], first.vectors[6]),
    english_cross_language: cosine(first.vectors[4], first.vectors[0]),
    spacecraft_synonym: cosine(first.vectors[3], first.vectors[7]),
  };
  const checks = [
    ["Chinese synonym", metrics.chinese_synonym >= 0.90],
    ["English synonym", metrics.english_synonym >= 0.90],
    ["cross-language cat", metrics.chinese_cross_language >= 0.70],
    ["Chinese unrelated", metrics.chinese_unrelated <= 0.30],
    ["English unrelated", metrics.english_unrelated <= 0.30],
    ["spacecraft synonym", metrics.spacecraft_synonym >= 0.80],
    ["all vectors normalized", norms.every((norm) => Math.abs(norm - 1) < 0.01)],
  ];
  const failed = checks.filter(([, passed]) => !passed).map(([name]) => name);
  if (failed.length > 0) throw new Error(`semantic probe failed: ${failed.join(", ")}`);
  console.log(JSON.stringify({
    model_id: MODEL_ID,
    model_revision: MODEL_REVISION,
    model_sha256: hashes.modelHash,
    tokenizer_sha256: hashes.tokenizerHash,
    status,
    dimension: first.dimension,
    first_elapsed_ms: first.elapsed_ms,
    warm_elapsed_ms: second.elapsed_ms,
    process_wall_ms: processWallMs,
    long_input_truncated: longResponse.truncated[0],
    metrics,
    norms,
    vectors_head: args.printVectors ? first.vectors.map((vector) => vector.slice(0, 5)) : undefined,
    checks: Object.fromEntries(checks),
  }, null, 2));
}

function help() {
  console.log(`Usage:
  node scripts/embedding-runtime.mjs build --ort-root ORT --model MODEL.onnx --tokenizer tokenizer.json [--out DIR] [--rpath RPATH]
  node scripts/embedding-runtime.mjs probe --binary oneomi-embedding --model MODEL.onnx --tokenizer tokenizer.json [--print-vectors]

Pinned model: ${MODEL_ID}@${MODEL_REVISION}
Runtime: ONNX Runtime 1.20.1 macOS arm64`);
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "build") build(args);
  else if (args.command === "probe") probe(args);
  else help();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
