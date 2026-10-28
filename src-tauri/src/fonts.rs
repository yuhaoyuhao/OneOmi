// PPTX 字体包 —— 对应原版的 read_pptx_font_pack /
// read_pptx_font_pack_from_dir / PptxFontPackManifest。
//
// 🔴 为什么需要它：PPTX 里记录的是**字体名**，不是字体文件。
//    用户电脑没装「思源黑体」时，slide 上会掉成替代字体 —���
//    字号、字距全变，agent 看到的行数与用户看到的对不上。
//    让用户把一份 ttf/otf 放进 `~/.oneomi/pptx-fonts/`，viewer 就能
//    在 WebView 里 @font-face 加载它，让排版与原文件一致。

use serde_json::{json, Value};
use std::path::Path;
use std::io::Read;

const FONT_DIR: &str = "pptx-fonts";
const MANIFEST: &str = "manifest.json";
const MAX_FONT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FONT_PACK_BYTES: u64 = 128 * 1024 * 1024;

/// 一条字体记录。
struct FontEntry {
    family: String,
    file: String,
    weight: u32,
    style: String,
}

/// 读字体包清单。
///
/// 清单结构与原版一致：
/// ```json
/// { "version": 1, "licenseAcknowledged": true,
///   "fonts": [{ "family": "…", "file": "exact-font.ttf", "weight": 400, "style": "normal" }] }
/// ```
pub fn read_pack() -> Result<Value, String> {
    let dir = crate::paths::data_dir()?.join(FONT_DIR);
    read_pack_from(&dir)
}

fn read_pack_from(dir: &Path) -> Result<Value, String> {
    if !dir.exists() {
        return Ok(json!({
            "installed": false,
            "dir": dir.to_string_lossy(),
            "fonts": [],
            "note": "还没有字体包。把 ttf/otf 放进去就能让 PPTX 用正确的字体排版。",
        }));
    }

    let manifest = dir.join(MANIFEST);
    let acknowledged = std::fs::read_to_string(&manifest)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["licenseAcknowledged"].as_bool())
        .unwrap_or(false);

    // 清单里声明的 + 目录里实际存在的，取并集 ——
    // 用户直接把文件丢进去而不写清单，也是常见用法
    let mut declared: Vec<FontEntry> = Vec::new();
    if let Ok(txt) = std::fs::read_to_string(&manifest) {
        if let Ok(v) = serde_json::from_str::<Value>(&txt) {
            if let Some(list) = v["fonts"].as_array() {
                for f in list {
                    declared.push(FontEntry {
                        family: f["family"].as_str().unwrap_or("").to_string(),
                        file: f["file"].as_str().unwrap_or("").to_string(),
                        weight: f["weight"].as_u64().unwrap_or(400) as u32,
                        style: f["style"].as_str().unwrap_or("normal").to_string(),
                    });
                }
            }
        }
    }

    let mut on_disk: Vec<FontEntry> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let path = e.path();
            let ext = path
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(ext.as_str(), "ttf" | "otf" | "woff" | "woff2") {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            // 没在清单里声明的，用文件名当 family（去掉扩展名）
            let family = declared
                .iter()
                .find(|d| d.file == name)
                .map(|d| d.family.clone())
                .unwrap_or_else(|| {
                    Path::new(&name)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&name)
                        .to_string()
                });
            let (weight, style) = declared
                .iter()
                .find(|d| d.file == name)
                .map(|d| (d.weight, d.style.clone()))
                .unwrap_or((400, "normal".into()));
            on_disk.push(FontEntry { family, file: name, weight, style });
        }
    }

    // 全部转成 data URI：WebView 读不到沙箱外的文件路径
    let mut out = Vec::new();
    let mut remaining = MAX_FONT_PACK_BYTES;
    for f in on_disk {
        let path = dir.join(&f.file);
        let file = std::fs::File::open(&path).map_err(|error| format!("读取字体失败：{error}"))?;
        let limit = MAX_FONT_BYTES.min(remaining);
        if file.metadata().map_err(|e| e.to_string())?.len() > limit {
            return Err("字体包超过单字体 64MB 或合计 128MB 上限".into());
        }
        let mut bytes = Vec::new();
        file.take(limit + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if bytes.len() as u64 > limit { return Err("字体包超过读取上限".into()); }
        remaining -= bytes.len() as u64;
        if !matches!(f.style.as_str(), "normal" | "italic" | "oblique") {
            return Err("字体 style 只支持 normal、italic 或 oblique".into());
        }
        let ext = f.file.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        let mime = match ext.as_str() {
            "otf" => "font/otf",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            _ => "font/ttf",
        };
        out.push(json!({
            "family": f.family,
            "weight": f.weight.clamp(1, 1000),
            "style": f.style,
            "dataUri": format!(
                "data:{mime};base64,{}",
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes)
            ),
            "bytes": bytes.len(),
        }));
    }

    Ok(json!({
        "installed": !out.is_empty(),
        "dir": dir.to_string_lossy(),
        "fonts": out,
        "licenseAcknowledged": acknowledged,
        "note": if out.is_empty() {
            "还没有字体包。把 ttf/otf 放进去就能让 PPTX 用正确的字体排版。"
        } else {
            "字体已就位，PPTX 会用它们排版。"
        },
    }))
}

#[cfg(test)]
mod budget_tests {
    use super::*;

    #[test]
    fn font_size_and_style_are_checked_before_returning_css_data() {
        let dir = std::env::temp_dir().join(format!("oneomi-font-audit-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("test.ttf");
        std::fs::File::create(&path).unwrap().set_len(MAX_FONT_BYTES + 1).unwrap();
        assert!(read_pack_from(&dir).unwrap_err().contains("上限"));
        std::fs::write(&path, b"font").unwrap();
        std::fs::write(dir.join(MANIFEST), r#"{"fonts":[{"file":"test.ttf","family":"Test","style":"normal;}body{display:none"}]}"#).unwrap();
        assert!(read_pack_from(&dir).unwrap_err().contains("style"));
        std::fs::write(dir.join(MANIFEST), r#"{"fonts":[{"file":"test.ttf","family":"Test","style":"italic"}]}"#).unwrap();
        assert_eq!(read_pack_from(&dir).unwrap()["fonts"][0]["style"], "italic");
        std::fs::remove_dir_all(dir).unwrap();
    }
}

/// 写一份模板清单给用户照着填。
pub fn write_template() -> Result<Value, String> {
    let dir = crate::paths::data_dir()?.join(FONT_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
    let path = dir.join(MANIFEST);
    if !path.exists() {
        let template = json!({
            "version": 1,
            "licenseAcknowledged": false,
            "fonts": [
                {
                    "family": "思源黑体",
                    "file": "SourceHanSans-Regular.ttf",
                    "weight": 400,
                    "style": "normal"
                }
            ]
        });
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&template).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("写模板失败：{e}"))?;
    }
    Ok(json!({ "path": path.to_string_lossy() }))
}
