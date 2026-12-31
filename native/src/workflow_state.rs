//! A workflow's final state goes to the runtime through the run's own slot in
//! sdk-core. The slot names the run, its lease and the worker's session. A
//! session is replaced every hour while its runs go on, so only the slot knows
//! which one is current.
use super::Worker;
use agnt5_sdk_core::pb::{
    runtime_service_request::Operation, runtime_service_response::Result as Answer,
    service_message, EntityStateLoadRequest, EntityStateSaveRequest, RuntimeServiceRequest,
    RuntimeServiceResponse, ServiceMessage,
};
use napi::{Error, Result};
use napi_derive::napi;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::oneshot;

#[napi(object)]
pub struct WorkflowStateSnapshot {
    pub run_id: String,
    pub metadata: HashMap<String, String>,
    pub state_json: String,
}

/// The runs this worker holds, each with the way to its slot.
#[derive(Clone, Default)]
pub(crate) struct WorkflowStateSink {
    runs: Arc<Mutex<HashMap<String, RunSlot>>>,
}

struct RunSlot {
    requests: flume::Sender<ServiceMessage>,
    waiting: HashMap<String, oneshot::Sender<RuntimeServiceResponse>>,
}

/// Forgets a run's slot when its handler ends. A save still waiting for an
/// answer then fails instead of waiting for good.
pub(crate) struct OpenRun {
    sink: WorkflowStateSink,
    lease_id: String,
}

impl Drop for OpenRun {
    fn drop(&mut self) {
        self.sink.runs().remove(&self.lease_id);
    }
}

impl WorkflowStateSink {
    fn runs(&self) -> MutexGuard<'_, HashMap<String, RunSlot>> {
        self.runs.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Keep the slot of a pull run until the returned guard is dropped. A
    /// lease is granted once, so a later attempt of the run has its own.
    pub(crate) fn open(
        &self,
        metadata: &HashMap<String, String>,
        requests: flume::Sender<ServiceMessage>,
    ) -> Option<OpenRun> {
        if metadata.get("dispatch_mode").map(String::as_str) != Some("pull") {
            return None;
        }
        let lease_id = metadata
            .get("lease_id")
            .filter(|id| !id.is_empty())?
            .clone();
        let slot = RunSlot {
            requests,
            waiting: HashMap::new(),
        };
        self.runs().insert(lease_id.clone(), slot);
        Some(OpenRun {
            sink: self.clone(),
            lease_id,
        })
    }

    /// Hand the runtime's answer to the save that asked for it.
    pub(crate) fn answer(&self, response: RuntimeServiceResponse) {
        let waiting = self
            .runs()
            .values_mut()
            .find_map(|slot| slot.waiting.remove(&response.request_id));
        if let Some(waiting) = waiting {
            let _ = waiting.send(response);
        }
    }

    async fn ask(&self, run_id: &str, lease_id: &str, operation: Operation) -> Result<Answer> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (answered, answer) = oneshot::channel();
        let requests = {
            let mut runs = self.runs();
            let slot = runs
                .get_mut(lease_id)
                .ok_or_else(|| Error::from_reason("Workflow state requires an active pull run"))?;
            slot.waiting.insert(request_id.clone(), answered);
            slot.requests.clone()
        };
        let gone = || Error::from_reason("The run ended before its workflow state was saved");
        requests
            .send_async(ServiceMessage {
                message_type: Some(service_message::MessageType::RuntimeService(
                    RuntimeServiceRequest {
                        request_id,
                        run_id: run_id.to_string(),
                        operation: Some(operation),
                        ..Default::default()
                    },
                )),
                ..Default::default()
            })
            .await
            .map_err(|_| gone())?;
        let response = answer.await.map_err(|_| gone())?;
        if !response.success {
            return Err(Error::from_reason(response.error_message));
        }
        response
            .result
            .ok_or_else(|| Error::from_reason("The runtime sent an empty workflow state answer"))
    }

    async fn persist(&self, snapshot: WorkflowStateSnapshot) -> Result<()> {
        let (load, mut save) = snapshot_requests(&snapshot)?;
        let lease_id = required(&snapshot, "lease_id")?;
        let run_id = &snapshot.run_id;
        let Answer::EntityStateLoad(current) = self
            .ask(run_id, &lease_id, Operation::EntityStateLoad(load))
            .await?
        else {
            return Err(unexpected_answer());
        };
        save.expected_version = current.version;
        let Answer::EntityStateSave(_) = self
            .ask(run_id, &lease_id, Operation::EntityStateSave(save))
            .await?
        else {
            return Err(unexpected_answer());
        };
        Ok(())
    }
}

fn unexpected_answer() -> Error {
    Error::from_reason("The runtime sent another request's answer for workflow state")
}

#[napi]
impl Worker {
    /// Acknowledge a final workflow snapshot before reporting completion.
    #[napi]
    pub async fn persist_workflow_state(&self, snapshot: WorkflowStateSnapshot) -> Result<()> {
        self.workflow_state.persist(snapshot).await
    }
}

fn required(snapshot: &WorkflowStateSnapshot, key: &str) -> Result<String> {
    snapshot
        .metadata
        .get(key)
        .filter(|v| !v.is_empty())
        .cloned()
        .ok_or_else(|| Error::from_reason(format!("Workflow state requires {key}")))
}

fn snapshot_requests(
    snapshot: &WorkflowStateSnapshot,
) -> Result<(EntityStateLoadRequest, EntityStateSaveRequest)> {
    if snapshot.run_id.is_empty() || required(snapshot, "dispatch_mode")? != "pull" {
        return Err(Error::from_reason(
            "Workflow state requires an active pull run",
        ));
    }
    let state: serde_json::Value = serde_json::from_str(&snapshot.state_json)
        .map_err(|_| Error::from_reason("Workflow state must be valid JSON"))?;
    if !state.is_object() {
        return Err(Error::from_reason("Workflow state must be a JSON object"));
    }
    // Same scope priority and entity keys as Python's WorkflowEntity.
    let (scope, scope_id, entity_key) =
        if let Some(user) = snapshot.metadata.get("user_id").filter(|v| !v.is_empty()) {
            ("user", user.clone(), format!("user:{user}"))
        } else if let Some(session) = snapshot
            .metadata
            .get("session_id")
            .filter(|v| !v.is_empty() && *v != &snapshot.run_id)
        {
            let key = match snapshot
                .metadata
                .get("component_name")
                .filter(|v| !v.is_empty())
            {
                Some(component) => format!("workflow:{component}:session:{session}"),
                None => format!("session:{session}"),
            };
            ("session", session.clone(), key)
        } else {
            (
                "run",
                snapshot.run_id.clone(),
                format!("run:{}", snapshot.run_id),
            )
        };
    let load = EntityStateLoadRequest {
        entity_type: "WorkflowEntity".into(),
        entity_key: entity_key.clone(),
        scope: scope.into(),
        scope_id: scope_id.clone(),
    };
    let save = EntityStateSaveRequest {
        entity_type: "WorkflowEntity".into(),
        entity_key,
        state_json: snapshot.state_json.as_bytes().to_vec(),
        expected_version: 0,
        scope: scope.into(),
        scope_id,
    };
    Ok((load, save))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agnt5_sdk_core::pb::{EntityStateLoadResult, EntityStateSaveResult};

    fn snapshot() -> WorkflowStateSnapshot {
        WorkflowStateSnapshot {
            run_id: "run-1".into(),
            state_json: r#"{"order.stage":"receipted"}"#.into(),
            metadata: [
                ("project_id", "project-1"),
                ("dispatch_mode", "pull"),
                ("worker_id", "worker-1"),
                ("worker_session_id", "session-1"),
                ("lease_id", "lease-1"),
                ("lease_attempt", "2"),
                ("component_name", "ks_process_order"),
            ]
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect(),
        }
    }

    fn asked(message: ServiceMessage) -> RuntimeServiceRequest {
        match message.message_type {
            Some(service_message::MessageType::RuntimeService(request)) => request,
            other => panic!("expected a runtime service request, got {other:?}"),
        }
    }

    fn answered(request_id: String, result: Answer) -> RuntimeServiceResponse {
        RuntimeServiceResponse {
            request_id,
            success: true,
            result: Some(result),
            ..Default::default()
        }
    }

    // The slot fills in the session, so a save made after the worker's session
    // was replaced can't name the old one.
    #[tokio::test]
    async fn state_is_saved_through_the_runs_slot() {
        let sink = WorkflowStateSink::default();
        let (requests, slot) = flume::unbounded();
        let open = sink.open(&snapshot().metadata, requests).unwrap();
        let core = async {
            let load = asked(slot.recv_async().await.unwrap());
            assert_eq!(
                (load.run_id.as_str(), load.session_id.as_str()),
                ("run-1", "")
            );
            let Some(Operation::EntityStateLoad(read)) = load.operation else {
                panic!("expected the state to be read first");
            };
            assert_eq!(read.entity_type, "WorkflowEntity");
            assert_eq!(read.entity_key, "run:run-1");
            assert_eq!(
                (read.scope.as_str(), read.scope_id.as_str()),
                ("run", "run-1")
            );
            let current = EntityStateLoadResult {
                found: true,
                version: 4,
                ..Default::default()
            };
            sink.answer(answered(
                load.request_id.clone(),
                Answer::EntityStateLoad(current),
            ));

            let save = asked(slot.recv_async().await.unwrap());
            assert_ne!(save.request_id, load.request_id);
            let Some(Operation::EntityStateSave(write)) = save.operation else {
                panic!("expected a save");
            };
            assert_eq!(write.expected_version, 4);
            assert_eq!(write.entity_key, "run:run-1");
            assert_eq!(write.state_json, br#"{"order.stage":"receipted"}"#);
            let saved = EntityStateSaveResult { new_version: 5 };
            sink.answer(answered(save.request_id, Answer::EntityStateSave(saved)));
        };
        let (saved, ()) = tokio::join!(sink.persist(snapshot()), core);
        saved.unwrap();
        drop(open);
        assert!(sink.runs().is_empty());
    }

    #[tokio::test]
    async fn a_refused_read_fails_the_save_and_writes_nothing() {
        let sink = WorkflowStateSink::default();
        let (requests, slot) = flume::unbounded();
        let _open = sink.open(&snapshot().metadata, requests).unwrap();
        let core = async {
            let load = asked(slot.recv_async().await.unwrap());
            sink.answer(RuntimeServiceResponse {
                request_id: load.request_id,
                error_message: "entity-state fence does not match".into(),
                ..Default::default()
            });
        };
        let (saved, ()) = tokio::join!(sink.persist(snapshot()), core);
        assert!(saved.unwrap_err().reason.contains("fence"));
        assert!(slot.is_empty());
    }

    #[tokio::test]
    async fn a_save_fails_when_its_run_ends_first() {
        let sink = WorkflowStateSink::default();
        assert!(sink.persist(snapshot()).await.is_err());

        let (requests, slot) = flume::unbounded();
        let open = sink.open(&snapshot().metadata, requests).unwrap();
        let ended = async {
            slot.recv_async().await.unwrap();
            drop(open);
        };
        let (saved, ()) = tokio::join!(sink.persist(snapshot()), ended);
        assert!(saved.is_err());
    }

    #[test]
    fn only_a_pull_runs_slot_is_kept() {
        let sink = WorkflowStateSink::default();
        for (key, value) in [("dispatch_mode", "push"), ("lease_id", "")] {
            let mut metadata = snapshot().metadata;
            metadata.insert(key.into(), value.into());
            assert!(sink.open(&metadata, flume::unbounded().0).is_none());
        }
    }

    #[test]
    fn scope_priority_matches_python() {
        let mut s = snapshot();
        s.metadata
            .insert("session_id".into(), "conversation".into());
        let (load, _) = snapshot_requests(&s).unwrap();
        assert_eq!(load.scope, "session");
        assert_eq!(
            load.entity_key,
            "workflow:ks_process_order:session:conversation"
        );
        s.metadata.insert("user_id".into(), "customer".into());
        let (load, save) = snapshot_requests(&s).unwrap();
        assert_eq!(load.scope, "user");
        assert_eq!(load.entity_key, "user:customer");
        assert_eq!((save.scope, save.entity_key), (load.scope, load.entity_key));
    }

    #[test]
    fn a_push_run_or_state_that_is_no_object_is_refused() {
        let mut s = snapshot();
        s.metadata.insert("dispatch_mode".into(), "push".into());
        assert!(snapshot_requests(&s).is_err());
        for state in ["not json", "[]"] {
            let mut s = snapshot();
            s.state_json = state.into();
            assert!(snapshot_requests(&s).is_err());
        }
    }
}
