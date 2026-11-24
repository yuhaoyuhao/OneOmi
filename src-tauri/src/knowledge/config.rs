//! 知识库的用户配置在数据目录里的副本：`knowledge-libraries.json`。
//!
//! 库目录、排除规则、暂停状态和文档的来源标签是用户自己设的，原来只存在
//! `knowledge.sqlite3` 里。备份不含这个数据库（它是可重建的索引），
//! 所以换机器或恢复备份后，这些设置全部丢失。
//!
//! 现在每次改配置都把它写进这个 JSON 文件；它是普通的用户数据文件，随备份导出与恢复。
//! 打开数据库时，如果文件内容不是上次由本程序写下的那一版（恢复了备份、
//! 或者数据库是新建的），就按文件补回缺少的库并套用设置，再把结果写回文件。
//! 补回只增不删：数据库里有、文件里没有的库保持不动。

use super::*;

pub(crate) const CONFIG_FILE: &str = "knowledge-libraries.json";
const CONFIG_VERSION: u32 = 1;
/// knowledge_meta 里记下最后一次写出或导入的文件摘要，用来判断文件是否被外部换过。
const CONFIG_SHA_KEY: &str = "config_file_sha256";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KnowledgeConfig {
    pub version: u32,
    pub libraries: Vec<LibraryConfig>,
    pub source_kinds: Vec<SourceKindConfig>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LibraryConfig {
    pub root: String,
    pub name: String,
    pub exclusions: Vec<String>,
    pub paused: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SourceKindConfig {
    pub path: String,
    pub source_kind: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn decode_config(raw: &[u8]) -> Result<KnowledgeConfig, String> {
    let config: KnowledgeConfig =
        serde_json::from_slice(raw).map_err(|e| format!("知识库配置文件格式不对：{e}"))?;
    if config.version != CONFIG_VERSION {
        return Err(format!("不认识的知识库配置版本：{}", config.version));
    }
    for library in &config.libraries {
        validate_library_name(&library.name)?;
        validate_exclusions(&library.exclusions)?;
    }
    Ok(config)
}

pub(crate) fn validate_config_file(raw: &[u8]) -> Result<(), String> {
    decode_config(raw).map(|_| ())
}

impl KnowledgeDb {
    /// 当前数据库里的用户配置。只记标过来源的文档（默认「未标注」不记）。
    pub(crate) fn config_snapshot(&self) -> Result<KnowledgeConfig, String> {
        let libraries = self
            .all_libraries()?
            .into_iter()
            .map(|row| LibraryConfig {
                root: row.root,
                name: row.name,
                exclusions: row.exclusions,
                paused: row.paused,
            })
            .collect();
        let mut statement = self
            .conn
            .prepare("SELECT path, source_kind FROM documents WHERE active = 1 AND source_kind <> 'unlabeled' ORDER BY path")
            .map_err(|e| format!("读取来源标签失败：{e}"))?;
        let source_kinds = statement
            .query_map([], |row| Ok(SourceKindConfig { path: row.get(0)?, source_kind: row.get(1)? }))
            .map_err(|e| format!("读取来源标签失败：{e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("读取来源标签失败：{e}"))?;
        Ok(KnowledgeConfig { version: CONFIG_VERSION, libraries, source_kinds })
    }

    fn stored_config_sha(&self) -> Result<Option<String>, String> {
        self.conn
            .query_row("SELECT value FROM knowledge_meta WHERE key = ?1", params![CONFIG_SHA_KEY], |row| row.get(0))
            .optional()
            .map_err(|e| format!("读取知识库配置摘要失败：{e}"))
    }

    fn store_config_sha(&self, sha: &str) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT INTO knowledge_meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![CONFIG_SHA_KEY, sha],
            )
            .map_err(|e| format!("保存知识库配置摘要失败：{e}"))?;
        Ok(())
    }

    /// 把当前配置写进 `dir/knowledge-libraries.json`。内容没变时不写。
    pub(crate) fn write_config_file(&self, dir: &Path) -> Result<(), String> {
        let raw = serde_json::to_vec_pretty(&self.config_snapshot()?)
            .map_err(|e| format!("序列化知识库配置失败：{e}"))?;
        let sha = sha256_hex(&raw);
        let path = dir.join(CONFIG_FILE);
        let _lock = crate::store::lock_app_data(&path)?;
        if self.stored_config_sha()?.as_deref() == Some(sha.as_str())
            && fs::read(&path).is_ok_and(|written| written == raw)
        {
            return Ok(());
        }
        crate::store::atomic_write(&path, &raw)?;
        self.store_config_sha(&sha)
    }

    /// 文件不是本程序上次写下的那一版时，按文件补回库与设置，再写回文件。
    /// 单个库补不回来（目录已不存在）时跳过它，不影响其余的库。
    pub(crate) fn import_config_file(&mut self, dir: &Path) -> Result<Vec<String>, String> {
        self.restore_config_file(dir, false)
    }

    pub(crate) fn config_snapshot_for_restore(&self, dir: &Path) -> Result<Option<Vec<u8>>, String> {
        let current = self.config_snapshot()?;
        if current.libraries.is_empty() && current.source_kinds.is_empty() && !dir.join(CONFIG_FILE).exists() {
            return Ok(None);
        }
        serde_json::to_vec_pretty(&current).map(Some).map_err(|e| format!("序列化知识库配置失败：{e}"))
    }

    pub(crate) fn restore_config_file(&mut self, dir: &Path, exact: bool) -> Result<Vec<String>, String> {
        let path = dir.join(CONFIG_FILE);
        let raw = match fs::read(&path) {
            Ok(raw) => Some(raw),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => return Err(format!("读取知识库配置失败：{error}")),
        };
        let config = match raw.as_deref() {
            Some(raw) => {
                if !exact && self.stored_config_sha()?.as_deref() == Some(sha256_hex(raw).as_str()) {
                    return Ok(Vec::new());
                }
                decode_config(raw)?
            }
            None if exact => KnowledgeConfig { version: CONFIG_VERSION, libraries: Vec::new(), source_kinds: Vec::new() },
            None => return Ok(Vec::new()),
        };
        let mut skipped = Vec::new();
        let existing: HashMap<String, DbLibraryRow> =
            self.all_libraries()?.into_iter().map(|row| (row.root.clone(), row)).collect();
        if exact {
            let roots: HashSet<&str> = config.libraries.iter().map(|library| library.root.as_str()).collect();
            for (root, library) in &existing {
                if !roots.contains(root.as_str()) {
                    self.remove_library(&library.id)?;
                }
            }
            self.conn.execute("UPDATE documents SET source_kind = 'unlabeled' WHERE source_kind <> 'unlabeled'", [])
                .map_err(|e| format!("清除本次导入的来源标签失败：{e}"))?;
        }
        for library in &config.libraries {
            let current = match existing.get(&library.root) {
                Some(row) => row.clone(),
                None => match self.add_library(&library.root, &library.name, library.exclusions.clone()) {
                    Ok(added) => self.library_by_id(&added.id)?,
                    Err(error) => {
                        skipped.push(format!("{}：{error}", library.root));
                        continue;
                    }
                },
            };
            // 设置相同时不调用 set_library：它会把库标成「扫描中」，等前端下一次同步。
            if current.paused != library.paused || current.exclusions != library.exclusions {
                self.set_library(&current.id, library.paused, Some(library.exclusions.clone()))?;
            }
            if current.name != library.name {
                self.conn.execute("UPDATE libraries SET name = ?2 WHERE id = ?1", params![current.id, library.name])
                    .map_err(|e| format!("恢复知识库名称失败：{e}"))?;
            }
        }
        for item in &config.source_kinds {
            let Ok(kind) = serde_json::from_value::<SourceKind>(serde_json::Value::String(item.source_kind.clone())) else {
                continue;
            };
            self.conn
                .execute(
                    "UPDATE documents SET source_kind = ?2 WHERE path = ?1 AND active = 1",
                    params![item.path, kind.as_str()],
                )
                .map_err(|e| format!("恢复来源标签失败：{e}"))?;
        }
        if raw.is_some() {
            self.write_config_file(dir)?;
        } else {
            self.conn.execute("DELETE FROM knowledge_meta WHERE key = ?1", params![CONFIG_SHA_KEY])
                .map_err(|e| format!("清除知识库配置摘要失败：{e}"))?;
        }
        Ok(skipped)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("oneomi-kconfig-{label}-{}-{}", std::process::id(), now_ms()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn library_settings_survive_a_fresh_database_through_the_config_file() {
        let root = temp_dir("root");
        fs::write(root.join("note.md"), "我的笔记").unwrap();
        fs::create_dir_all(root.join("drafts")).unwrap();
        let data = temp_dir("data");

        let mut first = KnowledgeDb::open_in_memory().unwrap();
        let library = first.add_library(root.to_str().unwrap(), "笔记库", vec!["drafts".into()]).unwrap();
        first.set_library(&library.id, true, None).unwrap();
        let document = first.documents(Some(&library.id)).unwrap().pop().unwrap();
        first.set_document_source_kind(&document.id, SourceKind::PersonalNote).unwrap();
        first.write_config_file(&data).unwrap();

        // 换机器或恢复备份：数据库是新的，只有配置文件。
        let mut second = KnowledgeDb::open_in_memory().unwrap();
        let skipped = second.import_config_file(&data).unwrap();
        assert!(skipped.is_empty(), "{skipped:?}");
        let restored = second.all_libraries().unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].name, "笔记库");
        assert_eq!(restored[0].exclusions, vec!["drafts".to_string()]);
        assert!(restored[0].paused);
        assert_eq!(second.config_snapshot().unwrap(), first.config_snapshot().unwrap());

        // 文件没有再变：第二次导入不做任何事。
        assert!(second.import_config_file(&data).unwrap().is_empty());
        assert_eq!(second.stored_config_sha().unwrap(), first.stored_config_sha().unwrap());

        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_library_whose_folder_is_gone_is_skipped_not_fatal() {
        let data = temp_dir("missing");
        let config = KnowledgeConfig {
            version: CONFIG_VERSION,
            libraries: vec![LibraryConfig {
                root: "/nonexistent/oneomi-library".into(),
                name: "丢失".into(),
                exclusions: Vec::new(),
                paused: false,
            }],
            source_kinds: Vec::new(),
        };
        fs::write(data.join(CONFIG_FILE), serde_json::to_vec(&config).unwrap()).unwrap();
        let mut db = KnowledgeDb::open_in_memory().unwrap();
        let skipped = db.import_config_file(&data).unwrap();
        assert_eq!(skipped.len(), 1);
        assert!(db.all_libraries().unwrap().is_empty());
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn undo_restores_library_settings_and_removes_imported_libraries_and_labels() {
        let original = temp_dir("undo-original");
        let added = temp_dir("undo-added");
        let data = temp_dir("undo-data");
        let note = original.join("note.md");
        fs::write(&note, "我的笔记").unwrap();
        let mut db = KnowledgeDb::open_in_memory().unwrap();
        let library = db.add_library(original.to_str().unwrap(), "原名称", Vec::new()).unwrap();
        let before = db.config_snapshot().unwrap();
        // 老数据可能只有数据库，没有配置文件。撤销副本要能从库中保留这份配置。
        let rollback = db.config_snapshot_for_restore(&data).unwrap().unwrap();
        assert!(!data.join(CONFIG_FILE).exists());

        let mut incoming = before.clone();
        incoming.libraries[0].name = "备份名称".into();
        incoming.libraries[0].paused = true;
        incoming.libraries.push(LibraryConfig {
            root: path_string(&added.canonicalize().unwrap()),
            name: "导入的库".into(),
            exclusions: Vec::new(),
            paused: false,
        });
        incoming.source_kinds.push(SourceKindConfig {
            path: path_string(&note.canonicalize().unwrap()),
            source_kind: SourceKind::PersonalNote.as_str().into(),
        });
        fs::write(data.join(CONFIG_FILE), serde_json::to_vec(&incoming).unwrap()).unwrap();
        assert!(db.restore_config_file(&data, false).unwrap().is_empty());
        assert_eq!(db.all_libraries().unwrap().len(), 2);
        assert_eq!(db.library_by_id(&library.id).unwrap().name, "备份名称");
        assert!(db.library_by_id(&library.id).unwrap().paused);
        assert_eq!(db.config_snapshot().unwrap().source_kinds, incoming.source_kinds);

        fs::write(data.join(CONFIG_FILE), rollback).unwrap();
        assert!(db.restore_config_file(&data, true).unwrap().is_empty());
        assert_eq!(db.config_snapshot().unwrap(), before);
        assert!(note.is_file());

        fs::remove_file(data.join(CONFIG_FILE)).unwrap();
        assert!(db.restore_config_file(&data, true).unwrap().is_empty());
        assert!(db.all_libraries().unwrap().is_empty());
        assert!(!data.join(CONFIG_FILE).exists());
        for dir in [original, added, data] { fs::remove_dir_all(dir).unwrap(); }
    }
}
