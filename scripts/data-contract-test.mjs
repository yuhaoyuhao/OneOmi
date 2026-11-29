// 应用（Rust）与 CLI（Node）共用的数据规则，CLI 这一侧的检查。
// 用例在 src-tauri/resources/data-contract.json；Rust 侧由
// versions.rs 的 data_contract_matches_the_shared_vectors 用同一份文件检查。
import { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, createChecks, readSource } from "./lib/harness.mjs";

const HOME = mkdtempSync(join(tmpdir(), "oneomi-contract-"));
process.env.ONEOMI_HOME = HOME;
const common = await import("../cli/common.mjs");

const { ok, finish } = createChecks();
const contract = JSON.parse(readSource("src-tauri/resources/data-contract.json"));
const rejects = (check, value) => { try { check(value); return false; } catch { return true; } };

// 导入 common 不会固定数据目录。快照等直接调用方在调用时读取环境。
process.env.ONEOMI_HOME = join(HOME, "第二个目录");
ok("按本次调用读取 ONEOMI_HOME", common.appDataDir() === process.env.ONEOMI_HOME);
process.env.ONEOMI_HOME = HOME;

// 替换失败时，保留原目标并回收同目录的临时文件。
{
  const target = join(HOME, "occupied");
  mkdirSync(target);
  writeFileSync(join(target, "marker"), "original");
  ok("不能用普通文件覆盖目录", rejects(() => common.replaceFile(target, "new"), target));
  ok("原目标完整且没有遗留临时文件",
    readFileSync(join(target, "marker"), "utf8") === "original" && readdirSync(HOME).length === 1);
}

for (const { text, fingerprint } of contract.fingerprints) {
  ok(`指纹 ${JSON.stringify(text)}`, common.fnv1a(Buffer.from(text, "utf8")) === fingerprint, common.fnv1a(Buffer.from(text, "utf8")));
}
for (const { parent, name, key } of contract.snapshotKeys) {
  ok(`快照目录名 ${key}`, common.snapshotKey(parent, name) === key, common.snapshotKey(parent, name));
}
for (const name of contract.dataNames.valid) {
  ok(`接受数据文件名 ${JSON.stringify(name)}`, !rejects(common.checkDataName, name));
}
for (const name of contract.dataNames.invalid) {
  ok(`拒绝数据文件名 ${JSON.stringify(name)}`, rejects(common.checkDataName, name));
}
for (const id of contract.versionIds.valid) {
  ok(`接受版本号 ${JSON.stringify(id)}`, !rejects(common.checkVersionId, id));
}
for (const id of contract.versionIds.invalid) {
  ok(`拒绝版本号 ${JSON.stringify(id)}`, rejects(common.checkVersionId, id));
}
ok("每个文件的快照数量上限一致", common.SNAPSHOT_CAP_PER_FILE === contract.snapshots.capPerFile);
ok("每个文件的快照字节上限一致", common.SNAPSHOT_BYTES_PER_FILE === contract.snapshots.bytesPerFile);

// 快照目录确实按契约里的名字落盘：数据目录下的 tags.json。
{
  const { realpathSync } = await import("node:fs");
  const dir = common.snapshotDirOf(join(HOME, "tags.json"), HOME);
  ok("snapshotDirOf 使用契约规定的目录名",
    dir === join(HOME, ".snapshots", common.snapshotKey(realpathSync(HOME), "tags.json")), dir);
}

// CLI 写快照后自己收敛：超过上限时删最旧的，最新的保留。
{
  const file = join(HOME, "probe.json");
  const dir = common.snapshotDirOf(file, HOME);
  mkdirSync(dir, { recursive: true });
  const extra = 5;
  for (let index = 0; index < contract.snapshots.capPerFile + extra; index += 1) {
    const path = join(dir, `${1000 + index}-0000000${index % 10}-${index}`);
    writeFileSync(path, `v${index}`);
    // 修改时间按序号递增：序号越小越旧。
    utimesSync(path, new Date(2026, 0, 1, 0, 0, index), new Date(2026, 0, 1, 0, 0, index));
  }
  writeFileSync(file, "current content");
  const snapshot = common.snapshotFile(file);
  const left = readdirSync(dir);
  ok("新增快照后数量收敛到上限", left.length === contract.snapshots.capPerFile, `${left.length} 份`);
  ok("刚写的快照保留", existsSync(snapshot) && readFileSync(snapshot, "utf8") === "current content");
  ok("被清掉的是最旧的几份", !left.some((name) => /-[0-5]$/.test(name)), left.filter((name) => /-\d$/.test(name)).join(","));
}

// versions rm 把快照移进契约规定的可恢复区，内容原样保留。
{
  const name = "tags.json";
  const dir = common.snapshotDirOf(join(HOME, name), HOME);
  mkdirSync(dir, { recursive: true });
  const id = contract.versionIds.valid[0];
  writeFileSync(join(dir, id), "old tags");
  writeFileSync(join(HOME, name), "{}");
  const run = spawnSync(process.execPath, [join(ROOT, "cli/versions.mjs"), "rm", "--name", name, "--id", id], {
    env: { ...process.env, ONEOMI_HOME: HOME }, encoding: "utf8",
  });
  const trash = join(HOME, contract.snapshots.trashDir);
  const trashed = existsSync(trash) ? readdirSync(trash) : [];
  ok("versions rm 成功", run.status === 0, run.stderr || run.stdout);
  ok("快照离开快照目录", !existsSync(join(dir, id)));
  ok("快照进入契约规定的可恢复区，命名为 <毫秒>-<文件名>-<版本号>",
    trashed.length === 1 && trashed[0].endsWith(`-${name}-${id}`), trashed.join(","));
  ok("可恢复区里的内容原样保留", trashed.length === 1 && readFileSync(join(trash, trashed[0]), "utf8") === "old tags");
}

rmSync(HOME, { recursive: true, force: true });
finish();
