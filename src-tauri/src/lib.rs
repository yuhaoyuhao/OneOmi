// OneOmi —— 本地文件阅读器与 Agent 工作台。
//
// 🔴 完全免费：没有付费墙、没有 license 校验、没有账号、没有遥测。
//    全部能力对所有用户无条件开放。这是本项目的硬性约束，不是默认值。

pub mod agent;
pub mod agent_host;
pub mod agent_task;
pub mod cad;
pub mod capture;
pub mod htmlinline;
pub mod menu;
pub mod versions;
pub mod commands;
pub mod file_reader;
pub mod office;
pub mod epub;
pub mod tabular;
mod docs;
pub mod media;
pub mod paths;
mod proc;
pub mod store;
pub mod session_trash;
pub mod codex_runner;
pub mod model;
pub mod migrate;
pub mod data_backup;
pub mod updater;
pub mod reading_ai;
pub mod knowledge_ai;
pub mod library_qa;
pub mod mindmap;
pub mod studio;
pub mod translate;
pub mod pdf_ocr;
pub mod knowledge;
pub mod embedding;
pub mod onboarding;

pub use paths::data_dir;

/// 通道文件名常量 —— CLI 侧（cli/channel.mjs）与这里必须一致。
/// 改任何一边都要同步改另一边，否则 agent 会静默地找不到通道。
pub use agent::{
    APP_REQUEST, APP_RESULT, BUSY_FILE, CONTROL_LOCK, CONTROL_REQUEST, ONLINE_FILE,
    TAGS_FILE,
};

/// 进程级单实例锁。返回的文件句柄必须活到 `main` 结束。
///
/// `File::try_lock` 在 Unix 上是 `flock(LOCK_EX | LOCK_NB)`，在 Windows 上是
/// `LockFileEx`。另一个实例持有锁时返回 `Ok(None)`。
pub fn acquire_instance_lock() -> std::io::Result<Option<std::fs::File>> {
    let dir = data_dir().map_err(std::io::Error::other)?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("oneomi-instance.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => Err(error),
    }
}

fn control_lock_owner_alive(lock_dir: &std::path::Path) -> bool {
    let owner = std::fs::read_to_string(lock_dir.join("owner.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let Some(pid) = owner
        .as_ref()
        .and_then(|value| value.get("pid"))
        .and_then(|value| value.as_i64())
    else {
        return false;
    };
    if pid <= 0 || pid > i32::MAX as i64 {
        return false;
    }
    proc::pid_alive(pid as u32)
}

/// 对外暴露数据目录给 main.rs 清理陈旧锁用。
///
/// 🔴 只回收确认无主的锁：CLI 正在处理请求时启动/重启 App，
///    不能把活锁和待处理请求一起删掉。
pub fn cleanup_stale_locks() -> std::io::Result<()> {
    let dir = data_dir().map_err(std::io::Error::other)?;
    let lock_dir = dir.join(agent::CONTROL_LOCK);
    if control_lock_owner_alive(&lock_dir) {
        return Ok(());
    }
    if !lock_dir.join("owner.json").is_file() {
        if let Ok(metadata) = std::fs::metadata(&lock_dir) {
            if metadata
                .modified()
                .ok()
                .and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age < std::time::Duration::from_secs(10))
            {
                return Ok(());
            }
        }
    }
    let _ = std::fs::remove_dir_all(&lock_dir);
    std::fs::write(dir.join(agent::CONTROL_REQUEST), "{}")
}

#[cfg(test)]
mod registry_tests {
    /// 每个 `#[tauri::command]` 都必须出现在 main.rs 的 generate_handler 里。
    ///
    /// 🔴 漏注册不会编译报错、也没有任何运行时症状提示 —— 前端 invoke
    ///    只会在那一刻报 "command not found"，功能静默失灵（PPTX 字体包
    ///    的空 catch 还会把错误一起吞掉）。这里把「定义了」和「注册了」
    ///    两件事绑在一张表上，新增命令忘了登记就会红。
    /// src 下所有 .rs 文件，**含子目录**（`knowledge/`）。
    /// 🔴 以前两条守卫测试用非递归的 read_dir：在 `src/knowledge/*.rs` 里新加的命令
    ///    没注册、或在主线程跑，测试都不会报错。
    fn rust_sources(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(dir).expect("读 src 目录失败") {
            let path = entry.expect("目录项读取失败").path();
            if path.is_dir() {
                out.extend(rust_sources(&path));
            } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                out.push(path);
            }
        }
        out.sort();
        out
    }

    #[test]
    fn source_scan_reaches_submodules() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        assert!(
            rust_sources(&src).iter().any(|path| path.ends_with("knowledge/question.rs")),
            "守卫测试的源码扫描没有进入 src/knowledge/"
        );
    }

    #[test]
    fn every_command_is_registered() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let main = std::fs::read_to_string(src.join("main.rs")).expect("读 main.rs 失败");

        // 逐行扫到 `])` 收尾，不能用 `find(']')` —— 表里（以及表上的注释里）
        // 随时可能出现方括号。
        let mut in_handler = false;
        let mut registered: std::collections::HashSet<String> = Default::default();
        for line in main.lines() {
            let t = line.trim();
            if t.contains("generate_handler![") {
                in_handler = true;
                continue;
            }
            if !in_handler {
                continue;
            }
            if t.starts_with(']') {
                break;
            }
            // 注释行不是注册项
            if t.starts_with("//") || t.is_empty() {
                continue;
            }
            if let Some(name) = t.trim_end_matches(',').rsplit("::").next() {
                registered.insert(name.to_string());
            }
        }
        assert!(
            registered.len() >= 70,
            "只认出 {} 个已注册命令，扫描规则可能失效了",
            registered.len()
        );

        let mut declared: Vec<(String, String)> = Vec::new();
        for path in rust_sources(&src) {
            let file = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string();
            if file == "main" {
                continue;
            }
            let body = std::fs::read_to_string(&path).expect("读 .rs 失败");
            let mut armed = false;
            for line in body.lines() {
                let t = line.trim();
                if t == "#[tauri::command]" || t.starts_with("#[tauri::command(") {
                    armed = true;
                    continue;
                }
                if !armed {
                    continue;
                }
                // 属性与 fn 之间允许有文档注释与空行
                if t.starts_with("fn ") || t.starts_with("pub fn ") || t.starts_with("pub async fn ")
                {
                    let name = t
                        .split("fn ")
                        .nth(1)
                        .map(|r| r.split(|c: char| !(c.is_alphanumeric() || c == '_')).next())
                        .unwrap_or_default()
                        .unwrap_or_default()
                        .to_string();
                    declared.push((format!("{file}::{name}"), name));
                    armed = false;
                } else if t.starts_with('[') && !t.starts_with("#[") {
                    armed = false;
                }
            }
        }

        let missing: Vec<&String> = declared
            .iter()
            .filter(|(_, name)| !registered.contains(name))
            .map(|(at, _)| at)
            .collect();
        assert!(
            missing.is_empty(),
            "定义了 command 宏却没进 generate_handler：{missing:?}"
        );
    }

    /// 🔴 Tauri 把「非 async 的 fn + 不带参数的 command 宏」放在**主线程**执行。
    ///    在那里做磁盘读写或等子进程，界面就跟着卡住：复制一个大文件、等一把
    ///    文件锁，窗口都会失去响应。这类命令必须写成 `#[tauri::command(async)]`
    ///    或 `async fn`。只有下面这几个可以留在主线程：纯计算，或者必须在
    ///    主线程调用的菜单与窗口操作，再加上要保持写入顺序的调试日志。
    #[test]
    fn only_listed_commands_run_on_the_main_thread() {
        const MAIN_THREAD_COMMANDS: &[&str] = &[
            "cad_quality_presets",
            "cad_supported",
            "close_file_reader",
            "set_theme",
            "update_menu",
            "write_debug_log",
        ];
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut on_main_thread: Vec<String> = Vec::new();
        for path in rust_sources(&src) {
            let body = std::fs::read_to_string(&path).expect("读 .rs 失败");
            let mut plain_attribute = false;
            for line in body.lines() {
                let t = line.trim();
                if t == "#[tauri::command]" {
                    plain_attribute = true;
                } else if t.starts_with("#[tauri::command(") {
                    plain_attribute = false;
                } else if plain_attribute && (t.starts_with("pub fn ") || t.starts_with("fn ")) {
                    let name = t.split("fn ").nth(1).unwrap_or_default();
                    let name: String = name.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                    on_main_thread.push(name);
                    plain_attribute = false;
                } else if t.starts_with("pub async fn ") || t.starts_with("async fn ") {
                    plain_attribute = false;
                }
            }
        }
        on_main_thread.sort();
        assert_eq!(
            on_main_thread, MAIN_THREAD_COMMANDS,
            "有命令会在主线程执行却不在名单里：做磁盘读写的命令请改用 #[tauri::command(async)]"
        );
    }
}

#[cfg(test)]
mod architecture_tests;
