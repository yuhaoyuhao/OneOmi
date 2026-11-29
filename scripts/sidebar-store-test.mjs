// store.mutateSidebar 的行为：排队、带指纹写入、被别的进程抢先修改时重读重做。
// 后端用内存里的假 invoke 模拟，指纹规则与真实后端一致：写入时指纹不符就拒绝。
import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const EMPTY = { folders: [], recent: [], pinned: [], sorts: {} };
const disk = { content: null, tagsContent: null, writes: [], onRead: null, tagsOnRead: null, failWrite: null };
const fingerprintOf = (content) => `fp:${content.length}:${content}`;

async function invoke(command, args) {
  if (command === "read_app_data") {
    const content = args.name === "tags.json" ? disk.tagsContent : disk.content;
    const result = content === null
      ? { name: args.name, content: null, exists: false }
      : { name: args.name, content, exists: true, fingerprint: fingerprintOf(content) };
    // 模拟「读完之后、写入之前」另一个进程改了文件。
    const hook = args.name === "tags.json" ? disk.tagsOnRead : disk.onRead;
    if (args.name === "tags.json") disk.tagsOnRead = null;
    else disk.onRead = null;
    hook?.();
    return result;
  }
  if (command === "write_app_data") {
    if (disk.failWrite) throw new Error(disk.failWrite);
    const current = args.name === "tags.json" ? disk.tagsContent : disk.content;
    const actual = current === null ? "" : fingerprintOf(current);
    if ((args.expectedFingerprint ?? null) !== null && args.expectedFingerprint !== actual) {
      throw new Error("数据已被其他操作修改，请重新加载后重试");
    }
    if (args.name === "tags.json") disk.tagsContent = args.content;
    else disk.content = args.content;
    disk.writes.push(JSON.parse(args.content));
    return { name: args.name, bytes: args.content.length, fingerprint: fingerprintOf(args.content), snapshot: null };
  }
  throw new Error(`sidebar-store-test 没有模拟命令：${command}`);
}

const apiModule = loadTs("src/lib/api.ts", { "@tauri-apps/api/core": { invoke } });
const jsonStore = loadTs("src/lib/jsonStore.ts", { "./api": apiModule });
const { store } = loadTs("src/lib/store.ts", { "./api": apiModule, "./jsonStore": jsonStore });
const pin = (path) => (latest) => ({ ...latest, pinned: [...latest.pinned, path] });
const onDisk = () => JSON.parse(disk.content);

// 1. 文件不存在：从空状态开始，写入带「必须不存在」的空指纹。
{
  const next = await store.mutateSidebar(pin("/a.md"));
  ok("首次写入从空状态开始", next.pinned.join() === "/a.md" && onDisk().pinned.join() === "/a.md");
}

// 2. 连续两次修改排队执行，后一次读到前一次的结果。
{
  const [first, second] = await Promise.all([store.mutateSidebar(pin("/b.md")), store.mutateSidebar(pin("/c.md"))]);
  ok("并发修改按调用顺序生效", first.pinned.join() === "/a.md,/b.md" && second.pinned.join() === "/a.md,/b.md,/c.md",
    `${first.pinned} | ${second.pinned}`);
  ok("两次修改都落盘，没有丢更新", onDisk().pinned.join() === "/a.md,/b.md,/c.md");
}

// 3. CLI 在读写之间加了一个文件夹：重读后重做，CLI 的修改和本次修改都保留。
{
  let mutateCalls = 0;
  disk.onRead = () => {
    disk.content = JSON.stringify({ ...onDisk(), folders: [{ path: "/from-cli", name: "来自 CLI" }] });
  };
  const next = await store.mutateSidebar((latest) => { mutateCalls += 1; return pin("/d.md")(latest); });
  ok("被抢先修改时重读并重做", mutateCalls === 2, `mutate 调用 ${mutateCalls} 次`);
  ok("另一个进程的修改没有被旧快照盖掉", next.folders.length === 1 && onDisk().folders[0].path === "/from-cli");
  ok("本次修改同样生效", onDisk().pinned.join() === "/a.md,/b.md,/c.md,/d.md", onDisk().pinned.join());
}

// 4. 文件没变的写失败（磁盘错误）不是冲突：不重试，原样抛出，磁盘内容不变。
{
  const before = disk.content;
  let mutateCalls = 0;
  disk.failWrite = "磁盘已满";
  const error = await store.mutateSidebar((latest) => { mutateCalls += 1; return pin("/e.md")(latest); }).then(() => null, (reason) => reason);
  disk.failWrite = null;
  ok("非冲突的写失败原样抛出", String(error).includes("磁盘已满"), String(error));
  ok("非冲突的写失败不重试", mutateCalls === 1, `mutate 调用 ${mutateCalls} 次`);
  ok("失败后磁盘内容不变", disk.content === before);
}

// 5. 一次失败不堵住后面的修改。
{
  const next = await store.mutateSidebar(pin("/f.md"));
  ok("失败之后的修改照常执行", next.pinned.at(-1) === "/f.md");
}

// 6. 结构不合法的文件：拒绝修改，也不写入。
{
  const writesBefore = disk.writes.length;
  disk.content = JSON.stringify({ folders: "不是数组", recent: [], pinned: [], sorts: {} });
  const error = await store.mutateSidebar(pin("/g.md")).then(() => null, (reason) => reason);
  ok("结构不合法时拒绝修改", String(error).includes("结构不合法"), String(error));
  ok("结构不合法时不写入", disk.writes.length === writesBefore);
  disk.content = JSON.stringify(EMPTY);
}

// 7. 标签同样使用 CAS：并发进程改过文件时拒绝旧快照，随后可重新读取再写。
{
  disk.tagsContent = null;
  const first = await store.mutateTags((latest) => ({ ...latest, tags: ["工作"] }));
  ok("标签首次写入带版本状态", first.tags.join() === "工作" && JSON.parse(disk.tagsContent).tags.join() === "工作");

  let mutateCalls = 0;
  disk.tagsOnRead = () => {
    disk.tagsContent = JSON.stringify({ version: 1, tags: ["来自 CLI"], files: {} });
  };
  const error = await store.mutateTags((latest) => {
    mutateCalls += 1;
    return { ...latest, tags: [...latest.tags, "本次修改"] };
  }).then(() => null, (reason) => reason);
  ok("标签 CAS 冲突原样抛出", String(error).includes("数据已被其他操作修改"), String(error));
  ok("标签冲突不会覆盖外部修改", JSON.parse(disk.tagsContent).tags.join() === "来自 CLI");
  ok("标签冲突不会重放变更", mutateCalls === 1, `mutate 调用 ${mutateCalls} 次`);

  const recovered = await store.mutateTags((latest) => ({ ...latest, tags: [...latest.tags, "重新加载"] }));
  ok("标签冲突后重新读取可以写入", recovered.tags.join() === "来自 CLI,重新加载" && JSON.parse(disk.tagsContent).tags.join() === "来自 CLI,重新加载");
}

// 8. 缺字段的旧对象补默认值并保留已有数据；顶层坏值拒绝读改写，原字节可恢复。
{
  const legacySidebar = JSON.stringify({ recent: ["/legacy.md"], marker: "keep" });
  disk.content = legacySidebar;
  const legacy = await store.readSidebar();
  ok("旧 sidebar 对象缺字段时补空默认值", legacy.recent.join() === "/legacy.md" && legacy.pinned.length === 0 && legacy.folders.length === 0);
  const migrated = await store.mutateSidebar((latest) => ({ ...latest, pinned: ["/new.md"] }));
  const migratedDisk = JSON.parse(disk.content);
  ok("旧 sidebar 有效数据在读改写后仍可恢复", migrated.recent.join() === "/legacy.md" && migratedDisk.recent.join() === "/legacy.md" && migratedDisk.pinned.join() === "/new.md");

  for (const raw of ["null", "[]", "1", "\"bad\""]) {
    disk.content = raw;
    const writesBefore = disk.writes.length;
    const error = await store.mutateSidebar((latest) => ({ ...latest, pinned: ["/must-not-write.md"] })).then(() => null, (reason) => reason);
    ok(`顶层 ${raw} 的 sidebar 读改写被拒绝`, String(error).includes("结构不合法"), String(error));
    ok(`顶层 ${raw} 的 sidebar 原字节保留`, disk.content === raw && disk.writes.length === writesBefore);
  }

  const legacyTags = JSON.stringify({ files: { "/hand.md": { tags: ["手工"] } } });
  disk.tagsContent = legacyTags;
  const tags = await store.readTags();
  ok("旧 tags 对象缺字段时保留文件标签", tags.files["/hand.md"]?.tags?.join() === "手工" && tags.tags.length === 0);
  const optional = JSON.stringify({ files: { "/old.md": { name: "old.md" } } });
  disk.tagsContent = optional;
  const optionalRead = await store.readTags();
  ok("旧 tags 条目缺可选字段时仍可读取", optionalRead.files["/old.md"]?.name === "old.md");
  disk.tagsContent = JSON.stringify({ tags: null, files: null });
  const nullFields = await store.readTags();
  ok("旧 tags 的 null 字段按缺省兼容", Array.isArray(nullFields.tags) && nullFields.tags.length === 0 && nullFields.files && Object.keys(nullFields.files).length === 0);
  for (const raw of [
    JSON.stringify({ tags: "字符串", files: {} }),
    JSON.stringify({ files: { "/bad": "字符串" } }),
    JSON.stringify({ files: { "/bad": [] } }),
    JSON.stringify({ files: { "/bad": { tags: "字符串" } } }),
    JSON.stringify({ files: { "/bad": { tags: ["有效", 1] } } }),
  ]) {
    disk.tagsContent = raw;
    const writesBefore = disk.writes.length;
    const error = await store.mutateTags((latest) => ({ ...latest, tags: ["must-not-write"] })).then(() => null, (reason) => reason);
    ok("tags 字段坏值读改写被拒绝", /tags|files/.test(String(error)), String(error));
    ok("tags.files 坏条目原字节保留", disk.tagsContent === raw && disk.writes.length === writesBefore);
  }
  for (const raw of ["null", "[]", "1", "\"bad\""]) {
    disk.tagsContent = raw;
    const writesBefore = disk.writes.length;
    const error = await store.mutateTags((latest) => ({ ...latest, tags: ["must-not-write"] })).then(() => null, (reason) => reason);
    ok(`顶层 ${raw} 的 tags 读改写被拒绝`, String(error).includes("结构不合法"), String(error));
    ok(`顶层 ${raw} 的 tags 原字节保留`, disk.tagsContent === raw && disk.writes.length === writesBefore);
  }
}

finish();
