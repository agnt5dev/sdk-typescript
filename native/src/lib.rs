use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;

use agnt5_sdk_core::pb::{
    dispatch_component_response, ComponentInfo, ComponentSchema, ComponentType as PbComponentType,
    DispatchComponentRequest, DispatchComponentResponse, RuntimeMessage, ServiceMessage,
    TriggerSpec, WorkerSuspension,
};
use agnt5_sdk_core::worker::{Worker as CoreWorker, WorkerConfig};
use agnt5_sdk_core::{JournalEventMessage, JournalEventQueue, RuntimeLagReporter};

#[cfg(feature = "durable-activation-v1")]
use agnt5_sdk_core::activation_writes::{
    ActivationWriteQueue, ActivationWriteReply, RunWriteScope,
};
#[cfg(feature = "durable-activation-v1")]
use agnt5_sdk_core::client::EngineClient;
#[cfg(feature = "durable-activation-v1")]
use agnt5_sdk_core::error::{ErrorCode as CoreErrorCode, SdkError};
#[cfg(feature = "durable-activation-v1")]
use agnt5_sdk_core::pb::{
    activation_payload, activation_write, ActivationErrorCode as PbActivationErrorCode,
    ActivationEvidence, ActivationExternalOutcomeCertainty, ActivationPayload, ActivationUsage,
    ActivationWrite, ActivationWriteOutcome, BeginActivationOutcome, BeginActivationRequest,
    BeginActivationResponse, ChildActivationLinkage, CompleteActivationRequest,
    FailActivationRequest,
};
#[cfg(feature = "durable-activation-v1")]
use agnt5_sdk_core::runtime_adapter::{activation_decision, ActivationAdapter, ActivationDecision};
#[cfg(feature = "durable-activation-v1")]
use futures_util::FutureExt;

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::Mutex as TokioMutex;

// For logging in Span implementation
extern crate log;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsInvocationResponse {
    invocation_id: String,
    output_json: Option<String>,
    error: Option<String>,
    error_code: Option<String>,
    error_type: Option<String>,
    error_stack: Option<String>,
    event_type: Option<String>,
    metadata: Option<HashMap<String, String>>,
    worker_suspension: Option<JsWorkerSuspension>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsWorkerSuspension {
    activation_id: String,
    attempt: u32,
    fence_token: Vec<u8>,
    timer_key: String,
    ready_at_ms: i64,
    input_digest: Vec<u8>,
    definition_digest: Vec<u8>,
    continuation: Vec<u8>,
    delay_ms: i64,
}

fn component_response(
    worker_id: &str,
    request: &DispatchComponentRequest,
    response_json: &str,
) -> agnt5_sdk_core::error::Result<ServiceMessage> {
    let response: JsInvocationResponse = serde_json::from_str(response_json).map_err(|error| {
        agnt5_sdk_core::error::SdkError::Internal(format!(
            "Invalid TypeScript handler response for invocation {}: {}",
            request.invocation_id, error
        ))
    })?;

    if response.invocation_id != request.invocation_id {
        return Err(agnt5_sdk_core::error::SdkError::Internal(format!(
            "TypeScript handler response invocation {} does not match request {}",
            response.invocation_id, request.invocation_id
        )));
    }

    let success = response
        .error
        .as_deref()
        .map(|error| error.is_empty())
        .unwrap_or(true);
    let event_type = response.event_type.unwrap_or_else(|| {
        if success {
            "run.completed"
        } else {
            "run.failed"
        }
        .to_string()
    });
    let mut metadata = response.metadata.unwrap_or_default();
    if let Some(error_code) = response.error_code {
        metadata.insert("error_code".to_string(), error_code);
    }
    if let Some(error_type) = response.error_type {
        metadata.insert("error_type".to_string(), error_type);
    }
    if let Some(error_stack) = response.error_stack {
        metadata.insert("error_stack".to_string(), error_stack);
    }
    let result = if let Some(suspension) = response.worker_suspension {
        if !success {
            return Err(agnt5_sdk_core::error::SdkError::Internal(
                "TypeScript handler returned a failed worker suspension".to_string(),
            ));
        }
        Some(dispatch_component_response::Result::WorkerSuspension(
            WorkerSuspension {
                activation_id: suspension.activation_id,
                attempt: suspension.attempt,
                fence_token: suspension.fence_token,
                timer_key: suspension.timer_key,
                ready_at_ms: suspension.ready_at_ms,
                input_digest: suspension.input_digest,
                definition_digest: suspension.definition_digest,
                continuation: suspension.continuation,
                delay_ms: suspension.delay_ms,
            },
        ))
    } else {
        success.then(|| {
            dispatch_component_response::Result::OutputData(
                response
                    .output_json
                    .unwrap_or_else(|| "null".to_string())
                    .into_bytes(),
            )
        })
    };

    Ok(ServiceMessage {
        worker_id: worker_id.to_string(),
        metadata: HashMap::new(),
        message_type: Some(
            agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(
                DispatchComponentResponse {
                    invocation_id: request.invocation_id.clone(),
                    success,
                    result,
                    error_message: response.error.unwrap_or_default(),
                    metadata,
                    event_type,
                    content_index: 0,
                    sequence: 0,
                    attempt: request.attempt,
                    source_timestamp_ns: 0,
                    lease_id: request.lease_id.clone(),
                },
            ),
        ),
    })
}

fn is_worker_suspension_message(message: &ServiceMessage) -> bool {
    matches!(
        &message.message_type,
        Some(
            agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(
                DispatchComponentResponse {
                    result: Some(dispatch_component_response::Result::WorkerSuspension(_)),
                    ..
                }
            )
        )
    )
}

fn sdk_core_builtin_scorer_response(
    worker_id: &str,
    request: &DispatchComponentRequest,
) -> Option<ServiceMessage> {
    if request.component_type != PbComponentType::Scorer as i32 {
        return None;
    }

    let result = agnt5_sdk_core::eval::builtin_scorer::execute(
        &request.component_name,
        &request.input_data,
    )?;
    let output_data = serde_json::to_vec(&result).unwrap_or_default();
    let response = DispatchComponentResponse {
        invocation_id: request.invocation_id.clone(),
        success: true,
        result: Some(dispatch_component_response::Result::OutputData(output_data)),
        error_message: String::new(),
        metadata: request.metadata.clone(),
        event_type: "run.completed".to_string(),
        content_index: 0,
        sequence: 0,
        attempt: 0,
        source_timestamp_ns: 0,
        lease_id: request.lease_id.clone(),
    };

    Some(ServiceMessage {
        worker_id: worker_id.to_string(),
        metadata: HashMap::new(),
        message_type: Some(
            agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(response),
        ),
    })
}

// Chat SDK module
mod chat;

// Language model module
mod lm;

// MCP client bindings
mod mcp;

// Memory module (SemanticMemory + GraphMemory)
mod memory;

// Sandbox module (WasmSandbox + RemoteSandbox)
mod sandbox;
mod workflow_state;

/// Worker configuration options
#[napi(object)]
pub struct WorkerOptions {
    /// Service name
    pub service_name: String,
    /// Service version
    pub service_version: Option<String>,
    /// Service type (function, workflow, agent, etc.)
    pub service_type: Option<String>,
    /// Coordinator endpoint URL
    pub coordinator_endpoint: Option<String>,
    /// Legacy engine routing key (falls back to AGNT5_PROJECT_ID). On
    /// worker/runtime paths this currently carries project identity.
    pub tenant_id: Option<String>,
    /// Deployment ID (falls back to AGNT5_DEPLOYMENT_ID env var)
    pub deployment_id: Option<String>,
    /// Max in-flight invocations this worker serves. Sets the local pool size
    /// and the coordinator's per-priority headroom denominator. Falls back to
    /// the AGNT5_MAX_CONCURRENCY env var, then 100.
    pub max_concurrency: Option<u32>,
    /// Immutable deployed artifact SHA-256 used in durable activation identity.
    pub activation_artifact_sha256: Option<String>,
}

/// One lifecycle checkpoint in an acknowledged append batch.
#[napi(object)]
pub struct CheckpointBatchEvent {
    pub run_id: String,
    pub event_type: String,
    pub event_data: String,
    pub sequence_number: i64,
    pub metadata: HashMap<String, String>,
    pub source_timestamp_ns: f64,
}

#[cfg(feature = "durable-activation-v1")]
const NATIVE_ACTIVATION_ERROR_PREFIX: &str = "AGNT5_ACTIVATION_ERROR:";

#[cfg(feature = "durable-activation-v1")]
fn native_activation_error_code(code: CoreErrorCode) -> &'static str {
    match code {
        CoreErrorCode::DurabilityUnavailable => "DURABILITY_UNAVAILABLE",
        CoreErrorCode::NondeterministicReplay => "NON_DETERMINISTIC_REPLAY",
        CoreErrorCode::StaleAuthority => "STALE_AUTHORITY",
        CoreErrorCode::ActivationCancelled => "CANCELLED",
        CoreErrorCode::ActivationContended => "CONTENDED",
        CoreErrorCode::PayloadConflict => "PAYLOAD_CONFLICT",
        CoreErrorCode::IllegalTransition => "ILLEGAL_TRANSITION",
        CoreErrorCode::StateVersionConflict => "STATE_VERSION_CONFLICT",
        CoreErrorCode::RequiredChildUnresolved => "REQUIRED_CHILD_UNRESOLVED",
        CoreErrorCode::InvalidInput
        | CoreErrorCode::InvalidMessage
        | CoreErrorCode::InvalidState => "INVALID_ARGUMENT",
        _ => "UNKNOWN_OUTCOME",
    }
}

#[cfg(feature = "durable-activation-v1")]
fn native_activation_bridge_error(
    code: &str,
    message: impl Into<String>,
    activation_id: &str,
    attempt: u32,
) -> napi::Error {
    let payload = serde_json::json!({
        "code": code,
        "message": message.into(),
        "activationId": activation_id,
        "attempt": attempt,
    });
    napi::Error::new(
        napi::Status::GenericFailure,
        format!("{NATIVE_ACTIVATION_ERROR_PREFIX}{payload}"),
    )
}

#[cfg(feature = "durable-activation-v1")]
fn native_activation_error(error: SdkError) -> napi::Error {
    let code = native_activation_error_code(error.code());
    let (message, activation_id, attempt) = match error {
        SdkError::Activation {
            message,
            activation_id,
            attempt,
            ..
        } => (
            message,
            activation_id.unwrap_or_default(),
            attempt.unwrap_or_default(),
        ),
        other => (other.to_string(), String::new(), 0),
    };
    native_activation_bridge_error(code, message, &activation_id, attempt)
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeBeginActivationRequest {
    pub project_id: String,
    pub run_id: String,
    pub parent_activation_id: String,
    pub kind: i32,
    pub stable_key: String,
    pub input_digest: Buffer,
    pub definition_digest: Buffer,
    pub recovery_policy: i32,
    pub worker_session_id: String,
    pub run_authority: Buffer,
    pub lease_authority: Buffer,
    pub child: Option<NativeChildActivationLinkage>,
    pub display_name: String,
    pub input_data: Option<Buffer>,
    /// Reader-only ancestry; does not participate in activation identity.
    pub display_parent_correlation_id: Option<String>,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeChildActivationLinkage {
    pub child_key: String,
    pub child_run_id: String,
    pub child_session_id: String,
    pub child_definition_digest: Buffer,
    pub join_policy: i32,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeActivationDecision {
    pub kind: String,
    pub activation_id: String,
    pub attempt: u32,
    pub accepted_journal_offset: String,
    pub fence_token: Option<Buffer>,
    pub replay_output: Option<Buffer>,
    pub message: Option<String>,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeCompleteActivationRequest {
    pub project_id: String,
    pub run_id: String,
    pub activation_id: String,
    pub attempt: u32,
    pub fence_token: Buffer,
    pub output: Buffer,
    pub output_digest: Buffer,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost_usd: f64,
    pub latency_ms: i64,
    pub provider: String,
    pub model: String,
    pub cached_tokens: i64,
    pub evidence: Vec<NativeActivationEvidence>,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeActivationEvidence {
    pub evidence_type: String,
    pub payload: Buffer,
    pub sha256: Buffer,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeActivationCompletionReceipt {
    pub activation_id: String,
    pub attempt: u32,
    pub accepted_journal_offset: String,
    pub replayed: bool,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeFailActivationRequest {
    pub project_id: String,
    pub run_id: String,
    pub activation_id: String,
    pub attempt: u32,
    pub fence_token: Buffer,
    pub error_code: String,
    pub error_data: Buffer,
    pub retryable: bool,
    pub external_outcome_certainty: String,
    pub evidence: Vec<NativeActivationEvidence>,
    pub latency_ms: i64,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeActivationFailureReceipt {
    pub activation_id: String,
    pub attempt: u32,
    pub accepted_journal_offset: String,
    pub status: String,
    pub replayed: bool,
}

/// One ordinary step, recorded with one `WriteActivations` write after it ran.
/// With no outcome it records only that the step started (the late begin of a
/// step still running).
#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeActivationWrite {
    pub begin: NativeBeginActivationRequest,
    pub attempt: u32,
    pub started_at_ms: i64,
    pub completed: Option<NativeStepWriteCompletion>,
    pub failed: Option<NativeStepWriteFailure>,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeStepWriteCompletion {
    pub output: Buffer,
    pub output_digest: Buffer,
    pub latency_ms: i64,
}

#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeStepWriteFailure {
    pub error_code: String,
    pub error_data: Buffer,
    pub retryable: bool,
    pub latency_ms: i64,
}

/// What the runtime did with one step write. `outcome` is the wire outcome
/// without its prefix (`WRITTEN`, `REPLAYED`, `DECIDED`, `REFUSED`,
/// `NOT_ATTEMPTED`, `RETRY`), or `UNSUPPORTED` when the runtime doesn't take
/// step writes and nothing was written.
#[cfg(feature = "durable-activation-v1")]
#[napi(object)]
pub struct NativeActivationWriteResult {
    pub outcome: String,
    pub activation_id: String,
    pub attempt: u32,
    pub accepted_journal_offset: String,
    pub status: String,
    pub fence_token: Option<Buffer>,
    /// What `BeginActivation` would answer, for `DECIDED`.
    pub decision: Option<NativeActivationDecision>,
    /// The activation error code, for `REFUSED`.
    pub error_code: Option<String>,
    pub message: Option<String>,
}

/// Component type enum matching protobuf
#[napi(string_enum)]
pub enum ComponentType {
    Function,
    Flow,
    Object,
    Task,
    Workflow,
    Agent,
    Tool,
    Mcp,
    Entity,
    Scorer,
}

/// Component info for registration
#[napi(object)]
pub struct ComponentInfoData {
    pub name: String,
    pub component_type: String,
    pub config: Option<HashMap<String, String>>,
    pub metadata: Option<HashMap<String, String>>,
    pub input_schema: Option<String>,
    pub output_schema: Option<String>,
    pub definition: Option<String>,
    pub triggers: Option<Vec<TriggerSpecData>>,
}

fn parse_json_schema(json: &str) -> Option<ComponentSchema> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    json_value_to_component_schema(&value)
}

fn json_value_to_component_schema(value: &serde_json::Value) -> Option<ComponentSchema> {
    let object = value.as_object()?;
    let mut schema = ComponentSchema {
        r#type: object
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
        description: object
            .get("description")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        format: object
            .get("format")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        ..Default::default()
    };

    if let Some(properties) = object
        .get("properties")
        .and_then(serde_json::Value::as_object)
    {
        for (name, property) in properties {
            if let Some(property_schema) = json_value_to_component_schema(property) {
                schema.properties.insert(name.clone(), property_schema);
            }
        }
    }
    if let Some(required) = object.get("required").and_then(serde_json::Value::as_array) {
        schema.required = required
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::to_string)
            .collect();
    }
    schema.items = object
        .get("items")
        .and_then(json_value_to_component_schema)
        .map(Box::new);
    if let Some(values) = object.get("enum").and_then(serde_json::Value::as_array) {
        schema.enum_values = values
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::to_string)
            .collect();
    }

    Some(schema)
}

/// Trigger declaration attached to a component registration
#[napi(object)]
pub struct TriggerSpecData {
    pub trigger_id: Option<String>,
    pub trigger_type: String,
    pub event_name: Option<String>,
    pub filter_expression: Option<String>,
    pub input_mapping: Option<String>,
    pub batch_window_ms: Option<i64>,
    pub delay_expression: Option<String>,
}

impl From<TriggerSpecData> for TriggerSpec {
    fn from(data: TriggerSpecData) -> Self {
        Self {
            trigger_id: data.trigger_id.unwrap_or_default(),
            trigger_type: data.trigger_type,
            event_name: data.event_name.unwrap_or_default(),
            filter_expression: data.filter_expression.unwrap_or_default(),
            input_mapping: data.input_mapping.unwrap_or_default(),
            batch_window_ms: data.batch_window_ms.unwrap_or_default(),
            delay_expression: data.delay_expression.unwrap_or_default(),
            // Fields the core adds later, such as an agent trigger's routing
            // fields, keep their defaults until this SDK declares them, so a
            // newer core doesn't break the build.
            ..Default::default()
        }
    }
}

impl From<ComponentInfoData> for ComponentInfo {
    fn from(data: ComponentInfoData) -> Self {
        use agnt5_sdk_core::pb::ComponentType as PbComponentType;

        let config = data.config.unwrap_or_default();
        let metadata = data.metadata.unwrap_or_default();
        let triggers = data
            .triggers
            .unwrap_or_default()
            .into_iter()
            .map(Into::into)
            .collect();
        let input_schema = data.input_schema.as_deref().and_then(parse_json_schema);
        let output_schema = data.output_schema.as_deref().and_then(parse_json_schema);

        let max_attempts = config
            .get("max_attempts")
            .and_then(|v| v.parse::<i32>().ok());
        let initial_interval_ms = config
            .get("initial_interval_ms")
            .and_then(|v| v.parse::<i32>().ok());
        let max_interval_ms = config
            .get("max_interval_ms")
            .and_then(|v| v.parse::<i32>().ok());
        let backoff_type = config.get("backoff_type").cloned();
        let backoff_multiplier = config
            .get("backoff_multiplier")
            .and_then(|v| v.parse::<f64>().ok());

        // Parse component type from string (matches proto ComponentType enum)
        let component_type = match data.component_type.to_lowercase().as_str() {
            "function" => PbComponentType::Function as i32,
            "flow" => PbComponentType::Flow as i32,
            "object" => PbComponentType::Object as i32,
            "task" => PbComponentType::Task as i32,
            "workflow" => PbComponentType::Workflow as i32,
            "agent" => PbComponentType::Agent as i32,
            "tool" => PbComponentType::Tool as i32,
            "mcp" => PbComponentType::Mcp as i32,
            "entity" => PbComponentType::Entity as i32,
            "scorer" => PbComponentType::Scorer as i32,
            _ => PbComponentType::Function as i32, // default to function
        };

        ComponentInfo {
            name: data.name,
            component_type,
            input_schema,
            output_schema,
            config,
            metadata,
            definition: data.definition,
            max_attempts,
            initial_interval_ms,
            max_interval_ms,
            backoff_type,
            backoff_multiplier,
            triggers,
        }
    }
}

/// Runtime message data for TypeScript callbacks (simplified)
#[napi(object)]
pub struct RuntimeMessageData {
    /// Invocation ID
    pub invocation_id: String,
    /// Component name to execute
    pub component_name: String,
    /// Component type
    pub component_type: String,
    /// Input data as JSON string
    pub input_json: String,
    /// Request metadata
    pub metadata: HashMap<String, String>,
}

/// Service message response from TypeScript (simplified)
#[napi(object)]
pub struct ServiceMessageData {
    /// Invocation ID (must match request)
    pub invocation_id: String,
    /// Output data as JSON string
    pub output_json: Option<String>,
    /// Error message if execution failed
    pub error: Option<String>,
}

/// Worker for handling function invocations and platform connectivity
#[napi]
pub struct Worker {
    workflow_state: workflow_state::WorkflowStateSink,
    service_name: String,
    config: WorkerConfig,
    core_worker: Arc<TokioMutex<CoreWorker>>,
    /// Fire-and-forget callback to JS handler. The JS side calls resolveResponse() when done.
    message_handler:
        Arc<StdMutex<Option<ThreadsafeFunction<RuntimeMessageData, ErrorStrategy::Fatal>>>>,
    /// Fire-and-forget callback invoked with a run_id when a CancelExecution
    /// arrives, so JS can abort the matching invocation's AbortController.
    cancel_handler: Arc<StdMutex<Option<ThreadsafeFunction<String, ErrorStrategy::Fatal>>>>,
    /// Response channel map: invocation_id → oneshot sender for the response JSON
    response_map: Arc<StdMutex<HashMap<String, tokio::sync::oneshot::Sender<String>>>>,
    /// Journal event queue (Arc-backed, shared with core worker's flush task)
    journal_queue: JournalEventQueue,
    /// Takes the event loop's lag to sdk-core, which grows the worker's slots
    /// past its base only while the loop keeps up.
    lag_reporter: RuntimeLagReporter,
    /// Cloned CoreWorker for emit_checkpoint. CoreWorker is Clone and all internal state
    /// is Arc-backed, so this clone shares the same EE client, journal queue, etc.
    /// Needed because run() holds core_worker's TokioMutex for its entire lifetime,
    /// which would deadlock if emit_checkpoint tried to acquire the same lock.
    emit_worker: Arc<StdMutex<Option<CoreWorker>>>,
    #[cfg(feature = "durable-activation-v1")]
    activation_adapter: Arc<TokioMutex<Option<ActivationAdapter>>>,
    /// The worker's one step write queue, shared by every run so their writes
    /// go out together. Started on the first write.
    #[cfg(feature = "durable-activation-v1")]
    activation_writes: Arc<tokio::sync::OnceCell<ActivationWriteQueue>>,
}

#[cfg(feature = "durable-activation-v1")]
impl Worker {
    async fn flush_activation_boundary(&self, run_id: &str) -> napi::Result<()> {
        let worker = {
            let guard = self.emit_worker.lock().map_err(|error| {
                Error::from_reason(format!("Failed to lock emit_worker: {error}"))
            })?;
            guard
                .clone()
                .ok_or_else(|| Error::from_reason("emit_worker not available"))?
        };
        worker
            .flush_run_events_before_durable_write(run_id)
            .await
            .map_err(native_activation_error)
    }

    async fn connected_activation_adapter(&self) -> napi::Result<ActivationAdapter> {
        let mut adapter = self.activation_adapter.lock().await;
        if adapter.is_none() {
            let endpoint = self.engine_endpoint();
            let client = EngineClient::connect(&endpoint)
                .await
                .map_err(native_activation_error)?;
            *adapter = Some(ActivationAdapter::new(client));
        }
        // The adapter clones the multiplexed connection pool. Only connection
        // initialization is serialized; no run owns this lock during an RPC.
        Ok(adapter
            .as_ref()
            .expect("activation adapter initialized")
            .clone())
    }

    fn engine_endpoint(&self) -> String {
        self.config
            .engine_endpoint
            .clone()
            .unwrap_or_else(|| self.config.coordinator_endpoint.clone())
    }

    /// The shared step write queue, connected on first use. The queue keeps
    /// its own engine client, so its one call in flight never waits on the
    /// classic calls' connection.
    async fn activation_write_queue(&self) -> napi::Result<ActivationWriteQueue> {
        let endpoint = self.engine_endpoint();
        self.activation_writes
            .get_or_try_init(|| async move {
                let client = EngineClient::connect(&endpoint)
                    .await
                    .map_err(native_activation_error)?;
                Ok::<_, napi::Error>(ActivationWriteQueue::new(Arc::new(TokioMutex::new(client))))
            })
            .await
            .cloned()
    }

    /// Runs one activation call and turns a panic inside it into an activation
    /// error carrying the panic's message. napi reported such a panic only as
    /// "Panic in async function", which failed the run with no clue to the
    /// cause (AGNT5-1260). The cached engine connection is dropped as well, so
    /// the next call reconnects instead of reusing a channel the panic may have
    /// left broken.
    async fn guard_activation_panic<T>(
        &self,
        operation: &str,
        run_id: &str,
        call: impl std::future::Future<Output = napi::Result<T>>,
    ) -> napi::Result<T> {
        match catch_panic(call).await {
            Ok(result) => result,
            Err(message) => {
                tracing::error!(
                    operation,
                    run_id,
                    panic = %message,
                    "native activation call panicked; reconnecting the engine client"
                );
                *self.activation_adapter.lock().await = None;
                Err(native_activation_bridge_error(
                    "UNKNOWN_OUTCOME",
                    format!("native {operation} panicked: {message}"),
                    "",
                    0,
                ))
            }
        }
    }
}

#[cfg(feature = "durable-activation-v1")]
#[napi]
impl Worker {
    /// Begin one journal-authoritative durable activation.
    #[napi]
    pub async fn begin_activation(
        &self,
        request: NativeBeginActivationRequest,
    ) -> Result<NativeActivationDecision> {
        let run_id = request.run_id.clone();
        self.guard_activation_panic(
            "begin_activation",
            &run_id,
            self.begin_activation_unguarded(request),
        )
        .await
    }

    /// Commit one accepted durable activation completion.
    #[napi]
    pub async fn complete_activation(
        &self,
        request: NativeCompleteActivationRequest,
    ) -> Result<NativeActivationCompletionReceipt> {
        let run_id = request.run_id.clone();
        self.guard_activation_panic(
            "complete_activation",
            &run_id,
            self.complete_activation_unguarded(request),
        )
        .await
    }

    /// Commit one fenced durable activation failure.
    #[napi]
    pub async fn fail_activation(
        &self,
        request: NativeFailActivationRequest,
    ) -> Result<NativeActivationFailureReceipt> {
        let run_id = request.run_id.clone();
        self.guard_activation_panic(
            "fail_activation",
            &run_id,
            self.fail_activation_unguarded(request),
        )
        .await
    }

    /// Record one ordinary step with a `WriteActivations` write, through the
    /// worker's shared queue. The queue resends a write the runtime asks to
    /// retry, so the answer is `WRITTEN`, `REPLAYED`, `DECIDED`, `REFUSED` or
    /// `UNSUPPORTED`.
    #[napi]
    pub async fn write_activation(
        &self,
        write: NativeActivationWrite,
    ) -> Result<NativeActivationWriteResult> {
        let run_id = write.begin.run_id.clone();
        self.guard_activation_panic(
            "write_activation",
            &run_id,
            self.write_activation_unguarded(write),
        )
        .await
    }

    /// Whether the runtime said it doesn't take step writes. A step that would
    /// use one then begins with the classic call instead of running first.
    #[napi]
    pub fn activation_writes_unsupported(&self) -> bool {
        self.activation_writes
            .get()
            .is_some_and(ActivationWriteQueue::is_unsupported)
    }
}

/// Awaits `call`, returning the message of any panic raised while polling it.
#[cfg(feature = "durable-activation-v1")]
async fn catch_panic<T>(
    call: impl std::future::Future<Output = T>,
) -> std::result::Result<T, String> {
    std::panic::AssertUnwindSafe(call)
        .catch_unwind()
        .await
        .map_err(|payload| panic_message(payload.as_ref()))
}

/// The message a panic was raised with. `panic!("literal")` carries a
/// `&'static str`; formatted panics, `unwrap` and `expect` carry a `String`.
fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(message) = payload.downcast_ref::<&'static str>() {
        (*message).to_string()
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message.clone()
    } else {
        "panic with a non-string payload".to_string()
    }
}

#[cfg(feature = "durable-activation-v1")]
fn native_activation_evidence(entries: Vec<NativeActivationEvidence>) -> Vec<ActivationEvidence> {
    entries
        .into_iter()
        .map(|entry| ActivationEvidence {
            evidence_type: entry.evidence_type,
            payload: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(
                    entry.payload.to_vec(),
                )),
            }),
            sha256: entry.sha256.to_vec(),
        })
        .collect()
}

#[cfg(feature = "durable-activation-v1")]
fn native_activation_decision(
    decision: ActivationDecision,
) -> napi::Result<NativeActivationDecision> {
    match decision {
        ActivationDecision::Execute(receipt) => Ok(NativeActivationDecision {
            kind: "EXECUTE".to_string(),
            activation_id: receipt.activation_id,
            attempt: receipt.attempt,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            fence_token: Some(receipt.fence_token.into()),
            replay_output: None,
            message: None,
        }),
        ActivationDecision::Replay(receipt) => {
            let replay_output = match receipt.result.value {
                Some(activation_payload::Value::InlineData(value)) => value,
                Some(activation_payload::Value::Reference(_)) => {
                    return Err(native_activation_bridge_error(
                        "REFERENCE_REQUIRED",
                        "TypeScript activation replay does not yet support referenced payloads",
                        &receipt.activation_id,
                        receipt.attempt,
                    ));
                }
                None => {
                    return Err(native_activation_bridge_error(
                        "UNKNOWN_OUTCOME",
                        "activation replay receipt has no canonical payload",
                        &receipt.activation_id,
                        receipt.attempt,
                    ));
                }
            };
            Ok(NativeActivationDecision {
                kind: "REPLAY".to_string(),
                activation_id: receipt.activation_id,
                attempt: receipt.attempt,
                accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
                fence_token: None,
                replay_output: Some(replay_output.into()),
                message: None,
            })
        }
        ActivationDecision::Wait {
            activation_id,
            receipt,
        } => Ok(NativeActivationDecision {
            kind: "WAIT".to_string(),
            activation_id,
            attempt: receipt.attempt,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: Some("activation attempt is owned by another worker session".to_string()),
        }),
        ActivationDecision::Conflict {
            activation_id,
            receipt,
        } => Ok(NativeActivationDecision {
            kind: "CONFLICT".to_string(),
            activation_id,
            attempt: 0,
            accepted_journal_offset: "0".to_string(),
            fence_token: None,
            replay_output: None,
            message: Some(receipt.message),
        }),
        ActivationDecision::Cancelled {
            activation_id,
            attempt,
            accepted_journal_offset,
        } => Ok(NativeActivationDecision {
            kind: "CANCELLED".to_string(),
            activation_id,
            attempt,
            accepted_journal_offset: accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: Some("activation is cancelled".to_string()),
        }),
        ActivationDecision::UnknownOutcome {
            activation_id,
            receipt,
        } => Ok(NativeActivationDecision {
            kind: "UNKNOWN_OUTCOME".to_string(),
            activation_id,
            attempt: 0,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: Some(receipt.error_code),
        }),
        // A decision this binding doesn't handle yet, such as the tool
        // policy's APPROVAL_REQUIRED and DENIED in newer sdk-core releases.
        // This worker never advertises tool_policy_v1, so the runtime doesn't
        // send them; refuse one rather than run a call the runtime held.
        #[allow(unreachable_patterns)]
        _ => Err(native_activation_bridge_error(
            "UNSUPPORTED_DECISION",
            "the runtime returned an activation decision this TypeScript SDK doesn't support",
            "",
            0,
        )),
    }
}

#[cfg(feature = "durable-activation-v1")]
fn native_begin_request(request: NativeBeginActivationRequest) -> BeginActivationRequest {
    BeginActivationRequest {
        project_id: request.project_id,
        run_id: request.run_id,
        parent_activation_id: request.parent_activation_id,
        kind: request.kind,
        stable_key: request.stable_key,
        input_digest: request.input_digest.to_vec(),
        definition_digest: request.definition_digest.to_vec(),
        recovery_policy: request.recovery_policy,
        worker_session_id: request.worker_session_id,
        run_authority: request.run_authority.to_vec(),
        lease_authority: request.lease_authority.to_vec(),
        child: request.child.map(|child| ChildActivationLinkage {
            child_key: child.child_key,
            child_run_id: child.child_run_id,
            child_session_id: child.child_session_id,
            child_definition_digest: child.child_definition_digest.to_vec(),
            join_policy: child.join_policy,
        }),
        display_name: request.display_name,
        input_data: request
            .input_data
            .map(|data| data.to_vec())
            .unwrap_or_default(),
        display_parent_correlation_id: request.display_parent_correlation_id.unwrap_or_default(),
        // Fields newer sdk-core releases add, such as the tool policy's
        // requires_confirmation, keep their defaults.
        ..Default::default()
    }
}

/// The step write `ActivationWrite` for one native write. Only the outcome's
/// payload, digest, error and latency matter: the runtime takes the identity
/// and fence fields from the begin and the enclosing run.
#[cfg(feature = "durable-activation-v1")]
fn native_activation_write(write: NativeActivationWrite) -> napi::Result<ActivationWrite> {
    let outcome = match (write.completed, write.failed) {
        (Some(_), Some(_)) => {
            return Err(native_activation_bridge_error(
                "INVALID_ARGUMENT",
                "a step write carries at most one outcome",
                "",
                write.attempt,
            ))
        }
        (Some(completed), None) => Some(activation_write::Outcome::Completed(
            CompleteActivationRequest {
                output: Some(ActivationPayload {
                    value: Some(activation_payload::Value::InlineData(
                        completed.output.to_vec(),
                    )),
                }),
                output_digest: completed.output_digest.to_vec(),
                usage: Some(ActivationUsage {
                    latency_ms: completed.latency_ms,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )),
        (None, Some(failed)) => Some(activation_write::Outcome::Failed(FailActivationRequest {
            error_code: failed.error_code,
            error_data: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(
                    failed.error_data.to_vec(),
                )),
            }),
            retryable: failed.retryable,
            external_outcome_certainty: ActivationExternalOutcomeCertainty::Unknown as i32,
            latency_ms: failed.latency_ms,
            ..Default::default()
        })),
        (None, None) => None,
    };
    Ok(ActivationWrite {
        begin: Some(native_begin_request(write.begin)),
        attempt: write.attempt,
        started_at_ms: write.started_at_ms,
        outcome,
    })
}

#[cfg(feature = "durable-activation-v1")]
fn native_write_outcome(outcome: i32) -> &'static str {
    match ActivationWriteOutcome::try_from(outcome) {
        Ok(ActivationWriteOutcome::Written) => "WRITTEN",
        Ok(ActivationWriteOutcome::Replayed) => "REPLAYED",
        Ok(ActivationWriteOutcome::Decided) => "DECIDED",
        Ok(ActivationWriteOutcome::Refused) => "REFUSED",
        Ok(ActivationWriteOutcome::NotAttempted) => "NOT_ATTEMPTED",
        Ok(ActivationWriteOutcome::Retry) => "RETRY",
        Ok(ActivationWriteOutcome::Unsupported) => "UNSUPPORTED",
        Ok(ActivationWriteOutcome::Unspecified) | Err(_) => "UNSPECIFIED",
    }
}

/// The TypeScript activation error code for a refused write, as the classic
/// calls map the same detail.
#[cfg(feature = "durable-activation-v1")]
fn native_write_error_code(code: i32) -> &'static str {
    match PbActivationErrorCode::try_from(code) {
        Ok(PbActivationErrorCode::NondeterministicReplay) => "NON_DETERMINISTIC_REPLAY",
        Ok(PbActivationErrorCode::StaleAuthority) => "STALE_AUTHORITY",
        Ok(PbActivationErrorCode::PayloadConflict) => "PAYLOAD_CONFLICT",
        Ok(PbActivationErrorCode::IllegalTransition) => "ILLEGAL_TRANSITION",
        Ok(PbActivationErrorCode::InvalidArgument)
        | Ok(PbActivationErrorCode::InlinePayloadTooLarge) => "INVALID_ARGUMENT",
        Ok(PbActivationErrorCode::ReferenceRequired) => "REFERENCE_REQUIRED",
        Ok(PbActivationErrorCode::StateVersionConflict) => "STATE_VERSION_CONFLICT",
        Ok(PbActivationErrorCode::RequiredChildUnresolved) => "REQUIRED_CHILD_UNRESOLVED",
        _ => "UNKNOWN_OUTCOME",
    }
}

/// What a begin would answer, carried by a `DECIDED` write. A decided
/// EXECUTE carries no fence, because nothing was recorded for the attempt the
/// worker ran: the worker begins the step with the classic call.
#[cfg(feature = "durable-activation-v1")]
fn native_written_decision(
    response: BeginActivationResponse,
) -> napi::Result<NativeActivationDecision> {
    if response.outcome == BeginActivationOutcome::Execute as i32 {
        return Ok(NativeActivationDecision {
            kind: "EXECUTE".to_string(),
            activation_id: response.activation_id,
            attempt: response.attempt,
            accepted_journal_offset: response.accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: None,
        });
    }
    native_activation_decision(activation_decision(response).map_err(native_activation_error)?)
}

#[cfg(feature = "durable-activation-v1")]
fn native_activation_write_result(
    reply: ActivationWriteReply,
) -> napi::Result<NativeActivationWriteResult> {
    let result = match reply {
        ActivationWriteReply::Unsupported(message) => {
            return Ok(NativeActivationWriteResult {
                outcome: "UNSUPPORTED".to_string(),
                activation_id: String::new(),
                attempt: 0,
                accepted_journal_offset: "0".to_string(),
                status: "UNSPECIFIED".to_string(),
                fence_token: None,
                decision: None,
                error_code: None,
                message: Some(message),
            })
        }
        ActivationWriteReply::Result(result) => *result,
    };
    let outcome = native_write_outcome(result.outcome);
    let status = agnt5_sdk_core::pb::ActivationStatus::try_from(result.status)
        .map(native_activation_status)
        .unwrap_or("UNSPECIFIED");
    let decision = match result.decision {
        Some(decision) if outcome == "DECIDED" => Some(native_written_decision(decision)?),
        _ => None,
    };
    let error_code = result
        .error
        .as_ref()
        .map(|error| native_write_error_code(error.code).to_string());
    let message = result
        .error
        .map(|error| error.message)
        .filter(|message| !message.is_empty())
        .or_else(|| Some(result.message).filter(|message| !message.is_empty()));
    Ok(NativeActivationWriteResult {
        outcome: outcome.to_string(),
        activation_id: result.activation_id,
        attempt: result.attempt,
        accepted_journal_offset: result.accepted_journal_offset.to_string(),
        status: status.to_string(),
        fence_token: Some(result.fence_token)
            .filter(|token| !token.is_empty())
            .map(Into::into),
        decision,
        error_code,
        message,
    })
}

#[cfg(feature = "durable-activation-v1")]
fn native_activation_status(status: agnt5_sdk_core::pb::ActivationStatus) -> &'static str {
    match status {
        agnt5_sdk_core::pb::ActivationStatus::Active => "ACTIVE",
        agnt5_sdk_core::pb::ActivationStatus::RetryReady => "RETRY_READY",
        agnt5_sdk_core::pb::ActivationStatus::Completed => "COMPLETED",
        agnt5_sdk_core::pb::ActivationStatus::Failed => "FAILED",
        agnt5_sdk_core::pb::ActivationStatus::Suspended => "SUSPENDED",
        agnt5_sdk_core::pb::ActivationStatus::Cancelled => "CANCELLED",
        agnt5_sdk_core::pb::ActivationStatus::UnknownOutcome => "UNKNOWN_OUTCOME",
        agnt5_sdk_core::pb::ActivationStatus::Unspecified => "UNSPECIFIED",
    }
}

#[cfg(feature = "durable-activation-v1")]
impl Worker {
    async fn begin_activation_unguarded(
        &self,
        request: NativeBeginActivationRequest,
    ) -> Result<NativeActivationDecision> {
        self.flush_activation_boundary(&request.run_id).await?;
        let request = native_begin_request(request);
        let mut adapter = self.connected_activation_adapter().await?;
        let decision = adapter
            .begin(request)
            .await
            .map_err(native_activation_error)?;
        native_activation_decision(decision)
    }

    async fn write_activation_unguarded(
        &self,
        write: NativeActivationWrite,
    ) -> Result<NativeActivationWriteResult> {
        // Lifecycle events the run emitted go first, as before every other
        // durable write for the run.
        self.flush_activation_boundary(&write.begin.run_id).await?;
        let write = native_activation_write(write)?;
        let begin = write.begin.as_ref().expect("step write carries its begin");
        let scope = RunWriteScope {
            worker_session_id: begin.worker_session_id.clone(),
            project_id: begin.project_id.clone(),
            run_id: begin.run_id.clone(),
            run_authority: begin.run_authority.clone(),
            lease_authority: begin.lease_authority.clone(),
        };
        let queue = self.activation_write_queue().await?;
        let reply = queue
            .submit(scope, write)
            .await
            .map_err(native_activation_error)?;
        native_activation_write_result(reply)
    }

    async fn complete_activation_unguarded(
        &self,
        request: NativeCompleteActivationRequest,
    ) -> Result<NativeActivationCompletionReceipt> {
        self.flush_activation_boundary(&request.run_id).await?;
        let request = CompleteActivationRequest {
            project_id: request.project_id,
            run_id: request.run_id,
            activation_id: request.activation_id,
            attempt: request.attempt,
            fence_token: request.fence_token.to_vec(),
            output: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(
                    request.output.to_vec(),
                )),
            }),
            output_digest: request.output_digest.to_vec(),
            state_mutations: Vec::new(),
            outbox_intents: Vec::new(),
            usage: Some(ActivationUsage {
                tokens_in: request.tokens_in,
                tokens_out: request.tokens_out,
                cost_usd: request.cost_usd,
                latency_ms: request.latency_ms,
                provider: request.provider,
                model: request.model,
                cached_tokens: request.cached_tokens,
            }),
            evidence: native_activation_evidence(request.evidence),
        };
        let mut adapter = self.connected_activation_adapter().await?;
        let receipt = adapter
            .complete(request)
            .await
            .map_err(native_activation_error)?;
        Ok(NativeActivationCompletionReceipt {
            activation_id: receipt.activation_id,
            attempt: receipt.attempt,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            replayed: receipt.replayed,
        })
    }

    async fn fail_activation_unguarded(
        &self,
        request: NativeFailActivationRequest,
    ) -> Result<NativeActivationFailureReceipt> {
        self.flush_activation_boundary(&request.run_id).await?;
        if request.external_outcome_certainty != "UNKNOWN" {
            return Err(native_activation_bridge_error(
                "INVALID_ARGUMENT",
                "TypeScript V1 failure bridge currently requires UNKNOWN external outcome certainty",
                &request.activation_id,
                request.attempt,
            ));
        }
        let request = FailActivationRequest {
            project_id: request.project_id,
            run_id: request.run_id,
            activation_id: request.activation_id,
            attempt: request.attempt,
            fence_token: request.fence_token.to_vec(),
            error_code: request.error_code,
            error_data: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(
                    request.error_data.to_vec(),
                )),
            }),
            retryable: request.retryable,
            external_outcome_certainty: ActivationExternalOutcomeCertainty::Unknown as i32,
            evidence: native_activation_evidence(request.evidence),
            latency_ms: request.latency_ms,
            // This bridge reports no provider usage with a failure yet.
            usage: None,
        };
        let mut adapter = self.connected_activation_adapter().await?;
        let receipt = adapter
            .fail(request)
            .await
            .map_err(native_activation_error)?;
        Ok(NativeActivationFailureReceipt {
            activation_id: receipt.activation_id,
            attempt: receipt.attempt,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            status: native_activation_status(receipt.status).to_string(),
            replayed: receipt.replayed,
        })
    }
}

#[napi]
impl Worker {
    /// Create a new worker instance
    #[napi(constructor)]
    pub fn new(options: WorkerOptions) -> Result<Self> {
        // Build worker config from options
        let mut config = WorkerConfig::new(
            options.service_name.clone(),
            options
                .service_version
                .unwrap_or_else(|| "0.1.0".to_string()),
            options
                .service_type
                .unwrap_or_else(|| "function".to_string()),
        );

        // Override coordinator endpoint if provided
        if let Some(endpoint) = options.coordinator_endpoint {
            config.coordinator_endpoint = endpoint;
        }

        // A value from JS is a hard cap. Left unset, the core reads
        // AGNT5_MAX_CONCURRENCY as the base it may grow past.
        if let Some(c) = options.max_concurrency {
            config.max_concurrency = Some(c);
        }

        // The worker leaves runtime-recorded step results out of a pause and
        // replays them from the runtime on resume, so it may claim
        // resume_state_by_reference_v1. The runtime offers it only behind its
        // own flag, and without the offer a pause carries every result.
        config.resume_state_by_reference_v1 = true;

        // Build service metadata for checkpoint emission. `tenant_id` (the
        // metadata key) is reserved for the customer sub-tenant carried per
        // request; static worker metadata only stamps `project_id`.
        let mut metadata = HashMap::new();
        let project_id = options
            .tenant_id
            .clone()
            .or_else(|| std::env::var("AGNT5_PROJECT_ID").ok());
        if let Some(pid) = project_id {
            metadata.insert("project_id".to_string(), pid);
        }
        if let Some(ref did) = options.deployment_id {
            metadata.insert("deployment_id".to_string(), did.clone());
        } else if let Ok(did) = std::env::var("AGNT5_DEPLOYMENT_ID") {
            metadata.insert("deployment_id".to_string(), did);
        }
        if let Some(artifact_sha256) = options.activation_artifact_sha256 {
            metadata.insert("activation_artifact_sha256".to_string(), artifact_sha256);
        }

        // Create core worker with empty components initially
        let core_worker = CoreWorker::new(config.clone(), vec![], metadata);

        // Clone the journal queue (Arc-backed) for direct access from NAPI methods.
        // The core worker's run() will spawn a flush task that drains this same queue.
        let journal_queue = core_worker.journal_queue();
        let lag_reporter = core_worker.runtime_lag_reporter();

        // Clone the core worker for emit_checkpoint (Arc-backed, shares all internal state)
        let emit_worker = core_worker.clone();

        Ok(Worker {
            workflow_state: workflow_state::WorkflowStateSink::default(),
            service_name: options.service_name,
            config,
            core_worker: Arc::new(TokioMutex::new(core_worker)),
            message_handler: Arc::new(StdMutex::new(None)),
            cancel_handler: Arc::new(StdMutex::new(None)),
            response_map: Arc::new(StdMutex::new(HashMap::new())),
            journal_queue,
            lag_reporter,
            emit_worker: Arc::new(StdMutex::new(Some(emit_worker))),
            #[cfg(feature = "durable-activation-v1")]
            activation_adapter: Arc::new(TokioMutex::new(None)),
            #[cfg(feature = "durable-activation-v1")]
            activation_writes: Arc::new(tokio::sync::OnceCell::new()),
        })
    }

    /// Report how late the event loop ran a timer it had scheduled, in
    /// milliseconds. sdk-core adds slots above the worker's base limit only
    /// while this stays low.
    #[napi]
    pub fn report_runtime_lag(&self, lag_ms: f64) {
        self.lag_reporter.report(lag_duration(lag_ms));
    }

    /// Get service name
    #[napi(getter)]
    pub fn service_name(&self) -> String {
        self.service_name.clone()
    }

    /// Get worker ID
    #[napi(getter)]
    pub fn worker_id(&self) -> String {
        self.config.worker_id.clone()
    }

    /// Get coordinator endpoint
    #[napi(getter)]
    pub fn coordinator_endpoint(&self) -> String {
        self.config.coordinator_endpoint.clone()
    }

    /// Get the legacy engine routing key from environment. On worker/runtime
    /// paths this currently carries project identity (read from
    /// `AGNT5_PROJECT_ID`).
    #[napi(getter)]
    pub fn tenant_id(&self) -> String {
        std::env::var("AGNT5_PROJECT_ID").unwrap_or_default()
    }

    /// Get deployment ID from environment (no longer on WorkerConfig)
    #[napi(getter)]
    pub fn deployment_id(&self) -> String {
        std::env::var("AGNT5_DEPLOYMENT_ID").unwrap_or_default()
    }

    /// Set the message handler callback.
    /// The JS callback should NOT return a value. Instead, call resolveResponse()
    /// with the invocation ID and JSON response when async processing completes.
    #[napi]
    pub fn set_message_handler(
        &self,
        #[napi(ts_arg_type = "(message: RuntimeMessageData) => void")] callback: JsFunction,
    ) -> Result<()> {
        let tsfn: ThreadsafeFunction<RuntimeMessageData, ErrorStrategy::Fatal> =
            callback.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;

        let mut handler = self
            .message_handler
            .lock()
            .map_err(|e| Error::from_reason(format!("Failed to lock message handler: {}", e)))?;
        *handler = Some(tsfn);

        Ok(())
    }

    /// Set the cancel handler callback. Invoked with a run_id (string) when a
    /// CancelExecution arrives so JS can abort the matching invocation.
    #[napi]
    pub fn set_cancel_handler(
        &self,
        #[napi(ts_arg_type = "(runId: string) => void")] callback: JsFunction,
    ) -> Result<()> {
        let tsfn: ThreadsafeFunction<String, ErrorStrategy::Fatal> =
            callback.create_threadsafe_function(0, |ctx| Ok(vec![ctx.value]))?;

        let mut handler = self
            .cancel_handler
            .lock()
            .map_err(|e| Error::from_reason(format!("Failed to lock cancel handler: {}", e)))?;
        *handler = Some(tsfn);

        Ok(())
    }

    /// Called by JS handler when async processing completes.
    /// Sends the response JSON back through the oneshot channel to the waiting Rust handler.
    #[napi]
    pub fn resolve_response(&self, invocation_id: String, response_json: String) -> Result<()> {
        let sender = {
            let mut map = self
                .response_map
                .lock()
                .map_err(|e| Error::from_reason(format!("Failed to lock response map: {}", e)))?;
            map.remove(&invocation_id)
        };
        if let Some(sender) = sender {
            let _ = sender.send(response_json);
        }
        Ok(())
    }

    /// Signal that a claimed pull job has entered the JavaScript runtime.
    /// The core uses this edge to gate slot ramp-up and to split claimed
    /// scheduler backlog from actively executing handlers.
    #[napi]
    pub fn mark_execution_started(&self, run_id: String) -> Result<()> {
        let worker = {
            let guard = self
                .emit_worker
                .lock()
                .map_err(|e| Error::from_reason(format!("Failed to lock emit_worker: {}", e)))?;
            guard
                .clone()
                .ok_or_else(|| Error::from_reason("emit_worker not available"))?
        };
        worker.mark_execution_started(&run_id);
        Ok(())
    }

    /// Queue an event for batched delivery. SSE-only events are streamed;
    /// lifecycle events are durably appended by the background flush task.
    #[napi]
    pub fn queue_event(
        &self,
        run_id: String,
        event_type: String,
        event_data: String,
        content_index: i32,
        sequence: i64,
        metadata: HashMap<String, String>,
        source_timestamp_ns: f64,
        correlation_id: String,
        parent_correlation_id: String,
    ) -> Result<()> {
        let is_sse_only = JournalEventMessage::is_sse_only_event_type(&event_type);
        let event = JournalEventMessage {
            run_id,
            event_type,
            data: event_data.into_bytes(),
            correlation_id,
            parent_correlation_id,
            tenant_id: Some(std::env::var("AGNT5_PROJECT_ID").unwrap_or_default()),
            source_timestamp_ns: source_timestamp_ns as i64,
            metadata,
            queued_at: std::time::Instant::now(),
            is_streaming: true,
            is_sse_only,
            content_index,
            sequence,
        };
        self.journal_queue
            .push(event)
            .map_err(|e| Error::from_reason(format!("Failed to queue event: {}", e)))?;
        Ok(())
    }

    /// Emit a checkpoint event (run.started, function.completed, etc.) via direct gRPC
    /// to the Execution Engine. Blocks until acknowledged or timeout.
    ///
    /// Uses emit_worker (a Clone of CoreWorker) to avoid deadlocking with run(),
    /// which holds core_worker's TokioMutex for its entire lifetime.
    #[napi]
    pub async fn emit_checkpoint(
        &self,
        run_id: String,
        event_type: String,
        event_data: String,
        sequence_number: i64,
        metadata: HashMap<String, String>,
        source_timestamp_ns: f64,
        timeout_ms: Option<f64>,
    ) -> Result<()> {
        let worker = {
            let guard = self
                .emit_worker
                .lock()
                .map_err(|e| Error::from_reason(format!("Failed to lock emit_worker: {}", e)))?;
            guard
                .clone()
                .ok_or_else(|| Error::from_reason("emit_worker not available"))?
        };
        worker
            .emit_checkpoint_sync(
                run_id,
                event_type,
                event_data.into_bytes(),
                sequence_number,
                metadata,
                source_timestamp_ns as i64,
                timeout_ms.unwrap_or(5000.0) as u64,
            )
            .await
            .map_err(|e| Error::from_reason(format!("Checkpoint emission failed: {}", e)))?;
        Ok(())
    }

    /// Emit consecutive lifecycle checkpoints in one acknowledged AppendBatch.
    /// The core flushes earlier queued frames for these runs before the batch.
    #[napi]
    pub async fn emit_checkpoint_batch(&self, events: Vec<CheckpointBatchEvent>) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        let worker = {
            let guard = self
                .emit_worker
                .lock()
                .map_err(|e| Error::from_reason(format!("Failed to lock emit_worker: {}", e)))?;
            guard
                .clone()
                .ok_or_else(|| Error::from_reason("emit_worker not available"))?
        };
        let events = events
            .into_iter()
            .map(|event| {
                (
                    event.run_id,
                    event.event_type,
                    event.event_data.into_bytes(),
                    event.sequence_number,
                    event.metadata,
                    event.source_timestamp_ns as i64,
                )
            })
            .collect();
        worker
            .emit_checkpoint_batch(events)
            .await
            .map_err(|e| Error::from_reason(format!("Checkpoint batch emission failed: {}", e)))
    }

    /// Set components for registration
    #[napi]
    pub async fn set_components(&self, components: Vec<ComponentInfoData>) -> Result<()> {
        let component_infos: Vec<ComponentInfo> =
            components.into_iter().map(|c| c.into()).collect();

        // Update core worker's components
        let mut worker = self.core_worker.lock().await;
        worker.set_components(component_infos);

        Ok(())
    }

    /// Run the worker and connect to platform
    #[napi]
    pub async fn run(&self) -> Result<()> {
        // Verify message handler is set
        let handler = self
            .message_handler
            .lock()
            .map_err(|e| Error::from_reason(format!("Failed to lock message handler: {}", e)))?
            .clone()
            .ok_or_else(|| {
                Error::from_reason("Message handler not set. Call set_message_handler() first.")
            })?;

        // Shared response map for the handler closure
        let response_map = self.response_map.clone();
        let worker_id = self.config.worker_id.clone();

        // Create message handler that calls TypeScript callback
        let message_handler =
            move |runtime_msg: RuntimeMessage, _tx: flume::Sender<ServiceMessage>| {
                let handler_clone = handler.clone();
                let response_map = response_map.clone();
                let worker_id = worker_id.clone();

                async move {
                    use agnt5_sdk_core::pb::runtime_message;

                    // Extract DispatchComponentRequest from RuntimeMessage.
                    // Other message types (health checks, checkpoint acks, etc.) are
                    // handled internally by the core worker — skip them here.
                    let dispatch_request = match runtime_msg.message_data {
                        Some(runtime_message::MessageData::DispatchComponent(req)) => req,
                        _ => {
                            return Ok(None);
                        }
                    };

                    if let Some(response) =
                        sdk_core_builtin_scorer_response(&worker_id, &dispatch_request)
                    {
                        return Ok(Some(response));
                    }

                    // Convert component type i32 to string (matches proto ComponentType enum values)
                    let component_type_str = match dispatch_request.component_type {
                        1 => "function",
                        2 => "flow",
                        3 => "object",
                        4 => "task",
                        5 => "workflow",
                        6 => "agent",
                        7 => "tool",
                        8 => "mcp",
                        9 => "entity",
                        10 => "scorer",
                        _ => "unknown",
                    }
                    .to_string();

                    // Convert input_data bytes to JSON string
                    let input_json = String::from_utf8(dispatch_request.input_data.clone())
                        .unwrap_or_else(|_| "{}".to_string());

                    let invocation_id = dispatch_request.invocation_id.clone();

                    // Create simplified RuntimeMessageData for TypeScript
                    let runtime_msg_data = RuntimeMessageData {
                        invocation_id: invocation_id.clone(),
                        component_name: dispatch_request.component_name.clone(),
                        component_type: component_type_str,
                        input_json,
                        metadata: dispatch_request.metadata.clone(),
                    };

                    // Set up response channel BEFORE firing the JS callback.
                    // JS handler calls resolveResponse(invocationId, json) when done.
                    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
                    {
                        let mut map = response_map.lock().map_err(|e| {
                            agnt5_sdk_core::error::SdkError::Internal(format!(
                                "Failed to lock response map: {}",
                                e
                            ))
                        })?;
                        map.insert(invocation_id.clone(), tx);
                    }

                    // Fire-and-forget: send message to JS thread, don't wait for return value.
                    // napi-rs ThreadsafeFunction can't properly handle async (Promise) returns,
                    // so we use a separate channel (resolveResponse) for the result.
                    handler_clone.call(runtime_msg_data, ThreadsafeFunctionCallMode::NonBlocking);

                    // Wait for JS handler to call resolveResponse() (with 5 min timeout).
                    let response_json =
                        tokio::time::timeout(std::time::Duration::from_secs(300), rx)
                            .await
                            .map_err(|_| {
                                agnt5_sdk_core::error::SdkError::Internal(format!(
                                    "Handler response timeout for invocation {}",
                                    invocation_id
                                ))
                            })?
                            .map_err(|_| {
                                agnt5_sdk_core::error::SdkError::Internal(format!(
                                    "Response channel dropped for invocation {}",
                                    invocation_id
                                ))
                            })?;

                    let response =
                        component_response(&worker_id, &dispatch_request, &response_json)?;
                    let is_suspension = is_worker_suspension_message(&response);

                    // Push terminals retain the legacy journal path, but a
                    // typed suspension must cross WorkerStream so the runtime
                    // can atomically pause and release its execution lease.
                    let is_pull = dispatch_request
                        .metadata
                        .get("dispatch_mode")
                        .map(String::as_str)
                        == Some("pull");
                    if is_pull || is_suspension {
                        Ok(Some(response))
                    } else {
                        Ok(None)
                    }
                }
            };

        // Run the core worker
        // Lock the worker for the duration of run()
        let worker = self.core_worker.lock().await;

        // Register the cooperative cancel hook: forward run_id to the JS cancel
        // handler (which aborts the matching invocation's AbortController).
        if let Some(cancel_tsfn) = self.cancel_handler.lock().ok().and_then(|g| g.clone()) {
            worker.set_cancel_hook(move |run_id: String| {
                cancel_tsfn.call(run_id, ThreadsafeFunctionCallMode::NonBlocking);
            });
        }

        worker
            .run(message_handler)
            .await
            .map_err(|e| Error::from_reason(format!("Worker run failed: {}", e)))?;

        Ok(())
    }
}

/// Initialize the SDK with logging and telemetry.
///
/// Only `init_telemetry` is called — it installs the global tracing subscriber
/// (OTLP exporters + a filtered, clean console fmt layer). We deliberately do
/// NOT call `init_logging` as well: that installs a *second* subscriber with a
/// raw `info`-level stdout layer and races `init_telemetry` for
/// `set_global_default`, which (a) leaks internal Rust/OTEL infra logs
/// (`MeterProvider.GlobalSet`, `LoggerProvider.Drop`, journal queue, …) to
/// stdout and (b) makes the second init fail with "a global default trace
/// dispatcher has already been set". The Python SDK only calls `init_telemetry`
/// for exactly this reason; this keeps the TypeScript startup output clean and
/// the OTLP log/trace export functional. See AGNT5-586.
#[napi]
pub fn initialize(service_name: String, service_version: Option<String>) -> Result<()> {
    let version = service_version.unwrap_or_else(|| "0.1.0".to_string());

    // Initialize telemetry (installs the single global tracing subscriber).
    agnt5_sdk_core::init_telemetry(&service_name, &version)
        .map_err(|e| Error::from_reason(format!("Failed to init telemetry: {}", e)))?;
    install_panic_hook();

    Ok(())
}

/// Logs every native panic, with where it was raised, through the SDK logger
/// before the default hook prints it to stderr, which deployment logs did not
/// keep (AGNT5-1260).
fn install_panic_hook() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let location = info
                .location()
                .map(|location| format!("{}:{}", location.file(), location.line()))
                .unwrap_or_default();
            tracing::error!(
                panic = %panic_message(info.payload()),
                location,
                "native panic"
            );
            previous(info);
        }));
    });
}

/// Get SDK version
#[napi]
pub fn get_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Build the span context to attach to a log record, from hex ids.
///
/// The span id is optional on purpose (AGNT5-1080). This used to require both,
/// so a record that knew its trace but not its span was exported with neither,
/// silently — which is how every TypeScript log line lost its trace. An absent
/// or unparseable span id now degrades to `SpanId::INVALID`, the spec's all-zero
/// "no span" encoding. The trace id still reaches the LogRecord, because the
/// SDK's log appender keys on whether a span is *set* on the context
/// (`Context::has_active_span` is `self.span.is_some()`), not on whether that
/// span context is valid.
///
/// Returns None only when there is no usable trace id, since a span id alone
/// correlates to nothing.
fn log_span_context(
    trace_id: Option<&str>,
    span_id: Option<&str>,
) -> Option<opentelemetry::trace::SpanContext> {
    use opentelemetry::trace::{SpanContext, SpanId, TraceFlags, TraceId};

    let trace_id = hex::decode(trace_id?)
        .ok()
        .and_then(|bytes| <[u8; 16]>::try_from(bytes.as_slice()).ok())
        .map(TraceId::from_bytes)
        .filter(|id| *id != TraceId::INVALID)?;

    // A malformed span id must not cost us the trace id, so it falls back
    // rather than aborting the attach.
    let span_id = span_id
        .and_then(|sid| hex::decode(sid).ok())
        .and_then(|bytes| <[u8; 8]>::try_from(bytes.as_slice()).ok())
        .map(SpanId::from_bytes)
        .unwrap_or(SpanId::INVALID);

    Some(SpanContext::new(
        trace_id,
        span_id,
        TraceFlags::SAMPLED,
        false,
        Default::default(),
    ))
}

/// Forward TypeScript user logs to Rust tracing system for OpenTelemetry export.
///
/// This mirrors Python's `log_from_python` — user application logs are emitted through
/// Rust's tracing system with `log_source = "application"` so the control plane can
/// distinguish them from platform-internal logs.
#[napi]
pub fn log_from_typescript(
    level: String,
    message: String,
    run_id: Option<String>,
    trace_id: Option<String>,
    span_id: Option<String>,
    attributes: Option<HashMap<String, String>>,
) -> Result<()> {
    // Get effective tenant_id and deployment_id from global config
    let effective_tenant_id = agnt5_sdk_core::telemetry::get_tenant_id().map(|s| s.to_string());
    let effective_deployment_id =
        agnt5_sdk_core::telemetry::get_deployment_id().map(|s| s.to_string());

    // Serialize attributes to JSON for structured logging
    let attrs_json = attributes
        .as_ref()
        .map(|attrs| serde_json::to_string(attrs).unwrap_or_else(|_| "{}".to_string()));

    // Attach the run's trace context so the exported LogRecord carries it.
    let _cx_guard = log_span_context(trace_id.as_deref(), span_id.as_deref()).map(|span_context| {
        use opentelemetry::trace::TraceContextExt;
        opentelemetry::Context::current()
            .with_remote_span_context(span_context)
            .attach()
    });

    // The run id goes out under two names on purpose (AGNT5-1070):
    // `agnt5.run.id` is the canonical attribute, matching what
    // create_component_span puts on the trace span and what the control plane
    // prefers; `run_id` is the legacy flat field older control planes and saved
    // queries still match on. Drop `run_id` once no supported control plane
    // relies on it.
    match level.to_uppercase().as_str() {
        "DEBUG" => tracing::debug!(
            target: "agnt5_sdk_typescript",
            log_source = "application",
            run_id = run_id.as_deref(),
            agnt5.run.id = run_id.as_deref(),
            tenant_id = effective_tenant_id.as_deref(),
            deployment_id = effective_deployment_id.as_deref(),
            log_attributes = attrs_json.as_deref(),
            "{}",
            message
        ),
        "INFO" => tracing::info!(
            target: "agnt5_sdk_typescript",
            log_source = "application",
            run_id = run_id.as_deref(),
            agnt5.run.id = run_id.as_deref(),
            tenant_id = effective_tenant_id.as_deref(),
            deployment_id = effective_deployment_id.as_deref(),
            log_attributes = attrs_json.as_deref(),
            "{}",
            message
        ),
        "WARNING" | "WARN" => tracing::warn!(
            target: "agnt5_sdk_typescript",
            log_source = "application",
            run_id = run_id.as_deref(),
            agnt5.run.id = run_id.as_deref(),
            tenant_id = effective_tenant_id.as_deref(),
            deployment_id = effective_deployment_id.as_deref(),
            log_attributes = attrs_json.as_deref(),
            "{}",
            message
        ),
        "ERROR" => tracing::error!(
            target: "agnt5_sdk_typescript",
            log_source = "application",
            run_id = run_id.as_deref(),
            agnt5.run.id = run_id.as_deref(),
            tenant_id = effective_tenant_id.as_deref(),
            deployment_id = effective_deployment_id.as_deref(),
            log_attributes = attrs_json.as_deref(),
            "{}",
            message
        ),
        _ => tracing::info!(
            target: "agnt5_sdk_typescript",
            log_source = "application",
            run_id = run_id.as_deref(),
            agnt5.run.id = run_id.as_deref(),
            tenant_id = effective_tenant_id.as_deref(),
            deployment_id = effective_deployment_id.as_deref(),
            log_attributes = attrs_json.as_deref(),
            "[{}] {}",
            level,
            message
        ),
    }

    Ok(())
}

/// Shared monotonic clock for worker and language execution observations.
#[napi(js_name = "coreMetricTimeMs")]
pub fn core_metric_time_ms() -> f64 {
    agnt5_sdk_core::core_metrics::now_ms()
}

#[napi(js_name = "recordCoreBusinessTiming")]
pub fn record_core_business_timing(run_id: String, started_ms: f64, outcome: String) {
    agnt5_sdk_core::core_metrics::record_timing(&run_id, "business", started_ms, &outcome);
}

/// Record one opt-in worker memory sample as an OTEL gauge sample.
#[napi(js_name = "recordWorkerMemoryMetric")]
pub fn record_worker_memory_metric(
    language: String,
    phase: String,
    component_name: String,
    component_type: String,
    kind: String,
    value: f64,
) -> Result<()> {
    if !value.is_finite() || value < 0.0 {
        return Ok(());
    }

    let memory_kind = kind.strip_suffix("_bytes").unwrap_or(kind.as_str());
    agnt5_sdk_core::record_worker_memory_bytes(
        &language,
        &phase,
        &component_name,
        &component_type,
        memory_kind,
        value.round() as u64,
    );
    Ok(())
}

/// Check if platform is reachable
#[napi]
pub async fn check_platform_connectivity(coordinator_url: String) -> Result<bool> {
    // Validate URL format first
    let _uri = coordinator_url
        .parse::<http::Uri>()
        .map_err(|e| Error::from_reason(format!("Invalid URL: {}", e)))?;

    // Try to connect to the health endpoint
    let health_url = format!("{}/health", coordinator_url.trim_end_matches('/'));

    match reqwest::get(&health_url).await {
        Ok(response) => Ok(response.status().is_success()),
        Err(_) => Ok(false), // Platform not reachable
    }
}

// =============================================================================
// State Management
// =============================================================================

/// Simple in-memory state manager for local execution
/// Can be extended to use platform-backed state later
#[napi]
pub struct StateManager {
    state: Arc<TokioMutex<HashMap<String, Vec<u8>>>>,
}

#[napi]
impl StateManager {
    /// Create a new in-memory state manager
    #[napi(constructor)]
    pub fn new() -> Self {
        StateManager {
            state: Arc::new(TokioMutex::new(HashMap::new())),
        }
    }

    /// Get a value from state
    #[napi]
    pub async fn get(&self, key: String) -> Result<Option<Buffer>> {
        let state = self.state.lock().await;
        match state.get(&key) {
            Some(value) => Ok(Some(Buffer::from(value.clone()))),
            None => Ok(None),
        }
    }

    /// Set a value in state
    #[napi]
    pub async fn set(&self, key: String, value: Buffer) -> Result<()> {
        let mut state = self.state.lock().await;
        state.insert(key, value.to_vec());
        Ok(())
    }

    /// Delete a value from state
    #[napi]
    pub async fn delete(&self, key: String) -> Result<bool> {
        let mut state = self.state.lock().await;
        Ok(state.remove(&key).is_some())
    }

    /// Get all keys in state
    #[napi]
    pub async fn keys(&self) -> Result<Vec<String>> {
        let state = self.state.lock().await;
        Ok(state.keys().cloned().collect())
    }

    /// Clear all state
    #[napi]
    pub async fn clear(&self) -> Result<()> {
        let mut state = self.state.lock().await;
        state.clear();
        Ok(())
    }

    /// Get the number of items in state
    #[napi]
    pub async fn size(&self) -> Result<i32> {
        let state = self.state.lock().await;
        Ok(state.len() as i32)
    }
}

// =============================================================================
// OpenTelemetry Span (backed by sdk-core)
// =============================================================================

use opentelemetry::trace::{SpanContext, SpanId, TraceContextExt, TraceFlags, TraceId, TraceState};
use opentelemetry::Context as OtelContext;

/// Initialize OpenTelemetry telemetry (OTLP exporter, metrics, logs).
/// Call once at worker startup before creating any spans.
#[napi]
pub fn init_telemetry(service_name: String, service_version: String) -> Result<()> {
    agnt5_sdk_core::init_telemetry(&service_name, &service_version)
        .map_err(|e| Error::from_reason(format!("Failed to init telemetry: {}", e)))
}

/// Shut down OpenTelemetry gracefully, flushing any pending spans.
#[napi]
pub fn shutdown_telemetry() {
    agnt5_sdk_core::shutdown_telemetry();
}

/// OpenTelemetry Span backed by sdk-core's BoxedSpan.
/// Provides real distributed tracing via OTLP export.
#[napi]
pub struct Span {
    inner: StdMutex<Option<opentelemetry::global::BoxedSpan>>,
    name: String,
    trace_id: String,
    span_id: String,
    attributes: StdMutex<HashMap<String, String>>,
}

#[napi]
impl Span {
    /// Create a new span with the given name and component type.
    /// Optionally pass parent trace/span IDs for proper parent-child linking.
    #[napi(factory)]
    pub fn create(
        name: String,
        component_type: Option<String>,
        parent_trace_id: Option<String>,
        parent_span_id: Option<String>,
        attributes: Option<HashMap<String, String>>,
        sampled: Option<bool>,
    ) -> Self {
        let comp_type = component_type.unwrap_or_else(|| "operation".to_string());

        // Build parent context from trace/span IDs if provided
        let parent_context = match (&parent_trace_id, &parent_span_id) {
            (Some(tid), Some(sid)) => {
                let trace_id = TraceId::from_hex(tid).unwrap_or(TraceId::INVALID);
                let span_id = SpanId::from_hex(sid).unwrap_or(SpanId::INVALID);
                if trace_id != TraceId::INVALID && span_id != SpanId::INVALID {
                    // Keep the caller's sampling decision: the default
                    // parent-based sampler then drops an unsampled trace
                    // instead of exporting part of it.
                    let flags = if sampled.unwrap_or(true) {
                        TraceFlags::SAMPLED
                    } else {
                        TraceFlags::default()
                    };
                    let span_context = SpanContext::new(
                        trace_id,
                        span_id,
                        flags,
                        true, // is_remote
                        TraceState::default(),
                    );
                    Some(OtelContext::new().with_remote_span_context(span_context))
                } else {
                    None
                }
            }
            _ => None,
        };

        let metadata = attributes.unwrap_or_default();
        // agnt5.run.id is stamped from this argument, so take it from the
        // caller's attributes rather than leaving it empty (AGNT5-1320).
        let run_id = metadata.get("run_id").cloned().unwrap_or_default();

        let mut span = agnt5_sdk_core::create_component_span(
            &name,
            &comp_type,
            "", // service_name — set via init_telemetry global
            "", // worker_id
            &run_id,
            parent_context,
            Some(&metadata),
        );

        // JavaScript already supplies a qualified name. Core also prefixes
        // component names, so normalize once at this language boundary.
        {
            use opentelemetry::trace::Span as OtelSpan;
            span.update_name(component_span_name(&name, &comp_type));
        }

        // Extract trace_id and span_id from the created span
        let (trace_id, span_id) = {
            use opentelemetry::trace::Span as OtelSpan;
            let ctx = span.span_context();
            if ctx.is_valid() {
                (ctx.trace_id().to_string(), ctx.span_id().to_string())
            } else {
                (String::new(), String::new())
            }
        };

        Span {
            inner: StdMutex::new(Some(span)),
            name,
            trace_id,
            span_id,
            attributes: StdMutex::new(HashMap::new()),
        }
    }

    /// Get the span name
    #[napi(getter)]
    pub fn name(&self) -> String {
        self.name.clone()
    }

    /// Get the trace ID (hex string)
    #[napi(getter)]
    pub fn trace_id(&self) -> String {
        self.trace_id.clone()
    }

    /// Get the span ID (hex string)
    #[napi(getter)]
    pub fn span_id(&self) -> String {
        self.span_id.clone()
    }

    /// Set a string attribute on the span
    #[napi]
    pub fn set_attribute(&self, key: String, value: String) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| Error::from_reason(format!("Span mutex poisoned: {}", e)))?;
        if let Some(ref mut span) = *guard {
            use opentelemetry::trace::Span as OtelSpan;
            span.set_attribute(opentelemetry::KeyValue::new(key.clone(), value.clone()));
        }
        // Track locally for getAttributes()
        if let Ok(mut attrs) = self.attributes.lock() {
            attrs.insert(key, value);
        }
        Ok(())
    }

    /// Get all attributes set on this span
    #[napi]
    pub fn get_attributes(&self) -> Result<HashMap<String, String>> {
        let attrs = self
            .attributes
            .lock()
            .map_err(|e| Error::from_reason(format!("Span attrs mutex poisoned: {}", e)))?;
        Ok(attrs.clone())
    }

    /// Add an event to the span
    #[napi]
    pub fn add_event(
        &self,
        name: String,
        attributes: Option<HashMap<String, String>>,
    ) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| Error::from_reason(format!("Span mutex poisoned: {}", e)))?;
        if let Some(ref mut span) = *guard {
            use opentelemetry::trace::Span as OtelSpan;
            let attrs: Vec<opentelemetry::KeyValue> = attributes
                .unwrap_or_default()
                .into_iter()
                .map(|(k, v)| opentelemetry::KeyValue::new(k, v))
                .collect();
            span.add_event(name, attrs);
        }
        Ok(())
    }

    /// Record an error on the span
    #[napi]
    pub fn record_error(&self, error: String) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| Error::from_reason(format!("Span mutex poisoned: {}", e)))?;
        if let Some(ref mut span) = *guard {
            use opentelemetry::trace::Span as OtelSpan;
            span.set_attribute(opentelemetry::KeyValue::new("error", true));
            span.set_attribute(opentelemetry::KeyValue::new("error.message", error.clone()));
            span.set_status(opentelemetry::trace::Status::error(error.clone()));
        }
        // Track locally for getAttributes()
        if let Ok(mut attrs) = self.attributes.lock() {
            attrs.insert("error".to_string(), "true".to_string());
            attrs.insert("error.message".to_string(), error);
        }
        Ok(())
    }

    /// End the span. Takes ownership of the inner span and drops it.
    /// Throws if the span has already been ended.
    #[napi]
    pub fn end(&self) -> Result<()> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|e| Error::from_reason(format!("Span mutex poisoned: {}", e)))?;
        match guard.take() {
            Some(mut span) => {
                use opentelemetry::trace::Span as OtelSpan;
                span.end();
                Ok(())
            }
            None => Err(Error::from_reason("Span already ended")),
        }
    }

    /// Check if span has been ended
    #[napi]
    pub fn is_ended(&self) -> Result<bool> {
        let guard = self
            .inner
            .lock()
            .map_err(|e| Error::from_reason(format!("Span mutex poisoned: {}", e)))?;
        Ok(guard.is_none())
    }
}

/// A lag reported from JS, in milliseconds, as a `Duration`. Anything not a
/// number reads as no lag; a huge or infinite delay reads as an hour, far past
/// any limit, so the conversion never panics inside a synchronous napi call.
fn lag_duration(lag_ms: f64) -> std::time::Duration {
    if lag_ms.is_nan() {
        return std::time::Duration::ZERO;
    }
    std::time::Duration::from_secs_f64(lag_ms.clamp(0.0, 3_600_000.0) / 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reported_lag_converts_without_panicking() {
        use std::time::Duration;
        assert_eq!(lag_duration(50.0), Duration::from_millis(50));
        assert_eq!(lag_duration(-1.0), Duration::ZERO);
        assert_eq!(lag_duration(f64::NAN), Duration::ZERO);
        assert_eq!(lag_duration(f64::INFINITY), Duration::from_secs(3600));
        assert_eq!(lag_duration(1e30), Duration::from_secs(3600));
    }

    // A formatted panic carries a String, which napi reported only as "Panic
    // in async function" (AGNT5-1260).
    #[cfg(feature = "durable-activation-v1")]
    #[tokio::test]
    async fn catch_panic_keeps_the_panic_message() {
        let formatted = catch_panic(async {
            let pool: Vec<u32> = Vec::new();
            #[allow(clippy::unnecessary_operation)]
            pool[3];
        })
        .await;
        assert_eq!(
            formatted.unwrap_err(),
            "index out of bounds: the len is 0 but the index is 3"
        );

        let literal = catch_panic(async { panic!("engine channel poisoned") }).await;
        assert_eq!(literal.unwrap_err(), "engine channel poisoned");

        let ok = catch_panic(async { 7 }).await;
        assert_eq!(ok, Ok(7));
    }

    #[test]
    fn panic_message_reads_string_and_str_payloads() {
        assert_eq!(panic_message(&"literal"), "literal");
        assert_eq!(panic_message(&String::from("formatted 42")), "formatted 42");
        assert_eq!(panic_message(&42_u8), "panic with a non-string payload");
    }

    #[cfg(feature = "durable-activation-v1")]
    #[tokio::test]
    async fn activation_rpc_does_not_hold_worker_adapter_lock() {
        // Accept connections but never answer an RPC. One stalled run must
        // not prevent another run from obtaining the shared connection pool.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut sockets = Vec::new();
            loop {
                sockets.push(listener.accept().await.unwrap().0);
            }
        });
        let worker = Worker::new(WorkerOptions {
            service_name: "activation-concurrency-test".into(),
            service_version: None,
            service_type: None,
            coordinator_endpoint: Some(endpoint.clone()),
            tenant_id: None,
            deployment_id: None,
            max_concurrency: Some(2),
            activation_artifact_sha256: None,
        })
        .unwrap();
        // Pin the endpoint independently of any local worker configuration.
        let client = EngineClient::connect(&endpoint).await.unwrap();
        *worker.activation_adapter.lock().await = Some(ActivationAdapter::new(client));
        let first = worker.connected_activation_adapter().await.unwrap();
        let second = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            worker.connected_activation_adapter(),
        )
        .await;
        server.abort();
        assert!(
            second.is_ok(),
            "another run is serialized behind the first adapter"
        );
        drop(first);
    }

    /// AGNT5-1080. The regression these guard is silent: a dropped context
    /// exports a log record that simply has no trace, with no error anywhere.
    mod log_span_context {
        use super::*;
        use opentelemetry::trace::{SpanId, TraceId};

        const TRACE: &str = "01a06662eea474f0bb8e6ade8e0b589e";
        const SPAN: &str = "d8e314d6ce264a7b";

        #[test]
        fn carries_both_ids_when_both_are_given() {
            let cx = log_span_context(Some(TRACE), Some(SPAN)).expect("context");
            assert_eq!(cx.trace_id(), TraceId::from_hex(TRACE).unwrap());
            assert_eq!(cx.span_id(), SpanId::from_hex(SPAN).unwrap());
        }

        /// The whole point of the fix: the trace survives a missing span.
        #[test]
        fn keeps_the_trace_id_when_the_span_id_is_absent() {
            let cx = log_span_context(Some(TRACE), None).expect("context");
            assert_eq!(cx.trace_id(), TraceId::from_hex(TRACE).unwrap());
            assert_eq!(cx.span_id(), SpanId::INVALID);
        }

        #[test]
        fn keeps_the_trace_id_when_the_span_id_is_unusable() {
            for bad in ["", "zzzz", "abc", &"0".repeat(64)] {
                let cx = log_span_context(Some(TRACE), Some(bad)).expect("context");
                assert_eq!(cx.trace_id(), TraceId::from_hex(TRACE).unwrap(), "{bad:?}");
                assert_eq!(cx.span_id(), SpanId::INVALID, "{bad:?}");
            }
        }

        #[test]
        fn declines_without_a_usable_trace_id() {
            // A span id alone correlates to nothing, and an all-zero trace id is
            // the spec's "absent" encoding rather than a real trace.
            assert!(log_span_context(None, Some(SPAN)).is_none());
            assert!(log_span_context(Some(""), Some(SPAN)).is_none());
            assert!(log_span_context(Some("nothex"), Some(SPAN)).is_none());
            assert!(log_span_context(Some(&"0".repeat(32)), Some(SPAN)).is_none());
            assert!(
                log_span_context(Some(SPAN), Some(SPAN)).is_none(),
                "16 hex is too short for a trace id"
            );
        }
    }

    #[cfg(feature = "durable-activation-v1")]
    #[test]
    fn wait_message_does_not_expose_worker_session_authority() {
        let secret_session = "agnt5ws1.payload.signature";
        let decision = ActivationDecision::Wait {
            activation_id: "activation-1".to_string(),
            receipt: agnt5_sdk_core::pb::ActivationWaitReceipt {
                attempt: 2,
                active_worker_session_id: secret_session.to_string(),
                accepted_journal_offset: 7,
            },
        };

        let converted = native_activation_decision(decision).expect("WAIT decision");

        assert_eq!(
            converted.message.as_deref(),
            Some("activation attempt is owned by another worker session")
        );
        assert!(!converted.message.unwrap().contains(secret_session));
    }

    fn pull_request() -> DispatchComponentRequest {
        DispatchComponentRequest {
            invocation_id: "run-1".to_string(),
            component_name: "test_component".to_string(),
            attempt: 2,
            lease_id: "lease-1".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn builds_successful_pull_completion_from_javascript_response() {
        let message = component_response(
            "worker-1",
            &pull_request(),
            r#"{"invocationId":"run-1","outputJson":"{\"ok\":true}","eventType":"run.completed"}"#,
        )
        .expect("pull completion");

        let response = match message.message_type {
            Some(agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(response)) => {
                response
            }
            _ => panic!("expected function response"),
        };
        assert!(response.success);
        assert_eq!(response.event_type, "run.completed");
        assert_eq!(response.attempt, 2);
        assert_eq!(response.lease_id, "lease-1");
        assert_eq!(
            response.result,
            Some(dispatch_component_response::Result::OutputData(
                br#"{"ok":true}"#.to_vec()
            ))
        );
    }

    #[test]
    fn builds_failed_pull_completion_from_javascript_response() {
        let message = component_response(
            "worker-1",
            &pull_request(),
            r#"{"invocationId":"run-1","error":"boom","errorCode":"EXECUTION_ERROR","errorType":"TypeError","errorStack":"TypeError: boom\n    at handler","eventType":"run.failed"}"#,
        )
        .expect("pull completion");

        let response = match message.message_type {
            Some(agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(response)) => {
                response
            }
            _ => panic!("expected function response"),
        };
        assert!(!response.success);
        assert_eq!(response.event_type, "run.failed");
        assert_eq!(response.error_message, "boom");
        assert_eq!(
            response.metadata.get("error_type").map(String::as_str),
            Some("TypeError")
        );
        assert!(response.metadata["error_stack"].contains("at handler"));
        assert_eq!(
            response.metadata.get("error_code").map(String::as_str),
            Some("EXECUTION_ERROR")
        );
        assert!(response.result.is_none());
    }

    #[test]
    fn preserves_paused_pull_completion_metadata() {
        let message = component_response(
            "worker-1",
            &pull_request(),
            r#"{"invocationId":"run-1","outputJson":"{\"_paused\":true}","eventType":"workflow.paused","metadata":{"pause_index":"2","step_events":"{\"0\":\"Ada\",\"1\":\"blue\"}","completed_steps":"{\"draft\":{\"ok\":true}}"}}"#,
        )
        .expect("paused pull completion");

        let response = match message.message_type {
            Some(agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(response)) => {
                response
            }
            _ => panic!("expected function response"),
        };
        assert!(response.success);
        assert_eq!(response.event_type, "workflow.paused");
        assert_eq!(
            response.metadata.get("pause_index").map(String::as_str),
            Some("2")
        );
        assert_eq!(
            response.metadata.get("step_events").map(String::as_str),
            Some(r#"{"0":"Ada","1":"blue"}"#)
        );
        assert_eq!(
            response.metadata.get("completed_steps").map(String::as_str),
            Some(r#"{"draft":{"ok":true}}"#)
        );
    }

    #[test]
    fn converts_javascript_sleep_into_typed_worker_suspension() {
        let message = component_response(
            "worker-1",
            &pull_request(),
            r#"{"invocationId":"run-1","eventType":"workflow.paused","workerSuspension":{"activationId":"activation-1","attempt":2,"fenceToken":[1,2],"timerKey":"sleep:backoff","readyAtMs":0,"inputDigest":[1,1],"definitionDigest":[2,2],"continuation":[3,3],"delayMs":5000}}"#,
        )
        .expect("typed suspension");
        assert!(is_worker_suspension_message(&message));

        let response = match message.message_type {
            Some(agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(response)) => {
                response
            }
            _ => panic!("expected function response"),
        };
        let Some(dispatch_component_response::Result::WorkerSuspension(suspension)) =
            response.result
        else {
            panic!("expected worker suspension");
        };
        assert!(response.success);
        assert_eq!(response.event_type, "workflow.paused");
        assert_eq!(suspension.activation_id, "activation-1");
        assert_eq!(suspension.timer_key, "sleep:backoff");
        assert_eq!(suspension.delay_ms, 5_000);
    }

    #[test]
    fn marks_runtime_authored_pull_cancellation_explicitly() {
        let message = component_response(
            "worker-1",
            &pull_request(),
            r#"{"invocationId":"run-1","outputJson":"{\"_cancelled\":true}","eventType":"run.cancelled"}"#,
        )
        .expect("cancelled pull response");

        let response = match message.message_type {
            Some(agnt5_sdk_core::pb::service_message::MessageType::FunctionResponse(response)) => {
                response
            }
            _ => panic!("expected function response"),
        };
        assert!(response.success);
        assert_eq!(response.event_type, "run.cancelled");
    }

    #[cfg(feature = "durable-activation-v1")]
    #[test]
    fn preserves_required_child_activation_error_code() {
        assert_eq!(
            native_activation_error_code(CoreErrorCode::RequiredChildUnresolved),
            "REQUIRED_CHILD_UNRESOLVED"
        );
    }

    #[cfg(feature = "durable-activation-v1")]
    mod step_writes {
        use super::*;
        use agnt5_sdk_core::pb::{ActivationErrorDetail, ActivationStatus, ActivationWriteResult};

        fn begin() -> NativeBeginActivationRequest {
            NativeBeginActivationRequest {
                project_id: "project-1".to_string(),
                run_id: "run-1".to_string(),
                parent_activation_id: String::new(),
                kind: 1,
                stable_key: "step:load:0".to_string(),
                input_digest: vec![1; 32].into(),
                definition_digest: vec![2; 32].into(),
                recovery_policy: 2,
                worker_session_id: "session-1".to_string(),
                run_authority: b"run-authority".to_vec().into(),
                lease_authority: b"lease-authority".to_vec().into(),
                child: None,
                display_name: "load".to_string(),
                input_data: None,
                display_parent_correlation_id: None,
            }
        }

        fn answered(result: ActivationWriteResult) -> NativeActivationWriteResult {
            native_activation_write_result(ActivationWriteReply::Result(Box::new(result)))
                .expect("write result converts")
        }

        #[test]
        fn builds_a_completed_write_from_the_begin() {
            let write = native_activation_write(NativeActivationWrite {
                begin: begin(),
                attempt: 2,
                started_at_ms: 1_700_000_000_000,
                completed: Some(NativeStepWriteCompletion {
                    output: b"42".to_vec().into(),
                    output_digest: vec![3; 32].into(),
                    latency_ms: 9,
                }),
                failed: None,
            })
            .expect("write builds");
            assert_eq!(write.attempt, 2);
            assert_eq!(write.started_at_ms, 1_700_000_000_000);
            let begin = write.begin.expect("begin");
            assert_eq!(begin.stable_key, "step:load:0");
            assert_eq!(begin.lease_authority, b"lease-authority");
            let Some(activation_write::Outcome::Completed(completed)) = write.outcome else {
                panic!("expected a completed outcome");
            };
            assert_eq!(
                completed.output.and_then(|payload| payload.value),
                Some(activation_payload::Value::InlineData(b"42".to_vec()))
            );
            assert_eq!(completed.usage.map(|usage| usage.latency_ms), Some(9));
        }

        #[test]
        fn builds_a_late_begin_with_no_outcome_and_refuses_two_outcomes() {
            let write = native_activation_write(NativeActivationWrite {
                begin: begin(),
                attempt: 1,
                started_at_ms: 5,
                completed: None,
                failed: None,
            })
            .expect("late begin builds");
            assert!(write.outcome.is_none());

            let both = native_activation_write(NativeActivationWrite {
                begin: begin(),
                attempt: 1,
                started_at_ms: 5,
                completed: Some(NativeStepWriteCompletion {
                    output: b"1".to_vec().into(),
                    output_digest: vec![0; 32].into(),
                    latency_ms: 0,
                }),
                failed: Some(NativeStepWriteFailure {
                    error_code: "STEP_FAILED".to_string(),
                    error_data: b"{}".to_vec().into(),
                    retryable: false,
                    latency_ms: 0,
                }),
            });
            assert!(both.is_err());
        }

        #[test]
        fn reports_unsupported_without_a_result() {
            let converted = native_activation_write_result(ActivationWriteReply::Unsupported(
                "no WriteActivations".to_string(),
            ))
            .expect("converts");
            assert_eq!(converted.outcome, "UNSUPPORTED");
            assert_eq!(converted.message.as_deref(), Some("no WriteActivations"));
        }

        #[test]
        fn keeps_the_fence_of_a_written_start() {
            let converted = answered(ActivationWriteResult {
                outcome: ActivationWriteOutcome::Written as i32,
                activation_id: "actv1_a".to_string(),
                attempt: 1,
                accepted_journal_offset: 41,
                status: ActivationStatus::Active as i32,
                fence_token: b"fence".to_vec(),
                ..Default::default()
            });
            assert_eq!(converted.outcome, "WRITTEN");
            assert_eq!(converted.status, "ACTIVE");
            assert_eq!(converted.accepted_journal_offset, "41");
            assert_eq!(
                converted.fence_token.map(|token| token.to_vec()),
                Some(b"fence".to_vec())
            );
        }

        #[test]
        fn reads_a_decided_execute_without_a_fence() {
            let converted = answered(ActivationWriteResult {
                outcome: ActivationWriteOutcome::Decided as i32,
                activation_id: "actv1_a".to_string(),
                decision: Some(BeginActivationResponse {
                    outcome: BeginActivationOutcome::Execute as i32,
                    activation_id: "actv1_a".to_string(),
                    attempt: 2,
                    ..Default::default()
                }),
                ..Default::default()
            });
            assert_eq!(converted.outcome, "DECIDED");
            let decision = converted.decision.expect("decision");
            assert_eq!(decision.kind, "EXECUTE");
            assert_eq!(decision.attempt, 2);
            assert!(decision.fence_token.is_none());
        }

        #[test]
        fn reads_a_decided_replay_with_its_result() {
            let converted = answered(ActivationWriteResult {
                outcome: ActivationWriteOutcome::Decided as i32,
                activation_id: "actv1_a".to_string(),
                decision: Some(BeginActivationResponse {
                    outcome: BeginActivationOutcome::Replay as i32,
                    activation_id: "actv1_a".to_string(),
                    attempt: 1,
                    replay_result: Some(ActivationPayload {
                        value: Some(activation_payload::Value::InlineData(b"\"r\"".to_vec())),
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            });
            let decision = converted.decision.expect("decision");
            assert_eq!(decision.kind, "REPLAY");
            assert_eq!(
                decision.replay_output.map(|output| output.to_vec()),
                Some(b"\"r\"".to_vec())
            );
        }

        #[test]
        fn names_the_error_of_a_refused_write() {
            let converted = answered(ActivationWriteResult {
                outcome: ActivationWriteOutcome::Refused as i32,
                error: Some(ActivationErrorDetail {
                    code: PbActivationErrorCode::StaleAuthority as i32,
                    message: "lease was released".to_string(),
                    ..Default::default()
                }),
                ..Default::default()
            });
            assert_eq!(converted.outcome, "REFUSED");
            assert_eq!(converted.error_code.as_deref(), Some("STALE_AUTHORITY"));
            assert_eq!(converted.message.as_deref(), Some("lease was released"));
            assert_eq!(
                native_write_error_code(PbActivationErrorCode::UnknownWriteOutcome as i32),
                "UNKNOWN_OUTCOME"
            );
        }
    }

    #[test]
    fn parses_nested_component_schema_for_registration() {
        let schema = parse_json_schema(
            r#"{
                "type":"object",
                "properties":{
                    "location":{
                        "type":"string",
                        "description":"City and country to look up",
                        "format":"city"
                    }
                },
                "required":["location"]
            }"#,
        )
        .expect("schema should parse");

        assert_eq!(schema.r#type, "object");
        assert_eq!(schema.required, vec!["location"]);
        let location = schema
            .properties
            .get("location")
            .expect("location property");
        assert_eq!(location.r#type, "string");
        assert_eq!(
            location.description.as_deref(),
            Some("City and country to look up")
        );
        assert_eq!(location.format.as_deref(), Some("city"));
    }
}

/// Execute SDK-core's bounded deterministic JSON assertion scorer.
#[napi]
pub fn structured_assertions(input_json: String) -> napi::Result<String> {
    let input: serde_json::Value =
        serde_json::from_str(&input_json).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(agnt5_sdk_core::eval::structured_assertions(&input).to_string())
}

fn component_span_name(name: &str, component_type: &str) -> String {
    if name.starts_with(&format!("{component_type}."))
        || (component_type == "step" && name.starts_with("workflow.step."))
    {
        name.to_string()
    } else {
        format!("{component_type}.{name}")
    }
}

#[cfg(test)]
mod span_name_tests {
    #[test]
    fn exported_native_span_uses_the_canonical_name() {
        use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};
        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter.clone())
            .build();
        opentelemetry::global::set_tracer_provider(provider.clone());
        let span = super::Span::create(
            "workflow.order".into(),
            Some("workflow".into()),
            None,
            None,
            None,
            None,
        );
        span.end().unwrap();
        provider.force_flush().unwrap();
        let spans = exporter.get_finished_spans().unwrap();
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].name, "workflow.order");
        provider.shutdown().unwrap();
    }

    #[test]
    fn component_names_are_qualified_once() {
        for (name, kind, expected) in [
            ("workflow.order", "workflow", "workflow.order"),
            ("order", "workflow", "workflow.order"),
            ("agent.helper", "agent", "agent.helper"),
            ("workflow.step.validate", "step", "workflow.step.validate"),
            ("function.lookup", "function", "function.lookup"),
        ] {
            assert_eq!(super::component_span_name(name, kind), expected);
        }
    }
}
