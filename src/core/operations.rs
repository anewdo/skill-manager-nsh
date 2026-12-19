use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

use super::error::{AppError, ErrorCode, Result};
use super::model::OperationProgress;

pub type JobEventSink = Arc<dyn Fn(JobEvent) + Send + Sync + 'static>;

/// What a running native primitive reports to the TSX flow that started it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum JobEvent {
    Progress { progress: OperationProgress },
    LibraryChanged,
    DeploymentChanged,
}

/// The cancellation flag and event sink shared by one TSX operation's primitives.
#[derive(Clone)]
pub struct OperationContext {
    control: Arc<AtomicBool>,
    sink: JobEventSink,
}

impl OperationContext {
    pub fn new(control: Arc<AtomicBool>, sink: JobEventSink) -> Self {
        Self { control, sink }
    }

    pub fn check_cancelled(&self) -> Result<()> {
        if self.control.load(Ordering::Acquire) {
            Err(cancelled_error())
        } else {
            Ok(())
        }
    }

    pub fn progress(&self, progress: OperationProgress) -> Result<()> {
        self.check_cancelled()?;
        self.emit(JobEvent::Progress { progress });
        Ok(())
    }

    pub fn library_changed(&self) {
        self.emit(JobEvent::LibraryChanged);
    }

    pub fn deployment_changed(&self) {
        self.emit(JobEvent::DeploymentChanged);
    }

    fn emit(&self, event: JobEvent) {
        (self.sink)(event);
    }
}

pub(crate) fn cancelled_error() -> AppError {
    AppError::new(ErrorCode::Cancelled, "operation was cancelled")
}

#[cfg(test)]
pub(crate) fn test_context(cancelled: bool) -> OperationContext {
    OperationContext::new(Arc::new(AtomicBool::new(cancelled)), Arc::new(|_| {}))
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
        let context = OperationContext::new(
            Arc::new(AtomicBool::new(false)),
            Arc::new(move |event| {
                sink_events.lock().unwrap().push(event);
            }),
        );

        context.progress(progress("checking")).unwrap();
        context.library_changed();
        context.deployment_changed();

        assert_eq!(
            *events.lock().unwrap(),
            vec![
                JobEvent::Progress {
                    progress: progress("checking")
                },
                JobEvent::LibraryChanged,
                JobEvent::DeploymentChanged,
            ]
        );
    }

    #[test]
    fn cancelled_context_refuses_progress() {
        let context = test_context(true);

        let error = context.progress(progress("checking")).unwrap_err();

        assert_eq!(error.code, ErrorCode::Cancelled);
    }
}
