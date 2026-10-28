# Bug 检查报告

对 OneOmi 全面排查后修复的问题清单。每一项都对应一次真实的行为验证，
不是「代码看起来不对」的猜测。

## P0 —— 会导致用户可见的错误行为

### 1. 控制通道重复执行同一个请求

**现象**：agent 调 `oneomi open <file>`，文件被打开 2–3 次；
`fill`/`press` 这类写操作会被重复执行。

**根因**：`take_control_request` 只读不清空。前端每 700ms 轮询一次，
同一个请求在处理完成前会被反复取出。`take_app_request` 同样问题 ——
`convert` 会重复执行并重复写盘。

**修法**：认领即清空。读出请求后立刻把请求文件写成 `{}` 再返回。
这样即便前端处理中途崩溃，请求也不会被无限重放 —— agent 有 15s 超时，
会明确报「超时」而不是静默重试。

### 2. 前端 tick 并发消费

**现象**：两个 tick 在同一毫秒都读到「空闲」，同时消费同一个请求。

**根因**：`busyRef.current = busy` 依赖 `setState` 生效，而 `setState`
是异步的 —— 写入到下一次读之间存在窗口。

**修法**：换成同步的 `let running = false`，并在 `finally` 里放锁
（原来放在 try 尾部，一次异常就会让通道永久卡死）。

### 3. HTML 预览沙箱逃逸

**现象**：打开一个陌生人发来的 HTML，它可以读到 OneOmi 侧边栏里的
全部文件路径，还能调用 App 去执行动作。

**根因**：`sandbox="allow-same-origin allow-scripts"` 是公认的沙箱逃逸
组合 —— 既能跑脚本又能访问父页面 origin，于是可以直接调
`parent.__oneomiOpen('/任意路径')`。

**修法**：
1. 去掉 `allow-same-origin`（blob URL 本身就是独立 origin，脚本仍可运行）
2. 页面内 `<a>` 强制 `target=_blank` + `rel="noopener noreferrer"`
3. 纵深防御：`window` 上的三个钩子加随机令牌校验

### 3b. App 删 CLI 的锁，导致通道从第 2 次请求起永久无响应

**现象**：`oneomi ui snapshot` 第 1 次正常，第 2 次起全部超时；
而 Rust 日志显示请求**确实被消费了**（`consumed=true`）—— 所以查 Rust 会一头雾水。

**根因**：`reply_control` 里调了 `release_control_lock()`。但
`agent-control.lock` 的所有权在 **CLI（agent 侧）**：CLI 持有锁 → App 回完结果把锁删了
→ 在 CLI 还没走完流程的窗口里，另一个 agent 已经能 `mkdir` 成功进入通道
→ 两条请求交错，回执与请求 id 对不上。

**为什么难查**：Rust 侧的日志看起来完全正常（消费了、回了），问题出在
「谁该管这把锁」这个语义上，不是逻辑 bug。

**修法**：App 不碰锁，并删掉 `release_control_lock` 这个函数本身 ——
留着就等着下一个人用。加注释写清为什么不提供这个能力。

### 3c. 令牌随侧边栏变化而重新生成

**现象**：`ui snapshot` 完全正常，但 `see` / `goto` 全部超时 ——
同一个通道，一半能用一半不能用。

**根因**：令牌在「注册 window 钩子」的 effect 里生成，而那个 effect
依赖 `openPath → sidebar/tags`。于是**每开关一次文件、每打一个标签，
令牌就换一次**；而 `agentChannel` 缓存了首次读到的值，从那之后所有内部
调用都报「令牌不匹配」。

**修法**：令牌复用 `window.__oneomiToken` 上已有的值，只在完全不存在时才生成。

### 3d. `atomic_write` 的临时文件在同一进程内撞名

临时文件名只含 pid，同一进程连续写不同目标时：第二次的 `write` 抢走
第一次的临时文件，随后的 `rename` 拿到的是对方的数据。加纳秒时间戳。

### 3e. 令牌读取时机（同一个 bug 的另一面）

`useRef` 的初始值在令牌挂上之前是 `undefined`，之后一直读到 `undefined`。
改成惰性读取。

## P1 —— 稳定性与 数据安全

### 4. 菜单项类型不匹配导致 panic

`as_menuitem().unwrap()` —— 菜单结构变动时整个 App 会崩，用户看到的是
「点了一下菜单应用就没了」。降级为跳过。

### 5. 快照写入的三个问题

| 问题 | 后果 | 修法 |
|---|---|---|
| 时间戳用秒 | 同一秒内两次写生成同名快照，后者覆盖前者，用户历史版本凭空消失 | 改毫秒 + 递增后缀 |
| 非原子写 | `prune_global` 可能在写到一半时读到，留下**半截快照**，历史版本损坏后永远回不去 | 走 `atomic_write` |
| 读-存-写无锁 | 两个并发写互相覆盖快照 | `write_with_snapshot` 走写锁 |

### 6. 符号链接环导致遍历卡死

`Path::is_dir()` 跟随符号链接，`a/link → 祖先` 这种环会让显式栈无限增长。

这不是造出来的边界 —— **Dropbox / OneDrive 的同步目录里「最新」指向
父目录是常态**，iCloud 的「桌面」链接也是。用户挂个文件夹就可能带着环。

修法：canonical 化后去重 + 用 `file_type()` 不跟随链接判断目录。

（有对应的 Rust 单元测试：不修的话这个测试会跑不完）

### 7. tag 退出码误导

`warnings` 非空就 `exit 1` 且 `ok:false` —— 而标签超上限只是**建议**。
agent 看到失败会重试，于是同一个 plan 被应用两遍、标签重复添加。

## P2 —— 内存与性能

| 问题 | 后果 | 修法 |
|---|---|---|
| AudioViewer 的 Blob URL 未 revoke | 连听 10 首歌 = 10 份音频常驻内存 | cleanup 里 revoke |
| PDF 文字层未 cleanup | 快速翻页在内存里堆几十份整页 span，几百页 PDF 吃掉几百 MB | 换页/卸载时 cleanup |
| 聊天消息无上限 | 会话无限增长，面板每秒全量重读 + 重渲染 | 内存里只留最近 500 条（文件里不丢） |
| 临时目录手动清理 | 提前返回的分支漏掉，`/tmp` 堆垃圾 | RAII 守卫，名字带随机后缀防 pid 复用撞名 |
| CLI 未捕获异常 | Node 堆栈打进 stdout，agent 的 JSON.parse 直接失败 | 全局 `uncaughtException` 兜底 |

## 测试

```
npm test        → 77（CLI 协议）+ 33（Markdown）+ 42（回归）= 152 项
npm run test:rust → 3 项 Rust 单元测试
```

回归测试（`scripts/regression-test.mjs`）逐条对应上面每个修复 ——
这些 bug 的共同点是「代码读起来完全正常」，只有行为断言能钉住。

## 已知但未改的设计取舍

**PDF 不预取全文**：几百页的 PDF 只渲染当前页。预取会让打开变慢，
而 agent 一次只看一页。要跨页搜索得自己逐页翻。

**三维模型不做 Draco/KTX2**：那需要额外解码器，包体涨几百 KB。
当前只解非压缩的顶点数据 —— 对「看一眼形状」够用，精密渲染会失真。

**云同步不做**：跨设备同步意味着要处理冲突、要存服务器，
与「完全离线、无账号、无遥测」的硬性约束冲突。