// store.mutateSidebar 的行为：排队、带指纹写入、被别的进程抢先修改时重读重做。
// 后端用内存里的假 invoke 模拟，指纹规则与真实后端一致：写入时指纹不符就拒绝。
import { createChecks, loadTs } from "./lib/harness.mjs";

const { ok, finish } = createChecks();

const EMPTY = { folders: [], recent: [], pinned: [], sorts: {} };
const disk = { content: null, writes: [], onRead: null, failWrite: null };
const fingerprintOf = (content) => `fp:${content.length}:${content}`;

async function invoke(command, args) {
  if (command === "read_app_data") {
    const result = disk.content === null
      ? { name: args.name, content: null, exists: false }
      : { name: args.name, content: disk.content, exists: true, fingerprint: fingerprintOf(disk.content) };
    // 模拟「读完之后、写入之前」另一个进程改了文件。
    const hook = disk.onRead;
    disk.onRead = null;
    hook?.();
    return result;
  }
  if (command === "write_app_data") {
    if (disk.failWrite) throw new Error(disk.failWrite);
    const actual = disk.content === null ? "" : fingerprintOf(disk.content);
    if ((args.expectedFingerprint ?? null) !== null && args.expectedFingerprint !== actual) {
      throw new Error("数据已被其他操作修改，请重新加载后重试");
    }
    disk.content = args.content;
    disk.writes.push(JSON.parse(args.content));
    return { name: args.name, bytes: args.content.length, fingerprint: fingerprintOf(args.content), snapshot: null };
  }
  throw new Error(`sidebar-store-test 没有模拟命令：${command}`);
}

const { store } = loadTs("src/lib/api.ts", { "@tauri-apps/api/core": { invoke } });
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

finish();
