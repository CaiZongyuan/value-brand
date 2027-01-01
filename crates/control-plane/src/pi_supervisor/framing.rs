//! Exact 4-byte big-endian uint32 length-prefixed UTF-8 JSON-RPC 2.0 framing codec & protocol
//! wire types matching `apps/runtime-worker/framing.ts` and `apps/runtime-worker/protocol.ts`
//! byte-for-byte.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const HEADER_BYTES: usize = 4;

pub mod rpc_error_codes {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;
    pub const RUN_NOT_FOUND: i64 = -32001;
    pub const RUN_CONFLICT: i64 = -32002;
    pub const RUN_CANCELLED: i64 = -32003;
    pub const MODEL_ERROR: i64 = -32004;
    pub const UNANSWERED_RUN: i64 = -32005;
    pub const TOOL_ERROR: i64 = -32006;
    pub const SHUTTING_DOWN: i64 = -32007;
}

// ============================================================================
// Framing Codec
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FramingError {
    EmptyFrame,
    FrameTooLarge { len: usize, max: usize },
    InvalidUtf8,
    InvalidJson(String),
    UnexpectedEof,
    Io(String),
}

impl std::fmt::Display for FramingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyFrame => write!(f, "empty protocol frame (0 bytes)"),
            Self::FrameTooLarge { len, max } => {
                write!(f, "frame length {len} bytes exceeds max {max} bytes")
            }
            Self::InvalidUtf8 => write!(f, "invalid UTF-8 payload in protocol frame"),
            Self::InvalidJson(e) => write!(f, "invalid JSON payload in protocol frame: {e}"),
            Self::UnexpectedEof => write!(f, "unexpected EOF while reading framed message"),
            Self::Io(e) => write!(f, "frame I/O error: {e}"),
        }
    }
}

impl std::error::Error for FramingError {}

/// Encode a serializable JSON-RPC 2.0 message into `[u32be length][utf8 json bytes]`.
pub fn encode_frame<T: Serialize>(
    message: &T,
    max_frame_bytes: usize,
) -> Result<Vec<u8>, FramingError> {
    let payload =
        serde_json::to_vec(message).map_err(|e| FramingError::InvalidJson(e.to_string()))?;
    if payload.is_empty() {
        return Err(FramingError::EmptyFrame);
    }
    if payload.len() > max_frame_bytes {
        return Err(FramingError::FrameTooLarge {
            len: payload.len(),
            max: max_frame_bytes,
        });
    }
    let mut frame = Vec::with_capacity(HEADER_BYTES + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(&payload);
    Ok(frame)
}

/// Incremental 4-byte BE length-prefixed UTF-8 JSON frame decoder.
/// Handles 1-byte fragmentation, coalesced frames, and fail-fast header length enforcement.
pub struct FrameDecoder {
    max_frame_bytes: usize,
    buffer: Vec<u8>,
    expected_len: Option<usize>,
}

impl Default for FrameDecoder {
    fn default() -> Self {
        Self::new(MAX_FRAME_BYTES)
    }
}

impl FrameDecoder {
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            max_frame_bytes,
            buffer: Vec::new(),
            expected_len: None,
        }
    }

    pub fn pending_bytes(&self) -> usize {
        self.buffer.len()
    }

    pub fn reset(&mut self) {
        self.buffer.clear();
        self.expected_len = None;
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Value>, FramingError> {
        if chunk.is_empty() {
            return Ok(Vec::new());
        }
        self.buffer.extend_from_slice(chunk);

        let mut messages = Vec::new();
        loop {
            let expected = match self.expected_len {
                Some(len) => len,
                None => {
                    if self.buffer.len() < HEADER_BYTES {
                        break;
                    }
                    let len = u32::from_be_bytes([
                        self.buffer[0],
                        self.buffer[1],
                        self.buffer[2],
                        self.buffer[3],
                    ]) as usize;
                    self.buffer.drain(..HEADER_BYTES);
                    if len == 0 {
                        self.reset();
                        return Err(FramingError::EmptyFrame);
                    }
                    if len > self.max_frame_bytes {
                        self.reset();
                        return Err(FramingError::FrameTooLarge {
                            len,
                            max: self.max_frame_bytes,
                        });
                    }
                    self.expected_len = Some(len);
                    len
                }
            };

            if self.buffer.len() < expected {
                break;
            }
            let payload: Vec<u8> = self.buffer.drain(..expected).collect();
            self.expected_len = None;

            let text = std::str::from_utf8(&payload).map_err(|_| FramingError::InvalidUtf8)?;
            let parsed: Value =
                serde_json::from_str(text).map_err(|e| FramingError::InvalidJson(e.to_string()))?;
            messages.push(parsed);
        }

        Ok(messages)
    }
}

/// Read one complete length-prefixed JSON frame from an async stream.
/// Returns `Ok(None)` on clean EOF at frame boundary.
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_frame_bytes: usize,
) -> Result<Option<Value>, FramingError> {
    let mut header = [0u8; HEADER_BYTES];
    let mut read_header = 0usize;
    while read_header < HEADER_BYTES {
        let n = reader
            .read(&mut header[read_header..])
            .await
            .map_err(|e| FramingError::Io(e.to_string()))?;
        if n == 0 {
            if read_header == 0 {
                return Ok(None);
            }
            return Err(FramingError::UnexpectedEof);
        }
        read_header += n;
    }
    let len = u32::from_be_bytes(header) as usize;
    if len == 0 {
        return Err(FramingError::EmptyFrame);
    }
    if len > max_frame_bytes {
        return Err(FramingError::FrameTooLarge {
            len,
            max: max_frame_bytes,
        });
    }
    let mut payload = vec![0u8; len];
    reader
        .read_exact(&mut payload)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::UnexpectedEof => FramingError::UnexpectedEof,
            _ => FramingError::Io(e.to_string()),
        })?;
    let text = std::str::from_utf8(&payload).map_err(|_| FramingError::InvalidUtf8)?;
    let val: Value =
        serde_json::from_str(text).map_err(|e| FramingError::InvalidJson(e.to_string()))?;
    Ok(Some(val))
}

/// Write one length-prefixed JSON frame to an async stream and flush.
pub async fn write_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    message: &T,
    max_frame_bytes: usize,
) -> Result<(), FramingError> {
    let bytes = encode_frame(message, max_frame_bytes)?;
    writer
        .write_all(&bytes)
        .await
        .map_err(|e| FramingError::Io(e.to_string()))?;
    writer
        .flush()
        .await
        .map_err(|e| FramingError::Io(e.to_string()))?;
    Ok(())
}

// ============================================================================
// JSON-RPC 2.0 Protocol Wire Types (`apps/runtime-worker/protocol.ts`)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerReadyParams {
    pub protocol_version: u32,
    pub runtime: String,
    pub runtime_version: String,
    pub pid: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_dir: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeResult {
    pub protocol_version: u32,
    pub runtime: String,
    pub runtime_version: String,
    pub pid: u32,
    pub sqlite_backend: String,
    pub capabilities: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResult {
    pub ok: bool,
    pub ts: i64,
    #[serde(default)]
    pub echo_ts: Option<i64>,
    pub uptime_ms: i64,
    pub active_runs: usize,
    pub active_turns: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockToolCallSpec {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub arguments: Value,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockScriptStep {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<MockToolCallSpec>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerModelConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "inputModalities"
    )]
    pub input: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses_default_max_tokens: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub levels: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_level_map: Option<HashMap<String, Option<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compat: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disable_thinking: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_response: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_tool_calls: Option<Vec<MockToolCallSpec>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_script: Option<Vec<MockScriptStep>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_tokens_per_second: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallPayload {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub model: String,
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub cache_read_tokens: i64,
    #[serde(default)]
    pub cache_write_tokens: i64,
    #[serde(default)]
    pub reasoning_tokens: Option<i64>,
    #[serde(default)]
    pub total_tokens: i64,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub cost_from_provider: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStreamParams {
    pub run_id: String,
    pub model: WorkerModelConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    pub messages: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<WorkerToolDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clamp_to_context: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strip_reply_header: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStreamResult {
    pub run_id: String,
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub tool_calls: Vec<ToolCallPayload>,
    pub stop_reason: String,
    pub usage: UsageSummary,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Image {
        data: String,
        mime_type: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RunInput {
    Text(String),
    Blocks(Vec<ContentBlock>),
}

impl From<String> for RunInput {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}

impl From<&str> for RunInput {
    fn from(value: &str) -> Self {
        Self::Text(value.to_owned())
    }
}

impl From<Vec<ContentBlock>> for RunInput {
    fn from(blocks: Vec<ContentBlock>) -> Self {
        Self::Blocks(blocks)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStartParams {
    pub run_id: String,
    pub run_token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sqlite_path: Option<String>,
    pub binding: String,
    pub context_digest: String,
    pub model: WorkerModelConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    pub input: RunInput,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<WorkerToolDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_calls: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_input_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_output_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_interval_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_release_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strip_reply_header: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_request: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStartResult {
    pub run_id: String,
    pub status: String,
    #[serde(default)]
    pub text: Option<String>,
    pub usage: UsageSummary,
    pub model: String,
    pub replayed: bool,
    pub resumed: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub recoverable: Option<bool>,
    pub sqlite_path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCancelParams {
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCancelResult {
    pub ok: bool,
    pub run_id: String,
    pub cancelled: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShutdownParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShutdownResult {
    pub ok: bool,
    pub drained_runs: usize,
    pub drained_turns: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostToolCallParams {
    pub run_id: String,
    pub call_id: String,
    pub name: String,
    pub arguments: Value,
    pub run_token: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostToolCallResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_blocks: Option<Vec<ContentBlock>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl HostToolCallResult {
    pub fn ok_text(content: String) -> Self {
        Self {
            ok: true,
            content: Some(content),
            content_blocks: None,
            error: None,
        }
    }

    pub fn ok_blocks(content: Option<String>, content_blocks: Vec<ContentBlock>) -> Self {
        Self {
            ok: true,
            content,
            content_blocks: Some(content_blocks),
            error: None,
        }
    }

    pub fn err(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            content: None,
            content_blocks: None,
            error: Some(error.into()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RunStreamEvent {
    #[serde(rename_all = "camelCase")]
    Delta {
        run_id: String,
        delta: String,
        text: String,
        #[serde(default)]
        content_index: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    Thinking {
        run_id: String,
        delta: String,
        thinking: String,
        #[serde(default)]
        content_index: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    ToolCall {
        run_id: String,
        call: ToolCallPayload,
    },
    #[serde(rename_all = "camelCase")]
    Usage { run_id: String, usage: UsageSummary },
    #[serde(rename_all = "camelCase")]
    Status {
        run_id: String,
        status: String,
        #[serde(default)]
        turn: Option<u32>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        detail: Option<String>,
        #[serde(default)]
        recoverable: Option<bool>,
        #[serde(default)]
        tool: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        run_id: String,
        text: String,
        #[serde(default)]
        thinking: Option<String>,
        #[serde(default)]
        tool_calls: Vec<ToolCallPayload>,
        #[serde(default)]
        stop_reason: Option<String>,
        usage: UsageSummary,
        model: String,
        #[serde(default)]
        replayed: Option<bool>,
        #[serde(default)]
        resumed: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        run_id: String,
        code: String,
        message: String,
        #[serde(default)]
        status: Option<u16>,
        #[serde(default)]
        reason: Option<String>,
        #[serde(default)]
        recoverable: Option<bool>,
    },
}

impl RunStreamEvent {
    pub fn run_id(&self) -> &str {
        match self {
            Self::Delta { run_id, .. }
            | Self::Thinking { run_id, .. }
            | Self::ToolCall { run_id, .. }
            | Self::Usage { run_id, .. }
            | Self::Status { run_id, .. }
            | Self::Done { run_id, .. }
            | Self::Error { run_id, .. } => run_id,
        }
    }
}
