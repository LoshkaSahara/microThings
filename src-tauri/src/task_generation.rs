//! Serialize generation checks with side effects; abort obsolete futures on restart.
use futures_util::future::{AbortHandle, AbortRegistration};
use std::sync::Mutex;

#[derive(Default)]
struct Current {
    id: u64,
    stopped: bool,
    task: Option<AbortHandle>,
}

#[derive(Default)]
pub struct Generation {
    current: Mutex<Current>,
}

impl Generation {
    pub fn advance(&self) -> Result<u64, String> {
        let mut current = self
            .current
            .lock()
            .map_err(|_| "Недоступно состояние диктовки")?;
        if current.stopped {
            return Err("Приложение завершает работу".into());
        }
        current.id = current
            .id
            .checked_add(1)
            .ok_or("Исчерпаны номера сессий диктовки")?;
        if let Some(task) = current.task.take() {
            task.abort();
        }
        Ok(current.id)
    }

    pub fn run<T>(&self, id: u64, effect: impl FnOnce() -> T) -> Option<T> {
        let current = self.current.lock().ok()?;
        if current.stopped || current.id != id {
            return None;
        }
        Some(effect())
    }

    pub fn register(&self, id: u64) -> Option<AbortRegistration> {
        let mut current = self.current.lock().ok()?;
        if current.stopped || current.id != id {
            return None;
        }
        let (handle, registration) = AbortHandle::new_pair();
        if let Some(previous) = current.task.replace(handle) {
            previous.abort();
        }
        Some(registration)
    }

    pub fn stop(&self) {
        let mut current = self
            .current
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        current.stopped = true;
        if let Some(task) = current.task.take() {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};

    #[test]
    fn late_asr_error_and_hide_cannot_change_a_new_session() {
        let epoch = Arc::new(Generation::default());
        let old = epoch.advance().unwrap();
        let ready = Arc::new(Barrier::new(2));
        let clipboard = Arc::new(AtomicUsize::new(0));
        let worker = std::thread::spawn({
            let epoch = epoch.clone();
            let ready = ready.clone();
            let clipboard = clipboard.clone();
            move || {
                ready.wait();
                ready.wait();
                for _ in 0..3 {
                    assert!(epoch
                        .run(old, || clipboard.store(1, Ordering::SeqCst))
                        .is_none());
                }
            }
        });
        ready.wait();
        let next = epoch.advance().unwrap();
        epoch
            .run(next, || clipboard.store(2, Ordering::SeqCst))
            .unwrap();
        ready.wait();
        worker.join().unwrap();
        assert_eq!(clipboard.load(Ordering::SeqCst), 2);
        epoch.stop();
        assert!(epoch.run(next, || ()).is_none());
        assert!(epoch.register(next).is_none());
        assert!(epoch.advance().is_err());
    }

    #[test]
    fn restart_aborts_pending_future_and_drops_its_memory_permit() {
        let epoch = Generation::default();
        let old = epoch.advance().unwrap();
        let budget = crate::resource_limits::Budget::new(1, 1);
        let permit = budget.acquire(1).unwrap();
        let future = async move {
            let _permit = permit;
            futures_util::future::pending::<()>().await;
        };
        let task = futures_util::future::Abortable::new(future, epoch.register(old).unwrap());
        epoch.advance().unwrap();
        assert!(tauri::async_runtime::block_on(task).is_err());
        assert!(budget.acquire(1).is_ok());
    }

    #[test]
    fn restart_and_shutdown_abort_an_already_polled_background_task() {
        for shutdown in [false, true] {
            let epoch = Generation::default();
            let id = epoch.advance().unwrap();
            let budget = crate::resource_limits::Budget::new(1, 1);
            let permit = budget.acquire(1).unwrap();
            let (started, ready) = std::sync::mpsc::channel();
            let future = async move {
                let _permit = permit;
                started.send(()).unwrap();
                futures_util::future::pending::<()>().await;
            };
            let task = tauri::async_runtime::spawn(futures_util::future::Abortable::new(
                future,
                epoch.register(id).unwrap(),
            ));
            ready
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap();
            if shutdown {
                epoch.stop();
            } else {
                epoch.advance().unwrap();
            }
            assert!(tauri::async_runtime::block_on(task).unwrap().is_err());
            assert!(budget.acquire(1).is_ok());
        }
    }
}
