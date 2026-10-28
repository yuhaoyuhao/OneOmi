// CAD 转换 —— 桥到 native/cad_bridge.cpp（OCCT 7.9）。
//
// 🔴 边界很窄：只有三个 extern "C" 函数，其余全在 C++ 侧。
//    这样 Rust 不用碰 OCCT 的 handle / 异常 / 内存布局。

use serde_json::{json, Value};
use std::path::Path;

#[repr(C)]
struct OneOmiCadStats {
    faces: i32,
    vertices: i32,
    triangles: i32,
    surface_area: f64,
    bbox: [f64; 6],
}

#[cfg(not(no_occt))]
extern "C" {
    fn oneomi_cad_to_gltf(
        in_path: *const std::os::raw::c_char,
        out_gltf: *const std::os::raw::c_char,
        deflection: f64,
        angle: f64,
    ) -> i32;

    fn oneomi_cad_probe(
        in_path: *const std::os::raw::c_char,
        out: *mut OneOmiCadStats,
        deflection: f64,
    ) -> i32;

    fn oneomi_cad_supported(in_path: *const std::os::raw::c_char) -> i32;
}

fn cstr(p: &str) -> Result<std::ffi::CString, String> {
    std::ffi::CString::new(p).map_err(|_| "路径含 NUL 字节".to_string())
}

fn unavailable_error() -> String {
    "CAD 转换不可用：构建环境缺少 OCCT 头文件或 clang++".to_string()
}

/// 这个扩展名能不能走 OCCT 管线。
#[cfg(not(no_occt))]
pub fn is_supported(path: &str) -> bool {
    let Ok(c) = cstr(path) else { return false };
    unsafe { oneomi_cad_supported(c.as_ptr()) == 1 }
}

#[cfg(no_occt)]
pub fn is_supported(_path: &str) -> bool {
    false
}

/// 只读几何信息 —— 不落盘，用于"这个文件里到底有什么"。
#[cfg(not(no_occt))]
pub fn probe(path: &str, deflection: f64) -> Result<Value, String> {
    let c = cstr(path)?;
    let mut stats = OneOmiCadStats {
        faces: 0,
        vertices: 0,
        triangles: 0,
        surface_area: 0.0,
        bbox: [0.0; 6],
    };
    let rc = unsafe { oneomi_cad_probe(c.as_ptr(), &mut stats, deflection) };
    match rc {
        0 => {}
        2 => return Err("OCCT 打不开这个文件（格式不符或文件损坏）".into()),
        3 => return Err("三角化失败 —— 模型可能过于复杂，或含自交面".into()),
        6 => return Err("OCCT 处理这个文件时内部出错（文件可能损坏）".into()),
        _ => return Err(format!("CAD 探测失败（rc={rc}）")),
    }

    let (w, h, d) = (
        stats.bbox[3] - stats.bbox[0],
        stats.bbox[4] - stats.bbox[1],
        stats.bbox[5] - stats.bbox[2],
    );
    Ok(json!({
        "faces": stats.faces,
        "vertices": stats.vertices,
        "triangles": stats.triangles,
        "surfaceArea": stats.surface_area,
        "bbox": {
            "min": [stats.bbox[0], stats.bbox[1], stats.bbox[2]],
            "max": [stats.bbox[3], stats.bbox[4], stats.bbox[5]],
            "size": [w, h, d],
        },
        "unit": guess_unit(w, h, d),
    }))
}

#[cfg(no_occt)]
pub fn probe(_path: &str, _deflection: f64) -> Result<Value, String> {
    Err(unavailable_error())
}

/// 尺寸落在哪个量级，就猜单位是毫米还是米。
///
/// CAD 文件不带单位信息，但可以从体量反推 —— 用户看到"1.0 米"和
/// "1000.0 米"对同一张图的直觉完全不同，影响缩放与打印判断。
fn guess_unit(w: f64, h: f64, d: f64) -> &'static str {
    let max = w.max(h).max(d);
    if max <= 0.0 {
        return "unknown";
    }
    if max > 2_000.0 {
        "mm"
    } else if max > 2.0 {
        "cm"
    } else {
        "m"
    }
}

/// STEP / IGES / BREP → glTF（.gltf + .bin）。
#[cfg(not(no_occt))]
pub fn to_gltf(path: &str, out_gltf: &str, deflection: f64, angle: f64) -> Result<Value, String> {
    if !is_supported(path) {
        return Err(format!(
            "OCCT 管线不支持这个格式：{}",
            Path::new(path)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("无扩展名")
        ));
    }
    let cin = cstr(path)?;
    let cout = cstr(out_gltf)?;
    let rc = unsafe { oneomi_cad_to_gltf(cin.as_ptr(), cout.as_ptr(), deflection, angle) };
    match rc {
        0 => {}
        2 => return Err("OCCT 打不开这个文件（格式不符或文件损坏）".into()),
        3 => return Err("三角化失败 —— 试试更大的 deflection".into()),
        4 => return Err("这个文件里没有可三角化的面（可能是纯线框或点云）".into()),
        5 => return Err("写 glTF 输出文件失败（磁盘满或缓存目录不可写）".into()),
        6 => return Err("OCCT 处理这个文件时内部出错（文件可能损坏）".into()),
        _ => return Err(format!("CAD 转换失败（rc={rc}）")),
    }
    let bin = out_gltf.trim_end_matches(".gltf").to_string() + ".bin";
    Ok(json!({
        "gltf": out_gltf,
        "bin": bin,
        "triangles": std::fs::metadata(&bin).map(|m| m.len()).unwrap_or(0),
    }))
}

#[cfg(no_occt)]
pub fn to_gltf(_path: &str, _out_gltf: &str, _deflection: f64, _angle: f64) -> Result<Value, String> {
    Err(unavailable_error())
}

/// 三角化质量档位 —— 让用户选「快」还是「细」，而不是我替他猜。
pub fn quality_preset(name: &str) -> (f64, f64) {
    match name {
        // (deflection, angle)
        "fine" => (0.05, 0.2),
        "balanced" => (0.2, 0.5),
        "fast" => (0.8, 0.9),
        _ => (0.2, 0.5),
    }
}

/// 供命令层用：一步到位地转出 glTF 到缓存目录。
#[cfg(not(no_occt))]
pub fn convert_cached(path: &str, quality: &str) -> Result<Value, String> {
    convert_cached_in(&crate::paths::data_dir()?.join("cad-cache"), path, quality)
}

#[cfg(no_occt)]
pub fn convert_cached(_path: &str, _quality: &str) -> Result<Value, String> {
    Err(unavailable_error())
}

/// 缓存键 = 源文件完整路径的哈希 + 质量档；`.src` 戳记记下转换时源文件的
/// 路径、大小与 mtime，三者都对上且 .gltf/.bin 都在才算命中。
///
/// 🔴 只用文件名做键时，不同目录下的同名 CAD 文件会互相顶替缓存；
///    只比 mtime 则认不出「换成了一个更旧的文件」。
#[cfg(not(no_occt))]
fn convert_cached_in(dir: &Path, path: &str, quality: &str) -> Result<Value, String> {
    // 两个同源转换同时未命中时会一起删戳记、一起写同一个 .gltf/.bin，
    // 先返回的一方可能让前端读到半文件。转换很重但很少并发，用一把
    // 进程内锁串行化即可，代价远小于缓存损坏。
    static CACHE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = CACHE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let quality = match quality {
        "fine" | "fast" => quality,
        _ => "balanced",
    };
    let (deflection, angle) = quality_preset(quality);
    let src = std::fs::canonicalize(path).map_err(|e| format!("读源文件失败：{e}"))?;
    let meta = std::fs::metadata(&src).map_err(|e| format!("读源文件失败：{e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let src_text = src.to_string_lossy();
    let stamp = format!("{src_text}\n{}\n{mtime}\n", meta.len());
    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("model");
    let key = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(src_text.as_bytes()));
    let name = format!("{stem}-{}-{quality}", &key[..16]);

    std::fs::create_dir_all(dir).map_err(|e| format!("建缓存目录失败：{e}"))?;
    let out = dir.join(format!("{name}.gltf"));
    let bin = dir.join(format!("{name}.bin"));
    let stamp_path = dir.join(format!("{name}.src"));

    // 缓存命中就直接复用 —— 同一个文件反复打开不该每次都重新三角化
    let fresh = std::fs::read_to_string(&stamp_path).ok().as_deref() == Some(stamp.as_str());
    if fresh && out.is_file() && bin.is_file() {
        let info = probe(path, deflection)?;
        return Ok(json!({
            "gltf": out.to_string_lossy(),
            "bin": bin.to_string_lossy(),
            "cached": true,
            "info": info,
        }));
    }

    // 戳记最后写：转换中途失败时旧戳记已删，下次不会把半成品当命中
    let _ = std::fs::remove_file(&stamp_path);
    let r = to_gltf(path, &out.to_string_lossy(), deflection, angle)?;
    let _ = std::fs::write(&stamp_path, &stamp);
    let info = probe(path, deflection)?;
    Ok(json!({
        "gltf": out.to_string_lossy(),
        "bin": r["bin"],
        "cached": false,
        "info": info,
    }))
}
#[cfg(all(test, not(no_occt)))]
mod tests {
    use super::*;

    #[test]
    fn cache_is_keyed_by_full_path_and_hit_returns_existing_bin() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-cad-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let step = include_bytes!("testdata/box.step");
        let cache = root.join("cache");
        let (a, b) = (root.join("a/box.step"), root.join("b/box.step"));
        for p in [&a, &b] {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, step).unwrap();
        }
        let convert = |p: &Path| convert_cached_in(&cache, p.to_str().unwrap(), "balanced").unwrap();

        let first = convert(&a);
        assert_eq!(first["cached"], false);

        let gltf: Value =
            serde_json::from_str(&std::fs::read_to_string(first["gltf"].as_str().unwrap()).unwrap()).unwrap();
        let count = |i: usize| gltf["accessors"][i]["count"].as_u64().unwrap() as usize;
        assert_eq!(count(1), count(0));
        let bin_bytes = std::fs::read(first["bin"].as_str().unwrap()).unwrap();
        let nrm_off = gltf["bufferViews"][1]["byteOffset"].as_u64().unwrap() as usize;
        for n in 0..count(1) {
            let v: Vec<f32> = (0..3)
                .map(|k| f32::from_le_bytes(bin_bytes[nrm_off + (n * 3 + k) * 4..][..4].try_into().unwrap()))
                .collect();
            let axis_aligned_unit = v.iter().filter(|c| (c.abs() - 1.0).abs() < 1e-3).count() == 1
                && v.iter().filter(|c| c.abs() < 1e-3).count() == 2;
            assert!(axis_aligned_unit, "box normal {n} is {v:?}");
        }

        let hit = convert(&a);
        assert_eq!(hit["cached"], true);
        assert_eq!(hit["gltf"], first["gltf"]);
        assert_eq!(hit["bin"], first["bin"]);
        assert!(Path::new(hit["bin"].as_str().unwrap()).is_file());

        let other = convert(&b);
        assert_eq!(other["cached"], false);
        assert_ne!(other["gltf"], first["gltf"]);

        std::fs::remove_file(first["bin"].as_str().unwrap()).unwrap();
        assert_eq!(convert(&a)["cached"], false);
        assert!(Path::new(first["bin"].as_str().unwrap()).is_file());

        let mut changed = step.to_vec();
        changed.extend_from_slice(b"\n");
        std::fs::write(&a, changed).unwrap();
        assert_eq!(convert(&a)["cached"], false);
        assert_eq!(convert(&a)["cached"], true);

        std::fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(all(test, no_occt))]
mod no_occt_tests {
    use super::*;

    #[test]
    fn missing_occt_is_a_real_runtime_downgrade() {
        assert!(!is_supported("/tmp/example.step"));
        assert!(probe("/tmp/example.step", 0.2).unwrap_err().contains("缺少 OCCT"));
        assert!(to_gltf("/tmp/example.step", "/tmp/example.gltf", 0.2, 0.5)
            .unwrap_err()
            .contains("缺少 OCCT"));
    }
}
