// 通道协议自检 —— 不依赖 OneOmi App，只验 CLI 侧的读写一致性。
//
//   node cli/selftest.mjs
//
// 这些是"最容易静默出错"的地方：文件名前缀拼错、心跳时间戳没写进
// 内容、路径闸门放行了穿越 —— 全都不会报错，只会让 agent 静默失联。

import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotDirOf } from "../cli/common.mjs";
import { createChecks } from "./lib/harness.mjs";

const HOME = mkdtempSync(join(tmpdir(), "oneomi-selftest-"));
process.env.ONEOMI_HOME = HOME;



const { execFileSync, spawn, spawnSync } = await import("node:child_process");
// 🔴 必须用 fileURLToPath：`.pathname` 会把中文路径百分号编码，
//    then spawn 出去就成了 "Cannot find module /Users/...%E9%80%86..."。
const { fileURLToPath: _f2p } = await import("node:url");
const { pathToFileURL } = await import("node:url");
const { createInterface } = await import("node:readline");
let HERE = _f2p(new URL("../cli/", import.meta.url));
if (!HERE.endsWith("/")) HERE += "/";

// 🔴 版本号从 package.json 读，不写死：写死的话每发一版都得改测试，
//    改漏一条就会把"发版忘了同步"变成"测试红了"，反而看不出真正的问题。
const pkgVersion = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8")).version;

/** 🔴 跑一个 cli 脚本并把退出码与两个流都拿回来 —— "预期失败"的用例全靠它断言。 */
function runCli(script, args, opts = {}) {
  const r = spawnSync(process.execPath, [join(HERE, script), ...args], {
    env: { ...process.env, ONEOMI_HOME: HOME },
    encoding: "utf8",
    // 🔴 硬超时：被测脚本万一不退出（例如 agent 名拼错却不报错），
    //    这里会杀掉它并让断言失败，而不是把整个自检挂住。
    timeout: 25_000,
    killSignal: "SIGKILL",
    ...opts,
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", timeout: !!r.error };
}
function runCliJson(script, args, opts = {}) {
  const r = runCli(script, args, opts);
  let json = null;
  try { json = JSON.parse(r.out); } catch { /* 失败路径没有 JSON 输出 */ }
  return { ...r, json };
}
/** 后台起一个脚本，等它 stdout 里出现某个标记（或直接等 close）。 */
function runBg(script, args, mark, { waitMs = 8000 } = {}) {
  const child = spawn(process.execPath, [join(HERE, script), ...args],
    { env: { ...process.env, ONEOMI_HOME: HOME } });
  const state = { out: "", err: "", child };
  state.ready = new Promise((res) => {
    const t = setTimeout(() => res(false), waitMs);
    child.stdout.on("data", (b) => {
      state.out += b;
      if (mark && state.out.includes(mark)) { clearTimeout(t); res(true); }
    });
    child.stderr.on("data", (b) => (state.err += b));
  });
  state.closed = new Promise((res) => child.on("close", (code) => res(code)));
  return state;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { ok, skip, finish } = createChecks();

console.log("\n通道协议自检\n");

// ── 1. 心跳：时间戳必须在**内容**里 ──
{
  const { beat, isOnline, readOnline, ONLINE_FILE } = await import("../cli/channel.mjs");
  beat("tester");
  ok("心跳文件已创建", existsSync(ONLINE_FILE));
  const info = readOnline();
  ok("心跳内容含 at 字段", !!info?.at);
  ok("心跳内容含 name 字段", info?.name === "tester");
  ok("isOnline 判定在线", isOnline() === true);

  // 模拟陈旧心跳：只改内容里的 at，不碰 mtime
  const stale = { ...info, at: new Date(Date.now() - 60_000).toISOString() };
  writeFileSync(ONLINE_FILE, JSON.stringify(stale));
  ok("陈旧心跳判定离线（只改内容也生效）", isOnline() === false);
}

// ── 2. 会话 id 闸门：路径穿越必须被挡 ──
{
  const { say, userFile, agentFile } = await import("../cli/channel.mjs");
  let blocked = false;
  try { userFile("../../etc/passwd"); } catch { blocked = true; }
  ok("会话 id 拒绝 ../", blocked);

  blocked = false;
  try { agentFile("a/b"); } catch { blocked = true; }
  ok("会话 id 拒绝 /", blocked);

  blocked = false;
  try { say("x", { id: "../../evil" }); } catch { blocked = true; }
  ok("say 拒绝穿越 id", blocked);
}

// ── 3. 控制通道：原子锁 + 不重放 ──
{
  const { submitControlRequest, CONTROL_LOCK } = await import("../cli/channel.mjs");
  mkdirSync(CONTROL_LOCK, { recursive: true });   // 假装另一个请求正占着锁

  let err = "";
  const t0 = Date.now();
  try {
    await submitControlRequest({ op: "snapshot" }, { timeout: 600 });
  } catch (e) { err = e.message; }
  const waited = Date.now() - t0;

  ok("锁被占时报错而非静默", /忙|busy/i.test(err), `实际: ${err}`);
  ok("等满超时才放弃（不抢锁）", waited >= 550, `实际 ${waited}ms`);
  rmSync(CONTROL_LOCK, { recursive: true, force: true });

  // 锁等待与执行等待是两段独立预算：延迟释放锁后，App 的正常轮询回执
  // 仍应在第二段预算内成功返回。
  const { CONTROL_REQUEST, CONTROL_RESULT_PREFIX } = await import("../cli/channel.mjs");
  writeFileSync(CONTROL_REQUEST, "{}");
  mkdirSync(CONTROL_LOCK, { recursive: true });
  const release = setTimeout(() => rmSync(CONTROL_LOCK, { recursive: true, force: true }), 100);
  let scheduled = false;
  const poll = setInterval(() => {
    try {
      const request = JSON.parse(readFileSync(CONTROL_REQUEST, "utf8"));
      if (!request?.id || scheduled) return;
      scheduled = true;
      setTimeout(() => writeFileSync(
        join(HOME, `${CONTROL_RESULT_PREFIX}${request.id}.json`),
        JSON.stringify({ id: request.id, ok: true }),
      ), 120);
    } catch {}
  }, 10);
  let delayedResult = null;
  try { delayedResult = await submitControlRequest({ op: "snapshot" }, { timeout: 200 }); }
  catch {}
  clearTimeout(release);
  clearInterval(poll);
  rmSync(CONTROL_LOCK, { recursive: true, force: true });
  writeFileSync(CONTROL_REQUEST, "{}");
  ok("锁等待后仍有独立执行预算", delayedResult?.ok === true);
}

// ── 4. 控制请求作废：App 消费后不应重放 ──
{
  const { submitControlRequest, CONTROL_REQUEST, CONTROL_LOCK } = await import("../cli/channel.mjs");
  // 先造一个 App 不会回的结果文件
  writeFileSync(CONTROL_REQUEST, "{}");
  let threw = "";
  try {
    await submitControlRequest({ op: "snapshot" }, { timeout: 500 });
  } catch (e) { threw = e.message; }
  ok("无响应时报超时（不假装成功）", /没有响应|未响应/.test(threw), `实际: ${threw}`);
  ok("超时后请求已作废", readFileSync(CONTROL_REQUEST, "utf8") === "{}");
  ok("超时后锁已释放", !existsSync(CONTROL_LOCK));

  // deadline 已耗尽时，即使 mkdir 竞争窗口里拿到了锁，也不得写出请求。
  writeFileSync(CONTROL_REQUEST, "{}");
  let expired = "";
  try { await submitControlRequest({ op: "click", target: "danger" }, { timeout: 0 }); }
  catch (e) { expired = e.message; }
  ok("锁 deadline 耗尽时不发送请求", /未发送/.test(expired)
    && readFileSync(CONTROL_REQUEST, "utf8") === "{}" && !existsSync(CONTROL_LOCK), expired);
}

// ── 5. 对话流双文件：各自追加，互不覆盖 ──
{
  const { say, userFile, agentFile, ensureHome, USER_PREFIX, AGENT_PREFIX } = await import("../cli/channel.mjs");
  const id = "selftest";
  ensureHome();   // 目录必须先在，say 才能追加
  writeFileSync(userFile(id), JSON.stringify({ role: "user", at: new Date().toISOString(), text: "用户第一句" }) + "\n");

  say("agent 回复一", { id });
  say("agent 回复二", { id });

  const userLines = readFileSync(userFile(id), "utf8").trim().split("\n");
  const agentLines = readFileSync(agentFile(id), "utf8").trim().split("\n");

  ok("用户文件未被 agent 追加", userLines.length === 1);
  ok("agent 两条回复都在", agentLines.length === 2);
  ok("文件名前缀不同", USER_PREFIX !== AGENT_PREFIX);
  ok("两文件路径不同", userFile(id) !== agentFile(id));
}

// ── 6. write：HTML 输出必须是合法结构 ──
{
  writeFileSync(join(HOME, "in.md"), "# 标题\n\n正文\n\n- 列表项\n");
  const out = execFileSync(process.execPath, [join(HERE, "write.mjs"), join(HOME, "out.html")],
    { input: Buffer.from(readFileSync(join(HOME, "in.md"), "utf8"), "utf8") }).toString();
  const html = readFileSync(join(HOME, "out.html"), "utf8");
  ok("write 输出 JSON 报告", out.includes('"format"'));
  ok("HTML 含 doctype", html.startsWith("<!doctype html>"));
  ok("HTML 标题正确", html.includes("<title>out.html</title>"), html.match(/<title>[^<]*/)?.[0]);
  ok("HTML 无未闭合 h1", (html.match(/<h1>/g) || []).length === (html.match(/<\/h1>/g) || []).length);
  ok("HTML 列表成对", (html.match(/<ul>/g) || []).length === (html.match(/<\/ul>/g) || []).length);

  const protectedPath = join(HOME, "protected.md");
  writeFileSync(protectedPath, "原内容不能丢\n");
  const empty = spawnSync(process.execPath, [join(HERE, "write.mjs"), protectedPath, "--stdin"],
    { input: "   \n\t\n" });
  ok("空 stdin 被拒且不清空原文件",
    empty.status === 1 && readFileSync(protectedPath, "utf8") === "原内容不能丢\n",
    `code=${empty.status} file=${readFileSync(protectedPath, "utf8").slice(0, 30)}`);

  const positionalPath = join(HOME, "positional.md");
  const positional = spawnSync(process.execPath, [join(HERE, "write.mjs"), "--md", "正文", positionalPath]);
  ok("--md 的值不会被当成输出路径",
    positional.status === 0 && existsSync(positionalPath) && readFileSync(positionalPath, "utf8") === "正文",
    `code=${positional.status} stderr=${String(positional.stderr)}`);
}

// ── 7. tag：只补不覆盖用户标签 ──
{
  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(HOME, "a.txt"), "x");
  writeFileSync(join(HOME, "b.txt"), "x");
  const path = join(HOME, "a.txt");
  const runTag = (...a) => {
    // 🔴 用例里大量是「预期失败」—— 已有标签被跳过时进程 exit 1。
    //    execFileSync 遇非零退出会抛，输出要从 e.stdout 里捞。
    try {
      return JSON.parse(execFileSync(process.execPath,
        [join(HERE, "tag.mjs"), ...a],
        { env: { ...process.env, ONEOMI_HOME: HOME } }).toString());
    } catch (e) {
      return { ...JSON.parse(e.stdout.toString()), _exit: e.status };
    }
  };

  runTag("apply", JSON.stringify({ [path]: ["工作"] }));
  const out = runTag("apply", JSON.stringify({ [path]: ["报销"] }), "--dry-run");
  ok("已有标签的文件被跳过", out.skipped?.length === 1 && /不覆盖/.test(out.skipped[0].why));
  ok("跳过时退出码为 1（明确告诉 agent 有东西没写）", out._exit === 1);
  ok("dry-run 不落盘",
    JSON.parse(readFileSync(join(HOME, "tags.json"), "utf8")).files[path].tags.join() === "工作");

  // 🔴 回归：全无效标签（空串/非字符串）不能当成应用成功写入 tags:[]
  {
    const b = join(HOME, "b.txt");
    const rEmpty = runTag("apply", JSON.stringify({ [b]: [""] }));
    ok("🔴 全空串标签计入 skipped 而非 applied",
      rEmpty.ok === false && rEmpty.applied?.length === 0 && rEmpty.skipped?.length === 1,
      JSON.stringify(rEmpty));
    const rNum = runTag("apply", JSON.stringify({ [b]: [123] }));
    ok("🔴 非字符串标签同样被拒", rNum.ok === false && rNum.applied?.length === 0,
      JSON.stringify(rNum));
    ok("🔴 没有写入 tags:[] 的空条目",
      !JSON.parse(readFileSync(join(HOME, "tags.json"), "utf8")).files[b]);
  }

  // 🔴 回归：标签数量超上限只是**建议**，不该让 agent 以为写失败而重试。
  //    之前 warnings 非空就 exit 1 + ok:false，于是同一个 plan 被应用两遍。
  {
    const many = {};
    for (let i = 0; i < 25; i++) {
      const p = join(HOME, `m${i}.txt`);
      writeFileSync(p, "x");
      many[p] = [`标签${i}`];
    }
    const r = runTag("apply", JSON.stringify(many));
    ok("超上限时仍报成功（写对了就是成功）", r.ok === true, `ok=${r.ok}`);
    ok("超上限时退出码为 0（agent 不会误重试）", r._exit === undefined || r._exit === 0,
      `退出码 ${r._exit}`);
    ok("超上限仍给警告", (r.warnings ?? []).some((w) => /超过建议上限/.test(w)));
  }
}

// ── 8. 子命令分发：转发文件必须显式带 --as ──
// 这条曾真实踩坑：`node ui.mjs snapshot` 把 "snapshot" 当成文件名去打开。
// 回归防护 —— 四个入口的 argv 摆正逻辑都验一遍。
{
  const fsmod = await import("node:fs");
  for (const name of ["open", "goto", "ui", "appreq"]) {
    const src = fsmod.readFileSync(join(HERE, `${name}.mjs`), "utf8");
    ok(`${name}.mjs 显式传 --as`, src.includes(`"--as", "${name === "appreq" ? "goto" : name}"`));
  }
  const see = fsmod.readFileSync(join(HERE, "see.mjs"), "utf8");
  ok("see.mjs 优先认 --as 标记", see.includes('indexOf("--as")'));
}

// ── 9. 命令面：与原版 12 条对齐 ──
// 原版是 ui see open write watch say ls tag convert goto shot folder，
// 少一条都会被 agent 当成「做不了」而放弃。
{
  const d = JSON.parse(execFileSync(process.execPath, [join(HERE, "oneomi.mjs"), "--json"]).toString());
  const ORIG = ["ui", "see", "open", "write", "watch", "say", "ls", "tag",
                "convert", "goto", "shot", "folder"];
  for (const c of ORIG) ok(`命令面含 ${c}`, !!d.commands[c]);
  // 原版 12 条必须齐；允许有额外的（versions 是我们补的）
  const extra = Object.keys(d.commands).filter((c) => !ORIG.includes(c));
  ok("原版 12 条全在", ORIG.every((c) => !!d.commands[c]));
  ok("命令数不少于原版", Object.keys(d.commands).length >= ORIG.length,
    `实际 ${Object.keys(d.commands).length}（额外：${extra.join(",") || "无"}）`);
  for (const c of ["convert", "shot", "folder"]) {
    const fsmod = await import("node:fs");
    ok(`${c}.mjs 存在`, fsmod.existsSync(join(HERE, `${c}.mjs`)));
  }
}

// ── 10. folder：只解散不删文件（这是 app 必须守住的红线）──
{
  const fdir = join(HOME, "grouped");
  mkdirSync(fdir, { recursive: true });
  const real = join(fdir, "keep.txt");
  writeFileSync(real, "重要文件");

  // 🔴 folder 的写操作默认打人类可读文本，只有 --json 才给机器可解析的
  // 🔴 --json 必须紧跟动作名 —— 再往后会被当成文件路径吸收进去
  const run = (action, ...rest) => {
    // 🔴 失败路径也有 JSON 输出（退出码 1），所以接 execFileSync 的异常分支，
    //    否则一遇到「预期的失败」整个自检就崩在那儿。
    try {
      return JSON.parse(execFileSync(process.execPath,
        [join(HERE, "folder.mjs"), action, "--json", ...rest],
        { env: { ...process.env, ONEOMI_HOME: HOME } }).toString());
    } catch (e) {
      return JSON.parse(e.stdout.toString());
    }
  };

  run("new", "测试组");
  ok("新建分组", run("list").folders.some((f) => f.name === "测试组"));

  // 未被 OneOmi 认过的文件必须被拒
  const r1 = run("add", "测试组", real);
  ok("拒绝未登记的文件", r1.ok === false && /还没见过/.test(r1.rejected?.[0]?.why ?? ""));

  // 先写进 recent 模拟「App 见过它」
  writeFileSync(join(HOME, "sidebar.json"), JSON.stringify({ folders: [], recent: [real], pinned: [], sorts: {} }));
  run("add", "测试组", real);
  ok("归类成功", run("list").folders[0]?.count === 1);

  const r2 = run("rm", "测试组");
  ok("rm 声明未删任何文件", r2.filesDeleted === 0);
  ok("rm 后磁盘文件仍在", existsSync(real));
  ok("rm 后文件回到最近列表", run("list").unfiled === 1);
}

// ── 11. convert：本地可完成的文本与图片转换 ——─
{
  const run = (...a) => execFileSync(process.execPath, [join(HERE, "convert.mjs"), ...a],
    { env: { ...process.env, ONEOMI_HOME: HOME } }).toString();
  const src = join(HOME, "in.md");
  writeFileSync(src, "# 标题\n\n正文 **粗**\n\n- 一\n- 二\n");

  const htmlOut = join(HOME, "out.html");
  run("--to", "html", "--from", src, "--out", htmlOut);
  const html = readFileSync(htmlOut, "utf8");
  ok("md→html 生成合法结构", html.startsWith("<!doctype html>") && html.includes("<h1>标题</h1>"));
  ok("md→html 保留列表", html.includes("<ul>") && html.includes("<li>一</li>"));

  const txtOut = join(HOME, "out.txt");
  run("--to", "txt", "--from", src, "--out", txtOut);
  const txt = readFileSync(txtOut, "utf8");
  ok("md→txt 去掉标记", !txt.includes("**") && txt.includes("标题"));

  const noExtBase = join(HOME, "no-extension");
  const noExt = run("--to", "markdown", "--from", src, "--out", noExtBase);
  ok("--out 缺扩展名时按 --to 补齐（不再假失败）",
    existsSync(`${noExtBase}.md`) && JSON.parse(noExt).out === `${noExtBase}.md`, noExt.slice(0, 160));

  const htmlSrc = join(HOME, "source.html");
  writeFileSync(htmlSrc, "<h1>标题</h1><p>正文 <strong>粗</strong></p><script>alert(1)</script>");
  const htmlToMd = join(HOME, "from-html.md");
  run("--to", "md", "--from", htmlSrc, "--out", htmlToMd);
  const converted = readFileSync(htmlToMd, "utf8");
  ok("html→md 不把原始标签原样复制",
    !converted.includes("<h1>") && converted.includes("# 标题") && !converted.includes("alert(1)"),
    converted.slice(0, 120));
}

// ── 11b. convert：App 回执 ok 但产物没落地时不能报成功 ──
// 假 App：只写回执，不写产物 —— 复现"中途写盘失败却仍回 ok"的形态。
// 必须是独立进程：convert 是子进程，回执要由另一个进程写它才看得见。
{
  const src = join(HOME, 'phantom.pdf');
  writeFileSync(src, '%PDF-1.4 假的 PDF 头\n');
  const badOut = join(HOME, 'phantom-out.md');
  rmSync(badOut, { force: true });

  const fakeAppPath = join(HOME, 'phantom-app.mjs');
  writeFileSync(fakeAppPath, [
    "import { readFileSync, writeFileSync, readdirSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `const home = ${JSON.stringify(HOME)};`,
    "const timer = setInterval(() => {",
    "  const name = readdirSync(home).find((entry) => /^app-request-[A-Za-z0-9-]+\\.json$/.test(entry));",
    "  if (!name) return;",
    "  let req = null;",
    "  try { req = JSON.parse(readFileSync(join(home, name), 'utf8')); } catch { return; }",
    "  if (!req?.op || !req.id) return;",
    "  clearInterval(timer);",
    "  writeFileSync(join(home, `app-result-${req.id}.json`), JSON.stringify({ id: req.id, at: req.at, ok: true, detail: null }, null, 2));",
    "  process.exit(0);",
    "}, 40);",
    "setTimeout(() => process.exit(0), 20000);",
  ].join("\n"));

  const app = spawn(process.execPath, [fakeAppPath], { stdio: 'ignore' });
  const phantom = runCli('convert.mjs', ['--to', 'markdown', '--from', src, '--out', badOut]);
  app.kill();
  ok('🔴 App 回执 ok 但无产物时报错而不是 bytes:0 + exit 0',
    phantom.code !== 0 && !existsSync(badOut) && /没有产物/.test(phantom.err + phantom.out),
    `code=${phantom.code} err=${phantom.err.slice(0, 200)} out=${phantom.out.slice(0, 200)}`);
}

// ── 13. versions：restore 前必备份、rm 不动当前内容 ──
{
  const vdir = snapshotDirOf(join(HOME, 'sidebar.json'), HOME);
  mkdirSync(join(HOME, '.snapshots'), { recursive: true });
  const target = join(HOME, 'sidebar.json');
  // 🔴 上一节 folder 的写操作现在会**自动存快照**（这是 CLI-04 要的行为），
  //    所以本节关于份数的断言必须从干净目录起算，否则数的是 folder 留下的。
  rmSync(join(HOME, '.snapshots'), { recursive: true, force: true });
  mkdirSync(join(HOME, '.snapshots'), { recursive: true });
  const run = (action, ...rest) => {
    try {
      return JSON.parse(execFileSync(process.execPath,
        [join(HERE, 'versions.mjs'), action, ...rest],
        { env: { ...process.env, ONEOMI_HOME: HOME } }).toString());
    } catch (e) { return JSON.parse(e.stdout.toString()); }
  };

  writeFileSync(target, JSON.stringify({ v: 1 }));
  const s1 = run('save');
  ok('save 存了快照', s1.ok === true && !!s1.id);

  writeFileSync(target, JSON.stringify({ v: 2 }));
  const s2 = run('save');
  ok('内容变了才存第二份', s2.ok === true && s2.id !== s1.id);

  // 同一内容不重复存 —— 快照列表要能当"改了什么"看
  const dup = run('save');
  ok('相同内容不重复存', dup.skipped === true);

  const list = run('list', '--json');
  ok('list 能列出', list.count === 2);

  const r = run('restore', s1.id);
  ok('restore 成功', r.ok === true);
  ok('🔴 restore 前自动备份当前', !!r.backup,
    'restore 不留退路的话点错一次两头空');
  ok('restore 后内容正确', JSON.parse(readFileSync(target, 'utf8')).v === 1);
  ok('备份里存的是覆盖前的内容', list.count === 2 && run('list', '--json').count === 3);

  const del = run('rm', r.backup);
  ok('🔴 rm 声明不动当前内容', /未受影响/.test(del.note ?? ''));
  ok('rm 后当前内容仍在', JSON.parse(readFileSync(target, 'utf8')).v === 1);

  // 路径穿越：数据文件名过闸门
  const bad = runCli('versions.mjs', ['list', '--json', '--name', '../../etc/passwd']);
  ok('拒绝穿越的数据文件名', bad.code === 1 && /非法数据文件名/.test(bad.err),
    `code=${bad.code} err=${bad.err.trim()}`);
}

// ── 16. versions：--id 穿越与 --keep 校验 ──
//    这两条以前完全没有覆盖：--id 直接 join 进快照目录，`../` 能跳出；
//    --keep 收到 NaN 时 slice(NaN)≡slice(0)，prune 会删掉全部历史还报 ok。
{
  const vdir = snapshotDirOf(join(HOME, 'sidebar.json'), HOME);
  mkdirSync(vdir, { recursive: true });
  const target = join(HOME, 'sidebar.json');
  writeFileSync(target, JSON.stringify({ v: 7 }));
  const victim = join(HOME, 'victim.txt');
  writeFileSync(victim, '别删我');

  const rRm = runCli('versions.mjs', ['rm', '--id', '../victim.txt']);
  ok('🔴 rm 拒绝穿越的 --id', rRm.code === 1 && /非法版本 id/.test(rRm.err),
    `code=${rRm.code} err=${rRm.err.trim()}`);
  ok('穿越失败后 victim 文件仍在', readFileSync(victim, 'utf8') === '别删我');

  const rRest = runCli('versions.mjs', ['restore', '--id', '../../../../etc/passwd']);
  ok('🔴 restore 拒绝穿越的 --id', rRest.code === 1 && /非法版本 id/.test(rRest.err),
    `code=${rRest.code} err=${rRest.err.trim()}`);
  ok('restore 被拒后当前内容没被动', JSON.parse(readFileSync(target, 'utf8')).v === 7);

  // 把 flag 写在子命令前面也必须被拒（agent 常这么拼）
  const beforeLead = readdirSync(vdir).length;
  const rLead = runCli('versions.mjs', ['--id', '../../../../etc/passwd', 'rm']);
  ok('flag 在前、子命令在后同样不被执行', rLead.code === 1, `code=${rLead.code}`);
  const afterLead = readdirSync(vdir).length;
  ok('flag 在前的调用没有删任何东西', existsSync(victim) && afterLead === beforeLead,
    `${beforeLead} → ${afterLead}`);

  const countSnaps = () => readdirSync(vdir).length;
  const before = countSnaps();
  for (const bad_keep of ['0', 'abc', '1.5', '-3', '', '21']) {
    const p = runCli('versions.mjs', ['prune', '--keep', bad_keep]);
    ok(`--keep ${bad_keep || '(空)'} 被拒`, p.code === 1 && /正整数/.test(p.err),
      `code=${p.code} err=${p.err.trim()}`);
  }
  ok('🔴 被拒的 prune 一个快照都没删', countSnaps() === before, `${before} → ${countSnaps()}`);
  const goodPrune = runCliJson('versions.mjs', ['prune', '--keep', '1']);
  ok('--keep 1 仍然可用', goodPrune.code === 0 && goodPrune.json?.ok === true
    && goodPrune.json?.keep === 1, JSON.stringify(goodPrune.json));
}

// ── 16b. versions：restore 的读-改-写必须持数据文件锁 ──
{
  const target = join(HOME, 'sidebar.json');
  writeFileSync(target, JSON.stringify({ v: 9 }));
  const saved = runCliJson('versions.mjs', ['save']);
  ok('restore 锁用例：快照已存', saved.json?.ok === true, saved.err.trim());

  // 模拟另一个存活进程正持有数据文件锁（pid 存活、时间新鲜，不会被当陈旧锁回收）
  const lockDir = join(HOME, '.sidebar.json.lock');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner'),
    JSON.stringify({ pid: process.pid, token: 'selftest', at: Date.now() }));
  const blocked = runCli('versions.mjs', ['restore', saved.json.id]);
  ok('🔴 锁被占时 restore 报错而不是直接覆盖',
    blocked.code === 1 && /正被另一个进程修改/.test(blocked.err),
    `code=${blocked.code} err=${blocked.err.trim()}`);
  ok('🔴 锁被占时当前内容没被动', readFileSync(target, 'utf8') === JSON.stringify({ v: 9 }));
  rmSync(lockDir, { recursive: true, force: true });

  const free = runCliJson('versions.mjs', ['restore', saved.json.id]);
  ok('锁释放后 restore 仍可用', free.code === 0 && free.json?.ok === true, free.err.trim());
}

// ── 14. 命令面：补上 versions ──
// ── 15. --json 自描述可被机器解析 ──
{
  const d = JSON.parse(execFileSync(process.execPath, [join(HERE, "oneomi.mjs"), "--json"]).toString());
  const version = execFileSync(process.execPath, [join(HERE, "oneomi.mjs"), "--version"]).toString().trim();
  ok("CLI 版本与当前发布版本一致", version === `oneomi ${pkgVersion}`, version);
  ok("命令清单非空", Object.keys(d.commands).length >= 8);
  ok("每个命令都有 input schema", Object.values(d.commands).every((c) => c.input?.type === "object"));
  // 无参命令（watch/ls）可以没有 required；有 required 的必须是非空数组
  ok("required 要么缺省要么非空数组",
    Object.values(d.commands).every((c) => c.input.required === undefined || c.input.required.length > 0));
  ok("必填的命令确实声明了 required",
    ["see", "open", "write", "say", "tag", "goto", "ui"].every((n) => (d.commands[n].input.required ?? []).length > 0));
  ok("边界清单非空", Object.keys(d.limits).length >= 3);
  ok("边界里声明了离线无账号", Object.values(d.limits).some((v) => /没有账号/.test(v)));
  ok("边界里声明了无遥测", Object.values(d.limits).some((v) => /无遥测|没有.*遥测/.test(v)));
  ok("边界里说清 convert 的能力范围", Object.keys(d.limits).includes("convert"));
  ok("边界里说明 CAD 支持 STEP/BREP", /STEP\/BREP/.test(d.limits.cad ?? ""));
  ok("边界里声明了完全免费", /完全免费/.test(d.limits.cost ?? ""));
}

// ── 17. 控制锁：owner 落盘、陈旧锁回收、信号清理 ──
//    以前锁只有一个不带 owner 的 mkdir 目录：进程被信号打死时 finally 不跑，
//    锁永久留在原地，之后所有控制请求都报"通道忙"，只有等 App 重启才恢复。
{
  const { acquireControlLock, isStaleLock, submitControlRequest,
    CONTROL_LOCK, CONTROL_RESULT_PREFIX, LOCK_OWNER } = await import("../cli/channel.mjs");
  const nowIso2 = () => new Date().toISOString();
  const DEAD_PID = 2_147_483_600;   // 高于任何系统的 pid 上限，必定不存在

  // a) 主进程已死 → 判为陈旧并回收（错误信息里应当是"没有响应"而不是"通道忙"）
  mkdirSync(CONTROL_LOCK, { recursive: true });
  writeFileSync(join(CONTROL_LOCK, LOCK_OWNER),
    JSON.stringify({ pid: DEAD_PID, at: nowIso2() }));
  ok('🔴 主人已死的锁判为陈旧', isStaleLock() === true);
  let err = '';
  try { await submitControlRequest({ op: 'snapshot' }, { timeout: 900 }); }
  catch (e) { err = e.message; }
  ok('🔴 陈旧锁被回收（拿到锁继续等，而不是报通道忙）', /没有响应/.test(err), `实际: ${err}`);
  ok('回收用完之后锁已释放', !existsSync(CONTROL_LOCK));

  // b) 主人活着但超龄 → 也算陈旧（与 pid 判活互补：进程还在但卡死了）
  mkdirSync(CONTROL_LOCK, { recursive: true });
  writeFileSync(join(CONTROL_LOCK, LOCK_OWNER),
    JSON.stringify({ pid: process.pid, at: new Date(Date.now() - 600_000).toISOString() }));
  ok('🔴 超龄的锁判为陈旧（哪怕 pid 还活着）', isStaleLock() === true);
  rmSync(CONTROL_LOCK, { recursive: true, force: true });

  // c) 主人活着且新鲜 → 一个字节都不能抢
  mkdirSync(CONTROL_LOCK, { recursive: true });
  writeFileSync(join(CONTROL_LOCK, LOCK_OWNER),
    JSON.stringify({ pid: process.pid, at: nowIso2() }));
  ok('新鲜且主人活着的锁不算陈旧', isStaleLock() === false);
  err = '';
  const t0 = Date.now();
  try { await submitControlRequest({ op: 'snapshot' }, { timeout: 600 }); }
  catch (e) { err = e.message; }
  ok('活人的锁仍然报忙（不抢锁）', /通道忙/.test(err), `实际: ${err}`);
  ok('报忙时等满了超时', Date.now() - t0 >= 550, `实际 ${Date.now() - t0}ms`);
  rmSync(CONTROL_LOCK, { recursive: true, force: true });

  // d) 持锁时 owner 文件必须在（pid + at），这正是能被回收的依据
  await acquireControlLock({ timeout: 500 });
  let owner = null;
  try { owner = JSON.parse(readFileSync(join(CONTROL_LOCK, LOCK_OWNER), 'utf8')); } catch { /* 没写就是没写 */ }
  ok('🔴 持锁时写出了 owner（pid + 时间戳）',
    owner?.pid === process.pid && !!Date.parse(owner.at ?? ''), JSON.stringify(owner));
  for (const f of readdirSync(HOME)) {
    if (f.startsWith(CONTROL_RESULT_PREFIX)) rmSync(join(HOME, f), { force: true });
  }
  rmSync(join(HOME, 'agent-control-request.json'), { force: true });
  rmSync(CONTROL_LOCK, { recursive: true, force: true });

  // e) 终止真正持锁的子进程，检查信号清理或死 owner 回收。
  const holderSrc = `
    const ch = await import(${JSON.stringify(pathToFileURL(join(HERE, 'channel.mjs')).href)});
    await ch.acquireControlLock({ timeout: 2000 });
    process.stdout.write("locked\\n");
    setInterval(() => {}, 1000);
  `;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', holderSrc],
    { env: { ...process.env, ONEOMI_HOME: HOME } });
  let held = '';
  holder.stdout.on('data', (b) => (held += b));
  const deadline = Date.now() + 5000;
  while (!held.includes('locked') && Date.now() < deadline) await sleep(20);
  ok('子进程确实拿到了锁', held.includes('locked') && existsSync(CONTROL_LOCK));
  const closed = new Promise(resolve => holder.once('close', resolve));
  holder.kill('SIGTERM');
  await closed;
  if (process.platform === "win32") {
    ok("Windows 强制终止后能辨认死 owner", isStaleLock());
    await acquireControlLock({ timeout: 2000 });
    const current = JSON.parse(readFileSync(join(CONTROL_LOCK, LOCK_OWNER), "utf8"));
    ok("后续进程回收控制锁", current.pid === process.pid);
    rmSync(CONTROL_LOCK, { recursive: true, force: true });
  } else {
    ok('🔴 SIGTERM 后锁被还回去了', !existsSync(CONTROL_LOCK));
  }
}

// ── 18. 应用请求：超时作废 + 返回值而不是 exit ──
{
  const { submitAppRequest, APP_REQUEST_PREFIX } = await import('../cli/channel.mjs');
  const pendingRequests = () => readdirSync(HOME)
    .filter((name) => name.startsWith(APP_REQUEST_PREFIX) && name.endsWith('.json'));

  // a) 超时后必须把请求作废，否则 App 下一次轮询会认领并执行一个被放弃的请求
  let msg = '', code;
  try { await submitAppRequest({ op: 'goto', page: 2 }, { timeout: 300 }); }
  catch (e) { msg = e.message; code = e.code; }
  ok('app 请求超时报错而不是假装成功', /没在/.test(msg), `实际: ${msg}`);
  ok('超时退出码沿用 2（调用方不用改判）', code === 2);
  ok('🔴 超时后按 id 的 app 请求已删除', pendingRequests().length === 0, pendingRequests().join(','));

  // b) 有回执时**返回**结果。若它 process.exit，下一行根本不会执行。
  const stop = setInterval(() => {
    const name = pendingRequests()[0];
    if (!name) return;
    try {
      const req = JSON.parse(readFileSync(join(HOME, name), 'utf8'));
      if (!req?.id) return;
      clearInterval(stop);
      writeFileSync(join(HOME, `app-result-${req.id}.json`), JSON.stringify({
        id: req.id, at: req.at, ok: true, detail: '已翻页',
      }));
    } catch { /* 还没写出来 */ }
  }, 10);
  const doc = await submitAppRequest({ op: 'goto', page: 7 }, { timeout: 5000 });
  ok('🔴 submitAppRequest 返回结果而不是 exit（所以能走到这一行）',
    doc?.ok === true && doc?.detail === '已翻页', JSON.stringify(doc));
}

// ── 19. convert：CSV 引号字段必须正确解析 ──
//    以前按 split(",") 逐行切：字段里一个逗号就让整行错位，而且不报错。
{
  const csv = join(HOME, 'quoted.csv');
  writeFileSync(csv,
    'name,note,amount\r\n"张,三","第一行\n第二行",3\r\n李四,"他说""好""",5\r\n');
  const cj = runCliJson('convert.mjs',
    ['--to', 'json', '--from', csv, '--out', join(HOME, 'quoted.json')]);
  ok('csv→json 成功', cj.code === 0, cj.err.trim());
  const rows = JSON.parse(readFileSync(join(HOME, 'quoted.json'), 'utf8'));
  ok('🔴 引号字段里的逗号不串列', rows[0]?.name === '张,三', JSON.stringify(rows[0]));
  ok('🔴 引号字段里的换行不被切断', rows[0]?.note === '第一行\n第二行', JSON.stringify(rows[0]));
  ok('引号字段后的第三列仍在正确位置', rows[0]?.amount === '3');
  ok('转义的双引号还原成一个', rows[1]?.note === '他说"好"', JSON.stringify(rows[1]));
  ok('🔴 表头的引号被去掉了', Object.keys(rows[0]).join(',') === 'name,note,amount',
    Object.keys(rows[0]).join(','));
  ok('行数正确（表头不算数据行）', rows.length === 2, `实际 ${rows.length} 行`);
}

{
  const html = join(HOME, 'entities.html');
  const out = join(HOME, 'entities.md');
  writeFileSync(html, '<h1>&#x1F4D6; &#0; &#xD800; &#1114112; &#65;</h1><p>后续正文</p>');
  const converted = runCliJson('convert.mjs', ['--to', 'md', '--from', html, '--out', out]);
  ok('HTML 数字实体无效时只替换该字符，转换继续', converted.code === 0 &&
    readFileSync(out, 'utf8').trim() === '# 📖 � � � A\n后续正文', converted.err.trim());
}

// ── 20. 数据文件读不出来时**不许**覆盖写 ──
//    旧写法：任何解析异常都返回空结构，随后整体覆盖 = 用户的分组/标签被清空。
{
  const sidebar = join(HOME, 'sidebar.json');
  const broken = '{"folders":[{"name":"报价单"';
  writeFileSync(sidebar, broken);
  const fNew = runCli('folder.mjs', ['new', '新组', '--json']);
  ok('🔴 sidebar.json 解析失败时 folder 报错退出', fNew.code === 1 && /不是合法 JSON/.test(fNew.err),
    `code=${fNew.code} err=${fNew.err.trim()}`);
  ok('🔴 解析失败时 sidebar.json 一个字节都没改', readFileSync(sidebar, 'utf8') === broken);

  // 形状不对（folders 不是数组）同样不能当空处理
  writeFileSync(sidebar, JSON.stringify({ folders: 'oops' }));
  const fBad = runCli('folder.mjs', ['new', '新组', '--json']);
  ok('sidebar.json 字段类型不对时报错', fBad.code === 1 && /不是数组/.test(fBad.err),
    fBad.err.trim());
  ok('字段类型不对时也不写', !/报价单/.test(readFileSync(sidebar, 'utf8')));

  // 正常写入仍然可用，且写前留快照
  // 🔴 断言必须盯住**写之前那份内容**：目录里已经有 versions 存的历史快照，
  //    只数"有没有快照"的话，把 folder 的快照删掉也照样过。
  writeFileSync(sidebar, JSON.stringify({
    folders: [], recent: [], pinned: [], sorts: {}, marker: 'before-new',
  }));
  const fOk = runCli('folder.mjs', ['new', '报价单', '--json']);
  ok('sidebar 正常时 folder 仍可用', fOk.code === 0 && JSON.parse(fOk.out).ok === true, fOk.err.trim());
  const snapDir2 = snapshotDirOf(join(HOME, 'sidebar.json'), HOME);
  const snapBodies = readdirSync(snapDir2).map((f) => readFileSync(join(snapDir2, f), 'utf8'));
  ok('🔴 folder 写前自动存了写之前那份内容',
    snapBodies.some((b) => b.includes('before-new') && !b.includes('报价单')),
    `快照内容: ${snapBodies.map((b) => b.slice(0, 40)).join(' | ')}`);

  const tagsFile = join(HOME, 'tags.json');
  writeFileSync(tagsFile, '{ not json');
  const tApply = runCli('tag.mjs',
    ['apply', JSON.stringify({ [join(HOME, 'c.txt')]: ['工作'] })]);
  ok('🔴 tags.json 解析失败时 tag apply 报错退出',
    tApply.code === 1 && /不是合法 JSON/.test(tApply.err), tApply.err.trim());
  ok('🔴 解析失败时 tags.json 没被覆盖', readFileSync(tagsFile, 'utf8') === '{ not json');

  // 正常路径：用户手打的标签不被清掉
  writeFileSync(join(HOME, 'c.txt'), 'x');
  writeFileSync(join(HOME, 'hand.txt'), 'x');
  writeFileSync(tagsFile, JSON.stringify({
    version: 1, tags: ['手工'], files: { [join(HOME, 'hand.txt')]: { tags: ['手工'] } },
  }));
  const tOk = runCli('tag.mjs', ['apply', JSON.stringify({ [join(HOME, 'c.txt')]: ['工作'] })]);
  ok('tag apply 正常时退出码 0', tOk.code === 0, tOk.err.trim());
  const tags = JSON.parse(readFileSync(tagsFile, 'utf8'));
  ok('🔴 原有标签库没被清空', tags.files[join(HOME, 'hand.txt')]?.tags?.join() === '手工',
    JSON.stringify(tags.files));
  // 同样要盯住"写之前那份内容"，不能只数快照个数
  const tSnapDir = snapshotDirOf(join(HOME, 'tags.json'), HOME);
  const tSnapBodies = existsSync(tSnapDir)
    ? readdirSync(tSnapDir).map((f) => readFileSync(join(tSnapDir, f), 'utf8')) : [];
  ok('🔴 tag 写前自动存了写之前那份内容',
    tSnapBodies.some((b) => b.includes('手工') && !b.includes('工作')),
    `快照内容: ${tSnapBodies.map((b) => b.slice(0, 40)).join(' | ')}`);
}
// ── 21. write：覆盖前留退路，--md 空值不许清空原文件 ──
{
  const w = join(HOME, 'w.md');
  runCli('write.mjs', [w, '--md', '第一版']);
  ok('write 正常写出', readFileSync(w, 'utf8') === '第一版');

  const w2 = runCliJson('write.mjs', [w, '--md', '第二版']);
  ok('🔴 覆盖前留了 .bak', w2.json?.backup === `${w}.bak`
    && readFileSync(`${w}.bak`, 'utf8') === '第一版', JSON.stringify(w2.json));
  ok('覆盖后是新内容', readFileSync(w, 'utf8') === '第二版');
  ok('输出里说明了覆盖与备份', w2.json?.overwrote === true && !!w2.json?.backup);

  const empty = runCli('write.mjs', [w, '--md', '']);
  ok('🔴 --md 空串被拒', empty.code === 1, `code=${empty.code}`);
  ok('🔴 --md 空串没有覆盖原文件', readFileSync(w, 'utf8') === '第二版');
  const missing = runCli('write.mjs', [w, '--md']);
  ok('--md 缺值被拒', missing.code === 1, `code=${missing.code}`);
  ok('--md 缺值没有覆盖原文件', readFileSync(w, 'utf8') === '第二版');
  const flag = runCli('write.mjs', [w, '--md', '--title', 'x']);
  ok('--md 后面跟的是别的 flag 时被拒', flag.code === 1, `code=${flag.code}`);
  ok('被拒的调用没有覆盖原文件', readFileSync(w, 'utf8') === '第二版');
}

// ── 22. 生成的 HTML 挡注入口径 ──
//    以前只转义 & < >，href 直接拼 URL：`" onmouseover=` 能闭合属性，
//    javascript: 也不拦。write 与 convert 必须同一份实现。
{
  const html = join(HOME, 'inj.html');
  runCli('write.mjs', [html, '--md',
    '# T\n\n[x](javascript:alert(1)) [y](https://e.com" onmouseover="alert(1))'
    + ' [z](https://e.com"onmouseover="alert(1)) [w](/rel.md)']);
  const out = readFileSync(html, 'utf8');
  ok('🔴 javascript: 链接降级为纯文本（没有 href）', !/href="javascript:/i.test(out));
  // 真正的不变量：**任何标签里都没有事件属性**（URL 里带引号的两种写法都试了）
  ok('🔴 事件属性注不进去（标签里没有 on*=）', !/<[a-z][^>]*\son[a-z]+\s*=/i.test(out),
    out.match(/<[a-z][^>]*\son[a-z]+\s*=[^>]*>/i)?.[0] ?? '');
  ok('🔴 引号被转义成实体', out.includes('&quot;'));
  ok('带引号的 URL 落在属性值里而不是拆出属性', /href="https:\/\/e\.com&quot;/.test(out),
    out.match(/<a href=[^>]*>/)?.[0] ?? '');
  ok('合法链接仍然是链接', out.includes('<a href="/rel.md"'));

  const md = join(HOME, 'inj.md');
  writeFileSync(md, '[a](javascript:alert(1)) [b](data:text/html,<script>)');
  runCli('convert.mjs', ['--to', 'html', '--from', md, '--out', join(HOME, 'inj2.html')]);
  const out2 = readFileSync(join(HOME, 'inj2.html'), 'utf8');
  ok('🔴 convert 走同一份转义（javascript: 与 data: 都被拒）',
    !/href="javascript:/i.test(out2) && !/href="data:/i.test(out2)
    && !/<[a-z][^>]*\son[a-z]+\s*=/i.test(out2));
}

// ── 23. watch：在线身份、心跳 pid、agent 名要在占槽位前校验 ──
{
  const { beat, readOnline, ONLINE_FILE } = await import('../cli/channel.mjs');
  beat('tester');
  const info = readOnline();
  ok('🔴 心跳带 pid（同名 watch 才分得清是谁）', info?.pid === process.pid, JSON.stringify(info));
  ok('心跳带角色', info?.role === 'agent');

  // 拼错的 agent 名：以前会以错名字占着心跳，直到第一条消息才报错
  rmSync(ONLINE_FILE, { force: true });
  const bogus = runCli('chat.mjs', ['watch', '--agent', 'cluade']);
  ok('🔴 非法 --agent 启动即报错退出', bogus.code === 1 && /不认识的 agent/.test(bogus.err),
    `code=${bogus.code} err=${bogus.err.trim()}`);
  ok('🔴 非法 --agent 不占在线槽位', !existsSync(ONLINE_FILE));

  // observer（--json）不该把真的 agent 从心跳位上挤掉
  const observer = runBg('chat.mjs', ['watch', '--json'], null, { waitMs: 100 });
  await sleep(600);
  ok('🔴 observer 不写心跳（不挤掉 agent）', !existsSync(ONLINE_FILE));
  observer.child.kill('SIGTERM');
  await observer.closed;
}

// ── 24. MCP：不暴露长驻命令，入参按 schema 校验 ──
{
  const child = spawn(process.execPath, [join(HERE, 'mcp', 'server.mjs')],
    { env: { ...process.env, ONEOMI_HOME: HOME } });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      const r = pending.get(msg.id);
      if (r) { pending.delete(msg.id); r(msg); }
    } catch { /* 忽略非 JSON 行 */ }
  });
  let stderr = '';
  child.stderr.on('data', (b) => (stderr += b));
  const ask = (id, method, params) => new Promise((res) => {
    pending.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.delete(id)) res({ timeout: true }); }, 8000);
  });

  const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18' });
  ok('MCP initialize 有响应', !init.timeout && init?.result?.serverInfo?.version === pkgVersion,
    `serverInfo.version=${init?.result?.serverInfo?.version}`);
  const list = await ask(2, 'tools/list');
  const names = (list?.result?.tools ?? []).map((t) => t.name);
  ok('MCP 工具清单非空', names.length >= 10, names.join(','));
  ok('🔴 watch 不作为 MCP 工具暴露（它是长驻进程）', !names.includes('watch'), names.join(','));
  ok('MCP 仍暴露核心工具',
    ['see', 'open', 'write', 'tag', 'convert', 'versions'].every((n) => names.includes(n)));

  const badEnum = await ask(3, 'tools/call', { name: 'folder', arguments: { action: 'nope' } });
  ok('🔴 非法枚举入参被 schema 挡住（不 spawn 子命令）',
    badEnum?.result?.isError === true && /只能取/.test(badEnum.result.content[0].text),
    JSON.stringify(badEnum?.result?.content?.[0]?.text));

  const missingArg = await ask(4, 'tools/call', { name: 'see', arguments: { page: 2 } });
  ok('缺少必填参数被挡住', missingArg?.result?.isError === true
    && /缺少必填参数 file/.test(missingArg.result.content[0].text));

  const unknown = await ask(5, 'tools/call', { name: 'see', arguments: { file: '/x', nope: 1 } });
  ok('未知参数被挡住', unknown?.result?.isError === true
    && /不认识的参数/.test(unknown.result.content[0].text));

  const badType = await ask(6, 'tools/call', { name: 'goto', arguments: { page: 'abc' } });
  ok('类型不对被挡住', badType?.result?.isError === true
    && /要一个/.test(badType.result.content[0].text));

  // 嵌套 object 必须递归校验后再传给 CLI；以前 object 一律被当成错误类型。
  const tagObject = await ask(9, 'tools/call', {
    name: 'tag', arguments: { action: 'apply', plan: {}, dryRun: true },
  });
  ok('MCP 接受 tag.apply 的 object plan', tagObject?.result?.isError === false,
    JSON.stringify(tagObject?.result?.content?.[0]?.text));
  const mcpWritePath = join(HOME, 'mcp-stdin.md');
  const mcpWrite = await ask(10, 'tools/call', {
    name: 'write', arguments: { out: mcpWritePath, content: '-- 以 flag 开头的正文\n正文' },
  });
  ok('MCP write 正文走 stdin 且允许 -- 开头', mcpWrite?.result?.isError === false
    && readFileSync(mcpWritePath, 'utf8') === '-- 以 flag 开头的正文\n正文',
    JSON.stringify(mcpWrite?.result?.content?.[0]?.text));

  // 🔴 空正文必须和 CLI 的 --md "" 一样被拒：MCP 走 stdin，绕过了
  //    write.mjs 里那个 if，于是任意路径上的文件会被截成 0 字节还报成功。
  {
    const emptyWritePath = join(HOME, 'mcp-empty.md');
    writeFileSync(emptyWritePath, '原有内容不该被清空');
    const emptyWrite = await ask(20, 'tools/call', {
      name: 'write', arguments: { out: emptyWritePath, content: '' },
    });
    ok('MCP write 空正文被拒且不动已有文件', emptyWrite?.result?.isError === true
      && readFileSync(emptyWritePath, 'utf8') === '原有内容不该被清空',
      JSON.stringify(emptyWrite?.result?.content?.[0]?.text));
  }
  {
    const whitespaceWrite = await ask(21, 'tools/call', {
      name: 'write', arguments: { out: join(HOME, 'mcp-blank.md'), content: '   \n\t ' },
    });
    ok('MCP write 全空白正文同样被拒', whitespaceWrite?.result?.isError === true,
      JSON.stringify(whitespaceWrite?.result?.content?.[0]?.text));
  }
  const mcpSay = await ask(11, 'tools/call', {
    name: 'say', arguments: { text: '-- 通过 stdin 回复' },
  });
  ok('MCP say 正文走 stdin 且允许 -- 开头', mcpSay?.result?.isError === false
    && readFileSync(join(HOME, 'chat-agent-selftest.jsonl'), 'utf8').includes('-- 通过 stdin 回复'),
    JSON.stringify(mcpSay?.result?.content?.[0]?.text));

  // 🔴 CLI 的位置参数形式必须单独覆盖：MCP 走 stdin 那条路径是否则
  //    `--opened` 缺失时的 i !== oi && i !== oi + 1 会退化成 i !== 0，
  //    把回复的第一个词吃掉。usage / README / howToReply 推荐的都是这个形式。
  {
    const cliSay = runCliJson('chat.mjs', ['say', '第一句 第二句 完整回复']);
    ok('CLI say 保留位置参数的第一个词', cliSay.code === 0 && cliSay.json?.msg?.text === '第一句 第二句 完整回复',
      JSON.stringify(cliSay.json ?? cliSay.err));
  }
  {
    const cliSayArgs = runCliJson('chat.mjs', ['say', '我', '已', '完成', '翻译']);
    ok('CLI say 多词位置参数不丢首词', cliSayArgs.code === 0 && cliSayArgs.json?.msg?.text === '我 已 完成 翻译',
      JSON.stringify(cliSayArgs.json ?? cliSayArgs.err));
  }
  {
    const cliSayOpened = runCliJson('chat.mjs', ['say', '带了来源', '--opened', 'note.md']);
    ok('CLI say --opened 形式仍然剥离标志', cliSayOpened.code === 0
      && cliSayOpened.json?.msg?.text === '带了来源' && cliSayOpened.json?.msg?.opened === 'note.md',
      JSON.stringify(cliSayOpened.json ?? cliSayOpened.err));
  }
  // E4：--file 注明产物。可重复、解析成绝对路径、去重；文件必须存在。
  {
    const first = join(HOME, 'artifact-a.md');
    const second = join(HOME, 'artifact-b.html');
    writeFileSync(first, '# a');
    writeFileSync(second, '<p>b</p>');
    const cliSayFiles = runCliJson('chat.mjs', ['say', '已生成', '两份', '--file', first, '--file', 'artifact-b.html', '--file', first], { cwd: HOME });
    ok('CLI say --file 可重复，解析成绝对路径并去重', cliSayFiles.code === 0
      && cliSayFiles.json?.msg?.text === '已生成 两份'
      && JSON.stringify(cliSayFiles.json?.msg?.files) === JSON.stringify([realpathSync(first), realpathSync(second)]),
      JSON.stringify(cliSayFiles.json ?? cliSayFiles.err));
    const before = readFileSync(join(HOME, 'chat-agent-selftest.jsonl'), 'utf8');
    const missing = runCliJson('chat.mjs', ['say', '假装生成了', '--file', join(HOME, 'not-there.pptx')]);
    ok('CLI say --file 指向不存在的文件时报错且不写回复', missing.code !== 0
      && missing.err.includes('不是已存在的文件')
      && readFileSync(join(HOME, 'chat-agent-selftest.jsonl'), 'utf8') === before,
      missing.err);
    const directory = runCliJson('chat.mjs', ['say', '目录', '--file', HOME]);
    ok('CLI say --file 不接受目录', directory.code !== 0, directory.err);
    const mcpFiles = await ask(22, 'tools/call', {
      name: 'say', arguments: { text: 'MCP 附带产物', files: [second] },
    });
    const lastLine = readFileSync(join(HOME, 'chat-agent-selftest.jsonl'), 'utf8').trim().split('\n').at(-1);
    ok('MCP say 的 files 写进回复', mcpFiles?.result?.isError === false
      && JSON.stringify(JSON.parse(lastLine).files) === JSON.stringify([realpathSync(second)]),
      JSON.stringify(mcpFiles?.result?.content?.[0]?.text));
  }
  const badWrite = await ask(12, 'tools/call', {
    name: 'write', arguments: { out: '--invalid-output.md', content: 'x'.repeat(1024 * 1024) },
  });
  ok('MCP 子命令早退时大 stdin 不会击穿 server', badWrite?.result?.isError === true,
    JSON.stringify(badWrite?.result?.content?.[0]?.text));
  const afterEarlyExit = await ask(13, 'ping', {});
  ok('MCP server 在 stdin EPIPE 后仍可响应', !afterEarlyExit.timeout && !!afterEarlyExit.result);

  // MCP 通道同样不能靠 --id 穿越
  const trav = await ask(14, 'tools/call',
    { name: 'versions', arguments: { action: 'rm', id: '../../../../etc/passwd' } });
  ok('🔴 MCP 侧的穿越 --id 也被拒',
    trav?.result?.isError === true && /非法版本 id/.test(trav.result.content[0].text),
    JSON.stringify(trav?.result?.content?.[0]?.text));

  const watchCall = await ask(15, 'tools/call', { name: 'watch', arguments: {} });
  ok('直接调 watch 工具也被拒', watchCall?.result?.isError === true
    && /长驻进程/.test(watchCall.result.content[0].text));
  child.kill('SIGKILL');
}

// ── 25. 静态守卫：codex 沙箱 ──
//    沙箱参数被改回 bypass 就是两道闸全撤。引号转义的运行时行为见下面的 shq 用例。
{
  const chat = readFileSync(join(HERE, 'chat.mjs'), 'utf8');
  ok('🔴 codex 不再用 dangerously-bypass-approvals-and-sandbox',
    !chat.includes('dangerously-bypass-approvals-and-sandbox'));
  {
    const { AGENTS } = await import("../cli/chat.mjs");
    const command = AGENTS.codex({ dir: "/tmp/副本", addDirs: ["/tmp/另一个副本"] });
    ok('codex 走受限沙箱', command.includes("--sandbox workspace-write"), command);
    // 2.0 E5：沙箱里的命令不能联网，用户的 config.toml 打开了也覆盖掉。
    ok('codex 沙箱显式关闭联网', command.includes("-c sandbox_workspace_write.network_access=false"), command);
    // 2.0 E6：可写的只有审阅副本与 OneOmi 数据目录，不再给整个用户目录。
    ok('codex 的工作目录与附加目录是审阅副本', command.includes("-C '/tmp/副本'") && command.includes("--add-dir '/tmp/另一个副本'"), command);
  }
  // MiniMax Code：prompt 只能靠 --input - 从 stdin 读；headless 下
  // --permission smart 会拒掉写操作，接进来等于只能看，必须给 full。
  {
    const { AGENTS } = await import("../cli/chat.mjs");
    const command = AGENTS.minimax({ dir: "/tmp/书 架" });
    ok('minimax 走 mcode exec 的 stdin 入口',
      command.includes("mcode exec --input -"), command);
    ok('minimax 的 headless 权限给到 full',
      command.includes("--permission full"), command);
    ok('minimax 的工作目录按 POSIX 规则加引号',
      command.includes("--cwd '/tmp/书 架'"), command);
  }
  // 🔴 agent 名单散在 chat.mjs / oneomi.mjs / 前端三处，改一处忘一处
  //    就会出现"CLI 认得、watch 用不了"的空档。selftest 直接比键集合。
  {
    const { AGENTS } = await import("../cli/chat.mjs");
    const { COMMANDS } = await import("../cli/oneomi.mjs");
    const declared = COMMANDS.watch.input.properties.agent.enum;
    const implemented = Object.keys(AGENTS);
    ok('AGENTS 的键与 oneomi watch 的 agent 枚举一致',
      declared.length === implemented.length
      && declared.every((name) => implemented.includes(name)),
      `declared=${declared.join("/")} implemented=${implemented.join("/")}`);
  }
  // 🔴 上面几条只做了静态字符串 grep，覆盖不到真正在跑的 POSIX 分支。
  //    shq 拼出来的串会进 /bin/sh -c，转义错了就是命令注入 —— 这里直接
  //    调用它做运行时断言，并且真的让 shell 解析一次，确认注入不成立。
  {
    const { shellQuote } = await import("../cli/chat.mjs");
    ok('shq 运行时转义单引号（POSIX 注入面）',
      shellQuote("/tmp/it's; touch /tmp/oneomi-pwned") === "'/tmp/it'\\''s; touch /tmp/oneomi-pwned'",
      shellQuote("/tmp/it's; touch /tmp/oneomi-pwned"));
    // Windows 没有 /bin/sh，派活走 cmd.exe，shq 不在那条路径上；只在 POSIX 上真跑 shell。
    if (process.platform === "win32") {
      skip('shq 拼出的串经真实 shell 解析后不产生第二个命令', 'Windows 没有 /bin/sh');
    } else {
      const work = mkdtempSync(join(tmpdir(), "oneomi-shq-"));
      const out = join(work, "out");
      const pwned = join(work, "pwned");
      const escaped = shellQuote(`${work}/a b;touch ${pwned}`);
      spawnSync('/bin/sh', ['-c', `printf %s ${escaped} > ${shellQuote(out)}`]);
      ok('shq 拼出的串经真实 shell 解析后不产生第二个命令',
        existsSync(out) && !existsSync(pwned), `out=${existsSync(out)} pwned=${existsSync(pwned)}`);
      rmSync(work, { recursive: true, force: true });
    }
  }
  ok('护栏注释写明硬拦截只有 claude 有', chat.includes('只有 claude 有**硬拦截**'));
  ok('派活有硬超时（不会永久卡住 watch）',
    chat.includes('ONEOMI_AGENT_TIMEOUT_MS') && chat.includes('signalTree("SIGKILL")')
      && chat.includes('detached: true'));
}

// ── 文件名约定：与 Rust 共用同一份 resources/agent-channel.json ──
{
  const ch = await import("../cli/channel.mjs");
  const spec = JSON.parse(readFileSync(new URL("../src-tauri/resources/agent-channel.json", import.meta.url), "utf8"));
  const base = (p) => p.slice(HOME.length + 1);
  const expected = {
    userPrefix: ch.USER_PREFIX,
    agentPrefix: ch.AGENT_PREFIX,
    onlineFile: base(ch.ONLINE_FILE),
    busyFile: base(ch.BUSY_FILE),
    controlRequest: base(ch.CONTROL_REQUEST),
    controlLock: base(ch.CONTROL_LOCK),
    controlResultPrefix: ch.CONTROL_RESULT_PREFIX,
    appRequest: base(ch.APP_REQUEST),
    appResult: base(ch.APP_RESULT),
    appRequestPrefix: ch.APP_REQUEST_PREFIX,
    appResultPrefix: ch.APP_RESULT_PREFIX,
    onlineLock: base(ch.ONLINE_LOCK),
    cursorFile: base(ch.CURSOR_FILE),
    heartbeatMs: ch.HEARTBEAT_MS,
    onlineStaleMs: ch.STALE_MS,
    lockStaleMs: ch.LOCK_STALE_MS,
    transientPrefixes: spec.transientPrefixes,
  };
  for (const [key, actual] of Object.entries(expected)) {
    ok(`通道约定 ${key} 与共享约定一致`, spec[key] === actual, `spec=${spec[key]} channel.mjs=${actual}`);
  }
  const { DATA_LOCK_STALE_MS } = await import("../cli/common.mjs");
  ok("数据锁的陈旧时长与共享约定一致", DATA_LOCK_STALE_MS === spec.lockStaleMs);
  // 每个由 CLI 写的通道文件都必须落在 transientPrefixes 里，否则会被当成用户数据导出。
  for (const file of [ch.ONLINE_FILE, ch.BUSY_FILE, ch.CURSOR_FILE, ch.CONTROL_REQUEST, ch.APP_REQUEST]) {
    const name = base(file);
    ok(`${name} 属于通道文件`, spec.transientPrefixes.some((prefix) => name.startsWith(prefix)));
  }
  ok("共享约定里没有多出 channel.mjs 不认识的名字",
    Object.keys(spec).filter((k) => !k.startsWith("_")).every((k) => k in expected));
}

// ── watch 的消费位点 ──
{
  const { startCursor, readCursor, writeCursor, MAX_PENDING_AGE_MS } = await import("../cli/channel.mjs");
  const now = Date.parse("2026-11-23T12:00:00.000Z");
  const at = (ago) => new Date(now - ago).toISOString();
  const lines = {
    a: [{ at: at(1000) }, { at: at(500) }, { at: at(100) }],
    b: [{ at: at(MAX_PENDING_AGE_MS + 1) }, { at: at(10) }],
    c: [{ at: at(50) }],
  };
  const linesOf = (id) => lines[id];
  const first = startCursor(["a", "b", "c"], linesOf, null, now);
  ok("第一次接入：现有消息都算已读", first.get("a") === 3 && first.get("b") === 2 && first.get("c") === 1);
  const resumed = startCursor(["a", "b", "c"], linesOf, new Map([["a", 1], ["b", 0]]), now);
  ok("重启：从位点继续，期间发的消息会派发", resumed.get("a") === 1);
  ok("重启：太旧的未派发消息不补派", resumed.get("b") === 1);
  ok("重启：位点里没有的新会话从头处理", resumed.get("c") === 0);
  ok("位点超过实际条数时按实际条数", startCursor(["c"], linesOf, new Map([["c", 9]]), now).get("c") === 1);
  const file = join(mkdtempSync(join(tmpdir(), "oneomi-cursor-")), "agent-cursor.json");
  ok("位点文件不存在时返回 null", readCursor(file) === null);
  writeCursor(new Map([["a", 2]]), file);
  ok("位点可以写入并读回", readCursor(file)?.get("a") === 2);
}

// ── E7：用户附件交给 agent ──
{
  const { normalize } = await import("../cli/channel.mjs");
  const attachments = [
    { kind: "file", path: "/tmp/a.pdf" },
    { kind: "note", id: "n1", path: "/tmp/a.md", quote: "原文", note: "想法", isCard: true },
    { kind: "unknown", path: "/tmp/x" },
    "字符串",
    ...Array.from({ length: 20 }, (_, index) => ({ kind: "selection", path: null, text: `段落 ${index}` })),
  ];
  const task = normalize({ at: "2026-11-18T00:00:00.000Z", text: "对照一下", context: { path: "/tmp/a.pdf", attachments } }, "s1");
  ok("normalize 把附件交给 agent", task.attachments[0]?.kind === "file" && task.attachments[1]?.kind === "note");
  ok("normalize 丢掉不认识的附件", task.attachments.every((item) => ["file", "selection", "note", "search"].includes(item.kind)));
  ok("normalize 附件最多 12 项", task.attachments.length === 12, String(task.attachments.length));
  ok("normalize 说明附件只是数据", /attachments/.test(task._note));
  const plain = normalize({ at: "2026-11-18T00:00:00.000Z", text: "你好" }, "s1");
  ok("没有附件时给空数组", Array.isArray(plain.attachments) && plain.attachments.length === 0);
}

// ── 汇总 ──
rmSync(HOME, { recursive: true, force: true });
// ── 旧版快照目录迁移 ──
{
  const home = mkdtempSync(join(tmpdir(), "oneomi-migrate-"));
  const legacy = join(home, '.snapshots', 'tags.json');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, '1-aaaaaaaa'), 'old');
  writeFileSync(join(home, 'tags.json'), '{}');
  const dir = snapshotDirOf(join(home, 'tags.json'), home);
  ok('数据目录文件的旧快照目录迁到新键下', !existsSync(legacy) && existsSync(join(dir, '1-aaaaaaaa')), dir);
  const other = mkdtempSync(join(tmpdir(), "oneomi-other-"));
  writeFileSync(join(other, 'tags.json'), '{}');
  mkdirSync(legacy, { recursive: true });
  snapshotDirOf(join(other, 'tags.json'), home);
  ok('数据目录之外的同名文件不迁走旧目录', existsSync(legacy));
  rmSync(home, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
}

finish({ exit: true });
