//! 外部子进程的共用机制：进程组、有界读取、带超时的等待、请求登记表。
//!
//! Codex、LibreOffice、OCR、embedding、截图、sips、CAD worker 都要启动子进程。
//! 以前每个模块各写一份「建进程组、读管道、等超时、杀干净」，修一个竞态要改
//! 好几处，也确实出现过只修了其中一份的情况。这里只放与具体子进程无关的部分；
//! 各模块的取消状态、输出解析、缓存仍留在各自文件里。

use parking_lot::Mutex;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const WAIT_POLL: Duration = Duration::from_millis(20);
const MAX_REQUEST_ID_CHARS: usize = 128;

/// 可取消后台请求共用的 requestId 校验。
///
/// requestId 是进程内登记表的键，也是异步命令之间的关联标识。把边界放在
/// 进程基础设施里，避免每个 worker 各自复制一份长度和字符集规则。
pub(crate) fn validate_request_id(request_id: &str) -> Result<(), String> {
    if request_id.is_empty() || request_id.chars().count() > MAX_REQUEST_ID_CHARS {
        return Err("requestId 长度必须在 1..=128 个字符之间".into());
    }
    if !request_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err("requestId 只能含字母、数字、点、下划线与连字符".into());
    }
    Ok(())
}

/// 让子进程成为自己进程组的组长。
///
/// 很多 CLI 会再 spawn 孙进程（Node launcher、解码器）。只杀 `Child` 会让
/// 孙进程继续跑，还一直占着 stdout 管道；有了独立进程组才能整组终止。
///
/// Windows 没有进程组：这里只让子进程不弹控制台窗口，整组终止靠
/// `spawn_in_group` 登记的 Job Object。
pub(crate) fn own_process_group(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：GUI 应用启动 codex.cmd、soffice.com 这类控制台程序时不弹黑窗。
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(any(unix, windows)))]
    let _ = command;
}

/// 启动子进程，使它连同以后派生的进程都能被 `kill_group` 整组终止。
///
/// 调用方等到子进程正常退出后，必须调用 `kill_group` 或 `release_group`，
/// 否则 Windows 上登记的 Job 句柄不会释放。
pub(crate) fn spawn_in_group(command: &mut Command) -> std::io::Result<Child> {
    own_process_group(command);
    let child = command.spawn()?;
    #[cfg(windows)]
    job::assign(&child);
    Ok(child)
}

/// 子进程已正常退出、不需要再终止它的进程组时，释放登记的资源。
/// 只有 Windows 有要释放的 Job 句柄。
pub(crate) fn release_group(pid: u32) {
    #[cfg(windows)]
    job::release(pid);
    #[cfg(not(windows))]
    let _ = pid;
}

/// 进程是否仍在运行。没有权限查询的进程按存活处理。
pub(crate) fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
        if pid <= 0 {
            return false;
        }
        // SAFETY: kill(pid, 0) 只探测进程是否存在，不发送信号。
        if unsafe { libc::kill(pid, 0) } == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        job::pid_alive(pid)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

/// Windows 上的进程树：每个 `spawn_in_group` 启动的子进程放进一个 Job，
/// `kill_group` 终止整个 Job。
///
/// 子进程在 spawn 返回到 assign 之间派生的进程不在 Job 里。这段窗口只有
/// 几条系统调用，codex/soffice 的启动器来不及在其中派生子进程。
#[cfg(windows)]
mod job {
    use super::{Child, HashMap, Mutex};
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE};
    use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    const STILL_ACTIVE: u32 = 259;

    /// pid → Job 句柄。HANDLE 是裸指针，不是 Send，所以存成 usize。
    fn jobs() -> &'static Mutex<HashMap<u32, usize>> {
        static JOBS: OnceLock<Mutex<HashMap<u32, usize>>> = OnceLock::new();
        JOBS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// 建 Job 失败时不登记；`kill_process_group` 仍会用 `Child::kill` 终止根进程。
    pub(super) fn assign(child: &Child) {
        // SAFETY: 句柄由本函数创建；登记失败的分支立即关闭它。
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return;
            }
            if AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) == 0 {
                CloseHandle(job);
                return;
            }
            if let Some(stale) = jobs().lock().insert(child.id(), job as usize) {
                CloseHandle(stale as HANDLE);
            }
        }
    }

    pub(super) fn terminate(pid: u32) {
        let Some(job) = jobs().lock().remove(&pid) else { return };
        // SAFETY: 登记表里的句柄只在这里和 `release` 中取出并关闭一次。
        unsafe {
            TerminateJobObject(job as HANDLE, 1);
            CloseHandle(job as HANDLE);
        }
    }

    pub(super) fn release(pid: u32) {
        let Some(job) = jobs().lock().remove(&pid) else { return };
        // SAFETY: 同 `terminate`。Job 没有设置 KILL_ON_JOB_CLOSE，关闭句柄不会杀进程。
        unsafe {
            CloseHandle(job as HANDLE);
        }
    }

    pub(super) fn pid_alive(pid: u32) -> bool {
        // SAFETY: 只查询退出码，句柄在返回前关闭。
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut code = 0u32;
            let queried = GetExitCodeProcess(handle, &mut code) != 0;
            CloseHandle(handle);
            queried && code == STILL_ACTIVE
        }
    }
}

/// 向以 `pid` 为组长的进程组广播 SIGKILL。组已空时内核返回 ESRCH，忽略即可。
///
/// 只对经过 `spawn_in_group` 启动的子进程调用：那时 pid 就是它独占的 PGID，
/// 负值不会命中别的进程组。
pub(crate) fn kill_group(pid: u32) {
    #[cfg(unix)]
    {
        let pid = pid as libc::pid_t;
        if pid > 0 {
            // SAFETY: 负 pid 只向该 PGID 广播信号，不解引用任何内存。
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    job::terminate(pid);
    #[cfg(not(any(unix, windows)))]
    let _ = pid;
}

/// 终止子进程及其整个进程组。不等待退出，调用方随后自己 `wait`。
/// `Child::kill` 作为非 Unix 平台或组信号失败时对根进程的兜底。
pub(crate) fn kill_process_group(child: &mut Child) {
    kill_group(child.id());
    let _ = child.kill();
}

/// 在后台线程把一个管道读到 EOF，最多保留 `limit` 字节。
///
/// 超过上限后继续读并丢弃：停下不读会让子进程阻塞在写管道上，永远不退出。
pub(crate) fn drain_bounded<R>(mut reader: R, limit: usize) -> Receiver<Vec<u8>>
where
    R: Read + Send + 'static,
{
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::with_capacity(limit.min(8192));
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    let remaining = limit.saturating_sub(output.len());
                    output.extend_from_slice(&buffer[..count.min(remaining)]);
                }
            }
        }
        let _ = sender.send(output);
    });
    receiver
}

/// 取回 `drain_bounded` 的结果。孙进程仍占着管道时读线程不会结束，
/// 所以最多等 `timeout`，超时按空输出处理。
pub(crate) fn join_drain(drain: Option<Receiver<Vec<u8>>>, timeout: Duration) -> Vec<u8> {
    drain
        .and_then(|drain| drain.recv_timeout(timeout).ok())
        .unwrap_or_default()
}

/// 等待为什么没有拿到退出状态。
#[derive(Debug)]
pub(crate) enum WaitFailure {
    TimedOut,
    Cancelled,
    Io(std::io::Error),
}

/// 等子进程退出。超时、被取消或等待出错时终止整个进程组并回收，再返回原因。
///
/// 子进程必须经过 `spawn_in_group` 启动。正常退出时不终止进程组，
/// 调用方随后自己调用 `kill_group` 或 `release_group`。
pub(crate) fn wait_or_kill(
    child: &mut Child,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<ExitStatus, WaitFailure> {
    let deadline = Instant::now() + timeout;
    let failure = loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if cancelled() => break WaitFailure::Cancelled,
            Ok(None) if Instant::now() >= deadline => break WaitFailure::TimedOut,
            Ok(None) => thread::sleep(WAIT_POLL),
            Err(error) => break WaitFailure::Io(error),
        }
    };
    kill_process_group(child);
    let _ = child.wait();
    Err(failure)
}

/// 一次性命令的结果。
pub(crate) struct Captured {
    pub(crate) status: ExitStatus,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
}

/// `run_captured` 没有产出结果的原因。
#[derive(Debug)]
pub(crate) enum RunFailure {
    Spawn(std::io::Error),
    Wait(WaitFailure),
}

/// 运行一条短命令并收集输出：独立进程组、stdin 关闭、两个管道并发读取、带超时。
///
/// 管道必须边跑边读。等进程退出后再读的写法，在输出超过管道缓冲区时会让
/// 子进程卡在写上，直到超时。
pub(crate) fn run_captured(command: &mut Command, timeout: Duration, output_limit: usize) -> Result<Captured, RunFailure> {
    let mut child = spawn_in_group(command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()))
        .map_err(RunFailure::Spawn)?;
    let stdout = child.stdout.take().map(|pipe| drain_bounded(pipe, output_limit));
    let stderr = child.stderr.take().map(|pipe| drain_bounded(pipe, output_limit));
    let status = wait_or_kill(&mut child, timeout, || false).map_err(RunFailure::Wait)?;
    // 根进程已退出，把组里可能残留的孙进程一并收掉，读线程才能读到 EOF。
    kill_group(child.id());
    Ok(Captured {
        status,
        stdout: join_drain(stdout, PIPE_JOIN_TIMEOUT),
        stderr: join_drain(stderr, PIPE_JOIN_TIMEOUT),
    })
}

/// 可以被另一个线程取消的子进程：一个取消标记加一个放 `Child` 的槽位。
///
/// worker 线程启动并等待子进程，取消命令在别的线程到达。`Child` 放在锁里，
/// 所以取消与 worker 不会同时 `wait`；取消标记让「还没 spawn 就被取消」也能生效。
pub(crate) struct CancellableChild {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

/// `CancellableChild::spawn` 交还的管道，调用方各自决定怎么读写。
pub(crate) struct ChildPipes {
    pub(crate) stdin: Option<ChildStdin>,
    pub(crate) stdout: Option<ChildStdout>,
    pub(crate) stderr: Option<ChildStderr>,
}

pub(crate) enum SpawnFailure {
    Cancelled,
    Io(std::io::Error),
}

pub(crate) enum ChildOutcome {
    Exited(ExitStatus),
    Cancelled,
    TimedOut,
    Failed(String),
}

impl CancellableChild {
    pub(crate) fn new() -> Self {
        Self { cancelled: AtomicBool::new(false), child: Mutex::new(None) }
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// 以独立进程组启动子进程并登记进槽位。
    ///
    /// 🔴 检查取消标记、spawn、登记 `Child` 在同一把锁里完成。否则取消可能在
    ///    spawn 之后、登记之前看到空槽位而返回，随后 worker 才把子进程放进来，
    ///    这个子进程就再也没人取消。
    pub(crate) fn spawn(&self, command: &mut Command) -> Result<ChildPipes, SpawnFailure> {
        let mut slot = self.child.lock();
        if self.is_cancelled() {
            return Err(SpawnFailure::Cancelled);
        }
        let mut child = spawn_in_group(command).map_err(SpawnFailure::Io)?;
        let pipes = ChildPipes { stdin: child.stdin.take(), stdout: child.stdout.take(), stderr: child.stderr.take() };
        *slot = Some(child);
        Ok(pipes)
    }

    /// 等槽位里的子进程退出。被取消、超时或等待出错时终止整个进程组。
    pub(crate) fn wait(&self, timeout: Duration) -> ChildOutcome {
        let started = Instant::now();
        loop {
            if self.is_cancelled() {
                self.terminate();
                return ChildOutcome::Cancelled;
            }
            let poll = {
                let mut slot = self.child.lock();
                let Some(child) = slot.as_mut() else {
                    return if self.is_cancelled() {
                        ChildOutcome::Cancelled
                    } else {
                        ChildOutcome::Failed("子进程句柄丢失".into())
                    };
                };
                match child.try_wait() {
                    Ok(Some(status)) => {
                        // 🔴 正常退出也要回收进程组。根进程退出不代表它启动的
                        //    孙进程也结束了：留下的孙进程占着 stdout/stderr 管道，
                        //    读线程会一直挂着。必须紧跟在 try_wait 之后做：
                        //    此时 PGID 仍属于这个组，负 pid 只会命中本组成员。
                        let exited_pid = child.id();
                        slot.take();
                        kill_group(exited_pid);
                        Ok(Some(status))
                    }
                    Ok(None) => Ok(None),
                    Err(error) => Err(error.to_string()),
                }
            };
            match poll {
                Ok(Some(status)) => return ChildOutcome::Exited(status),
                Ok(None) => {}
                Err(error) => {
                    self.cancel();
                    return ChildOutcome::Failed(error);
                }
            }
            if started.elapsed() >= timeout {
                self.cancel();
                return ChildOutcome::TimedOut;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// 设置取消标记并终止子进程，阻塞到它被回收。
    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.terminate();
    }

    #[cfg(all(test, unix))]
    pub(crate) fn has_child(&self) -> bool {
        self.child.lock().is_some()
    }

    /// 测试直接放入一个已启动的子进程，跳过 `spawn` 的管道处理。
    #[cfg(all(test, unix))]
    pub(crate) fn adopt(&self, child: Child) {
        *self.child.lock() = Some(child);
    }

    /// 在锁内 kill 并 wait。读线程会继续把管道读到 EOF，不会卡住。
    fn terminate(&self) {
        let mut slot = self.child.lock();
        if let Some(child) = slot.as_mut() {
            kill_process_group(child);
            let _ = child.wait();
            *slot = None;
        }
    }
}

/// 进程退出后等读线程交回输出的最长时间。
pub(crate) const PIPE_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

const REQUEST_MARKER_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_REQUEST_MARKERS: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
enum MarkerKind {
    CancelledBeforeStart,
    Completed,
}

struct Marker {
    kind: MarkerKind,
    expires_at: Instant,
}

/// 以 requestId 为键的在途请求表，外加两种短期标记。
///
/// - 「启动前取消」：取消先于登记到达。随后的登记必须失败，否则用户点了取消，
///   任务却照常启动。
/// - 「已完成」：请求结束后迟到的取消不再留下「启动前取消」标记，同一个
///   requestId 可以被后续操作复用。
///
/// 🔴 锁顺序固定为 active → markers。取消在「查在途表」和「写启动前取消标记」
///    之间必须一直持有 active 锁，否则登记可以插进这个空隙：取消被记成
///    启动前取消，对已经在跑的请求却不起作用。
pub(crate) struct RequestRegistry<S> {
    active: Mutex<HashMap<String, Arc<S>>>,
    markers: Mutex<HashMap<String, Marker>>,
}

impl<S> RequestRegistry<S> {
    pub(crate) fn new() -> Self {
        Self { active: Mutex::new(HashMap::new()), markers: Mutex::new(HashMap::new()) }
    }

    /// 登记一个新请求。同名请求仍在运行，或它已在启动前被取消时返回错误。
    pub(crate) fn reserve(&self, request_id: &str, state: impl FnOnce() -> S, still_running: &str) -> Result<Arc<S>, String> {
        let mut active = self.active.lock();
        {
            let mut markers = self.markers.lock();
            prune_markers(&mut markers);
            if markers.get(request_id).is_some_and(|marker| marker.kind == MarkerKind::CancelledBeforeStart) {
                return Err("该 requestId 已在任务启动前取消".into());
            }
            // 已完成的 requestId 可以被后续操作复用。
            markers.remove(request_id);
        }
        if active.contains_key(request_id) {
            return Err(still_running.into());
        }
        let state = Arc::new(state());
        active.insert(request_id.to_owned(), Arc::clone(&state));
        Ok(state)
    }

    /// 请求结束：移出在途表并留下「已完成」标记。
    pub(crate) fn release(&self, request_id: &str) {
        self.active.lock().remove(request_id);
        let mut markers = self.markers.lock();
        prune_markers(&mut markers);
        put_marker(&mut markers, request_id, MarkerKind::Completed);
    }

    /// 取消一个请求。在途时对它的状态调用 `terminate`（在锁外执行，可以阻塞）
    /// 并返回 true；尚未登记时留下「启动前取消」标记，返回该标记是否生效。
    pub(crate) fn cancel(&self, request_id: &str, terminate: impl FnOnce(&Arc<S>)) -> bool {
        let state = {
            let active = self.active.lock();
            match active.get(request_id) {
                Some(state) => Arc::clone(state),
                None => {
                    let mut markers = self.markers.lock();
                    prune_markers(&mut markers);
                    if let Some(marker) = markers.get(request_id) {
                        return marker.kind == MarkerKind::CancelledBeforeStart;
                    }
                    put_marker(&mut markers, request_id, MarkerKind::CancelledBeforeStart);
                    return true;
                }
            }
        };
        terminate(&state);
        true
    }

    /// 当前全部在途请求的状态快照。
    pub(crate) fn active_states(&self) -> Vec<Arc<S>> {
        self.active.lock().values().cloned().collect()
    }

    #[cfg(test)]
    pub(crate) fn forget_marker(&self, request_id: &str) {
        self.markers.lock().remove(request_id);
    }
}

fn prune_markers(markers: &mut HashMap<String, Marker>) {
    let now = Instant::now();
    markers.retain(|_, marker| marker.expires_at > now);
}

/// 标记有短 TTL 和数量上限：快速连点取消或异常请求不会让表无限增长。
fn put_marker(markers: &mut HashMap<String, Marker>, request_id: &str, kind: MarkerKind) {
    if markers.len() >= MAX_REQUEST_MARKERS {
        if let Some(oldest) = markers
            .iter()
            .min_by_key(|(_, marker)| marker.expires_at)
            .map(|(id, _)| id.clone())
        {
            markers.remove(&oldest);
        }
    }
    markers.insert(request_id.to_owned(), Marker { kind, expires_at: Instant::now() + REQUEST_MARKER_TTL });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn drain_keeps_at_most_the_limit_but_reads_to_the_end() {
        let exact = join_drain(Some(drain_bounded(std::io::Cursor::new(vec![7u8; 64]), 64)), PIPE_JOIN_TIMEOUT);
        assert_eq!(exact.len(), 64);
        let over = join_drain(Some(drain_bounded(std::io::Cursor::new(vec![7u8; 100_000]), 64)), PIPE_JOIN_TIMEOUT);
        assert_eq!(over.len(), 64);
        assert!(join_drain(None, PIPE_JOIN_TIMEOUT).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn run_captured_collects_output_larger_than_a_pipe_buffer() {
        // 200KB 远超 64KB 的管道缓冲：等退出后再读的实现会在这里卡到超时。
        let result = run_captured(
            Command::new("/bin/sh").arg("-c").arg("head -c 200000 /dev/zero; echo err >&2; exit 3"),
            Duration::from_secs(10),
            1024 * 1024,
        )
        .expect("命令应正常结束");
        assert_eq!(result.status.code(), Some(3));
        assert_eq!(result.stdout.len(), 200_000);
        assert_eq!(result.stderr, b"err\n");
    }

    #[cfg(unix)]
    #[test]
    fn timeout_kills_the_whole_process_group() {
        let marker = std::env::temp_dir().join(format!("oneomi-proc-group-{}-{:?}", std::process::id(), Instant::now()));
        // 子 shell 在后台再起一个孙进程；孙进程 2 秒后写标记文件。
        // 只杀根进程的实现会让孙进程活下来并写出这个文件。
        let script = format!("(sleep 2; touch '{}') & sleep 30", marker.display());
        let started = Instant::now();
        let outcome = run_captured(Command::new("/bin/sh").arg("-c").arg(script), Duration::from_millis(300), 4096);
        assert!(matches!(outcome, Err(RunFailure::Wait(WaitFailure::TimedOut))));
        assert!(started.elapsed() < Duration::from_secs(2), "超时后应立即返回，实际 {:?}", started.elapsed());
        thread::sleep(Duration::from_millis(2500));
        assert!(!marker.exists(), "孙进程在超时后仍然存活");
    }

    #[cfg(unix)]
    #[test]
    fn wait_or_kill_reports_cancellation() {
        let mut command = Command::new("/bin/sleep");
        command.arg("30");
        own_process_group(&mut command);
        let mut child = command.spawn().unwrap();
        let cancelled = AtomicBool::new(false);
        let started = Instant::now();
        let outcome = wait_or_kill(&mut child, Duration::from_secs(30), || {
            cancelled.store(started.elapsed() > Duration::from_millis(100), Ordering::Relaxed);
            cancelled.load(Ordering::Relaxed)
        });
        assert!(matches!(outcome, Err(WaitFailure::Cancelled)));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn registry_rejects_duplicates_and_allows_reuse_after_release() {
        let registry: RequestRegistry<u32> = RequestRegistry::new();
        let first = registry.reserve("a", || 1, "仍在运行").unwrap();
        assert_eq!(*first, 1);
        assert_eq!(registry.reserve("a", || 2, "仍在运行").unwrap_err(), "仍在运行");
        assert_eq!(registry.active_states().len(), 1);
        registry.release("a");
        assert!(registry.active_states().is_empty());
        assert_eq!(*registry.reserve("a", || 3, "仍在运行").unwrap(), 3);
    }

    #[test]
    fn request_id_validation_has_one_shared_contract() {
        assert!(validate_request_id("ok-1.a_b").is_ok());
        assert!(validate_request_id(&"x".repeat(128)).is_ok());
        assert_eq!(
            validate_request_id("").unwrap_err(),
            "requestId 长度必须在 1..=128 个字符之间"
        );
        assert_eq!(
            validate_request_id(&"x".repeat(129)).unwrap_err(),
            "requestId 长度必须在 1..=128 个字符之间"
        );
        assert_eq!(
            validate_request_id("a/b").unwrap_err(),
            "requestId 只能含字母、数字、点、下划线与连字符"
        );
    }

    #[test]
    fn cancel_before_start_blocks_the_next_reserve_only() {
        let registry: RequestRegistry<u32> = RequestRegistry::new();
        assert!(registry.cancel("early", |_| panic!("尚未登记，不该调用 terminate")));
        assert!(registry.reserve("early", || 1, "仍在运行").is_err());
        // 重复取消仍然报告标记生效。
        assert!(registry.cancel("early", |_| panic!("尚未登记，不该调用 terminate")));
        registry.forget_marker("early");
        assert!(registry.reserve("early", || 1, "仍在运行").is_ok());
    }

    #[test]
    fn cancel_reaches_a_running_request_and_late_cancel_does_not_poison_the_id() {
        let registry: RequestRegistry<AtomicBool> = RequestRegistry::new();
        let state = registry.reserve("job", || AtomicBool::new(false), "仍在运行").unwrap();
        assert!(registry.cancel("job", |running| running.store(true, Ordering::Release)));
        assert!(state.load(Ordering::Acquire), "在途请求应收到 terminate");
        registry.release("job");
        // 请求已结束后才到的取消：不生效，也不得让同一个 id 之后无法再用。
        assert!(!registry.cancel("job", |_| panic!("已结束，不该调用 terminate")));
        assert!(registry.reserve("job", || AtomicBool::new(false), "仍在运行").is_ok());
    }
}
