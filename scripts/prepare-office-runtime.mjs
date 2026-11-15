// Stage an existing, licensed local LibreOffice bundle for offline app builds.
// 缓存键不再只看 soffice 的 size/mtime（换一个同样大小的文件就会命中旧缓存），
// 而是对整棵 .app 做内容摘要，并在复制后重新摘要校验。
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TARGET = join(root, "src-tauri/resources/office/LibreOffice.app");
const SCHEMA = 2;

export function bundleOf(value) {
  if (!value) return null;
  let current = resolve(value);
  for (;;) {
    if (current.endsWith(".app") && existsSync(join(current, "Contents/MacOS/soffice"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function hashFile(hash, path) {
  const fd = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let bytes = 0;
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
  } finally {
    closeSync(fd);
  }
  return bytes;
}

/**
 * 对目录做确定性摘要：相对路径、类型、符号链接目标与文件内容都参与。
 * 目录项按名称排序，保证同一棵树在任意机器上得到同一个值。
 */
export function digestTree(directory) {
  const hash = createHash("sha256");
  let files = 0;
  let bytes = 0;

  const walk = (current, prefix) => {
    const entries = readdirSync(current, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const full = join(current, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const target = readlinkSync(full);
        hash.update(`link\0${relativePath}\0${target}\n`);
        files += 1;
        continue;
      }
      if (entry.isDirectory()) {
        hash.update(`dir\0${relativePath}\n`);
        walk(full, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        hash.update(`other\0${relativePath}\n`);
        continue;
      }
      const size = lstatSync(full).size;
      hash.update(`file\0${relativePath}\0${size}\0`);
      const actual = hashFile(hash, full);
      if (actual !== size) throw new Error(`文件在摘要期间发生变化：${full}`);
      files += 1;
      bytes += size;
    }
  };

  walk(directory, "");
  return { digest: hash.digest("hex"), files, bytes };
}

function sameKey(manifest, key) {
  return manifest?.schema === key.schema
    && manifest.source === key.source
    && manifest.digest === key.digest
    && manifest.files === key.files
    && manifest.bytes === key.bytes;
}

function writeManifest(path, key) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, JSON.stringify(key, null, 2) + "\n");
  renameSync(temporary, path);
}

export function stageOfficeRuntime(source, target = DEFAULT_TARGET) {
  const manifest = join(dirname(target), "runtime.json");
  const sourceTree = digestTree(source);
  const key = {
    source,
    schema: SCHEMA,
    digest: sourceTree.digest,
    files: sourceTree.files,
    bytes: sourceTree.bytes,
  };

  if (existsSync(target) && existsSync(manifest)) {
    try {
      const existing = JSON.parse(readFileSync(manifest, "utf8"));
      if (sameKey(existing, key)) {
        const stagedTree = digestTree(target);
        if (stagedTree.digest === key.digest && stagedTree.files === key.files && stagedTree.bytes === key.bytes) {
          return { status: "cached", key };
        }
        console.warn("Office runtime staging 校验和不一致，重新复制");
      }
    } catch {
      // 清单损坏或暂存不完整：按未命中处理，下面会重建。
    }
  }

  if (resolve(source) === resolve(target)) {
    // 用户自己放进 resources/office 的引擎也要登记，postbuild 才能验证。
    writeManifest(manifest, key);
    return { status: "provided", key };
  }

  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.staging-${process.pid}`;
  try {
    cpSync(source, temporary, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
    const copied = digestTree(temporary);
    if (copied.digest !== key.digest) {
      throw new Error(`Office 引擎副本摘要不一致：source=${key.digest} copy=${copied.digest}`);
    }
    if (!existsSync(join(temporary, "Contents/MacOS/soffice"))) throw new Error("Office 引擎副本不完整");
    if (existsSync(target)) {
      if (!existsSync(manifest)) throw new Error("目标已有未登记的 Office 引擎，请先检查该目录，未覆盖它。");
      rmSync(target, { recursive: true });
    }
    renameSync(temporary, target);
    writeManifest(manifest, key);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return { status: "staged", key };
}

function main() {
  const requested = process.env.ONEOMI_OFFICE_RUNTIME || process.env.ONEOMI_OFFICE_BIN;
  const requestedBundle = requested ? bundleOf(requested) : null;
  if (requested && !requestedBundle) {
    console.error("prepare-office-runtime: ONEOMI_OFFICE_RUNTIME 指向的路径里找不到 .app/Contents/MacOS/soffice：");
    console.error(`  ${requested}`);
    process.exit(1);
  }
  const candidates = [
    requestedBundle,
    "/Applications/LibreOffice.app",
    "/Applications/LibreOfficeDev.app",
    join(homedir(), "Applications/LibreOffice.app"),
    join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app"),
  ];
  const source = candidates.map(bundleOf).find(Boolean);
  if (!source) {
    console.error("prepare-office-runtime: 未找到 LibreOffice 应用包。");
    console.error("  安装 LibreOffice，或将 ONEOMI_OFFICE_RUNTIME 指向其 .app；完整 Office 阅读需要随应用打包此引擎。");
    process.exit(1);
  }
  const target = process.env.ONEOMI_OFFICE_TARGET
    ? resolve(process.env.ONEOMI_OFFICE_TARGET)
    : DEFAULT_TARGET;

  if (process.argv.includes("--check")) {
    const manifest = join(dirname(target), "runtime.json");
    let staged = false;
    try {
      const existing = JSON.parse(readFileSync(manifest, "utf8"));
      staged = existing?.schema === SCHEMA && existsSync(target);
    } catch {
      staged = false;
    }
    console.log(JSON.stringify({ available: true, source, target, staged }));
    return;
  }

  const result = stageOfficeRuntime(source, target);
  if (result.status === "cached") {
    console.log(`Office runtime already staged (${result.key.files} files, ${result.key.bytes} bytes, digest ${result.key.digest.slice(0, 12)}…)`);
  } else if (result.status === "provided") {
    console.log("Using the provided staged Office runtime");
  } else {
    console.log(`Office runtime staged with its original license and resource files (${result.key.files} files, digest ${result.key.digest.slice(0, 12)}…)`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
