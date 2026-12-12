//! Process-wide admission and bounded provider input. Never include remote data in errors.
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::{Stream, StreamExt};

pub const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STREAM_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_SSE_FRAME_BYTES: usize = 1024 * 1024;
pub const MAX_STREAM_EVENTS: usize = 32_768;
pub const MAX_ASR_JOB_BYTES: usize = 4 * 1024 * 1024;

pub struct Budget {
    usage: Mutex<(usize, usize)>,
    max_bytes: usize,
    max_items: usize,
}

impl Budget {
    pub fn new(max_bytes: usize, max_items: usize) -> Arc<Self> {
        Arc::new(Self {
            usage: Mutex::new((0, 0)),
            max_bytes,
            max_items,
        })
    }

    pub fn acquire(self: &Arc<Self>, bytes: usize) -> Result<Permit, String> {
        let mut usage = self
            .usage
            .lock()
            .map_err(|_| "Недоступен бюджет фоновых задач")?;
        if bytes > self.max_bytes.saturating_sub(usage.0) || usage.1 >= self.max_items {
            return Err("Превышен лимит памяти или числа фоновых аудиозадач. Дождись завершения расшифровки.".into());
        }
        usage.0 += bytes;
        usage.1 += 1;
        Ok(Permit {
            budget: self.clone(),
            bytes,
        })
    }
}

pub struct Permit {
    budget: Arc<Budget>,
    bytes: usize,
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut usage = self
            .budget
            .usage
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        usage.0 -= self.bytes;
        usage.1 -= 1;
    }
}

pub fn audio_budget() -> &'static Arc<Budget> {
    static BUDGET: OnceLock<Arc<Budget>> = OnceLock::new();
    BUDGET.get_or_init(|| Budget::new(64 * 1024 * 1024, 128))
}

/// Fail immediately instead of retaining an unbounded queue of caller payloads.
pub fn request_permit() -> Result<tokio::sync::OwnedSemaphorePermit, String> {
    static REQUESTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    try_request_permit(REQUESTS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(4))))
}

fn try_request_permit(
    requests: &Arc<tokio::sync::Semaphore>,
) -> Result<tokio::sync::OwnedSemaphorePermit, String> {
    requests.clone().try_acquire_owned()
        .map_err(|_| "Одновременно разрешено не больше четырёх API-запросов. Повтори после завершения текущих.".into())
}

async fn bounded_body<S, B, E>(mut stream: S, limit: usize) -> Result<Vec<u8>, String>
where
    S: Stream<Item = Result<B, E>> + Unpin,
    B: AsRef<[u8]>,
{
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "Не удалось прочитать ответ API")?;
        let bytes = chunk.as_ref();
        if bytes.len() > limit.saturating_sub(body.len()) {
            return Err("Ответ API превышает допустимый размер".into());
        }
        body.extend_from_slice(bytes);
    }
    Ok(body)
}

pub async fn response_text(response: reqwest::Response) -> Result<String, String> {
    if response
        .content_length()
        .is_some_and(|size| size > MAX_RESPONSE_BYTES as u64)
    {
        return Err("Ответ API превышает допустимый размер".into());
    }
    let bytes = bounded_body(response.bytes_stream(), MAX_RESPONSE_BYTES).await?;
    String::from_utf8(bytes).map_err(|_| "Ответ API содержит некорректный UTF-8".into())
}

#[derive(Default)]
pub struct StreamBudget {
    received: usize,
    frames: usize,
    emissions: usize,
    emitted_bytes: usize,
}

impl StreamBudget {
    pub fn frame(&mut self, frame: &[u8]) -> Result<(), String> {
        Self::check_frame(frame)?;
        if self.frames >= MAX_STREAM_EVENTS {
            return Err("Поток API содержит слишком много событий".into());
        }
        self.frames += 1;
        Ok(())
    }

    pub fn emit(&mut self, text: &str) -> Result<(), String> {
        if self.emissions >= MAX_STREAM_EVENTS
            || text.len() > MAX_STREAM_BYTES.saturating_sub(self.emitted_bytes)
        {
            return Err("Превышен лимит фрагментов ответа API".into());
        }
        self.emissions += 1;
        self.emitted_bytes += text.len();
        Ok(())
    }
    pub fn receive(&mut self, buffer: &mut Vec<u8>, chunk: &[u8]) -> Result<(), String> {
        if chunk.len() > MAX_STREAM_BYTES.saturating_sub(self.received) {
            return Err("Поток API превышает допустимый размер".into());
        }
        self.received += chunk.len();
        buffer.extend_from_slice(chunk);
        Ok(())
    }

    pub fn check_frame(frame: &[u8]) -> Result<(), String> {
        if frame.len() > MAX_SSE_FRAME_BYTES {
            Err("Событие SSE превышает допустимый размер".into())
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_budget_counts_queued_and_inflight_jobs_until_drop() {
        let budget = Budget::new(12, 2);
        let first = budget.acquire(8).unwrap();
        let inflight = budget.acquire(4).unwrap();
        assert!(budget.acquire(1).is_err());
        drop(first);
        assert!(budget.acquire(9).is_err());
        let last = budget.acquire(8).unwrap();
        assert!(budget.acquire(0).is_err());
        drop(inflight);
        drop(last);
        assert!(budget.acquire(12).is_ok());
    }

    #[test]
    fn streamed_body_stops_at_limit_without_reading_remaining_chunks() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let polled = AtomicUsize::new(0);
        let chunks = futures_util::stream::iter((0..100).map(|_| {
            polled.fetch_add(1, Ordering::SeqCst);
            Ok::<_, ()>(vec![b'x'; 4])
        }));
        assert!(tauri::async_runtime::block_on(bounded_body(chunks, 8)).is_err());
        assert_eq!(polled.load(Ordering::SeqCst), 3);
        let valid = futures_util::stream::iter([Ok::<_, ()>(b"text".to_vec())]);
        assert_eq!(
            tauri::async_runtime::block_on(bounded_body(valid, 4)).unwrap(),
            b"text"
        );
    }

    #[test]
    fn declared_oversized_http_response_is_rejected_before_body_read() {
        use std::io::{Read, Write};
        use std::time::{Duration, Instant};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let (finished, rejected) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(_) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("Synthetic loopback unavailable: {error}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            socket
                .set_write_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            // A TCP read need not contain the whole request. Drain the headers
            // before replying, including when Windows splits their delivery.
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") {
                assert!(headers.len() < 8192, "Synthetic request headers too large");
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                headers.push(byte[0]);
            }
            assert!(headers.starts_with(b"GET / HTTP/1.1\r\n"));
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_RESPONSE_BYTES + 1
            );
            socket.write_all(response.as_bytes()).unwrap();
            // Keep the connection alive without sending a body. Successful
            // rejection must not depend on EOF or a truncated-body error.
            rejected.recv_timeout(Duration::from_secs(3)).unwrap();
        });
        let result = tauri::async_runtime::block_on(async {
            // Test fixture only: never route synthetic loopback traffic through
            // a machine's proxy or negotiate a protocol the mock cannot speak.
            let response = reqwest::Client::builder()
                .no_proxy()
                .http1_only()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
                .get(format!("http://{address}/"))
                .send()
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(1), response_text(response)).await
        });
        finished.send(()).unwrap();
        server.join().unwrap();
        assert_eq!(
            result
                .expect("Size rejection must not wait for the body")
                .unwrap_err(),
            "Ответ API превышает допустимый размер"
        );
    }

    #[test]
    fn sse_limits_cover_unterminated_frames_and_discarded_reasoning() {
        let mut budget = StreamBudget::default();
        let mut buffer = Vec::new();
        budget
            .receive(&mut buffer, &vec![b'x'; MAX_SSE_FRAME_BYTES + 1])
            .unwrap();
        assert!(StreamBudget::check_frame(&buffer).is_err());
        buffer.clear();
        while budget.received < MAX_STREAM_BYTES {
            let size = (MAX_STREAM_BYTES - budget.received).min(4096);
            budget.receive(&mut buffer, &vec![b'x'; size]).unwrap();
            buffer.clear();
        }
        assert!(budget.receive(&mut buffer, b"x").is_err());
        assert!(buffer.is_empty());
        let mut events = StreamBudget::default();
        for _ in 0..MAX_STREAM_EVENTS {
            events.frame(b"data:x").unwrap();
            events.emit("x").unwrap();
        }
        assert!(events.frame(b"data:x").is_err());
        assert!(events.emit("x").is_err());
    }

    #[test]
    fn polish_timeout_releases_request_and_audio_permits_without_detached_task() {
        let requests = Arc::new(tokio::sync::Semaphore::new(1));
        let budget = Budget::new(1, 1);
        let request = try_request_permit(&requests).unwrap();
        assert!(try_request_permit(&requests).is_err());
        let audio = budget.acquire(1).unwrap();
        tauri::async_runtime::block_on(async {
            let task = async move {
                let _request = request;
                let _audio = audio;
                futures_util::future::pending::<()>().await;
            };
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(5), task)
                    .await
                    .is_err()
            );
        });
        assert!(try_request_permit(&requests).is_ok());
        assert!(budget.acquire(1).is_ok());
    }
}
