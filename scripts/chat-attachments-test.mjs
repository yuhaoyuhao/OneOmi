// Agent 对话的上下文附件（2.0 E7）：校验、去重、上限、拖放数据与队列。
//
// 只测 src/lib/chatAttachments.ts 的规则；挂载后的界面行为在 chat-test.mjs。

import { createChecks, loadTs } from "./lib/harness.mjs";

const lib = loadTs("src/lib/chatAttachments.ts", {}, { resolve: () => ({}) });
const { ok, finish } = createChecks();

console.log("\n对话附件规则\n");

// 校验
ok("文件附件保留路径并去掉首尾空白", JSON.stringify(lib.sanitizeAttachment({ kind: "file", path: "  /a/b.pdf " })) === JSON.stringify({ kind: "file", path: "/a/b.pdf" }));
ok("空路径的文件附件被拒绝", lib.sanitizeAttachment({ kind: "file", path: "  " }) === null);
ok("带 NUL 的路径被拒绝", lib.sanitizeAttachment({ kind: "file", path: "/a\0b" }) === null);
ok("不认识的类别被拒绝", lib.sanitizeAttachment({ kind: "shell", command: "rm -rf /" }) === null);
ok("数组和 null 被拒绝", lib.sanitizeAttachment([]) === null && lib.sanitizeAttachment(null) === null);
const long = lib.sanitizeAttachment({ kind: "selection", path: null, text: "字".repeat(lib.MAX_ATTACHMENT_TEXT + 500) });
ok("选中文字截断到上限", long?.text.length === lib.MAX_ATTACHMENT_TEXT, String(long?.text.length));
ok("空白选中文字被拒绝", lib.sanitizeAttachment({ kind: "selection", path: "/a.md", text: " \n " }) === null);
ok("没有原文也没有想法的笔记被拒绝", lib.sanitizeAttachment({ kind: "note", id: "n", path: "/a.md", quote: " ", note: "" }) === null);
ok("笔记的 isCard 只认 true", lib.sanitizeAttachment({ kind: "note", id: "n", path: "/a.md", quote: "q", note: "", isCard: "yes" })?.isCard === false);
const search = lib.sanitizeAttachment({ kind: "search", path: "/a.pdf", text: "命中", section: " ", page: 2.5 });
ok("搜索结果的空章节和非整数页码记为 null", search?.section === null && search?.page === null);

// 来源转换
const fromNote = lib.attachmentFromAnnotation({ id: "a1", path: "/a.md", quote: "原文", note: "想法", isCard: true });
ok("标注转为笔记附件", fromNote?.kind === "note" && fromNote.id === "a1" && fromNote.isCard === true);
const fromBody = lib.attachmentFromBodyResult({ path: "/b.pdf", quote: "", text: "正文片段", section: "第二章", page: 3 });
ok("正文结果没有引文时用正文片段", fromBody?.kind === "search" && fromBody.text === "正文片段" && fromBody.page === 3 && fromBody.section === "第二章");

// 去重与上限
const file = { kind: "file", path: "/a.pdf" };
let list = lib.addAttachment([], file).list;
const again = lib.addAttachment(list, { kind: "file", path: "/a.pdf" });
ok("同一文件不重复加入，也不报错", again.list.length === 1 && again.error === null);
for (let index = 0; list.length < lib.MAX_ATTACHMENTS; index += 1) list = lib.addAttachment(list, { kind: "selection", path: null, text: `段落 ${index}` }).list;
const over = lib.addAttachment(list, { kind: "file", path: "/z.pdf" });
ok("超过上限时不加入并给出原因", over.list.length === lib.MAX_ATTACHMENTS && /最多附带/.test(over.error ?? ""));
ok("addAttachment 不改原数组", list.length === lib.MAX_ATTACHMENTS);

// 显示
ok("文件附件显示文件名", lib.describeAttachment({ kind: "file", path: "C:\\docs\\报告.pdf" }).text === "报告.pdf");
ok("卡片与标注分开显示", lib.describeAttachment(fromNote).label === "卡片" && lib.describeAttachment({ ...fromNote, isCard: false }).label === "标注");
ok("搜索结果显示文件名和页码", lib.describeAttachment(fromBody).text.startsWith("b.pdf · 第 3 页"));

// 拖放数据
const transfer = (data) => ({ getData: (type) => data[type] ?? "" });
const written = {};
const fakeTransfer = { effectAllowed: "", setData: (type, value) => { written[type] = value; } };
lib.writeAttachmentDrag(fakeTransfer, fromNote);
ok("拖动时写入附件类型和纯文本", fakeTransfer.effectAllowed === "copy" && JSON.parse(written[lib.ATTACHMENT_MIME]).id === "a1" && written["text/plain"] === "想法");
ok("附件类型优先于纯文本", lib.readAttachmentDrag(transfer(written), "/cur.md")?.kind === "note");
ok("附件 JSON 损坏时返回 null", lib.readAttachmentDrag(transfer({ [lib.ATTACHMENT_MIME]: "{", "text/plain": "x" }), null) === null);
ok("侧栏路径成为文件附件", lib.readAttachmentDrag(transfer({ "text/oneomi-path": "/s.md", "text/plain": "/s.md" }), null)?.kind === "file");
const plain = lib.readAttachmentDrag(transfer({ "text/plain": "一段话" }), "/cur.md");
ok("纯文本成为当前文件的选中文字", plain?.kind === "selection" && plain.path === "/cur.md" && plain.text === "一段话");
ok("什么都没有时返回 null", lib.readAttachmentDrag(transfer({}), null) === null);
ok("dragover 只按类型判断", lib.dragMayHaveAttachment(["Files"]) === false && lib.dragMayHaveAttachment(["text/plain"]) === true);

// 队列
lib.queueChatAttachment(file);
const received = [];
const stop = lib.subscribeChatAttachments((item) => received.push(item));
ok("面板挂载前排队的附件在订阅时交付", received.length === 1 && received[0] === file);
lib.queueChatAttachment(fromNote);
ok("订阅后直接交付", received.length === 2);
stop();
const late = [];
lib.queueChatAttachment(fromBody);
const stopLate = lib.subscribeChatAttachments((item) => late.push(item));
ok("退订后排队，下一个订阅者收到且只收到一次", late.length === 1 && received.length === 2);
stopLate();

finish({ exit: true });
