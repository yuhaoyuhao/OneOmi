//! 文档导图（2.0 B3）的命令入口。章节骨架与摘录定位在 `knowledge::outline`。

use serde::Deserialize;

use crate::knowledge::{self, DocumentOutline, ReadingSourceWire};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutlineRequest {
    pub path: String,
    /// 这篇文档里的摘录，顺序与返回的 `placements` 一一对应。
    pub sources: Vec<ReadingSourceWire>,
}

/// 读出文档的章节骨架，并给每条摘录定位章节。只读本机索引，不调用模型。
/// 前端必须先对这篇文档调用 `knowledge_ensure_document` 并等提取完成。
#[tauri::command]
pub async fn knowledge_outline(input: OutlineRequest) -> Result<DocumentOutline, String> {
    if input.sources.len() > knowledge::OUTLINE_MAX_SOURCES {
        return Err(format!("一篇文档一次最多整理 {} 条摘录", knowledge::OUTLINE_MAX_SOURCES));
    }
    tauri::async_runtime::spawn_blocking(move || knowledge::document_outline(&input.path, &input.sources))
        .await
        .map_err(|_| "文档导图读取线程异常".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_rejects_unknown_fields() {
        let ok: Result<OutlineRequest, _> = serde_json::from_str(r#"{"path":"/a.md","sources":[]}"#);
        assert!(ok.is_ok());
        let extra: Result<OutlineRequest, _> = serde_json::from_str(r#"{"path":"/a.md","sources":[],"x":1}"#);
        assert!(extra.is_err());
    }
}
