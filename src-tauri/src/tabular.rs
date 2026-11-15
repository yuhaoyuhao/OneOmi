//! 流式表格与文本分页读取。
//!
//! 这个模块只负责读取本地普通文件。表格索引只保存每隔一段行距的字节
//! 偏移，页读取从最近的索引点继续扫描，因此不会把整份 CSV/TSV 放进内存。

use encoding_rs::{Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, Metadata};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

#[cfg(test)]
use std::fs::OpenOptions;
#[cfg(test)]
use std::io::Write;

const INDEX_STRIDE: u64 = 1024;
const DEFAULT_TABLE_ROWS: usize = 200;
const DEFAULT_TABLE_COLS: usize = 40;
const MAX_TABLE_ROWS: usize = 500;
const MAX_TABLE_COLS: usize = 256;
const MAX_CELL_BYTES: usize = 4 * 1024 * 1024;
const MAX_PAGE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_TEXT_PAGE_BYTES: usize = 256 * 1024;
const MAX_TEXT_PAGE_BYTES: usize = 1024 * 1024;
const MAX_ENCODING_WIDTH: usize = 4;
const MAX_CACHE_ENTRIES: usize = 8;
const BUFFER_BYTES: usize = 64 * 1024;
const MAX_TABLE_SEARCH_QUERY_CHARS: usize = 1024;
const MAX_TABLE_SEARCH_HITS: usize = 100;
const MAX_TABLE_SEARCH_EXCERPT_CHARS: usize = 240;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum TextEncoding {
    Utf8,
    Gb18030,
    Utf16Le,
    Utf16Be,
}

impl TextEncoding {
    fn encoding(self) -> &'static Encoding {
        match self {
            Self::Utf8 => UTF_8,
            Self::Gb18030 => GB18030,
            Self::Utf16Le => UTF_16LE,
            Self::Utf16Be => UTF_16BE,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Utf8 => "UTF-8",
            Self::Gb18030 => "GB18030",
            Self::Utf16Le => "UTF-16LE",
            Self::Utf16Be => "UTF-16BE",
        }
    }
}

#[derive(Clone, Debug)]
struct FileIdentity {
    canonical: PathBuf,
    size: u64,
    modified_nanos: u128,
    encoding: TextEncoding,
    bom_len: u64,
    fingerprint: String,
}

fn modified_nanos(metadata: &Metadata) -> u128 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

fn identity_fingerprint(path: &Path, size: u64, modified: u128, encoding: TextEncoding) -> String {
    let key = format!(
        "{}:{}:{}:{}",
        path.to_string_lossy(),
        size,
        modified,
        encoding.label()
    );
    crate::store::fingerprint(key.as_bytes())
}

fn read_encoding_probe(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|error| format!("打开文件失败：{error}"))?;
    let mut reader = BufReader::new(file);
    let mut probe = vec![0u8; 64 * 1024 + MAX_ENCODING_WIDTH];
    let mut read = 0;
    while read < probe.len() {
        let chunk = reader
            .read(&mut probe[read..])
            .map_err(|error| format!("读取编码探测头失败：{error}"))?;
        if chunk == 0 {
            break;
        }
        read += chunk;
    }
    probe.truncate(read);
    Ok(probe)
}

fn detect_encoding(path: &Path) -> Result<(TextEncoding, u64), String> {
    let probe = read_encoding_probe(path)?;
    if probe.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Ok((TextEncoding::Utf8, 3));
    }
    if probe.starts_with(&[0xFF, 0xFE]) {
        return Ok((TextEncoding::Utf16Le, 2));
    }
    if probe.starts_with(&[0xFE, 0xFF]) {
        return Ok((TextEncoding::Utf16Be, 2));
    }

    // 探测窗口末尾可能正好落在 UTF-8 字符中间；这种情况仍按 UTF-8
    // 处理，真正的页解码会从字符边界读取，不会把它误判成 GB18030。
    match std::str::from_utf8(&probe) {
        Ok(_) => Ok((TextEncoding::Utf8, 0)),
        Err(error) if error.error_len().is_none() => Ok((TextEncoding::Utf8, 0)),
        Err(_) => Ok((TextEncoding::Gb18030, 0)),
    }
}

fn inspect_file(path: &str) -> Result<FileIdentity, String> {
    let supplied = PathBuf::from(path);
    let metadata = fs::metadata(&supplied).map_err(|error| format!("读元信息失败：{error}"))?;
    if !metadata.is_file() {
        return Err("只支持读取普通文件（目录、设备或管道不能作为分页源）".into());
    }
    let canonical = supplied
        .canonicalize()
        .map_err(|error| format!("解析文件路径失败：{error}"))?;
    let canonical_metadata = fs::metadata(&canonical)
        .map_err(|error| format!("读规范化文件元信息失败：{error}"))?;
    if !canonical_metadata.is_file() {
        return Err("只支持读取普通文件（目录、设备或管道不能作为分页源）".into());
    }
    let (encoding, bom_len) = detect_encoding(&canonical)?;
    let size = canonical_metadata.len();
    let modified = modified_nanos(&canonical_metadata);
    let fingerprint = identity_fingerprint(&canonical, size, modified, encoding);
    Ok(FileIdentity {
        canonical,
        size,
        modified_nanos: modified,
        encoding,
        bom_len: if size >= bom_len { bom_len } else { 0 },
        fingerprint,
    })
}

fn ensure_unchanged(identity: &FileIdentity) -> Result<(), String> {
    let metadata = fs::metadata(&identity.canonical)
        .map_err(|error| format!("读取文件元信息失败：{error}"))?;
    if !metadata.is_file() {
        return Err("文件已不再是普通文件".into());
    }
    let modified = modified_nanos(&metadata);
    if metadata.len() != identity.size || modified != identity.modified_nanos {
        return Err("文件在分页读取期间发生变化，请重新打开后再试".into());
    }
    Ok(())
}

fn resolve_delimiter(path: &Path, delimiter: Option<String>) -> Result<u8, String> {
    let value = delimiter.unwrap_or_else(|| {
        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if extension == "tsv" {
            "\t".to_string()
        } else {
            ",".to_string()
        }
    });
    let bytes = value.as_bytes();
    if bytes.len() != 1 || bytes[0] == b'"' || bytes[0] == b'\r' || bytes[0] == b'\n' {
        return Err("分隔符必须是一个 ASCII 字符，且不能是引号或换行".into());
    }
    Ok(bytes[0])
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct CacheKey {
    path: PathBuf,
    size: u64,
    modified_nanos: u128,
    encoding: TextEncoding,
    delimiter: u8,
}

struct TableIndex {
    total_rows: u64,
    total_cols: u64,
    row_offsets: Vec<u64>,
}

struct TableCache {
    items: HashMap<CacheKey, Arc<TableIndex>>,
    order: VecDeque<CacheKey>,
}

static TABLE_CACHE: OnceLock<Mutex<TableCache>> = OnceLock::new();

fn table_cache() -> &'static Mutex<TableCache> {
    TABLE_CACHE.get_or_init(|| {
        Mutex::new(TableCache {
            items: HashMap::new(),
            order: VecDeque::new(),
        })
    })
}

fn cache_key(identity: &FileIdentity, delimiter: u8) -> CacheKey {
    CacheKey {
        path: identity.canonical.clone(),
        size: identity.size,
        modified_nanos: identity.modified_nanos,
        encoding: identity.encoding,
        delimiter,
    }
}

fn cache_get(key: &CacheKey) -> Option<Arc<TableIndex>> {
    let mut cache = table_cache().lock();
    let item = cache.items.get(key).cloned();
    if item.is_some() {
        cache.order.retain(|entry| entry != key);
        cache.order.push_back(key.clone());
    }
    item
}

fn cache_put(key: CacheKey, index: Arc<TableIndex>) {
    let mut cache = table_cache().lock();
    let stale_keys: Vec<CacheKey> = cache
        .items
        .keys()
        .filter(|entry| entry.path == key.path)
        .cloned()
        .collect();
    for stale in stale_keys {
        cache.items.remove(&stale);
        cache.order.retain(|entry| entry != &stale);
    }
    cache.items.insert(key.clone(), index);
    cache.order.retain(|entry| entry != &key);
    cache.order.push_back(key);
    while cache.order.len() > MAX_CACHE_ENTRIES {
        if let Some(oldest) = cache.order.pop_front() {
            cache.items.remove(&oldest);
        }
    }
}

#[derive(Clone, Copy)]
struct RawByte {
    value: u8,
    start: u64,
    end: u64,
}

struct ByteStream {
    reader: BufReader<File>,
    buffer: [u8; BUFFER_BYTES],
    cursor: usize,
    length: usize,
    position: u64,
}

impl ByteStream {
    fn new(mut file: File, offset: u64) -> Result<Self, String> {
        file.seek(SeekFrom::Start(offset))
            .map_err(|error| format!("定位文件失败：{error}"))?;
        Ok(Self {
            reader: BufReader::new(file),
            buffer: [0; BUFFER_BYTES],
            cursor: 0,
            length: 0,
            position: offset,
        })
    }

    fn next(&mut self) -> io::Result<Option<RawByte>> {
        if self.cursor >= self.length {
            self.length = self.reader.read(&mut self.buffer)?;
            self.cursor = 0;
            if self.length == 0 {
                return Ok(None);
            }
        }
        let start = self.position;
        let value = self.buffer[self.cursor];
        self.cursor += 1;
        self.position += 1;
        Ok(Some(RawByte {
            value,
            start,
            end: self.position,
        }))
    }
}

#[derive(Clone, Copy)]
struct Symbol {
    value: u32,
    raw: [u8; MAX_ENCODING_WIDTH],
    raw_len: usize,
    start: u64,
    end: u64,
}

impl Symbol {
    fn raw_bytes(&self) -> &[u8] {
        &self.raw[..self.raw_len]
    }
}

struct SymbolReader {
    bytes: ByteStream,
    encoding: TextEncoding,
    pending: VecDeque<RawByte>,
}

impl SymbolReader {
    fn open(path: &Path, encoding: TextEncoding, bom_len: u64) -> Result<Self, String> {
        let file = File::open(path).map_err(|error| format!("打开表格文件失败：{error}"))?;
        Ok(Self {
            bytes: ByteStream::new(file, bom_len)?,
            encoding,
            pending: VecDeque::new(),
        })
    }

    fn next_byte(&mut self) -> io::Result<Option<RawByte>> {
        if let Some(byte) = self.pending.pop_front() {
            return Ok(Some(byte));
        }
        self.bytes.next()
    }

    fn unread(&mut self, bytes: &[RawByte]) {
        for byte in bytes.iter().rev() {
            self.pending.push_front(*byte);
        }
    }

    fn next_symbol(&mut self) -> Result<Option<Symbol>, String> {
        let first = self
            .next_byte()
            .map_err(|error| format!("读取表格文件失败：{error}"))?;
        let Some(first) = first else {
            return Ok(None);
        };
        match self.encoding {
            TextEncoding::Utf16Le | TextEncoding::Utf16Be => {
                let second = self
                    .next_byte()
                    .map_err(|error| format!("读取 UTF-16 文件失败：{error}"))?;
                let Some(second) = second else {
                    return Err("UTF-16 文件末尾缺少完整字符".into());
                };
                let value = if self.encoding == TextEncoding::Utf16Le {
                    u16::from_le_bytes([first.value, second.value])
                } else {
                    u16::from_be_bytes([first.value, second.value])
                };
                Ok(Some(Symbol {
                    value: value as u32,
                    raw: [first.value, second.value, 0, 0],
                    raw_len: 2,
                    start: first.start,
                    end: second.end,
                }))
            }
            TextEncoding::Utf8 => self.next_utf8_symbol(first),
            TextEncoding::Gb18030 => self.next_gb18030_symbol(first),
        }
    }

    fn next_utf8_symbol(&mut self, first: RawByte) -> Result<Option<Symbol>, String> {
        let expected = utf8_unit_len(first.value);
        if expected == 1 {
            return Ok(Some(single_byte_symbol(first)));
        }
        let mut bytes = Vec::with_capacity(expected);
        bytes.push(first);
        for _ in 1..expected {
            let next = self
                .next_byte()
                .map_err(|error| format!("读取 UTF-8 文件失败：{error}"))?;
            let Some(next) = next else {
                break;
            };
            bytes.push(next);
        }
        if bytes.len() == expected && bytes[1..].iter().all(|byte| is_utf8_continuation(byte.value)) {
            Ok(Some(combined_symbol(&bytes, 0xFFFD)))
        } else {
            self.unread(&bytes[1..]);
            Ok(Some(single_byte_symbol(first)))
        }
    }

    fn next_gb18030_symbol(&mut self, first: RawByte) -> Result<Option<Symbol>, String> {
        if first.value <= 0x7F || !(0x81..=0xFE).contains(&first.value) {
            return Ok(Some(single_byte_symbol(first)));
        }
        let Some(second) = self
            .next_byte()
            .map_err(|error| format!("读取 GB18030 文件失败：{error}"))?
        else {
            return Ok(Some(single_byte_symbol(first)));
        };
        if (0x30..=0x39).contains(&second.value) {
            let third = self
                .next_byte()
                .map_err(|error| format!("读取 GB18030 文件失败：{error}"))?;
            let fourth = self
                .next_byte()
                .map_err(|error| format!("读取 GB18030 文件失败：{error}"))?;
            if let (Some(third), Some(fourth)) = (third, fourth) {
                if (0x81..=0xFE).contains(&third.value) && (0x30..=0x39).contains(&fourth.value) {
                    return Ok(Some(combined_symbol(&[first, second, third, fourth], 0xFFFD)));
                }
                self.unread(&[second, third, fourth]);
            } else {
                let mut unread = vec![second];
                if let Some(third) = third {
                    unread.push(third);
                }
                if let Some(fourth) = fourth {
                    unread.push(fourth);
                }
                self.unread(&unread);
            }
            return Ok(Some(single_byte_symbol(first)));
        }
        if (0x40..=0x7E).contains(&second.value) || (0x80..=0xFE).contains(&second.value) {
            return Ok(Some(combined_symbol(&[first, second], 0xFFFD)));
        }
        self.unread(&[second]);
        Ok(Some(single_byte_symbol(first)))
    }

    fn position(&self) -> u64 {
        if let Some(byte) = self.pending.front() {
            byte.start
        } else {
            self.bytes.position
        }
    }
}

fn single_byte_symbol(byte: RawByte) -> Symbol {
    Symbol {
        value: if byte.value <= 0x7F {
            byte.value as u32
        } else {
            0xFFFD
        },
        raw: [byte.value, 0, 0, 0],
        raw_len: 1,
        start: byte.start,
        end: byte.end,
    }
}

fn combined_symbol(bytes: &[RawByte], value: u32) -> Symbol {
    let mut raw = [0u8; MAX_ENCODING_WIDTH];
    for (index, byte) in bytes.iter().enumerate() {
        raw[index] = byte.value;
    }
    Symbol {
        value,
        raw,
        raw_len: bytes.len(),
        start: bytes[0].start,
        end: bytes[bytes.len() - 1].end,
    }
}

fn utf8_unit_len(value: u8) -> usize {
    match value {
        0x00..=0x7F => 1,
        0xC2..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF4 => 4,
        _ => 1,
    }
}

fn is_utf8_continuation(value: u8) -> bool {
    (0x80..=0xBF).contains(&value)
}

trait CsvSink {
    fn row_start(&mut self, row: u64, offset: u64) -> Result<(), String>;
    fn field(&mut self, row: u64, col: u64, raw: &[u8]) -> Result<(), String>;
    fn row_end(&mut self, row: u64, field_count: u64, next_offset: u64) -> Result<(), String>;
}

struct IndexSink {
    total_rows: u64,
    total_cols: u64,
    row_offsets: Vec<u64>,
}

impl IndexSink {
    fn new() -> Self {
        Self {
            total_rows: 0,
            total_cols: 0,
            row_offsets: Vec::new(),
        }
    }
}

impl CsvSink for IndexSink {
    fn row_start(&mut self, row: u64, offset: u64) -> Result<(), String> {
        if row % INDEX_STRIDE == 0 {
            self.row_offsets.push(offset);
        }
        Ok(())
    }

    fn field(&mut self, _row: u64, _col: u64, _raw: &[u8]) -> Result<(), String> {
        Ok(())
    }

    fn row_end(&mut self, row: u64, field_count: u64, _next_offset: u64) -> Result<(), String> {
        self.total_rows = row
            .checked_add(1)
            .ok_or_else(|| "行数超过支持范围".to_string())?;
        self.total_cols = self.total_cols.max(field_count);
        Ok(())
    }
}

struct SearchSink {
    encoding: TextEncoding,
    folded_query: String,
    hits: Vec<Value>,
    truncated: bool,
}

impl SearchSink {
    fn new(encoding: TextEncoding, folded_query: String) -> Self {
        Self {
            encoding,
            folded_query,
            hits: Vec::new(),
            truncated: false,
        }
    }
}

impl CsvSink for SearchSink {
    fn row_start(&mut self, _row: u64, _offset: u64) -> Result<(), String> {
        Ok(())
    }

    fn field(&mut self, row: u64, col: u64, raw: &[u8]) -> Result<(), String> {
        let (decoded, _) = self.encoding.encoding().decode_without_bom_handling(raw);
        let decoded = decoded.into_owned();
        let Some(excerpt) = search_excerpt(&decoded, &self.folded_query) else {
            return Ok(());
        };
        if self.hits.len() < MAX_TABLE_SEARCH_HITS {
            self.hits.push(json!({
                "row": row,
                "column": col,
                "excerpt": excerpt,
            }));
        } else {
            self.truncated = true;
        }
        Ok(())
    }

    fn row_end(&mut self, _row: u64, _field_count: u64, _next_offset: u64) -> Result<(), String> {
        Ok(())
    }
}

fn search_excerpt(text: &str, folded_query: &str) -> Option<String> {
    let mut folded = String::new();
    let mut boundaries = Vec::new();
    for character in text.chars() {
        let start = folded.len();
        folded.extend(character.to_lowercase());
        boundaries.push((start, folded.len()));
    }
    let match_start = folded.find(folded_query)?;
    let match_end = match_start + folded_query.len();
    let characters: Vec<char> = text.chars().collect();
    let start_char = boundaries
        .iter()
        .position(|(_, end)| *end > match_start)
        .unwrap_or(characters.len());
    let end_char = boundaries
        .iter()
        .position(|(start, _)| *start >= match_end)
        .unwrap_or(characters.len());
    let context_start = start_char.saturating_sub(80);
    let context_end = characters
        .len()
        .min(end_char.saturating_add(160).max(context_start));
    let mut excerpt = String::new();
    if context_start > 0 {
        excerpt.push('…');
    }
    excerpt.extend(
        characters[context_start..context_end]
            .iter()
            .map(|character| match character {
                '\r' | '\n' => ' ',
                _ => *character,
            }),
    );
    if context_end < characters.len() {
        excerpt.push('…');
    }
    Some(excerpt.chars().take(MAX_TABLE_SEARCH_EXCERPT_CHARS).collect())
}

struct PageSink {
    start_row: u64,
    end_row: u64,
    start_col: u64,
    col_count: usize,
    encoding: TextEncoding,
    rows: Vec<Vec<String>>,
    output_bytes: usize,
}

impl PageSink {
    fn new(
        start_row: u64,
        end_row: u64,
        start_col: u64,
        col_count: usize,
        encoding: TextEncoding,
    ) -> Self {
        Self {
            start_row,
            end_row,
            start_col,
            col_count,
            encoding,
            rows: Vec::new(),
            output_bytes: 0,
        }
    }
}

impl CsvSink for PageSink {
    fn row_start(&mut self, row: u64, _offset: u64) -> Result<(), String> {
        if row >= self.start_row && row < self.end_row {
            self.rows.push(vec![String::new(); self.col_count]);
        }
        Ok(())
    }

    fn field(&mut self, row: u64, col: u64, raw: &[u8]) -> Result<(), String> {
        if row < self.start_row || row >= self.end_row || col < self.start_col {
            return Ok(());
        }
        let relative_col = col - self.start_col;
        if relative_col >= self.col_count as u64 {
            return Ok(());
        }
        let relative_row = (row - self.start_row) as usize;
        let cell = self
            .rows
            .get_mut(relative_row)
            .and_then(|row| row.get_mut(relative_col as usize))
            .ok_or_else(|| "表格页行列定位失败".to_string())?;
        let (decoded, _) = self.encoding.encoding().decode_without_bom_handling(raw);
        let decoded = decoded.into_owned();
        self.output_bytes = self
            .output_bytes
            .checked_add(decoded.len())
            .ok_or_else(|| "表格页内存预算溢出".to_string())?;
        if self.output_bytes > MAX_PAGE_BYTES {
            return Err(format!(
                "当前表格页超过 {}MB 内存上限，请减小页范围或拆分源文件",
                MAX_PAGE_BYTES / 1024 / 1024
            ));
        }
        *cell = decoded;
        Ok(())
    }

    fn row_end(&mut self, _row: u64, _field_count: u64, _next_offset: u64) -> Result<(), String> {
        Ok(())
    }
}

struct CsvParser<S> {
    reader: SymbolReader,
    delimiter: u8,
    sink: S,
    row: u64,
    record_start: u64,
    row_started: bool,
    field_start: bool,
    in_quotes: bool,
    quote_pending: bool,
    pending_cr: bool,
    pending_cr_end: u64,
    field_index: u64,
    field_count: u64,
    capture_start: u64,
    capture_end: u64,
    capture_fields: bool,
    field_bytes: Vec<u8>,
}

impl<S: CsvSink> CsvParser<S> {
    fn new(
        reader: SymbolReader,
        delimiter: u8,
        start_row: u64,
        start_offset: u64,
        capture: Option<(u64, u64)>,
        sink: S,
    ) -> Self {
        let (capture_start, capture_end, capture_fields) = capture
            .map(|(start, end)| (start, end, start < end))
            .unwrap_or((0, 0, false));
        Self {
            reader,
            delimiter,
            sink,
            row: start_row,
            record_start: start_offset,
            row_started: false,
            field_start: true,
            in_quotes: false,
            quote_pending: false,
            pending_cr: false,
            pending_cr_end: 0,
            field_index: 0,
            field_count: 0,
            capture_start,
            capture_end,
            capture_fields,
            field_bytes: Vec::new(),
        }
    }

    fn run(mut self, stop_after_row: Option<u64>) -> Result<S, String> {
        loop {
            let symbol = self.reader.next_symbol()?;
            let Some(symbol) = symbol else {
                break;
            };
            if self.process_symbol(symbol, stop_after_row)? {
                return Ok(self.sink);
            }
        }

        if self.pending_cr {
            self.pending_cr = false;
            let stop = self.finish_row(self.pending_cr_end, stop_after_row)?;
            if stop {
                return Ok(self.sink);
            }
        } else if self.row_started {
            self.finish_row(self.reader.position(), stop_after_row)?;
        }
        Ok(self.sink)
    }

    fn process_symbol(&mut self, symbol: Symbol, stop_after_row: Option<u64>) -> Result<bool, String> {
        if self.pending_cr {
            if symbol.value == b'\n' as u32 {
                self.pending_cr = false;
                return self.finish_row(symbol.end, stop_after_row);
            }
            self.pending_cr = false;
            if self.finish_row(self.pending_cr_end, stop_after_row)? {
                return Ok(true);
            }
        }

        if !self.row_started {
            self.begin_row(symbol.start)?;
        }

        if self.in_quotes && self.quote_pending {
            if symbol.value == b'"' as u32 {
                self.append_raw(&symbol)?;
                self.quote_pending = false;
                return Ok(false);
            }
            self.quote_pending = false;
            self.in_quotes = false;
        }

        if self.in_quotes {
            if symbol.value == b'"' as u32 {
                self.quote_pending = true;
            } else {
                self.append_raw(&symbol)?;
            }
            return Ok(false);
        }

        if symbol.value == b'\r' as u32 {
            self.pending_cr = true;
            self.pending_cr_end = symbol.end;
            return Ok(false);
        }
        if symbol.value == b'\n' as u32 {
            return self.finish_row(symbol.end, stop_after_row);
        }
        if symbol.value == self.delimiter as u32 {
            self.finish_field()?;
            self.field_index = self
                .field_index
                .checked_add(1)
                .ok_or_else(|| "列数超过支持范围".to_string())?;
            self.field_count = self
                .field_count
                .checked_add(1)
                .ok_or_else(|| "列数超过支持范围".to_string())?;
            self.field_start = true;
            return Ok(false);
        }
        if symbol.value == b'"' as u32 && self.field_start {
            self.in_quotes = true;
            self.field_start = false;
            return Ok(false);
        }
        self.field_start = false;
        self.append_raw(&symbol)?;
        Ok(false)
    }

    fn begin_row(&mut self, offset: u64) -> Result<(), String> {
        self.row_started = true;
        self.record_start = offset;
        self.field_start = true;
        self.in_quotes = false;
        self.quote_pending = false;
        self.field_index = 0;
        self.field_count = 1;
        self.field_bytes.clear();
        self.sink.row_start(self.row, offset)
    }

    fn append_raw(&mut self, symbol: &Symbol) -> Result<(), String> {
        if !self.capture_fields
            || self.field_index < self.capture_start
            || self.field_index >= self.capture_end
        {
            return Ok(());
        }
        let raw = symbol.raw_bytes();
        let next = self
            .field_bytes
            .len()
            .checked_add(raw.len())
            .ok_or_else(|| "单元格长度溢出".to_string())?;
        if next > MAX_CELL_BYTES {
            return Err(format!(
                "第 {} 行第 {} 列单元格超过 {}MB 长度上限，请拆分或缩短源文件",
                self.row + 1,
                self.field_index + 1,
                MAX_CELL_BYTES / 1024 / 1024
            ));
        }
        self.field_bytes.extend_from_slice(raw);
        Ok(())
    }

    fn finish_field(&mut self) -> Result<(), String> {
        if self.capture_fields
            && self.field_index >= self.capture_start
            && self.field_index < self.capture_end
        {
            self.sink
                .field(self.row, self.field_index, &self.field_bytes)?;
        }
        self.field_bytes.clear();
        Ok(())
    }

    fn finish_row(&mut self, next_offset: u64, stop_after_row: Option<u64>) -> Result<bool, String> {
        if !self.row_started {
            return Ok(false);
        }
        self.quote_pending = false;
        self.in_quotes = false;
        self.finish_field()?;
        self.sink.row_end(self.row, self.field_count, next_offset)?;
        self.row = self
            .row
            .checked_add(1)
            .ok_or_else(|| "行数超过支持范围".to_string())?;
        self.record_start = next_offset;
        self.row_started = false;
        self.field_start = true;
        self.field_index = 0;
        self.field_count = 0;
        self.field_bytes.clear();
        Ok(stop_after_row.map(|limit| self.row >= limit).unwrap_or(false))
    }
}

fn build_table_index(identity: &FileIdentity, delimiter: u8) -> Result<Arc<TableIndex>, String> {
    let reader = SymbolReader::open(&identity.canonical, identity.encoding, identity.bom_len)?;
    let parser = CsvParser::new(
        reader,
        delimiter,
        0,
        identity.bom_len,
        None,
        IndexSink::new(),
    );
    let sink = parser.run(None)?;
    ensure_unchanged(identity)?;
    Ok(Arc::new(TableIndex {
        total_rows: sink.total_rows,
        total_cols: sink.total_cols,
        row_offsets: sink.row_offsets,
    }))
}

fn row_index_start(index: &TableIndex, row: u64, default: u64) -> (u64, u64) {
    if index.row_offsets.is_empty() {
        return (0, default);
    }
    let checkpoint = (row / INDEX_STRIDE) as usize;
    let checkpoint = checkpoint.min(index.row_offsets.len() - 1);
    ((checkpoint as u64) * INDEX_STRIDE, index.row_offsets[checkpoint])
}

fn table_page_impl(
    path: String,
    start_row: u64,
    row_count: Option<usize>,
    start_col: Option<usize>,
    col_count: Option<usize>,
    delimiter: Option<String>,
) -> Result<Value, String> {
    let identity = inspect_file(&path)?;
    let delimiter = resolve_delimiter(&identity.canonical, delimiter)?;
    let key = cache_key(&identity, delimiter);
    let index = if let Some(index) = cache_get(&key) {
        index
    } else {
        let index = build_table_index(&identity, delimiter)?;
        cache_put(key, index.clone());
        index
    };
    ensure_unchanged(&identity)?;

    let requested_rows = row_count.unwrap_or(DEFAULT_TABLE_ROWS).min(MAX_TABLE_ROWS);
    let requested_cols = col_count.unwrap_or(DEFAULT_TABLE_COLS).min(MAX_TABLE_COLS);
    let start_col = start_col.unwrap_or(0) as u64;
    let page_cols = if start_col < index.total_cols {
        requested_cols.min((index.total_cols - start_col) as usize)
    } else {
        0
    };
    let end_row = start_row.saturating_add(requested_rows as u64);
    let mut rows = Vec::new();
    if requested_rows > 0 && start_row < index.total_rows && page_cols > 0 {
        let (base_row, base_offset) = row_index_start(&index, start_row, identity.bom_len);
        let reader = SymbolReader::open(&identity.canonical, identity.encoding, base_offset)?;
        let sink = PageSink::new(start_row, end_row, start_col, page_cols, identity.encoding);
        let parser = CsvParser::new(
            reader,
            delimiter,
            base_row,
            base_offset,
            Some((start_col, start_col + page_cols as u64)),
            sink,
        );
        rows = parser.run(Some(end_row))?.rows;
    } else if requested_rows > 0 && start_row < index.total_rows {
        // 没有请求列时仍需保持空页语义，但不扫描文件，避免无意义的 IO。
        rows = vec![Vec::new(); (index.total_rows - start_row).min(requested_rows as u64) as usize];
    }
    ensure_unchanged(&identity)?;
    let returned_row_count = rows.len();

    Ok(json!({
        "rows": rows,
        "startRow": start_row,
        "totalRows": index.total_rows,
        "totalCols": index.total_cols,
        "startCol": start_col,
        "rowCount": returned_row_count,
        "delimiter": char::from(delimiter).to_string(),
        "fingerprint": identity.fingerprint,
    }))
}

fn read_window(path: &Path, start: u64, length: usize) -> Result<Vec<u8>, String> {
    if length == 0 {
        return Ok(Vec::new());
    }
    let file = File::open(path).map_err(|error| format!("打开分页文件失败：{error}"))?;
    let mut reader = BufReader::new(file);
    reader
        .seek(SeekFrom::Start(start))
        .map_err(|error| format!("定位分页文件失败：{error}"))?;
    let mut limited = reader.take(length as u64);
    let mut bytes = Vec::with_capacity(length);
    limited
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取分页内容失败：{error}"))?;
    Ok(bytes)
}

fn gb18030_unit_len(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let first = bytes[0];
    if first <= 0x7F {
        return 1;
    }
    if !(0x81..=0xFE).contains(&first) || bytes.len() < 2 {
        return 1;
    }
    let second = bytes[1];
    if (0x30..=0x39).contains(&second) {
        if bytes.len() >= 4
            && (0x81..=0xFE).contains(&bytes[2])
            && (0x30..=0x39).contains(&bytes[3])
        {
            return 4;
        }
        return 1;
    }
    if (0x40..=0x7E).contains(&second) || (0x80..=0xFE).contains(&second) {
        return 2;
    }
    1
}

fn utf8_window_unit_len(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let expected = utf8_unit_len(bytes[0]);
    if expected == 1 || bytes.len() < expected {
        return 1;
    }
    if bytes[1..expected]
        .iter()
        .all(|byte| is_utf8_continuation(*byte))
    {
        expected
    } else {
        1
    }
}

fn utf16_window_unit_len(bytes: &[u8], little_endian: bool) -> usize {
    if bytes.len() < 2 {
        return 0;
    }
    let first = if little_endian {
        u16::from_le_bytes([bytes[0], bytes[1]])
    } else {
        u16::from_be_bytes([bytes[0], bytes[1]])
    };
    if (0xD800..=0xDBFF).contains(&first) && bytes.len() >= 4 {
        let second = if little_endian {
            u16::from_le_bytes([bytes[2], bytes[3]])
        } else {
            u16::from_be_bytes([bytes[2], bytes[3]])
        };
        if (0xDC00..=0xDFFF).contains(&second) {
            return 4;
        }
    }
    2
}

fn text_unit_len(encoding: TextEncoding, bytes: &[u8]) -> usize {
    match encoding {
        TextEncoding::Utf8 => utf8_window_unit_len(bytes),
        TextEncoding::Gb18030 => gb18030_unit_len(bytes),
        TextEncoding::Utf16Le => utf16_window_unit_len(bytes, true),
        TextEncoding::Utf16Be => utf16_window_unit_len(bytes, false),
    }
}

fn align_text_start(identity: &FileIdentity, offset: u64) -> Result<u64, String> {
    let offset = offset.min(identity.size).max(identity.bom_len);
    match identity.encoding {
        TextEncoding::Utf16Le | TextEncoding::Utf16Be => {
            let relative = offset - identity.bom_len;
            let mut start = identity.bom_len + (relative / 2) * 2;
            if start > identity.bom_len && start < identity.size {
                let probe = read_window(&identity.canonical, start, 4)?;
                let little = identity.encoding == TextEncoding::Utf16Le;
                if probe.len() >= 2 {
                    let unit = if little {
                        u16::from_le_bytes([probe[0], probe[1]])
                    } else {
                        u16::from_be_bytes([probe[0], probe[1]])
                    };
                    if (0xDC00..=0xDFFF).contains(&unit) {
                        start -= 2;
                    }
                }
            }
            Ok(start)
        }
        TextEncoding::Utf8 | TextEncoding::Gb18030 => {
            if offset <= identity.bom_len {
                return Ok(identity.bom_len);
            }
            let probe_start = offset
                .saturating_sub(MAX_ENCODING_WIDTH as u64 - 1)
                .max(identity.bom_len);
            let probe_len = (identity.size - probe_start)
                .min((MAX_ENCODING_WIDTH * 2) as u64) as usize;
            let probe = read_window(
                &identity.canonical,
                probe_start,
                probe_len,
            )?;
            let relative = (offset - probe_start) as usize;
            let mut start = offset;
            for index in (0..relative.min(probe.len())).rev() {
                let unit = text_unit_len(identity.encoding, &probe[index..]);
                if unit > 1 && index + unit > relative {
                    start = probe_start + index as u64;
                    break;
                }
            }
            Ok(start)
        }
    }
}

fn text_page_impl(path: String, offset: u64, max_bytes: Option<usize>) -> Result<Value, String> {
    let identity = inspect_file(&path)?;
    let requested = max_bytes
        .unwrap_or(DEFAULT_TEXT_PAGE_BYTES)
        .min(MAX_TEXT_PAGE_BYTES);
    if requested == 0 {
        return Err("max_bytes 必须大于 0".into());
    }
    let start = align_text_start(&identity, offset)?;
    if start >= identity.size {
        ensure_unchanged(&identity)?;
        return Ok(json!({
            "text": "",
            "nextOffset": identity.size,
            "eof": true,
            "size": identity.size,
            "encoding": identity.encoding.label(),
            "fingerprint": identity.fingerprint,
        }));
    }

    let target = requested.min(
        (identity.size - start)
            .min(usize::MAX as u64)
            as usize,
    );
    let read_length = target.saturating_add(MAX_ENCODING_WIDTH);
    let bytes = read_window(&identity.canonical, start, read_length)?;
    let mut cursor = 0usize;
    while cursor < target {
        let unit = text_unit_len(identity.encoding, &bytes[cursor..]);
        if unit == 0 {
            break;
        }
        if cursor + unit > bytes.len() {
            break;
        }
        cursor += unit;
        if cursor > target {
            break;
        }
    }
    let mut decode_len = cursor;
    if cursor == 0 && !bytes.is_empty() {
        decode_len = text_unit_len(identity.encoding, &bytes).min(bytes.len());
        // UTF-16 末尾落单的字节不可解码：丢弃并推进到文件尾，避免返回不前进的空页。
        cursor = if decode_len == 0 { bytes.len() } else { decode_len };
    }
    let next_offset = (start + cursor as u64).min(identity.size);
    let (text, _) = identity
        .encoding
        .encoding()
        .decode_without_bom_handling(&bytes[..decode_len]);
    ensure_unchanged(&identity)?;
    Ok(json!({
        "text": text.into_owned(),
        "nextOffset": next_offset,
        "eof": next_offset >= identity.size,
        "size": identity.size,
        "encoding": identity.encoding.label(),
        "fingerprint": identity.fingerprint,
    }))
}

/// 读取 CSV/TSV 的一个有限表格页。
#[tauri::command]
pub async fn table_page(
    path: String,
    start_row: u64,
    row_count: Option<usize>,
    start_col: Option<usize>,
    col_count: Option<usize>,
    delimiter: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        table_page_impl(path, start_row, row_count, start_col, col_count, delimiter)
    })
    .await
    .map_err(|error| format!("后台表格分页任务失败：{error}"))?
}

fn table_search_impl(
    path: String,
    query: String,
    delimiter: Option<String>,
) -> Result<Value, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err("搜索词不能为空".into());
    }
    if query.chars().count() > MAX_TABLE_SEARCH_QUERY_CHARS {
        return Err(format!(
            "搜索词不能超过 {MAX_TABLE_SEARCH_QUERY_CHARS} 个字符"
        ));
    }

    let identity = inspect_file(&path)?;
    let delimiter = resolve_delimiter(&identity.canonical, delimiter)?;
    let reader = SymbolReader::open(&identity.canonical, identity.encoding, identity.bom_len)?;
    let parser = CsvParser::new(
        reader,
        delimiter,
        0,
        identity.bom_len,
        Some((0, u64::MAX)),
        SearchSink::new(identity.encoding, query.to_lowercase()),
    );
    let sink = parser.run(None)?;
    ensure_unchanged(&identity)?;

    Ok(json!({
        "hits": sink.hits,
        "truncated": sink.truncated,
        "fingerprint": identity.fingerprint,
    }))
}

/// 在当前 CSV/TSV 文件的全部工作表数据中流式搜索。
#[tauri::command]
pub async fn table_search(
    path: String,
    query: String,
    delimiter: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || table_search_impl(path, query, delimiter))
        .await
        .map_err(|error| format!("后台表格搜索任务失败：{error}"))?
}

/// 按字节读取一个有限文本页，并在编码字符边界处调整页首和页尾。
#[tauri::command]
pub async fn text_page(
    path: String,
    offset: u64,
    max_bytes: Option<usize>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || text_page_impl(path, offset, max_bytes))
        .await
        .map_err(|error| format!("后台文本分页任务失败：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "oneomi-tabular-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("data.csv");
        (dir, path)
    }

    #[test]
    fn csv_pages_handle_quoted_newlines_crlf_and_all_columns() {
        let (dir, path) = scratch("quoted");
        fs::write(
            &path,
            "name,note,tail\r\nAlice,\"line 1\r\nline 2\",ok\r\nBob,\"a\"\"quote\",done\n",
        )
        .unwrap();
        let page = table_page_impl(
            path.to_string_lossy().into_owned(),
            1,
            Some(2),
            Some(0),
            Some(3),
            None,
        )
        .unwrap();
        assert_eq!(page["totalRows"], 3);
        assert_eq!(page["totalCols"], 3);
        assert_eq!(page["rows"][0][1], "line 1\r\nline 2");
        assert_eq!(page["rows"][1][1], "a\"quote");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn table_search_scans_large_unicode_csv_and_caps_hits() {
        let (dir, path) = scratch("search-large");
        let mut content = String::new();
        for row in 0..=5000 {
            for col in 0..256 {
                if col > 0 {
                    content.push(',');
                }
                if col == 0 && row <= 100 {
                    content.push_str("Common");
                } else if row == 5000 && col == 255 {
                    content.push_str("\"前缀\n中文目标\"");
                } else {
                    content.push('x');
                }
            }
            content.push('\n');
        }
        fs::write(&path, content).unwrap();

        let result = table_search_impl(
            path.to_string_lossy().into_owned(),
            "中文目标".into(),
            None,
        )
        .unwrap();
        assert_eq!(result["hits"].as_array().unwrap().len(), 1);
        assert_eq!(result["hits"][0]["row"], 5000);
        assert_eq!(result["hits"][0]["column"], 255);
        assert!(result["hits"][0]["excerpt"]
            .as_str()
            .unwrap()
            .contains("中文目标"));
        assert_eq!(result["truncated"], false);
        assert!(!result["fingerprint"].as_str().unwrap().is_empty());

        let capped = table_search_impl(
            path.to_string_lossy().into_owned(),
            "common".into(),
            None,
        )
        .unwrap();
        assert_eq!(capped["hits"].as_array().unwrap().len(), MAX_TABLE_SEARCH_HITS);
        assert_eq!(capped["truncated"], true);

        assert!(table_search_impl(path.to_string_lossy().into_owned(), "   ".into(), None).is_err());
        let too_long = "a".repeat(MAX_TABLE_SEARCH_QUERY_CHARS + 1);
        assert!(table_search_impl(path.to_string_lossy().into_owned(), too_long, None).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn text_pages_extend_over_utf8_boundaries_without_loss() {
        let (dir, path) = scratch("utf8");
        fs::write(&path, "a😀中b".as_bytes()).unwrap();
        let first = text_page_impl(path.to_string_lossy().into_owned(), 0, Some(4)).unwrap();
        assert_eq!(first["text"], "a😀");
        assert_eq!(first["nextOffset"], 5);
        let second = text_page_impl(
            path.to_string_lossy().into_owned(),
            first["nextOffset"].as_u64().unwrap(),
            Some(2),
        )
        .unwrap();
        assert_eq!(second["text"], "中");
        let inside = text_page_impl(path.to_string_lossy().into_owned(), 2, Some(4)).unwrap();
        assert_eq!(inside["text"], "😀");

        let utf16_path = dir.join("utf16.txt");
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in "a😀中b".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(&utf16_path, utf16).unwrap();
        let utf16_page = text_page_impl(utf16_path.to_string_lossy().into_owned(), 0, Some(4)).unwrap();
        assert_eq!(utf16_page["encoding"], "UTF-16LE");
        assert_eq!(utf16_page["text"], "a😀");

        let gb_path = dir.join("gb18030.txt");
        let (gb, _, _) = GB18030.encode("中文\n");
        fs::write(&gb_path, gb.as_ref()).unwrap();
        let gb_page = text_page_impl(gb_path.to_string_lossy().into_owned(), 1, Some(4)).unwrap();
        assert_eq!(gb_page["encoding"], "GB18030");
        assert_eq!(gb_page["text"], "中文");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn utf16_trailing_odd_byte_reaches_eof_instead_of_stalling() {
        let (dir, _) = scratch("utf16-odd");
        for (name, bom, le) in [("le.txt", [0xFFu8, 0xFE], true), ("be.txt", [0xFE, 0xFF], false)] {
            let path = dir.join(name);
            let mut bytes = bom.to_vec();
            for unit in "a".encode_utf16() {
                bytes.extend_from_slice(&if le { unit.to_le_bytes() } else { unit.to_be_bytes() });
            }
            bytes.push(0x41);
            fs::write(&path, &bytes).unwrap();
            let size = bytes.len() as u64;

            let first = text_page_impl(path.to_string_lossy().into_owned(), 0, Some(4096)).unwrap();
            assert_eq!(first["text"], "a");
            assert_eq!(first["eof"], false);
            let tail = text_page_impl(
                path.to_string_lossy().into_owned(),
                first["nextOffset"].as_u64().unwrap(),
                Some(4096),
            )
            .unwrap();
            assert_eq!(tail["text"], "");
            assert_eq!(tail["nextOffset"], size);
            assert_eq!(tail["eof"], true);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sparse_file_over_192mb_keeps_full_row_and_column_counts() {
        let (dir, path) = scratch("sparse");
        let row = format!("{}\n", vec!["x"; 300].join(","));
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        for _ in 0..6001 {
            file.write_all(row.as_bytes()).unwrap();
        }
        file.flush().unwrap();
        file.set_len(192 * 1024 * 1024 + 4096).unwrap();
        drop(file);

        let page = table_page_impl(
            path.to_string_lossy().into_owned(),
            5000,
            Some(1),
            Some(299),
            Some(1),
            None,
        )
        .unwrap();
        assert!(page["totalRows"].as_u64().unwrap() > 6000);
        assert_eq!(page["totalCols"], 300);
        assert_eq!(page["rows"][0][0], "x");

        let oversized = table_page_impl(
            path.to_string_lossy().into_owned(),
            6001,
            Some(1),
            Some(0),
            Some(1),
            None,
        )
        .unwrap_err();
        assert!(oversized.contains("长度上限"), "实际错误：{oversized}");
        fs::remove_dir_all(dir).unwrap();
    }
}
