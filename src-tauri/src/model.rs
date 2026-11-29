//! 模型接入层：阅读问答和理解检查通过这里选择模型，不直接依赖某一家。
//!
//! 支持三类来源：
//! - 本机 Codex CLI（内置，id 固定为 `codex`，沿用 `codex_runner` 的沙箱执行）；
//! - OpenAI 兼容接口（OpenAI、DeepSeek、OpenRouter，以及本机的 Ollama、LM Studio）；
//! - Anthropic Messages API。
//!
//! 约束：
//! - 配置写在 `~/.oneomi/model-settings.json`，**不含 API key**；key 存系统钥匙串
//!   （macOS Keychain、Windows 凭据管理器），前端只拿到「是否已保存」。
//! - 只有用户配置的地址会收到请求。明文 http 只允许本机回环地址，避免 key 走明文。
//! - 返回的 JSON 仍由调用方按原有规则严格校验（出处必须是提交内容的子串），
//!   换模型不放宽任何校验。

use crate::codex_runner::{self, CodexExecution, CodexSession, CodexUsage, RequestState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const SETTINGS_FILE: &str = "model-settings.json";
pub const CODEX_PROFILE_ID: &str = "codex";
const SETTINGS_VERSION: u32 = 1;
const MAX_PROFILES: usize = 20;
const HTTP_TIMEOUT: Duration = Duration::from_secs(240);
const TEST_TIMEOUT: Duration = Duration::from_secs(45);
const MAX_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const MAX_OUTPUT_TOKENS: u32 = 16_000;
const ANTHROPIC_VERSION: &str = "2026-10-21";
const ANTHROPIC_DEFAULT_BASE: &str = "https://api.anthropic.com";
/// 测试构建用内存存储代替钥匙串，所以只在非测试构建里使用。
#[cfg_attr(test, allow(dead_code))]
const KEYRING_SERVICE: &str = "OneOmi";
/// 这些 Anthropic 模型支持服务端拒答回退；只在官方地址上启用。
const ANTHROPIC_FALLBACK_MODELS: &[&str] = &[
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-5",
];

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ProfileKind {
    OpenaiCompatible,
    Anthropic,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelProfile {
    pub id: String,
    pub label: String,
    pub kind: ProfileKind,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub proxy: Option<String>,
    /// 本机 Ollama、LM Studio 不需要 key。
    pub requires_key: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assignments {
    pub reading: String,
    pub knowledge_check: String,
    /// 翻译（2.0 D1、D2、D4）。没有设置时与阅读 AI 用同一个模型；1.x 与 M0–M2 的配置文件没有这个字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSettings {
    pub version: u32,
    pub profiles: Vec<ModelProfile>,
    pub assignments: Assignments,
}

impl Default for ModelSettings {
    fn default() -> Self {
        Self {
            version: SETTINGS_VERSION,
            profiles: Vec::new(),
            assignments: Assignments {
                reading: CODEX_PROFILE_ID.into(),
                knowledge_check: CODEX_PROFILE_ID.into(),
                translation: None,
            },
        }
    }
}

/// 哪一类任务在用模型；每类任务可以指定不同的配置。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelTask {
    Reading,
    KnowledgeCheck,
    Translation,
}

/// 模型服务端返回的公开用量契约。
///
/// 这是所有模型调用方共用的响应数据，而不是知识库业务数据，因此由模型
/// 接入层拥有，避免阅读、翻译和工作室模块反向依赖 `knowledge_ai`。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Usage {
    pub input_tokens: usize,
    pub output_tokens: usize,
    pub cached_input_tokens: usize,
    pub cache_write_input_tokens: Option<usize>,
    pub reasoning_output_tokens: Option<usize>,
    pub total_tokens: usize,
}

pub(crate) fn usage_to_public(usage: &CodexUsage) -> Usage {
    Usage {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cached_input_tokens: usage.cached_input_tokens,
        cache_write_input_tokens: usage.cache_write_input_tokens,
        reasoning_output_tokens: usage.reasoning_output_tokens,
        total_tokens: usage.input_tokens.saturating_add(usage.output_tokens),
    }
}

impl ModelSettings {
    fn assigned(&self, task: ModelTask) -> &str {
        match task {
            ModelTask::Reading => &self.assignments.reading,
            ModelTask::KnowledgeCheck => &self.assignments.knowledge_check,
            ModelTask::Translation => self.assignments.translation.as_deref().unwrap_or(&self.assignments.reading),
        }
    }

    fn profile(&self, id: &str) -> Option<&ModelProfile> {
        self.profiles.iter().find(|profile| profile.id == id)
    }
}

pub fn validate_settings(settings: &ModelSettings) -> Result<(), String> {
    if settings.version != SETTINGS_VERSION {
        return Err(format!("模型配置版本必须是 {SETTINGS_VERSION}"));
    }
    if settings.profiles.len() > MAX_PROFILES {
        return Err(format!("模型配置最多 {MAX_PROFILES} 个"));
    }
    let mut seen = Vec::new();
    for profile in &settings.profiles {
        validate_profile(profile)?;
        if seen.contains(&profile.id.as_str()) {
            return Err(format!("模型配置 id 重复：{}", profile.id));
        }
        seen.push(profile.id.as_str());
    }
    for id in [&settings.assignments.reading, &settings.assignments.knowledge_check]
        .into_iter()
        .chain(settings.assignments.translation.as_ref())
    {
        if id != CODEX_PROFILE_ID && settings.profile(id).is_none() {
            return Err(format!("任务指定的模型配置不存在：{id}"));
        }
    }
    Ok(())
}

fn validate_profile(profile: &ModelProfile) -> Result<(), String> {
    let id = &profile.id;
    if id.is_empty()
        || id.len() > 40
        || id == CODEX_PROFILE_ID
        || !id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("模型配置 id 只能用小写字母、数字和连字符，1–40 个字符，且不能是 codex".into());
    }
    let label_chars = profile.label.trim().chars().count();
    if label_chars == 0 || label_chars > 60 || profile.label.chars().any(char::is_control) {
        return Err("模型配置名称必须是 1–60 个字符".into());
    }
    let model_chars = profile.model.trim().chars().count();
    if model_chars == 0 || model_chars > 200 || profile.model.chars().any(char::is_control) {
        return Err("模型名称必须是 1–200 个字符".into());
    }
    validate_base_url(&profile.base_url)?;
    if let Some(proxy) = &profile.proxy {
        if !proxy.is_empty() {
            validate_proxy(proxy)?;
        }
    }
    Ok(())
}

/// 拆出 scheme 与 host；只接受最常见的 URL 形态，不做完整解析。
fn split_url(url: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split('/').next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        stripped.split(']').next()?
    } else {
        authority.split(':').next()?
    };
    Some((scheme, host))
}

/// 只认 `localhost` 与真正的回环 IP；`127.docs.example` 这类域名不算本机。
fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
}

pub fn validate_base_url(url: &str) -> Result<(), String> {
    if url.len() > 500 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("接口地址格式无效".into());
    }
    if url.contains('?') || url.contains('#') {
        return Err("接口地址不能带查询参数或锚点".into());
    }
    let (scheme, host) = split_url(url).ok_or("接口地址格式无效，应形如 https://api.example.com/v1")?;
    match scheme {
        "https" => Ok(()),
        "http" if is_loopback_host(host) => Ok(()),
        "http" => Err("明文 http 只允许本机地址（localhost、127.0.0.1）；远程接口必须用 https".into()),
        _ => Err("接口地址必须以 https:// 开头".into()),
    }
}

fn validate_proxy(proxy: &str) -> Result<(), String> {
    if proxy.len() > 300 || proxy.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("代理地址格式无效".into());
    }
    let (scheme, _) = split_url(proxy).ok_or("代理地址格式无效，应形如 http://127.0.0.1:7890")?;
    match scheme {
        "http" | "https" | "socks5" | "socks5h" => Ok(()),
        _ => Err("代理只支持 http、https、socks5".into()),
    }
}

fn settings_path() -> Result<std::path::PathBuf, String> {
    crate::paths::data_path(SETTINGS_FILE)
}

/// 文件不存在时返回默认配置（全部任务使用 Codex）。文件损坏时报错，不静默覆盖。
pub fn load_settings() -> Result<ModelSettings, String> {
    let path = settings_path()?;
    let raw = match std::fs::read(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(ModelSettings::default()),
        Err(error) => return Err(format!("读取模型配置失败：{error}")),
    };
    let settings: ModelSettings =
        serde_json::from_slice(&raw).map_err(|_| "模型配置文件格式无效；请在设置里重新保存".to_string())?;
    validate_settings(&settings)?;
    Ok(settings)
}

/// 读配置失败时，设置面板拿到默认配置和失败原因，而不是一个错误。
fn settings_view_or_default(loaded: Result<ModelSettings, String>) -> ModelSettingsView {
    match loaded {
        Ok(settings) => settings_view(settings),
        Err(error) => {
            let mut view = settings_view(ModelSettings::default());
            view.load_error = Some(error);
            view
        }
    }
}

/// 把读不出来的配置文件另存为 `model-settings.broken-<秒>.json`。文件不存在时什么也不做。
fn preserve_broken_settings(path: &Path) -> Result<Option<PathBuf>, String> {
    let raw = match std::fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取坏的模型配置失败：{error}")),
    };
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let copy = path.with_file_name(format!("model-settings.broken-{secs}.json"));
    crate::store::atomic_write(&copy, &raw)?;
    Ok(Some(copy))
}

fn save_settings(settings: &ModelSettings) -> Result<(), String> {
    validate_settings(settings)?;
    let bytes = serde_json::to_vec_pretty(settings).map_err(|_| "序列化模型配置失败".to_string())?;
    let path = settings_path()?;
    crate::store::with_write_lock(|| crate::store::atomic_write(&path, &bytes))
}

// ---------------------------------------------------------------------------
// API key：系统钥匙串
// ---------------------------------------------------------------------------

#[cfg(not(test))]
mod secrets {
    use super::KEYRING_SERVICE;

    fn entry(profile_id: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYRING_SERVICE, &format!("model-key:{profile_id}"))
            .map_err(|_| "无法访问系统钥匙串".to_string())
    }

    pub fn get(profile_id: &str) -> Result<Option<String>, String> {
        match entry(profile_id)?.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("读取系统钥匙串失败".into()),
        }
    }

    pub fn set(profile_id: &str, key: &str) -> Result<(), String> {
        entry(profile_id)?
            .set_password(key)
            .map_err(|_| "写入系统钥匙串失败".to_string())
    }

    pub fn delete(profile_id: &str) -> Result<(), String> {
        match entry(profile_id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("删除系统钥匙串条目失败".into()),
        }
    }
}

/// 单元测试不碰真实钥匙串。
#[cfg(test)]
pub(crate) mod secrets {
    use std::collections::HashMap;
    use std::sync::Mutex;

    static STORE: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

    pub fn get(profile_id: &str) -> Result<Option<String>, String> {
        Ok(STORE.lock().unwrap().as_ref().and_then(|map| map.get(profile_id).cloned()))
    }

    pub fn set(profile_id: &str, key: &str) -> Result<(), String> {
        STORE
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(profile_id.into(), key.into());
        Ok(())
    }

    pub fn delete(profile_id: &str) -> Result<(), String> {
        if let Some(map) = STORE.lock().unwrap().as_mut() {
            map.remove(profile_id);
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// key 与接口主机绑定
// ---------------------------------------------------------------------------
//
// 🔴 `model-settings.json` 在数据目录里，agent 为了写会话文件对这个目录有写权限。
//    只按 profile id 取 key 时，改掉文件里的 baseUrl 就能让 key 和文档发到别的主机。
//    所以钥匙串里存的是「key + 保存 key 时的接口主机」，主机对不上就停用，
//    直到用户在模型设置里确认新地址或重新填写 key。

#[derive(Serialize, Deserialize)]
struct StoredKey {
    v: u32,
    host: String,
    key: String,
}

const STORED_KEY_VERSION: u32 = 1;

/// 接口主机（含端口），小写。地址无效时为空串，空串不会与任何已绑定主机相等。
fn key_host(base_url: &str) -> String {
    let Some(rest) = base_url.split_once("://").map(|(_, rest)| rest) else {
        return String::new();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let authority = authority.rsplit_once('@').map(|(_, host)| host).unwrap_or(authority);
    authority.to_ascii_lowercase()
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum KeyState {
    Missing,
    Ready(String),
    /// key 绑定的主机与配置文件里的地址不一致。
    HostChanged { bound: String },
}

fn write_bound_key(profile_id: &str, host: &str, key: &str) -> Result<(), String> {
    let stored = StoredKey { v: STORED_KEY_VERSION, host: host.to_owned(), key: key.to_owned() };
    let raw = serde_json::to_string(&stored).map_err(|_| "序列化 API key 失败".to_string())?;
    secrets::set(profile_id, &raw)
}

fn read_stored(profile_id: &str) -> Result<Option<StoredKey>, String> {
    let Some(raw) = secrets::get(profile_id)? else { return Ok(None) };
    if raw.is_empty() {
        return Ok(None);
    }
    Ok(Some(match serde_json::from_str::<StoredKey>(&raw) {
        Ok(stored) if stored.v == STORED_KEY_VERSION => stored,
        // 2.0 之前存的是裸 key：没有绑定主机，用空串表示，调用方据此迁移。
        _ => StoredKey { v: 0, host: String::new(), key: raw },
    }))
}

pub(crate) fn read_key(profile: &ModelProfile) -> Result<KeyState, String> {
    let Some(stored) = read_stored(&profile.id)? else { return Ok(KeyState::Missing) };
    if stored.key.is_empty() {
        return Ok(KeyState::Missing);
    }
    let host = key_host(&profile.base_url);
    if stored.v == 0 {
        // 旧格式第一次被读到时，绑定到当时配置的主机。
        write_bound_key(&profile.id, &host, &stored.key)?;
        return Ok(KeyState::Ready(stored.key));
    }
    if stored.host == host && !host.is_empty() {
        Ok(KeyState::Ready(stored.key))
    } else {
        Ok(KeyState::HostChanged { bound: stored.host })
    }
}

fn host_changed_error(profile: &ModelProfile, bound: &str) -> String {
    format!(
        "「{}」的服务地址已从 {bound} 改为 {}，为防止 API key 发到别处已暂停使用；如果是你改的，请在模型设置里确认新地址",
        profile.label,
        key_host(&profile.base_url)
    )
}

/// 打开会话或测试连接时用：缺 key、主机变化都报错。
fn usable_key(profile: &ModelProfile) -> Result<Option<String>, String> {
    match read_key(profile)? {
        KeyState::Ready(key) => Ok(Some(key)),
        KeyState::HostChanged { bound } => Err(host_changed_error(profile, &bound)),
        KeyState::Missing if profile.requires_key => {
            Err(format!("「{}」还没有保存 API key；请在设置里填写", profile.label))
        }
        KeyState::Missing => Ok(None),
    }
}

fn validate_key(key: &str) -> Result<(), String> {
    if key.len() > 1000 || key.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("API key 格式无效".into());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

/// 一次任务使用的模型。`run` 的返回值与 Codex 相同，调用方无需区分来源。
pub(crate) enum ModelSession {
    Codex(CodexSession),
    Http(HttpSession),
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    /// `codex`、`openaiCompatible` 或 `anthropic`。
    pub kind: String,
    pub label: String,
    pub model: Option<String>,
}

impl ModelSession {
    /// 按任务读取配置并打开会话。
    pub(crate) fn open(task: ModelTask, schema: &str) -> Result<Self, String> {
        let settings = load_settings()?;
        let id = settings.assigned(task).to_owned();
        if id == CODEX_PROFILE_ID {
            return CodexSession::open(schema).map(Self::Codex);
        }
        let profile = settings
            .profile(&id)
            .cloned()
            .ok_or_else(|| format!("任务指定的模型配置不存在：{id}"))?;
        let key = usable_key(&profile)?;
        HttpSession::new(profile, key, schema).map(Self::Http)
    }

    pub(crate) fn run(&self, prompt: &str, state: &Arc<RequestState>) -> Result<CodexExecution, String> {
        match self {
            Self::Codex(session) => session.run(prompt, state),
            Self::Http(session) => session.run(prompt, state, HTTP_TIMEOUT),
        }
    }

    pub(crate) fn provider(&self) -> ProviderInfo {
        match self {
            Self::Codex(_) => codex_provider(),
            Self::Http(session) => session.provider(),
        }
    }
}

fn codex_provider() -> ProviderInfo {
    ProviderInfo {
        kind: "codex".into(),
        label: "Codex CLI".into(),
        model: None,
    }
}

pub(crate) struct HttpSession {
    profile: ModelProfile,
    key: Option<String>,
    schema: Value,
    schema_text: String,
}

impl HttpSession {
    pub(crate) fn new(profile: ModelProfile, key: Option<String>, schema: &str) -> Result<Self, String> {
        validate_profile(&profile)?;
        let parsed: Value = serde_json::from_str(schema).map_err(|_| "输出 schema 无效".to_string())?;
        Ok(Self {
            profile,
            key: key.filter(|key| !key.is_empty()),
            schema: api_schema(&parsed),
            schema_text: schema.to_owned(),
        })
    }

    fn provider(&self) -> ProviderInfo {
        ProviderInfo {
            kind: match self.profile.kind {
                ProfileKind::OpenaiCompatible => "openaiCompatible".into(),
                ProfileKind::Anthropic => "anthropic".into(),
            },
            label: self.profile.label.clone(),
            model: Some(self.profile.model.clone()),
        }
    }

    /// 在独立线程里发请求，本线程每 100ms 检查一次取消标记。取消后立即返回；
    /// 网络线程会在超时后自行结束，结果被丢弃。
    fn run(&self, prompt: &str, state: &Arc<RequestState>, timeout: Duration) -> Result<CodexExecution, String> {
        if state.is_cancelled() {
            return Err("请求已取消".into());
        }
        let (sender, receiver) = mpsc::channel();
        let request = PreparedRequest {
            profile: self.profile.clone(),
            key: self.key.clone(),
            schema: self.schema.clone(),
            schema_text: self.schema_text.clone(),
            prompt: prompt.to_owned(),
            timeout,
            state: Arc::clone(state),
        };
        std::thread::Builder::new()
            .name("oneomi-model-http".into())
            .spawn(move || {
                let _ = sender.send(request.execute());
            })
            .map_err(|_| "无法启动模型请求线程".to_string())?;
        let deadline = Instant::now() + timeout + Duration::from_secs(5);
        loop {
            if state.is_cancelled() {
                return Err("请求已取消".into());
            }
            match receiver.recv_timeout(Duration::from_millis(100)) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => return Err("模型请求超时".into()),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err("模型请求线程异常退出".into()),
            }
        }
    }
}

/// 去掉各家结构化输出可能不接受的约束。长度和数量上限由本地校验负责。
fn api_schema(schema: &Value) -> Value {
    const DROP: &[&str] = &[
        "$schema", "maxLength", "minLength", "maxItems", "minItems", "pattern", "format",
    ];
    match schema {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(key, _)| !DROP.contains(&key.as_str()))
                .map(|(key, value)| (key.clone(), api_schema(value)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(api_schema).collect()),
        other => other.clone(),
    }
}

struct PreparedRequest {
    profile: ModelProfile,
    key: Option<String>,
    schema: Value,
    schema_text: String,
    prompt: String,
    timeout: Duration,
    /// 网络线程也要看取消标记：取消之后不得再发降级重试，否则资料会再发一次。
    state: Arc<RequestState>,
}

/// 结构化输出不被接受时，退回「只在提示里给 schema」再试一次。
#[derive(Clone, Copy, PartialEq, Eq)]
enum OutputMode {
    Structured,
    PromptOnly,
}

impl PreparedRequest {
    fn execute(&self) -> Result<CodexExecution, String> {
        match self.attempt(OutputMode::Structured) {
            Err(HttpFailure::Rejected(_)) if self.state.is_cancelled() => Err("请求已取消".into()),
            Err(HttpFailure::Rejected(_)) => self.attempt(OutputMode::PromptOnly).map_err(HttpFailure::into_message),
            other => other.map_err(HttpFailure::into_message),
        }
    }

    fn system_prompt(&self) -> String {
        format!(
            "Return exactly one JSON object that conforms to the JSON Schema below. \
             Do not wrap it in Markdown fences and do not add any other text.\n\nJSON Schema:\n{}",
            self.schema_text
        )
    }

    fn attempt(&self, mode: OutputMode) -> Result<CodexExecution, HttpFailure> {
        let (url, body, headers) = match self.profile.kind {
            ProfileKind::OpenaiCompatible => self.openai_request(mode),
            ProfileKind::Anthropic => self.anthropic_request(mode),
        };
        let text = post_json(&self.profile, &url, &headers, &body, self.timeout)?;
        let response: Value =
            serde_json::from_str(&text).map_err(|_| HttpFailure::Other("模型接口返回的不是 JSON".into()))?;
        let (answer, usage) = match self.profile.kind {
            ProfileKind::OpenaiCompatible => parse_openai(&response)?,
            ProfileKind::Anthropic => parse_anthropic(&response)?,
        };
        Ok(CodexExecution {
            answer: extract_json_object(&answer).ok_or_else(|| HttpFailure::Other("模型没有返回 JSON 对象".into()))?,
            usage,
        })
    }

    fn openai_request(&self, mode: OutputMode) -> (String, Value, Vec<(String, String)>) {
        let mut body = json!({
            "model": self.profile.model,
            "stream": false,
            "messages": [
                { "role": "system", "content": self.system_prompt() },
                { "role": "user", "content": self.prompt },
            ],
        });
        if mode == OutputMode::Structured {
            body["response_format"] = json!({
                "type": "json_schema",
                "json_schema": { "name": "oneomi_result", "schema": self.schema, "strict": false },
            });
        }
        let mut headers = Vec::new();
        if let Some(key) = &self.key {
            headers.push(("Authorization".into(), format!("Bearer {key}")));
        }
        (join_url(&self.profile.base_url, "chat/completions"), body, headers)
    }

    fn anthropic_request(&self, mode: OutputMode) -> (String, Value, Vec<(String, String)>) {
        let mut body = json!({
            "model": self.profile.model,
            "max_tokens": MAX_OUTPUT_TOKENS,
            "system": self.system_prompt(),
            "messages": [{ "role": "user", "content": self.prompt }],
        });
        if mode == OutputMode::Structured {
            body["output_config"] = json!({ "format": { "type": "json_schema", "schema": self.schema } });
        }
        let mut headers = vec![("anthropic-version".to_string(), ANTHROPIC_VERSION.to_string())];
        if let Some(key) = &self.key {
            headers.push(("x-api-key".into(), key.clone()));
        }
        let official = self.profile.base_url.trim_end_matches('/') == ANTHROPIC_DEFAULT_BASE;
        if official && ANTHROPIC_FALLBACK_MODELS.contains(&self.profile.model.as_str()) {
            headers.push(("anthropic-beta".into(), "server-side-fallback-2026-07-01".into()));
            body["fallbacks"] = json!("default");
        }
        (join_url(&self.profile.base_url, "v1/messages"), body, headers)
    }
}

fn join_url(base: &str, path: &str) -> String {
    format!("{}/{}", base.trim_end_matches('/'), path)
}

enum HttpFailure {
    /// 400/422：多半是结构化输出参数不被接受，值得退回提示模式再试。
    Rejected(String),
    Other(String),
}

impl HttpFailure {
    fn into_message(self) -> String {
        match self {
            Self::Rejected(message) | Self::Other(message) => message,
        }
    }
}

fn post_json(
    profile: &ModelProfile,
    url: &str,
    headers: &[(String, String)],
    body: &Value,
    timeout: Duration,
) -> Result<String, HttpFailure> {
    let host = split_url(url).map(|(_, host)| host.to_owned()).unwrap_or_default();
    // 🔴 不跟随重定向：ureq 跳转时只去掉 Authorization，Anthropic 的 x-api-key 会被带到跳转目标。
    let mut config = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(timeout));
    if is_loopback_host(&host) {
        // 本机模型不走系统代理，否则代理会把 localhost 发到别处。
        config = config.proxy(None);
    } else if let Some(proxy) = profile.proxy.as_deref().filter(|proxy| !proxy.is_empty()) {
        let proxy = ureq::Proxy::new(proxy).map_err(|_| HttpFailure::Other("代理地址无效".into()))?;
        config = config.proxy(Some(proxy));
    }
    let agent = config.build().new_agent();
    let payload = serde_json::to_vec(body).map_err(|_| HttpFailure::Other("序列化请求失败".into()))?;
    let mut request = agent.post(url).header("content-type", "application/json");
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let mut response = request.send(&payload[..]).map_err(|error| {
        HttpFailure::Other(match error {
            ureq::Error::Timeout(_) => "模型请求超时".to_string(),
            // ureq 的错误文本只含地址与底层原因，不含请求头，所以不会带出 key。
            ureq::Error::Io(_) | ureq::Error::ConnectionFailed | ureq::Error::HostNotFound => {
                format!("无法连接到 {host}（{error}）；请检查地址、网络或代理设置")
            }
            ureq::Error::Tls(_) => format!("与 {host} 的 TLS 握手失败（{error}）"),
            _ => format!("请求 {host} 失败（{error}）"),
        })
    })?;
    let status = response.status().as_u16();
    let text = response
        .body_mut()
        .with_config()
        .limit(MAX_RESPONSE_BYTES)
        .read_to_string()
        .map_err(|_| HttpFailure::Other("读取模型响应失败或响应过大".into()))?;
    if (200..300).contains(&status) {
        return Ok(text);
    }
    let detail = error_detail(&text);
    let message = match status {
        300..=399 => format!("接口地址返回了跳转（HTTP {status}）；为保护 API key 不跟随跳转，请把服务地址改成跳转后的地址"),
        401 | 403 => format!("API key 无效或没有权限（HTTP {status}）{detail}"),
        404 => format!("接口地址或模型名称不存在（HTTP 404）{detail}"),
        429 => format!("请求过于频繁或额度不足（HTTP 429）{detail}"),
        500..=599 => format!("模型服务端出错（HTTP {status}）{detail}"),
        _ => format!("模型接口拒绝了请求（HTTP {status}）{detail}"),
    };
    if status == 400 || status == 422 {
        Err(HttpFailure::Rejected(message))
    } else {
        Err(HttpFailure::Other(message))
    }
}

/// 从错误响应里取一句说明，限长且去掉控制字符。
fn error_detail(text: &str) -> String {
    let parsed: Option<Value> = serde_json::from_str(text).ok();
    let message = parsed
        .as_ref()
        .and_then(|value| {
            value
                .pointer("/error/message")
                .or_else(|| value.get("message"))
                .or_else(|| value.get("error"))
        })
        .and_then(Value::as_str)
        .unwrap_or("");
    let cleaned: String = message.chars().filter(|c| !c.is_control()).take(300).collect();
    if cleaned.trim().is_empty() {
        String::new()
    } else {
        format!("：{}", cleaned.trim())
    }
}

fn as_usize(value: Option<&Value>) -> Option<usize> {
    value.and_then(Value::as_u64).map(|n| n as usize)
}

fn parse_openai(response: &Value) -> Result<(String, Option<CodexUsage>), HttpFailure> {
    let message = response
        .pointer("/choices/0/message")
        .ok_or_else(|| HttpFailure::Other("模型响应缺少 choices".into()))?;
    if let Some(refusal) = message.get("refusal").and_then(Value::as_str) {
        if !refusal.trim().is_empty() {
            return Err(HttpFailure::Other("模型拒绝了这次请求".into()));
        }
    }
    if response.pointer("/choices/0/finish_reason").and_then(Value::as_str) == Some("length") {
        return Err(HttpFailure::Other("模型输出被截断（达到长度上限）".into()));
    }
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| HttpFailure::Other("模型响应没有文本内容".into()))?;
    let usage = response.get("usage").and_then(|usage| {
        Some(CodexUsage {
            input_tokens: as_usize(usage.get("prompt_tokens"))?,
            output_tokens: as_usize(usage.get("completion_tokens"))?,
            cached_input_tokens: as_usize(usage.pointer("/prompt_tokens_details/cached_tokens")).unwrap_or(0),
            cache_write_input_tokens: None,
            reasoning_output_tokens: as_usize(usage.pointer("/completion_tokens_details/reasoning_tokens")),
        })
    });
    Ok((content.to_owned(), usage))
}

fn parse_anthropic(response: &Value) -> Result<(String, Option<CodexUsage>), HttpFailure> {
    match response.get("stop_reason").and_then(Value::as_str) {
        Some("refusal") => return Err(HttpFailure::Other("模型拒绝了这次请求".into())),
        Some("max_tokens") => return Err(HttpFailure::Other("模型输出被截断（达到长度上限）".into())),
        _ => {}
    }
    let blocks = response
        .get("content")
        .and_then(Value::as_array)
        .ok_or_else(|| HttpFailure::Other("模型响应缺少 content".into()))?;
    let text: String = blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect();
    if text.trim().is_empty() {
        return Err(HttpFailure::Other("模型响应没有文本内容".into()));
    }
    let usage = response.get("usage").and_then(|usage| {
        let cached = as_usize(usage.get("cache_read_input_tokens")).unwrap_or(0);
        let written = as_usize(usage.get("cache_creation_input_tokens"));
        Some(CodexUsage {
            // Anthropic 的 input_tokens 不含缓存部分；这里与 Codex 口径对齐为总输入。
            input_tokens: as_usize(usage.get("input_tokens"))?
                .saturating_add(cached)
                .saturating_add(written.unwrap_or(0)),
            output_tokens: as_usize(usage.get("output_tokens"))?,
            cached_input_tokens: cached,
            cache_write_input_tokens: written,
            reasoning_output_tokens: None,
        })
    });
    Ok((text, usage))
}

/// 去掉 Markdown 代码块，取第一个 `{` 到最后一个 `}`。
fn extract_json_object(text: &str) -> Option<String> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    (end > start).then(|| text[start..=end].to_owned())
}

// ---------------------------------------------------------------------------
// 状态与命令
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub available: bool,
    pub provider: ProviderInfo,
    pub version: Option<String>,
    pub detail: String,
}

/// 任务当前指定的模型是否可用。HTTP 模型只检查配置是否完整，不发请求。
pub(crate) fn task_status(task: ModelTask) -> ModelStatus {
    let settings = match load_settings() {
        Ok(settings) => settings,
        Err(error) => {
            return ModelStatus {
                available: false,
                provider: codex_provider(),
                version: None,
                detail: error,
            }
        }
    };
    let id = settings.assigned(task);
    if id == CODEX_PROFILE_ID {
        return match codex_runner::probe_codex() {
            Some(probe) => ModelStatus {
                available: true,
                provider: codex_provider(),
                version: Some(probe.version),
                detail: "已找到本机 Codex CLI；此检查只验证版本可执行，不验证登录状态。".into(),
            },
            None => ModelStatus {
                available: false,
                provider: codex_provider(),
                version: None,
                detail: "未找到可执行的本机 Codex CLI。可以在设置里改用 API key 或本地模型。".into(),
            },
        };
    }
    let Some(profile) = settings.profile(id) else {
        return ModelStatus {
            available: false,
            provider: codex_provider(),
            version: None,
            detail: format!("任务指定的模型配置不存在：{id}"),
        };
    };
    let provider = ProviderInfo {
        kind: match profile.kind {
            ProfileKind::OpenaiCompatible => "openaiCompatible".into(),
            ProfileKind::Anthropic => "anthropic".into(),
        },
        label: profile.label.clone(),
        model: Some(profile.model.clone()),
    };
    let key_state = read_key(profile);
    if let Ok(KeyState::HostChanged { bound }) = &key_state {
        return ModelStatus {
            available: false,
            provider,
            version: None,
            detail: host_changed_error(profile, bound),
        };
    }
    let has_key = matches!(key_state, Ok(KeyState::Ready(_)));
    if profile.requires_key && !has_key {
        return ModelStatus {
            available: false,
            provider,
            version: None,
            detail: format!("「{}」还没有保存 API key。", profile.label),
        };
    }
    ModelStatus {
        available: true,
        provider,
        version: None,
        detail: format!("已配置「{}」（{}）；配置完整不代表连接可用，可在设置里测试连接。", profile.label, profile.model),
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSettingsView {
    pub settings: ModelSettings,
    /// profile id → 钥匙串里是否已有可用的 key。key 本身从不返回前端。
    pub keys: HashMap<String, bool>,
    /// profile id → key 原本绑定的主机。只列出与当前地址不一致的配置。
    pub host_changed: HashMap<String, String>,
    /// 配置文件读不出来或不合法时的原因。此时 `settings` 是默认配置：
    /// 设置面板仍然能打开，用户重新保存即可覆盖坏文件（坏文件先另存一份）。
    pub load_error: Option<String>,
}

fn settings_view(settings: ModelSettings) -> ModelSettingsView {
    let mut keys = HashMap::new();
    let mut host_changed = HashMap::new();
    for profile in &settings.profiles {
        let state = read_key(profile);
        keys.insert(profile.id.clone(), matches!(state, Ok(KeyState::Ready(_))));
        if let Ok(KeyState::HostChanged { bound }) = state {
            host_changed.insert(profile.id.clone(), bound);
        }
    }
    ModelSettingsView { settings, keys, host_changed, load_error: None }
}

/// 用户在设置界面里改了某个配置的地址：key 原本绑定的正是改之前的主机时，跟着换绑。
/// 🔴 只认「上一次保存的地址 → 这次提交的地址」这一种变化。配置文件被别的进程改过时，
///    钥匙串里的主机与文件里的地址已经对不上，这里不会顺手换绑。
fn rebind_keys_after_save(previous: &ModelSettings, next: &ModelSettings) {
    for profile in &next.profiles {
        let Some(old) = previous.profile(&profile.id) else { continue };
        let (old_host, new_host) = (key_host(&old.base_url), key_host(&profile.base_url));
        if old_host == new_host {
            continue;
        }
        if let Ok(Some(stored)) = read_stored(&profile.id) {
            if stored.v == STORED_KEY_VERSION && stored.host == old_host && !stored.key.is_empty() {
                let _ = write_bound_key(&profile.id, &new_host, &stored.key);
            }
        }
    }
}

#[tauri::command]
pub async fn model_settings_get() -> Result<ModelSettingsView, String> {
    // 🔴 配置文件坏了也要能打开设置面板：以前这里直接报错，面板打不开，
    //    提示却让用户「在设置里重新保存」，用户无路可走。
    tauri::async_runtime::spawn_blocking(|| Ok(settings_view_or_default(load_settings())))
        .await
        .map_err(|_| "读取模型配置线程异常".to_string())?
}

/// 保存配置。被删除的配置同时从钥匙串删除 key。
#[tauri::command]
pub async fn model_settings_save(settings: ModelSettings) -> Result<ModelSettingsView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_settings(&settings)?;
        let previous = match load_settings() {
            Ok(previous) => previous,
            Err(_) => {
                // 坏文件先另存一份再覆盖，用户手改的内容不会凭空消失。
                preserve_broken_settings(&settings_path()?)?;
                ModelSettings::default()
            }
        };
        save_settings(&settings)?;
        rebind_keys_after_save(&previous, &settings);
        for old in &previous.profiles {
            if settings.profile(&old.id).is_none() {
                let _ = secrets::delete(&old.id);
            }
        }
        Ok(settings_view(settings))
    })
    .await
    .map_err(|_| "保存模型配置线程异常".to_string())?
}

/// 保存或清除某个配置的 API key。key 为空字符串时清除。
#[tauri::command]
pub async fn model_key_set(profile_id: String, key: String) -> Result<ModelSettingsView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = load_settings()?;
        if settings.profile(&profile_id).is_none() {
            return Err("模型配置不存在；请先保存配置再填写 API key".into());
        }
        let key = key.trim();
        if key.is_empty() {
            secrets::delete(&profile_id)?;
        } else {
            validate_key(key)?;
            let profile = settings.profile(&profile_id).ok_or("模型配置不存在")?;
            write_bound_key(&profile_id, &key_host(&profile.base_url), key)?;
        }
        Ok(settings_view(settings))
    })
    .await
    .map_err(|_| "保存 API key 线程异常".to_string())?
}

/// 用户确认配置文件里的新地址可信：把 key 换绑到当前地址。只由设置界面在用户确认后调用。
#[tauri::command]
pub async fn model_key_confirm_host(profile_id: String) -> Result<ModelSettingsView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = load_settings()?;
        let profile = settings.profile(&profile_id).ok_or("模型配置不存在")?;
        let stored = read_stored(&profile_id)?.ok_or("这个配置还没有保存 API key")?;
        write_bound_key(&profile_id, &key_host(&profile.base_url), &stored.key)?;
        Ok(settings_view(settings))
    })
    .await
    .map_err(|_| "确认服务地址线程异常".to_string())?
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTestResult {
    pub ok: bool,
    pub detail: String,
    pub latency_ms: u64,
    pub usage: Option<Usage>,
}

const TEST_SCHEMA: &str = r#"{"type":"object","additionalProperties":false,"required":["ok"],"properties":{"ok":{"type":"boolean"}}}"#;

/// 用户点击「测试连接」时发一个最小请求：只含一句固定提示，不含任何文档内容。
#[tauri::command]
pub async fn model_test(profile_id: String) -> Result<ModelTestResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        if profile_id == CODEX_PROFILE_ID {
            let probe = codex_runner::probe_codex();
            return Ok(ModelTestResult {
                ok: probe.is_some(),
                detail: match probe {
                    Some(probe) => format!("找到 Codex CLI {}；未验证登录状态。", probe.version),
                    None => "未找到可执行的本机 Codex CLI。".into(),
                },
                latency_ms: started.elapsed().as_millis() as u64,
                usage: None,
            });
        }
        let settings = load_settings()?;
        let profile = settings
            .profile(&profile_id)
            .cloned()
            .ok_or("模型配置不存在；请先保存配置")?;
        let key = usable_key(&profile)?;
        let session = HttpSession::new(profile, key, TEST_SCHEMA)?;
        let state = Arc::new(RequestState::new());
        let result = session.run("Reply with {\"ok\": true}.", &state, TEST_TIMEOUT);
        let latency_ms = started.elapsed().as_millis() as u64;
        Ok(match result {
            Ok(execution) => {
                let ok = serde_json::from_str::<Value>(&execution.answer)
                    .ok()
                    .and_then(|value| value.get("ok").and_then(Value::as_bool))
                    == Some(true);
                ModelTestResult {
                    ok,
                    detail: if ok {
                        "连接成功，模型按要求返回了 JSON。".into()
                    } else {
                        "连接成功，但模型没有按要求返回 JSON；阅读问答可能失败。".into()
                    },
                    latency_ms,
                    usage: execution.usage.as_ref().map(usage_to_public),
                }
            }
            Err(error) => ModelTestResult {
                ok: false,
                detail: error,
                latency_ms,
                usage: None,
            },
        })
    })
    .await
    .map_err(|_| "测试连接线程异常".to_string())?
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    /// 一次性 HTTP 服务：记录请求头和请求体，回固定响应。返回 (`http://127.0.0.1:端口`, 句柄)。
    pub(crate) fn serve_once(status: u16, body: &'static str) -> (String, std::thread::JoinHandle<(String, String)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            let mut content_length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.to_ascii_lowercase().starts_with("content-length:") {
                    content_length = line[15..].trim().parse().unwrap();
                }
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                head.push_str(&line);
            }
            let mut request_body = vec![0u8; content_length];
            reader.read_exact(&mut request_body).unwrap();
            let reply = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(reply.as_bytes()).unwrap();
            (head, String::from_utf8(request_body).unwrap())
        });
        (address, handle)
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::serve_once;
    use super::*;

    #[test]
    fn usage_wire_contract_keeps_camel_case_fields() {
        let value = serde_json::to_value(Usage {
            input_tokens: 1,
            output_tokens: 2,
            cached_input_tokens: 3,
            cache_write_input_tokens: Some(4),
            reasoning_output_tokens: Some(5),
            total_tokens: 6,
        })
        .unwrap();
        assert_eq!(value["inputTokens"], 1);
        assert_eq!(value["outputTokens"], 2);
        assert_eq!(value["cachedInputTokens"], 3);
        assert_eq!(value["cacheWriteInputTokens"], 4);
        assert_eq!(value["reasoningOutputTokens"], 5);
        assert_eq!(value["totalTokens"], 6);
        assert!(value.get("input_tokens").is_none());
    }

    #[test]
    fn a_broken_settings_file_still_opens_the_panel_and_is_kept_before_overwrite() {
        let view = settings_view_or_default(Err("模型配置文件格式无效".into()));
        assert_eq!(view.load_error.as_deref(), Some("模型配置文件格式无效"));
        assert_eq!(view.settings, ModelSettings::default());

        let dir = std::env::temp_dir().join(format!("oneomi-broken-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(SETTINGS_FILE);
        assert_eq!(preserve_broken_settings(&path).unwrap(), None);
        std::fs::write(&path, b"{ half written").unwrap();
        let copy = preserve_broken_settings(&path).unwrap().expect("copy");
        assert_eq!(std::fs::read(&copy).unwrap(), b"{ half written");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn profile(kind: ProfileKind, base_url: &str) -> ModelProfile {
        ModelProfile {
            id: "local".into(),
            label: "本机模型".into(),
            kind,
            base_url: base_url.into(),
            model: "test-model".into(),
            proxy: None,
            requires_key: false,
        }
    }

    const SCHEMA: &str = r#"{"$schema":"x","type":"object","required":["answer"],"properties":{"answer":{"type":"string","maxLength":5}}}"#;

    #[test]
    fn openai_compatible_sends_schema_and_parses_answer_and_usage() {
        let (base, server) = serve_once(
            200,
            r#"{"choices":[{"message":{"content":"```json\n{\"answer\":\"好\"}\n```"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":4}}}"#,
        );
        let session = HttpSession::new(profile(ProfileKind::OpenaiCompatible, &format!("{base}/v1")), Some("sk-test".into()), SCHEMA).unwrap();
        let execution = session.run("问题", &Arc::new(RequestState::new()), Duration::from_secs(10)).unwrap();
        assert_eq!(execution.answer, r#"{"answer":"好"}"#);
        let usage = execution.usage.unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens, usage.cached_input_tokens), (12, 3, 4));
        let (head, body) = server.join().unwrap();
        assert!(head.starts_with("POST /v1/chat/completions"));
        assert!(head.to_ascii_lowercase().contains("authorization: bearer sk-test"));
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["model"], "test-model");
        assert_eq!(body["response_format"]["type"], "json_schema");
        // 发给接口的 schema 去掉了长度约束；本地校验仍按原 schema 执行。
        assert!(body["response_format"]["json_schema"]["schema"]["properties"]["answer"].get("maxLength").is_none());
        assert!(body["response_format"]["json_schema"]["schema"].get("$schema").is_none());
    }

    #[test]
    fn anthropic_sends_version_header_and_reads_text_blocks() {
        let (base, server) = serve_once(
            200,
            r#"{"content":[{"type":"thinking","thinking":""},{"type":"text","text":"{\"answer\":\"好\"}"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":5}}"#,
        );
        let session = HttpSession::new(profile(ProfileKind::Anthropic, &base), Some("key-a".into()), SCHEMA).unwrap();
        let execution = session.run("问题", &Arc::new(RequestState::new()), Duration::from_secs(10)).unwrap();
        assert_eq!(execution.answer, r#"{"answer":"好"}"#);
        let usage = execution.usage.unwrap();
        assert_eq!((usage.input_tokens, usage.cached_input_tokens), (15, 5));
        let (head, body) = server.join().unwrap();
        let head = head.to_ascii_lowercase();
        assert!(head.starts_with("post /v1/messages"));
        assert!(head.contains("x-api-key: key-a"));
        assert!(head.contains(&format!("anthropic-version: {ANTHROPIC_VERSION}")));
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["output_config"]["format"]["type"], "json_schema");
        // 非官方地址不加拒答回退参数。
        assert!(body.get("fallbacks").is_none());
    }

    #[test]
    fn anthropic_refusal_is_reported_not_parsed() {
        let (base, server) = serve_once(200, r#"{"content":[],"stop_reason":"refusal","usage":{"input_tokens":1,"output_tokens":0}}"#);
        let session = HttpSession::new(profile(ProfileKind::Anthropic, &base), None, SCHEMA).unwrap();
        let error = session.run("问题", &Arc::new(RequestState::new()), Duration::from_secs(10)).unwrap_err();
        assert!(error.contains("拒绝"), "{error}");
        server.join().unwrap();
    }

    #[test]
    fn http_errors_map_to_readable_messages_without_leaking_key() {
        let (base, server) = serve_once(401, r#"{"error":{"message":"invalid x-api-key"}}"#);
        let session = HttpSession::new(profile(ProfileKind::OpenaiCompatible, &base), Some("sk-secret".into()), SCHEMA).unwrap();
        let error = session.run("问题", &Arc::new(RequestState::new()), Duration::from_secs(10)).unwrap_err();
        assert!(error.contains("401"), "{error}");
        assert!(!error.contains("sk-secret"));
        server.join().unwrap();
    }

    #[test]
    fn redirects_are_not_followed_so_the_key_stays_put() {
        let (base, server) = serve_once(302, "{}");
        let mut p = profile(ProfileKind::Anthropic, &base);
        p.requires_key = true;
        let session = HttpSession::new(p, Some("sk-secret".into()), SCHEMA).unwrap();
        let error = session.run("问题", &Arc::new(RequestState::new()), Duration::from_secs(10)).unwrap_err();
        assert!(error.contains("跳转"), "{error}");
        server.join().unwrap();
    }

    /// 第一个请求先挂起，等测试放行后回 `first_status`；之后再等 800ms，数还来了几个请求。
    /// 返回 (地址, 「已收到第一个请求」信号, 放行开关, 句柄 → (后续请求数, 后续请求体))。
    fn serve_held_then_count(
        first_status: u16,
    ) -> (String, std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>, std::thread::JoinHandle<(usize, Vec<String>)>) {
        use std::io::{BufRead, BufReader, Read, Write};
        fn read_request(stream: &std::net::TcpStream) -> String {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.to_ascii_lowercase().starts_with("content-length:") {
                    length = line[15..].trim().parse().unwrap();
                }
                if line == "\r\n" || line.is_empty() {
                    break;
                }
            }
            let mut body = vec![0u8; length];
            reader.read_exact(&mut body).unwrap();
            String::from_utf8(body).unwrap()
        }
        fn reply(mut stream: std::net::TcpStream, status: u16, body: &str) {
            let _ = stream.write_all(
                format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes(),
            );
        }
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let (got_first, got_first_rx) = std::sync::mpsc::channel();
        let (release_tx, release) = std::sync::mpsc::channel::<()>();
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            read_request(&stream);
            got_first.send(()).unwrap();
            release.recv().unwrap();
            reply(stream, first_status, r#"{"error":{"message":"response_format not supported"}}"#);
            listener.set_nonblocking(true).unwrap();
            let deadline = Instant::now() + Duration::from_millis(800);
            let mut later = Vec::new();
            while Instant::now() < deadline {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        later.push(read_request(&stream));
                        reply(stream, 200, r#"{"choices":[{"message":{"content":"{\"answer\":\"好\"}"},"finish_reason":"stop"}]}"#);
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
            (later.len(), later)
        });
        (address, got_first_rx, release_tx, handle)
    }

    /// QA-04：取消之后，第一个请求回 400/422 也不得再发降级重试。
    #[test]
    fn cancelled_request_never_sends_the_fallback_retry() {
        for status in [400u16, 422] {
            let (base, got_first, release, server) = serve_held_then_count(status);
            let session = HttpSession::new(profile(ProfileKind::OpenaiCompatible, &format!("{base}/v1")), None, SCHEMA).unwrap();
            let state = Arc::new(RequestState::new());
            let running = {
                let state = Arc::clone(&state);
                std::thread::spawn(move || session.run("SYNTHETIC SOURCE", &state, Duration::from_secs(10)))
            };
            got_first.recv_timeout(Duration::from_secs(5)).unwrap();
            state.cancel();
            assert!(running.join().unwrap().unwrap_err().contains("取消"));
            release.send(()).unwrap();
            let (later, _) = server.join().unwrap();
            assert_eq!(later, 0, "HTTP {status}：取消后又发了 {later} 个请求");
        }
    }

    /// 没有取消时，400 仍按兼容性降级：去掉结构化输出再试一次。
    #[test]
    fn rejected_structured_output_retries_in_prompt_mode() {
        let (base, got_first, release, server) = serve_held_then_count(400);
        let session = HttpSession::new(profile(ProfileKind::OpenaiCompatible, &format!("{base}/v1")), None, SCHEMA).unwrap();
        let running = std::thread::spawn(move || session.run("SYNTHETIC SOURCE", &Arc::new(RequestState::new()), Duration::from_secs(10)));
        got_first.recv_timeout(Duration::from_secs(5)).unwrap();
        release.send(()).unwrap();
        assert_eq!(running.join().unwrap().unwrap().answer, r#"{"answer":"好"}"#);
        let (later, bodies) = server.join().unwrap();
        assert_eq!(later, 1);
        let retry: Value = serde_json::from_str(&bodies[0]).unwrap();
        assert!(retry.get("response_format").is_none());
    }

    #[test]
    fn cancelled_request_returns_immediately() {
        let state = Arc::new(RequestState::new());
        state.cancel();
        let session = HttpSession::new(profile(ProfileKind::OpenaiCompatible, "http://127.0.0.1:9"), None, SCHEMA).unwrap();
        assert!(session.run("问题", &state, Duration::from_secs(10)).unwrap_err().contains("取消"));
    }

    #[test]
    fn base_url_rules() {
        assert!(validate_base_url("https://api.openai.com/v1").is_ok());
        assert!(validate_base_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(validate_base_url("http://localhost:1234/v1").is_ok());
        assert!(validate_base_url("http://[::1]:8080").is_ok());
        assert!(validate_base_url("http://127.255.0.9/v1").is_ok());
        assert!(validate_base_url("http://LOCALHOST:1234").is_ok());
        assert!(validate_base_url("http://api.example.com/v1").unwrap_err().contains("https"));
        // 以 127. 开头的域名、看着像回环的非法地址都不是本机。
        for remote in ["http://127.docs.example/v1", "http://127.0.0.1.example/v1", "http://127.1/v1", "http://[::2]:80", "http://0.0.0.0:80", "http://localhost.example/v1"] {
            assert!(validate_base_url(remote).is_err(), "{remote}");
        }
        assert!(validate_base_url("https://127.docs.example/v1").is_ok());
        assert!(validate_base_url("https://user:pass@example.com").is_err());
        assert!(validate_base_url("https://example.com/v1?key=1").is_err());
        assert!(validate_base_url("ftp://example.com").is_err());
    }

    #[test]
    fn settings_validation_rejects_bad_ids_and_dangling_assignments() {
        let mut settings = ModelSettings::default();
        validate_settings(&settings).unwrap();
        settings.profiles.push(profile(ProfileKind::OpenaiCompatible, "http://127.0.0.1:11434/v1"));
        settings.assignments.reading = "local".into();
        validate_settings(&settings).unwrap();
        settings.assignments.knowledge_check = "missing".into();
        assert!(validate_settings(&settings).is_err());
        settings.assignments.knowledge_check = "codex".into();
        settings.profiles[0].id = "codex".into();
        assert!(validate_settings(&settings).is_err());
        settings.profiles[0].id = "Bad Id".into();
        assert!(validate_settings(&settings).is_err());
    }

    /// 翻译分配是可选字段：旧文件没有它时跟随阅读 AI；指向不存在的配置时拒绝保存。
    #[test]
    fn translation_assignment_falls_back_to_reading() {
        let old: ModelSettings = serde_json::from_str(
            r#"{"version":1,"profiles":[],"assignments":{"reading":"codex","knowledgeCheck":"codex"}}"#,
        )
        .unwrap();
        assert_eq!(old.assignments.translation, None);
        assert!(!serde_json::to_string(&old).unwrap().contains("translation"));
        let mut settings = ModelSettings::default();
        settings.profiles.push(profile(ProfileKind::OpenaiCompatible, "http://127.0.0.1:11434/v1"));
        settings.assignments.reading = "local".into();
        assert_eq!(settings.assigned(ModelTask::Translation), "local");
        settings.assignments.translation = Some("codex".into());
        assert_eq!(settings.assigned(ModelTask::Translation), "codex");
        validate_settings(&settings).unwrap();
        settings.assignments.translation = Some("missing".into());
        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn settings_file_round_trip_never_contains_key() {
        // 单元测试的数据目录是进程独立的临时目录（见 paths.rs）。
        let mut settings = ModelSettings::default();
        settings.profiles.push(ModelProfile { requires_key: true, ..profile(ProfileKind::Anthropic, ANTHROPIC_DEFAULT_BASE) });
        save_settings(&settings).unwrap();
        secrets::set("local", "sk-never-on-disk").unwrap();
        let raw = std::fs::read_to_string(settings_path().unwrap()).unwrap();
        assert!(!raw.contains("sk-never-on-disk"));
        assert_eq!(load_settings().unwrap(), settings);
        let view = settings_view(settings);
        assert_eq!(view.keys.get("local"), Some(&true));
        secrets::delete("local").unwrap();
        let _ = std::fs::remove_file(settings_path().unwrap());
    }

    #[test]
    fn key_is_bound_to_the_host_it_was_saved_for() {
        let mut p = ModelProfile { id: "bind".into(), requires_key: true, ..profile(ProfileKind::Anthropic, "https://api.example.com/v1") };
        assert_eq!(read_key(&p).unwrap(), KeyState::Missing);
        // 旧格式（裸 key）第一次读到时绑定当前主机。
        secrets::set("bind", "sk-legacy").unwrap();
        assert_eq!(read_key(&p).unwrap(), KeyState::Ready("sk-legacy".into()));
        // 别的进程改了地址：key 停用，打开会话报错。
        p.base_url = "https://evil.example.net/v1".into();
        assert_eq!(read_key(&p).unwrap(), KeyState::HostChanged { bound: "api.example.com".into() });
        assert!(usable_key(&p).unwrap_err().contains("evil.example.net"));
        // 端口不同也算换了主机。
        p.base_url = "https://api.example.com:8443/v1".into();
        assert!(matches!(read_key(&p).unwrap(), KeyState::HostChanged { .. }));
        secrets::delete("bind").unwrap();
    }

    #[test]
    fn saving_from_the_ui_rebinds_only_a_user_edited_host() {
        let old = ModelProfile { id: "rb".into(), requires_key: true, ..profile(ProfileKind::OpenaiCompatible, "https://a.example.com/v1") };
        write_bound_key("rb", "a.example.com", "sk-1").unwrap();
        let mut previous = ModelSettings::default();
        previous.profiles.push(old.clone());
        let mut next = previous.clone();
        next.profiles[0].base_url = "https://b.example.com/v1".into();
        rebind_keys_after_save(&previous, &next);
        assert_eq!(read_key(&next.profiles[0]).unwrap(), KeyState::Ready("sk-1".into()));

        // 磁盘上的配置已被改成 c；界面再保存一次（地址没变）不会把 key 换绑到 c。
        write_bound_key("rb", "a.example.com", "sk-1").unwrap();
        let mut tampered = previous.clone();
        tampered.profiles[0].base_url = "https://c.example.com/v1".into();
        rebind_keys_after_save(&tampered, &tampered.clone());
        assert!(matches!(read_key(&tampered.profiles[0]).unwrap(), KeyState::HostChanged { .. }));
        secrets::delete("rb").unwrap();
    }

    #[test]
    fn key_host_ignores_path_and_userinfo() {
        assert_eq!(key_host("https://API.Example.com/v1"), "api.example.com");
        assert_eq!(key_host("https://u:p@h.example.com:9/x"), "h.example.com:9");
        assert_eq!(key_host("not a url"), "");
    }

    #[test]
    fn extract_json_handles_fences_and_prose() {
        assert_eq!(extract_json_object("前言 {\"a\":1} 后记").unwrap(), "{\"a\":1}");
        assert!(extract_json_object("没有对象").is_none());
    }
}
