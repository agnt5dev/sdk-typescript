use futures_util::StreamExt;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction};
use napi_derive::napi;
use serde_json::Value;
use std::collections::HashMap;
use std::env;
use std::sync::{Mutex, OnceLock};
use tokio::sync::watch;

static CANCELLATIONS: OnceLock<Mutex<HashMap<String, watch::Sender<bool>>>> = OnceLock::new();
fn cancellations() -> &'static Mutex<HashMap<String, watch::Sender<bool>>> {
    CANCELLATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn cancellation_receiver(id: Option<&str>) -> Result<Option<watch::Receiver<bool>>> {
    id.map(|id| {
        cancellations()
            .lock()
            .unwrap()
            .get(id)
            .map(|sender| sender.subscribe())
            .ok_or_else(|| Error::from_reason("Unknown model cancellation token"))
    })
    .transpose()
}
async fn cancelled(receiver: &mut Option<watch::Receiver<bool>>) {
    match receiver {
        Some(receiver) => {
            if *receiver.borrow() {
                return;
            }
            while receiver.changed().await.is_ok() {
                if *receiver.borrow() {
                    return;
                }
            }
            std::future::pending::<()>().await;
        }
        None => std::future::pending::<()>().await,
    }
}

use agnt5_sdk_core::error::{Result as SdkResult, SdkError};
use agnt5_sdk_core::lm::{
    AnthropicConfig,
    AnthropicProvider,
    AzureOpenAiConfig,
    AzureOpenAiProvider,
    BasetenConfig,
    BasetenProvider,
    BedrockConfig,
    BedrockProvider,
    BuiltInTool,
    ContentPart,
    DeepSeekConfig,
    // Additional providers
    DeepSeekProvider,
    FileData,
    FilePart,
    FireworksConfig,
    FireworksProvider,
    GenerateRequest,
    GenerateResponse,
    GenerationConfig,
    GoogleConfig,
    GoogleProvider,
    GroqConfig,
    GroqProvider,
    HuggingFaceConfig,
    HuggingFaceProvider,
    JsonSchemaFormat,
    LanguageModel as LMTrait,
    LeptonConfig,
    LeptonProvider,
    Message,
    MessageRole,
    MistralConfig,
    MistralProvider,
    Modality,
    MoonshotConfig,
    MoonshotProvider,
    OllamaConfig,
    OllamaProvider,
    OpenAiChatConfig,
    OpenAiChatProvider,
    OpenAiConfig,
    OpenAiProvider,
    OpenRouterConfig,
    OpenRouterProvider,
    PromptCacheConfig,
    PromptRef,
    ReasoningEffort,
    ResponseFormat,
    StreamChunk,
    StreamHandle,
    TogetherConfig,
    TogetherProvider,
    TokenUsage,
    ToolCall,
    ToolChoice,
    ToolDefinition,
    XaiConfig,
    XaiProvider,
};

// ============================================================================
// Provider Enum
// ============================================================================

#[derive(Clone)]
enum ProviderKind {
    OpenAi(OpenAiProvider),
    Azure(AzureOpenAiProvider),
    Bedrock(BedrockProvider),
    Anthropic(AnthropicProvider),
    Baseten(BasetenProvider),
    Groq(GroqProvider),
    Fireworks(FireworksProvider),
    OpenRouter(OpenRouterProvider),
    DeepSeek(DeepSeekProvider),
    Google(GoogleProvider),
    Lepton(LeptonProvider),
    Mistral(MistralProvider),
    Moonshot(MoonshotProvider),
    Ollama(OllamaProvider),
    Together(TogetherProvider),
    Xai(XaiProvider),
    HuggingFace(HuggingFaceProvider),
    OpenAiChat(OpenAiChatProvider),
}

impl ProviderKind {
    async fn generate(&self, request: GenerateRequest) -> SdkResult<GenerateResponse> {
        match self {
            ProviderKind::OpenAi(provider) => provider.generate(request).await,
            ProviderKind::Azure(provider) => provider.generate(request).await,
            ProviderKind::Bedrock(provider) => provider.generate(request).await,
            ProviderKind::Anthropic(provider) => provider.generate(request).await,
            ProviderKind::Baseten(provider) => provider.generate(request).await,
            ProviderKind::Groq(provider) => provider.generate(request).await,
            ProviderKind::Fireworks(provider) => provider.generate(request).await,
            ProviderKind::OpenRouter(provider) => provider.generate(request).await,
            ProviderKind::DeepSeek(provider) => provider.generate(request).await,
            ProviderKind::Google(provider) => provider.generate(request).await,
            ProviderKind::Lepton(provider) => provider.generate(request).await,
            ProviderKind::Mistral(provider) => provider.generate(request).await,
            ProviderKind::Moonshot(provider) => provider.generate(request).await,
            ProviderKind::Ollama(provider) => provider.generate(request).await,
            ProviderKind::Together(provider) => provider.generate(request).await,
            ProviderKind::Xai(provider) => provider.generate(request).await,
            ProviderKind::HuggingFace(provider) => provider.generate(request).await,
            ProviderKind::OpenAiChat(provider) => provider.generate(request).await,
        }
    }

    async fn stream(&self, request: GenerateRequest) -> SdkResult<StreamHandle> {
        match self {
            ProviderKind::OpenAi(provider) => provider.stream(request).await,
            ProviderKind::Azure(provider) => provider.stream(request).await,
            ProviderKind::Bedrock(provider) => provider.stream(request).await,
            ProviderKind::Anthropic(provider) => provider.stream(request).await,
            ProviderKind::Baseten(provider) => provider.stream(request).await,
            ProviderKind::Groq(provider) => provider.stream(request).await,
            ProviderKind::Fireworks(provider) => provider.stream(request).await,
            ProviderKind::OpenRouter(provider) => provider.stream(request).await,
            ProviderKind::DeepSeek(provider) => provider.stream(request).await,
            ProviderKind::Google(provider) => provider.stream(request).await,
            ProviderKind::Lepton(provider) => provider.stream(request).await,
            ProviderKind::Mistral(provider) => provider.stream(request).await,
            ProviderKind::Moonshot(provider) => provider.stream(request).await,
            ProviderKind::Ollama(provider) => provider.stream(request).await,
            ProviderKind::Together(provider) => provider.stream(request).await,
            ProviderKind::Xai(provider) => provider.stream(request).await,
            ProviderKind::HuggingFace(provider) => provider.stream(request).await,
            ProviderKind::OpenAiChat(provider) => provider.stream(request).await,
        }
    }

    async fn create_cached_content(
        &self,
        model: &str,
        system: Option<String>,
        contents: Vec<String>,
        ttl_seconds: Option<u32>,
    ) -> SdkResult<String> {
        match self {
            ProviderKind::Google(provider) => {
                provider
                    .create_cached_content(model, system, contents, ttl_seconds)
                    .await
            }
            _ => Err(SdkError::Configuration {
                message: "explicit context caching is only supported for Google Gemini".to_string(),
                field: Some("provider".to_string()),
            }),
        }
    }

    async fn delete_cached_content(&self, name: &str) -> SdkResult<()> {
        match self {
            ProviderKind::Google(provider) => provider.delete_cached_content(name).await,
            _ => Err(SdkError::Configuration {
                message: "explicit context cache deletion is only supported for Google Gemini"
                    .to_string(),
                field: Some("provider".to_string()),
            }),
        }
    }
}

// ============================================================================
// Message Types
// ============================================================================

#[napi(string_enum)]
pub enum JsMessageRole {
    System,
    User,
    Assistant,
}

impl From<JsMessageRole> for MessageRole {
    fn from(role: JsMessageRole) -> Self {
        match role {
            JsMessageRole::System => MessageRole::System,
            JsMessageRole::User => MessageRole::User,
            JsMessageRole::Assistant => MessageRole::Assistant,
        }
    }
}

impl From<MessageRole> for JsMessageRole {
    fn from(role: MessageRole) -> Self {
        match role {
            MessageRole::System => JsMessageRole::System,
            MessageRole::User => JsMessageRole::User,
            MessageRole::Assistant => JsMessageRole::Assistant,
        }
    }
}

#[napi(object)]
pub struct JsMessage {
    pub role: String,
    pub content: String,
    /// Text and file parts, in order. When set, `content` is empty: a
    /// message holds either plain text or parts, as in sdk-core.
    pub parts: Option<Vec<JsContentPart>>,
    pub name: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_calls: Option<Vec<JsToolCall>>,
}

/// One text or file part of a message. A file carries either `bytes` or
/// string `data` (base64, a base64 data URL or an http(s) URL); bytes cross
/// as-is so a large file isn't base64-encoded only to be decoded again.
#[napi(object)]
pub struct JsContentPart {
    #[napi(js_name = "type")]
    pub part_type: String,
    pub text: Option<String>,
    pub data: Option<String>,
    pub bytes: Option<Uint8Array>,
    pub media_type: Option<String>,
    pub filename: Option<String>,
}

impl TryFrom<JsContentPart> for ContentPart {
    type Error = Error;

    fn try_from(part: JsContentPart) -> Result<Self> {
        content_part(
            &part.part_type,
            part.text,
            part.data,
            part.bytes.map(|bytes| bytes.to_vec()),
            part.media_type,
            part.filename,
        )
        .map_err(lm_error)
    }
}

/// Builds a content part from its JS fields. Kept free of napi types so it
/// can be tested without a JavaScript runtime.
fn content_part(
    part_type: &str,
    text: Option<String>,
    data: Option<String>,
    bytes: Option<Vec<u8>>,
    media_type: Option<String>,
    filename: Option<String>,
) -> SdkResult<ContentPart> {
    match part_type {
        "text" => Ok(ContentPart::text(text.unwrap_or_default())),
        "file" => {
            let media_type = media_type.unwrap_or_default();
            let file = match (bytes, data) {
                (Some(bytes), _) => FilePart::new(FileData::Bytes(bytes), media_type),
                (None, Some(data)) => FilePart::from_string(&data, &media_type)?,
                (None, None) => {
                    return Err(SdkError::InvalidDataContent {
                        message: "a file part has no data".to_string(),
                    })
                }
            };
            Ok(ContentPart::file(match filename {
                Some(filename) => file.with_filename(filename),
                None => file,
            }))
        }
        other => Err(SdkError::InvalidDataContent {
            message: format!("'{other}' is not a content part type; use 'text' or 'file'"),
        }),
    }
}

impl From<ContentPart> for JsContentPart {
    fn from(part: ContentPart) -> Self {
        let empty = JsContentPart {
            part_type: "text".to_string(),
            text: None,
            data: None,
            bytes: None,
            media_type: None,
            filename: None,
        };
        match part {
            ContentPart::Text(text) => JsContentPart {
                text: Some(text),
                ..empty
            },
            ContentPart::File(file) => {
                let (data, bytes) = match file.data {
                    FileData::Bytes(bytes) => (None, Some(Uint8Array::new(bytes))),
                    FileData::Url(url) => (Some(url), None),
                    // Kinds of file data later sdk-core releases add.
                    _ => (None, None),
                };
                JsContentPart {
                    part_type: "file".to_string(),
                    data,
                    bytes,
                    media_type: Some(file.media_type),
                    filename: file.filename,
                    ..empty
                }
            }
            // Part kinds later sdk-core releases add have no JS shape yet.
            _ => empty,
        }
    }
}

/// Prefix of an error message that carries one of sdk-core's typed model
/// errors as JSON, so the TypeScript side can raise the matching error
/// class with its fields instead of reading the message text.
const LM_ERROR_PREFIX: &str = "AGNT5_LM_ERROR:";

/// The JSON a typed model error crosses the boundary as, or `None` for an
/// error that keeps its message only.
fn lm_error_detail(error: &SdkError) -> Option<Value> {
    Some(match error {
        SdkError::InvalidDataContent { message } => serde_json::json!({
            "code": "invalid_data_content",
            "message": error.to_string(),
            "detail": message,
        }),
        SdkError::UnsupportedFunctionality {
            functionality,
            provider,
            model,
            tool_name,
        } => serde_json::json!({
            "code": "unsupported_functionality",
            "message": error.to_string(),
            "functionality": functionality,
            "provider": provider,
            "model": model,
            "toolName": tool_name,
        }),
        SdkError::FileTooLarge {
            limit,
            limit_bytes,
            size_bytes,
        } => serde_json::json!({
            "code": "file_too_large",
            "message": error.to_string(),
            "limit": limit.to_string(),
            "limitBytes": limit_bytes,
            "sizeBytes": size_bytes,
        }),
        _ => return None,
    })
}

/// Converts an sdk-core error from a model call. The file part errors keep
/// their fields; any other error keeps its message, as before.
fn lm_error(error: SdkError) -> Error {
    match lm_error_detail(&error) {
        Some(detail) => Error::from_reason(format!("{LM_ERROR_PREFIX}{detail}")),
        None => Error::from_reason(error.to_string()),
    }
}

/// Like [`lm_error`], with `context` before the message of an untyped error.
fn lm_call_error(context: &str, error: SdkError) -> Error {
    if lm_error_detail(&error).is_some() {
        return lm_error(error);
    }
    Error::from_reason(format!("{context}: {error}"))
}

impl TryFrom<JsMessage> for Message {
    type Error = Error;

    fn try_from(msg: JsMessage) -> Result<Self> {
        let role = match msg.role.as_str() {
            "system" => MessageRole::System,
            "user" => MessageRole::User,
            "assistant" => MessageRole::Assistant,
            _ => MessageRole::User,
        };
        let tool_calls = msg
            .tool_calls
            .map(|calls| {
                calls
                    .into_iter()
                    .map(|call| {
                        let provider_data = call
                            .provider_data
                            .map(|value| {
                                serde_json::from_str(&value).map_err(|error| {
                                    Error::from_reason(format!(
                                        "Invalid tool-call providerData JSON: {error}"
                                    ))
                                })
                            })
                            .transpose()?;
                        Ok(ToolCall {
                            id: call.id,
                            name: call.name,
                            arguments: call.arguments,
                            provider_data,
                        })
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?;

        let parts = msg
            .parts
            .unwrap_or_default()
            .into_iter()
            .map(ContentPart::try_from)
            .collect::<Result<Vec<_>>>()?;

        Ok(Message {
            role,
            content: msg.content,
            parts,
            tool_calls,
            tool_call_id: msg.tool_call_id,
        })
    }
}

impl From<Message> for JsMessage {
    fn from(msg: Message) -> Self {
        JsMessage {
            role: msg.role.as_str().to_string(),
            content: msg.content,
            parts: (!msg.parts.is_empty())
                .then(|| msg.parts.into_iter().map(JsContentPart::from).collect()),
            name: None,
            tool_call_id: msg.tool_call_id,
            tool_calls: msg.tool_calls.map(|calls| {
                calls
                    .into_iter()
                    .map(|call| JsToolCall {
                        id: call.id,
                        name: call.name,
                        arguments: call.arguments,
                        provider_data: call
                            .provider_data
                            .and_then(|value| serde_json::to_string(&value).ok()),
                    })
                    .collect()
            }),
        }
    }
}

// ============================================================================
// Tool Types
// ============================================================================

#[napi(object)]
pub struct JsToolDefinition {
    pub name: String,
    pub description: Option<String>,
    pub parameters: Option<String>, // JSON string
    pub strict: Option<bool>,
}

impl TryFrom<JsToolDefinition> for ToolDefinition {
    type Error = Error;

    fn try_from(tool: JsToolDefinition) -> Result<Self> {
        let parameters =
            if let Some(params_str) = tool.parameters {
                Some(serde_json::from_str::<Value>(&params_str).map_err(|e| {
                    Error::from_reason(format!("Invalid tool parameters JSON: {}", e))
                })?)
            } else {
                None
            };

        Ok(ToolDefinition {
            name: tool.name,
            description: tool.description,
            parameters,
            strict: tool.strict,
        })
    }
}

#[napi(string_enum)]
#[allow(dead_code)]
pub enum JsToolChoice {
    Auto,
    None,
    Tool,
}

#[napi(object)]
pub struct JsToolChoiceOption {
    pub choice_type: String,
    pub tool_name: Option<String>,
}

impl From<JsToolChoiceOption> for ToolChoice {
    fn from(choice: JsToolChoiceOption) -> Self {
        match choice.choice_type.as_str() {
            "auto" => ToolChoice::Auto,
            "none" => ToolChoice::None,
            "tool" => {
                if let Some(name) = choice.tool_name {
                    ToolChoice::Tool { name }
                } else {
                    ToolChoice::Auto
                }
            }
            _ => ToolChoice::Auto,
        }
    }
}

#[napi(object)]
pub struct JsToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
    pub provider_data: Option<String>,
}

// ============================================================================
// Generation Config Types
// ============================================================================

#[napi(string_enum)]
#[allow(dead_code)]
pub enum JsResponseFormat {
    Text,
    Json,
    JsonSchema,
}

#[napi(object)]
pub struct JsResponseFormatOption {
    pub format_type: String,
    pub schema_name: Option<String>,
    pub schema: Option<String>, // JSON string
    pub strict: Option<bool>,
}

impl TryFrom<JsResponseFormatOption> for ResponseFormat {
    type Error = Error;

    fn try_from(format: JsResponseFormatOption) -> Result<Self> {
        match format.format_type.as_str() {
            "text" => Ok(ResponseFormat::Text),
            "json" => Ok(ResponseFormat::Json),
            "json_schema" => {
                let name = format.schema_name.ok_or_else(|| {
                    Error::from_reason("schema_name required for json_schema format")
                })?;
                let schema_str = format
                    .schema
                    .ok_or_else(|| Error::from_reason("schema required for json_schema format"))?;
                let schema = serde_json::from_str::<Value>(&schema_str)
                    .map_err(|e| Error::from_reason(format!("Invalid schema JSON: {}", e)))?;

                Ok(ResponseFormat::JsonSchema(JsonSchemaFormat {
                    name,
                    schema,
                    strict: format.strict.unwrap_or(true),
                }))
            }
            _ => Ok(ResponseFormat::Text),
        }
    }
}

#[napi(string_enum)]
pub enum JsReasoningEffort {
    Minimal,
    Medium,
    High,
}

impl From<JsReasoningEffort> for ReasoningEffort {
    fn from(effort: JsReasoningEffort) -> Self {
        match effort {
            JsReasoningEffort::Minimal => ReasoningEffort::Minimal,
            JsReasoningEffort::Medium => ReasoningEffort::Medium,
            JsReasoningEffort::High => ReasoningEffort::High,
        }
    }
}

#[napi(string_enum)]
pub enum JsModality {
    Text,
    Audio,
    Image,
}

impl From<JsModality> for Modality {
    fn from(modality: JsModality) -> Self {
        match modality {
            JsModality::Text => Modality::Text,
            JsModality::Audio => Modality::Audio,
            JsModality::Image => Modality::Image,
        }
    }
}

#[napi(string_enum)]
pub enum JsBuiltInTool {
    WebSearch,
    CodeInterpreter,
    FileSearch,
    WebFetch,
}

impl From<JsBuiltInTool> for BuiltInTool {
    fn from(tool: JsBuiltInTool) -> Self {
        match tool {
            JsBuiltInTool::WebSearch => BuiltInTool::WebSearch,
            JsBuiltInTool::CodeInterpreter => BuiltInTool::CodeInterpreter,
            JsBuiltInTool::FileSearch => BuiltInTool::FileSearch,
            JsBuiltInTool::WebFetch => BuiltInTool::WebFetch,
        }
    }
}

#[napi(object)]
pub struct JsGenerationConfig {
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub max_output_tokens: Option<u32>,
    pub response_format: Option<JsResponseFormatOption>,
    pub cache: Option<JsPromptCacheConfig>,
    /// Deprecated compatibility alias. Prefer cache.
    pub cache_control: Option<bool>,
    /// Deprecated compatibility alias. Prefer cache.ttl.
    pub cache_ttl: Option<String>,
    /// Deprecated compatibility alias. Prefer cache.resource.
    pub google_cached_content: Option<String>,
    pub reasoning_effort: Option<String>,
    pub modalities: Option<Vec<String>>,
    pub built_in_tools: Option<Vec<String>>,
}

#[napi(object)]
pub struct JsPromptCacheConfig {
    pub enabled: Option<bool>,
    pub ttl: Option<String>,
    pub key: Option<String>,
    pub retention: Option<String>,
    pub resource: Option<String>,
}

impl From<JsPromptCacheConfig> for PromptCacheConfig {
    fn from(cache: JsPromptCacheConfig) -> Self {
        PromptCacheConfig {
            enabled: cache.enabled.unwrap_or(true),
            ttl: cache.ttl,
            key: cache.key,
            retention: cache.retention,
            resource: cache.resource,
        }
    }
}

impl TryFrom<JsGenerationConfig> for GenerationConfig {
    type Error = Error;

    fn try_from(config: JsGenerationConfig) -> Result<Self> {
        let response_format = if let Some(format) = config.response_format {
            format.try_into()?
        } else {
            ResponseFormat::default()
        };

        // An unknown value used to become `medium` silently; reject it instead.
        let reasoning_effort = config
            .reasoning_effort
            .map(|effort| match effort.as_str() {
                "none" => Ok(ReasoningEffort::None),
                "minimal" => Ok(ReasoningEffort::Minimal),
                "low" => Ok(ReasoningEffort::Low),
                "medium" => Ok(ReasoningEffort::Medium),
                "high" => Ok(ReasoningEffort::High),
                other => Err(Error::from_reason(format!(
                    "Unknown reasoningEffort: {other} (expected none, minimal, low, medium or high)"
                ))),
            })
            .transpose()?;

        let modalities = config.modalities.map(|mods| {
            mods.iter()
                .filter_map(|m| match m.as_str() {
                    "text" => Some(Modality::Text),
                    "audio" => Some(Modality::Audio),
                    "image" => Some(Modality::Image),
                    _ => None,
                })
                .collect()
        });

        let built_in_tools = config
            .built_in_tools
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(|t| BuiltInTool::from_provider_name(t.as_str()))
                    .collect()
            })
            .unwrap_or_default();

        let mut prompt_cache = config.cache.map(Into::into);
        if config.cache_control.is_some()
            || config.cache_ttl.is_some()
            || config.google_cached_content.is_some()
        {
            let mut cache = prompt_cache.unwrap_or_else(PromptCacheConfig::enabled);
            if let Some(enabled) = config.cache_control {
                cache.enabled = enabled;
            }
            if let Some(ttl) = config.cache_ttl {
                cache.ttl = Some(ttl);
                cache.enabled = true;
            }
            if let Some(resource) = config.google_cached_content {
                cache.resource = Some(resource);
                cache.enabled = true;
            }
            prompt_cache = Some(cache);
        }

        Ok(GenerationConfig {
            temperature: config.temperature.map(|t| t as f32),
            top_p: config.top_p.map(|p| p as f32),
            max_output_tokens: config.max_output_tokens,
            response_format,
            prompt_cache,
            reasoning_effort,
            modalities,
            built_in_tools,
            timeout: None,
        })
    }
}

// ============================================================================
// Request/Response Types
// ============================================================================

#[napi(object)]
pub struct JsGenerateRequest {
    pub cancellation_id: Option<String>,
    pub model: String,
    pub prompt_ref: Option<JsPromptRef>,
    pub system_prompt: Option<String>,
    pub messages: Vec<JsMessage>,
    pub tools: Option<Vec<JsToolDefinition>>,
    pub tool_choice: Option<JsToolChoiceOption>,
    pub user_id: Option<String>,
    pub config: Option<JsGenerationConfig>,
    /// Current span's trace id (hex), so the LM span joins the run's trace.
    pub parent_trace_id: Option<String>,
    /// Current span's span id (hex).
    pub parent_span_id: Option<String>,
    /// Current span's sampling decision; unset means sampled.
    pub parent_sampled: Option<bool>,
}

/// Remote parent context for an LM span, or None unless both ids are valid.
fn parent_otel_context(
    trace_id: Option<&str>,
    span_id: Option<&str>,
    sampled: Option<bool>,
) -> Option<opentelemetry::Context> {
    use opentelemetry::trace::{
        SpanContext, SpanId, TraceContextExt, TraceFlags, TraceId, TraceState,
    };
    let trace_id = TraceId::from_hex(trace_id?).ok()?;
    let span_id = SpanId::from_hex(span_id?).ok()?;
    if trace_id == TraceId::INVALID || span_id == SpanId::INVALID {
        return None;
    }
    let flags = if sampled.unwrap_or(true) {
        TraceFlags::SAMPLED
    } else {
        TraceFlags::default()
    };
    let span_context = SpanContext::new(trace_id, span_id, flags, true, TraceState::default());
    Some(opentelemetry::Context::new().with_remote_span_context(span_context))
}

impl TryFrom<JsGenerateRequest> for GenerateRequest {
    type Error = Error;

    fn try_from(req: JsGenerateRequest) -> Result<Self> {
        let messages = req
            .messages
            .into_iter()
            .map(Message::try_from)
            .collect::<Result<Vec<_>>>()?;

        let tools: Vec<ToolDefinition> = if let Some(js_tools) = req.tools {
            js_tools
                .into_iter()
                .map(|t| t.try_into())
                .collect::<Result<Vec<_>>>()?
        } else {
            Vec::new()
        };

        let tool_choice = req.tool_choice.map(|tc| tc.into());

        let config = if let Some(cfg) = req.config {
            cfg.try_into()?
        } else {
            GenerationConfig::default()
        };

        Ok(GenerateRequest {
            model: req.model,
            prompt_ref: req.prompt_ref.map(|p| p.into()),
            system_prompt: req.system_prompt,
            messages,
            tools,
            tool_choice,
            user_id: req.user_id,
            config,
            previous_response_id: None,
            otel_context: parent_otel_context(
                req.parent_trace_id.as_deref(),
                req.parent_span_id.as_deref(),
                req.parent_sampled,
            ),
        })
    }
}

#[napi(object)]
pub struct JsPromptRef {
    pub id: String,
    pub version: Option<String>,
    pub environment_id: Option<String>,
    pub environment_ref: Option<String>,
    pub variables: Option<String>,
}

impl From<JsPromptRef> for PromptRef {
    fn from(value: JsPromptRef) -> Self {
        let variables = value
            .variables
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|parsed| parsed.as_object().cloned())
            .unwrap_or_default();
        Self {
            id: value.id,
            version: value.version,
            environment_id: value.environment_id,
            environment_ref: value.environment_ref,
            variables,
        }
    }
}

#[napi(object)]
pub struct JsTokenUsage {
    pub prompt_tokens: Option<u32>,
    pub completion_tokens: Option<u32>,
    pub total_tokens: Option<u32>,
    pub cached_tokens: Option<u32>,
    pub web_search_requests: Option<u32>,
    pub cache_creation_tokens: Option<u32>,
}

impl From<TokenUsage> for JsTokenUsage {
    fn from(usage: TokenUsage) -> Self {
        JsTokenUsage {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
            cached_tokens: usage.cached_tokens,
            web_search_requests: (usage.web_search_requests > 0)
                .then_some(usage.web_search_requests),
            cache_creation_tokens: usage.cache_creation_tokens,
        }
    }
}

#[napi(object)]
pub struct JsGenerateResponse {
    pub id: String,
    pub model: String,
    pub created: Option<f64>,
    pub text: String,
    pub usage: Option<JsTokenUsage>,
    pub finish_reason: Option<String>,
    pub tool_calls: Option<Vec<JsToolCall>>,
    pub structured_output: Option<String>, // JSON string
    pub raw: Option<String>,               // JSON string
    /// Sources the provider cited, such as the pages a built-in web search
    /// used. Empty when it cited none.
    pub citations: Vec<JsCitation>,
}

#[napi(object)]
pub struct JsCitation {
    pub url: String,
    pub title: Option<String>,
    pub cited_text: Option<String>,
}

impl From<GenerateResponse> for JsGenerateResponse {
    fn from(resp: GenerateResponse) -> Self {
        let tool_calls = resp.tool_calls.map(|calls| {
            calls
                .into_iter()
                .map(|call| JsToolCall {
                    id: call.id,
                    name: call.name,
                    arguments: call.arguments,
                    provider_data: call
                        .provider_data
                        .and_then(|value| serde_json::to_string(&value).ok()),
                })
                .collect()
        });

        let raw = resp
            .raw
            .map(|value| serde_json::to_string(&value).ok())
            .flatten();
        let structured_output = resp
            .object
            .map(|value| serde_json::to_string(&value).ok())
            .flatten();

        let citations = resp
            .citations
            .into_iter()
            .map(|citation| JsCitation {
                url: citation.url,
                title: citation.title,
                cited_text: citation.cited_text,
            })
            .collect();

        JsGenerateResponse {
            id: resp.id,
            model: resp.model,
            created: resp.created.map(|c| c as f64),
            text: resp.text,
            usage: resp.usage.map(|u| u.into()),
            finish_reason: resp.finish_reason,
            tool_calls,
            structured_output,
            raw,
            citations,
        }
    }
}

#[napi(object)]
pub struct JsStreamChunk {
    pub chunk_type: String, // "delta" or "completed"
    pub content: Option<String>,
    pub response: Option<JsGenerateResponse>,
}

// ============================================================================
// Provider Configurations
// ============================================================================

#[napi(object)]
pub struct JsOpenAiConfig {
    pub api_key: Option<String>,
    pub organization_id: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsOpenAiConfig> for OpenAiConfig {
    fn from(config: JsOpenAiConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("OPENAI_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = OpenAiConfig::new(api_key);

        if let Some(org) = config
            .organization_id
            .or_else(|| env::var("OPENAI_ORG_ID").ok())
        {
            cfg.organization = Some(org);
        }

        if let Some(url) = config.base_url {
            cfg.base_url = url;
        }

        cfg
    }
}

#[napi(object)]
pub struct JsAnthropicConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsAnthropicConfig> for AnthropicConfig {
    fn from(config: JsAnthropicConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("ANTHROPIC_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = AnthropicConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsAzureOpenAiConfig {
    pub api_key: Option<String>,
    pub endpoint: String,
    pub api_version: Option<String>,
}

impl From<JsAzureOpenAiConfig> for AzureOpenAiConfig {
    fn from(config: JsAzureOpenAiConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("AZURE_OPENAI_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = AzureOpenAiConfig::new(api_key, config.endpoint);

        if let Some(version) = config.api_version {
            cfg = cfg.with_api_version(version);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsBasetenConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub auth_scheme: Option<String>,
}

impl From<JsBasetenConfig> for BasetenConfig {
    fn from(config: JsBasetenConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("BASETEN_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = BasetenConfig::new(api_key);

        if let Some(url) = config
            .base_url
            .or_else(|| env::var("BASETEN_BASE_URL").ok())
        {
            cfg = cfg.with_base_url(url);
        }

        if let Some(auth_scheme) = config
            .auth_scheme
            .or_else(|| env::var("BASETEN_AUTH_SCHEME").ok())
        {
            cfg = cfg.with_auth_scheme(auth_scheme);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsBedrockConfig {
    pub region: Option<String>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub session_token: Option<String>,
}

impl TryFrom<JsBedrockConfig> for BedrockConfig {
    type Error = Error;

    fn try_from(config: JsBedrockConfig) -> Result<Self> {
        // Set env vars temporarily if provided
        if let Some(key_id) = &config.access_key_id {
            env::set_var("AWS_ACCESS_KEY_ID", key_id);
        }
        if let Some(secret) = &config.secret_access_key {
            env::set_var("AWS_SECRET_ACCESS_KEY", secret);
        }
        if let Some(token) = &config.session_token {
            env::set_var("AWS_SESSION_TOKEN", token);
        }
        if let Some(region) = &config.region {
            env::set_var("AWS_REGION", region);
        }

        // Use from_env which properly constructs the credentials
        BedrockConfig::from_env()
            .map_err(|e| Error::from_reason(format!("Failed to create Bedrock config: {}", e)))
    }
}

#[napi(object)]
pub struct JsGroqConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsGroqConfig> for GroqConfig {
    fn from(config: JsGroqConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("GROQ_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = GroqConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsFireworksConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsFireworksConfig> for FireworksConfig {
    fn from(config: JsFireworksConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("FIREWORKS_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = FireworksConfig::new(api_key);

        if let Some(url) = config
            .base_url
            .or_else(|| env::var("FIREWORKS_BASE_URL").ok())
        {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsOpenRouterConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsOpenRouterConfig> for OpenRouterConfig {
    fn from(config: JsOpenRouterConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("OPENROUTER_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = OpenRouterConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

// ============================================================================
// Additional Provider Configs
// ============================================================================

#[napi(object)]
pub struct JsDeepSeekConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsDeepSeekConfig> for DeepSeekConfig {
    fn from(config: JsDeepSeekConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("DEEPSEEK_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = DeepSeekConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsGoogleConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsGoogleConfig> for GoogleConfig {
    fn from(config: JsGoogleConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("GOOGLE_API_KEY").ok())
            .or_else(|| env::var("GEMINI_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = GoogleConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsMistralConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsMistralConfig> for MistralConfig {
    fn from(config: JsMistralConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("MISTRAL_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = MistralConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsLeptonConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsLeptonConfig> for LeptonConfig {
    fn from(config: JsLeptonConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("LEPTON_API_KEY").ok())
            .or_else(|| env::var("LEPTON_API_TOKEN").ok())
            .unwrap_or_else(|| "".to_string());

        let base_url = config
            .base_url
            .or_else(|| env::var("LEPTON_BASE_URL").ok())
            .or_else(|| env::var("LEPTON_API_BASE").ok())
            .unwrap_or_else(|| "".to_string());

        LeptonConfig::new(api_key, base_url)
    }
}

#[napi(object)]
pub struct JsOllamaConfig {
    pub base_url: Option<String>,
    pub api_key: Option<String>,
}

impl From<JsOllamaConfig> for OllamaConfig {
    fn from(config: JsOllamaConfig) -> Self {
        let mut cfg = OllamaConfig::new();

        if let Some(url) = config
            .base_url
            .or_else(|| env::var("OLLAMA_BASE_URL").ok())
            .or_else(|| env::var("OLLAMA_HOST").ok())
        {
            cfg = cfg.with_base_url(url);
        }

        if let Some(key) = config.api_key.or_else(|| env::var("OLLAMA_API_KEY").ok()) {
            cfg = cfg.with_api_key(key);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsTogetherConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsTogetherConfig> for TogetherConfig {
    fn from(config: JsTogetherConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("TOGETHER_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = TogetherConfig::new(api_key);

        if let Some(url) = config
            .base_url
            .or_else(|| env::var("TOGETHER_BASE_URL").ok())
        {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsXaiConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

#[napi(object)]
pub struct JsMoonshotConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsMoonshotConfig> for MoonshotConfig {
    fn from(config: JsMoonshotConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("MOONSHOT_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = MoonshotConfig::new(api_key);
        if let Some(url) = config
            .base_url
            .or_else(|| env::var("MOONSHOT_BASE_URL").ok())
        {
            cfg = cfg.with_base_url(url);
        }
        cfg
    }
}

impl From<JsXaiConfig> for XaiConfig {
    fn from(config: JsXaiConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("XAI_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = XaiConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsHuggingFaceConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
}

impl From<JsHuggingFaceConfig> for HuggingFaceConfig {
    fn from(config: JsHuggingFaceConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("HUGGINGFACE_API_KEY").ok())
            .or_else(|| env::var("HF_TOKEN").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = HuggingFaceConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        cfg
    }
}

#[napi(object)]
pub struct JsOpenAiChatConfig {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub organization: Option<String>,
}

impl From<JsOpenAiChatConfig> for OpenAiChatConfig {
    fn from(config: JsOpenAiChatConfig) -> Self {
        let api_key = config
            .api_key
            .or_else(|| env::var("OPENAI_API_KEY").ok())
            .unwrap_or_else(|| "".to_string());

        let mut cfg = OpenAiChatConfig::new(api_key);

        if let Some(url) = config.base_url {
            cfg = cfg.with_base_url(url);
        }

        if let Some(org) = config.organization {
            cfg = cfg.with_organization(org);
        }

        cfg
    }
}

// ============================================================================
// Language Model Client
// ============================================================================

#[napi]
pub struct LanguageModel {
    provider: ProviderKind,
}

#[napi]
impl LanguageModel {
    /// Create OpenAI provider
    #[napi(factory)]
    pub fn openai(config: Option<JsOpenAiConfig>) -> Result<Self> {
        let cfg: OpenAiConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("OPENAI_API_KEY").unwrap_or_else(|_| "".to_string());
            OpenAiConfig::new(api_key)
        });
        let provider = OpenAiProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create OpenAI provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::OpenAi(provider),
        })
    }

    /// Create Anthropic provider
    #[napi(factory)]
    pub fn anthropic(config: Option<JsAnthropicConfig>) -> Result<Self> {
        let cfg: AnthropicConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("ANTHROPIC_API_KEY").unwrap_or_else(|_| "".to_string());
            AnthropicConfig::new(api_key)
        });
        let provider = AnthropicProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create Anthropic provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::Anthropic(provider),
        })
    }

    /// Create Azure OpenAI provider
    #[napi(factory)]
    pub fn azure(config: JsAzureOpenAiConfig) -> Result<Self> {
        let cfg: AzureOpenAiConfig = config.into();
        let provider = AzureOpenAiProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create Azure OpenAI provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::Azure(provider),
        })
    }

    /// Create Baseten provider
    #[napi(factory)]
    pub fn baseten(config: Option<JsBasetenConfig>) -> Result<Self> {
        let cfg: BasetenConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("BASETEN_API_KEY").unwrap_or_else(|_| "".to_string());
            let mut cfg = BasetenConfig::new(api_key);
            if let Ok(base_url) = env::var("BASETEN_BASE_URL") {
                cfg = cfg.with_base_url(base_url);
            }
            if let Ok(auth_scheme) = env::var("BASETEN_AUTH_SCHEME") {
                cfg = cfg.with_auth_scheme(auth_scheme);
            }
            cfg
        });
        let provider = BasetenProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Baseten provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Baseten(provider),
        })
    }

    /// Create AWS Bedrock provider
    #[napi(factory)]
    pub fn bedrock(config: JsBedrockConfig) -> Result<Self> {
        let cfg: BedrockConfig = config.try_into()?;
        let provider = BedrockProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Bedrock provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Bedrock(provider),
        })
    }

    /// Create Groq provider
    #[napi(factory)]
    pub fn groq(config: Option<JsGroqConfig>) -> Result<Self> {
        let cfg: GroqConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("GROQ_API_KEY").unwrap_or_else(|_| "".to_string());
            GroqConfig::new(api_key)
        });
        let provider = GroqProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Groq provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Groq(provider),
        })
    }

    /// Create Fireworks AI provider
    #[napi(factory)]
    pub fn fireworks(config: Option<JsFireworksConfig>) -> Result<Self> {
        let cfg: FireworksConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("FIREWORKS_API_KEY").unwrap_or_else(|_| "".to_string());
            let mut cfg = FireworksConfig::new(api_key);
            if let Ok(base_url) = env::var("FIREWORKS_BASE_URL") {
                cfg = cfg.with_base_url(base_url);
            }
            cfg
        });
        let provider = FireworksProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create Fireworks provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::Fireworks(provider),
        })
    }

    /// Create OpenRouter provider
    #[napi(factory)]
    pub fn openrouter(config: Option<JsOpenRouterConfig>) -> Result<Self> {
        let cfg: OpenRouterConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("OPENROUTER_API_KEY").unwrap_or_else(|_| "".to_string());
            OpenRouterConfig::new(api_key)
        });
        let provider = OpenRouterProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create OpenRouter provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::OpenRouter(provider),
        })
    }

    /// Create DeepSeek provider
    #[napi(factory)]
    pub fn deepseek(config: Option<JsDeepSeekConfig>) -> Result<Self> {
        let cfg: DeepSeekConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("DEEPSEEK_API_KEY").unwrap_or_else(|_| "".to_string());
            DeepSeekConfig::new(api_key)
        });
        let provider = DeepSeekProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create DeepSeek provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::DeepSeek(provider),
        })
    }

    /// Create Google (Gemini) provider
    #[napi(factory)]
    pub fn google(config: Option<JsGoogleConfig>) -> Result<Self> {
        let cfg: GoogleConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("GOOGLE_API_KEY")
                .or_else(|_| env::var("GEMINI_API_KEY"))
                .unwrap_or_else(|_| "".to_string());
            GoogleConfig::new(api_key)
        });
        let provider = GoogleProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Google provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Google(provider),
        })
    }

    /// Create Mistral provider
    #[napi(factory)]
    pub fn mistral(config: Option<JsMistralConfig>) -> Result<Self> {
        let cfg: MistralConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("MISTRAL_API_KEY").unwrap_or_else(|_| "".to_string());
            MistralConfig::new(api_key)
        });
        let provider = MistralProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Mistral provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Mistral(provider),
        })
    }

    /// Create Lepton provider
    #[napi(factory)]
    pub fn lepton(config: Option<JsLeptonConfig>) -> Result<Self> {
        let cfg: LeptonConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("LEPTON_API_KEY")
                .or_else(|_| env::var("LEPTON_API_TOKEN"))
                .unwrap_or_else(|_| "".to_string());
            let base_url = env::var("LEPTON_BASE_URL")
                .or_else(|_| env::var("LEPTON_API_BASE"))
                .unwrap_or_else(|_| "".to_string());
            LeptonConfig::new(api_key, base_url)
        });
        let provider = LeptonProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Lepton provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Lepton(provider),
        })
    }

    /// Create Ollama provider (local LLM)
    #[napi(factory)]
    pub fn ollama(config: Option<JsOllamaConfig>) -> Result<Self> {
        let cfg: OllamaConfig = config.map(|c| c.into()).unwrap_or_else(OllamaConfig::new);
        let provider = OllamaProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create Ollama provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Ollama(provider),
        })
    }

    /// Create Together AI provider
    #[napi(factory)]
    pub fn together(config: Option<JsTogetherConfig>) -> Result<Self> {
        let cfg: TogetherConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("TOGETHER_API_KEY").unwrap_or_else(|_| "".to_string());
            let mut cfg = TogetherConfig::new(api_key);
            if let Ok(base_url) = env::var("TOGETHER_BASE_URL") {
                cfg = cfg.with_base_url(base_url);
            }
            cfg
        });
        let provider = TogetherProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create Together provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::Together(provider),
        })
    }

    /// Create xAI (Grok) provider
    #[napi(factory)]
    pub fn xai(config: Option<JsXaiConfig>) -> Result<Self> {
        let cfg: XaiConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("XAI_API_KEY").unwrap_or_else(|_| "".to_string());
            XaiConfig::new(api_key)
        });
        let provider = XaiProvider::new(cfg)
            .map_err(|e| Error::from_reason(format!("Failed to create xAI provider: {}", e)))?;
        Ok(Self {
            provider: ProviderKind::Xai(provider),
        })
    }

    /// Create Moonshot AI (Kimi) provider
    #[napi(factory)]
    pub fn moonshot(config: Option<JsMoonshotConfig>) -> Result<Self> {
        let cfg: MoonshotConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("MOONSHOT_API_KEY").unwrap_or_else(|_| "".to_string());
            let mut cfg = MoonshotConfig::new(api_key);
            if let Ok(base_url) = env::var("MOONSHOT_BASE_URL") {
                cfg = cfg.with_base_url(base_url);
            }
            cfg
        });
        let provider = MoonshotProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create Moonshot provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::Moonshot(provider),
        })
    }

    /// Create HuggingFace provider
    #[napi(factory)]
    pub fn huggingface(config: Option<JsHuggingFaceConfig>) -> Result<Self> {
        let cfg: HuggingFaceConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("HUGGINGFACE_API_KEY")
                .or_else(|_| env::var("HF_TOKEN"))
                .unwrap_or_else(|_| "".to_string());
            HuggingFaceConfig::new(api_key)
        });
        let provider = HuggingFaceProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create HuggingFace provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::HuggingFace(provider),
        })
    }

    /// Create OpenAI Chat-compatible provider (for custom OpenAI-compatible APIs)
    #[napi(factory)]
    pub fn openai_chat(config: Option<JsOpenAiChatConfig>) -> Result<Self> {
        let cfg: OpenAiChatConfig = config.map(|c| c.into()).unwrap_or_else(|| {
            let api_key = env::var("OPENAI_API_KEY").unwrap_or_else(|_| "".to_string());
            OpenAiChatConfig::new(api_key)
        });
        let provider = OpenAiChatProvider::new(cfg).map_err(|e| {
            Error::from_reason(format!("Failed to create OpenAI Chat provider: {}", e))
        })?;
        Ok(Self {
            provider: ProviderKind::OpenAiChat(provider),
        })
    }

    /// Register synchronously before starting I/O, including immediate cancellation.
    #[napi]
    pub fn create_cancellation(&self, id: String) -> Result<()> {
        let mut entries = cancellations().lock().unwrap();
        if entries.contains_key(&id) {
            return Err(Error::from_reason("Duplicate model cancellation token"));
        }
        entries.insert(id, watch::channel(false).0);
        Ok(())
    }

    #[napi]
    pub fn cancel_cancellation(&self, id: String) {
        if let Some(sender) = cancellations().lock().unwrap().get(&id) {
            sender.send_replace(true);
        }
    }

    #[napi]
    pub fn release_cancellation(&self, id: String) {
        cancellations().lock().unwrap().remove(&id);
    }

    /// Generate a completion
    #[napi]
    pub async fn generate(&self, request: JsGenerateRequest) -> Result<JsGenerateResponse> {
        let mut cancellation = cancellation_receiver(request.cancellation_id.as_deref())?;
        let req: GenerateRequest = request.try_into()?;
        let response = tokio::select! {
            biased;
            _ = cancelled(&mut cancellation) => return Err(Error::from_reason("Model call cancelled")),
            response = self.provider.generate(req) => response
                .map_err(|e| lm_call_error("Generate failed", e))?,
        };
        Ok(response.into())
    }

    /// Create a Google Gemini explicit context cache.
    #[napi]
    pub async fn create_cache(
        &self,
        model: String,
        contents: Vec<String>,
        system_prompt: Option<String>,
        ttl_seconds: Option<u32>,
    ) -> Result<String> {
        self.provider
            .create_cached_content(&model, system_prompt, contents, ttl_seconds)
            .await
            .map_err(|e| Error::from_reason(format!("Create cache failed: {}", e)))
    }

    /// Delete a Google Gemini explicit context cache by resource name.
    #[napi]
    pub async fn delete_cache(&self, name: String) -> Result<()> {
        self.provider
            .delete_cached_content(&name)
            .await
            .map_err(|e| Error::from_reason(format!("Delete cache failed: {}", e)))
    }

    /// Stream a completion
    #[napi]
    pub async fn stream(
        &self,
        request: JsGenerateRequest,
        callback: ThreadsafeFunction<JsStreamChunk, ErrorStrategy::Fatal>,
    ) -> Result<()> {
        let mut cancellation = cancellation_receiver(request.cancellation_id.as_deref())?;
        let req: GenerateRequest = request.try_into()?;
        let mut stream_handle = tokio::select! {
            biased;
            _ = cancelled(&mut cancellation) => return Err(Error::from_reason("Model call cancelled")),
            stream = self.provider.stream(req) => stream
                .map_err(|e| lm_call_error("Stream failed", e))?,
        };

        loop {
            let next = tokio::select! {
                biased;
                _ = cancelled(&mut cancellation) => return Err(Error::from_reason("Model stream cancelled")),
                next = stream_handle.next() => next,
            };
            let Some(chunk_result) = next else { break };
            match chunk_result {
                Ok(StreamChunk::Delta { content, .. }) => {
                    let js_chunk = JsStreamChunk {
                        chunk_type: "delta".to_string(),
                        content: Some(content),
                        response: None,
                    };
                    let status = callback.call(
                        js_chunk,
                        napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
                    );
                    if status != napi::Status::Ok {
                        return Err(Error::from_reason(format!(
                            "Stream callback failed with status: {status:?}"
                        )));
                    }
                }
                Ok(StreamChunk::Completed(response)) => {
                    let js_chunk = JsStreamChunk {
                        chunk_type: "completed".to_string(),
                        content: None,
                        response: Some(response.into()),
                    };
                    let status = callback.call(
                        js_chunk,
                        napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
                    );
                    if status != napi::Status::Ok {
                        return Err(Error::from_reason(format!(
                            "Stream callback failed with status: {status:?}"
                        )));
                    }
                    break;
                }
                Ok(StreamChunk::ContentBlockStart { .. })
                | Ok(StreamChunk::ContentBlockStop { .. }) => {
                    // Content block markers do not contain response text.
                    continue;
                }
                Err(e) => {
                    return Err(Error::from_reason(format!("Stream failed: {}", e)));
                }
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    // These avoid napi values: dropping one calls into Node, which a plain
    // `cargo test` binary doesn't link.
    use super::*;

    fn file(data: Option<&str>, bytes: Option<Vec<u8>>) -> SdkResult<ContentPart> {
        content_part(
            "file",
            None,
            data.map(str::to_string),
            bytes,
            Some("image/png".to_string()),
            Some("a.png".to_string()),
        )
    }

    #[test]
    fn bytes_and_base64_build_the_same_file_part() {
        let expected = ContentPart::file(
            FilePart::new(FileData::Bytes(b"hi".to_vec()), "image/png").with_filename("a.png"),
        );
        assert_eq!(file(None, Some(b"hi".to_vec())).unwrap(), expected);
        assert_eq!(file(Some("aGk="), None).unwrap(), expected);
        assert_eq!(
            file(Some("data:image/png;base64,aGk="), None).unwrap(),
            expected
        );
    }

    #[test]
    fn unreadable_parts_are_invalid_data() {
        for result in [
            file(Some("not base64!!"), None),
            file(None, None),
            content_part("image", None, None, None, None, None),
        ] {
            let error = result.unwrap_err();
            assert_eq!(
                lm_error_detail(&error).unwrap()["code"],
                "invalid_data_content"
            );
        }
    }

    #[test]
    fn file_errors_keep_their_fields() {
        let detail = lm_error_detail(&SdkError::UnsupportedFunctionality {
            functionality: "audio/wav input".to_string(),
            provider: "Anthropic".to_string(),
            model: Some("claude-sonnet-4-6".to_string()),
            tool_name: None,
        })
        .unwrap();
        assert_eq!(detail["code"], "unsupported_functionality");
        assert_eq!(detail["functionality"], "audio/wav input");
        assert_eq!(detail["provider"], "Anthropic");
        assert_eq!(detail["model"], "claude-sonnet-4-6");
        assert!(detail["toolName"].is_null());

        let detail = lm_error_detail(&SdkError::FileTooLarge {
            limit: agnt5_sdk_core::lm::FileSizeLimit::PerCall,
            limit_bytes: 10,
            size_bytes: 11,
        })
        .unwrap();
        assert_eq!(detail["code"], "file_too_large");
        assert_eq!(detail["limit"], "per-call");
        assert_eq!(detail["limitBytes"], 10);
        assert_eq!(detail["sizeBytes"], 11);
    }

    #[test]
    fn other_errors_keep_their_message() {
        assert!(lm_error_detail(&SdkError::Internal("boom".to_string())).is_none());
    }
}
