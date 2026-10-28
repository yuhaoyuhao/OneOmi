use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{File, Metadata};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::Manager;

const MAX_READERS: usize = 64;
const MAX_CHUNK: usize = 4 * 1024 * 1024;
const HASH_CHUNK: usize = 256 * 1024;

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    length: u64,
    modified: u128,
    identity: (u64, u64),
}

fn stamp(metadata: &Metadata) -> Result<FileStamp, String> {
    if !metadata.is_file() {
        return Err("只支持读取普通文件".into());
    }
    let modified = metadata.modified().map_err(|error| error.to_string())?
        .duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?.as_nanos();
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        (metadata.dev(), metadata.ino())
    };
    #[cfg(not(unix))]
    let identity = (0, 0);
    Ok(FileStamp { length: metadata.len(), modified, identity })
}

struct Reader {
    path: PathBuf,
    file: File,
    stamp: FileStamp,
}

impl Reader {
    fn validate(&self) -> Result<(), String> {
        let current = stamp(&std::fs::metadata(&self.path).map_err(|error| format!("源文件不可用：{error}"))?)?;
        let opened = stamp(&self.file.metadata().map_err(|error| error.to_string())?)?;
        if current != self.stamp || opened != self.stamp {
            return Err("文件在读取期间发生变化，请重新打开".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderInfo {
    id: String,
    size: u64,
    fingerprint: String,
}

fn readers() -> &'static Mutex<HashMap<String, Arc<Reader>>> {
    static READERS: OnceLock<Mutex<HashMap<String, Arc<Reader>>>> = OnceLock::new();
    READERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn find_reader(id: &str) -> Result<Arc<Reader>, String> {
    readers().lock().map_err(|_| "读取会话锁不可用".to_string())?
        .get(id).cloned().ok_or_else(|| "读取会话已关闭，请重新打开文件".into())
}

fn open(path: &str) -> Result<ReaderInfo, String> {
    let source = std::path::Path::new(path);
    if !source.is_absolute() { return Err("文件读取只接受绝对路径".into()); }
    let path = source.canonicalize().map_err(|error| format!("打开文件失败：{error}"))?;
    // Check before open so devices and FIFOs never block a read command.
    let before = stamp(&std::fs::metadata(&path).map_err(|error| error.to_string())?)?;
    let file = File::open(&path).map_err(|error| error.to_string())?;
    let opened = stamp(&file.metadata().map_err(|error| error.to_string())?)?;
    if before != opened { return Err("打开期间文件发生变化，请重试".into()); }
    if opened.length > (1u64 << 53) - 1 { return Err("文件长度超过浏览器精确索引范围".into()); }
    let fingerprint = format!("{:x}", Sha256::digest(format!("{}:{}:{}:{:?}", path.display(), opened.length, opened.modified, opened.identity).as_bytes()));
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let id = format!("{:x}-{:x}-{:x}", std::process::id(), opened.modified, NEXT.fetch_add(1, Ordering::Relaxed));
    let size = opened.length;
    let reader = Arc::new(Reader { path, file, stamp: opened });
    reader.validate()?;
    let mut all = readers().lock().map_err(|_| "读取会话锁不可用".to_string())?;
    if all.len() >= MAX_READERS { return Err("打开的读取会话过多，请关闭不再使用的文档".into()); }
    all.insert(id.clone(), reader);
    Ok(ReaderInfo { id, size, fingerprint })
}

fn positioned_read(file: &File, bytes: &mut [u8], offset: u64) -> Result<usize, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_at(bytes, offset).map_err(|error| error.to_string())
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        file.seek_read(bytes, offset).map_err(|error| error.to_string())
    }
    #[cfg(not(any(unix, windows)))]
    { let _ = (file, bytes, offset); Err("当前平台不支持范围读取".into()) }
}

fn read(id: &str, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    if length == 0 || length > MAX_CHUNK { return Err("每次读取长度必须在 1 字节到 4MiB 之间".into()); }
    let reader = find_reader(id)?;
    reader.validate()?;
    if offset > reader.stamp.length { return Err("读取位置超出文件长度".into()); }
    let count = length.min((reader.stamp.length - offset) as usize);
    let mut bytes = vec![0; count];
    let mut done = 0;
    while done < count {
        let n = positioned_read(&reader.file, &mut bytes[done..], offset + done as u64)?;
        if n == 0 { return Err("文件在读取期间被截断".into()); }
        done += n;
    }
    reader.validate()?;
    Ok(bytes)
}

fn hash(id: &str) -> Result<String, String> {
    let reader = find_reader(id)?;
    reader.validate()?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; HASH_CHUNK];
    let mut offset = 0;
    while offset < reader.stamp.length {
        // A closed viewer cancels hashing without retaining a multi-GB read task.
        if !readers().lock().map_err(|_| "读取会话锁不可用".to_string())?.contains_key(id) {
            return Err("读取会话已关闭".into());
        }
        let length = HASH_CHUNK.min((reader.stamp.length - offset) as usize);
        let n = positioned_read(&reader.file, &mut buffer[..length], offset)?;
        if n == 0 { return Err("文件在计算指纹期间被截断".into()); }
        digest.update(&buffer[..n]);
        offset += n as u64;
    }
    reader.validate()?;
    Ok(format!("{:x}", digest.finalize()))
}

#[tauri::command]
pub async fn open_file_reader(path: String) -> Result<ReaderInfo, String> {
    tauri::async_runtime::spawn_blocking(move || open(&path)).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn read_file_chunk(id: String, offset: u64, length: usize) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || read(&id, offset, length)).await.map_err(|error| error.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn hash_file_reader(id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || hash(&id)).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn close_file_reader(id: String) -> Result<(), String> {
    readers().lock().map_err(|_| "读取会话锁不可用".to_string())?.remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn prepare_media_stream(app: tauri::AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::Path::new(&path).canonicalize().map_err(|error| error.to_string())?;
        stamp(&std::fs::metadata(&path).map_err(|error| error.to_string())?)?;
        let ext = path.extension().and_then(|value| value.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "webm" | "mkv") {
            return Err("仅视频文件可用于媒体流播放".into());
        }
        app.asset_protocol_scope().allow_file(&path).map_err(|error| error.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};

    #[test]
    fn sparse_large_file_reads_only_requested_ranges_and_rejects_changes() {
        let root = std::env::temp_dir().join(format!("oneomi-range-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("large.pdf");
        let mut file = File::create(&path).unwrap();
        let offset = 300 * 1024 * 1024;
        file.set_len(offset + 16).unwrap();
        file.seek(SeekFrom::Start(offset)).unwrap();
        file.write_all(b"range-pdf-marker").unwrap();
        let info = open(path.to_str().unwrap()).unwrap();
        assert!(info.size > 192 * 1024 * 1024);
        assert_eq!(read(&info.id, offset, 16).unwrap(), b"range-pdf-marker");
        assert!(read(&info.id, 0, MAX_CHUNK + 1).is_err());
        assert!(read(&info.id, info.size + 1, 1).is_err());
        file.set_len(1).unwrap();
        assert!(read(&info.id, 0, 1).unwrap_err().contains("变化"));
        close_file_reader(info.id.clone()).unwrap();
        assert!(read(&info.id, 0, 1).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn digest_matches_full_content_without_changing_reader_position() {
        let path = std::env::temp_dir().join(format!("oneomi-hash-{}-{}.txt", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let bytes = b"oneomi range and hash";
        std::fs::write(&path, bytes).unwrap();
        let info = open(path.to_str().unwrap()).unwrap();
        assert_eq!(hash(&info.id).unwrap(), format!("{:x}", Sha256::digest(bytes)));
        assert_eq!(read(&info.id, 7, 5).unwrap(), b"range");
        close_file_reader(info.id).unwrap();
        std::fs::remove_file(path).unwrap();
    }
}
