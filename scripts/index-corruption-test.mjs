// folder/tag 的真实 CLI 读改写边界：缺失、旧对象和顶层坏值必须分开处理。
import { readFileSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChecks } from "./lib/harness.mjs";

const { ok, finish } = createChecks();
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = mkdtempSync(join(tmpdir(), "oneomi-index-corruption-"));
const env = { ...process.env, ONEOMI_HOME: home };
const cli = (name, args) => spawnSync(process.execPath, [join(root, "cli", name), ...args], { env, encoding: "utf8" });
const read = (name) => readFileSync(join(home, name), "utf8");

try {
  // Missing files still start with empty indexes.
  const folderMissing = cli("folder.mjs", ["new", "缺省分组", "--json"]);
  ok("folder 缺失 sidebar 时可以新建", folderMissing.status === 0 && JSON.parse(read("sidebar.json")).folders[0]?.name === "缺省分组", folderMissing.stderr);
  writeFileSync(join(home, "source.md"), "source");
  const tagMissing = cli("tag.mjs", ["apply", JSON.stringify({ [join(home, "source.md")]: ["工作"] })]);
  ok("tag 缺失 tags 时可以写入", tagMissing.status === 0 && JSON.parse(read("tags.json")).files[join(home, "source.md")]?.tags?.join() === "工作", tagMissing.stderr);

  // Valid legacy objects may omit fields, while the fields that exist remain usable.
  writeFileSync(join(home, "sidebar.json"), JSON.stringify({ recent: ["/legacy.md"] }));
  const folderLegacy = cli("folder.mjs", ["new", "旧数据后续", "--json"]);
  const sidebar = JSON.parse(read("sidebar.json"));
  ok("folder 兼容缺字段旧对象", folderLegacy.status === 0 && sidebar.recent?.join() === "/legacy.md" && sidebar.pinned?.length === 0, folderLegacy.stderr);
  writeFileSync(join(home, "tags.json"), JSON.stringify({ files: { [join(home, "hand.md")]: { tags: ["手工"] } } }));
  const tagLegacy = cli("tag.mjs", ["apply", JSON.stringify({ [join(home, "source.md")]: ["新标签"] })]);
  const tags = JSON.parse(read("tags.json"));
  ok("tag 兼容缺字段旧对象并保留已有标签", tagLegacy.status === 0 && tags.files[join(home, "hand.md")]?.tags?.join() === "手工", tagLegacy.stderr);
  writeFileSync(join(home, "tags.json"), JSON.stringify({ tags: null, files: null }));
  const tagNullFields = cli("tag.mjs", ["apply", JSON.stringify({ [join(home, "source.md")]: ["兼容空字段"] })]);
  const nullTags = JSON.parse(read("tags.json"));
  ok("tag 兼容 null 的可选索引字段", tagNullFields.status === 0 && nullTags.tags?.join() === "兼容空字段" && nullTags.files[join(home, "source.md")], tagNullFields.stderr);

  // JSON null, arrays, and primitives are valid JSON but invalid index documents.
  for (const raw of ["null", "[]", "1", "\"bad\""]) {
    writeFileSync(join(home, "sidebar.json"), raw);
    const result = cli("folder.mjs", ["new", "不得写入", "--json"]);
    ok(`folder 顶层 ${raw} 被拒绝`, result.status === 1 && /顶层不是对象/.test(result.stderr), result.stderr);
    ok(`folder 顶层 ${raw} 原字节保持`, read("sidebar.json") === raw);
  }
  for (const raw of ["null", "[]", "1", "\"bad\""]) {
    writeFileSync(join(home, "tags.json"), raw);
    const result = cli("tag.mjs", ["apply", JSON.stringify({ [join(home, "source.md")]: ["不得写入"] })]);
    ok(`tag 顶层 ${raw} 被拒绝`, result.status === 1 && /顶层不是对象/.test(result.stderr), result.stderr);
    ok(`tag 顶层 ${raw} 原字节保持`, read("tags.json") === raw);
  }

  // files entries are records. A corrupt entry must stop both tag writes and ls.
  for (const raw of [
    JSON.stringify({ tags: "字符串", files: {} }),
    JSON.stringify({ files: { [join(home, "bad")]: "字符串" } }),
    JSON.stringify({ files: { [join(home, "bad")]: [] } }),
    JSON.stringify({ files: { [join(home, "bad")]: { tags: "字符串" } } }),
    JSON.stringify({ files: { [join(home, "bad")]: { tags: ["有效", 1] } } }),
  ]) {
    writeFileSync(join(home, "tags.json"), raw);
    const apply = cli("tag.mjs", ["apply", JSON.stringify({ [join(home, "source.md")]: ["不得写入"] })]);
    ok("tag files 坏条目被拒绝", apply.status === 1 && /tags|files/.test(apply.stderr), apply.stderr);
    ok("tag files 坏条目原字节保持", read("tags.json") === raw);
    writeFileSync(join(home, "sidebar.json"), JSON.stringify({ recent: [], folders: [], pinned: [], sorts: {} }));
    const listed = cli("ls.mjs", ["--json"]);
    ok("ls 对坏 tags 条目报错", listed.status === 1 && /tags|files/.test(listed.stderr), listed.stderr);
    ok("ls 不改变坏 tags 原字节", read("tags.json") === raw);
  }

  // Missing indexes still use the documented empty/WebKit fallback. An existing
  // corrupt sidebar must stop instead of falling through to the old WebKit data.
  rmSync(join(home, "sidebar.json"), { force: true });
  rmSync(join(home, "tags.json"), { force: true });
  const emptyList = cli("ls.mjs", ["--json"]);
  ok("ls 缺少两个索引时返回空结果", emptyList.status === 0 && JSON.parse(emptyList.stdout).total === 0, emptyList.stderr);
  const badSidebar = "{\"recent\":\"坏值\"}";
  writeFileSync(join(home, "sidebar.json"), badSidebar);
  const badList = cli("ls.mjs", ["--json"]);
  ok("ls 侧栏字段损坏时通过 stderr 报错", badList.status === 1 && /recent/.test(badList.stderr), badList.stderr);
  ok("ls 侧栏字段损坏时保留原字节", read("sidebar.json") === badSidebar);
} finally {
  rmSync(home, { recursive: true, force: true });
}

finish();
