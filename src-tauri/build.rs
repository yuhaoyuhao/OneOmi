// 构建脚本：编译并链接 OCCT CAD 桥接层。
//
// 🔴 为什么走 C++ 而不是 Rust FFI：
//    OCCT 的 handle 是引用计数模板，异常与 ABI 约定都和 Rust 的
//    extern "C" 不兼容。手写声明能链接，但异常传播与临时对象析构
//    时机会踩很难查的坑。胶水用 C++ 写，边界收在三个纯 C 函数上。
//
// 🔴 为什么用 vendor 里的 dylib 而不是自己编 OCCT：
//    自编 OCCT 要 40+ 分钟编译，还要拉 CMake 与 FreeType/TCL 等依赖；
//    而 vendor/occt 里已经是 arm64 二进制。同版本同 ABI，直接链接即可。
//    release 打包时由 tauri.conf.json 的 bundle.macOS.frameworks 负责把
//    这些库放入 App/Contents/Frameworks；postbuild 只做只读依赖与签名验证。

use std::path::{Path, PathBuf};
use std::process::Command;

/// OCCT 头文件目录（构建期需要，运行期不需要）。
fn occt_include_dir() -> Option<PathBuf> {
    // 优先用构建期准备好的头文件副本
    let local = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/occt/include");
    if local.join("STEPControl").is_dir() {
        return Some(local);
    }
    // 备选：源码树（开发时解包在 .scratch 下）
    let src = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .join(".scratch/occt-src/OCCT-7_9_0/src");
    if src.join("STEPControl").is_dir() {
        return Some(src);
    }
    None
}

/// 把多级 include 路径展开成 -I 参数。
fn include_flags(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(root) {
        for e in rd.flatten() {
            if e.path().is_dir() {
                out.push(format!("-I{}", e.path().display()));
            }
        }
    }
    out.sort();
    out
}

fn occt_lib_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.join("vendor/occt"))
        .unwrap_or_else(|| PathBuf::from("vendor/occt"))
}

fn main() {
    println!("cargo:rustc-check-cfg=cfg(no_occt)");
    compile_pdf_ocr_helper();
    prepare_embedding_resources();
    tauri_build::build();
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let bridge_src = manifest
        .parent()
        .unwrap()
        .join("native/cad_bridge.cpp");

    println!("cargo:rerun-if-changed={}", bridge_src.display());
    println!("cargo:rerun-if-env-changed=ONEOMI_NO_OCCT");

    if std::env::var("ONEOMI_NO_OCCT").as_deref() == Ok("1") {
        println!("cargo:warning=ONEOMI_NO_OCCT=1，使用 CAD no_occt 降级桩");
        println!("cargo:rustc-cfg=no_occt");
        return;
    }

    // vendor/occt 只有 macOS arm64 的 dylib，链接参数也是 Apple 专用。
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        println!("cargo:warning=OCCT 只随 macOS 构建，CAD 转换在此目标上不可用");
        println!("cargo:rustc-cfg=no_occt");
        return;
    }

    let Some(inc) = occt_include_dir() else {
        println!("cargo:warning=OCCT 头文件缺失，CAD 转换能力将不可用");
        // 不写链接参数：Rust 侧由 cad.rs 的 no_occt 桩返回可读错误
        println!("cargo:rustc-cfg=no_occt");
        return;
    };

    let lib_dir = occt_lib_dir();
    println!("cargo:rerun-if-changed={}", lib_dir.display());

    let obj = out_dir.join("cad_bridge.o");
    let mut cmd = Command::new("clang++");
    cmd.arg("-std=c++17").arg("-O2").arg("-w")
        .arg("-c")
        .arg("-o").arg(&obj)
        .arg(&bridge_src);

    for f in include_flags(&inc) {
        cmd.arg(f);
    }
    cmd.arg(format!("-I{}", inc.display()));

    let status = cmd.status();
    match status {
        Ok(s) if s.success() => {}
        Ok(s) => panic!("编译 CAD 桥接层失败（exit {:?}）", s.code()),
        Err(e) => {
            println!("cargo:warning=找不到 clang++（{}），CAD 转换不可用", e);
            println!("cargo:rustc-cfg=no_occt");
            return;
        }
    }

    // 🔴 关键：把 .o 显式交给链接器。
    //    cargo 不会自动把 OUT_DIR 里的目标文件链进来 —— 它只认 Cargo.toml
    //    声明的 crate。所以必须用 rustc-link-arg 指名道姓地说"链这个"。
    println!("cargo:rustc-link-arg={}", obj.display());

    println!("cargo:rustc-link-lib=dylib=c++");
    // 🔴 不在 build.rs 里手写库清单：清单与 vendor 一旦漂移，
    //    旧代码只会 `if path.exists()` 静默跳过，直到运行期才炸。
    //    这里直接以 vendor/occt 的实际文件为准；缺依赖由链接器报错。
    let libs = occt_libraries(&lib_dir);
    if libs.is_empty() {
        println!("cargo:warning=vendor/occt 里没有 lib*.7.9.dylib，CAD 转换不可用");
        println!("cargo:rustc-cfg=no_occt");
        return;
    }
    for path in libs {
        println!("cargo:rustc-link-arg={}", path.display());
    }
    // OCCT 内部用 @rpath，运行期从 App 的 Frameworks 目录找
    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
    println!("cargo:rustc-link-arg=-Wl,-rpath,@loader_path/../Frameworks");
    if std::env::var("PROFILE").as_deref() == Ok("debug") {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{}", lib_dir.display());
    }

    // 链接完同步一份开发副本到 src-tauri/Frameworks；release 打包时
    // 由 tauri.conf.json 的 bundle.macOS.frameworks 负责正式收集这些库。
    sync_frameworks_after_link();
}

/// Verify the pinned offline embedding resource tree before Tauri copies it
/// into `Contents/Resources/embedding`. The helper is prebuilt for macOS
/// arm64; model/tokenizer bytes are checked by scripts/embedding-runtime.mjs.
fn prepare_embedding_resources() {
    println!("cargo:rerun-if-changed=../vendor/embedding");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        println!("cargo:warning=offline embedding resources are only bundled on macOS");
        return;
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let root = manifest.parent().unwrap().join("vendor/embedding");
    let required = [
        root.join("oneomi-embedding"),
        root.join("embedding-model.onnx"),
        root.join("embedding-tokenizer.json"),
        root.join("embedding-manifest.json"),
        root.join("Frameworks/libonnxruntime.1.20.1.dylib"),
        root.join("LICENSE-MODEL.txt"),
        root.join("MODEL-PROVENANCE.txt"),
        root.join("LICENSE-ONNXRUNTIME.txt"),
        root.join("ThirdPartyNotices-ONNXRUNTIME.txt"),
    ];
    for path in required {
        if !path.is_file() {
            panic!(
                "缺少 offline embedding resource：{}\n\
                 先运行 node scripts/prepare-embedding-runtime.mjs 查看缺失项与生成步骤",
                path.display()
            );
        }
    }
}

/// Compile the tiny Vision-based OCR executable that is shipped as a Tauri
/// sidecar. Keeping this in the build script means an installed app never
/// needs Swift or Xcode on the user's machine. The output is deliberately
/// written under `src-tauri/binaries`, where Tauri's `externalBin` lookup
/// expects the target-suffixed sidecar before bundling.
fn compile_pdf_ocr_helper() {
    println!("cargo:rerun-if-changed=../native/pdf_ocr.swift");

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        println!("cargo:warning=PDF OCR helper is only available on macOS");
        return;
    }

    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let source = manifest.parent().unwrap().join("native/pdf_ocr.swift");
    let target = std::env::var("TARGET").unwrap_or_else(|_| "aarch64-apple-darwin".into());
    let binaries = manifest.join("binaries");
    if let Err(error) = std::fs::create_dir_all(&binaries) {
        panic!("创建 OCR helper 输出目录失败：{error}");
    }
    let output = binaries.join(format!("oneomi-ocr-{target}"));

    // Swift 6's module interfaces in the CommandLineTools SDK currently use
    // Swift 5 compatibility mode. An explicit cache under OUT_DIR avoids the
    // default home-directory cache, which may be read-only in CI/sandboxed
    // builds, and also keeps per-target module state separate.
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let module_cache = out_dir.join("swift-module-cache");
    if let Err(error) = std::fs::create_dir_all(&module_cache) {
        panic!("创建 Swift module cache 失败：{error}");
    }

    let swift_target = match target.as_str() {
        "aarch64-apple-darwin" => "arm64-apple-macosx11.0",
        "x86_64-apple-darwin" => "x86_64-apple-macosx11.0",
        _ => {
            println!("cargo:warning=未知 macOS 目标 {target}，跳过 PDF OCR helper");
            return;
        }
    };

    let status = Command::new("swiftc")
        .arg("-swift-version")
        .arg("5")
        .arg("-target")
        .arg(swift_target)
        .arg("-O")
        .arg("-module-cache-path")
        .arg(&module_cache)
        .arg("-framework")
        .arg("Foundation")
        .arg("-framework")
        .arg("ImageIO")
        .arg("-framework")
        .arg("Vision")
        .arg("-framework")
        .arg("CoreGraphics")
        .arg("-o")
        .arg(&output)
        .arg(&source)
        .status()
        .unwrap_or_else(|error| panic!("启动 swiftc 编译 PDF OCR helper 失败：{error}"));

    if !status.success() {
        panic!("编译 PDF OCR helper 失败（swiftc exit {:?}）", status.code());
    }
    println!("cargo:warning=PDF OCR helper 已编译：{}", output.display());
}

/// vendor/occt 下实际的 OCCT 动态库，按文件名排序保证构建可复现。
fn occt_libraries(lib_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(lib_dir) else {
        return Vec::new();
    };
    let mut libs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("lib") && name.ends_with(".7.9.dylib"))
        })
        .collect();
    libs.sort();
    libs
}
/// 维护 `src-tauri/Frameworks` 中供开发与构建检查使用的本地副本。
///
/// release 打包不依赖这个函数把库塞进 `.app`：Tauri 已通过
/// `bundle.macOS.frameworks` 声明正式的 bundle 输入，并在签名前放入
/// `Contents/Frameworks`。这里仍同步开发副本，避免 vendor 更新后本地
/// 链接检查继续使用旧文件；发布后的 postbuild 不会再修改已签名 bundle。
fn sync_frameworks_after_link() {
    let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") else { return };
    let manifest = PathBuf::from(manifest);
    let lib_dir = occt_lib_dir();
    let fw_src = manifest.join("Frameworks");
    if !fw_src.is_dir() {
        let _ = std::fs::create_dir_all(&fw_src);
    }
    // vendor 是真源，Frameworks 是开发与构建检查用的副本
    let _ = std::fs::create_dir_all(&fw_src);
    // 🔴 build.rs 只能用标准库 —— walkdir 那些是**运行时**依赖，
    //    不在 build-dependencies 里（就算加上也要多编一次，纯浪费）。
    if let Ok(rd) = std::fs::read_dir(&lib_dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) == Some("dylib") {
                if let Some(name) = p.file_name().and_then(|x| x.to_str()) {
                    let destination = fw_src.join(name);
                    if std::fs::read(&p).ok() != std::fs::read(&destination).ok() {
                        let _ = std::fs::copy(&p, destination);
                    }
                }
            }
        }
    }
    println!("cargo:warning=OCCT 库已同步到 {}", fw_src.display());
}
