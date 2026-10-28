// Stage an existing, licensed local LibreOffice bundle for offline app builds.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "src-tauri/resources/office/LibreOffice.app");
const manifest = join(dirname(target), "runtime.json");

function bundleOf(value) {
  if (!value) return null;
  let current = resolve(value);
  for (;;) {
    if (current.endsWith(".app") && existsSync(join(current, "Contents/MacOS/soffice"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

const requested = process.env.ONEOMI_OFFICE_RUNTIME || process.env.ONEOMI_OFFICE_BIN;
const candidates = [
  requested,
  "/Applications/LibreOffice.app",
  "/Applications/LibreOfficeDev.app",
  join(homedir(), "Applications/LibreOffice.app"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app"),
];
const source = requested ? bundleOf(requested) : candidates.map(bundleOf).find(Boolean);
if (!source) throw new Error("未找到 LibreOffice 应用包。安装 LibreOffice，或将 ONEOMI_OFFICE_RUNTIME 指向其 .app；完整 Office 阅读需要随应用打包此引擎。");
const executable = join(source, "Contents/MacOS/soffice");
const info = statSync(executable);
const key = { source, size: info.size, mtimeMs: info.mtimeMs, schema: 1 };
if (process.argv.includes("--check")) {
  console.log(JSON.stringify({ available: true, source, target }));
  process.exit(0);
}
if (existsSync(target) && existsSync(manifest)) {
  try {
    if (JSON.stringify(JSON.parse(readFileSync(manifest, "utf8"))) === JSON.stringify(key)) {
      console.log("Office runtime already staged");
      process.exit(0);
    }
  } catch { /* Replace an incomplete managed staging result. */ }
}
if (source === target) {
  console.log("Using the provided staged Office runtime");
  process.exit(0);
}
mkdirSync(dirname(target), { recursive: true });
const temporary = target + ".staging-" + process.pid;
try {
  cpSync(source, temporary, { recursive: true, dereference: false, verbatimSymlinks: true });
  if (!existsSync(join(temporary, "Contents/MacOS/soffice"))) throw new Error("Office 引擎副本不完整");
  if (existsSync(target)) {
    if (!existsSync(manifest)) throw new Error("目标已有未登记的 Office 引擎，请先检查该目录，未覆盖它。");
    rmSync(target, { recursive: true });
  }
  renameSync(temporary, target);
  writeFileSync(manifest, JSON.stringify(key, null, 2) + "\n");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
console.log("Office runtime staged with its original license and resource files");
