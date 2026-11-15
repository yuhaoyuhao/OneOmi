//! 本地 Office 阅读预览。
//!
//! 这个模块只做阅读转换：LibreOffice 运行在每次请求自己的 profile 和
//! staging 目录中，源文件只读，最终缓存目录通过 rename 原子发布。

use parking_lot::Mutex;
use quick_xml::events::Event;
use quick_xml::{Reader, XmlVersion};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, OnceLock, Weak};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::Manager;
use walkdir::WalkDir;
use zip::ZipArchive;

const CACHE_SCHEMA: &str = "office-preview-v2";
const OFFICE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const ENGINE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const PIPE_JOIN_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_STDOUT_BYTES: usize = 1024 * 1024;
const MAX_STDERR_BYTES: usize = 256 * 1024;
const MAX_REQUEST_ID_CHARS: usize = 128;
const REQUEST_MARKER_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_REQUEST_MARKERS: usize = 256;
const MAX_WORKBOOK_XML_BYTES: usize = 16 * 1024 * 1024;
const MAX_OFFICE_CACHE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_OFFICE_CACHE_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const MAX_OFFICE_STAGING_AGE: Duration = Duration::from_secs(24 * 60 * 60);

// LibreOffice's CSV filter is positional. Token 12 = -1 means all sheets.
// Token 10 = true asks Calc to write formula text instead of calculated values.
const CSV_VALUES_OPTIONS: &str = "44,34,UTF8,1,,0,false,true,true,false,false,-1";
const CSV_FORMULAS_OPTIONS: &str = "44,34,UTF8,1,,0,false,true,true,true,false,-1";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficePreview {
    pub pdf_path: String,
    pub source_path: String,
    pub cached: bool,
    pub engine: String,
    pub worksheets: Vec<OfficeSheet>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeSheet {
    pub name: String,
    pub values_path: String,
    pub formulas_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    size: u64,
    modified_nanos: u128,
}

#[derive(Debug, Clone)]
struct SourceFile {
    path: PathBuf,
    extension: String,
    fingerprint: FileFingerprint,
}

#[derive(Debug, Clone)]
struct OfficeEngine {
    executable: PathBuf,
    version: String,
}

impl OfficeEngine {
    fn description(&self) -> String {
        if self.version.is_empty() || self.version == "unknown" {
            "LibreOffice".to_string()
        } else {
            format!("LibreOffice {}", self.version)
        }
    }

    fn cache_identity(&self) -> String {
        let path = self
            .executable
            .canonicalize()
            .unwrap_or_else(|_| self.executable.clone());
        format!("{}\n{}", path.to_string_lossy(), self.version)
    }
}

struct OfficeRequestState {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

impl OfficeRequestState {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            child: Mutex::new(None),
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

#[derive(Clone, Copy)]
enum RequestMarker {
    CancelledBeforeStart,
}

struct RequestMarkerEntry {
    marker: RequestMarker,
    expires_at: Instant,
}

static ACTIVE_REQUESTS: OnceLock<Mutex<HashMap<String, Arc<OfficeRequestState>>>> = OnceLock::new();
static REQUEST_MARKERS: OnceLock<Mutex<HashMap<String, RequestMarkerEntry>>> = OnceLock::new();
static CACHE_LOCKS: OnceLock<Mutex<HashMap<String, Weak<Mutex<()>>>>> = OnceLock::new();
static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(1);

fn active_requests() -> &'static Mutex<HashMap<String, Arc<OfficeRequestState>>> {
    ACTIVE_REQUESTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn request_markers() -> &'static Mutex<HashMap<String, RequestMarkerEntry>> {
    REQUEST_MARKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_locks() -> &'static Mutex<HashMap<String, Weak<Mutex<()>>>> {
    CACHE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_lock(key: &str) -> Arc<Mutex<()>> {
    let mut locks = cache_locks().lock();
    locks.retain(|_, weak| weak.strong_count() > 0);
    if let Some(lock) = locks.get(key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(key.to_string(), Arc::downgrade(&lock));
    lock
}

fn prune_request_markers(markers: &mut HashMap<String, RequestMarkerEntry>) {
    let now = Instant::now();
    markers.retain(|_, entry| entry.expires_at > now);
}

fn mark_cancelled_before_start(request_id: &str) {
    let mut markers = request_markers().lock();
    prune_request_markers(&mut markers);
    if markers.len() >= MAX_REQUEST_MARKERS {
        if let Some(oldest) = markers
            .iter()
            .min_by_key(|(_, entry)| entry.expires_at)
            .map(|(id, _)| id.clone())
        {
            markers.remove(&oldest);
        }
    }
    markers.insert(
        request_id.to_string(),
        RequestMarkerEntry {
            marker: RequestMarker::CancelledBeforeStart,
            expires_at: Instant::now() + REQUEST_MARKER_TTL,
        },
    );
}

fn reserve_request(request_id: &str) -> Result<Arc<OfficeRequestState>, String> {
    let mut active = active_requests().lock();
    let mut markers = request_markers().lock();
    prune_request_markers(&mut markers);
    if markers
        .get(request_id)
        .map(|entry| matches!(entry.marker, RequestMarker::CancelledBeforeStart))
        .unwrap_or(false)
    {
        return Err("该 requestId 已在任务启动前取消".into());
    }
    if active.contains_key(request_id) {
        return Err("相同 requestId 的 Office 任务仍在运行".into());
    }
    let state = Arc::new(OfficeRequestState::new());
    active.insert(request_id.to_string(), Arc::clone(&state));
    Ok(state)
}

fn release_request(request_id: &str) {
    active_requests().lock().remove(request_id);
}

fn cancel_request(request_id: &str) {
    let state = {
        let active = active_requests().lock();
        active.get(request_id).cloned()
    };
    if let Some(state) = state {
        state.cancelled.store(true, Ordering::Release);
        terminate_child(&state);
    } else {
        mark_cancelled_before_start(request_id);
    }
}

fn validate_request_id(request_id: &str) -> Result<(), String> {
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

/// Prepare the complete preview without blocking Tauri's command executor.
#[tauri::command]
pub async fn office_prepare(
    app: tauri::AppHandle,
    path: String,
    request_id: String,
) -> Result<OfficePreview, String> {
    validate_request_id(&request_id)?;
    let state = reserve_request(&request_id)?;
    let worker_request_id = request_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let cache_root = office_cache_root(&app)?;
        let resource_dir = app.path().resource_dir().ok();
        prepare_inner(
            &path,
            &worker_request_id,
            &cache_root,
            resource_dir.as_deref(),
            state,
        )
    })
    .await;
    release_request(&request_id);
    match result {
        Ok(result) => result,
        Err(error) => Err(format!("Office 后台任务失败：{error}")),
    }
}

/// Return the currently discoverable LibreOffice engine. Missing engines are
/// represented as a normal status value so the UI can show setup guidance.
#[tauri::command]
pub fn office_engine_status(app: tauri::AppHandle) -> Result<Value, String> {
    let resource_dir = app.path().resource_dir().ok();
    match resolve_engine(resource_dir.as_deref()) {
        Ok(engine) => Ok(json!({
            "available": true,
            "path": engine.executable.to_string_lossy(),
            "version": engine.version,
            "message": "已找到本机 LibreOffice；转换使用独立 profile，不执行文档宏。",
        })),
        Err(error) => Ok(json!({
            "available": false,
            "path": Value::Null,
            "version": Value::Null,
            "message": error,
        })),
    }
}

/// Cancel a conversion, kill its process group, and wait for the child.
#[tauri::command]
pub fn office_cancel(request_id: String) -> Result<(), String> {
    validate_request_id(&request_id)?;
    cancel_request(&request_id);
    Ok(())
}

fn office_cache_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|error| format!("无法确定 Office 私有缓存目录：{error}"))?;
    let root = base.join("office-preview");
    create_private_dir(&root).map_err(|error| format!("创建 Office 私有缓存目录失败：{error}"))?;
    Ok(root)
}

fn prepare_inner(
    path: &str,
    request_id: &str,
    cache_root: &Path,
    resource_dir: Option<&Path>,
    state: Arc<OfficeRequestState>,
) -> Result<OfficePreview, String> {
    let source = inspect_source(path)?;
    check_cancelled(&state)?;

    if source.extension == "pdf" {
        ensure_pdf(&source.path, "源 PDF")?;
        ensure_source_unchanged(&source)?;
        return Ok(OfficePreview {
            pdf_path: source.path.to_string_lossy().into_owned(),
            source_path: source.path.to_string_lossy().into_owned(),
            cached: false,
            engine: "原始 PDF".into(),
            worksheets: Vec::new(),
        });
    }

    let engine = resolve_engine(resource_dir)?;
    prepare_with_engine(path, request_id, cache_root, source, engine, state)
}

fn prepare_with_engine(
    _original_path: &str,
    _request_id: &str,
    cache_root: &Path,
    source: SourceFile,
    engine: OfficeEngine,
    state: Arc<OfficeRequestState>,
) -> Result<OfficePreview, String> {
    check_cancelled(&state)?;
    ensure_source_unchanged(&source)?;
    create_private_dir(cache_root).map_err(|error| format!("创建 Office 缓存目录失败：{error}"))?;

    let key = cache_key(&source, &engine);
    let lock = cache_lock(&key);
    let _cache_guard = lock.lock();
    let entry = cache_root.join(&key);
    prune_office_cache(cache_root, &key);
    if let Some(preview) = load_cached_preview(&entry, &source, &engine)? {
        return Ok(preview);
    }
    if entry.exists() {
        fs::remove_dir_all(&entry).map_err(|error| format!("清理损坏的 Office 缓存失败：{error}"))?;
    }

    let mut staging = StagingDir::new(cache_root)?;
    let profile = staging.path().join("profile");
    create_private_dir(&profile).map_err(|error| format!("创建 LibreOffice profile 失败：{error}"))?;
    write_safe_profile(&profile)?;

    let input = source.path.clone();

    let pdf_dir = staging.path().join("pdf");
    create_private_dir(&pdf_dir).map_err(|error| format!("创建 PDF staging 目录失败：{error}"))?;
    let pdf_filter = pdf_filter_for(&source.extension)?;
    let converted_pdf = convert_to_pdf(
        &engine,
        &input,
        &pdf_dir,
        &profile,
        pdf_filter,
        &state,
    )?;
    ensure_pdf(&converted_pdf, "LibreOffice PDF 输出")?;
    let final_pdf = staging.path().join("preview.pdf");
    fs::rename(&converted_pdf, &final_pdf)
        .map_err(|error| format!("发布 PDF staging 文件失败：{error}"))?;
    ensure_source_unchanged(&source)?;

    let mut worksheets = Vec::new();
    if matches!(source.extension.as_str(), "xls" | "xlsx" | "xlsm") {
        let (expected_names, hidden_sheet_names) = if matches!(source.extension.as_str(), "xlsx" | "xlsm") {
            let metadata = read_ooxml_sheet_metadata(&source.path)?;
            (Some(metadata.names), metadata.hidden)
        } else {
            // Legacy BIFF files do not expose workbook.xml. Convert a private
            // metadata copy first so hidden sheets are checked instead of
            // silently disappearing from the CSV result.
            let metadata_dir = staging.path().join("metadata");
            create_private_dir(&metadata_dir)
                .map_err(|error| format!("创建 XLS 元数据 staging 目录失败：{error}"))?;
            let metadata_xlsx = convert_to_xlsx(
                &engine,
                &source.path,
                &metadata_dir,
                &profile,
                &state,
            )?;
            let metadata = read_ooxml_sheet_metadata(&metadata_xlsx)?;
            (Some(metadata.names), metadata.hidden)
        };
        let values_dir = staging.path().join("values");
        let formulas_dir = staging.path().join("formulas");
        create_private_dir(&values_dir)
            .map_err(|error| format!("创建工作表值 staging 目录失败：{error}"))?;
        create_private_dir(&formulas_dir)
            .map_err(|error| format!("创建工作表公式 staging 目录失败：{error}"))?;

        let values = convert_to_csv(
            &engine,
            &source.path,
            &values_dir,
            &profile,
            CSV_VALUES_OPTIONS,
            &state,
        )?;
        ensure_source_unchanged(&source)?;
        let formula_values = convert_to_csv(
            &engine,
            &source.path,
            &formulas_dir,
            &profile,
            CSV_FORMULAS_OPTIONS,
            &state,
        )?;
        ensure_source_unchanged(&source)?;

        let names = expected_names.unwrap_or_else(|| values.names.clone());
        let value_paths = order_csv_paths(&values.paths, &names, &source.path)?;
        let formula_paths = order_csv_paths(&formula_values.paths, &names, &source.path)?;
        if value_paths.len() != names.len() || formula_paths.len() != names.len() {
            return Err(format!(
                "LibreOffice 未导出全部工作表：需要 {} 个，值文件 {} 个，公式文件 {} 个{}",
                names.len(),
                value_paths.len(),
                formula_paths.len(),
                if hidden_sheet_names.is_empty() {
                    "".to_string()
                } else {
                    format!(
                        "；隐藏工作表未被静默丢弃：{}",
                        hidden_sheet_names.join("、")
                    )
                }
            ));
        }
        for ((name, values_path), formulas_path) in names
            .into_iter()
            .zip(value_paths)
            .zip(formula_paths)
        {
            worksheets.push(OfficeSheet {
                name,
                values_path: relative_cache_path(&staging.path(), &values_path)?,
                formulas_path: Some(relative_cache_path(&staging.path(), &formulas_path)?),
            });
        }
    }

    ensure_source_unchanged(&source)?;
    let manifest = CacheManifest::from_preview(
        &source,
        &engine,
        &final_pdf,
        &worksheets,
        staging.path(),
    )?;
    write_manifest(staging.path(), &manifest)?;
    ensure_source_unchanged(&source)?;
    fs::rename(staging.path(), &entry)
        .map_err(|error| format!("原子发布 Office 缓存失败：{error}"))?;
    staging.disarm();
    ensure_source_unchanged(&source)?;

    load_cached_preview(&entry, &source, &engine)?
        .ok_or_else(|| "Office 缓存发布后校验失败".to_string())
        .map(|mut preview| {
            preview.cached = false;
            preview
        })
}

fn inspect_source(path: &str) -> Result<SourceFile, String> {
    if path.trim().is_empty() {
        return Err("Office 源文件路径不能为空".into());
    }
    let input = Path::new(path);
    let canonical = input
        .canonicalize()
        .map_err(|error| format!("读取 Office 源文件失败：{error}"))?;
    let metadata = fs::metadata(&canonical).map_err(|error| format!("读取 Office 源文件元信息失败：{error}"))?;
    if !metadata.is_file() {
        return Err("Office 预览只支持普通文件，不能读取目录或设备".into());
    }
    let extension = canonical
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(
        extension.as_str(),
        "doc" | "docx" | "ppt" | "pptx" | "xls" | "xlsx" | "xlsm" | "pdf"
    ) {
        return Err(format!(
            "不支持的 Office 预览类型 .{extension}；支持 DOC/DOCX、PPT/PPTX、XLS/XLSX/XLSM 和 PDF"
        ));
    }
    Ok(SourceFile {
        path: canonical,
        extension,
        fingerprint: fingerprint(&metadata),
    })
}

fn fingerprint(metadata: &fs::Metadata) -> FileFingerprint {
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    FileFingerprint {
        size: metadata.len(),
        modified_nanos,
    }
}

fn current_fingerprint(path: &Path) -> Result<FileFingerprint, String> {
    let metadata = fs::metadata(path).map_err(|error| format!("读取源文件元信息失败：{error}"))?;
    if !metadata.is_file() {
        return Err("源文件在转换期间不再是普通文件".into());
    }
    Ok(fingerprint(&metadata))
}

fn ensure_source_unchanged(source: &SourceFile) -> Result<(), String> {
    if current_fingerprint(&source.path)? != source.fingerprint {
        return Err("源文件在转换期间发生变化，已放弃预览缓存，请重试".into());
    }
    Ok(())
}

fn check_cancelled(state: &OfficeRequestState) -> Result<(), String> {
    if state.is_cancelled() {
        Err("Office 预览已取消".into())
    } else {
        Ok(())
    }
}

fn cache_key(source: &SourceFile, engine: &OfficeEngine) -> String {
    let mut hasher = Sha256::new();
    hasher.update(CACHE_SCHEMA.as_bytes());
    hasher.update([0]);
    hasher.update(source.path.to_string_lossy().as_bytes());
    hasher.update([0]);
    hasher.update(source.fingerprint.size.to_le_bytes());
    hasher.update(source.fingerprint.modified_nanos.to_le_bytes());
    hasher.update([0]);
    hasher.update(engine.cache_identity().as_bytes());
    format!("{:x}", hasher.finalize())
}

fn directory_size(path: &Path) -> u64 {
    WalkDir::new(path)
        .into_iter()
        .filter_map(Result::ok)
        .filter_map(|entry| entry.metadata().ok())
        .filter(|metadata| metadata.is_file())
        .fold(0u64, |total, metadata| total.saturating_add(metadata.len()))
}

fn prune_office_cache(root: &Path, current_key: &str) {
    let Ok(entries) = fs::read_dir(root) else { return };
    let now = std::time::SystemTime::now();
    let mut caches = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(metadata) = entry.metadata() else { continue };
        let modified = metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
        let age = now.duration_since(modified).unwrap_or_default();
        if name.starts_with(".staging-") {
            if age > MAX_OFFICE_STAGING_AGE {
                let _ = fs::remove_dir_all(&path);
            }
            continue;
        }
        if !metadata.is_dir() || name == current_key {
            continue;
        }
        let size = directory_size(&path);
        caches.push((modified, age, size, path));
    }
    caches.sort_by(|left, right| right.0.cmp(&left.0));
    let current_size = directory_size(&root.join(current_key));
    let mut total = current_size;
    for (_, age, size, path) in caches {
        if age > MAX_OFFICE_CACHE_AGE || total.saturating_add(size) > MAX_OFFICE_CACHE_BYTES {
            let _ = fs::remove_dir_all(path);
        } else {
            total = total.saturating_add(size);
        }
    }
}

fn create_private_dir(path: &Path) -> io::Result<()> {
    if path.exists() {
        if !path.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("不是目录：{}", path.display()),
            ));
        }
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = DirBuilder::new();
            builder.recursive(true).mode(0o700).create(path)?;
        }
        #[cfg(not(unix))]
        {
            let mut builder = DirBuilder::new();
            builder.recursive(true).create(path)?;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn make_private_file(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(file)
}

struct StagingDir {
    path: PathBuf,
    armed: bool,
}

impl StagingDir {
    fn new(root: &Path) -> Result<Self, String> {
        create_private_dir(root).map_err(|error| format!("创建 Office staging 根目录失败：{error}"))?;
        for _ in 0..32 {
            let id = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
            let path = root.join(format!(".staging-{}-{id}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => {
                    create_private_dir(&path)
                        .map_err(|error| format!("初始化 Office staging 目录失败：{error}"))?;
                    return Ok(Self { path, armed: true });
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(format!("创建 Office staging 目录失败：{error}")),
            }
        }
        Err("创建 Office staging 目录失败：重试次数耗尽".into())
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for StagingDir {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn write_safe_profile(profile: &Path) -> Result<(), String> {
    let user = profile.join("user");
    let config = user.join("registrymodifications.xcu");
    create_private_dir(&user).map_err(|error| format!("创建 LibreOffice user profile 失败：{error}"))?;
    let mut file = make_private_file(&config).map_err(|error| format!("写入 LibreOffice 安全配置失败：{error}"))?;
    file.write_all(
        br#"<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
    <prop oor:name="DisableOLEAutomation" oor:op="fuse"><value>true</value></prop>
  </item>
  <item oor:path="/org.openoffice.Office.Writer/Content/Update">
    <prop oor:name="Link" oor:op="fuse"><value>2</value></prop>
  </item>
  <item oor:path="/org.openoffice.Office.Calc/Content/Update">
    <prop oor:name="Link" oor:op="fuse"><value>2</value></prop>
  </item>
</oor:items>
"#,
    )
    .map_err(|error| format!("写入 LibreOffice 安全配置失败：{error}"))?;
    Ok(())
}

fn pdf_filter_for(extension: &str) -> Result<&'static str, String> {
    match extension {
        "doc" | "docx" => Ok("writer_pdf_Export"),
        "ppt" | "pptx" => Ok("impress_pdf_Export"),
        "xls" | "xlsx" | "xlsm" => Ok("calc_pdf_Export"),
        _ => Err(format!("没有为 .{extension} 配置 LibreOffice PDF filter")),
    }
}

fn resolve_engine(resource_dir: Option<&Path>) -> Result<OfficeEngine, String> {
    let candidates = engine_candidates(resource_dir);
    let mut probe_errors = Vec::new();
    for candidate in candidates {
        if !is_executable_file(&candidate) {
            continue;
        }
        match probe_engine_version(&candidate) {
            Ok(version) => {
                return Ok(OfficeEngine {
                    executable: candidate,
                    version,
                });
            }
            Err(error) => probe_errors.push(format!("{}：{error}", candidate.display())),
        }
    }
    let detail = if probe_errors.is_empty() {
        "没有找到可执行的 soffice".to_string()
    } else {
        format!("找到候选程序但版本探测失败：{}", probe_errors.join("；"))
    };
    Err(format!(
        "未找到可用的 LibreOffice/soffice（{detail}）。请安装 LibreOffice，或设置 ONEOMI_OFFICE_BIN，或将 LibreOffice.app 放入应用 Resources/office/。"
    ))
}

fn engine_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(configured) = std::env::var_os("ONEOMI_OFFICE_BIN") {
        candidates.push(PathBuf::from(configured));
    }
    if let Some(resource) = resource_dir {
        candidates.push(resource.join("office/LibreOffice.app/Contents/MacOS/soffice"));
        candidates.push(resource.join("LibreOffice.app/Contents/MacOS/soffice"));
        candidates.push(resource.join("office/soffice"));
    }
    candidates.push(PathBuf::from(
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    ));
    candidates.push(PathBuf::from(
        "/Applications/LibreOfficeDev.app/Contents/MacOS/soffice",
    ));
    if let Some(path) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path) {
            candidates.push(directory.join("soffice"));
        }
    }
    candidates.push(PathBuf::from("/usr/local/bin/soffice"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/soffice"));
    candidates.push(PathBuf::from("/usr/bin/soffice"));
    candidates.dedup();
    candidates
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn probe_engine_version(path: &Path) -> Result<String, String> {
    let mut command = Command::new(path);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    prepare_process_group(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动版本探测失败：{error}"))?;
    let stdout = child
        .stdout
        .take()
        .map(|reader| spawn_drain(reader, MAX_STDOUT_BYTES));
    let stderr = child
        .stderr
        .take()
        .map(|reader| spawn_drain(reader, MAX_STDERR_BYTES));
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < ENGINE_PROBE_TIMEOUT => {
                thread::sleep(Duration::from_millis(20));
            }
            Ok(None) => {
                kill_child(&mut child);
                let _ = child.wait();
                return Err("版本探测超时".into());
            }
            Err(error) => {
                kill_child(&mut child);
                let _ = child.wait();
                return Err(format!("等待版本探测失败：{error}"));
            }
        }
    };
    let stdout = join_drain(stdout);
    let stderr = join_drain(stderr);
    if !status.success() {
        return Err(format!(
            "退出码 {}：{}",
            status_code(&status),
            display_process_text(&stderr)
        ));
    }
    let version = String::from_utf8_lossy(&stdout)
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(sanitize_line)
        .filter(|line| !line.is_empty())
        .ok_or_else(|| "版本探测没有输出版本号".to_string())?;
    Ok(version)
}

struct ProcessOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

enum WaitOutcome {
    Exited(ExitStatus),
    Cancelled,
    TimedOut,
    Failed(String),
}

fn run_soffice(
    engine: &OfficeEngine,
    input: &Path,
    output_dir: &Path,
    profile: &Path,
    convert_to: String,
    state: &Arc<OfficeRequestState>,
) -> Result<ProcessOutput, String> {
    check_cancelled(state)?;
    let mut command = Command::new(&engine.executable);
    command
        .arg("--headless")
        .arg("--invisible")
        .arg("--nologo")
        .arg("--nodefault")
        .arg("--norestore")
        .arg("--nolockcheck")
        .arg("--nofirststartwizard")
        .arg(format!("-env:UserInstallation={}", file_url(profile)))
        .arg("--convert-to")
        .arg(convert_to)
        .arg("--outdir")
        .arg(output_dir)
        .arg(input)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    prepare_process_group(&mut command);

    let (stdout, stderr) = {
        let mut child_slot = state.child.lock();
        if state.is_cancelled() {
            return Err("Office 预览已取消".into());
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("启动 LibreOffice 失败：{error}"))?;
        let stdout = child
            .stdout
            .take()
            .map(|reader| spawn_drain(reader, MAX_STDOUT_BYTES));
        let stderr = child
            .stderr
            .take()
            .map(|reader| spawn_drain(reader, MAX_STDERR_BYTES));
        *child_slot = Some(child);
        (stdout, stderr)
    };

    let outcome = wait_for_child(state, OFFICE_TIMEOUT);
    let stdout = join_drain(stdout);
    let stderr = join_drain(stderr);
    match outcome {
        WaitOutcome::Exited(status) => Ok(ProcessOutput {
            status,
            stdout,
            stderr,
        }),
        WaitOutcome::Cancelled => Err("Office 预览已取消".into()),
        WaitOutcome::TimedOut => Err(format!(
            "LibreOffice 转换超过 {} 秒，已终止",
            OFFICE_TIMEOUT.as_secs()
        )),
        WaitOutcome::Failed(error) => Err(format!("等待 LibreOffice 失败：{error}")),
    }
}

fn wait_for_child(state: &Arc<OfficeRequestState>, timeout: Duration) -> WaitOutcome {
    let started = Instant::now();
    loop {
        if state.is_cancelled() {
            terminate_child(state);
            return WaitOutcome::Cancelled;
        }
        let poll = {
            let mut child_slot = state.child.lock();
            let Some(child) = child_slot.as_mut() else {
                return if state.is_cancelled() {
                    WaitOutcome::Cancelled
                } else {
                    WaitOutcome::Failed("转换子进程句柄丢失".into())
                };
            };
            match child.try_wait() {
                Ok(Some(status)) => {
                    child_slot.take();
                    Ok(Some(status))
                }
                Ok(None) => Ok(None),
                Err(error) => Err(error.to_string()),
            }
        };
        match poll {
            Ok(Some(status)) => return WaitOutcome::Exited(status),
            Ok(None) => {}
            Err(error) => {
                state.cancelled.store(true, Ordering::Release);
                terminate_child(state);
                return WaitOutcome::Failed(error);
            }
        }
        if started.elapsed() >= timeout {
            state.cancelled.store(true, Ordering::Release);
            terminate_child(state);
            return WaitOutcome::TimedOut;
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn terminate_child(state: &OfficeRequestState) {
    let mut child_slot = state.child.lock();
    if let Some(child) = child_slot.as_mut() {
        kill_child(child);
        let _ = child.wait();
        *child_slot = None;
    }
}

fn kill_child(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // The process group is created by prepare_process_group, so this
            // cannot kill another LibreOffice request.
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
}

#[cfg(unix)]
fn prepare_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(not(unix))]
fn prepare_process_group(_command: &mut Command) {}

fn spawn_drain<R>(mut reader: R, limit: usize) -> mpsc::Receiver<Vec<u8>>
where
    R: Read + Send + 'static,
{
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::new();
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    if output.len() < limit {
                        let remaining = limit - output.len();
                        output.extend_from_slice(&buffer[..count.min(remaining)]);
                    }
                }
                Err(_) => break,
            }
        }
        let _ = sender.send(output);
    });
    receiver
}

fn join_drain(receiver: Option<mpsc::Receiver<Vec<u8>>>) -> Vec<u8> {
    receiver
        .and_then(|receiver| receiver.recv_timeout(PIPE_JOIN_TIMEOUT).ok())
        .unwrap_or_default()
}

fn convert_to_pdf(
    engine: &OfficeEngine,
    input: &Path,
    output_dir: &Path,
    profile: &Path,
    filter: &str,
    state: &Arc<OfficeRequestState>,
) -> Result<PathBuf, String> {
    let process = run_soffice(
        engine,
        input,
        output_dir,
        profile,
        format!("pdf:{filter}"),
        state,
    )?;
    if !process.status.success() {
        return Err(conversion_error("PDF", &process));
    }
    find_single_output(output_dir, "pdf", "LibreOffice 没有生成 PDF")
}

fn convert_to_xlsx(
    engine: &OfficeEngine,
    input: &Path,
    output_dir: &Path,
    profile: &Path,
    state: &Arc<OfficeRequestState>,
) -> Result<PathBuf, String> {
    let process = run_soffice(
        engine,
        input,
        output_dir,
        profile,
        "xlsx:Calc MS Excel 2007 XML".into(),
        state,
    )?;
    if !process.status.success() {
        return Err(conversion_error("XLS 元数据", &process));
    }
    find_single_output(output_dir, "xlsx", "LibreOffice 没有生成 XLSX 元数据副本")
}

struct CsvExport {
    paths: Vec<PathBuf>,
    names: Vec<String>,
}

fn convert_to_csv(
    engine: &OfficeEngine,
    input: &Path,
    output_dir: &Path,
    profile: &Path,
    options: &str,
    state: &Arc<OfficeRequestState>,
) -> Result<CsvExport, String> {
    let process = run_soffice(
        engine,
        input,
        output_dir,
        profile,
        format!("csv:Text - txt - csv (StarCalc):{options}"),
        state,
    )?;
    if !process.status.success() {
        return Err(conversion_error("CSV", &process));
    }
    let paths = collect_csv_outputs(output_dir, &process)?;
    if paths.is_empty() {
        return Err(format!(
            "LibreOffice 没有生成工作表 CSV：{}",
            display_process_text(&process.stderr)
        ));
    }
    let names = names_from_csv_output(&paths, &process, input);
    Ok(CsvExport { paths, names })
}

fn conversion_error(kind: &str, process: &ProcessOutput) -> String {
    format!(
        "LibreOffice {} 转换失败（退出码 {}）：{}",
        kind,
        status_code(&process.status),
        display_process_text(&process.stderr)
    )
}

fn find_single_output(dir: &Path, extension: &str, missing: &str) -> Result<PathBuf, String> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).map_err(|error| format!("读取 LibreOffice 输出失败：{error}"))? {
        let entry = entry.map_err(|error| format!("读取 LibreOffice 输出失败：{error}"))?;
        let path = entry.path();
        if path.is_file()
            && path
                .extension()
                .and_then(|value| value.to_str())
                .map(|value| value.eq_ignore_ascii_case(extension))
                .unwrap_or(false)
        {
            files.push(path);
        }
    }
    files.sort();
    files.into_iter().next().ok_or_else(|| missing.to_string())
}

fn collect_csv_outputs(dir: &Path, process: &ProcessOutput) -> Result<Vec<PathBuf>, String> {
    let mut all = Vec::new();
    for entry in fs::read_dir(dir).map_err(|error| format!("读取工作表 CSV 目录失败：{error}"))? {
        let entry = entry.map_err(|error| format!("读取工作表 CSV 目录失败：{error}"))?;
        let path = entry.path();
        if path.is_file()
            && path
                .extension()
                .and_then(|value| value.to_str())
                .map(|value| value.eq_ignore_ascii_case("csv"))
                .unwrap_or(false)
        {
            all.push(path);
        }
    }
    all.sort();
    let mut ordered = Vec::new();
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&process.stdout),
        String::from_utf8_lossy(&process.stderr)
    );
    for line in text.lines() {
        let Some((_, target)) = line.split_once(" -> ") else {
            continue;
        };
        let target = PathBuf::from(target.trim());
        if target.extension().and_then(|value| value.to_str()) != Some("csv")
            || !target.is_file()
            || !all.iter().any(|path| path == &target)
        {
            continue;
        }
        if !ordered.iter().any(|path: &PathBuf| path == &target) {
            ordered.push(target);
        }
    }
    for path in all {
        if !ordered.iter().any(|item| item == &path) {
            ordered.push(path);
        }
    }
    Ok(ordered)
}

fn names_from_csv_output(paths: &[PathBuf], process: &ProcessOutput, input: &Path) -> Vec<String> {
    let mut names = Vec::new();
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&process.stdout),
        String::from_utf8_lossy(&process.stderr)
    );
    for line in text.lines() {
        let Some((prefix, target)) = line.split_once(" -> ") else {
            continue;
        };
        let target = PathBuf::from(target.trim());
        if !paths.iter().any(|path| path == &target) {
            continue;
        }
        if let Some(name) = prefix.strip_prefix("Writing sheet ") {
            names.push(name.trim().to_string());
        }
    }
    if names.len() == paths.len() {
        return names;
    }
    let source_stem = input
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    paths
        .iter()
        .map(|path| {
            let stem = path.file_stem().and_then(|value| value.to_str()).unwrap_or("Sheet");
            stem.strip_prefix(&format!("{source_stem}-"))
                .unwrap_or(stem)
                .to_string()
        })
        .collect()
}

fn order_csv_paths(paths: &[PathBuf], names: &[String], input: &Path) -> Result<Vec<PathBuf>, String> {
    if paths.len() != names.len() {
        return Err(format!(
            "LibreOffice 导出的工作表数量不一致：名称 {} 个，CSV {} 个（源：{}）",
            names.len(),
            paths.len(),
            input.display()
        ));
    }
    let stem = input.file_stem().and_then(|value| value.to_str()).unwrap_or_default();
    let mut remaining: Vec<PathBuf> = paths.to_vec();
    let mut ordered = Vec::with_capacity(paths.len());
    for name in names {
        let suffix = format!("{stem}-{name}");
        let index = remaining.iter().position(|path| {
            path.file_stem()
                .and_then(|value| value.to_str())
                .map(|value| value == suffix || value.ends_with(&format!("-{name}")))
                .unwrap_or(false)
        });
        let Some(index) = index.or_else(|| (!remaining.is_empty()).then_some(0)) else {
            return Err("LibreOffice 工作表 CSV 顺序解析失败".into());
        };
        ordered.push(remaining.remove(index));
    }
    Ok(ordered)
}

fn relative_cache_path(staging: &Path, path: &Path) -> Result<String, String> {
    let relative = path
        .strip_prefix(staging)
        .map_err(|_| format!("CSV 输出越过 Office staging 目录：{}", path.display()))?;
    if relative.components().any(|component| matches!(component, Component::ParentDir)) {
        return Err("CSV 输出路径包含非法 ..".into());
    }
    Ok(relative.to_string_lossy().into_owned())
}

#[derive(Debug, Serialize, Deserialize)]
struct CacheManifest {
    schema: String,
    source_path: String,
    source_size: u64,
    source_modified_nanos: u128,
    engine_path: String,
    engine_version: String,
    pdf_path: String,
    worksheets: Vec<ManifestSheet>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ManifestSheet {
    name: String,
    values_path: String,
    formulas_path: Option<String>,
}

impl CacheManifest {
    fn from_preview(
        source: &SourceFile,
        engine: &OfficeEngine,
        pdf_path: &Path,
        worksheets: &[OfficeSheet],
        staging: &Path,
    ) -> Result<Self, String> {
        let engine_path = engine
            .executable
            .canonicalize()
            .unwrap_or_else(|_| engine.executable.clone())
            .to_string_lossy()
            .into_owned();
        let sheets = worksheets
            .iter()
            .map(|sheet| ManifestSheet {
                name: sheet.name.clone(),
                values_path: sheet.values_path.clone(),
                formulas_path: sheet.formulas_path.clone(),
            })
            .collect();
        Ok(Self {
            schema: CACHE_SCHEMA.into(),
            source_path: source.path.to_string_lossy().into_owned(),
            source_size: source.fingerprint.size,
            source_modified_nanos: source.fingerprint.modified_nanos,
            engine_path,
            engine_version: engine.version.clone(),
            pdf_path: relative_cache_path(staging, pdf_path)?,
            worksheets: sheets,
        })
    }
}

fn write_manifest(staging: &Path, manifest: &CacheManifest) -> Result<(), String> {
    let destination = staging.join("manifest.json");
    let temporary = staging.join("manifest.json.tmp");
    let data = serde_json::to_vec_pretty(manifest).map_err(|error| format!("序列化 Office 缓存清单失败：{error}"))?;
    let mut file = make_private_file(&temporary).map_err(|error| format!("写 Office 缓存清单失败：{error}"))?;
    file.write_all(&data).map_err(|error| format!("写 Office 缓存清单失败：{error}"))?;
    file.sync_all().map_err(|error| format!("同步 Office 缓存清单失败：{error}"))?;
    drop(file);
    fs::rename(&temporary, &destination).map_err(|error| format!("发布 Office 缓存清单失败：{error}"))
}

fn load_cached_preview(
    entry: &Path,
    source: &SourceFile,
    engine: &OfficeEngine,
) -> Result<Option<OfficePreview>, String> {
    let manifest_path = entry.join("manifest.json");
    let raw = match fs::read_to_string(&manifest_path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取 Office 缓存清单失败：{error}")),
    };
    let manifest: CacheManifest = match serde_json::from_str(&raw) {
        Ok(manifest) => manifest,
        Err(_) => return Ok(None),
    };
    let engine_path = engine
        .executable
        .canonicalize()
        .unwrap_or_else(|_| engine.executable.clone())
        .to_string_lossy()
        .into_owned();
    if manifest.schema != CACHE_SCHEMA
        || manifest.source_path != source.path.to_string_lossy()
        || manifest.source_size != source.fingerprint.size
        || manifest.source_modified_nanos != source.fingerprint.modified_nanos
        || manifest.engine_path != engine_path
        || manifest.engine_version != engine.version
    {
        return Ok(None);
    }
    let pdf_path = match cache_relative_path(entry, &manifest.pdf_path) {
        Ok(path) => path,
        Err(_) => return Ok(None),
    };
    if !pdf_path.is_file() || !is_pdf(&pdf_path)? {
        return Ok(None);
    }
    let mut worksheets = Vec::with_capacity(manifest.worksheets.len());
    for sheet in manifest.worksheets {
        let values_path = match cache_relative_path(entry, &sheet.values_path) {
            Ok(path) => path,
            Err(_) => return Ok(None),
        };
        if !values_path.is_file() {
            return Ok(None);
        }
        let formulas_path = match sheet.formulas_path {
            Some(path) => {
                let path = match cache_relative_path(entry, &path) {
                    Ok(path) => path,
                    Err(_) => return Ok(None),
                };
                if !path.is_file() {
                    return Ok(None);
                }
                Some(path.to_string_lossy().into_owned())
            }
            None => None,
        };
        worksheets.push(OfficeSheet {
            name: sheet.name,
            values_path: values_path.to_string_lossy().into_owned(),
            formulas_path,
        });
    }
    Ok(Some(OfficePreview {
        pdf_path: pdf_path.to_string_lossy().into_owned(),
        source_path: source.path.to_string_lossy().into_owned(),
        cached: true,
        engine: engine.description(),
        worksheets,
    }))
}

fn cache_relative_path(entry: &Path, relative: &str) -> Result<PathBuf, String> {
    let relative_path = Path::new(relative);
    if relative_path.is_absolute()
        || relative_path
            .components()
            .any(|component| matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
    {
        return Err("Office 缓存清单包含越界路径".into());
    }
    let path = entry.join(relative_path);
    if !path.starts_with(entry) {
        return Err("Office 缓存路径越界".into());
    }
    Ok(path)
}

fn ensure_pdf(path: &Path, label: &str) -> Result<(), String> {
    if !path.is_file() {
        return Err(format!("{label}不存在：{}", path.display()));
    }
    if !is_pdf(path)? {
        return Err(format!("{label}无效：缺少 %PDF 签名"));
    }
    Ok(())
}

fn is_pdf(path: &Path) -> Result<bool, String> {
    let mut file = File::open(path).map_err(|error| format!("读取 PDF 签名失败：{error}"))?;
    let mut signature = [0u8; 5];
    if file.read_exact(&mut signature).is_err() {
        return Ok(false);
    }
    Ok(&signature == b"%PDF-")
}

struct OoxmlSheetMetadata {
    names: Vec<String>,
    hidden: Vec<String>,
}

fn read_ooxml_sheet_metadata(path: &Path) -> Result<OoxmlSheetMetadata, String> {
    let file = File::open(path).map_err(|error| format!("打开 XLSX 工作簿失败：{error}"))?;
    let mut archive = ZipArchive::new(file).map_err(|error| format!("读取 XLSX 压缩包失败：{error}"))?;
    let workbook = archive
        .by_name("xl/workbook.xml")
        .map_err(|error| format!("XLSX 缺少 xl/workbook.xml：{error}"))?;
    let mut bytes = Vec::new();
    workbook
        .take(MAX_WORKBOOK_XML_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取 XLSX 工作簿元数据失败：{error}"))?;
    if bytes.len() > MAX_WORKBOOK_XML_BYTES {
        return Err(format!(
            "XLSX 工作簿元数据超过 {} MB 上限",
            MAX_WORKBOOK_XML_BYTES / 1024 / 1024
        ));
    }
    let xml = String::from_utf8(bytes)
        .map_err(|error| format!("XLSX 工作簿元数据不是有效 UTF-8：{error}"))?;
    parse_sheet_metadata(&xml)
}

fn parse_sheet_metadata(xml: &str) -> Result<OoxmlSheetMetadata, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut names = Vec::new();
    let mut hidden = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) | Ok(Event::Empty(event))
                if event.local_name().as_ref() == "sheet" =>
            {
                let name = xml_attribute(&event, "name")?
                    .ok_or_else(|| "XLSX 工作表缺少 name".to_string())?;
                if name.is_empty() {
                    return Err("XLSX 工作表名称为空".into());
                }
                if matches!(
                    xml_attribute(&event, "state")?.as_deref(),
                    Some("hidden") | Some("veryHidden")
                ) {
                    hidden.push(name.clone());
                }
                names.push(name);
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => return Err(format!("解析 XLSX 工作簿元数据失败：{error}")),
        }
    }
    if names.is_empty() {
        return Err("XLSX 没有可导出的工作表".into());
    }
    Ok(OoxmlSheetMetadata { names, hidden })
}

fn xml_attribute(
    event: &quick_xml::events::BytesStart<'_>,
    wanted: &str,
) -> Result<Option<String>, String> {
    for attribute in event.attributes().with_checks(false) {
        let attribute = attribute.map_err(|error| format!("读取 XML 属性失败：{error}"))?;
        if attribute.key.local_name().as_ref() == wanted {
            return attribute
                .normalized_value(XmlVersion::Implicit1_0)
                .map(|value| Some(value.into_owned()))
                .map_err(|error| format!("解码 XML 属性失败：{error}"));
        }
    }
    Ok(None)
}

fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy();
    let mut encoded = String::with_capacity(text.len() + 8);
    for byte in text.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b':' | b'-' | b'_' | b'.' | b'~') {
            encoded.push(*byte as char);
        } else {
            encoded.push('%');
            encoded.push(hex_upper(byte >> 4));
            encoded.push(hex_upper(byte & 0x0f));
        }
    }
    format!("file://{encoded}")
}

fn hex_upper(value: u8) -> char {
    match value {
        0..=9 => (b'0' + value) as char,
        _ => (b'A' + value - 10) as char,
    }
}

fn status_code(status: &ExitStatus) -> String {
    status
        .code()
        .map(|code| code.to_string())
        .unwrap_or_else(|| "signal".into())
}

fn sanitize_line(line: &str) -> String {
    line.chars()
        .filter(|character| !character.is_control())
        .take(256)
        .collect::<String>()
        .trim()
        .to_string()
}

fn display_process_text(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let text = text.lines().map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        "没有可读的 LibreOffice 错误输出".into()
    } else {
        text.chars().take(1000).collect()
    }
}

// ---------- tests ----------

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn test_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "oneomi-office-{label}-{}-{}",
            std::process::id(),
            NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        create_private_dir(&root).unwrap();
        root
    }

    fn fake_engine(root: &Path, counter: &Path, sleep_seconds: u32) -> OfficeEngine {
        let executable = root.join("fake-soffice.sh");
        let counter_path = counter.to_string_lossy();
        let script = format!(
            r##"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Fake LibreOffice 1.0"
  exit 0
fi
printf 'x' >> "{counter_path}"
if [ "{sleep_seconds}" -gt 0 ]; then sleep "{sleep_seconds}"; fi
outdir=""
convert=""
last=""
previous=""
for arg in "$@"; do
  if [ "$previous" = "--outdir" ]; then outdir="$arg"; fi
  if [ "$previous" = "--convert-to" ]; then convert="$arg"; fi
  previous="$arg"
  last="$arg"
done
base=$(basename "$last")
stem=${{base%.*}}
mkdir -p "$outdir"
case "$convert" in
  pdf:*) printf '%%PDF-1.7\n' > "$outdir/$stem.pdf" ;;
  csv:*)
    printf 'name,value\nalpha,1\n' > "$outdir/$stem-First.csv"
    printf 'name,value\nbeta,2\n' > "$outdir/$stem-Second.csv"
    echo "Writing sheet First -> $outdir/$stem-First.csv"
    echo "Writing sheet Second -> $outdir/$stem-Second.csv"
    ;;
esac
exit 0
"##,
            sleep_seconds = sleep_seconds
        );
        fs::write(&executable, script).unwrap();
        let mut permissions = fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(&executable, permissions).unwrap();
        OfficeEngine {
            executable,
            version: "Fake LibreOffice 1.0".into(),
        }
    }

    fn fake_source(root: &Path, extension: &str) -> PathBuf {
        let path = root.join(format!("input.{extension}"));
        fs::write(&path, b"office fixture").unwrap();
        path
    }

    #[test]
    fn cache_hit_reuses_complete_preview_and_source_mutation_invalidates_it() {
        let root = test_root("cache");
        let source_root = root.join("source");
        create_private_dir(&source_root).unwrap();
        let source = fake_source(&source_root, "docx");
        let counter = root.join("counter");
        fs::write(&counter, b"").unwrap();
        let engine = fake_engine(&root, &counter, 0);
        let state = Arc::new(OfficeRequestState::new());
        let first = prepare_with_engine(
            &source.to_string_lossy(),
            "cache-1",
            &root.join("cache"),
            inspect_source(&source.to_string_lossy()).unwrap(),
            engine.clone(),
            Arc::clone(&state),
        )
        .unwrap();
        assert!(!first.cached);
        assert!(first.pdf_path.ends_with("preview.pdf"));
        assert_eq!(fs::read(&counter).unwrap().len(), 1);

        let second = prepare_with_engine(
            &source.to_string_lossy(),
            "cache-2",
            &root.join("cache"),
            inspect_source(&source.to_string_lossy()).unwrap(),
            engine.clone(),
            Arc::clone(&state),
        )
        .unwrap();
        assert!(second.cached);
        assert_eq!(fs::read(&counter).unwrap().len(), 1);

        fs::OpenOptions::new()
            .append(true)
            .open(&source)
            .unwrap()
            .write_all(b"changed")
            .unwrap();
        let third = prepare_with_engine(
            &source.to_string_lossy(),
            "cache-3",
            &root.join("cache"),
            inspect_source(&source.to_string_lossy()).unwrap(),
            engine,
            Arc::clone(&state),
        )
        .unwrap();
        assert!(!third.cached);
        assert_eq!(fs::read(&counter).unwrap().len(), 2);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn cancellation_kills_mock_process_and_does_not_publish_cache() {
        let root = test_root("cancel");
        let source = fake_source(&root, "docx");
        let counter = root.join("counter");
        fs::write(&counter, b"").unwrap();
        let engine = fake_engine(&root, &counter, 30);
        let cache = root.join("cache");
        let state = reserve_request("cancel-office-test").unwrap();
        let worker_state = Arc::clone(&state);
        let worker_engine = engine.clone();
        let worker_source = inspect_source(&source.to_string_lossy()).unwrap();
        let worker_cache = cache.clone();
        let handle = thread::spawn(move || {
            prepare_with_engine(
                &source.to_string_lossy(),
                "cancel-office-test",
                &worker_cache,
                worker_source,
                worker_engine,
                worker_state,
            )
        });
        let started = Instant::now();
        while state.child.lock().is_none() {
            assert!(started.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(10));
        }
        cancel_request("cancel-office-test");
        let error = handle.join().unwrap().unwrap_err();
        assert!(error.contains("取消"));
        assert!(!cache.exists() || fs::read_dir(&cache).unwrap().next().is_none());
        release_request("cancel-office-test");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn csv_formula_filter_uses_formula_token_and_all_sheet_token() {
        assert_eq!(CSV_VALUES_OPTIONS.split(',').count(), 12);
        assert_eq!(CSV_FORMULAS_OPTIONS.split(',').count(), 12);
        assert_eq!(CSV_VALUES_OPTIONS.split(',').nth(11), Some("-1"));
        assert_eq!(CSV_FORMULAS_OPTIONS.split(',').nth(9), Some("true"));
    }

    #[test]
    fn hidden_ooxml_sheets_are_part_of_metadata_contract() {
        let xml = r#"<workbook xmlns:r="urn:rel"><sheets><sheet name="Visible" sheetId="1" r:id="r1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="r2"/><sheet name="VeryHidden" sheetId="3" state="veryHidden" r:id="r3"/></sheets></workbook>"#;
        let metadata = parse_sheet_metadata(xml).unwrap();
        assert_eq!(metadata.names, ["Visible", "Hidden", "VeryHidden"]);
        assert_eq!(metadata.hidden, ["Hidden", "VeryHidden"]);
    }

    #[test]
    fn generated_pdf_signature_is_required() {
        let root = test_root("pdf");
        let valid = root.join("valid.pdf");
        fs::write(&valid, b"%PDF-1.7\n").unwrap();
        ensure_pdf(&valid, "test").unwrap();
        let invalid = root.join("invalid.pdf");
        fs::write(&invalid, b"not a pdf").unwrap();
        assert!(ensure_pdf(&invalid, "test").is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn cache_lock_reuses_live_locks_and_prunes_dead_entries() {
        let key = format!("office-weak-test-{}", NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed));
        {
            let first = cache_lock(&key);
            let second = cache_lock(&key);
            assert!(Arc::ptr_eq(&first, &second), "同一 key 的活锁必须复用");
        }
        let trigger = cache_lock("office-weak-test-trigger");
        assert!(!cache_locks().lock().contains_key(&key), "释放后的死条目应被清除");
        drop(trigger);
    }
}

