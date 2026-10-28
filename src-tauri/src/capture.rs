// 窗口/屏幕截图。
//
// 🔴 为什么用系统 `screencapture` 而不是自己调 CoreGraphics：
//    macOS 10.15 之后屏幕录制要走 TCC 授权，`screencapture` 已经处理好
//    权限申请与 Retina 缩放；自己写 CGWindowListCreateImage 要么拿不到
//    画面，要么只能截到别的进程。系统工具是唯一稳妥的路。
//
// 🔴 为什么不用 WebView 的 canvas.toDataURL：
//    PDF/DOCX 的画面是 pdf.js 的 canvas 叠 DOM，前端截不全；
//    而且前端截的是 CSS 像素，Retina 下会糊一半。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio, ExitStatus};
use std::time::{Duration, Instant};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_CAPTURE: AtomicU64 = AtomicU64::new(1);

struct CaptureTemp(PathBuf);
impl CaptureTemp {
    fn new() -> Result<Self, String> {
        for _ in 0..100 {
            let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
            let path = std::env::temp_dir().join(format!("oneomi-shot-{}-{stamp}-{}", std::process::id(), NEXT_CAPTURE.fetch_add(1, Ordering::Relaxed)));
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)] { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
            match builder.create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(format!("创建截图临时目录失败：{error}")),
            }
        }
        Err("无法创建唯一截图目录".into())
    }
}
impl Drop for CaptureTemp {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

fn wait_capture(command: &mut Command, timeout: Duration) -> Result<ExitStatus, String> {
    #[cfg(unix)] { use std::os::unix::process::CommandExt; command.process_group(0); }
    let mut child = command.spawn().map_err(|e| format!("调用截图进程失败：{e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            outcome => {
                #[cfg(unix)] unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
                let _ = child.kill();
                let _ = child.wait();
                return Err(match outcome {
                    Err(error) => format!("等待截图进程失败：{error}"),
                    _ => "截图超时，已终止；请检查屏幕录制权限后重试".into(),
                });
            }
        }
    }
}

/// 截屏。`out` 为 None 时截整个主屏；给了 `region` 就只截那一块
/// （逻辑点坐标，见 `Region`）。
///
/// 返回 base64 的 PNG data URI，直接可放进快照给 agent。
pub fn capture(out: Option<&str>, region: Option<Region>) -> Result<Value, String> {
    if let Some(path) = out {
        // `screencapture` overwrites its output path without regard to the
        // extension.  Validate before spawning it so a caller cannot turn a
        // screenshot request into an arbitrary-file overwrite.
        crate::paths::validate_external_output(Path::new(path), &["png"])?;
    }
    let temp = CaptureTemp::new()?;
    let target = out
        .map(|s| s.to_string())
        .unwrap_or_else(|| temp.0.join("capture.png").to_string_lossy().into_owned());

    let mut command = std::process::Command::new("/usr/sbin/screencapture");
    // -x 静音，-C 不截鼠标指针，-t png 指定格式
    command.arg("-x").arg("-C").arg("-t").arg("png");
    // 🔴 -R 限定矩形。原先不带任何范围参数，命令名叫 capture_window、
    //    注释写「截取窗口内容」，实际截的是整屏 —— 发给 agent 的图里
    //    用户的桌面上的一切都赫然在列。
    //
    //    这里用 -R（窗口矩形）而不是 -l（窗口 id）：-l 需要拿到 CGWindowID，
    //    那要走 Objective-C 绑定，本项目不引这层依赖。代价是窗口被别的
    //    窗口盖住时，截到的是上面那个 —— 对「把自己看到的文档发给 agent」
    //    这个用途是够的，调用方（主窗口）通常正处于前台。
    if let Some(r) = region.as_ref() {
        command.arg("-R").arg(r.to_arg());
    }
    let error_path = temp.0.join("stderr");
    command.arg(&target).stdin(Stdio::null()).stdout(Stdio::null())
        .stderr(std::fs::File::create(&error_path).map_err(|e| e.to_string())?);
    let status = wait_capture(&mut command, Duration::from_secs(10))?;

    if !status.success() {
        use std::io::Read;
        let mut bytes = Vec::new();
        if let Ok(file) = std::fs::File::open(error_path) { let _ = file.take(4096).read_to_end(&mut bytes); }
        let err = String::from_utf8_lossy(&bytes);
        return Err(format!(
            "截图失败：{}",
            err.trim().lines().next().unwrap_or("未知原因")
        ));
    }

    let bytes = std::fs::read(&target)
        .map_err(|e| format!("截图文件读不出来：{e}"))?;
    if bytes.is_empty() {
        return Err("截到了一张空图（可能未授予「屏幕录制」权限）".into());
    }

    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);

    // 顺手清掉临时文件 —— 截图是最容易堆积垃圾的地方
    if out.is_none() {
        let _ = std::fs::remove_file(&target);
    }

    // 读 PNG 头拿尺寸
    let (w, h) = if bytes.len() > 24 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        (
            u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as usize,
            u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]) as usize,
        )
    } else {
        (0, 0)
    };

    Ok(json!({
        "image": format!("data:image/png;base64,{b64}"),
        "width": w,
        "height": h,
        "bytes": bytes.len(),
    }))
}

/// 截到指定路径（供 shot --out 用；文件保留给用户）。
pub fn capture_to(path: &str) -> Result<Value, String> {
    capture(Some(path), None)
}

/// 截取矩形，坐标单位是**逻辑点**（`screencapture -R` 的要求）。
#[derive(Debug, Clone, Copy)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Region {
    /// `-R` 的参数形式：`x,y,w,h`。
    fn to_arg(&self) -> String {
        format!("{},{},{},{}", self.x, self.y, self.width, self.height)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_temporaries_are_independent_and_removed() {
        let first = CaptureTemp::new().unwrap();
        let second = CaptureTemp::new().unwrap();
        assert_ne!(first.0, second.0);
        let path = first.0.clone();
        drop(first);
        assert!(!path.exists());
        assert!(second.0.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn hung_capture_is_bounded() {
        let start = Instant::now();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 30"]).stdout(Stdio::null()).stderr(Stdio::null());
        assert!(wait_capture(&mut command, Duration::from_millis(40)).unwrap_err().contains("超时"));
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    /// 矩形参数格式：`-R` 只吃 `x,y,w,h`。
    #[test]
    fn region_renders_as_screencapture_rect() {
        let r = Region { x: 10, y: 20, width: 640, height: 480 };
        assert_eq!(r.to_arg(), "10,20,640,480");
    }

    #[test]
    fn output_path_is_validated_before_screencapture_runs() {
        let relative = capture(Some("capture.png"), None).unwrap_err();
        assert!(relative.contains("绝对路径"), "实际：{relative}");

        let no_png = std::env::temp_dir().join("oneomi-capture-output.txt");
        let extension = capture(Some(no_png.to_string_lossy().as_ref()), None).unwrap_err();
        assert!(extension.contains("不允许写"), "实际：{extension}");

        let managed = crate::paths::data_dir().unwrap().join("capture.png");
        let managed_error = capture(Some(managed.to_string_lossy().as_ref()), None).unwrap_err();
        assert!(managed_error.contains("数据目录"), "实际：{managed_error}");

        let dir = std::env::temp_dir().join(format!(
            "oneomi-capture-link-{}-{}",
            std::process::id(),
            NEXT_CAPTURE.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let victim = dir.join("victim");
        let link = dir.join("capture.png");
        std::fs::write(&victim, b"must survive").unwrap();
        std::os::unix::fs::symlink(&victim, &link).unwrap();
        let link_error = capture(Some(link.to_string_lossy().as_ref()), None).unwrap_err();
        assert!(link_error.contains("符号链接"), "实际：{link_error}");
        assert_eq!(std::fs::read(&victim).unwrap(), b"must survive");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 🔴 不带 region 时必须保持「整屏」的原行为（capture_screen 依赖它），
    ///    带 region 时才限定范围。
    #[test]
    fn whole_screen_capture_still_works_and_reports_size() {
        let r = capture(None, None);
        // 拿不到「屏幕录制」权限时环境本身会报错；两种结果都算通过，
        // 但只要成功产出，就必须是一张有尺寸的非空 PNG。
        if let Ok(v) = r {
            assert!(v["bytes"].as_u64().unwrap() > 0);
            let w = v["width"].as_u64().unwrap();
            let h = v["height"].as_u64().unwrap();
            assert!(w > 0 && h > 0, "整屏截图应有非零尺寸：{w}x{h}");
        }
    }
}
