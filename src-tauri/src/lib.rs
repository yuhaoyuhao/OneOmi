// OneOmi —— 本地文件阅读器与 Agent 工作台。
//
// 🔴 完全免费：没有付费墙、没有 license 校验、没有账号、没有遥测。
//    全部能力对所有用户无条件开放。这是本项目的硬性约束，不是默认值。

pub mod agent;
pub mod cad;
pub mod capture;
pub mod fonts;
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
pub mod store;
pub mod codex_runner;
pub mod reading_ai;
pub mod knowledge_ai;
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

/// 对外暴露数据目录给 main.rs 清理陈旧锁用。
///
/// 🔴 启动时清理是必须的：agent 会因为 `agent-control.lock` 残留而
///    一直报"控制通道忙"，那是最难查的一类问题 —— 用户看到的是
///    "工具不工作"，但真正的原因是上一次崩溃留下了锁。
pub fn cleanup_stale_locks() -> std::io::Result<()> {
    let dir = data_dir().map_err(std::io::Error::other)?;
    let _ = std::fs::remove_dir_all(dir.join(agent::CONTROL_LOCK));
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
        for entry in std::fs::read_dir(&src).expect("读 src 目录失败") {
            let path = entry.expect("目录项读取失败").path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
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
}
