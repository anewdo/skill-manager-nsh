use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread;

use serde::Serialize;

use super::error::{AppError, ErrorCode, Result};
use super::model::{OperationKind, OperationProgress};

pub type JobEventSink = Arc<dyn Fn(JobEvent) + Send + Sync + 'static>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobLane {
    Transfer,
    Maintenance,
}

/// What a running job reports to the UI that started it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum JobEvent {
    Started { lane: JobLane },
    Progress { progress: OperationProgress },
    LibraryChanged,
    DeploymentChanged,
}

/// A queued job's work and the notification its cancellation owes the caller.
struct PendingJob {
    task: Box<dyn FnOnce(OperationContext) -> Result<()> + Send>,
    cancel: Box<dyn FnOnce() + Send>,
}

type PendingTask = Arc<Mutex<Option<PendingJob>>>;

type Completion<T> = Arc<Mutex<Option<Box<dyn FnOnce(Result<T>) + Send>>>>;

struct QueuedJob {
    id: String,
    control: Arc<AtomicBool>,
    sink: JobEventSink,
    task: PendingTask,
}

/// What a lane worker takes: a recorded operation, or a plain local write that
/// shares the lane's order without becoming a user-facing task.
enum LaneJob {
    Operation(QueuedJob),
    Task(Box<dyn FnOnce() -> Result<()> + Send + 'static>),
}

#[derive(Default)]
struct State {
    controls: HashMap<String, Arc<AtomicBool>>,
    pending: HashMap<String, PendingTask>,
}

struct Shared {
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct OperationQueue {
    transfer_sender: mpsc::Sender<LaneJob>,
    maintenance_sender: mpsc::Sender<LaneJob>,
    shared: Arc<Shared>,
}

#[derive(Clone)]
pub struct OperationContext {
    control: Arc<AtomicBool>,
    sink: JobEventSink,
    /// Where a transfer job submits its formal local commit.
    local_sender: mpsc::Sender<LaneJob>,
    /// True while the job runs on the local commit lane.
    local_lane: bool,
}

impl OperationQueue {
    pub fn new() -> Self {
        let (transfer_sender, transfer_receiver) = mpsc::channel::<LaneJob>();
        let (maintenance_sender, maintenance_receiver) = mpsc::channel::<LaneJob>();
        let shared = Arc::new(Shared {
            state: Mutex::new(State::default()),
        });
        spawn_worker(
            "skills-manager-transfers",
            transfer_receiver,
            shared.clone(),
            JobLane::Transfer,
            maintenance_sender.clone(),
        );
        spawn_worker(
            "skills-manager-maintenance",
            maintenance_receiver,
            shared.clone(),
            JobLane::Maintenance,
            maintenance_sender.clone(),
        );
        Self {
            transfer_sender,
            maintenance_sender,
            shared,
        }
    }

    /// Queues a job on its lane without waiting for it to run.
    ///
    /// The lane keeps FIFO order: the job starts when the work ahead of it
    /// finishes. `sink` receives the job's lifecycle events, `done` receives
    /// its result on the worker thread, and `cancel` stops it at the next
    /// cancellation checkpoint or before it starts. A queued cancellation
    /// drops the job first so its resources are released, then reports
    /// `CANCELLED` through `done`.
    pub fn submit<T: Send + 'static>(
        &self,
        kind: OperationKind,
        id: String,
        sink: JobEventSink,
        job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
        done: impl FnOnce(Result<T>) + Send + 'static,
    ) -> Result<()> {
        let control = Arc::new(AtomicBool::new(false));
        let completion: Completion<T> = Arc::new(Mutex::new(Some(Box::new(done))));
        let job_completion = completion.clone();
        let task = Box::new(move |context: OperationContext| {
            let result = catch_unwind(AssertUnwindSafe(|| job(context)))
                .unwrap_or_else(|_| Err(AppError::internal("operation panicked")));
            let done = job_completion
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(done) = done {
                done(result);
            }
            Ok(())
        });
        let cancel = Box::new(move || {
            let done = completion
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(done) = done {
                done(Err(cancelled_error()));
            }
        });
        let task: PendingTask = Arc::new(Mutex::new(Some(PendingJob { task, cancel })));
        let queued = QueuedJob {
            id: id.clone(),
            control: control.clone(),
            sink,
            task: task.clone(),
        };
        let sender = if matches!(
            kind,
            OperationKind::Delete | OperationKind::Rename | OperationKind::Deploy
        ) {
            &self.maintenance_sender
        } else {
            &self.transfer_sender
        };
        let mut state = lock_state(&self.shared);
        if state.controls.contains_key(&id) {
            return Err(AppError::new(
                ErrorCode::Conflict,
                "operation id is already in use",
            ));
        }
        state.controls.insert(id.clone(), control);
        state.pending.insert(id.clone(), task);
        if sender.send(LaneJob::Operation(queued)).is_err() {
            state.controls.remove(&id);
            state.pending.remove(&id);
            return Err(AppError::internal("operation worker is unavailable"));
        }
        Ok(())
    }

    /// Runs a local write on the maintenance lane and waits for its outcome.
    ///
    /// The lane keeps the write behind any delete or rename already queued, and
    /// ahead of the ones after it, without showing it as a user-facing task.
    pub fn run_in_maintenance<T: Send + 'static>(
        &self,
        job: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (result_sender, result_receiver) = mpsc::channel();
        let task: LaneJob = LaneJob::Task(Box::new(move || {
            let result = job();
            if result_sender.send(result).is_err() {
                return Err(AppError::internal("maintenance caller stopped waiting"));
            }
            Ok(())
        }));
        self.maintenance_sender
            .send(task)
            .map_err(|_| AppError::internal("operation worker is unavailable"))?;
        result_receiver
            .recv()
            .map_err(|_| AppError::internal("operation worker is unavailable"))?
    }

    /// Requests cancellation; a queued job never starts and a running job
    /// stops at its next checkpoint.
    pub fn cancel(&self, id: &str) -> Result<()> {
        let task = {
            let mut state = lock_state(&self.shared);
            let control = state
                .controls
                .get(id)
                .cloned()
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "operation was not found"))?;
            control.store(true, Ordering::Release);
            match state.pending.remove(id) {
                Some(task) => {
                    state.controls.remove(id);
                    Some(task)
                }
                None => None,
            }
        };
        if let Some(task) = task {
            let pending = task
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some(PendingJob { task, cancel }) = pending {
                drop(task);
                cancel();
            }
        }
        Ok(())
    }

    /// Whether an operation with this id is still queued or running.
    pub fn is_active(&self, id: &str) -> bool {
        lock_state(&self.shared).controls.contains_key(id)
    }

    /// Builds a context for a job token that runs the TSX-orchestrated flow on
    /// its own worker thread; its formal writes join the maintenance lane.
    pub fn token_context(&self, control: Arc<AtomicBool>, sink: JobEventSink) -> OperationContext {
        OperationContext {
            control,
            sink,
            local_sender: self.maintenance_sender.clone(),
            local_lane: false,
        }
    }
}

impl Default for OperationQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl OperationContext {
    pub fn check_cancelled(&self) -> Result<()> {
        if self.control.load(Ordering::Acquire) {
            Err(cancelled_error())
        } else {
            Ok(())
        }
    }

    pub fn is_cancel_requested(&self) -> bool {
        self.control.load(Ordering::Acquire)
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

    /// A context for code already executing on the maintenance lane, sharing
    /// the job's cancellation flag and event sink.
    pub fn on_maintenance_lane(&self) -> OperationContext {
        OperationContext {
            control: self.control.clone(),
            sink: self.sink.clone(),
            local_sender: self.local_sender.clone(),
            local_lane: true,
        }
    }

    /// Runs part of a transfer job on the local commit lane and waits for it.
    ///
    /// The network preparation stays where it is; only the formal file and
    /// database commit moves. A job already on the local lane runs inline,
    /// which keeps the FIFO order without waiting on itself.
    pub fn run_local<T: Send + 'static>(
        &self,
        job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let context = OperationContext {
            control: self.control.clone(),
            sink: self.sink.clone(),
            local_sender: self.local_sender.clone(),
            local_lane: true,
        };
        if self.local_lane {
            return job(context);
        }
        submit_local(&self.local_sender, context, job)
    }

    fn emit(&self, event: JobEvent) {
        (self.sink)(event);
    }
}

fn submit_local<T: Send + 'static>(
    sender: &mpsc::Sender<LaneJob>,
    context: OperationContext,
    job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (result_sender, result_receiver) = mpsc::channel();
    let task: LaneJob = LaneJob::Task(Box::new(move || {
        let result = job(context);
        let _ = result_sender.send(result);
        Ok(())
    }));
    sender
        .send(task)
        .map_err(|_| AppError::internal("local commit lane is unavailable"))?;
    result_receiver
        .recv()
        .map_err(|_| AppError::internal("local commit lane stopped"))?
}

fn spawn_worker(
    name: &'static str,
    receiver: mpsc::Receiver<LaneJob>,
    shared: Arc<Shared>,
    lane: JobLane,
    local_sender: mpsc::Sender<LaneJob>,
) {
    thread::Builder::new()
        .name(name.to_string())
        .spawn(move || {
            while let Ok(job) = receiver.recv() {
                match job {
                    LaneJob::Operation(operation) => {
                        run_operation(&shared, &local_sender, operation, lane)
                    }
                    LaneJob::Task(task) => {
                        let _ = catch_unwind(AssertUnwindSafe(task));
                    }
                }
            }
        })
        .expect("the operation worker thread must be creatable");
}

fn run_operation(
    shared: &Arc<Shared>,
    local_sender: &mpsc::Sender<LaneJob>,
    operation: QueuedJob,
    lane: JobLane,
) {
    let pending = {
        let mut state = lock_state(shared);
        state.pending.remove(&operation.id);
        let pending = operation
            .task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if operation.control.load(Ordering::Acquire) {
            state.controls.remove(&operation.id);
        }
        pending
    };
    let Some(PendingJob { task, cancel }) = pending else {
        return;
    };
    if operation.control.load(Ordering::Acquire) {
        // A queued job cancelled before it started releases its resources
        // without running, and reports CANCELLED to its caller.
        drop(task);
        cancel();
        return;
    }
    drop(cancel);
    // A panicking sink must not take the worker down or leave the id active.
    let _ = catch_unwind(AssertUnwindSafe(|| {
        (operation.sink)(JobEvent::Started { lane });
        let context = OperationContext {
            control: operation.control.clone(),
            sink: operation.sink.clone(),
            local_sender: local_sender.clone(),
            local_lane: lane == JobLane::Maintenance,
        };
        let _ = task(context);
    }));
    lock_state(shared).controls.remove(&operation.id);
}

fn lock_state(shared: &Shared) -> MutexGuard<'_, State> {
    shared
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn cancelled_error() -> AppError {
    AppError::new(ErrorCode::Cancelled, "operation was cancelled")
}

#[cfg(test)]
pub(crate) fn test_context(cancelled: bool) -> OperationContext {
    let (local_sender, _local_receiver) = mpsc::channel();
    OperationContext {
        control: Arc::new(AtomicBool::new(cancelled)),
        sink: Arc::new(|_| {}),
        local_sender,
        local_lane: true,
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::core::model::OperationProgress;
    use crate::core::test_support::run_blocking;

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

    fn recording_sink() -> (JobEventSink, Arc<Mutex<Vec<JobEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = events.clone();
        let sink: JobEventSink = Arc::new(move |event| {
            sink_events.lock().unwrap().push(event);
        });
        (sink, events)
    }

    fn wait_active(queue: &OperationQueue, id: &str) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !queue.is_active(id) {
            assert!(
                std::time::Instant::now() < deadline,
                "operation {id} was not registered"
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn executes_jobs_in_fifo_order_and_preserves_results() {
        let queue = OperationQueue::new();
        let order = Arc::new(Mutex::new(Vec::new()));
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let first_queue = queue.clone();
        let first_order = order.clone();
        let first = thread::spawn(move || {
            run_blocking(
                &first_queue,
                OperationKind::Install,
                "first".to_string(),
                Arc::new(|_| {}),
                move |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    first_order.lock().unwrap().push("first");
                    Ok("one")
                },
            )
        });
        started_rx.recv().unwrap();
        for (kind, value) in [
            (OperationKind::ApplyUpdate, "second"),
            (OperationKind::CheckUpdates, "third"),
        ] {
            let job_queue = queue.clone();
            let order = order.clone();
            thread::spawn(move || {
                run_blocking(
                    &job_queue,
                    kind,
                    value.to_string(),
                    Arc::new(|_| {}),
                    move |_| {
                        order.lock().unwrap().push(value);
                        Ok(())
                    },
                )
                .unwrap();
            });
            wait_active(&queue, value);
        }
        release_tx.send(()).unwrap();

        assert_eq!(first.join().unwrap().unwrap(), "one");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while order.lock().unwrap().len() < 3 {
            assert!(
                std::time::Instant::now() < deadline,
                "queued jobs did not finish"
            );
            thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(*order.lock().unwrap(), ["first", "second", "third"]);
    }

    #[test]
    fn submit_returns_while_the_job_waits_and_reports_through_done() {
        let queue = OperationQueue::new();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let first_queue = queue.clone();
        let first = thread::spawn(move || {
            run_blocking(
                &first_queue,
                OperationKind::Install,
                "first".to_string(),
                Arc::new(|_| {}),
                move |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                },
            )
        });
        started_rx.recv().unwrap();

        let (returned_tx, returned_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let submit_queue = queue.clone();
        thread::spawn(move || {
            submit_queue
                .submit(
                    OperationKind::Install,
                    "second".to_string(),
                    Arc::new(|_| {}),
                    |_| Ok(5),
                    move |result| {
                        let _ = done_tx.send(result);
                    },
                )
                .unwrap();
            returned_tx.send(()).unwrap();
        });
        returned_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(done_rx.try_recv().is_err());

        release_tx.send(()).unwrap();
        first.join().unwrap().unwrap();
        assert_eq!(
            done_rx
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .unwrap(),
            5
        );
    }

    #[test]
    fn duplicate_operation_id_is_rejected() {
        let queue = OperationQueue::new();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let first_queue = queue.clone();
        let first = thread::spawn(move || {
            run_blocking(
                &first_queue,
                OperationKind::Install,
                "same".to_string(),
                Arc::new(|_| {}),
                move |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                },
            )
        });
        started_rx.recv().unwrap();
        let error = queue
            .submit(
                OperationKind::Install,
                "same".to_string(),
                Arc::new(|_| {}),
                |_| Ok(()),
                |_| {},
            )
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        release_tx.send(()).unwrap();
        first.join().unwrap().unwrap();
    }

    #[test]
    fn queued_cancellation_never_runs_the_job() {
        let queue = OperationQueue::new();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let first_queue = queue.clone();
        let first = thread::spawn(move || {
            run_blocking(
                &first_queue,
                OperationKind::Install,
                "first".to_string(),
                Arc::new(|_| {}),
                move |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                },
            )
        });
        started_rx.recv().unwrap();

        let ran = Arc::new(AtomicBool::new(false));
        let job_ran = ran.clone();
        let second_queue = queue.clone();
        let second = thread::spawn(move || {
            run_blocking(
                &second_queue,
                OperationKind::CheckUpdates,
                "second".to_string(),
                Arc::new(|_| {}),
                move |_| {
                    job_ran.store(true, Ordering::Release);
                    Ok(())
                },
            )
        });
        wait_active(&queue, "second");
        queue.cancel("second").unwrap();
        assert!(!queue.is_active("second"));
        release_tx.send(()).unwrap();
        first.join().unwrap().unwrap();

        assert_eq!(
            second.join().unwrap().unwrap_err().code,
            ErrorCode::Cancelled
        );
        assert!(!ran.load(Ordering::Acquire));
    }

    #[test]
    fn running_cancellation_is_observed_and_progress_is_emitted() {
        let queue = OperationQueue::new();
        let (sink, events) = recording_sink();
        let (progress_tx, progress_rx) = mpsc::channel();
        let job_queue = queue.clone();
        let job = thread::spawn(move || {
            run_blocking(
                &job_queue,
                OperationKind::CheckUpdates,
                "check".to_string(),
                sink,
                move |context| -> Result<()> {
                    context.progress(progress("checking"))?;
                    progress_tx.send(()).unwrap();
                    loop {
                        context.check_cancelled()?;
                        thread::sleep(Duration::from_millis(2));
                    }
                },
            )
        });
        progress_rx.recv().unwrap();
        queue.cancel("check").unwrap();
        assert_eq!(job.join().unwrap().unwrap_err().code, ErrorCode::Cancelled);

        let recorded = events.lock().unwrap().clone();
        assert!(recorded.contains(&JobEvent::Started {
            lane: JobLane::Transfer
        }));
        assert!(recorded.contains(&JobEvent::Progress {
            progress: progress("checking")
        }));
    }

    #[test]
    fn failures_and_panics_become_errors_without_stopping_the_worker() {
        let queue = OperationQueue::new();
        let conflict = run_blocking(
            &queue,
            OperationKind::ApplyUpdate,
            "conflict".to_string(),
            Arc::new(|_| {}),
            |_| -> Result<()> { Err(AppError::new(ErrorCode::Conflict, "local changes")) },
        )
        .unwrap_err();
        assert_eq!(conflict.code, ErrorCode::Conflict);
        let panic = run_blocking(
            &queue,
            OperationKind::Delete,
            "panic".to_string(),
            Arc::new(|_| {}),
            |_| -> Result<()> { panic!("test panic") },
        )
        .unwrap_err();
        assert_eq!(panic.code, ErrorCode::Internal);
        let after = run_blocking(
            &queue,
            OperationKind::Rename,
            "after".to_string(),
            Arc::new(|_| {}),
            |_| Ok("still running"),
        )
        .unwrap();
        assert_eq!(after, "still running");
    }

    #[test]
    fn skill_changes_have_a_distinct_event() {
        let queue = OperationQueue::new();
        let (sink, events) = recording_sink();
        run_blocking(
            &queue,
            OperationKind::Install,
            "install".to_string(),
            sink,
            |context| {
                context.library_changed();
                Ok(())
            },
        )
        .unwrap();
        assert!(events.lock().unwrap().contains(&JobEvent::LibraryChanged));
    }

    #[test]
    fn local_writes_run_while_a_transfer_is_waiting() {
        let queue = OperationQueue::new();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let transfer_queue = queue.clone();
        let transfer = thread::spawn(move || {
            run_blocking(
                &transfer_queue,
                OperationKind::Install,
                "transfer".to_string(),
                Arc::new(|_| {}),
                move |_| {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                },
            )
        });
        started_rx.recv().unwrap();

        for kind in [
            OperationKind::Delete,
            OperationKind::Rename,
            OperationKind::Deploy,
        ] {
            let queue = queue.clone();
            let write = thread::spawn(move || {
                run_blocking(
                    &queue,
                    kind,
                    format!("write-{kind:?}"),
                    Arc::new(|_| {}),
                    |_| Ok(true),
                )
                .unwrap()
            });
            assert!(write.join().unwrap());
        }
        assert!(queue.run_in_maintenance(|| Ok(true)).unwrap());

        release_tx.send(()).unwrap();
        transfer.join().unwrap().unwrap();
    }

    #[test]
    fn a_transfer_job_commits_on_the_maintenance_lane() {
        let queue = OperationQueue::new();
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (commit_tx, commit_rx) = mpsc::channel();

        let maintenance_queue = queue.clone();
        let maintenance = thread::spawn(move || {
            maintenance_queue
                .run_in_maintenance(move || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                })
                .unwrap();
        });
        started_rx.recv().unwrap();

        let transfer_queue = queue.clone();
        let transfer = thread::spawn(move || {
            run_blocking(
                &transfer_queue,
                OperationKind::Install,
                "install".to_string(),
                Arc::new(|_| {}),
                move |context| {
                    context.run_local(move |_| {
                        commit_tx.send(()).unwrap();
                        Ok(())
                    })
                },
            )
            .unwrap();
        });
        assert!(commit_rx.recv_timeout(Duration::from_millis(100)).is_err());
        release_tx.send(()).unwrap();
        commit_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        maintenance.join().unwrap();
        transfer.join().unwrap();
    }

    #[test]
    fn cancelling_an_unknown_operation_is_not_found() {
        let queue = OperationQueue::new();
        assert_eq!(
            queue.cancel("missing").unwrap_err().code,
            ErrorCode::NotFound
        );
    }
}
