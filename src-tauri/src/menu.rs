// 原生菜单与窗口控制 —— 对应原版的 build_menu / set_menu_labels /
// set_titlebar_theme / bring_to_front / native_save_panel。
//
// 🔴 为什么菜单要做原生：这是 macOS 应用的基本礼仪。浏览器的
//    `contextmenu` 事件做出来的"仿菜单"没有键盘快捷键、没有
//    Services 集成、Cmd-C 在文本框里还会和复制冲突。原生 NSMenu
//    由系统接管这些，代价是要写一层薄胶水。

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager};

/// 菜单事件名（前端监听）。
pub const MENU_EVENT: &str = "menu://action";

/// 🔴 已建菜单项的句柄表。
///
///    `Menu::get(id)` 只查**顶层**菜单项，而要改启用状态的条目全都埋在
///    「文件」「显示」子菜单里 —— 于是 `set_menu_labels` 每次都空跑，
///    打开文件后「另存为」「上一页」这类按钮永远灰着。
///    子菜单建好后把句柄留在这里，后续只改状态、不重建菜单
///    （重建会让用户正在悬停的高亮消失，看起来像闪了一下）。
static MENU_ITEMS: LazyLock<Mutex<HashMap<&'static str, tauri::menu::MenuItem<tauri::Wry>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static MENU_HANDLER_INSTALLED: AtomicBool = AtomicBool::new(false);

/// 安装菜单栏。
///
/// `document` 为 None 时菜单项灰掉 —— 打开应用但没开文件时，
/// 「导出 PDF」这类操作本就不该可点。
pub fn build_menu(app: &AppHandle, has_doc: bool) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

    let open = MenuItem::with_id(app, "file.open", "打开…", true, Some("CmdOrCtrl+O"))
        .map_err(|e| e.to_string())?;
    let new_file = MenuItem::with_id(app, "file.new", "新建文档", true, Some("CmdOrCtrl+N"))
        .map_err(|e| e.to_string())?;
    let open_recent = MenuItem::with_id(app, "file.recent", "最近打开", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let close = MenuItem::with_id(app, "file.close", "关闭文档", has_doc, Some("CmdOrCtrl+W"))
        .map_err(|e| e.to_string())?;
    let save_as = MenuItem::with_id(app, "file.saveas", "另存为…", has_doc, Some("CmdOrCtrl+Shift+S"))
        .map_err(|e| e.to_string())?;
    let reveal = MenuItem::with_id(app, "file.reveal", "在访达中显示", has_doc, Some("CmdOrCtrl+Shift+R"))
        .map_err(|e| e.to_string())?;

    let file_menu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &new_file,
            &open,
            &open_recent,
            &PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?,
            &close,
            &PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?,
            &save_as,
            &reveal,
        ],
    )
    .map_err(|e| e.to_string())?;

    let go_prev = MenuItem::with_id(app, "nav.prev", "上一页", has_doc, Some("CmdOrCtrl+Left"))
        .map_err(|e| e.to_string())?;
    let go_next = MenuItem::with_id(app, "nav.next", "下一页", has_doc, Some("CmdOrCtrl+Right"))
        .map_err(|e| e.to_string())?;
    let zoom_fit = MenuItem::with_id(app, "view.fit", "适应窗口", has_doc, Some("CmdOrCtrl+0"))
        .map_err(|e| e.to_string())?;
    let zoom_in = MenuItem::with_id(app, "view.zoomin", "放大", true, Some("CmdOrCtrl+Plus"))
        .map_err(|e| e.to_string())?;
    let zoom_out = MenuItem::with_id(app, "view.zoomout", "缩小", true, Some("CmdOrCtrl+-"))
        .map_err(|e| e.to_string())?;
    let rotate = MenuItem::with_id(app, "view.rotate", "旋转", has_doc, Some("CmdOrCtrl+R"))
        .map_err(|e| e.to_string())?;

    let view_menu = Submenu::with_items(
        app,
        "显示",
        true,
        &[
            &go_prev,
            &go_next,
            &PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?,
            &zoom_fit,
            &zoom_in,
            &zoom_out,
            &rotate,
        ],
    )
    .map_err(|e| e.to_string())?;

    let agent = MenuItem::with_id(app, "agent.toggle", "Agent 面板", true, Some("CmdOrCtrl+Alt+A"))
        .map_err(|e| e.to_string())?;
    let shot = MenuItem::with_id(app, "agent.shot", "截取当前画面", true, Some("CmdOrCtrl+Alt+S"))
        .map_err(|e| e.to_string())?;
    let say = MenuItem::with_id(app, "agent.say", "对 Agent 说话", true, Some("CmdOrCtrl+Return"))
        .map_err(|e| e.to_string())?;

    let agent_menu = Submenu::with_items(app, "Agent", true, &[&say, &shot, &agent])
        .map_err(|e| e.to_string())?;
    // The platform default Quit item terminates the app directly on macOS.
    // Replace it with a normal menu item so the frontend can run LeaveGuard.
    let guarded_quit = MenuItem::with_id(app, "app.quit", "退出 OneOmi", true, Some("CmdOrCtrl+Q"))
        .map_err(|e| e.to_string())?;

    #[cfg(not(target_os = "macos"))]
    file_menu.append(&guarded_quit).map_err(|e| e.to_string())?;

    // 🔴 留住句柄：子菜单里的条目没法再通过 Menu::get 找到（见 MENU_ITEMS）。
    {
        let mut items = MENU_ITEMS.lock();
        items.clear();
        for (id, item) in [
            ("file.close", &close),
            ("file.saveas", &save_as),
            ("file.reveal", &reveal),
            ("file.open", &open),
            ("file.new", &new_file),
            ("nav.prev", &go_prev),
            ("nav.next", &go_next),
            ("view.fit", &zoom_fit),
            ("view.zoomin", &zoom_in),
            ("view.zoomout", &zoom_out),
            ("view.rotate", &rotate),
            ("agent.toggle", &agent),
            ("agent.shot", &shot),
            ("agent.say", &say),
        ] {
            items.insert(id, item.clone());
        }
    }

    // 保留系统应用菜单和编辑菜单，否则 macOS 会把第一个自定义菜单
    // 当作应用菜单，且复制/粘贴/退出等原生快捷键会丢失。
    let defaults = Menu::default(app).map_err(|e| e.to_string())?;
    let menu = Menu::new(app).map_err(|e| e.to_string())?;
    for item in defaults.items().map_err(|e| e.to_string())? {
        let title = item.as_submenu().and_then(|submenu| submenu.text().ok());
        match title.as_deref() {
            Some("File") => menu.append(&file_menu),
            Some("View") => {
                menu.append(&view_menu).map_err(|e| e.to_string())?;
                menu.append(&agent_menu)
            }
            _ => {
                // On macOS the default app submenu contains a predefined Quit
                // item. Remove only that item and append our guarded action;
                // all other About/Services/Hide entries stay native.
                if let Some(submenu) = item.as_submenu() {
                    let quit_items = submenu
                        .items()
                        .map_err(|e| e.to_string())?
                        .into_iter()
                        .filter(|child| {
                            child
                                .as_predefined_menuitem()
                                .and_then(|predefined| predefined.text().ok())
                                .map(|text| text.contains("Quit") || text.contains("Exit"))
                                .unwrap_or(false)
                        })
                        .collect::<Vec<_>>();
                    let has_quit = !quit_items.is_empty();
                    for child in quit_items {
                        submenu.remove(&child).map_err(|e| e.to_string())?;
                    }
                    if has_quit {
                        submenu.append(&guarded_quit).map_err(|e| e.to_string())?;
                    }
                }
                menu.append(&item)
            }
        }.map_err(|e| e.to_string())?;
    }
    app.set_menu(menu).map_err(|e| e.to_string())?;

    // 🔴 菜单点击本身不会自动到前端 —— 必须在这里注册回调再 emit。
    //    build_menu 既由启动 setup 调用，也可能被命令重复调用（开发环境
    //    StrictMode 还会重复执行前端 effect），所以回调只能安装一次。
    if !MENU_HANDLER_INSTALLED.swap(true, Ordering::AcqRel) {
        app.on_menu_event(move |app, event| {
            let id = event.id().0.as_str().to_string();
            let _ = emit_menu(app, &id);
        });
    }

    Ok(())
}

/// 菜单项启用状态随文档切换而变。
///
/// 只改 enabled，不重建菜单 —— 重建会让用户正在悬停的高亮消失。
///
/// 🔴 状态必须从 `MENU_ITEMS` 取句柄。原先走 `app.menu().get(id)`，
///    而 `Menu::get` 只在**顶层**找：目标条目全在子菜单里，于是这里
///    每次都匹配不到，菜单启用状态从来就没更新过。
pub fn set_menu_labels(app: &AppHandle, has_doc: bool, name: Option<&str>) -> Result<Value, String> {
    let mut changed = vec![];
    {
        let items = MENU_ITEMS.lock();
        for (id, enabled) in [
            ("file.close", has_doc),
            ("file.saveas", has_doc),
            ("file.reveal", has_doc),
            ("nav.prev", has_doc),
            ("nav.next", has_doc),
            ("view.fit", has_doc),
            ("view.rotate", has_doc),
        ] {
            let Some(item) = items.get(id) else {
                continue;
            };
            // 单项失败不该让整次更新中止 —— 状态没更新只是小瑕疵，崩溃不是
            if item.set_enabled(enabled).is_ok() {
                changed.push(json!({ "id": id, "enabled": enabled }));
            }
        }
    }

    // 标题栏上的文件名
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_title(name.map(|n| format!("{n} — OneOmi")).as_deref().unwrap_or("OneOmi"));
    }
    Ok(json!({ "changed": changed, "hasDoc": has_doc }))
}

/// 把应用窗口前置到最前。
///
/// `open` 打开的文件在后台时，用户看不到 —— 「打开」必须真的
/// 弹到眼前，否则 agent 干完活用户不知道结果在哪。
pub fn bring_to_front(app: &AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        // 🔴 顺序要紧：先 unminimize 再 show，否则从最小化状态恢复时
        //    show() 会被系统忽略，窗口就"没反应"了。
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    Ok(())
}

/// 前端收到菜单事件后派活。
pub fn emit_menu(app: &AppHandle, action: &str) -> Result<(), String> {
    app.emit(MENU_EVENT, json!({ "action": action }))
        .map_err(|e| e.to_string())
}

/// 标题栏主题（跟随系统或强制）。
pub fn set_titlebar_theme(app: &AppHandle, dark: Option<bool>) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        // 🔴 Theme 没有 Default 实现 —— "跟随系统"在 Tauri 里就是不调
        //    set_theme，让它保持默认的跟随行为。
        let theme = match dark {
            Some(true) => Some(tauri::Theme::Dark),
            Some(false) => Some(tauri::Theme::Light),
            None => None,
        };
        w.set_theme(theme).map_err(|e| e.to_string())?;
    }
    Ok(())
}
