//! One runtime shared by command workers, audio collectors and background tasks.
use std::{future::Future, sync::LazyLock};
use tokio::{runtime::Runtime, task::JoinHandle};
static RUNTIME: LazyLock<Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("native async runtime")
});

pub fn block_on<F: Future>(task: F) -> F::Output {
    RUNTIME.block_on(task)
}
pub fn spawn<F: Future + Send + 'static>(task: F) -> JoinHandle<F::Output>
where
    F::Output: Send + 'static,
{
    RUNTIME.spawn(task)
}
pub fn spawn_blocking<F: FnOnce() -> T + Send + 'static, T: Send + 'static>(
    task: F,
) -> JoinHandle<T> {
    RUNTIME.spawn_blocking(task)
}
