//! 自动更新（2.0 I5）：检查、下载、校验签名、交给系统安装。
//!
//! 更新源与公钥在**构建时**写入：环境变量 `ONEOMI_UPDATE_URL`（清单地址，https；本机回环地址可用 http，
//! 供本地测试）与 `ONEOMI_UPDATE_PUBKEY`（Ed25519 公钥，32 字节的 base64）。两个都没有时，
//! 更新功能关闭，界面说明「这个版本没有配置更新源」。公钥不能在运行时修改：改了它，
//! 谁都可以给你推送安装包。
//!
//! 隐私：只对清单地址发一个 GET，不带查询参数、Cookie 或任何能区分用户的信息；
//! User-Agent 固定为 `OneOmi-Updater`，不带版本号。下载地址来自签过名的清单。
//!
//! 清单格式（`scripts/update-manifest.mjs` 生成）：
//! ```json
//! { "version": "2.0.1", "notes": "…", "pubDate": "2026-12-01",
//!   "platforms": { "darwin-aarch64": { "url": "https://…/OneOmi_2.0.1_aarch64.dmg",
//!                                      "size": 123, "sha256": "…", "signature": "base64" } } }
//! ```
//! 签名覆盖 `oneomi-update-v1\n<平台>\n<版本>\n<字节数>\n<sha256>\n`：清单被替换、文件被替换、
//! 旧版本被当成新版本推送，签名都对不上。
//!
//! 安装：校验通过后把安装包交给系统。macOS 打开 .dmg，用户把 OneOmi 拖到「应用程序」替换旧版；
//! Windows 运行安装程序（.msi 或 .exe）。不在后台静默替换正在运行的应用。

use base64::Engine;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Emitter;

const BUILD_URL: Option<&str> = option_env!("ONEOMI_UPDATE_URL");
const BUILD_PUBKEY: Option<&str> = option_env!("ONEOMI_UPDATE_PUBKEY");
const USER_AGENT: &str = "OneOmi-Updater";
const SIGNATURE_DOMAIN: &str = "oneomi-update-v1";
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_PACKAGE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const UPDATES_DIR: &str = "updates";
const VERIFIED_FILE: &str = "verified.json";
pub const PROGRESS_EVENT: &str = "oneomi://update-progress";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpdateConfig {
    pub url: String,
    pub pubkey: [u8; 32],
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformAsset {
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub signature: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    pub platforms: HashMap<String, PlatformAsset>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub size: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    pub configured: bool,
    pub current: String,
    pub platform: String,
    /// 比当前新、且签名有效的版本；没有新版本时为 None。
    pub update: Option<UpdateInfo>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedUpdate {
    pub version: String,
    pub path: String,
    pub size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct VerifiedRecord {
    version: String,
    platform: String,
    file: String,
    asset: PlatformAsset,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    downloaded: u64,
    total: u64,
}

// ───────────────────────── 命令 ─────────────────────────

#[tauri::command(async)]
pub fn update_check() -> Result<UpdateCheck, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let platform = platform_key();
    let Some(config) = build_config()? else {
        return Ok(UpdateCheck { configured: false, current, platform, update: None });
    };
    let manifest = fetch_manifest(&config)?;
    let update = newer_asset(&config, &manifest, &platform, &current)?
        .map(|asset| UpdateInfo { version: manifest.version.clone(), notes: manifest.notes.clone(), pub_date: manifest.pub_date.clone(), size: asset.size });
    Ok(UpdateCheck { configured: true, current, platform, update })
}

/// 重新取清单、校验签名后再下载。不接受前端传来的地址或校验值。
#[tauri::command(async)]
pub fn update_download(app: tauri::AppHandle, version: String) -> Result<DownloadedUpdate, String> {
    let config = build_config()?.ok_or("这个版本没有配置更新源")?;
    let manifest = fetch_manifest(&config)?;
    let platform = platform_key();
    if manifest.version != version {
        return Err(format!("更新清单已变为 {}，请重新检查更新", manifest.version));
    }
    let asset = newer_asset(&config, &manifest, &platform, env!("CARGO_PKG_VERSION"))?
        .ok_or("没有比当前更新的版本")?
        .clone();
    let dir = crate::paths::data_dir()?.join(UPDATES_DIR).join(safe_component(&version)?);
    let emit = |downloaded: u64, total: u64| {
        let _ = app.emit(PROGRESS_EVENT, Progress { downloaded, total });
    };
    download_verified(&dir, &platform, &version, &asset, &emit)
}

/// 安装前再按签过名的记录核对一次文件，然后交给系统。
#[tauri::command(async)]
pub fn update_install(version: String) -> Result<String, String> {
    let config = build_config()?.ok_or("这个版本没有配置更新源")?;
    let dir = crate::paths::data_dir()?.join(UPDATES_DIR).join(safe_component(&version)?);
    let path = verified_package(&config, &dir, &version, &platform_key())?;
    open_installer(&path)?;
    Ok(path.display().to_string())
}

// ───────────────────────── 配置与清单 ─────────────────────────

fn build_config() -> Result<Option<UpdateConfig>, String> {
    parse_config(BUILD_URL, BUILD_PUBKEY)
}

/// 两项都没有：关闭。只有一项：构建配置错误，报出来而不是悄悄关闭。
pub fn parse_config(url: Option<&str>, pubkey: Option<&str>) -> Result<Option<UpdateConfig>, String> {
    let url = url.map(str::trim).filter(|value| !value.is_empty());
    let pubkey = pubkey.map(str::trim).filter(|value| !value.is_empty());
    let (url, pubkey) = match (url, pubkey) {
        (None, None) => return Ok(None),
        (Some(url), Some(pubkey)) => (url, pubkey),
        _ => return Err("更新源配置不完整：ONEOMI_UPDATE_URL 与 ONEOMI_UPDATE_PUBKEY 必须同时提供".into()),
    };
    check_url(url)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(pubkey)
        .map_err(|_| "更新公钥不是有效的 base64".to_string())?;
    let pubkey: [u8; 32] = bytes.try_into().map_err(|_| "更新公钥必须是 32 字节的 Ed25519 公钥".to_string())?;
    Ok(Some(UpdateConfig { url: url.to_string(), pubkey }))
}

/// 只接受 https；本机回环地址可以用 http，方便本地测试更新源。
pub fn check_url(url: &str) -> Result<(), String> {
    if url.starts_with("https://") && url.len() > "https://".len() {
        return Ok(());
    }
    let loopback = ["http://127.0.0.1:", "http://127.0.0.1/", "http://localhost:", "http://localhost/", "http://[::1]:", "http://[::1]/"];
    if loopback.iter().any(|prefix| url.starts_with(prefix)) {
        return Ok(());
    }
    Err(format!("更新地址必须使用 https：{url}"))
}

pub fn platform_key() -> String {
    let os = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };
    format!("{os}-{}", std::env::consts::ARCH)
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(timeout))
        .build()
        .new_agent()
}

fn fetch_manifest(config: &UpdateConfig) -> Result<Manifest, String> {
    let mut response = agent(MANIFEST_TIMEOUT)
        .get(&config.url)
        .header("user-agent", USER_AGENT)
        .header("accept", "application/json")
        .call()
        .map_err(|error| format!("无法连接更新源：{error}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("更新源返回 HTTP {status}"));
    }
    let text = response
        .body_mut()
        .with_config()
        .limit(MAX_MANIFEST_BYTES)
        .read_to_string()
        .map_err(|_| "读取更新清单失败或清单过大".to_string())?;
    serde_json::from_str(&text).map_err(|_| "更新清单格式无效".to_string())
}

pub fn signed_message(platform: &str, version: &str, size: u64, sha256: &str) -> String {
    format!("{SIGNATURE_DOMAIN}\n{platform}\n{version}\n{size}\n{sha256}\n")
}

pub fn verify_signature(pubkey: &[u8; 32], message: &str, signature: &str) -> bool {
    let Ok(signature) = base64::engine::general_purpose::STANDARD.decode(signature.trim()) else { return false };
    UnparsedPublicKey::new(&ED25519, pubkey).verify(message.as_bytes(), &signature).is_ok()
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// 本平台的安装包：版本比当前新，字段齐全，签名有效。签名无效是错误，不是「没有更新」。
pub fn newer_asset<'a>(config: &UpdateConfig, manifest: &'a Manifest, platform: &str, current: &str) -> Result<Option<&'a PlatformAsset>, String> {
    if compare_versions(&manifest.version, current)? != Ordering::Greater {
        return Ok(None);
    }
    let Some(asset) = manifest.platforms.get(platform) else { return Ok(None) };
    check_url(&asset.url)?;
    if !is_sha256(&asset.sha256) || asset.size == 0 || asset.size > MAX_PACKAGE_BYTES {
        return Err("更新清单里的安装包信息无效".into());
    }
    let message = signed_message(platform, &manifest.version, asset.size, &asset.sha256);
    if !verify_signature(&config.pubkey, &message, &asset.signature) {
        return Err("更新清单的签名无效，已拒绝。请从官方渠道下载".into());
    }
    Ok(Some(asset))
}

/// `x.y.z`，可带前缀 v 与预发布后缀；同号时预发布版本更旧。
pub fn compare_versions(a: &str, b: &str) -> Result<Ordering, String> {
    fn parse(value: &str) -> Result<(Vec<u64>, bool), String> {
        let value = value.trim().trim_start_matches('v');
        let (core, pre) = match value.split_once('-') {
            Some((core, pre)) => (core, !pre.is_empty()),
            None => (value, false),
        };
        let parts = core
            .split('.')
            .map(|part| part.parse::<u64>().map_err(|_| format!("版本号无效：{value}")))
            .collect::<Result<Vec<_>, _>>()?;
        if parts.is_empty() || parts.len() > 4 {
            return Err(format!("版本号无效：{value}"));
        }
        Ok((parts, pre))
    }
    let (left, left_pre) = parse(a)?;
    let (right, right_pre) = parse(b)?;
    let length = left.len().max(right.len());
    for index in 0..length {
        let order = left.get(index).unwrap_or(&0).cmp(right.get(index).unwrap_or(&0));
        if order != Ordering::Equal {
            return Ok(order);
        }
    }
    Ok(match (left_pre, right_pre) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => Ordering::Equal,
    })
}

fn safe_component(value: &str) -> Result<String, String> {
    let ok = !value.is_empty()
        && value.len() <= 64
        && value != "."
        && value != ".."
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'));
    if ok { Ok(value.to_string()) } else { Err(format!("版本号无效：{value}")) }
}

/// 下载地址最后一段作文件名；只留安全字符，扩展名必须是安装包。
pub fn package_file_name(url: &str) -> Result<String, String> {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let last = path.rsplit('/').next().unwrap_or("");
    let decoded = urlencoding::decode(last).map(|value| value.into_owned()).unwrap_or_else(|_| last.to_string());
    let name: String = decoded
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect();
    let lower = name.to_ascii_lowercase();
    if name.is_empty() || name.starts_with('.') || ![".dmg", ".msi", ".exe"].iter().any(|ext| lower.ends_with(ext)) {
        return Err(format!("不支持的安装包类型：{last}"));
    }
    Ok(name)
}

// ───────────────────────── 下载与校验 ─────────────────────────

fn download_verified(
    dir: &Path,
    platform: &str,
    version: &str,
    asset: &PlatformAsset,
    progress: &dyn Fn(u64, u64),
) -> Result<DownloadedUpdate, String> {
    let name = package_file_name(&asset.url)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
    let target = dir.join(&name);
    let partial = dir.join(format!("{name}.part"));
    let mut response = agent(DOWNLOAD_TIMEOUT)
        .get(&asset.url)
        .header("user-agent", USER_AGENT)
        .call()
        .map_err(|error| format!("下载更新失败：{error}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("下载更新失败：HTTP {status}"));
    }
    let reader = response.body_mut().with_config().limit(asset.size + 1).reader();
    let result = write_and_hash(reader, &partial, asset, progress);
    if let Err(error) = result {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    std::fs::rename(&partial, &target).map_err(|e| format!("保存安装包失败：{e}"))?;
    let record = VerifiedRecord { version: version.into(), platform: platform.into(), file: name, asset: asset.clone() };
    let raw = serde_json::to_vec_pretty(&record).map_err(|_| "保存校验记录失败".to_string())?;
    crate::store::atomic_write(&dir.join(VERIFIED_FILE), &raw)?;
    Ok(DownloadedUpdate { version: version.into(), path: target.display().to_string(), size: asset.size })
}

/// 边写边算 SHA-256；字节数或校验值与签过名的清单不符就失败。
fn write_and_hash(mut reader: impl Read, path: &Path, asset: &PlatformAsset, progress: &dyn Fn(u64, u64)) -> Result<(), String> {
    let mut file = std::fs::File::create(path).map_err(|e| format!("创建下载文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut written = 0u64;
    let mut reported = 0u64;
    loop {
        let count = reader.read(&mut buffer).map_err(|e| format!("下载中断：{e}"))?;
        if count == 0 {
            break;
        }
        written += count as u64;
        if written > asset.size {
            return Err("安装包比清单里写的大，已停止下载".into());
        }
        hasher.update(&buffer[..count]);
        file.write_all(&buffer[..count]).map_err(|e| format!("写入安装包失败：{e}"))?;
        if written - reported >= 1024 * 1024 || written == asset.size {
            progress(written, asset.size);
            reported = written;
        }
    }
    file.sync_all().map_err(|e| format!("写入安装包失败：{e}"))?;
    if written != asset.size {
        return Err("安装包不完整，请重试".into());
    }
    if format!("{:x}", hasher.finalize()) != asset.sha256 {
        return Err("安装包的校验值与签名清单不符，已删除".into());
    }
    Ok(())
}

fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("读取安装包失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut size = 0u64;
    loop {
        let count = file.read(&mut buffer).map_err(|e| format!("读取安装包失败：{e}"))?;
        if count == 0 {
            break;
        }
        size += count as u64;
        hasher.update(&buffer[..count]);
    }
    Ok((size, format!("{:x}", hasher.finalize())))
}

/// 按下载时保存的记录找到安装包，并**用内置公钥**重新验签、重算校验值。
/// 记录文件本身可能被改过，所以只信公钥，不信记录。
fn verified_package(config: &UpdateConfig, dir: &Path, version: &str, platform: &str) -> Result<PathBuf, String> {
    let raw = std::fs::read(dir.join(VERIFIED_FILE)).map_err(|_| "没有找到已下载的更新，请重新下载".to_string())?;
    let record: VerifiedRecord = serde_json::from_slice(&raw).map_err(|_| "下载记录无效，请重新下载".to_string())?;
    if record.version != version || record.platform != platform || package_file_name(&record.asset.url)? != record.file {
        return Err("下载记录与要安装的版本不符，请重新下载".into());
    }
    let message = signed_message(platform, version, record.asset.size, &record.asset.sha256);
    if !verify_signature(&config.pubkey, &message, &record.asset.signature) {
        return Err("安装包的签名无效，已拒绝安装".into());
    }
    let path = dir.join(&record.file);
    let (size, sha256) = sha256_file(&path)?;
    if size != record.asset.size || sha256 != record.asset.sha256 {
        return Err("安装包在下载后被改动过，已拒绝安装。请重新下载".into());
    }
    Ok(path)
}

fn open_installer(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open").arg(path).status().map_err(|e| format!("打开安装包失败：{e}"))?;
        if !status.success() {
            return Err("系统未能打开安装包".into());
        }
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        let lower = path.to_string_lossy().to_ascii_lowercase();
        let mut command = if lower.ends_with(".msi") {
            let mut command = std::process::Command::new("msiexec");
            command.arg("/i").arg(path);
            command
        } else {
            std::process::Command::new(path)
        };
        command.spawn().map_err(|e| format!("启动安装程序失败：{e}"))?;
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = path;
        Err("这个平台不支持自动安装".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    fn keypair() -> Ed25519KeyPair {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap()
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    fn config_for(key: &Ed25519KeyPair, url: &str) -> UpdateConfig {
        UpdateConfig { url: url.into(), pubkey: key.public_key().as_ref().try_into().unwrap() }
    }

    fn signed_asset(key: &Ed25519KeyPair, platform: &str, version: &str, url: &str, body: &[u8]) -> PlatformAsset {
        let sha256 = format!("{:x}", Sha256::digest(body));
        let signature = b64(key.sign(signed_message(platform, version, body.len() as u64, &sha256).as_bytes()).as_ref());
        PlatformAsset { url: url.into(), size: body.len() as u64, sha256, signature }
    }

    fn manifest(version: &str, platform: &str, asset: PlatformAsset) -> Manifest {
        Manifest { version: version.into(), notes: Some("修复".into()), pub_date: None, platforms: HashMap::from([(platform.to_string(), asset)]) }
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oneomi-updater-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn config_is_off_without_both_values_and_rejects_partial_or_bad_values() {
        assert_eq!(parse_config(None, None).unwrap(), None);
        assert_eq!(parse_config(Some(" "), Some("")).unwrap(), None);
        assert!(parse_config(Some("https://u.example/m.json"), None).unwrap_err().contains("同时提供"));
        assert!(parse_config(None, Some("AAAA")).unwrap_err().contains("同时提供"));
        assert!(parse_config(Some("http://u.example/m.json"), Some(&b64(&[1; 32]))).unwrap_err().contains("https"));
        assert!(parse_config(Some("https://u.example/m.json"), Some("不是base64")).unwrap_err().contains("base64"));
        assert!(parse_config(Some("https://u.example/m.json"), Some(&b64(&[1; 31]))).unwrap_err().contains("32 字节"));
        let ok = parse_config(Some("https://u.example/m.json"), Some(&b64(&[7; 32]))).unwrap().unwrap();
        assert_eq!(ok.pubkey, [7; 32]);
        assert!(check_url("http://127.0.0.1:8080/m.json").is_ok());
        assert!(check_url("http://localhost/m.json").is_ok());
        assert!(check_url("http://127.0.0.1.evil.example/m.json").is_err());
        assert!(check_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn versions_compare_numerically_with_prereleases_older() {
        assert_eq!(compare_versions("2.0.10", "2.0.9").unwrap(), Ordering::Greater);
        assert_eq!(compare_versions("v2.0.0", "2.0").unwrap(), Ordering::Equal);
        assert_eq!(compare_versions("2.0.0-beta.1", "2.0.0").unwrap(), Ordering::Less);
        assert_eq!(compare_versions("1.9.9", "2.0.0-beta").unwrap(), Ordering::Less);
        assert!(compare_versions("二点零", "1.0.0").is_err());
    }

    #[test]
    fn only_newer_correctly_signed_assets_are_offered() {
        let key = keypair();
        let config = config_for(&key, "https://u.example/m.json");
        let asset = signed_asset(&key, "darwin-aarch64", "2.0.1", "https://u.example/OneOmi_2.0.1.dmg", b"package");
        let good = manifest("2.0.1", "darwin-aarch64", asset.clone());
        assert_eq!(newer_asset(&config, &good, "darwin-aarch64", "2.0.0").unwrap(), Some(&asset));
        // 不比当前新、或没有本平台的包：没有更新。
        assert_eq!(newer_asset(&config, &good, "darwin-aarch64", "2.0.1").unwrap(), None);
        assert_eq!(newer_asset(&config, &good, "windows-x86_64", "2.0.0").unwrap(), None);
        // 把旧版本的签名挪到新版本号上：签名对不上。
        let replayed = manifest("2.0.2", "darwin-aarch64", asset.clone());
        assert!(newer_asset(&config, &replayed, "darwin-aarch64", "2.0.0").unwrap_err().contains("签名无效"));
        // 换了文件校验值：签名对不上。
        let mut swapped = asset.clone();
        swapped.sha256 = "0".repeat(64);
        assert!(newer_asset(&config, &manifest("2.0.1", "darwin-aarch64", swapped), "darwin-aarch64", "2.0.0").unwrap_err().contains("签名无效"));
        // 别的密钥签的：拒绝。
        let other = config_for(&keypair(), "https://u.example/m.json");
        assert!(newer_asset(&other, &good, "darwin-aarch64", "2.0.0").unwrap_err().contains("签名无效"));
        // 不是 https 的下载地址：拒绝。
        let mut plain = asset;
        plain.url = "http://u.example/OneOmi.dmg".into();
        assert!(newer_asset(&config, &manifest("2.0.1", "darwin-aarch64", plain), "darwin-aarch64", "2.0.0").unwrap_err().contains("https"));
    }

    #[test]
    fn signatures_from_the_node_script_verify() {
        // scripts/update-manifest.mjs 用 Node 的 crypto 生成的固定样例：两边的签名格式必须一致。
        let pubkey: [u8; 32] = base64::engine::general_purpose::STANDARD
            .decode(NODE_PUBKEY)
            .unwrap()
            .try_into()
            .unwrap();
        let message = signed_message("darwin-aarch64", "2.0.1", 7, NODE_SHA256);
        assert!(verify_signature(&pubkey, &message, NODE_SIGNATURE));
        assert!(!verify_signature(&pubkey, &signed_message("darwin-aarch64", "2.0.2", 7, NODE_SHA256), NODE_SIGNATURE));
    }

    // 内容是 7 个字节的 "package"；私钥生成后即丢弃，只用于这个样例。
    const NODE_PUBKEY: &str = "I8BM+cD7oW5grI37qgW3Q2D8tuShwI9i4pdejVSYssE=";
    const NODE_SHA256: &str = "bc4a71180870f7945155fbb02f4b0a2e3faa2a62d6d31b7039013055ed19869a";
    const NODE_SIGNATURE: &str = "88PIC7rmZLRzVf4Lc2FoA5sVDTxk4vnkiqWSfIzPyQfqCU+tTCxf4ypwZ1bujiYXSpImoXU+jqkWCHPG/lVLBA==";

    #[test]
    fn package_names_are_sanitized_and_limited_to_installers() {
        assert_eq!(package_file_name("https://u.example/a/OneOmi_2.0.1_aarch64.dmg?x=1").unwrap(), "OneOmi_2.0.1_aarch64.dmg");
        assert_eq!(package_file_name("https://u.example/OneOmi%20Setup.exe").unwrap(), "OneOmi_Setup.exe");
        assert!(package_file_name("https://u.example/..%2F..%2Fevil.sh").is_err());
        assert!(package_file_name("https://u.example/").is_err());
        assert!(package_file_name("https://u.example/.dmg").is_err());
    }

    #[test]
    fn download_checks_size_and_hash_and_install_rechecks_against_the_key() {
        let key = keypair();
        let config = config_for(&key, "https://u.example/m.json");
        let body = b"installer bytes".to_vec();
        let asset = signed_asset(&key, "darwin-aarch64", "2.0.1", "https://u.example/OneOmi.dmg", &body);
        let dir = temp("hash");
        let calls = std::cell::RefCell::new(Vec::new());
        let progress = |done: u64, total: u64| calls.borrow_mut().push((done, total));

        // 正确的内容：写入并记下签名记录，安装前的复核通过。
        write_and_hash(&body[..], &dir.join("OneOmi.dmg"), &asset, &progress).unwrap();
        assert_eq!(calls.borrow().last(), Some(&(body.len() as u64, body.len() as u64)));
        let record = VerifiedRecord { version: "2.0.1".into(), platform: "darwin-aarch64".into(), file: "OneOmi.dmg".into(), asset: asset.clone() };
        std::fs::write(dir.join(VERIFIED_FILE), serde_json::to_vec(&record).unwrap()).unwrap();
        assert_eq!(verified_package(&config, &dir, "2.0.1", "darwin-aarch64").unwrap(), dir.join("OneOmi.dmg"));

        // 下载后文件被改：拒绝安装。
        std::fs::write(dir.join("OneOmi.dmg"), b"installer bytez").unwrap();
        assert!(verified_package(&config, &dir, "2.0.1", "darwin-aarch64").unwrap_err().contains("改动"));
        // 记录被改成别的校验值：用公钥验签失败。
        let mut forged = record.clone();
        forged.asset.sha256 = format!("{:x}", Sha256::digest(b"installer bytez"));
        std::fs::write(dir.join(VERIFIED_FILE), serde_json::to_vec(&forged).unwrap()).unwrap();
        assert!(verified_package(&config, &dir, "2.0.1", "darwin-aarch64").unwrap_err().contains("签名无效"));
        // 要装的版本与记录不符。
        std::fs::write(dir.join(VERIFIED_FILE), serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(verified_package(&config, &dir, "2.0.2", "darwin-aarch64").unwrap_err().contains("不符"));

        // 内容不对、太短、太长：都失败。
        assert!(write_and_hash(&b"installer bytez"[..], &dir.join("x"), &asset, &|_, _| {}).unwrap_err().contains("校验值"));
        assert!(write_and_hash(&b"short"[..], &dir.join("x"), &asset, &|_, _| {}).unwrap_err().contains("不完整"));
        assert!(write_and_hash(&b"installer bytes and more"[..], &dir.join("x"), &asset, &|_, _| {}).unwrap_err().contains("大"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 起一个只回答一次的本机 HTTP 服务，返回收到的请求原文。
    fn serve_once(body: Vec<u8>) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/m.json", listener.local_addr().unwrap().port());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                request.push_str(&line);
            }
            let head = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(&body).unwrap();
            request
        });
        (url, handle)
    }

    #[test]
    fn manifest_request_carries_no_identifying_data() {
        let key = keypair();
        let asset = signed_asset(&key, "darwin-aarch64", "9.0.0", "https://u.example/OneOmi.dmg", b"x");
        let body = serde_json::json!({ "version": "9.0.0", "platforms": { "darwin-aarch64": asset } });
        let (url, handle) = serve_once(serde_json::to_vec(&body).unwrap());
        let config = config_for(&key, &url);
        let manifest = fetch_manifest(&config).unwrap();
        assert_eq!(manifest.version, "9.0.0");
        let request = handle.join().unwrap().to_ascii_lowercase();
        assert!(request.starts_with("get /m.json http/1.1\r\n"), "{request}");
        assert!(request.contains("user-agent: oneomi-updater\r\n"), "{request}");
        assert!(!request.contains(env!("CARGO_PKG_VERSION")), "{request}");
        for header in ["cookie", "authorization", "x-", "referer"] {
            assert!(!request.lines().any(|line| line.starts_with(header)), "{header}: {request}");
        }
    }
}
