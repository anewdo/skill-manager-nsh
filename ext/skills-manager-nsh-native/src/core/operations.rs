use std::sync::Arc;

use nsh_core::prelude::JsObject;
use serde::Serialize;

use super::error::{AppError, ErrorCode, Result};
use super::model::OperationProgress;
use super::network::GithubRoutes;
use super::tasks::CancellationToken;

pub type OperationEventSink = Arc<dyn Fn(OperationEvent) + Send + Sync + 'static>;

/// What a running native primitive reports for its operation.
#[derive(Debug, Clone, PartialEq, Serialize, JsObject)]
#[serde(tag = "type", rename_all = "kebab-case")]
#[prop(tag = "type")]
pub enum OperationEvent {
    Progress {
        progress: OperationProgress,
    },
    #[prop(rename = "library-changed")]
    LibraryChanged,
    #[prop(rename = "deployment-changed")]
    DeploymentChanged,
}

/// The cancellation token and event sink handed to each primitive call of one operation.
#[derive(Clone)]
pub struct OperationContext {
    token: CancellationToken,
    sink: OperationEventSink,
    routes: GithubRoutes,
}

impl OperationContext {
    pub fn new(token: CancellationToken, sink: OperationEventSink) -> Self {
        Self {
            token,
            sink,
            routes: GithubRoutes::default(),
        }
    }

    pub(crate) fn with_routes(mut self, routes: GithubRoutes) -> Self {
        self.routes = routes;
        self
    }

    pub(crate) fn github_routes(&self) -> GithubRoutes {
        self.routes.clone()
    }

    pub fn check_cancelled(&self) -> Result<()> {
        if self.token.is_cancelled() {
            Err(cancelled_error())
        } else {
            Ok(())
        }
    }

    pub fn progress(&self, progress: OperationProgress) -> Result<()> {
        self.check_cancelled()?;
        self.emit(OperationEvent::Progress { progress });
        Ok(())
    }

    pub fn library_changed(&self) {
        self.emit(OperationEvent::LibraryChanged);
    }

    pub fn deployment_changed(&self) {
        self.emit(OperationEvent::DeploymentChanged);
    }

    /// A context whose deployment changes are reported by the caller once at the end.
    pub fn without_deployment_changed(&self) -> Self {
        let sink = self.sink.clone();
        Self::new(
            self.token.clone(),
            Arc::new(move |event| {
                if !matches!(event, OperationEvent::DeploymentChanged) {
                    sink(event);
                }
            }),
        )
        .with_routes(self.routes.clone())
    }

    fn emit(&self, event: OperationEvent) {
        (self.sink)(event);
    }
}

pub(crate) fn cancelled_error() -> AppError {
    AppError::new(ErrorCode::Cancelled, "operation was cancelled")
}

#[cfg(test)]
pub(crate) fn test_context(cancelled: bool) -> OperationContext {
    let token = CancellationToken::new();
    if cancelled {
        token.cancel();
    }
    OperationContext::new(token, Arc::new(|_| {}))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    fn progress(phase: &str) -> OperationProgress {
        OperationProgress {
            phase: phase.to_string(),
            current: None,
            total: None,
            bytes: None,
            bytes_total: None,
            detail: None,
            cancellable: true,
        }
    }

    #[test]
    fn progress_checks_cancellation_and_emits_events() {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = events.clone();
        let task = OperationContext::new(
            CancellationToken::new(),
            Arc::new(move |event| {
                sink_events.lock().unwrap().push(event);
            }),
        );

        task.progress(progress("checking")).unwrap();
        task.library_changed();
        task.deployment_changed();

        assert_eq!(
            *events.lock().unwrap(),
            vec![
                OperationEvent::Progress {
                    progress: progress("checking")
                },
                OperationEvent::LibraryChanged,
                OperationEvent::DeploymentChanged,
            ]
        );
    }

    #[test]
    fn cancelled_task_refuses_progress() {
        let task = test_context(true);

        let error = task.progress(progress("checking")).unwrap_err();

        assert_eq!(error.code, ErrorCode::Cancelled);
    }
}
