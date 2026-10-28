//! Local semantic embedding runtime boundary.
//!
//! The model and tokenizer are loaded only from the application bundle. Rust
//! uses Hugging Face's official `tokenizers` implementation for the fixed
//! tokenizer.json, then sends padded token IDs to the small Swift/ONNX helper.
//! The helper stays alive between requests, so model startup is paid once and
//! the application never needs Python, Node, or a network service at runtime.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};
use tokenizers::tokenizer::{
    PaddingDirection, PaddingParams, PaddingStrategy, Tokenizer, TruncationDirection,
    TruncationParams, TruncationStrategy,
};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

pub const EMBEDDING_DIMENSION: usize = 384;
pub const EMBEDDING_MODEL_ID: &str =
    "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2";
pub const EMBEDDING_MODEL_REVISION: &str = "e8f8c211226b894fcb81acc59f3b34ba3efd5f42";
pub const EMBEDDING_RUNTIME_VERSION: &str = "onnxruntime-1.20.1";
pub const EMBEDDING_MAX_BATCH_SIZE: usize = 64;
pub const EMBEDDING_MAX_SEQUENCE_LENGTH: usize = 256;
pub const EMBEDDING_MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;
pub const EMBEDDING_MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
pub const EMBEDDING_MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const HELPER_TIMEOUT: Duration = Duration::from_secs(30);

pub const EMBEDDING_MODEL_SHA256: &str =
    "783fea82d71a58179b830a4dbd2d58447e640609e98eedf9ffa12622d375a672";
pub const EMBEDDING_TOKENIZER_SHA256: &str =
    "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8";
pub const EMBEDDING_RUNTIME_SHA256: &str =
    "530cdb5a0de774677d369a83ec8912b0242e9769acd12d34b61412ee6ae368ae";

#[derive(Debug)]
pub enum EmbeddingError {
    MissingResource(PathBuf),
    InvalidInput(String),
    Process(std::io::Error),
    Protocol(String),
    ResourceIntegrity(String),
    Runtime(String),
    Timeout,
}

impl fmt::Display for EmbeddingError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingResource(path) => {
                write!(formatter, "embedding resource is missing: {}", path.display())
            }
            Self::InvalidInput(message) => formatter.write_str(message),
            Self::Process(error) => write!(formatter, "embedding helper process failed: {error}"),
            Self::Protocol(message) => {
                write!(formatter, "invalid embedding helper response: {message}")
            }
            Self::ResourceIntegrity(message) => {
                write!(formatter, "embedding resource integrity check failed: {message}")
            }
            Self::Runtime(message) => formatter.write_str(message),
            Self::Timeout => write!(
                formatter,
                "embedding helper timed out after {} seconds",
                HELPER_TIMEOUT.as_secs()
            ),
        }
    }
}

impl std::error::Error for EmbeddingError {}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EmbeddingModelStatus {
    pub id: String,
    pub revision: String,
    pub license: String,
    pub dimension: usize,
    pub max_sequence_length: usize,
    pub runtime: String,
    pub quantization: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EmbeddingStatus {
    pub available: bool,
    pub model: EmbeddingModelStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HelperResponse {
    ok: bool,
    #[serde(default)]
    vectors: Vec<Vec<f32>>,
    #[serde(default)]
    truncated: Vec<bool>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    model: Option<EmbeddingModelStatus>,
    #[serde(default)]
    model_revision: Option<String>,
}

#[derive(Debug, Serialize)]
struct TokenRequest<'a> {
    op: &'static str,
    input_ids: &'a [Vec<u32>],
    attention_mask: &'a [Vec<u32>],
    token_type_ids: &'a [Vec<u32>],
}

#[derive(Debug, Serialize)]
struct StatusRequest {
    op: &'static str,
}

#[derive(Debug, Deserialize)]
struct ResourceManifest {
    model_sha256: String,
    tokenizer_sha256: String,
    runtime_sha256: String,
    model_revision: String,
    runtime: String,
}

fn model_status() -> EmbeddingModelStatus {
    EmbeddingModelStatus {
        id: EMBEDDING_MODEL_ID.to_owned(),
        revision: EMBEDDING_MODEL_REVISION.to_owned(),
        license: "Apache-2.0".to_owned(),
        dimension: EMBEDDING_DIMENSION,
        max_sequence_length: EMBEDDING_MAX_SEQUENCE_LENGTH,
        runtime: EMBEDDING_RUNTIME_VERSION.to_owned(),
        quantization: "qint8_arm64".to_owned(),
    }
}

fn validate_model_metadata(model: &EmbeddingModelStatus) -> Result<(), String> {
    let expected = model_status();
    if model.id != expected.id
        || model.revision != expected.revision
        || model.license != expected.license
        || model.dimension != expected.dimension
        || model.max_sequence_length != expected.max_sequence_length
        || model.runtime != expected.runtime
        || model.quantization != expected.quantization
    {
        return Err(format!(
            "helper model metadata does not match fixed runtime: id={} revision={} dimension={} runtime={}",
            model.id, model.revision, model.dimension, model.runtime
        ));
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileFingerprint {
    length: u64,
    modified: Option<SystemTime>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct IntegrityKey {
    model: FileFingerprint,
    tokenizer: FileFingerprint,
    runtime: Option<FileFingerprint>,
    manifest: Option<FileFingerprint>,
}

#[derive(Default)]
struct IntegrityCache {
    key: Option<IntegrityKey>,
    result: Option<Result<(), String>>,
}

/// A running helper with one line-oriented response reader. The stdout and
/// stderr readers are always drained on background threads so a large vector
/// response cannot deadlock the request writer.
struct RunningHelper {
    child: Child,
    stdin: Option<ChildStdin>,
    responses: mpsc::Receiver<Result<Vec<u8>, String>>,
    stderr: Arc<Mutex<Vec<u8>>>,
}

impl RunningHelper {
    fn spawn(helper: &Path, model: &Path, tokenizer: &Path) -> Result<Self, EmbeddingError> {
        let mut command = Command::new(helper);
        command
            .arg("--model")
            .arg(model)
            .arg("--tokenizer")
            .arg(tokenizer)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(unix)]
        unsafe {
            command.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let mut child = command.spawn().map_err(EmbeddingError::Process)?;
        let stdout = child.stdout.take().ok_or_else(|| {
            EmbeddingError::Process(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "embedding helper stdout is unavailable",
            ))
        })?;
        let stderr = child.stderr.take().ok_or_else(|| {
            EmbeddingError::Process(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "embedding helper stderr is unavailable",
            ))
        })?;
        let stdin = child.stdin.take().ok_or_else(|| {
            EmbeddingError::Process(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "embedding helper stdin is unavailable",
            ))
        })?;

        let (response_sender, response_receiver) = mpsc::channel();
        thread::spawn(move || read_response_lines(stdout, response_sender));

        let stderr_capture = Arc::new(Mutex::new(Vec::new()));
        let stderr_for_thread = Arc::clone(&stderr_capture);
        thread::spawn(move || drain_stderr(stderr, stderr_for_thread));

        Ok(Self {
            child,
            stdin: Some(stdin),
            responses: response_receiver,
            stderr: stderr_capture,
        })
    }

    fn kill(&mut self) {
        kill_process_group(&mut self.child);
    }

    fn stderr_message(&self) -> String {
        String::from_utf8_lossy(&self.stderr.lock().expect("stderr mutex poisoned"))
            .trim()
            .to_owned()
    }
}

impl Drop for RunningHelper {
    fn drop(&mut self) {
        self.kill();
        let _ = self.child.wait();
    }
}

fn read_response_lines<R: Read>(reader: R, sender: mpsc::Sender<Result<Vec<u8>, String>>) {
    let mut reader = BufReader::new(reader);
    let mut pending = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) => {
                if !pending.is_empty() {
                    let _ = sender.send(Err("helper closed stdout before a JSON line".to_owned()));
                }
                return;
            }
            Ok(count) => count,
            Err(error) => {
                let _ = sender.send(Err(format!("cannot read helper stdout: {error}")));
                return;
            }
        };
        let mut start = 0;
        while start < read {
            let end = match buffer[start..read].iter().position(|byte| *byte == b'\n') {
                Some(offset) => start + offset + 1,
                None => read,
            };
            if pending.len() + end - start > EMBEDDING_MAX_RESPONSE_BYTES {
                let _ = sender.send(Err(format!(
                    "helper response exceeds {} bytes",
                    EMBEDDING_MAX_RESPONSE_BYTES
                )));
                return;
            }
            pending.extend_from_slice(&buffer[start..end]);
            start = end;
            if pending.last() == Some(&b'\n') {
                let line = std::mem::take(&mut pending);
                if line.iter().all(|byte| byte.is_ascii_whitespace()) {
                    continue;
                }
                if sender.send(Ok(line)).is_err() {
                    return;
                }
            }
        }
    }
}

fn drain_stderr<R: Read>(mut reader: R, capture: Arc<Mutex<Vec<u8>>>) {
    let mut buffer = [0u8; 8192];
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) | Err(_) => return,
            Ok(count) => count,
        };
        let mut target = capture.lock().expect("stderr mutex poisoned");
        let remaining = EMBEDDING_MAX_RESPONSE_BYTES.saturating_sub(target.len());
        target.extend_from_slice(&buffer[..read.min(remaining)]);
    }
}

fn kill_process_group(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            let _ = libc::kill(-pid, libc::SIGKILL);
        }
    }
    let _ = child.kill();
}

/// Paths to one local helper and its immutable model resources.
#[derive(Clone)]
pub struct EmbeddingRuntime {
    inner: Arc<EmbeddingRuntimeInner>,
}

struct EmbeddingRuntimeInner {
    helper: PathBuf,
    model: PathBuf,
    tokenizer: PathBuf,
    runtime_library: Option<PathBuf>,
    manifest: Option<PathBuf>,
    tokenizer_state: Mutex<Option<Tokenizer>>,
    helper_state: Mutex<Option<RunningHelper>>,
    integrity: Mutex<IntegrityCache>,
}

impl fmt::Debug for EmbeddingRuntime {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EmbeddingRuntime")
            .field("helper", &self.inner.helper)
            .field("model", &self.inner.model)
            .field("tokenizer", &self.inner.tokenizer)
            .field("runtime_library", &self.inner.runtime_library)
            .field("manifest", &self.inner.manifest)
            .finish()
    }
}

impl EmbeddingRuntime {
    pub fn new(
        helper: impl Into<PathBuf>,
        model: impl Into<PathBuf>,
        tokenizer: impl Into<PathBuf>,
    ) -> Self {
        Self::with_optional_manifest(helper.into(), model.into(), tokenizer.into(), None, None)
    }

    fn with_optional_manifest(
        helper: PathBuf,
        model: PathBuf,
        tokenizer: PathBuf,
        runtime_library: Option<PathBuf>,
        manifest: Option<PathBuf>,
    ) -> Self {
        Self {
            inner: Arc::new(EmbeddingRuntimeInner {
                helper,
                model,
                tokenizer,
                runtime_library,
                manifest,
                tokenizer_state: Mutex::new(None),
                helper_state: Mutex::new(None),
                integrity: Mutex::new(IntegrityCache::default()),
            }),
        }
    }

    /// Return the model contract without starting ONNX Runtime when resources
    /// are absent or the fixed resource manifest does not match. Callers can
    /// therefore expose a real unavailable state instead of silently falling
    /// back to lexical pseudo-vectors.
    pub fn status(&self) -> EmbeddingStatus {
        if let Err(error) = self.verify_resources() {
            return EmbeddingStatus {
                available: false,
                model: model_status(),
                error: Some(error.to_string()),
            };
        }

        match self.request_status() {
            Ok(response) if response.ok => match response.model {
                Some(model) => match validate_model_metadata(&model) {
                    Ok(()) => EmbeddingStatus {
                        available: true,
                        model,
                        error: None,
                    },
                    Err(error) => EmbeddingStatus {
                        available: false,
                        model: model_status(),
                        error: Some(error),
                    },
                },
                None => EmbeddingStatus {
                    available: false,
                    model: model_status(),
                    error: Some("helper status omitted model metadata".to_owned()),
                },
            },
            Ok(response) => EmbeddingStatus {
                available: false,
                model: response.model.unwrap_or_else(model_status),
                error: response.error,
            },
            Err(error) => EmbeddingStatus {
                available: false,
                model: model_status(),
                error: Some(error.to_string()),
            },
        }
    }

    /// Generate one L2-normalized 384-dimensional vector per already chunked
    /// text. Long inputs are rejected when official tokenizers reports an
    /// overflow; callers must create chunks instead of silently embedding only
    /// the first 256 model tokens.
    pub fn embed_texts(&self, texts: Vec<String>) -> Result<Vec<Vec<f32>>, EmbeddingError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        if texts.len() > EMBEDDING_MAX_BATCH_SIZE {
            return Err(EmbeddingError::InvalidInput(format!(
                "at most {EMBEDDING_MAX_BATCH_SIZE} texts can be embedded per request"
            )));
        }
        let text_bytes = texts.iter().map(|text| text.len()).sum::<usize>();
        if text_bytes > EMBEDDING_MAX_TEXT_BYTES {
            return Err(EmbeddingError::InvalidInput(format!(
                "embedding input exceeds {EMBEDDING_MAX_TEXT_BYTES} UTF-8 bytes"
            )));
        }
        self.verify_resources()?;
        let (input_ids, attention_mask, token_type_ids) = self.tokenize_texts(&texts)?;
        let request = serde_json::to_vec(&TokenRequest {
            op: "embed_tokens",
            input_ids: &input_ids,
            attention_mask: &attention_mask,
            token_type_ids: &token_type_ids,
        })
        .map_err(|error| EmbeddingError::Protocol(format!("cannot encode request: {error}")))?;
        if request.len() > EMBEDDING_MAX_REQUEST_BYTES {
            return Err(EmbeddingError::InvalidInput(format!(
                "embedding request exceeds {EMBEDDING_MAX_REQUEST_BYTES} bytes"
            )));
        }
        let response = self.invoke(&request)?;
        let validated = self.validate_vectors(response, texts.len());
        if validated.is_err() {
            // A semantically invalid response has already consumed one line
            // from the helper's one-request/one-response stream.  Discard the
            // resident process so a later request cannot consume a stale or
            // extra line and become permanently out of sync.
            self.discard_helper();
        }
        validated
    }

    fn tokenize_texts(
        &self,
        texts: &[String],
    ) -> Result<(Vec<Vec<u32>>, Vec<Vec<u32>>, Vec<Vec<u32>>), EmbeddingError> {
        let mut guard = self
            .inner
            .tokenizer_state
            .lock()
            .expect("tokenizer mutex poisoned");
        if guard.is_none() {
            let mut tokenizer = Tokenizer::from_file(&self.inner.tokenizer).map_err(|error| {
                EmbeddingError::Runtime(format!("unable to load tokenizer.json: {error}"))
            })?;
            tokenizer
                .with_truncation(Some(TruncationParams {
                    direction: TruncationDirection::Right,
                    max_length: EMBEDDING_MAX_SEQUENCE_LENGTH,
                    strategy: TruncationStrategy::OnlyFirst,
                    stride: 0,
                }))
                .map_err(|error| {
                    EmbeddingError::Runtime(format!(
                        "unable to configure tokenizer truncation: {error}"
                    ))
                })?;
            tokenizer.with_padding(Some(PaddingParams {
                strategy: PaddingStrategy::Fixed(EMBEDDING_MAX_SEQUENCE_LENGTH),
                direction: PaddingDirection::Right,
                pad_to_multiple_of: None,
                pad_id: 1,
                pad_type_id: 0,
                pad_token: "<pad>".to_owned(),
            }));
            *guard = Some(tokenizer);
        }
        let tokenizer = guard.as_ref().expect("tokenizer initialized");
        let encodings = tokenizer
            .encode_batch(texts.to_vec(), true)
            .map_err(|error| EmbeddingError::Runtime(format!("tokenizer failed: {error}")))?;
        let mut input_ids = Vec::with_capacity(encodings.len());
        let mut attention_mask = Vec::with_capacity(encodings.len());
        let mut token_type_ids = Vec::with_capacity(encodings.len());
        for (index, encoding) in encodings.iter().enumerate() {
            if !encoding.get_overflowing().is_empty() {
                return Err(EmbeddingError::InvalidInput(format!(
                    "texts[{index}] exceeds {EMBEDDING_MAX_SEQUENCE_LENGTH} model tokens; chunk it before embedding"
                )));
            }
            if encoding.get_ids().len() != EMBEDDING_MAX_SEQUENCE_LENGTH {
                return Err(EmbeddingError::Protocol(format!(
                    "tokenizer returned {} tokens for texts[{index}], expected {}",
                    encoding.get_ids().len(),
                    EMBEDDING_MAX_SEQUENCE_LENGTH
                )));
            }
            input_ids.push(encoding.get_ids().to_vec());
            attention_mask.push(encoding.get_attention_mask().to_vec());
            token_type_ids.push(encoding.get_type_ids().to_vec());
        }
        Ok((input_ids, attention_mask, token_type_ids))
    }

    fn validate_vectors(
        &self,
        response: HelperResponse,
        expected_count: usize,
    ) -> Result<Vec<Vec<f32>>, EmbeddingError> {
        if !response.ok {
            return Err(EmbeddingError::Runtime(response.error.unwrap_or_else(|| {
                "embedding helper returned an unknown failure".to_owned()
            })));
        }
        if response.model_revision.as_deref() != Some(EMBEDDING_MODEL_REVISION) {
            return Err(EmbeddingError::Protocol(format!(
                "helper reported unexpected model revision {:?}",
                response.model_revision
            )));
        }
        if response.vectors.len() != expected_count {
            return Err(EmbeddingError::Protocol(format!(
                "expected {expected_count} vectors, got {}",
                response.vectors.len()
            )));
        }
        if response.truncated.len() != expected_count {
            return Err(EmbeddingError::Protocol(format!(
                "expected {expected_count} truncation flags, got {}",
                response.truncated.len()
            )));
        }
        if response.truncated.iter().any(|value| *value) {
            return Err(EmbeddingError::Protocol(
                "helper truncated an embedding input; chunking contract was violated".to_owned(),
            ));
        }
        for (index, vector) in response.vectors.iter().enumerate() {
            if vector.len() != EMBEDDING_DIMENSION {
                return Err(EmbeddingError::Protocol(format!(
                    "vectors[{index}] has dimension {}, expected {EMBEDDING_DIMENSION}",
                    vector.len()
                )));
            }
            if vector.iter().any(|value| !value.is_finite()) {
                return Err(EmbeddingError::Protocol(format!(
                    "vectors[{index}] contains a non-finite value"
                )));
            }
            let norm = vector
                .iter()
                .map(|value| f64::from(*value) * f64::from(*value))
                .sum::<f64>()
                .sqrt();
            if !norm.is_finite() || (norm - 1.0).abs() > 0.02 {
                return Err(EmbeddingError::Protocol(format!(
                    "vectors[{index}] has non-unit norm {norm:.6}"
                )));
            }
        }
        Ok(response.vectors)
    }

    fn request_status(&self) -> Result<HelperResponse, EmbeddingError> {
        let request = serde_json::to_vec(&StatusRequest { op: "status" }).map_err(|error| {
            EmbeddingError::Protocol(format!("cannot encode status request: {error}"))
        })?;
        self.invoke(&request)
    }

    fn required_paths(&self) -> Vec<&Path> {
        let mut paths = vec![
            self.inner.helper.as_path(),
            self.inner.model.as_path(),
            self.inner.tokenizer.as_path(),
        ];
        if let Some(path) = &self.inner.runtime_library {
            paths.push(path.as_path());
        }
        if let Some(path) = &self.inner.manifest {
            paths.push(path.as_path());
        }
        paths
    }

    fn ensure_resources(&self) -> Result<(), EmbeddingError> {
        self.required_paths().into_iter().find(|path| !path.is_file()).map_or(
            Ok(()),
            |path| Err(EmbeddingError::MissingResource(path.to_owned())),
        )
    }

    fn verify_resources(&self) -> Result<(), EmbeddingError> {
        self.ensure_resources()?;
        let key = IntegrityKey {
            model: fingerprint(&self.inner.model)?,
            tokenizer: fingerprint(&self.inner.tokenizer)?,
            runtime: self
                .inner
                .runtime_library
                .as_ref()
                .map(|path| fingerprint(path))
                .transpose()?,
            manifest: self
                .inner
                .manifest
                .as_ref()
                .map(|path| fingerprint(path))
                .transpose()?,
        };
        {
            let cache = self.inner.integrity.lock().expect("integrity mutex poisoned");
            if cache.key.as_ref() == Some(&key) {
                if let Some(result) = &cache.result {
                    return result.clone().map_err(EmbeddingError::ResourceIntegrity);
                }
            }
        }

        // A changed resource must not leave an old model session serving
        // vectors while the new files are being validated.
        self.stop_helper();

        let result = self.compute_integrity();
        let cached = result.as_ref().map(|_| ()).map_err(ToString::to_string);
        let mut cache = self.inner.integrity.lock().expect("integrity mutex poisoned");
        cache.key = Some(key);
        cache.result = Some(cached.clone());
        cached.map_err(EmbeddingError::ResourceIntegrity)
    }

    fn stop_helper(&self) {
        let mut state = self.inner.helper_state.lock().expect("helper mutex poisoned");
        state.take();
    }

    fn compute_integrity(&self) -> Result<(), String> {
        let Some(manifest_path) = &self.inner.manifest else {
            return Ok(());
        };
        let data = fs::read(manifest_path).map_err(|error| format!("cannot read manifest: {error}"))?;
        let manifest: ResourceManifest = serde_json::from_slice(&data)
            .map_err(|error| format!("invalid embedding manifest: {error}"))?;
        if manifest.model_revision != EMBEDDING_MODEL_REVISION {
            return Err(format!("unexpected model revision {}", manifest.model_revision));
        }
        if manifest.runtime != EMBEDDING_RUNTIME_VERSION {
            return Err(format!("unexpected runtime {}", manifest.runtime));
        }
        let model_hash = sha256_file(&self.inner.model)?;
        if model_hash != EMBEDDING_MODEL_SHA256 || manifest.model_sha256 != model_hash {
            return Err(format!("model SHA-256 mismatch ({model_hash})"));
        }
        let tokenizer_hash = sha256_file(&self.inner.tokenizer)?;
        if tokenizer_hash != EMBEDDING_TOKENIZER_SHA256 || manifest.tokenizer_sha256 != tokenizer_hash {
            return Err(format!("tokenizer SHA-256 mismatch ({tokenizer_hash})"));
        }
        let runtime_path = self
            .inner
            .runtime_library
            .as_ref()
            .ok_or_else(|| "runtime library path is missing".to_owned())?;
        let runtime_hash = sha256_file(runtime_path)?;
        // The build-time dylib hash is fixed above for the unsigned resource
        // bundle. macOS code signing can append a Mach-O signature, so the
        // release manifest is rewritten after signing and its final hash is
        // the trusted value checked here.
        if manifest.runtime_sha256 != runtime_hash {
            return Err(format!("ONNX Runtime SHA-256 mismatch ({runtime_hash})"));
        }
        Ok(())
    }

    fn invoke(&self, request: &[u8]) -> Result<HelperResponse, EmbeddingError> {
        if request.len() > EMBEDDING_MAX_REQUEST_BYTES {
            return Err(EmbeddingError::InvalidInput(format!(
                "embedding request exceeds {EMBEDDING_MAX_REQUEST_BYTES} bytes"
            )));
        }
        let mut state = self.inner.helper_state.lock().expect("helper mutex poisoned");
        if state.is_none() {
            *state = Some(RunningHelper::spawn(
                &self.inner.helper,
                &self.inner.model,
                &self.inner.tokenizer,
            )?);
        }
        let response = invoke_running(state.as_mut().expect("helper initialized"), request);
        if response.is_err() {
            state.take();
        }
        let line = response?;
        match serde_json::from_slice(&line) {
            Ok(value) => Ok(value),
            Err(error) => {
                state.take();
                Err(EmbeddingError::Protocol(format!("cannot decode helper JSON: {error}")))
            }
        }
    }

    fn discard_helper(&self) {
        self.inner
            .helper_state
            .lock()
            .expect("helper mutex poisoned")
            .take();
    }
}

/// Resolve the production resource directory without allowing an arbitrary
/// path in release builds. Debug builds may opt into a staged package with
/// `ONEOMI_EMBEDDING_DIR`; release builds only inspect the app's Resources
/// directory (`Contents/Resources/embedding`).
pub fn production_runtime() -> Result<EmbeddingRuntime, String> {
    let resource_dir = if cfg!(debug_assertions) {
        if let Ok(path) = std::env::var("ONEOMI_EMBEDDING_DIR") {
            PathBuf::from(path)
        } else {
            debug_resource_dir()?
        }
    } else {
        release_resource_dir()?
    };
    let runtime = runtime_from_resource_dir(&resource_dir);
    let status = runtime.status();
    if !status.available {
        return Err(status.error.unwrap_or_else(|| {
            format!("embedding resources unavailable at {}", resource_dir.display())
        }));
    }
    Ok(runtime)
}

fn debug_resource_dir() -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|error| format!("读取当前 executable 失败：{error}"))?;
    let candidates = [
        executable.parent().map(|path| path.join("embedding")),
        executable.parent().map(|path| path.join("../embedding")),
    ];
    candidates
        .into_iter()
        .flatten()
        .find(|path| path.is_dir())
        .ok_or_else(|| "debug embedding resources unavailable; set ONEOMI_EMBEDDING_DIR".into())
}

fn release_resource_dir() -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|error| format!("读取 app executable 失败：{error}"))?;
    let contents = executable
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| "无法解析 app Contents 目录".to_owned())?;
    Ok(contents.join("Resources/embedding"))
}

fn fingerprint(path: &Path) -> Result<FileFingerprint, EmbeddingError> {
    let metadata = fs::metadata(path).map_err(EmbeddingError::Process)?;
    Ok(FileFingerprint {
        length: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|error| format!("cannot open {}: {error}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("cannot hash {}: {error}", path.display()))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn invoke_running(helper: &mut RunningHelper, request: &[u8]) -> Result<Vec<u8>, EmbeddingError> {
    let mut stdin = helper.stdin.take().ok_or_else(|| {
        EmbeddingError::Process(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "embedding helper stdin is unavailable",
        ))
    })?;
    let request = request.to_vec();
    let writer = thread::spawn(move || {
        let result = stdin
            .write_all(&request)
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush());
        (stdin, result)
    });

    match helper.responses.recv_timeout(HELPER_TIMEOUT) {
        Ok(Ok(line)) => {
            let (stdin, result) = writer.join().map_err(|_| {
                EmbeddingError::Runtime("embedding request writer panicked".to_owned())
            })?;
            if let Err(error) = result {
                helper.kill();
                return Err(EmbeddingError::Process(error));
            }
            helper.stdin = Some(stdin);
            Ok(line)
        }
        Ok(Err(message)) => {
            helper.kill();
            let _ = writer.join();
            Err(EmbeddingError::Runtime(message))
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            helper.kill();
            let _ = writer.join();
            Err(EmbeddingError::Timeout)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            helper.kill();
            let _ = writer.join();
            let detail = helper.stderr_message();
            Err(EmbeddingError::Runtime(if detail.is_empty() {
                "embedding helper closed stdout unexpectedly".to_owned()
            } else {
                detail
            }))
        }
    }
}

/// Keep this module's path handling self-contained for callers that receive a
/// bundle resource directory. The helper, model, tokenizer, ONNX Runtime
/// dylib, and manifest names are fixed so availability can be reported
/// deterministically to the UI.
pub fn runtime_from_resource_dir(resource_dir: &Path) -> EmbeddingRuntime {
    EmbeddingRuntime::with_optional_manifest(
        resource_dir.join("oneomi-embedding"),
        resource_dir.join("embedding-model.onnx"),
        resource_dir.join("embedding-tokenizer.json"),
        Some(resource_dir.join("Frameworks/libonnxruntime.1.20.1.dylib")),
        Some(resource_dir.join("embedding-manifest.json")),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vector_response(vector: Vec<f32>) -> HelperResponse {
        HelperResponse {
            ok: true,
            vectors: vec![vector],
            truncated: vec![false],
            error: None,
            model: None,
            model_revision: Some(EMBEDDING_MODEL_REVISION.to_owned()),
        }
    }

    #[test]
    fn fixed_model_metadata_is_required() {
        let expected = model_status();
        assert!(validate_model_metadata(&expected).is_ok());

        let mut wrong_revision = expected.clone();
        wrong_revision.revision = "other".to_owned();
        assert!(validate_model_metadata(&wrong_revision).is_err());

        let mut wrong_dimension = expected;
        wrong_dimension.dimension = 768;
        assert!(validate_model_metadata(&wrong_dimension).is_err());
    }

    #[test]
    fn vector_boundary_rejects_nan_zero_nonunit_and_truncated() {
        let runtime = EmbeddingRuntime::new("missing-helper", "missing-model", "missing-tokenizer");
        let unit = vec![1.0_f32 / (EMBEDDING_DIMENSION as f32).sqrt(); EMBEDDING_DIMENSION];
        assert!(runtime.validate_vectors(vector_response(unit.clone()), 1).is_ok());

        let mut nan = unit.clone();
        nan[0] = f32::NAN;
        assert!(runtime.validate_vectors(vector_response(nan), 1).is_err());

        let zero = vec![0.0_f32; EMBEDDING_DIMENSION];
        assert!(runtime.validate_vectors(vector_response(zero), 1).is_err());

        let mut nonunit = unit;
        for value in &mut nonunit {
            *value *= 2.0;
        }
        assert!(runtime.validate_vectors(vector_response(nonunit), 1).is_err());

        let mut truncated = vector_response(vec![1.0_f32 / (EMBEDDING_DIMENSION as f32).sqrt(); EMBEDDING_DIMENSION]);
        truncated.truncated = vec![true];
        assert!(runtime.validate_vectors(truncated, 1).is_err());
    }

    #[test]
    fn batch_limit_is_checked_before_resources() {
        let runtime = EmbeddingRuntime::new("missing-helper", "missing-model", "missing-tokenizer");
        let texts = vec![String::from("x"); EMBEDDING_MAX_BATCH_SIZE + 1];
        assert!(matches!(
            runtime.embed_texts(texts),
            Err(EmbeddingError::InvalidInput(_))
        ));
    }

    #[test]
    fn manifest_rejects_wrong_resource_hash() {
        let root = std::env::temp_dir().join(format!(
            "oneomi-embedding-integrity-test-{}",
            std::process::id()
        ));
        let frameworks = root.join("Frameworks");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&frameworks).unwrap();
        std::fs::write(root.join("oneomi-embedding"), b"helper").unwrap();
        std::fs::write(root.join("embedding-model.onnx"), b"wrong model").unwrap();
        std::fs::write(root.join("embedding-tokenizer.json"), b"wrong tokenizer").unwrap();
        std::fs::write(
            frameworks.join("libonnxruntime.1.20.1.dylib"),
            b"wrong runtime",
        )
        .unwrap();
        std::fs::write(
            root.join("embedding-manifest.json"),
            format!(
                "{{\"model_sha256\":\"{EMBEDDING_MODEL_SHA256}\",\"tokenizer_sha256\":\"{EMBEDDING_TOKENIZER_SHA256}\",\"runtime_sha256\":\"{EMBEDDING_RUNTIME_SHA256}\",\"model_revision\":\"{EMBEDDING_MODEL_REVISION}\",\"runtime\":\"{EMBEDDING_RUNTIME_VERSION}\"}}"
            ),
        )
        .unwrap();

        let runtime = runtime_from_resource_dir(&root);
        assert!(matches!(
            runtime.status().error,
            Some(message) if message.contains("SHA-256 mismatch")
        ));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn malformed_helper_json_discards_the_resident_process() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("oneomi-embedding-protocol-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let helper = root.join("helper.sh");
        std::fs::write(
            &helper,
            "#!/bin/sh\nwhile IFS= read -r line; do printf '%s\\n' 'not-json'; done\n",
        )
        .unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let runtime = EmbeddingRuntime::new(&helper, root.join("model"), root.join("tokenizer"));
        let error = runtime.invoke(br#"{"op":"status"}"#).unwrap_err();
        assert!(error.to_string().contains("cannot decode helper JSON"));
        assert!(runtime.inner.helper_state.lock().unwrap().is_none());
        let _ = std::fs::remove_dir_all(root);
    }
}
