// OneOmi 应用入口。
//
// 🔴 启动即建好数据目录，并清理上一次崩溃可能残留的控制锁 ——
//    agent 会因为锁存在而一直报"控制通道忙"，那是最难查的一类问题。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args = std::env::args().collect::<Vec<_>>();
    if let Some(code) = oneomi_lib::cad::maybe_run_worker(&args) {
        std::process::exit(code);
    }
    let _instance_guard = match oneomi_lib::acquire_instance_lock() {
        Ok(Some(guard)) => guard,
        Ok(None) => return,
        Err(error) => {
            eprintln!("OneOmi 单实例锁失败：{error}");
            return;
        }
    };
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // 数据目录：先按版本迁移（迁移前自动备份），再清掉陈旧的控制锁
            let migration = oneomi_lib::migrate::run_startup();
            if let Some(error) = &migration.error {
                eprintln!("OneOmi 数据迁移未完成：{error}");
            }
            let _ = oneomi_lib::cleanup_stale_locks();
            let _ = oneomi_lib::menu::build_menu(app.handle(), false);
            let _ = app;
            Ok(())
        })
        .on_window_event(|_window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                oneomi_lib::codex_runner::cancel_all();
                oneomi_lib::agent_host::shutdown();
            }
        })
        .invoke_handler(tauri::generate_handler![
            oneomi_lib::commands::probe_file,
            oneomi_lib::commands::list_dir,
            oneomi_lib::commands::list_dir_deep_command,
            oneomi_lib::commands::read_text_file,
            oneomi_lib::commands::save_text_file,
            oneomi_lib::commands::read_binary_file,
            oneomi_lib::file_reader::open_file_reader,
            oneomi_lib::file_reader::read_file_chunk,
            oneomi_lib::file_reader::hash_file_reader,
            oneomi_lib::file_reader::close_file_reader,
            oneomi_lib::file_reader::prepare_media_stream,
            oneomi_lib::office::office_prepare,
            oneomi_lib::office::office_cancel,
            oneomi_lib::epub::epub_open,
            oneomi_lib::epub::epub_chapter,
            oneomi_lib::epub::epub_search,
            oneomi_lib::tabular::table_page,
            oneomi_lib::tabular::table_search,
            oneomi_lib::tabular::text_page,
            oneomi_lib::commands::read_image,
            oneomi_lib::commands::read_heic_preview,
            oneomi_lib::commands::read_app_data,
            oneomi_lib::commands::write_app_data,
            oneomi_lib::commands::open_external,
            oneomi_lib::commands::open_url,
            oneomi_lib::commands::reveal_in_finder,
            oneomi_lib::commands::list_sessions,
            oneomi_lib::commands::read_conversation,
            oneomi_lib::commands::delete_session,
            oneomi_lib::session_trash::list_deleted_sessions,
            oneomi_lib::session_trash::restore_deleted_session,
            oneomi_lib::knowledge::knowledge_search_text,
            oneomi_lib::commands::user_say,
            oneomi_lib::commands::agent_status,
            oneomi_lib::commands::prepare_onboarding_sample,
            oneomi_lib::commands::agent_setup_status,
            oneomi_lib::commands::take_control_request,
            oneomi_lib::commands::reply_control,
            oneomi_lib::commands::take_app_request,
            oneomi_lib::commands::reply_app,
            oneomi_lib::commands::write_debug_log,
            oneomi_lib::commands::probe_cad,
            oneomi_lib::commands::convert_cad,
            oneomi_lib::commands::cad_supported,
            oneomi_lib::commands::cad_quality_presets,
            oneomi_lib::commands::write_output,
            oneomi_lib::commands::extract_view_text,
            // 🔴 漏注册不会编译报错，只是前端 invoke 报 "command not found"。
            //    lib.rs 的 `every_command_is_registered` 盯着这张表。
            oneomi_lib::commands::copy_file,
            oneomi_lib::commands::capture_window,
            oneomi_lib::commands::read_psd_preview,
            oneomi_lib::commands::read_html_inlined,
            oneomi_lib::commands::read_raw_preview,
            oneomi_lib::commands::update_menu,
            oneomi_lib::commands::set_theme,
            oneomi_lib::versions::list_versions,
            oneomi_lib::versions::read_version,
            oneomi_lib::versions::delete_version,
            oneomi_lib::versions::snapshot_now,
            oneomi_lib::versions::restore_version,
            oneomi_lib::versions::prune_versions,
            oneomi_lib::versions::versions_usage,
            oneomi_lib::reading_ai::reading_ai_status,
            oneomi_lib::reading_ai::run_reading_ai,
            oneomi_lib::reading_ai::cancel_reading_ai,
            oneomi_lib::model::model_settings_get,
            oneomi_lib::model::model_settings_save,
            oneomi_lib::model::model_key_set,
            oneomi_lib::model::model_key_confirm_host,
            oneomi_lib::model::model_test,
            oneomi_lib::migrate::data_migration_status,
            oneomi_lib::data_backup::data_export,
            oneomi_lib::data_backup::data_backup_inspect,
            oneomi_lib::data_backup::data_restore,
            oneomi_lib::updater::update_check,
            oneomi_lib::updater::update_download,
            oneomi_lib::updater::update_install,
            oneomi_lib::pdf_ocr::recognize_pdf_page,
            oneomi_lib::knowledge::knowledge_preview_library,
            oneomi_lib::knowledge::knowledge_add_library,
            oneomi_lib::knowledge::knowledge_libraries,
            oneomi_lib::knowledge::knowledge_documents,
            oneomi_lib::knowledge::knowledge_set_library,
            oneomi_lib::knowledge::knowledge_remove_library,
            oneomi_lib::knowledge::knowledge_sync_library,
            oneomi_lib::knowledge::knowledge_ensure_document,
            oneomi_lib::knowledge::knowledge_read_document,
            oneomi_lib::knowledge::knowledge_pending_documents,
            oneomi_lib::knowledge::knowledge_upsert_document,
            oneomi_lib::knowledge::knowledge_fail_document,
            oneomi_lib::knowledge::knowledge_set_document_source_kind,
            oneomi_lib::knowledge::knowledge_scope,
            oneomi_lib::knowledge::knowledge_retrieve,
            oneomi_lib::knowledge_ai::knowledge_check,
            oneomi_lib::knowledge_ai::preview_knowledge_check,
            oneomi_lib::library_qa::library_qa_status,
            oneomi_lib::library_qa::library_qa_retrieve,
            oneomi_lib::library_qa::library_qa_ask,
            oneomi_lib::library_qa::doc_chat_retrieve,
            oneomi_lib::library_qa::doc_chat_ask,
            oneomi_lib::studio::studio_prepare,
            oneomi_lib::studio::studio_generate,
            oneomi_lib::translate::translation_status,
            oneomi_lib::translate::translation_cached,
            oneomi_lib::translate::translate_segments,
            oneomi_lib::translate::lookup_text,
            oneomi_lib::translate::translation_cache_clear,
            oneomi_lib::mindmap::knowledge_outline,
            oneomi_lib::agent_host::agent_host_start,
            oneomi_lib::agent_host::agent_host_stop,
            oneomi_lib::agent_host::agent_host_status,
            oneomi_lib::agent_task::agent_tasks,
            oneomi_lib::agent_task::agent_task_control,
            oneomi_lib::agent_task::agent_task_changes,
            oneomi_lib::agent_task::agent_task_file,
            oneomi_lib::agent_task::agent_task_apply,
            oneomi_lib::agent_task::agent_task_discard,
        ])
        .build(tauri::generate_context!())
        .expect("OneOmi 启动失败");
    app.run(|_app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            oneomi_lib::codex_runner::cancel_all();
            oneomi_lib::agent_host::shutdown();
        }
    });
}
