//! The conversions behind the native step write path, on plain Rust types.
//!
//! A unit test binary that holds napi's `Buffer` or `napi::Error` can't link
//! outside Node, which supplies the Node API symbols they refer to. So the
//! mapping between the TypeScript-facing fields and sdk-core's messages lives
//! here, without napi types, where CI's native tests can check every field;
//! `lib.rs` only copies napi values into and out of these structs.

// Without the durable activation feature only the tests use these.
#![cfg_attr(not(feature = "durable-activation-v1"), allow(dead_code))]

use agnt5_sdk_core::activation_writes::ActivationWriteReply;
use agnt5_sdk_core::error::{ErrorCode as CoreErrorCode, SdkError};
use agnt5_sdk_core::pb::{
    activation_payload, activation_write, ActivationErrorCode as PbActivationErrorCode,
    ActivationEvidence, ActivationExternalOutcomeCertainty, ActivationPayload, ActivationStatus,
    ActivationUsage, ActivationWrite, ActivationWriteOutcome, BeginActivationOutcome,
    BeginActivationRequest, BeginActivationResponse, ChildActivationLinkage,
    CompleteActivationRequest, FailActivationRequest,
};
use agnt5_sdk_core::runtime_adapter::{activation_decision, ActivationDecision};

/// The prefix TypeScript looks for to turn a native error into an
/// `ActivationError` with a code.
pub(crate) const NATIVE_ACTIVATION_ERROR_PREFIX: &str = "AGNT5_ACTIVATION_ERROR:";

/// An activation error on its way to TypeScript.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct BridgeError {
    pub code: String,
    pub message: String,
    pub activation_id: String,
    pub attempt: u32,
}

impl BridgeError {
    pub(crate) fn new(
        code: &str,
        message: impl Into<String>,
        activation_id: &str,
        attempt: u32,
    ) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            activation_id: activation_id.to_string(),
            attempt,
        }
    }

    /// The error text TypeScript parses.
    pub(crate) fn reason(&self) -> String {
        let payload = serde_json::json!({
            "code": self.code,
            "message": self.message,
            "activationId": self.activation_id,
            "attempt": self.attempt,
        });
        format!("{NATIVE_ACTIVATION_ERROR_PREFIX}{payload}")
    }
}

impl From<SdkError> for BridgeError {
    fn from(error: SdkError) -> Self {
        let code = activation_error_code(error.code());
        match error {
            SdkError::Activation {
                message,
                activation_id,
                attempt,
                ..
            } => Self::new(
                code,
                message,
                &activation_id.unwrap_or_default(),
                attempt.unwrap_or_default(),
            ),
            other => Self::new(code, other.to_string(), "", 0),
        }
    }
}

pub(crate) fn activation_error_code(code: CoreErrorCode) -> &'static str {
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

/// `NativeChildActivationLinkage`'s fields.
#[derive(Debug, Clone, Default)]
pub(crate) struct ChildFields {
    pub child_key: String,
    pub child_run_id: String,
    pub child_session_id: String,
    pub child_definition_digest: Vec<u8>,
    pub join_policy: i32,
}

/// `NativeBeginActivationRequest`'s fields.
#[derive(Debug, Clone, Default)]
pub(crate) struct BeginFields {
    pub project_id: String,
    pub run_id: String,
    pub parent_activation_id: String,
    pub kind: i32,
    pub stable_key: String,
    pub input_digest: Vec<u8>,
    pub definition_digest: Vec<u8>,
    pub recovery_policy: i32,
    pub worker_session_id: String,
    pub run_authority: Vec<u8>,
    pub lease_authority: Vec<u8>,
    pub child: Option<ChildFields>,
    pub display_name: String,
    pub input_data: Option<Vec<u8>>,
    pub display_parent_correlation_id: Option<String>,
}

pub(crate) fn begin_request(fields: BeginFields) -> BeginActivationRequest {
    BeginActivationRequest {
        project_id: fields.project_id,
        run_id: fields.run_id,
        parent_activation_id: fields.parent_activation_id,
        kind: fields.kind,
        stable_key: fields.stable_key,
        input_digest: fields.input_digest,
        definition_digest: fields.definition_digest,
        recovery_policy: fields.recovery_policy,
        worker_session_id: fields.worker_session_id,
        run_authority: fields.run_authority,
        lease_authority: fields.lease_authority,
        child: fields.child.map(|child| ChildActivationLinkage {
            child_key: child.child_key,
            child_run_id: child.child_run_id,
            child_session_id: child.child_session_id,
            child_definition_digest: child.child_definition_digest,
            join_policy: child.join_policy,
        }),
        display_name: fields.display_name,
        input_data: fields.input_data.unwrap_or_default(),
        display_parent_correlation_id: fields.display_parent_correlation_id.unwrap_or_default(),
        // Fields newer sdk-core releases add, such as the tool policy's
        // requires_confirmation, keep their defaults.
        ..Default::default()
    }
}

/// `NativeActivationEvidence`'s fields.
#[derive(Clone, Default, PartialEq)]
pub(crate) struct EvidenceFields {
    pub evidence_type: String,
    pub payload: Vec<u8>,
    pub sha256: Vec<u8>,
}

/// Without the payload, which can hold what a workflow keeps in its state.
impl std::fmt::Debug for EvidenceFields {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EvidenceFields")
            .field("evidence_type", &self.evidence_type)
            .field("payload_bytes", &self.payload.len())
            .finish_non_exhaustive()
    }
}

/// Evidence on its way to the runtime.
pub(crate) fn sent_evidence(items: Vec<EvidenceFields>) -> Vec<ActivationEvidence> {
    items
        .into_iter()
        .map(|item| ActivationEvidence {
            evidence_type: item.evidence_type,
            payload: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(item.payload)),
            }),
            sha256: item.sha256,
        })
        .collect()
}

/// Evidence the runtime returned with a recorded outcome. This SDK only asks
/// for evidence it sent inline, so an item kept by reference isn't one of its.
fn returned_evidence(items: Vec<ActivationEvidence>) -> Vec<EvidenceFields> {
    items
        .into_iter()
        .filter_map(
            |item| match item.payload.and_then(|payload| payload.value) {
                Some(activation_payload::Value::InlineData(payload)) => Some(EvidenceFields {
                    evidence_type: item.evidence_type,
                    payload,
                    sha256: item.sha256,
                }),
                Some(activation_payload::Value::Reference(_)) | None => None,
            },
        )
        .collect()
}

/// `NativeStepWriteCompletion`'s fields.
#[derive(Debug, Clone, Default)]
pub(crate) struct CompletionFields {
    pub output: Vec<u8>,
    pub output_digest: Vec<u8>,
    pub latency_ms: i64,
    pub evidence: Vec<EvidenceFields>,
}

/// `NativeStepWriteFailure`'s fields.
#[derive(Debug, Clone, Default)]
pub(crate) struct FailureFields {
    pub error_code: String,
    pub error_data: Vec<u8>,
    pub retryable: bool,
    pub latency_ms: i64,
    pub evidence: Vec<EvidenceFields>,
}

/// `NativeActivationWrite`'s fields.
#[derive(Debug, Clone, Default)]
pub(crate) struct StepWriteFields {
    pub begin: BeginFields,
    pub attempt: u32,
    pub started_at_ms: i64,
    pub completed: Option<CompletionFields>,
    pub failed: Option<FailureFields>,
}

/// The `ActivationWrite` for one native write. Only the outcome's payload,
/// digest, error and latency matter: the runtime takes the identity and
/// fence fields from the begin and the enclosing run.
pub(crate) fn activation_write(fields: StepWriteFields) -> Result<ActivationWrite, BridgeError> {
    let outcome = match (fields.completed, fields.failed) {
        (Some(_), Some(_)) => {
            return Err(BridgeError::new(
                "INVALID_ARGUMENT",
                "a step write carries at most one outcome",
                "",
                fields.attempt,
            ))
        }
        (Some(completed), None) => Some(activation_write::Outcome::Completed(
            CompleteActivationRequest {
                output: Some(ActivationPayload {
                    value: Some(activation_payload::Value::InlineData(completed.output)),
                }),
                output_digest: completed.output_digest,
                usage: Some(ActivationUsage {
                    latency_ms: completed.latency_ms,
                    ..Default::default()
                }),
                evidence: sent_evidence(completed.evidence),
                ..Default::default()
            },
        )),
        (None, Some(failed)) => Some(activation_write::Outcome::Failed(FailActivationRequest {
            error_code: failed.error_code,
            error_data: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(failed.error_data)),
            }),
            retryable: failed.retryable,
            external_outcome_certainty: ActivationExternalOutcomeCertainty::Unknown as i32,
            latency_ms: failed.latency_ms,
            evidence: sent_evidence(failed.evidence),
            ..Default::default()
        })),
        (None, None) => None,
    };
    Ok(ActivationWrite {
        begin: Some(begin_request(fields.begin)),
        attempt: fields.attempt,
        started_at_ms: fields.started_at_ms,
        outcome,
    })
}

/// `NativeActivationDecision`'s fields.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct DecisionFields {
    pub kind: String,
    pub activation_id: String,
    pub attempt: u32,
    pub accepted_journal_offset: String,
    pub fence_token: Option<Vec<u8>>,
    pub replay_output: Option<Vec<u8>>,
    pub message: Option<String>,
    /// The code and inline data of the error an unknown outcome recorded.
    pub error_code: Option<String>,
    pub error_data: Option<Vec<u8>>,
    /// The evidence recorded with a replayed result or a final failure.
    pub replay_evidence: Vec<EvidenceFields>,
}

/// What a begin decided, as TypeScript reads it.
pub(crate) fn decision_fields(decision: ActivationDecision) -> Result<DecisionFields, BridgeError> {
    match decision {
        ActivationDecision::Execute(receipt) => Ok(DecisionFields {
            kind: "EXECUTE".to_string(),
            activation_id: receipt.activation_id,
            attempt: receipt.attempt,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            fence_token: Some(receipt.fence_token),
            replay_output: None,
            message: None,
            ..DecisionFields::default()
        }),
        ActivationDecision::Replay(receipt) => {
            let replay_output = match receipt.result.value {
                Some(activation_payload::Value::InlineData(value)) => value,
                Some(activation_payload::Value::Reference(_)) => {
                    return Err(BridgeError::new(
                        "REFERENCE_REQUIRED",
                        "TypeScript activation replay does not yet support referenced payloads",
                        &receipt.activation_id,
                        receipt.attempt,
                    ));
                }
                None => {
                    return Err(BridgeError::new(
                        "UNKNOWN_OUTCOME",
                        "activation replay receipt has no canonical payload",
                        &receipt.activation_id,
                        receipt.attempt,
                    ));
                }
            };
            Ok(DecisionFields {
                kind: "REPLAY".to_string(),
                activation_id: receipt.activation_id,
                attempt: receipt.attempt,
                accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
                fence_token: None,
                replay_output: Some(replay_output),
                message: None,
                replay_evidence: returned_evidence(receipt.evidence),
                ..DecisionFields::default()
            })
        }
        ActivationDecision::Wait {
            activation_id,
            receipt,
        } => Ok(DecisionFields {
            kind: "WAIT".to_string(),
            activation_id,
            attempt: receipt.attempt,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: Some("activation attempt is owned by another worker session".to_string()),
            ..DecisionFields::default()
        }),
        ActivationDecision::Conflict {
            activation_id,
            receipt,
        } => Ok(DecisionFields {
            kind: "CONFLICT".to_string(),
            activation_id,
            attempt: 0,
            accepted_journal_offset: "0".to_string(),
            fence_token: None,
            replay_output: None,
            message: Some(receipt.message),
            ..DecisionFields::default()
        }),
        ActivationDecision::Cancelled {
            activation_id,
            attempt,
            accepted_journal_offset,
        } => Ok(DecisionFields {
            kind: "CANCELLED".to_string(),
            activation_id,
            attempt,
            accepted_journal_offset: accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: Some("activation is cancelled".to_string()),
            ..DecisionFields::default()
        }),
        ActivationDecision::UnknownOutcome {
            activation_id,
            receipt,
            evidence,
        } => Ok(DecisionFields {
            kind: "UNKNOWN_OUTCOME".to_string(),
            activation_id,
            attempt: 0,
            accepted_journal_offset: receipt.accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: Some(receipt.error_code.clone()),
            error_code: Some(receipt.error_code),
            // Data kept by reference isn't fetched here: without it the
            // outcome stays unknown, as it would with no recorded error.
            error_data: match receipt.error_data.and_then(|data| data.value) {
                Some(activation_payload::Value::InlineData(value)) => Some(value),
                Some(activation_payload::Value::Reference(_)) | None => None,
            },
            replay_evidence: returned_evidence(evidence),
        }),
        // A decision this binding doesn't handle yet, such as the tool
        // policy's APPROVAL_REQUIRED and DENIED in newer sdk-core releases.
        // This worker never advertises tool_policy_v1, so the runtime doesn't
        // send them; refuse one rather than run a call the runtime held.
        #[allow(unreachable_patterns)]
        _ => Err(BridgeError::new(
            "UNSUPPORTED_DECISION",
            "the runtime returned an activation decision this TypeScript SDK doesn't support",
            "",
            0,
        )),
    }
}

pub(crate) fn write_outcome_name(outcome: i32) -> &'static str {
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
pub(crate) fn write_error_code(code: i32) -> &'static str {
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

pub(crate) fn activation_status_name(status: ActivationStatus) -> &'static str {
    match status {
        ActivationStatus::Active => "ACTIVE",
        ActivationStatus::RetryReady => "RETRY_READY",
        ActivationStatus::Completed => "COMPLETED",
        ActivationStatus::Failed => "FAILED",
        ActivationStatus::Suspended => "SUSPENDED",
        ActivationStatus::Cancelled => "CANCELLED",
        ActivationStatus::UnknownOutcome => "UNKNOWN_OUTCOME",
        ActivationStatus::Unspecified => "UNSPECIFIED",
    }
}

/// What a begin would answer, carried by a `DECIDED` write. A decided
/// EXECUTE carries no fence, because nothing was recorded for the attempt the
/// worker ran: the worker begins the step with the classic call.
fn written_decision(response: BeginActivationResponse) -> Result<DecisionFields, BridgeError> {
    if response.outcome == BeginActivationOutcome::Execute as i32 {
        return Ok(DecisionFields {
            kind: "EXECUTE".to_string(),
            activation_id: response.activation_id,
            attempt: response.attempt,
            accepted_journal_offset: response.accepted_journal_offset.to_string(),
            fence_token: None,
            replay_output: None,
            message: None,
            ..DecisionFields::default()
        });
    }
    decision_fields(activation_decision(response)?)
}

/// `NativeActivationWriteResult`'s fields.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct WriteResultFields {
    pub outcome: String,
    pub activation_id: String,
    pub attempt: u32,
    pub accepted_journal_offset: String,
    pub status: String,
    pub fence_token: Option<Vec<u8>>,
    pub decision: Option<DecisionFields>,
    pub error_code: Option<String>,
    pub message: Option<String>,
    pub maybe_written: bool,
}

pub(crate) fn write_result(reply: ActivationWriteReply) -> Result<WriteResultFields, BridgeError> {
    let result = match reply {
        ActivationWriteReply::Unsupported {
            message,
            maybe_written,
        } => {
            return Ok(WriteResultFields {
                outcome: "UNSUPPORTED".to_string(),
                accepted_journal_offset: "0".to_string(),
                status: "UNSPECIFIED".to_string(),
                message: Some(message),
                maybe_written,
                ..Default::default()
            })
        }
        ActivationWriteReply::Result(result) => *result,
    };
    let outcome = write_outcome_name(result.outcome);
    let status = ActivationStatus::try_from(result.status)
        .map(activation_status_name)
        .unwrap_or("UNSPECIFIED");
    let decision = match result.decision {
        Some(decision) if outcome == "DECIDED" => Some(written_decision(decision)?),
        _ => None,
    };
    let error_code = result
        .error
        .as_ref()
        .map(|error| write_error_code(error.code).to_string());
    let message = result
        .error
        .map(|error| error.message)
        .filter(|message| !message.is_empty())
        .or_else(|| Some(result.message).filter(|message| !message.is_empty()));
    Ok(WriteResultFields {
        outcome: outcome.to_string(),
        activation_id: result.activation_id,
        attempt: result.attempt,
        accepted_journal_offset: result.accepted_journal_offset.to_string(),
        status: status.to_string(),
        fence_token: Some(result.fence_token).filter(|token| !token.is_empty()),
        decision,
        error_code,
        message,
        maybe_written: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use agnt5_sdk_core::pb::{
        ActivationErrorDetail, ActivationUnknownOutcomeReceipt, ActivationWriteResult,
    };

    fn bytes(value: &str) -> Vec<u8> {
        value.as_bytes().to_vec()
    }

    /// A begin whose every field holds a value no other field holds, so a
    /// field mapped to the wrong place shows.
    fn begin() -> BeginFields {
        BeginFields {
            project_id: "project-1".into(),
            run_id: "run-1".into(),
            parent_activation_id: "parent-1".into(),
            kind: 3,
            stable_key: "step:load:0".into(),
            input_digest: bytes("input-digest"),
            definition_digest: bytes("definition-digest"),
            recovery_policy: 2,
            worker_session_id: "session-1".into(),
            run_authority: bytes("run-authority"),
            lease_authority: bytes("lease-authority"),
            child: Some(ChildFields {
                child_key: "child-key".into(),
                child_run_id: "child-run".into(),
                child_session_id: "child-session".into(),
                child_definition_digest: bytes("child-definition"),
                join_policy: 4,
            }),
            display_name: "load".into(),
            input_data: Some(bytes("input-data")),
            display_parent_correlation_id: Some("display-parent".into()),
        }
    }

    fn write(
        completed: Option<CompletionFields>,
        failed: Option<FailureFields>,
    ) -> StepWriteFields {
        StepWriteFields {
            begin: begin(),
            attempt: 7,
            started_at_ms: 1_700_000_000_123,
            completed,
            failed,
        }
    }

    #[test]
    fn a_write_carries_every_begin_field_where_it_belongs() {
        let converted = activation_write(write(None, None)).expect("a late begin");
        assert_eq!(converted.attempt, 7);
        assert_eq!(converted.started_at_ms, 1_700_000_000_123);
        assert!(converted.outcome.is_none(), "a late begin has no outcome");
        let begin = converted.begin.expect("the begin");
        assert_eq!(begin.project_id, "project-1");
        assert_eq!(begin.run_id, "run-1");
        assert_eq!(begin.parent_activation_id, "parent-1");
        assert_eq!(begin.kind, 3);
        assert_eq!(begin.stable_key, "step:load:0");
        assert_eq!(begin.input_digest, b"input-digest");
        assert_eq!(begin.definition_digest, b"definition-digest");
        assert_eq!(begin.recovery_policy, 2);
        assert_eq!(begin.worker_session_id, "session-1");
        assert_eq!(begin.run_authority, b"run-authority");
        assert_eq!(begin.lease_authority, b"lease-authority");
        assert_eq!(begin.display_name, "load");
        assert_eq!(begin.input_data, b"input-data");
        assert_eq!(begin.display_parent_correlation_id, "display-parent");
        let child = begin.child.expect("the child linkage");
        assert_eq!(child.child_key, "child-key");
        assert_eq!(child.child_run_id, "child-run");
        assert_eq!(child.child_session_id, "child-session");
        assert_eq!(child.child_definition_digest, b"child-definition");
        assert_eq!(child.join_policy, 4);
    }

    #[test]
    fn optional_begin_fields_default_to_empty() {
        let mut native = write(None, None);
        native.begin.child = None;
        native.begin.input_data = None;
        native.begin.display_parent_correlation_id = None;
        let begin = activation_write(native).unwrap().begin.unwrap();
        assert!(begin.child.is_none());
        assert!(begin.input_data.is_empty());
        assert!(begin.display_parent_correlation_id.is_empty());
    }

    #[test]
    fn a_completed_write_carries_its_output_digest_and_latency() {
        let converted = activation_write(write(
            Some(CompletionFields {
                output: bytes("\"done\""),
                output_digest: bytes("output-digest"),
                latency_ms: 12,
                evidence: Vec::new(),
            }),
            None,
        ))
        .unwrap();
        match converted.outcome {
            Some(activation_write::Outcome::Completed(completed)) => {
                assert_eq!(
                    completed.output,
                    Some(ActivationPayload {
                        value: Some(activation_payload::Value::InlineData(b"\"done\"".to_vec())),
                    })
                );
                assert_eq!(completed.output_digest, b"output-digest");
                assert_eq!(completed.usage.expect("usage").latency_ms, 12);
            }
            other => panic!("expected a completion, got {other:?}"),
        }
    }

    #[test]
    fn a_failed_write_carries_its_error_and_an_unknown_external_outcome() {
        let converted = activation_write(write(
            None,
            Some(FailureFields {
                error_code: "STEP_FAILED".into(),
                error_data: bytes("{\"message\":\"boom\"}"),
                retryable: true,
                latency_ms: 9,
                evidence: Vec::new(),
            }),
        ))
        .unwrap();
        match converted.outcome {
            Some(activation_write::Outcome::Failed(failed)) => {
                assert_eq!(failed.error_code, "STEP_FAILED");
                assert_eq!(
                    failed.error_data,
                    Some(ActivationPayload {
                        value: Some(activation_payload::Value::InlineData(
                            b"{\"message\":\"boom\"}".to_vec()
                        )),
                    })
                );
                assert!(failed.retryable);
                assert_eq!(failed.latency_ms, 9);
                assert_eq!(
                    failed.external_outcome_certainty,
                    ActivationExternalOutcomeCertainty::Unknown as i32
                );
            }
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    /// An evidence item whose every field holds a value no other holds.
    fn state_changes() -> EvidenceFields {
        EvidenceFields {
            evidence_type: "workflow_state_changes_v1".into(),
            payload: bytes("{\"changes\":[]}"),
            sha256: bytes("state-digest"),
        }
    }

    fn recorded_state_changes() -> ActivationEvidence {
        ActivationEvidence {
            evidence_type: "workflow_state_changes_v1".into(),
            payload: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(
                    b"{\"changes\":[]}".to_vec(),
                )),
            }),
            sha256: b"state-digest".to_vec(),
        }
    }

    #[test]
    fn a_write_carries_the_evidence_of_its_outcome() {
        let completed = activation_write(write(
            Some(CompletionFields {
                evidence: vec![state_changes()],
                ..Default::default()
            }),
            None,
        ))
        .unwrap();
        match completed.outcome {
            Some(activation_write::Outcome::Completed(completed)) => {
                assert_eq!(completed.evidence, vec![recorded_state_changes()]);
            }
            other => panic!("expected a completion, got {other:?}"),
        }

        let failed = activation_write(write(
            None,
            Some(FailureFields {
                evidence: vec![state_changes()],
                ..Default::default()
            }),
        ))
        .unwrap();
        match failed.outcome {
            Some(activation_write::Outcome::Failed(failed)) => {
                assert_eq!(failed.evidence, vec![recorded_state_changes()]);
            }
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    #[test]
    fn a_write_with_both_outcomes_is_refused_before_it_is_sent() {
        let error = activation_write(write(
            Some(CompletionFields {
                output: bytes("1"),
                output_digest: bytes("d"),
                latency_ms: 1,
                evidence: Vec::new(),
            }),
            Some(FailureFields {
                error_code: "STEP_FAILED".into(),
                error_data: bytes("{}"),
                retryable: false,
                latency_ms: 1,
                evidence: Vec::new(),
            }),
        ))
        .expect_err("both outcomes");
        assert_eq!(error.code, "INVALID_ARGUMENT");
    }

    fn result(outcome: ActivationWriteOutcome) -> ActivationWriteResult {
        ActivationWriteResult {
            outcome: outcome as i32,
            activation_id: "actv1_a".into(),
            attempt: 2,
            ..Default::default()
        }
    }

    #[test]
    fn an_unsupported_reply_says_whether_the_write_may_have_landed() {
        for maybe_written in [false, true] {
            let native = write_result(ActivationWriteReply::Unsupported {
                message: "unknown method WriteActivations".into(),
                maybe_written,
            })
            .unwrap();
            assert_eq!(native.outcome, "UNSUPPORTED");
            assert_eq!(native.maybe_written, maybe_written);
            assert_eq!(
                native.message.as_deref(),
                Some("unknown method WriteActivations")
            );
            assert!(native.decision.is_none());
        }
    }

    #[test]
    fn a_written_late_begin_carries_its_fence_offset_and_status() {
        let native = write_result(ActivationWriteReply::Result(Box::new(
            ActivationWriteResult {
                accepted_journal_offset: 18_446_744_073_709_551_615,
                status: ActivationStatus::Active as i32,
                fence_token: b"late-fence".to_vec(),
                ..result(ActivationWriteOutcome::Written)
            },
        )))
        .unwrap();
        assert_eq!(native.outcome, "WRITTEN");
        assert_eq!(native.activation_id, "actv1_a");
        assert_eq!(native.attempt, 2);
        assert_eq!(native.accepted_journal_offset, "18446744073709551615");
        assert_eq!(native.status, "ACTIVE");
        assert_eq!(
            native.fence_token.as_deref(),
            Some(b"late-fence".as_slice())
        );
        assert!(!native.maybe_written);
        assert!(native.message.is_none());
        assert!(native.error_code.is_none());
    }

    #[test]
    fn a_decided_execute_has_no_fence_and_a_decided_replay_has_its_output() {
        let execute = write_result(ActivationWriteReply::Result(Box::new(
            ActivationWriteResult {
                decision: Some(BeginActivationResponse {
                    outcome: BeginActivationOutcome::Execute as i32,
                    activation_id: "actv1_a".into(),
                    attempt: 3,
                    accepted_journal_offset: 40,
                    ..Default::default()
                }),
                ..result(ActivationWriteOutcome::Decided)
            },
        )))
        .unwrap();
        assert_eq!(execute.outcome, "DECIDED");
        let decision = execute.decision.expect("decision");
        assert_eq!(decision.kind, "EXECUTE");
        assert_eq!(decision.attempt, 3);
        assert_eq!(decision.accepted_journal_offset, "40");
        assert!(decision.fence_token.is_none());

        let replay = write_result(ActivationWriteReply::Result(Box::new(
            ActivationWriteResult {
                decision: Some(BeginActivationResponse {
                    outcome: BeginActivationOutcome::Replay as i32,
                    activation_id: "actv1_a".into(),
                    attempt: 1,
                    accepted_journal_offset: 41,
                    replay_result: Some(ActivationPayload {
                        value: Some(activation_payload::Value::InlineData(b"\"r\"".to_vec())),
                    }),
                    ..Default::default()
                }),
                ..result(ActivationWriteOutcome::Decided)
            },
        )))
        .unwrap();
        let decision = replay.decision.expect("decision");
        assert_eq!(decision.kind, "REPLAY");
        assert_eq!(decision.replay_output.as_deref(), Some(b"\"r\"".as_slice()));
    }

    #[test]
    fn an_unknown_outcome_has_the_error_it_recorded() {
        let decided = |error_data| {
            let result = write_result(ActivationWriteReply::Result(Box::new(
                ActivationWriteResult {
                    decision: Some(BeginActivationResponse {
                        outcome: BeginActivationOutcome::UnknownOutcome as i32,
                        activation_id: "actv1_a".into(),
                        unknown_outcome: Some(ActivationUnknownOutcomeReceipt {
                            error_code: "STEP_FAILED".into(),
                            error_data,
                            accepted_journal_offset: 42,
                        }),
                        ..Default::default()
                    }),
                    ..result(ActivationWriteOutcome::Decided)
                },
            )))
            .unwrap();
            result.decision.expect("decision")
        };

        let decision = decided(Some(ActivationPayload {
            value: Some(activation_payload::Value::InlineData(
                b"{\"message\":\"boom\"}".to_vec(),
            )),
        }));
        assert_eq!(decision.kind, "UNKNOWN_OUTCOME");
        assert_eq!(decision.message.as_deref(), Some("STEP_FAILED"));
        assert_eq!(decision.error_code.as_deref(), Some("STEP_FAILED"));
        assert_eq!(
            decision.error_data.as_deref(),
            Some(b"{\"message\":\"boom\"}".as_slice())
        );

        assert!(decided(None).error_data.is_none());
    }

    /// A replayed result and a final failure both return what the step changed
    /// in the workflow's state, and the worker needs it before it goes on.
    #[test]
    fn a_decision_has_the_evidence_recorded_with_its_outcome() {
        let begun = |outcome: BeginActivationOutcome| BeginActivationResponse {
            outcome: outcome as i32,
            activation_id: "actv1_a".into(),
            attempt: 1,
            replay_result: Some(ActivationPayload {
                value: Some(activation_payload::Value::InlineData(b"1".to_vec())),
            }),
            unknown_outcome: Some(ActivationUnknownOutcomeReceipt {
                error_code: "STEP_FAILED".into(),
                ..Default::default()
            }),
            replay_evidence: vec![recorded_state_changes()],
            ..Default::default()
        };
        for outcome in [
            BeginActivationOutcome::Replay,
            BeginActivationOutcome::UnknownOutcome,
        ] {
            let classic = decision_fields(activation_decision(begun(outcome)).unwrap()).unwrap();
            assert_eq!(classic.replay_evidence, vec![state_changes()]);
            let payload = format!("{:?}", state_changes().payload);
            assert!(!format!("{classic:?}").contains(&payload));

            let written = write_result(ActivationWriteReply::Result(Box::new(
                ActivationWriteResult {
                    decision: Some(begun(outcome)),
                    ..result(ActivationWriteOutcome::Decided)
                },
            )))
            .unwrap();
            assert_eq!(
                written.decision.expect("decision").replay_evidence,
                vec![state_changes()]
            );
        }
    }

    #[test]
    fn a_refused_write_names_its_code_and_the_runtimes_message() {
        let native = write_result(ActivationWriteReply::Result(Box::new(
            ActivationWriteResult {
                message: "outer".into(),
                error: Some(ActivationErrorDetail {
                    code: PbActivationErrorCode::StaleAuthority as i32,
                    message: "lease was released".into(),
                    ..Default::default()
                }),
                ..result(ActivationWriteOutcome::Refused)
            },
        )))
        .unwrap();
        assert_eq!(native.outcome, "REFUSED");
        assert_eq!(native.error_code.as_deref(), Some("STALE_AUTHORITY"));
        assert_eq!(native.message.as_deref(), Some("lease was released"));
        assert!(native.decision.is_none());
    }

    #[test]
    fn write_outcomes_keep_their_wire_names() {
        for (outcome, name) in [
            (ActivationWriteOutcome::Written, "WRITTEN"),
            (ActivationWriteOutcome::Replayed, "REPLAYED"),
            (ActivationWriteOutcome::Decided, "DECIDED"),
            (ActivationWriteOutcome::Refused, "REFUSED"),
            (ActivationWriteOutcome::Unsupported, "UNSUPPORTED"),
            (ActivationWriteOutcome::Unspecified, "UNSPECIFIED"),
        ] {
            assert_eq!(write_outcome_name(outcome as i32), name);
        }
    }

    /// sdk-core names the run, step, attempts, last cause and whether the
    /// write may have landed in the message; TypeScript gets all of it.
    #[test]
    fn an_unknown_outcome_from_the_queue_reaches_typescript_whole() {
        let message =
            "WriteActivations did not settle step `a/1` of run `run-a` after 20 attempts \
                       (last cause: RETRY: not ready); it may have been written: yes";
        let error = BridgeError::from(SdkError::Activation {
            message: message.into(),
            code: CoreErrorCode::UnknownOutcome,
            activation_id: None,
            attempt: Some(1),
        });
        let payload: serde_json::Value = serde_json::from_str(
            error
                .reason()
                .strip_prefix(NATIVE_ACTIVATION_ERROR_PREFIX)
                .expect("prefixed"),
        )
        .unwrap();
        assert_eq!(payload["code"], "UNKNOWN_OUTCOME");
        assert_eq!(payload["message"], message);
        assert_eq!(payload["attempt"], 1);
    }
}
