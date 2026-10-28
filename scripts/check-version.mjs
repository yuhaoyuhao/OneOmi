import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (path) => readFileSync(join(root, path), "utf8");
const expected = JSON.parse(read("package.json")).version;
const npmLock = JSON.parse(read("package-lock.json"));
const cargo = read("src-tauri/Cargo.toml");
const cargoLock = read("src-tauri/Cargo.lock");
const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));

const cargoPackage = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
const cargoLockPackage = cargoLock.match(/\[\[package\]\]\s*name\s*=\s*"oneomi"\s*version\s*=\s*"([^"]+)"/)?.[1];
const mcpVersion = (source) => source.match(/SERVER_INFO\s*=\s*\{\s*name:\s*"oneomi",\s*version:\s*"([^"]+)"/)?.[1];
const cliVersion = (path) => execFileSync(process.execPath, [path, "--version"], { encoding: "utf8" }).trim();

const actual = [
  ["package-lock.json", npmLock.version],
  ["package-lock.json root package", npmLock.packages?.[""]?.version],
  ["src-tauri/tauri.conf.json", tauri.version],
  ["src-tauri/Cargo.toml", cargoPackage],
  ["src-tauri/Cargo.lock oneomi", cargoLockPackage],
  ["cli/oneomi.mjs --version", cliVersion(join(root, "cli/oneomi.mjs"))],
  ["cli/mcp/server.mjs", mcpVersion(read("cli/mcp/server.mjs"))],
];

const bundleIndex = process.argv.indexOf("--bundle");
if (bundleIndex >= 0) {
  const app = resolve(process.argv[bundleIndex + 1] ?? "");
  const contents = join(app, "Contents");
  const info = join(contents, "Info.plist");
  actual.push(
    ["bundle Info.plist", execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", info], { encoding: "utf8" }).trim()],
    ["bundle CLI --version", cliVersion(join(contents, "Resources/cli/oneomi.mjs"))],
    ["bundle MCP", mcpVersion(readFileSync(join(contents, "Resources/cli/mcp/server.mjs"), "utf8"))],
  );
}

const mismatches = actual.filter(([, version]) => version !== expected && version !== `oneomi ${expected}`);
if (mismatches.length > 0) {
  for (const [name, version] of mismatches) {
    console.error(`${name}: expected ${expected}, got ${version ?? "missing"}`);
  }
  process.exitCode = 1;
} else {
  console.log(`OneOmi ${expected}: ${actual.length} version checks passed`);
}
