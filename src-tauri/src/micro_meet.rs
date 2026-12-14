// microMeet — модуль заметок со встреч внутри microThings.
// Запись аудио — локально (2 трека: микрофон + система, WAV PCM 16 кГц mono).
// Расшифровка ({BASE}/audio/transcriptions) и сводки (через общий слой провайдеров
// ai_providers: OpenAI, Claude, OpenAI-формат) — как в microChat. БД — SQLite (meetings.db).

use crate::host::{AppHandle, State};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use crate::ai_providers::{self, ChatApiMessage};
use crate::micro_meet_audio::{
    self, AudioCaptureWorker, AudioChunker, TrackKind, MEET_SAMPLE_RATE,
};

pub const DEFAULT_SUMMARY_MODEL: &str = "GLM-5.3-Flash";
pub const MEET_EVENT: &str = "micromeet-event";

// ===== Настройки =====

#[derive(Clone, Debug)]
pub struct MeetSettings {
    pub provider_id: String,
    pub chunk_seconds: f64,
    pub language: String,
    pub transcription_mode: String,
    pub summary_model: String,
    pub system_prompt: String,
    pub transcription_model: String,
    pub keep_recordings: bool,
    pub storage_dir: String,
    /// Friendly name микрофона (пусто = системное устройство по умолчанию).
    pub microphone_device: String,
    /// Friendly name устройства вывода для loopback-записи системного звука.
    pub system_device: String,
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    crate::portable::config_dir(app)
        .map(|dir| dir.join("settings.json"))
        .map_err(|error| format!("Не удалось определить каталог настроек: {error}"))
}

fn load_settings_value(app: &AppHandle) -> Value {
    crate::load_settings(app.clone()).unwrap_or_else(|_| json!({}))
}

fn meet_settings_value(app: &AppHandle) -> Value {
    load_settings_value(app)
        .get("microMeet")
        .cloned()
        .unwrap_or_else(|| json!({}))
}

fn read_meet_settings(app: &AppHandle) -> MeetSettings {
    let raw = meet_settings_value(app);
    MeetSettings {
        provider_id: raw
            .get("providerId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        chunk_seconds: raw
            .get("chunkSeconds")
            .and_then(Value::as_f64)
            .map(|v| v.clamp(5.0, 15.0))
            .unwrap_or(8.0),
        language: raw
            .get("language")
            .and_then(Value::as_str)
            .unwrap_or("auto")
            .to_string(),
        transcription_mode: raw
            .get("transcriptionMode")
            .and_then(Value::as_str)
            .unwrap_or("server")
            .to_string(),
        system_prompt: raw
            .get("systemPrompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        summary_model: raw
            .get("summaryModel")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .unwrap_or(DEFAULT_SUMMARY_MODEL)
            .to_string(),
        transcription_model: raw
            .get("transcriptionModel")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        keep_recordings: raw
            .get("keepRecordings")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        storage_dir: raw
            .get("storageDir")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        microphone_device: raw
            .get("microphoneDevice")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        system_device: raw
            .get("systemDevice")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
    }
}

// ===== Провайдеры ИИ (общий реестр с microChat) =====

/// Найти провайдера в общем реестре settings.providers.
/// Возвращает (тип, base_url).
fn resolve_provider(app: &AppHandle, provider_id: &str) -> Result<(String, String), String> {
    let shared = load_settings_value(app);
    let provider = shared
        .get("providers")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(provider_id))
        })
        .ok_or_else(|| {
            "Провайдер не найден. Добавь его в Настройки → Общие и выбери на вкладке microMeet → Запись.".to_string()
        })?;
    let provider_type = provider
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let base_url = provider
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok((provider_type, base_url))
}

/// Готовность расшифровки: серверный режим + провайдер с ключом + не Claude
/// (Anthropic API не принимает аудио в /audio/transcriptions).
fn transcription_ready(app: &AppHandle, settings: &MeetSettings) -> bool {
    if settings.transcription_mode != "server" || settings.provider_id.is_empty() {
        return false;
    }
    match resolve_provider(app, &settings.provider_id) {
        Ok((provider_type, _)) if provider_type != "claude" => {
            ai_providers::provider_api_key(&settings.provider_id)
                .map(|key| key.is_some() || !ai_providers::provider_requires_key(&provider_type))
                .unwrap_or(false)
        }
        _ => false,
    }
}

// ===== БД =====

static DB: OnceLock<Mutex<rusqlite::Connection>> = OnceLock::new();
static FTS_AVAILABLE: AtomicBool = AtomicBool::new(false);

fn db(app: &AppHandle) -> &'static Mutex<rusqlite::Connection> {
    DB.get_or_init(|| {
        let opened = crate::portable::data_dir(app).and_then(|dir| {
            let dir = dir.join("micromeet");
            fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
            rusqlite::Connection::open(dir.join("meetings.db")).map_err(|error| error.to_string())
        });
        let conn = match opened {
            Ok(conn) => conn,
            Err(error) => {
                eprintln!("[microMeet][DB] Не удалось открыть meetings.db: {error}");
                // Фолбэк: временная БД в памяти, чтобы приложение не падало.
                rusqlite::Connection::open_in_memory().expect("sqlite in-memory must work")
            }
        };
        let mut conn = conn;
        if let Err(error) = init_schema(&mut conn) {
            eprintln!("[microMeet][DB] Ошибка инициализации схемы: {error}");
        }
        Mutex::new(conn)
    })
}

fn init_schema(conn: &mut rusqlite::Connection) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS meetings (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            folder TEXT NOT NULL DEFAULT 'work',
            status TEXT NOT NULL DEFAULT 'recording',
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER,
            duration_sec REAL NOT NULL DEFAULT 0,
            source_app TEXT NOT NULL DEFAULT '',
            summary_json TEXT,
            summary_raw TEXT,
            my_notes TEXT NOT NULL DEFAULT '',
            last_error TEXT
        );
        CREATE TABLE IF NOT EXISTS transcript_lines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            meeting_id TEXT NOT NULL,
            t_start_sec REAL NOT NULL,
            speaker TEXT NOT NULL,
            text TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_transcript_meeting ON transcript_lines(meeting_id, t_start_sec);
        CREATE TABLE IF NOT EXISTS tracks (
            meeting_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            path TEXT NOT NULL,
            PRIMARY KEY (meeting_id, kind)
        );
        CREATE TABLE IF NOT EXISTS tag_registry (value TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS person_registry (value TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS meeting_tags (meeting_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (meeting_id, tag));
        CREATE TABLE IF NOT EXISTS meeting_people (meeting_id TEXT NOT NULL, person TEXT NOT NULL, PRIMARY KEY (meeting_id, person));
        CREATE TABLE IF NOT EXISTS meeting_steps (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            meeting_id TEXT NOT NULL,
            owner_name TEXT NOT NULL DEFAULT 'Я',
            task TEXT NOT NULL,
            done INTEGER NOT NULL DEFAULT 0,
            source TEXT NOT NULL DEFAULT 'user',
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_steps_meeting ON meeting_steps(meeting_id, sort_order, id);
        "#,
    )
    .map_err(|e| e.to_string())?;
    // Миграция: старые личные заметки (textarea «Мои заметки») становятся личными
    // шагами в общем списке «Следующие шаги» — отдельной вкладки/карточки больше нет.
    migrate_my_notes_to_steps(&tx);
    // FTS5 для поиска по расшифровкам; при недоступности — фолбэк на LIKE.
    match tx.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(text, meeting_id UNINDEXED);",
    ) {
        Ok(()) => FTS_AVAILABLE.store(true, Ordering::Release),
        Err(error) => eprintln!("[microMeet][DB] FTS5 недоступен, поиск по LIKE: {error}"),
    }
    tx.commit().map_err(|e| e.to_string())?;
    // Восстановление встреч, оборванных незавершённым shutdown.
    recover_interrupted_meetings(conn);
    // Чистим галлюцинации ASR («Субтитры сделал DimaTorzok» и т.п.), записанные
    // старыми версиями: они никогда не содержат полезной речи.
    prune_artifact_transcript_lines(conn);
    Ok(())
}

/// Известные галлюцинации Whisper/ASR (субтитры-мемы и завершающие фразы).
/// Сопоставление по нижнему регистру; подстроки подобраны так, чтобы не
/// зависеть от регистра первой буквы («Субтитры сделал…» / «субтитры сделал…»).
const ASR_ARTIFACTS: &[&str] = &[
    "субтитры сделал",
    "субтитры делал",
    "субтитры от",
    "субтитры:",
    "субтитры подготовил",
    "субтитры готовил",
    "subtitles made",
    "subtitles by",
    "продолжение следует",
    "to be continued",
    "приятного просмотра",
    "enjoy the video",
    "спасибо за просмотр",
    "спасибо за внимание",
    "спасибо, что смотрели",
    "спасибо за лайк",
    "thanks for watching",
    "подписывайтесь на канал",
    "подписаться на канал",
    "subscribe to the channel",
    "like and subscribe",
    "ставьте лайки",
    "поставь лайк",
    "смотрите также",
    "рекомендую посмотреть",
    "see you in the next",
    "see you next time",
    "до встречи в следующем",
    "до новых встреч",
];

/// Вырезает артефакты распознавания (галлюцинации Whisper вроде «Субтитры подготовил…»).
/// Артефактные предложения удаляются, остальной текст сохраняется; если текст
/// целиком состоит из артефактов — возвращается пустая строка.
pub(crate) fn clean_transcript_text(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_lowercase();
    if !ASR_ARTIFACTS
        .iter()
        .any(|artifact| lower.contains(artifact))
    {
        return trimmed.to_string();
    }
    // Артефакт обычно занимает весь чанк или прилипает последним предложением —
    // режем на предложения и выбрасываем только заражённые.
    let kept: Vec<&str> = trimmed
        .split(['.', '!', '?', '…', ';', '\n'])
        .filter(|sentence| {
            let sentence = sentence.trim();
            if sentence.is_empty() {
                return false;
            }
            let sentence_lower = sentence.to_lowercase();
            !ASR_ARTIFACTS
                .iter()
                .any(|artifact| sentence_lower.contains(artifact))
        })
        .collect();
    if kept.is_empty() {
        return String::new();
    }
    let mut cleaned = kept.join(". ");
    if !cleaned.ends_with(['.', '!', '?']) {
        cleaned.push('.');
    }
    cleaned
}

/// Разовая чистка уже сохранённых артефактов (старые встречи).
fn prune_artifact_transcript_lines(conn: &mut rusqlite::Connection) {
    for artifact in ASR_ARTIFACTS {
        // Первый символ артефакта не включаем в шаблон: SQLite LIKE
        // регистрозависим для кириллицы, а артефакт может начинаться
        // и с заглавной («Субтитры сделал…»).
        let needle = artifact.chars().skip(1).collect::<String>();
        if needle.is_empty() {
            continue;
        }
        let pattern = format!("%{needle}%");
        if let Err(error) = conn.execute(
            "DELETE FROM transcript_lines WHERE text LIKE ?1",
            rusqlite::params![pattern],
        ) {
            eprintln!("[microMeet][DB] чистка артефактов ({artifact}): {error}");
        }
        if FTS_AVAILABLE.load(Ordering::Acquire) {
            let _ = conn.execute(
                "DELETE FROM transcript_fts WHERE text LIKE ?1",
                rusqlite::params![pattern],
            );
        }
    }
}

fn migrate_my_notes_to_steps(tx: &rusqlite::Transaction<'_>) {
    let rows: Vec<(String, String)> = match tx.prepare(
        "SELECT id, my_notes FROM meetings WHERE my_notes IS NOT NULL AND TRIM(my_notes) <> ''",
    ) {
        Ok(mut stmt) => match stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) {
            Ok(rows) => rows.filter_map(Result::ok).collect(),
            Err(_) => return,
        },
        Err(_) => return,
    };
    let now = chrono::Utc::now().timestamp_millis();
    for (id, notes) in rows {
        let notes = notes.trim();
        if notes.is_empty() {
            continue;
        }
        let _ = tx.execute(
            "INSERT INTO meeting_steps (meeting_id, owner_name, task, done, source, sort_order, created_at_ms, updated_at_ms) \
             VALUES (?1, 'Я', ?2, 0, 'user', 0, ?3, ?3)",
            rusqlite::params![id, notes, now],
        );
        let _ = tx.execute(
            "UPDATE meetings SET my_notes = '' WHERE id = ?1",
            rusqlite::params![id],
        );
        eprintln!("[microMeet][DB] заметки встречи {id} перенесены в личные шаги");
    }
}

fn recover_interrupted_meetings(conn: &rusqlite::Connection) {
    let interrupted: Vec<(String, i64, Option<i64>)> = {
        let mut stmt = match conn.prepare(
            "SELECT id, started_at_ms, ended_at_ms FROM meetings WHERE status = 'recording'",
        ) {
            Ok(stmt) => stmt,
            Err(_) => return,
        };
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        });
        match rows {
            Ok(rows) => rows.filter_map(Result::ok).collect(),
            Err(_) => return,
        }
    };
    for (id, started_at_ms, ended_at_ms) in interrupted {
        // Длительность восстанавливаем по фактическому размеру WAV-треков.
        let track_paths: Vec<String> = {
            let mut stmt = match conn.prepare("SELECT path FROM tracks WHERE meeting_id = ?1") {
                Ok(stmt) => stmt,
                Err(_) => continue,
            };
            let rows = match stmt.query_map(rusqlite::params![id], |row| row.get::<_, String>(0)) {
                Ok(rows) => rows,
                Err(_) => continue,
            };
            rows.filter_map(Result::ok).collect()
        };
        let mut max_seconds = 0f64;
        for path in track_paths {
            if let Ok(meta) = fs::metadata(&path) {
                let data = meta.len().saturating_sub(44);
                max_seconds = max_seconds.max(data as f64 / 2.0 / MEET_SAMPLE_RATE as f64);
            }
        }
        let ended = ended_at_ms.unwrap_or_else(|| started_at_ms + (max_seconds * 1000.0) as i64);
        let status = if max_seconds > 0.0 {
            "transcribing"
        } else {
            "failed"
        };
        let error = if max_seconds > 0.0 {
            "Запись не была корректно завершена — аудио сохранено, расшифровка прервана."
        } else {
            "Запись прервана без аудиоданных."
        };
        let _ = conn.execute(
            "UPDATE meetings SET status = ?2, ended_at_ms = ?3, duration_sec = ?4, last_error = ?5 WHERE id = ?1",
            rusqlite::params![id, status, ended, max_seconds, error],
        );
    }
}

// ===== DTO =====

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSummary {
    pub id: String,
    pub title: String,
    pub folder: String,
    pub status: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub duration_sec: f64,
    pub source_app: String,
    pub tags: Vec<String>,
    pub people: Vec<String>,
    pub transcript_count: i64,
    pub has_summary: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptLineDto {
    pub t_start_sec: f64,
    pub speaker: String,
    pub text: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TrackDto {
    pub kind: String,
    pub path: String,
    pub exists: bool,
}

/// Шаг встречи: AI-шаги берутся из summary_json.steps, личные — из meeting_steps.
/// id — строковый идентификатор вида `ai-<index>` / `user-<rowid>`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StepDto {
    pub id: String,
    pub owner: String,
    pub task: String,
    pub done: bool,
    pub source: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetail {
    pub id: String,
    pub title: String,
    pub folder: String,
    pub status: String,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub duration_sec: f64,
    pub source_app: String,
    pub tags: Vec<String>,
    pub people: Vec<String>,
    pub transcript: Vec<TranscriptLineDto>,
    pub summary: Option<Value>,
    pub summary_raw: Option<String>,
    pub my_notes: String,
    pub steps: Vec<StepDto>,
    pub last_error: Option<String>,
    pub tracks: Vec<TrackDto>,
}

fn meeting_tags(conn: &rusqlite::Connection, id: &str) -> Vec<String> {
    let mut stmt =
        match conn.prepare("SELECT tag FROM meeting_tags WHERE meeting_id = ?1 ORDER BY tag") {
            Ok(stmt) => stmt,
            Err(_) => return Vec::new(),
        };
    let result = match stmt.query_map(rusqlite::params![id], |row| row.get::<_, String>(0)) {
        Ok(rows) => rows.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    };
    result
}

fn meeting_people(conn: &rusqlite::Connection, id: &str) -> Vec<String> {
    let mut stmt = match conn
        .prepare("SELECT person FROM meeting_people WHERE meeting_id = ?1 ORDER BY person")
    {
        Ok(stmt) => stmt,
        Err(_) => return Vec::new(),
    };
    let result = match stmt.query_map(rusqlite::params![id], |row| row.get::<_, String>(0)) {
        Ok(rows) => rows.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    };
    result
}

/// AI-шаги из summary_json.steps + личные шаги из meeting_steps.
fn meeting_steps(conn: &rusqlite::Connection, id: &str, summary: Option<&Value>) -> Vec<StepDto> {
    let mut steps = Vec::new();
    if let Some(items) = summary
        .and_then(|s| s.get("steps"))
        .and_then(Value::as_array)
    {
        for (index, item) in items.iter().enumerate() {
            let task = item
                .get("task")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if task.is_empty() {
                continue;
            }
            steps.push(StepDto {
                id: format!("ai-{index}"),
                owner: item
                    .get("who")
                    .and_then(Value::as_str)
                    .unwrap_or("—")
                    .to_string(),
                task: task.to_string(),
                done: item.get("done").and_then(Value::as_bool).unwrap_or(false),
                source: "ai".into(),
            });
        }
    }
    let mut stmt = match conn.prepare(
        "SELECT id, owner_name, task, done FROM meeting_steps WHERE meeting_id = ?1 AND source = 'user' ORDER BY sort_order, id",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return steps,
    };
    let result = stmt.query_map(rusqlite::params![id], |row| {
        Ok(StepDto {
            id: format!("user-{}", row.get::<_, i64>(0)?),
            owner: row.get(1)?,
            task: row.get(2)?,
            done: row.get::<_, i64>(3)? != 0,
            source: "user".into(),
        })
    });
    if let Ok(rows) = result {
        steps.extend(rows.filter_map(Result::ok));
    }
    steps
}

fn meeting_summary_from_row(
    conn: &rusqlite::Connection,
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<MeetingSummary> {
    let id: String = row.get(0)?;
    let tags = meeting_tags(conn, &id);
    let people = meeting_people(conn, &id);
    Ok(MeetingSummary {
        transcript_count: row.get(9)?,
        id,
        title: row.get(1)?,
        folder: row.get(2)?,
        status: row.get(3)?,
        started_at_ms: row.get(4)?,
        ended_at_ms: row.get(5)?,
        duration_sec: row.get(6)?,
        source_app: row.get(7)?,
        // «Готово» = есть сводка (структурированная или сырая); расшифровка без
        // сводки — это ещё не «готово». Колонка 9 — COUNT (i64), сводка-сырец — 10.
        has_summary: row.get::<_, Option<String>>(8)?.is_some()
            || row.get::<_, Option<String>>(10)?.is_some(),
        tags,
        people,
    })
}

const MEETING_SUMMARY_QUERY: &str = r#"
    SELECT m.id, m.title, m.folder, m.status, m.started_at_ms, m.ended_at_ms, m.duration_sec, m.source_app, m.summary_json,
        (SELECT COUNT(*) FROM transcript_lines t WHERE t.meeting_id = m.id),
        m.summary_raw
    FROM meetings m
"#;

fn list_meetings_internal(conn: &rusqlite::Connection) -> Vec<MeetingSummary> {
    let mut stmt = match conn.prepare(&format!(
        "{MEETING_SUMMARY_QUERY} ORDER BY m.started_at_ms DESC"
    )) {
        Ok(stmt) => stmt,
        Err(_) => return Vec::new(),
    };
    let result = match stmt.query_map([], |row| meeting_summary_from_row(conn, row)) {
        Ok(rows) => rows.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    };
    result
}

// ===== Сессия записи =====

pub struct TranscribeJob {
    pub meeting_id: String,
    pub speaker: String,
    pub offset_sec: f64,
    pub wav: Vec<u8>,
}

struct LeasedTranscribeJob {
    job: TranscribeJob,
    _memory: crate::resource_limits::Permit,
}

impl std::ops::Deref for LeasedTranscribeJob {
    type Target = TranscribeJob;
    fn deref(&self) -> &Self::Target {
        &self.job
    }
}

pub struct TranscribeQueue {
    jobs: Mutex<VecDeque<LeasedTranscribeJob>>,
    budget: Arc<crate::resource_limits::Budget>,
    failed: AtomicBool,
    available: Condvar,
    drained: Condvar,
    pending: AtomicUsize,
    total: AtomicUsize,
    shutdown: AtomicBool,
}

impl TranscribeQueue {
    fn new() -> Self {
        Self::with_budget(crate::resource_limits::audio_budget().clone())
    }

    fn with_budget(budget: Arc<crate::resource_limits::Budget>) -> Self {
        Self {
            jobs: Mutex::new(VecDeque::new()),
            budget,
            failed: AtomicBool::new(false),
            available: Condvar::new(),
            drained: Condvar::new(),
            pending: AtomicUsize::new(0),
            total: AtomicUsize::new(0),
            shutdown: AtomicBool::new(false),
        }
    }

    fn push(&self, job: TranscribeJob) -> Result<(), String> {
        let result = (|| {
            let mut jobs = self
                .jobs
                .lock()
                .map_err(|_| "Недоступна очередь расшифровки")?;
            if self.shutdown.load(Ordering::Acquire) {
                return Err("Очередь расшифровки уже остановлена".into());
            }
            if job.wav.len() > crate::resource_limits::MAX_ASR_JOB_BYTES {
                return Err("Аудиочанк превышает допустимый размер".into());
            }
            let memory = self.budget.acquire(job.wav.len())?;
            self.pending.fetch_add(1, Ordering::SeqCst);
            self.total.fetch_add(1, Ordering::SeqCst);
            jobs.push_back(LeasedTranscribeJob {
                job,
                _memory: memory,
            });
            self.available.notify_one();
            Ok(())
        })();
        if result.is_err() {
            self.failed.store(true, Ordering::Release);
        }
        result
    }

    /// None — очередь пуста и прилетел shutdown: воркер завершается.
    fn pop(&self) -> Option<LeasedTranscribeJob> {
        let mut jobs = match self.jobs.lock() {
            Ok(guard) => guard,
            Err(_) => return None,
        };
        loop {
            if let Some(job) = jobs.pop_front() {
                return Some(job);
            }
            if self.shutdown.load(Ordering::Acquire) {
                return None;
            }
            match self.available.wait(jobs) {
                Ok(guard) => jobs = guard,
                Err(_) => return None,
            }
        }
    }

    fn complete(&self) {
        // The condition and notification share the waiter's mutex: otherwise
        // completion can occur between its predicate check and wait().
        let _jobs = self
            .jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.pending.fetch_sub(1, Ordering::SeqCst);
        self.drained.notify_all();
    }

    /// (готово, всего) — для прогресс-бара расшифровки.
    fn stats(&self) -> (usize, usize) {
        let total = self.total.load(Ordering::SeqCst);
        let pending = self.pending.load(Ordering::SeqCst);
        (total.saturating_sub(pending), total)
    }

    fn begin_shutdown(&self) {
        let _jobs = self
            .jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.shutdown.store(true, Ordering::Release);
        self.available.notify_all();
    }

    /// Ждать, пока все отправленные чанки не будут обработаны (или таймаут).
    fn wait_drain(&self, timeout: Duration) {
        let deadline = std::time::Instant::now() + timeout;
        let mut pending_guard = match self.jobs.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        loop {
            if self.pending.load(Ordering::Acquire) == 0 {
                return;
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return;
            }
            let (guard, _) = match self.drained.wait_timeout(pending_guard, deadline - now) {
                Ok(result) => result,
                Err(_) => return,
            };
            pending_guard = guard;
        }
    }
}

struct TrackRuntime {
    worker: Option<AudioCaptureWorker>,
    pipeline: Option<std::thread::JoinHandle<()>>,
}

pub struct MeetSession {
    pub meeting_id: String,
    pub started_at_ms: i64,
    pub stop: Arc<AtomicBool>,
    pub paused: Arc<AtomicBool>,
    pub queue: Arc<TranscribeQueue>,
    /// Накопленные сэмплы по трекам [Me, Them] — точная длительность контента.
    pub samples: Arc<[AtomicUsize; 2]>,
    /// Заглушение дорожек [Me, Them] — виджет пишет тишину и не отправляет чанки.
    pub mutes: [Arc<AtomicBool>; 2],
    tracks: Mutex<Vec<TrackRuntime>>,
}

impl MeetSession {
    fn content_seconds(&self) -> f64 {
        let me = self.samples[0].load(Ordering::Acquire) as f64 / MEET_SAMPLE_RATE as f64;
        let them = self.samples[1].load(Ordering::Acquire) as f64 / MEET_SAMPLE_RATE as f64;
        me.max(them)
    }
}

#[derive(Default)]
pub struct MeetState {
    session: Mutex<Option<Arc<MeetSession>>>,
}

impl MeetState {
    /// Идёт ли запись встречи (для взаимной блокировки с диктовкой).
    pub fn is_recording(&self) -> bool {
        self.session
            .lock()
            .map(|session| session.is_some())
            .unwrap_or(false)
    }
}

/// Готовая конфигурация расшифровки — используется и встречами, и диктовкой.
pub(crate) struct TranscribeConfig {
    pub client: reqwest::Client,
    pub base_url: String,
    pub api_key: String,
    pub language: String,
    pub model: String,
}

/// Конфигурация расшифровки для диктовки: общий провайдер, отдельная ASR-модель с fallback на встречи.
pub(crate) fn dictate_transcribe_config(app: &AppHandle) -> Result<TranscribeConfig, String> {
    let settings = read_meet_settings(app);
    if settings.transcription_mode != "server" || settings.provider_id.is_empty() {
        return Err(
            "Расшифровка не настроена: выбери провайдера в Настройки → microMeet → Подключение."
                .into(),
        );
    }
    let (provider_type, base_url) = resolve_provider(app, &settings.provider_id)?;
    if provider_type == "claude" {
        return Err(
            "Провайдер Claude не принимает аудио. Выбери провайдера с поддержкой /v1/audio/transcriptions."
                .into(),
        );
    }
    let api_key = ai_providers::provider_api_key(&settings.provider_id)
        .map_err(|error| format!("Не удалось прочитать ключ провайдера: {error}"))?
        .unwrap_or_default();
    if api_key.is_empty() && ai_providers::provider_requires_key(&provider_type) {
        return Err("У провайдера нет ключа API — добавь его в общих настройках.".into());
    }
    let model = load_settings_value(app)
        .pointer("/microDictate/transcriptionModel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .unwrap_or(settings.transcription_model);
    Ok(TranscribeConfig {
        client: ai_providers::http_client()?,
        base_url,
        api_key,
        language: settings.language,
        model,
    })
}

/// Стилевой промпт для ASR при диктовке: Whisper-совместимые серверы используют
/// его как образец манеры — так расшифровка выходит с полной пунктуацией.
pub(crate) const DICTATION_ASR_PROMPT: &str = "Диктовка голосом на русском языке. Текст разговорный, но записан с полной пунктуацией: запятые, точки, тире и вопросительные знаки расставлены, имена собственные — с заглавной буквы. Например: «Позвони мне, пожалуйста, завтра после обеда, и мы обсудим план — что успеем, а что перенесём.»";

/// Вычитка расшифровки диктовки моделью чата: восстановить пунктуацию и поправить
/// очевидные ошибки распознавания, не меняя формулировок. Включается настройкой
/// «Улучшать текст» — за качество платим скоростью расшифровки.
pub(crate) async fn polish_dictation_text(app: &AppHandle, text: &str) -> Result<String, String> {
    let settings = read_meet_settings(app);
    if settings.provider_id.trim().is_empty() || settings.summary_model.trim().is_empty() {
        return Err("Модель для вычитки не настроена".into());
    }
    let messages = vec![
        ChatApiMessage {
            role: "system".into(),
            content: "Ты — редактор расшифровок голосовой диктовки. Тебе дают необработанный текст распознавания речи на русском. Верни тот же текст, но: расставь все знаки препинания (запятые, точки, тире, двоеточия, вопросительные и восклицательные знаки), расставь заглавные буквы в началах предложений и в именах собственных, исправь очевидные ошибки распознавания речи. Не пересказывай, не сокращай, не добавляй ничего нового и не отвечай на содержание — верни только исправленный текст без пояснений.".into(),
            images: vec![],
            documents: vec![],
        },
        ChatApiMessage { role: "user".into(), content: text.into(), images: vec![], documents: vec![] },
    ];
    ai_providers::generate_ai_response(
        app.clone(),
        settings.provider_id.clone(),
        settings.summary_model.clone(),
        messages,
        Some("meet".into()),
    )
    .await
    .map(|content| content.trim().to_string())
}

/// Базовый каталог аудиозаписей: пользовательская папка или app_data/micromeet.
pub(crate) fn recordings_base_dir_opt(app: &AppHandle) -> Option<PathBuf> {
    let custom = read_meet_settings(app).storage_dir;
    if custom.is_empty() {
        None
    } else {
        Some(PathBuf::from(custom))
    }
}

fn recordings_base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(custom) = recordings_base_dir_opt(app) {
        return Ok(custom);
    }
    crate::portable::data_dir(app).map(|dir| dir.join("micromeet"))
}

fn meet_dir(app: &AppHandle, meeting_id: &str) -> Result<PathBuf, String> {
    Ok(recordings_base_dir(app)?.join(meeting_id))
}

fn emit(app: &AppHandle, payload: Value) {
    for label in ["micro-meet", "micro-meet-recorder"] {
        if let Err(error) = crate::private_events::send_to(app, label, MEET_EVENT, &payload) {
            eprintln!("[microMeet][EVENT] emit failed: {error}");
        }
    }
}

/// Ошибка звуковой дорожки: сразу показывается пользователю (по решению
/// пользователя: сбой посреди записи — сразу на экран, всё записанное до
/// сбоя остаётся).
fn report_track_error(app: &AppHandle, message: String) {
    eprintln!("[microMeet][AUDIO][ERROR] {message}");
    emit(app, json!({ "kind": "track-error", "message": message }));
}

/// Конвейер трека: сэмплы → WAV-файл на диске + чанкер → очередь расшифровки.
struct TrackPipelineOptions {
    queue: Arc<TranscribeQueue>,
    samples: Arc<[AtomicUsize; 2]>,
    chunk_seconds: f64,
    transcribe_enabled: bool,
    muted: Arc<AtomicBool>,
}

fn spawn_track_pipeline(
    app: AppHandle,
    meeting_id: String,
    kind: TrackKind,
    wav_path: PathBuf,
    rx: mpsc::Receiver<Vec<i16>>,
    options: TrackPipelineOptions,
) -> std::thread::JoinHandle<()> {
    let TrackPipelineOptions {
        queue,
        samples,
        chunk_seconds,
        transcribe_enabled,
        muted,
    } = options;
    std::thread::Builder::new()
        .name(format!("micromeet-pipeline-{}", kind.label()))
        .spawn(move || {
            let track_index = match kind {
                TrackKind::Me => 0,
                TrackKind::Them => 1,
            };
            let mut chunker = AudioChunker::new(MEET_SAMPLE_RATE as usize, chunk_seconds);
            let file = File::create(&wav_path);
            let mut file = match file {
                Ok(file) => file,
                Err(error) => {
                    eprintln!(
                        "[microMeet][AUDIO] Не удалось создать {}: {error}",
                        wav_path.display()
                    );
                    report_track_error(
                        &app,
                        format!("Не удалось создать файл {}: {error}", kind.file_name()),
                    );
                    // Дренируем канал, чтобы воркер захвата не завис.
                    while rx.recv().is_ok() {}
                    return;
                }
            };
            let _ = micro_meet_audio::write_wav_header(&mut file, 0);
            let mut data_bytes = 0u64;
            let push_chunk = |offset: f64, chunk: &[i16]| {
                if !transcribe_enabled || chunk.is_empty() {
                    return;
                }
                if let Err(error) = queue.push(TranscribeJob {
                    meeting_id: meeting_id.clone(),
                    speaker: kind.speaker().to_string(),
                    offset_sec: offset,
                    wav: micro_meet_audio::wav_bytes_from_samples(chunk),
                }) {
                    // Raw WAV remains on disk; make skipped transcription explicit.
                    let message = format!("Часть аудио не расшифрована: {error}");
                    emit(&app, json!({"kind":"transcript-error", "meetingId":meeting_id, "message":message}));
                    let conn = db(&app).lock().unwrap_or_else(|error| error.into_inner());
                    let _ = conn.execute("UPDATE meetings SET last_error = ?2 WHERE id = ?1", rusqlite::params![meeting_id, message]);
                }
            };
            while let Ok(samples_list) = rx.recv() {
                // Заглушённый трек: пишем тишину (таймлайн WAV не сдвигается),
                // чанки на расшифровку не отправляем.
                let muted_now = muted.load(Ordering::Acquire);
                let effective: Vec<i16> = if muted_now {
                    vec![0i16; samples_list.len()]
                } else {
                    samples_list
                };
                let mut bytes = Vec::with_capacity(effective.len() * 2);
                for sample in &effective {
                    bytes.extend_from_slice(&sample.to_le_bytes());
                }
                if file.write_all(&bytes).is_err() {
                    report_track_error(
                        &app,
                        format!(
                            "Ошибка записи {}: диск или файл недоступен",
                            kind.file_name()
                        ),
                    );
                }
                data_bytes += bytes.len() as u64;
                samples[track_index].fetch_add(effective.len(), Ordering::Release);
                // Диктовка во время встречи: отдаём сэмплы её буферу
                // (второй захват микрофона не запускается).
                if track_index == 0 {
                    crate::micro_dictate::tap_samples(&effective);
                }
                if let Some((offset, chunk)) = chunker.push(&effective) {
                    if !muted_now {
                        push_chunk(offset, &chunk);
                    }
                }
            }
            if let Some((offset, chunk)) = chunker.flush() {
                push_chunk(offset, &chunk);
            }
            let _ = file.flush();
            let _ = micro_meet_audio::finalize_wav(&wav_path, data_bytes);
        })
        .expect("failed to spawn microMeet pipeline thread")
}

/// Пики WAV для отрисовки волны в плеере microMeet (16-bit PCM).
/// Файл НЕ читается целиком: шапка разбирается по chunk-заголовкам через seek,
/// а для каждого «столбика» волны читается лишь небольшое окно байт с выборкой
/// сэмплов. Раньше весь WAV загружался в память (двухчасовая запись — сотни МБ),
/// и синхронная команда замораживала интерфейс при открытии вкладки расшифровки.
fn wav_peaks_from_file(path: &std::path::Path, buckets: usize) -> Option<(Vec<f32>, f64)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len() as usize;
    if file_len < 12 {
        return None;
    }
    let mut riff = [0u8; 12];
    file.read_exact(&mut riff).ok()?;
    if &riff[0..4] != b"RIFF" {
        return None;
    }
    let mut offset = 12usize;
    let mut byte_rate = 0u32;
    let mut block_align = 0u16;
    let mut data: Option<(usize, usize)> = None;
    let mut chunk_head = [0u8; 8];
    while offset + 8 <= file_len {
        file.seek(SeekFrom::Start(offset as u64)).ok()?;
        file.read_exact(&mut chunk_head).ok()?;
        let id = &chunk_head[0..4];
        let size = u32::from_le_bytes([chunk_head[4], chunk_head[5], chunk_head[6], chunk_head[7]])
            as usize;
        let body = offset + 8;
        if id == b"fmt " && body + 16 <= file_len {
            let mut fmt = [0u8; 16];
            file.read_exact(&mut fmt).ok()?;
            // fmt: audio_format(0..2) channels(2..4) sample_rate(4..8) byte_rate(8..12)
            // block_align(12..14) bits_per_sample(14..16) — смещения от начала тела чанка.
            block_align = u16::from_le_bytes([fmt[12], fmt[13]]);
            byte_rate = u32::from_le_bytes([fmt[8], fmt[9], fmt[10], fmt[11]]);
        } else if id == b"data" {
            let len = size.min(file_len.saturating_sub(body));
            data = Some((body, len));
            break;
        }
        offset = body.checked_add(size)?.checked_add(size % 2)?;
    }
    let (data_offset, data_len) = data?;
    let block_align = if block_align == 0 { 2 } else { block_align } as usize;
    let byte_rate = if byte_rate == 0 { 32_000 } else { byte_rate } as f64;
    let total_samples = data_len / block_align;
    if total_samples == 0 {
        return None;
    }
    let per_bucket = (total_samples / buckets).max(1);
    // Для миниатюры волны достаточно посмотреть до 256 сэмплов на «столбик»:
    // на каждый столбик — один seek и чтение окна до 64 КБ, остальное — в памяти.
    const MAX_WINDOW: usize = 64 * 1024;
    const SAMPLES_PER_BUCKET: usize = 256;
    let mut window = vec![0u8; MAX_WINDOW];
    let mut peaks = Vec::with_capacity(buckets);
    for bucket in 0..buckets {
        let bucket_start = bucket * per_bucket * block_align;
        let in_data = data_len.saturating_sub(bucket_start);
        let mut window_len = per_bucket
            .saturating_mul(block_align)
            .min(in_data)
            .min(MAX_WINDOW);
        window_len -= window_len % block_align;
        if window_len < 2 {
            peaks.push(0.0);
            continue;
        }
        file.seek(SeekFrom::Start((data_offset + bucket_start) as u64))
            .ok()?;
        file.read_exact(&mut window[..window_len]).ok()?;
        let window_samples = window_len / block_align;
        let stride_samples = (window_samples / SAMPLES_PER_BUCKET).max(1);
        let stride = stride_samples * block_align;
        let mut peak: f32 = 0.0;
        let mut pos = 0usize;
        while pos + 2 <= window_len {
            let sample = i16::from_le_bytes([window[pos], window[pos + 1]]);
            let amplitude = (sample as f32).abs() / 32_768.0;
            if amplitude > peak {
                peak = amplitude;
            }
            pos += stride;
        }
        peaks.push((peak * 1000.0).round() / 1000.0);
    }
    // Нормализация: тихие записи (тихий микрофон) должны давать видимую волну.
    // Громкие треки (max >= 0.85) не ослабляем.
    let peak_max = peaks.iter().cloned().fold(0.0_f32, f32::max);
    if peak_max > 0.0005 && peak_max < 0.85 {
        let factor = 0.85 / peak_max;
        for peak in &mut peaks {
            *peak = (*peak * factor * 1000.0).round() / 1000.0;
        }
    }
    Some((peaks, data_len as f64 / byte_rate))
}

/// Пики волны для плеера microMeet: фронт не читает WAV через asset-протокол.
/// Асинхронная команда: чтение файла уходит в фоновый поток и не блокирует UI.
pub async fn micromeet_wav_peaks(
    app: AppHandle,
    path: String,
    buckets: Option<usize>,
) -> Result<Value, String> {
    let file_path = crate::path_scope::ensure_allowed(&app, &path)?;
    let buckets = buckets.unwrap_or(700).clamp(50, 2000);
    crate::runtime::spawn_blocking(move || match wav_peaks_from_file(&file_path, buckets) {
        Some((peaks, duration)) => Ok(json!({ "peaks": peaks, "duration": duration })),
        None => Err("Файл не распознан как WAV (PCM)".into()),
    })
    .await
    .map_err(|error| format!("Не удалось посчитать волну: {error}"))?
}

// ==== Транскрипция ====
/// Расшифровка одного чанка. ВАЖНО: mime аудиочастицы задаём явно (audio/wav) —
/// без этого сервер отвечает 400 «format not supported» (micromeet-spec.md §7.1).
pub(crate) async fn transcribe_chunk_request(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    language: &str,
    model: &str,
    prompt: Option<&str>,
    wav: Vec<u8>,
) -> Result<String, String> {
    let _request_permit = crate::resource_limits::request_permit()?;
    let url = ai_providers::api_endpoint(base_url, "v1/audio/transcriptions")?;
    let part = reqwest::multipart::Part::bytes(wav)
        .file_name("chunk.wav")
        .mime_str("audio/wav")
        .map_err(|error| format!("Не удалось сформировать аудиочасть: {error}"))?;
    let mut form = reqwest::multipart::Form::new().part("file", part);
    let model = model.trim();
    if !model.is_empty() {
        form = form.text("model", model.to_string());
    }
    if language != "auto" {
        form = form.text("language", language.to_string());
    }
    // Стилевой промпт ASR (Whisper-совместимые серверы): задаёт манеру расшифровки —
    // пунктуацию, заглавные буквы. Пустой/отклонённый провайдером параметр безвреден.
    if let Some(prompt) = prompt.map(str::trim).filter(|prompt| !prompt.is_empty()) {
        form = form.text("prompt", prompt.to_string());
    }
    let request = client.post(&url);
    let request = if api_key.is_empty() {
        request
    } else {
        request.bearer_auth(api_key)
    };
    let response = request.multipart(form).send().await.map_err(|_| {
        "Не удалось подключиться к серверу расшифровки. Проверь адрес, сеть и сертификат HTTPS."
            .to_string()
    })?;
    let status = response.status();
    let body = crate::resource_limits::response_text(response).await?;
    if !status.is_success() {
        return Err(format!(
            "Сервер расшифровки вернул HTTP {}{}",
            status.as_u16(),
            if status.as_u16() == 404 {
                ". Проверь Base URL и поддержку /v1/audio/transcriptions выбранным сервером."
            } else {
                ""
            }
        ));
    }
    let parsed: Value = serde_json::from_str(&body)
        .map_err(|_| "Некорректный JSON ответа расшифровки".to_string())?;
    Ok(parsed
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string())
}

fn insert_transcript_line(conn: &rusqlite::Connection, meeting_id: &str, line: &TranscriptLineDto) {
    let _ = conn.execute(
        "INSERT INTO transcript_lines (meeting_id, t_start_sec, speaker, text) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![meeting_id, line.t_start_sec, line.speaker, line.text],
    );
    if FTS_AVAILABLE.load(Ordering::Acquire) {
        let _ = conn.execute(
            "INSERT INTO transcript_fts (text, meeting_id) VALUES (?1, ?2)",
            rusqlite::params![line.text, meeting_id],
        );
    }
}

fn spawn_transcription_workers(app: AppHandle, queue: Arc<TranscribeQueue>, worker_count: usize) {
    for worker_index in 0..worker_count {
        let app = app.clone();
        let queue = queue.clone();
        std::thread::Builder::new()
            .name(format!("micromeet-transcribe-{worker_index}"))
            .spawn(move || {
                let client = match ai_providers::http_client() {
                    Ok(client) => client,
                    Err(_) => {
                        report_track_error(&app, "Не удалось создать защищённый HTTP-клиент".into());
                        return;
                    }
                };
                while let Some(job) = queue.pop() {
                    let settings = read_meet_settings(&app);
                    // Контекст расшифровки: провайдер из общего реестра + его ключ из keyring.
                    let transcribe_ctx: Option<(String, String)> = if settings.transcription_mode != "server" || settings.provider_id.is_empty() {
                        None
                    } else {
                        resolve_provider(&app, &settings.provider_id).ok().and_then(|(provider_type, base_url)| {
                            if provider_type == "claude" {
                                None
                            } else {
                                ai_providers::provider_api_key(&settings.provider_id)
                                    .ok()
                                    .and_then(|key| {
                                        if key.is_some() || !ai_providers::provider_requires_key(&provider_type) {
                                            Some((base_url, key.unwrap_or_default()))
                                        } else { None }
                                    })
                            }
                        })
                    };
                    let mut text = None;
                    let mut last_error = String::new();
                    if settings.transcription_mode != "server" {
                        last_error = "Локальный режим расшифровки (whisper.cpp) недоступен в этой версии.".into();
                    } else if settings.provider_id.is_empty() {
                        last_error = "Не выбран провайдер ИИ (Настройки → microMeet → Подключение).".into();
                    } else if job.wav.len() < 64 {
                        last_error = "Пустой аудиочанк".into();
                    } else if let Some((base_url, api_key)) = transcribe_ctx {
                        // Ретраи с экспонентой: 1с → 3с → 8с (micromeet-spec.md §5.2.4).
                        for attempt in 0..4u32 {
                            if attempt > 0 {
                                std::thread::sleep(Duration::from_secs(1u64 << (attempt * 2 - 1)).min(Duration::from_secs(8)));
                            }
                            match crate::runtime::block_on(transcribe_chunk_request(&client, &base_url, &api_key, &settings.language, &settings.transcription_model, None, job.wav.clone())) {
                                Ok(value) => {
                                    text = Some(value);
                                    break;
                                }
                                Err(error) => {
                                    last_error = error;
                                    eprintln!("[microMeet][ASR] попытка {} не удалась: {last_error}", attempt + 1);
                                }
                            }
                        }
                    }

                    if settings.transcription_mode == "server" && !settings.provider_id.is_empty() && last_error.is_empty() && text.is_none() {
                        last_error = "Провайдер расшифровки недоступен: нужен провайдер OpenAI или OpenAI-формата с сохранённым ключом.".into();
                    }
                    if let Some(text) = text {
                        // Галлюцинации ASR («Субтитры сделал …») не сохраняем вовсе.
                        let text = clean_transcript_text(&text);
                        if !text.is_empty() {
                            let line = TranscriptLineDto { t_start_sec: job.offset_sec, speaker: job.speaker.clone(), text };
                            {
                                let conn = db(&app).lock().expect("meetings.db mutex poisoned");
                                insert_transcript_line(&conn, &job.meeting_id, &line);
                            }
                            emit(&app, json!({
                                "kind": "transcript",
                                "meetingId": job.meeting_id,
                                "line": { "t": line.t_start_sec, "speaker": line.speaker, "text": line.text },
                            }));
                        }
                    } else {
                        eprintln!("[microMeet][ASR] чанк не расшифрован: {last_error}");
                        queue.failed.store(true, Ordering::Release);
                        emit(&app, json!({ "kind": "transcript-error", "meetingId": job.meeting_id, "message": last_error }));
                        {
                            let conn = db(&app).lock().expect("meetings.db mutex poisoned");
                            let _ = conn.execute(
                                "UPDATE meetings SET last_error = ?2 WHERE id = ?1",
                                rusqlite::params![job.meeting_id, last_error],
                            );
                        }
                    }
                    queue.complete();
                    let (done, total) = queue.stats();
                    emit(&app, json!({
                        "kind": "progress",
                        "meetingId": job.meeting_id,
                        "stage": "transcribe",
                        "done": done,
                        "total": total,
                    }));
                }
            })
            .expect("failed to spawn microMeet transcription worker");
    }
}

// ==== Сводка ====

/// Бюджет символов расшифровки на один запрос к модели (≈4–5 тыс. токенов).
/// Сводка всегда идёт «лестницей»: расшифровка режется на фрагменты, каждый
/// сжимается отдельным запросом в частичную сводку, затем частичные сводки
/// сливаются в итоговую — контекст одного запроса никогда не растёт с длиной
/// встречи (по решению пользователя: резать всегда, даже короткие записи).
const SUMMARY_BATCH_CHARS: usize = 15_000;

const SUMMARY_SCHEMA_RULES: &str = "Отвечай СТРОГО валидным JSON без markdown-обёрток, без пояснений. Формат:\n\
{\"sections\":[{\"h\":\"краткий заголовок раздела\",\"items\":[\"тезис\",\"тезис\"]}],\"steps\":[{\"who\":\"Имя или Я\",\"task\":\"задача\",\"done\":false}]}\n\
Правила: не выдумывай факты, которых нет в расшифровке; items — короткие тезисы (факты, решения, проблемы, цифры); \
включай только существенное — приветствия, светскую беседу, организационный шум («давайте начнём», «сейчас покажу экран») и повторы мысли не включай; \
steps — только реально озвученные задачи и договорённости, конкретные действия с понятным исполнителем; поле who — имя участника, а для задач говорившего от первого лица — «Я»; \
done всегда false; пиши на языке встречи.";

/// Страховка от перегруженной сводки длинных встреч: модель просят держаться
/// этих лимитов, а normalize_summary дополнительно обрезает списки.
const MAX_SUMMARY_ITEMS_PER_SECTION: usize = 8;
const MAX_SUMMARY_STEPS: usize = 12;

/// Расшифровка → фрагменты не длиннее SUMMARY_BATCH_CHARS, по границам строк.
fn split_transcript_batches(transcript: &str) -> Vec<String> {
    let mut batches: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut current_chars = 0usize;
    for line in transcript.lines() {
        let line_chars = line.chars().count();
        if current_chars > 0 && current_chars + line_chars > SUMMARY_BATCH_CHARS {
            batches.push(std::mem::take(&mut current));
            current_chars = 0;
        }
        if !current.is_empty() {
            current.push('\n');
            current_chars += 1;
        }
        current.push_str(line);
        current_chars += line_chars;
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

/// Запрос: частичная сводка одного фрагмента расшифровки.
fn fragment_summary_prompt(index: usize, total: usize, fragment: &str) -> Vec<(String, String)> {
    let system = format!("Ты — ассистент, который обрабатывает расшифровки рабочих встреч. \
Это фрагмент {index} из {total} расшифровки встречи: извлекай только то, что прозвучало в нём. \
Если в фрагменте нет ничего существенного — верни пустые sections и steps, не выдумывай ради наполнения. {SUMMARY_SCHEMA_RULES}");
    let user = format!("Фрагмент {index}/{total} расшифровки встречи (таймкоды в минутах:секундах):\n\n{fragment}\n\nСоставь частичную сводку фрагмента в указанном JSON-формате.");
    vec![("system".into(), system), ("user".into(), user)]
}

/// Запрос: слить частичные сводки фрагментов в одну.
fn merge_summary_prompt(partials: &[String]) -> Vec<(String, String)> {
    let system = format!("Ты — ассистент, который обрабатывает расшифровки рабочих встреч. \
Тебе даны частичные сводки последовательных фрагментов одной встречи: убери повторы и близкие по смыслу пункты \
(оставь один самый чёткий), выброси малозначимые тезисы, сохрани хронологический порядок разделов, собери задачи всех фрагментов. \
В каждом разделе — не больше {MAX_SUMMARY_ITEMS_PER_SECTION} пунктов, всего — не больше {MAX_SUMMARY_STEPS} шагов; \
в steps включай только конкретные действия с понятным исполнителем, дубли задач объединяй. {SUMMARY_SCHEMA_RULES}");
    let numbered = partials
        .iter()
        .enumerate()
        .map(|(index, partial)| {
            format!(
                "--- Частичная сводка фрагмента {} ---\n{partial}",
                index + 1
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let user = format!("Частичные сводки фрагментов встречи:\n\n{numbered}\n\nСоставь итоговую сводку в указанном JSON-формате.");
    vec![("system".into(), system), ("user".into(), user)]
}

fn summary_messages(prompt: Vec<(String, String)>) -> Vec<ChatApiMessage> {
    prompt
        .into_iter()
        .map(|(role, content)| ChatApiMessage {
            role,
            content,
            images: Vec::new(),
            documents: Vec::new(),
        })
        .collect()
}

/// Один запрос к модели сводки через общий слой провайдеров.
async fn run_summary_model_request(
    app: &AppHandle,
    settings: &MeetSettings,
    mut messages: Vec<ChatApiMessage>,
) -> Result<String, String> {
    if !settings.system_prompt.trim().is_empty() {
        if let Some(system) = messages.iter_mut().find(|message| message.role == "system") {
            system.content.push_str(
                "\n\nДополнительная инструкция пользователя (сохраняй обязательную схему JSON):\n",
            );
            system.content.push_str(settings.system_prompt.trim());
        }
    }
    ai_providers::generate_ai_response(
        app.clone(),
        settings.provider_id.clone(),
        settings.summary_model.clone(),
        messages,
        Some("meet".into()),
    )
    .await
    .map(|content| content.trim().to_string())
}

fn format_transcript_for_prompt(lines: &[TranscriptLineDto]) -> String {
    lines
        .iter()
        .map(|line| {
            let minutes = (line.t_start_sec / 60.0).floor() as i64;
            let seconds = (line.t_start_sec % 60.0).round() as i64;
            let who = match line.speaker.as_str() {
                "me" => "Я",
                "them" => "Собеседник",
                other => other,
            };
            format!("[{minutes:02}:{seconds:02}] {who}: {}", line.text)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Вытащить строгий JSON из ответа модели (терпит ```-обёртки и лишний текст).
fn extract_summary_json(content: &str) -> Result<Value, String> {
    let trimmed = content.trim();
    let start = trimmed
        .find('{')
        .ok_or_else(|| "В ответе модели нет JSON".to_string())?;
    let end = trimmed
        .rfind('}')
        .ok_or_else(|| "В ответе модели нет закрытия JSON".to_string())?;
    if end < start {
        return Err("Некорректный JSON в ответе модели".into());
    }
    serde_json::from_str(&trimmed[start..=end])
        .map_err(|error| format!("Не удалось разобрать JSON сводки: {error}"))
}

/// Ключ дедупликации: без регистра, лишних пробелов и разницы в пунктуации хвоста.
fn summary_item_key(text: &str) -> String {
    let trimmed = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    trimmed
        .trim_end_matches(['.', '!', '?', ';', ':', ','])
        .to_string()
}

/// Нормализация сводки модели + механическая чистка от мусора:
/// точные дубли пунктов/задач убираются, списки обрезаются до лимитов.
fn normalize_summary(value: Value) -> Value {
    let mut sections = Vec::new();
    if let Some(raw_sections) = value.get("sections").and_then(Value::as_array) {
        for section in raw_sections {
            let heading = section
                .get("h")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let mut items: Vec<String> = section
                .get("items")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            // Дубликаты (в т.ч. «Пункт один» / «пункт один.») оставляем один раз.
            let mut seen = HashSet::new();
            items.retain(|item| seen.insert(summary_item_key(item)));
            items.truncate(MAX_SUMMARY_ITEMS_PER_SECTION);
            if !heading.is_empty() && !items.is_empty() {
                sections.push(json!({ "h": heading, "items": items }));
            }
        }
    }
    let mut steps = Vec::new();
    if let Some(raw_steps) = value.get("steps").and_then(Value::as_array) {
        let mut seen = HashSet::new();
        for step in raw_steps {
            let who = step
                .get("who")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let task = step
                .get("task")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if task.is_empty() {
                continue;
            }
            // Одинаковая задача от одного и того же исполнителя — дубликат.
            if !seen.insert((summary_item_key(&who), summary_item_key(&task))) {
                continue;
            }
            if steps.len() >= MAX_SUMMARY_STEPS {
                break;
            }
            steps.push(json!({
                "who": if who.is_empty() { "—" } else { &who },
                "task": task,
                "done": step.get("done").and_then(Value::as_bool).unwrap_or(false),
            }));
        }
    }
    json!({ "sections": sections, "steps": steps })
}

/// Сгенерировать сводку по расшифровке из БД и обновить статус встречи.
async fn generate_summary(app: AppHandle, meeting_id: String) -> Result<(), String> {
    // Новый запуск сводки сбрасывает предыдущую отмену.
    summary_cancel_clear(&meeting_id);
    let settings = read_meet_settings(&app);
    if settings.provider_id.is_empty() {
        let error = "Не выбран провайдер ИИ (Настройки → microMeet → Подключение).".to_string();
        set_summary_failed(&app, &meeting_id, &error);
        return Err(error);
    }
    if settings.summary_model.trim().is_empty() {
        let error = "Не выбрана модель сводок (Настройки → microMeet → Подключение).".to_string();
        set_summary_failed(&app, &meeting_id, &error);
        return Err(error);
    }
    let (provider_type, _) = resolve_provider(&app, &settings.provider_id)?;
    if ai_providers::provider_requires_key(&provider_type)
        && ai_providers::provider_api_key(&settings.provider_id)?.is_none()
    {
        let error = "Не задан ключ API провайдера (Настройки → Подключение).".to_string();
        set_summary_failed(&app, &meeting_id, &error);
        return Err(error);
    }

    // Сводка готовится по кнопке — показываем отдельный статус и прогресс.
    {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        let _ = conn.execute(
            "UPDATE meetings SET status = 'summarizing' WHERE id = ?1",
            rusqlite::params![meeting_id],
        );
    }
    emit(
        &app,
        json!({ "kind": "status", "meetingId": meeting_id, "status": "summarizing" }),
    );

    let (transcript, existing_raw) = {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        let mut stmt = conn
            .prepare("SELECT t_start_sec, speaker, text FROM transcript_lines WHERE meeting_id = ?1 ORDER BY t_start_sec, id")
            .map_err(|error| error.to_string())?;
        let lines: Vec<TranscriptLineDto> = stmt
            .query_map(rusqlite::params![meeting_id], |row| {
                Ok(TranscriptLineDto {
                    t_start_sec: row.get(0)?,
                    speaker: row.get(1)?,
                    text: row.get(2)?,
                })
            })
            .map_err(|error| error.to_string())?
            .filter_map(Result::ok)
            .collect();
        let raw = conn
            .query_row(
                "SELECT summary_raw FROM meetings WHERE id = ?1",
                rusqlite::params![meeting_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .unwrap_or(None);
        (lines, raw)
    };

    if transcript.is_empty() {
        let _ = {
            let conn = db(&app).lock().expect("meetings.db mutex poisoned");
            conn.execute("UPDATE meetings SET status = 'ready', last_error = 'Расшифровка пуста — сводка не строилась.' WHERE id = ?1", rusqlite::params![meeting_id])
        };
        if !settings.keep_recordings {
            delete_meeting_audio_files(&app, &meeting_id);
        }
        emit(
            &app,
            json!({ "kind": "status", "meetingId": meeting_id, "status": "ready" }),
        );
        return Ok(());
    }

    // Сводки идут через общий слой провайдеров (OpenAI / Claude / OpenAI-формат) — как в microChat.
    // «Лестница» всегда: фрагменты → частичные сводки → слияние (резаем даже короткие записи).
    let batches = split_transcript_batches(&format_transcript_for_prompt(&transcript));
    let total = batches.len();
    // Этап 1: частичная сводка каждого фрагмента.
    let mut partials: Vec<String> = Vec::new();
    for (index, fragment) in batches.iter().enumerate() {
        if summary_cancel_requested(&meeting_id) {
            summary_cancel_clear(&meeting_id);
            set_summary_cancelled(&app, &meeting_id);
            return Ok(());
        }
        emit(
            &app,
            json!({
                "kind": "status", "meetingId": meeting_id, "status": "summarizing",
                "summaryProgress": index, "summaryTotal": total,
            }),
        );
        let messages = summary_messages(fragment_summary_prompt(index + 1, total, fragment));
        match run_summary_model_request(&app, &settings, messages).await {
            Ok(content) if !content.is_empty() => partials.push(content),
            Ok(_) => {
                let error = format!(
                    "Модель вернула пустую частичную сводку (фрагмент {}/{total})",
                    index + 1
                );
                set_summary_failed(&app, &meeting_id, &error);
                return Err(error);
            }
            Err(error) => {
                set_summary_failed(&app, &meeting_id, &error);
                return Err(error);
            }
        }
    }
    // Этап 2: сливаем частичные сводки, пока не останется одна.
    if summary_cancel_requested(&meeting_id) {
        summary_cancel_clear(&meeting_id);
        set_summary_cancelled(&app, &meeting_id);
        return Ok(());
    }
    let mut level = partials;
    while level.len() > 1 {
        // Этап слияния: фронт показывает «Объединение частей сводки».
        emit(
            &app,
            json!({
                "kind": "status", "meetingId": meeting_id, "status": "summarizing",
                "summaryProgress": total, "summaryTotal": total, "merge": true,
            }),
        );
        let mut next: Vec<String> = Vec::new();
        let mut group: Vec<String> = Vec::new();
        let mut group_chars = 0usize;
        for partial in level.drain(..) {
            let chars = partial.chars().count();
            if !group.is_empty() && group_chars + chars > SUMMARY_BATCH_CHARS {
                match run_summary_model_request(
                    &app,
                    &settings,
                    summary_messages(merge_summary_prompt(&group)),
                )
                .await
                {
                    Ok(content) => next.push(content),
                    Err(error) => {
                        set_summary_failed(&app, &meeting_id, &error);
                        return Err(error);
                    }
                }
                group.clear();
                group_chars = 0;
            }
            group_chars += chars;
            group.push(partial);
        }
        if group.len() == 1 {
            next.push(group.pop().expect("group is non-empty"));
        } else if !group.is_empty() {
            match run_summary_model_request(
                &app,
                &settings,
                summary_messages(merge_summary_prompt(&group)),
            )
            .await
            {
                Ok(content) => next.push(content),
                Err(error) => {
                    set_summary_failed(&app, &meeting_id, &error);
                    return Err(error);
                }
            }
        }
        level = next;
    }
    let final_content = level.pop().unwrap_or_default();
    if summary_cancel_requested(&meeting_id) {
        summary_cancel_clear(&meeting_id);
        set_summary_cancelled(&app, &meeting_id);
        return Ok(());
    }
    if final_content.is_empty() {
        let error = "Модель вернула пустой ответ сводки".to_string();
        set_summary_failed(&app, &meeting_id, &error);
        return Err(error);
    }

    match extract_summary_json(&final_content).map(normalize_summary) {
        Ok(summary) => {
            let conn = db(&app).lock().expect("meetings.db mutex poisoned");
            conn.execute(
                "UPDATE meetings SET summary_json = ?2, summary_raw = NULL, last_error = NULL, status = 'ready' WHERE id = ?1",
                rusqlite::params![meeting_id, summary.to_string()],
            )
            .map_err(|error| error.to_string())?;
            drop(conn);
            if !settings.keep_recordings {
                delete_meeting_audio_files(&app, &meeting_id);
            }
            emit(
                &app,
                json!({ "kind": "status", "meetingId": meeting_id, "status": "ready" }),
            );
            Ok(())
        }
        Err(error) => {
            // Сырой текст — в заметку/фолбэк, статус ready, пользователь может пересоздать.
            let conn = db(&app).lock().expect("meetings.db mutex poisoned");
            conn.execute(
                "UPDATE meetings SET summary_raw = ?2, last_error = ?3, status = 'ready' WHERE id = ?1",
                rusqlite::params![meeting_id, final_content, error],
            )
            .map_err(|error| error.to_string())?;
            drop(conn);
            if !settings.keep_recordings {
                delete_meeting_audio_files(&app, &meeting_id);
            }
            emit(
                &app,
                json!({ "kind": "status", "meetingId": meeting_id, "status": "ready" }),
            );
            let _ = existing_raw;
            Err(error)
        }
    }
}

fn set_summary_failed(app: &AppHandle, meeting_id: &str, error: &str) {
    let conn = db(app).lock().expect("meetings.db mutex poisoned");
    let _ = conn.execute(
        "UPDATE meetings SET status = 'failed', last_error = ?2 WHERE id = ?1",
        rusqlite::params![meeting_id, error],
    );
    drop(conn);
    emit(
        app,
        json!({ "kind": "status", "meetingId": meeting_id, "status": "failed", "message": error }),
    );
}

/// Встречи, для которых пользователь нажал «Отменить» во время подготовки сводки.
fn summary_cancel_flags() -> &'static Mutex<HashSet<String>> {
    static FLAGS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    FLAGS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn summary_cancel_requested(meeting_id: &str) -> bool {
    summary_cancel_flags()
        .lock()
        .map(|flags| flags.contains(meeting_id))
        .unwrap_or(false)
}

fn summary_cancel_clear(meeting_id: &str) {
    if let Ok(mut flags) = summary_cancel_flags().lock() {
        flags.remove(meeting_id);
    }
}

/// Отмена сводки: частичные результаты не сохраняем, встреча возвращается в «ready».
/// Текущий HTTP-запрос модели доработает, но дальнейшие фрагменты запущены не будут.
fn set_summary_cancelled(app: &AppHandle, meeting_id: &str) {
    let conn = db(app).lock().expect("meetings.db mutex poisoned");
    let _ = conn.execute(
        "UPDATE meetings SET status = 'ready', last_error = NULL WHERE id = ?1",
        rusqlite::params![meeting_id],
    );
    drop(conn);
    emit(
        app,
        json!({ "kind": "status", "meetingId": meeting_id, "status": "ready" }),
    );
}

/// Пользователь отменил подготовку сводки. Запрос, уже ушедший к модели,
/// доработает — но сразу после него цикл прервётся (проверка в generate_summary).
pub fn micromeet_cancel_summary(app: AppHandle, id: String) -> Result<(), String> {
    if let Ok(mut flags) = summary_cancel_flags().lock() {
        flags.insert(id.clone());
    }
    {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        let _ = conn.execute(
            "UPDATE meetings SET status = 'ready' WHERE id = ?1",
            rusqlite::params![id],
        );
    }
    emit(
        &app,
        json!({ "kind": "status", "meetingId": id, "status": "ready" }),
    );
    Ok(())
}

/// Удалить аудиофайлы встречи с диска по путям треков из БД.
/// Расшифровка, сводка и заметки остаются в meetings.db. Вызывается, когда
/// в настройках выключено «Хранить записи встреч после обработки».
fn delete_meeting_audio_files(app: &AppHandle, meeting_id: &str) {
    let track_paths: Vec<String> = {
        let conn = db(app).lock().expect("meetings.db mutex poisoned");
        let mut stmt = match conn.prepare("SELECT path FROM tracks WHERE meeting_id = ?1") {
            Ok(stmt) => stmt,
            Err(error) => {
                eprintln!("[microMeet][AUDIO] не удалось получить пути треков: {error}");
                return;
            }
        };
        let rows = stmt
            .query_map(rusqlite::params![meeting_id], |row| row.get::<_, String>(0))
            .map(|rows| rows.filter_map(Result::ok).collect::<Vec<_>>())
            .unwrap_or_default();
        drop(stmt);
        rows
    };
    remove_audio_files(app, &track_paths, meeting_id);
}

/// Удалить файлы треков и их каталоги. Ничего не читает из БД (вызывается
/// и при полном удалении встречи, когда строки треков уже стёрты).
fn remove_audio_files(app: &AppHandle, track_paths: &[String], meeting_id: &str) {
    if !valid_meeting_id(meeting_id) {
        return;
    }
    let mut parents: Vec<PathBuf> = Vec::new();
    for path in track_paths {
        if let Some(parent) = PathBuf::from(path).parent() {
            if !parents.contains(&parent.to_path_buf()) {
                parents.push(parent.to_path_buf());
            }
        }
    }
    if let Ok(dir) = meet_dir(app, meeting_id) {
        parents.push(dir);
    }
    for parent in parents {
        remove_meeting_audio_dir(&parent, meeting_id);
    }
}

fn valid_meeting_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id)
        .map(|uuid| uuid.hyphenated().to_string() == id)
        .unwrap_or(false)
}

// Only remove known audio files. Never recursively delete a path supplied by IPC
// or the database, and leave unrelated files and linked directories untouched.
fn remove_meeting_audio_dir(dir: &std::path::Path, id: &str) {
    if !valid_meeting_id(id) || dir.file_name().and_then(|name| name.to_str()) != Some(id) {
        return;
    }
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return;
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return;
    }
    let Ok(canonical) = dunce::canonicalize(dir) else {
        return;
    };
    if canonical.file_name().and_then(|name| name.to_str()) != Some(id) {
        return;
    }
    for kind in [TrackKind::Me, TrackKind::Them] {
        let file = canonical.join(kind.file_name());
        if fs::symlink_metadata(&file)
            .map(|meta| meta.is_file() && !meta.file_type().is_symlink())
            .unwrap_or(false)
        {
            let _ = fs::remove_file(file);
        }
    }
    let _ = fs::remove_dir(canonical); // Succeeds only when empty.
}

fn spawn_summary_task(app: AppHandle, meeting_id: String) {
    crate::runtime::spawn(async move {
        if let Err(error) = generate_summary(app.clone(), meeting_id.clone()).await {
            eprintln!("[microMeet][SUMMARY] {error}");
        }
    });
}

// ==== Команды: запись ====

pub fn micromeet_start_recording(
    app: AppHandle,
    state: State<'_, MeetState>,
) -> Result<MeetingSummary, String> {
    let _audio_lifecycle = crate::AUDIO_LIFECYCLE
        .lock()
        .map_err(|_| "Не удалось заблокировать аудиосессию")?;

    {
        let session = state.session.lock().expect("microMeet state poisoned");
        if session.is_some() {
            return Err("Запись уже идёт".into());
        }
    }
    if crate::micro_dictate::is_active(&app) {
        return Err(
            "Идёт диктовка — сначала заверши её (повторное нажатие горячего сочетания).".into(),
        );
    }
    let settings = read_meet_settings(&app);
    let transcribe_enabled = transcription_ready(&app, &settings);

    let meeting_id = uuid::Uuid::new_v4().to_string();
    let started_at_ms = chrono::Utc::now().timestamp_millis();
    let title = format!("Встреча {}", chrono::Local::now().format("%d.%m %H:%M"));

    let dir = meet_dir(&app, &meeting_id)?;
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Не удалось создать каталог встречи: {error}"))?;

    {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        conn.execute(
            "INSERT INTO meetings (id, title, status, started_at_ms) VALUES (?1, ?2, 'recording', ?3)",
            rusqlite::params![meeting_id, title, started_at_ms],
        )
        .map_err(|error| format!("Не удалось создать запись встречи: {error}"))?;
        for kind in [TrackKind::Me, TrackKind::Them] {
            conn.execute(
                "INSERT OR REPLACE INTO tracks (meeting_id, kind, path) VALUES (?1, ?2, ?3)",
                rusqlite::params![
                    meeting_id,
                    kind.label(),
                    dir.join(kind.file_name()).to_string_lossy().to_string()
                ],
            )
            .map_err(|error| error.to_string())?;
        }
    }

    // Событие шлём сразу: встреча уже в БД и появляется в боковой панели
    // до того, как завершится ожидание готовности аудиоустройств.
    emit(
        &app,
        json!({ "kind": "recording-started", "meetingId": meeting_id, "startedAtMs": started_at_ms }),
    );

    let queue = Arc::new(TranscribeQueue::new());
    let samples: Arc<[AtomicUsize; 2]> = Arc::new([AtomicUsize::new(0), AtomicUsize::new(0)]);
    let stop = Arc::new(AtomicBool::new(false));
    let paused = Arc::new(AtomicBool::new(false));
    let mutes: [Arc<AtomicBool>; 2] = [
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    ];

    spawn_transcription_workers(app.clone(), queue.clone(), 2);

    let mut runtimes = Vec::new();
    for kind in [TrackKind::Me, TrackKind::Them] {
        let wav_path = dir.join(kind.file_name());
        let (sample_tx, sample_rx) = mpsc::sync_channel::<Vec<i16>>(64);
        let (ready_tx, mut ready_rx) = mpsc::sync_channel::<Result<std::time::Instant, String>>(1);
        let device_name = match kind {
            TrackKind::Me => settings.microphone_device.clone(),
            TrackKind::Them => settings.system_device.clone(),
        };
        let worker = micro_meet_audio::spawn_audio_capture(
            kind,
            device_name,
            sample_tx,
            stop.clone(),
            paused.clone(),
            ready_tx,
        );
        // Готовность устройства ждём до 8 с; при ошибке трек помечаем, запись продолжается вторым треком.
        if let Err(error) = micro_meet_audio::wait_for_capture_ready(&mut ready_rx) {
            eprintln!(
                "[microMeet][AUDIO] трек {} не стартовал: {error}",
                kind.label()
            );
            let mut worker = worker;
            let _ = worker.stop().map(|handle| handle.join());
            report_track_error(&app, format!("{}: {error}", kind.display_name()));
            // Вставить маркер, что трека нет (файл может не существовать).
            let _ = fs::remove_file(&wav_path);
            runtimes.push(TrackRuntime {
                worker: None,
                pipeline: None,
            });
            continue;
        }
        let pipeline = spawn_track_pipeline(
            app.clone(),
            meeting_id.clone(),
            kind,
            wav_path.clone(),
            sample_rx,
            TrackPipelineOptions {
                queue: queue.clone(),
                samples: samples.clone(),
                chunk_seconds: settings.chunk_seconds,
                transcribe_enabled,
                muted: mutes[if matches!(kind, TrackKind::Me) { 0 } else { 1 }].clone(),
            },
        );
        runtimes.push(TrackRuntime {
            worker: Some(worker),
            pipeline: Some(pipeline),
        });
    }

    let session = Arc::new(MeetSession {
        meeting_id: meeting_id.clone(),
        started_at_ms,
        stop,
        paused,
        queue,
        samples,
        mutes,
        tracks: Mutex::new(runtimes),
    });
    *state.session.lock().expect("microMeet state poisoned") = Some(session.clone());

    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    let summary = conn
        .query_row(
            &format!("{MEETING_SUMMARY_QUERY} WHERE m.id = ?1"),
            rusqlite::params![meeting_id],
            |row| meeting_summary_from_row(&conn, row),
        )
        .map_err(|error| error.to_string())?;
    drop(conn);

    // Запись пошла: скрываем главные окна (не уничтожая) и показываем компактный
    // виджет записи поверх всех окон. Создание окна — на блокирующем воркере.
    crate::hide_main_windows(&app);
    let widget_app = app.clone();
    drop(crate::runtime::spawn_blocking(move || {
        crate::show_recorder_widget(&widget_app)
    }));
    Ok(summary)
}

pub fn micromeet_pause_recording(
    app: AppHandle,
    state: State<'_, MeetState>,
    paused: bool,
) -> Result<(), String> {
    let session = state.session.lock().expect("microMeet state poisoned");
    if let Some(session) = session.as_ref() {
        session.paused.store(paused, Ordering::Release);
        // Виджет и панель записи узнают о паузе через событие.
        emit(
            &app,
            json!({ "kind": "recording-paused", "meetingId": session.meeting_id, "paused": paused }),
        );
        Ok(())
    } else {
        Err("Запись не активна".into())
    }
}

/// Заглушение дорожки из виджета: track = "me" | "them".
/// Трек продолжает писать тишину (таймлайн не сдвигается), чанки не отправляются.
pub fn micromeet_set_track_muted(
    app: AppHandle,
    state: State<'_, MeetState>,
    track: String,
    muted: bool,
) -> Result<(), String> {
    let index = match track.as_str() {
        "me" | "microphone" => 0usize,
        "them" | "system" => 1usize,
        other => return Err(format!("Неизвестная дорожка: {other}")),
    };
    let session = state.session.lock().expect("microMeet state poisoned");
    let session = session
        .as_ref()
        .ok_or_else(|| "Запись не активна".to_string())?;
    session.mutes[index].store(muted, Ordering::Release);
    emit(
        &app,
        json!({
            "kind": "recording-muted",
            "meetingId": session.meeting_id,
            "track": if index == 0 { "me" } else { "them" },
            "muted": muted,
        }),
    );
    Ok(())
}

pub fn micromeet_recording_status(state: State<'_, MeetState>) -> Value {
    let session = state.session.lock().expect("microMeet state poisoned");
    match session.as_ref() {
        Some(session) => json!({
            "recording": true,
            "meetingId": session.meeting_id,
            "startedAtMs": session.started_at_ms,
            "paused": session.paused.load(Ordering::Acquire),
            "mutes": {
                "me": session.mutes[0].load(Ordering::Acquire),
                "them": session.mutes[1].load(Ordering::Acquire),
            },
        }),
        None => json!({ "recording": false }),
    }
}

pub fn micromeet_stop_recording(app: AppHandle, state: State<'_, MeetState>) -> Result<(), String> {
    let _audio_lifecycle = crate::AUDIO_LIFECYCLE
        .lock()
        .map_err(|_| "Не удалось заблокировать аудиосессию")?;

    let session = {
        let mut guard = state.session.lock().expect("microMeet state poisoned");
        guard
            .take()
            .ok_or_else(|| "Запись не активна".to_string())?
    };

    // 1. Остановить захват и дождаться финализации треков.
    {
        let mut tracks = session.tracks.lock().expect("tracks poisoned");
        for track in tracks.iter_mut() {
            if let Some(mut worker) = track.worker.take() {
                if let Some(handle) = worker.stop() {
                    let _ = handle.join();
                }
            }
            if let Some(pipeline) = track.pipeline.take() {
                let _ = pipeline.join();
            }
        }
    }

    let duration_sec = session.content_seconds();
    let ended_at_ms = chrono::Utc::now().timestamp_millis();
    {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        conn.execute(
            "UPDATE meetings SET status = 'transcribing', ended_at_ms = ?2, duration_sec = ?3 WHERE id = ?1",
            rusqlite::params![session.meeting_id, ended_at_ms, duration_sec],
        )
        .map_err(|error| error.to_string())?;
    }
    emit(
        &app,
        json!({ "kind": "status", "meetingId": session.meeting_id, "status": "transcribing" }),
    );
    emit(
        &app,
        json!({ "kind": "recording-stopped", "meetingId": session.meeting_id }),
    );

    // 2. Дождаться догоняющей обработки хвостовых чанков; сводка — по кнопке
    // «Подготовить сводку» на вкладке «Сводка» (не автоматически).
    let queue = session.queue.clone();
    let app2 = app.clone();
    let meeting_id = session.meeting_id.clone();
    std::thread::Builder::new()
        .name("micromeet-finalizer".into())
        .spawn(move || {
            queue.wait_drain(Duration::from_secs(600));
            queue.begin_shutdown();
            let (done, total) = queue.stats();
            emit(&app2, json!({ "kind": "progress", "meetingId": meeting_id, "stage": "transcribe", "done": done, "total": total }));
            {
                let conn = db(&app2).lock().expect("meetings.db mutex poisoned");
                let _ = conn.execute(
                    "UPDATE meetings SET status = 'ready' WHERE id = ?1 AND status IN ('recording', 'transcribing')",
                    rusqlite::params![meeting_id],
                );
            }
            emit(&app2, json!({ "kind": "status", "meetingId": meeting_id, "status": "ready" }));
            // Хранение записей: расшифровка готова — аудио больше не нужно.
            if !read_meet_settings(&app2).keep_recordings
                && !queue.failed.load(Ordering::Acquire) && done == total {
                delete_meeting_audio_files(&app2, &meeting_id);
            }
        })
        .expect("failed to spawn microMeet finalizer");

    // Запись завершена: закрываем виджет и возвращаем основное окно.
    if let Some(widget) = app.get_window("micro-meet-recorder") {
        let _ = widget.close();
    }
    crate::restore_main_window(&app);
    Ok(())
}

/// Переключатель записи для глобального хоткея: старт или стоп.
/// Корректное завершение при shutdown приложения.
pub fn shutdown_micro_meet(app: &AppHandle) {
    let state = app.state::<MeetState>();
    let session = state
        .session
        .lock()
        .expect("microMeet state poisoned")
        .clone();
    if let Some(session) = session {
        session.stop.store(true, Ordering::Release);
        {
            let mut tracks = session.tracks.lock().expect("tracks poisoned");
            for track in tracks.iter_mut() {
                if let Some(mut worker) = track.worker.take() {
                    if let Some(handle) = worker.stop() {
                        let _ = handle.join();
                    }
                }
                if let Some(pipeline) = track.pipeline.take() {
                    let _ = pipeline.join();
                }
            }
        }
        let conn = db(app).lock().expect("meetings.db mutex poisoned");
        let _ = conn.execute(
            "UPDATE meetings SET status = 'transcribing', ended_at_ms = ?2, duration_sec = ?3 WHERE id = ?1 AND status = 'recording'",
            rusqlite::params![session.meeting_id, chrono::Utc::now().timestamp_millis(), session.content_seconds()],
        );
    }
}

// ==== Команды: CRUD встреч ====

pub fn micromeet_list_meetings(app: AppHandle) -> Vec<MeetingSummary> {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    list_meetings_internal(&conn)
}

pub fn micromeet_get_meeting(app: AppHandle, id: String) -> Result<MeetingDetail, String> {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    let row = conn
        .query_row(
            "SELECT title, folder, status, started_at_ms, ended_at_ms, duration_sec, source_app, summary_json, summary_raw, my_notes, last_error FROM meetings WHERE id = ?1",
            rusqlite::params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, f64>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, Option<String>>(10)?,
                ))
            },
        )
        .map_err(|_| format!("Встреча не найдена: {id}"))?;

    let mut stmt = conn
        .prepare("SELECT t_start_sec, speaker, text FROM transcript_lines WHERE meeting_id = ?1 ORDER BY t_start_sec, id")
        .map_err(|error| error.to_string())?;
    let transcript: Vec<TranscriptLineDto> = stmt
        .query_map(rusqlite::params![id], |row| {
            Ok(TranscriptLineDto {
                t_start_sec: row.get(0)?,
                speaker: row.get(1)?,
                text: row.get(2)?,
            })
        })
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .collect();

    let mut track_stmt = conn
        .prepare("SELECT kind, path FROM tracks WHERE meeting_id = ?1")
        .map_err(|error| error.to_string())?;
    let tracks: Vec<TrackDto> = track_stmt
        .query_map(rusqlite::params![id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .map(|(kind, path)| {
            let exists = fs::metadata(&path)
                .map(|meta| meta.len() > 44)
                .unwrap_or(false);
            TrackDto { kind, path, exists }
        })
        .collect();

    let summary_json: Option<Value> = row
        .7
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok());
    Ok(MeetingDetail {
        summary: summary_json.clone(),
        summary_raw: row.8,
        id: id.clone(),
        title: row.0,
        folder: row.1,
        status: row.2,
        started_at_ms: row.3,
        ended_at_ms: row.4,
        duration_sec: row.5,
        source_app: row.6,
        my_notes: row.9,
        last_error: row.10,
        tags: meeting_tags(&conn, &id),
        people: meeting_people(&conn, &id),
        transcript,
        tracks,
        steps: meeting_steps(&conn, &id, summary_json.as_ref()),
    })
}

pub fn micromeet_update_meeting(app: AppHandle, id: String, patch: Value) -> Result<(), String> {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    if let Some(title) = patch.get("title").and_then(Value::as_str) {
        let title = title.trim();
        if title.is_empty() {
            return Err("Название не может быть пустым".into());
        }
        conn.execute(
            "UPDATE meetings SET title = ?2 WHERE id = ?1",
            rusqlite::params![id, title],
        )
        .map_err(|error| error.to_string())?;
    }
    if let Some(folder) = patch.get("folder").and_then(Value::as_str) {
        conn.execute(
            "UPDATE meetings SET folder = ?2 WHERE id = ?1",
            rusqlite::params![id, folder.trim()],
        )
        .map_err(|error| error.to_string())?;
    }
    if let Some(notes) = patch.get("myNotes").and_then(Value::as_str) {
        conn.execute(
            "UPDATE meetings SET my_notes = ?2 WHERE id = ?1",
            rusqlite::params![id, notes],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn remember_registry(conn: &rusqlite::Connection, kind: &str, value: &str) {
    if kind == "tags" {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO tag_registry (value) VALUES (?1)",
            rusqlite::params![value],
        );
    } else {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO person_registry (value) VALUES (?1)",
            rusqlite::params![value],
        );
    }
}

pub fn micromeet_add_meeting_tag(app: AppHandle, id: String, value: String) -> Result<(), String> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err("Пустой тег".into());
    }
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "INSERT OR IGNORE INTO meeting_tags (meeting_id, tag) VALUES (?1, ?2)",
        rusqlite::params![id, value],
    )
    .map_err(|error| error.to_string())?;
    remember_registry(&conn, "tags", &value);
    Ok(())
}

pub fn micromeet_remove_meeting_tag(
    app: AppHandle,
    id: String,
    value: String,
) -> Result<(), String> {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "DELETE FROM meeting_tags WHERE meeting_id = ?1 AND tag = ?2",
        rusqlite::params![id, value.trim()],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn micromeet_add_meeting_person(
    app: AppHandle,
    id: String,
    value: String,
) -> Result<(), String> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err("Пустое имя".into());
    }
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "INSERT OR IGNORE INTO meeting_people (meeting_id, person) VALUES (?1, ?2)",
        rusqlite::params![id, value],
    )
    .map_err(|error| error.to_string())?;
    remember_registry(&conn, "people", &value);
    Ok(())
}

pub fn micromeet_remove_meeting_person(
    app: AppHandle,
    id: String,
    value: String,
) -> Result<(), String> {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "DELETE FROM meeting_people WHERE meeting_id = ?1 AND person = ?2",
        rusqlite::params![id, value.trim()],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn micromeet_list_registries(app: AppHandle) -> Value {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    // Реестр хранит только фактически используемые значения: записи без единого
    // упоминания (тег сняли со всех встреч, встречу удалили) вычищаем сразу.
    let _ = conn.execute(
        "DELETE FROM tag_registry WHERE value NOT IN (SELECT DISTINCT tag FROM meeting_tags)",
        [],
    );
    let _ = conn.execute(
        "DELETE FROM person_registry WHERE value NOT IN (SELECT DISTINCT person FROM meeting_people)",
        [],
    );
    let count_for = |registry_table: &str, table: &str, column: &str| -> Vec<(String, i64)> {
        let sql = format!(
            "SELECT r.value, (SELECT COUNT(*) FROM {table} m WHERE m.{column} = r.value) AS cnt FROM {registry_table} r ORDER BY cnt DESC, r.value"
        );
        let mut stmt = match conn.prepare(&sql) {
            Ok(stmt) => stmt,
            Err(_) => return Vec::new(),
        };
        let rows = match stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        }) {
            Ok(rows) => rows,
            Err(_) => return Vec::new(),
        };
        rows.filter_map(Result::ok).collect()
    };
    let to_items = |items: Vec<(String, i64)>| -> Vec<Value> {
        items
            .into_iter()
            .map(|(value, count)| json!({ "value": value, "count": count }))
            .collect()
    };
    json!({
        "tags": to_items(count_for("tag_registry", "meeting_tags", "tag")),
        "people": to_items(count_for("person_registry", "meeting_people", "person")),
    })
}

/// Отметка шага: id вида `ai-<index>` (шаг сводки в summary_json)
/// или `user-<rowid>` (личный шаг в meeting_steps).
pub fn micromeet_set_step_done(
    app: AppHandle,
    id: String,
    step_id: String,
    done: bool,
) -> Result<(), String> {
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    if let Some(row_id) = step_id.strip_prefix("user-") {
        let row_id: i64 = row_id
            .parse()
            .map_err(|_| "Некорректный id шага".to_string())?;
        conn.execute(
            "UPDATE meeting_steps SET done = ?3, updated_at_ms = ?4 WHERE id = ?2 AND meeting_id = ?1 AND source = 'user'",
            rusqlite::params![id, row_id, done, chrono::Utc::now().timestamp_millis()],
        )
        .map_err(|error| error.to_string())?;
        return Ok(());
    }
    let Some(index) = step_id
        .strip_prefix("ai-")
        .and_then(|v| v.parse::<usize>().ok())
    else {
        return Err("Некорректный id шага".into());
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT summary_json FROM meetings WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get(0),
        )
        .map_err(|_| "Встреча не найдена".to_string())?;
    let Some(raw) = raw else {
        return Err("У встречи нет сводки".into());
    };
    let mut summary: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let steps = summary
        .get_mut("steps")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "Сводка без шагов".to_string())?;
    let step = steps
        .get_mut(index)
        .ok_or_else(|| "Шаг не найден".to_string())?;
    if let Some(obj) = step.as_object_mut() {
        obj.insert("done".into(), json!(done));
    }
    conn.execute(
        "UPDATE meetings SET summary_json = ?2 WHERE id = ?1",
        rusqlite::params![id, summary.to_string()],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

/// Добавить личный шаг (owner «Я», source user). Переживает regenerate сводки.
pub fn micromeet_add_personal_step(
    app: AppHandle,
    id: String,
    task: String,
) -> Result<StepDto, String> {
    let task = task.trim().to_string();
    if task.is_empty() {
        return Err("Пустой шаг".into());
    }
    if task.len() > 500 {
        return Err("Слишком длинный шаг (максимум 500 символов)".into());
    }
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    let exists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM meetings WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get::<_, i64>(0),
        )
        .map(|count| count > 0)
        .unwrap_or(false);
    if !exists {
        return Err("Встреча не найдена".into());
    }
    let now = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "INSERT INTO meeting_steps (meeting_id, owner_name, task, done, source, sort_order, created_at_ms, updated_at_ms) \
         VALUES (?1, 'Я', ?2, 0, 'user',
             COALESCE((SELECT MAX(sort_order) + 1 FROM meeting_steps WHERE meeting_id = ?1), 0), ?3, ?3)",
        rusqlite::params![id, task, now],
    )
    .map_err(|error| error.to_string())?;
    let row_id = conn.last_insert_rowid();
    Ok(StepDto {
        id: format!("user-{row_id}"),
        owner: "Я".into(),
        task,
        done: false,
        source: "user".into(),
    })
}

/// Удалить личный шаг. AI-шаги удаляются через micromeet_delete_ai_step (крестик).
pub fn micromeet_delete_step(app: AppHandle, id: String, step_id: String) -> Result<(), String> {
    let Some(row_id) = step_id
        .strip_prefix("user-")
        .and_then(|v| v.parse::<i64>().ok())
    else {
        return Err("Неизвестный шаг".into());
    };
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "DELETE FROM meeting_steps WHERE id = ?2 AND meeting_id = ?1 AND source = 'user'",
        rusqlite::params![id, row_id],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

/// Удалить шаг ИИ из сводки (крестик в «Следующих шагах»).
/// index — позиция в массиве summary_json.steps; после удаления id остальных
/// шагов (ai-N) пересчитываются при следующем get_meeting.
pub fn micromeet_delete_ai_step(app: AppHandle, id: String, index: usize) -> Result<(), String> {
    let json_str: Option<String> = {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        conn.query_row(
            "SELECT summary_json FROM meetings WHERE id = ?1",
            rusqlite::params![id],
            |row| row.get::<_, Option<String>>(0),
        )
        .map_err(|error| error.to_string())?
    };
    let Some(json_str) = json_str else {
        return Err("Сводка не найдена".into());
    };
    let mut summary: Value = serde_json::from_str(&json_str).map_err(|error| error.to_string())?;
    let steps = summary
        .get_mut("steps")
        .and_then(Value::as_array_mut)
        .ok_or("В сводке нет шагов")?;
    if index >= steps.len() {
        return Err("Шаг не найден — обнови список".into());
    }
    steps.remove(index);
    let updated = summary.to_string();
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "UPDATE meetings SET summary_json = ?2 WHERE id = ?1",
        rusqlite::params![id, updated],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn micromeet_delete_meeting(
    app: AppHandle,
    window: crate::host::Window,
    id: String,
    delete_audio: Option<bool>,
) -> Result<(), String> {
    crate::ipc_scope::require_window(&window, &["micro-meet"])?;
    if !valid_meeting_id(&id) {
        return Err("Некорректный идентификатор встречи".into());
    }
    let track_paths: Vec<String> = {
        let conn = db(&app).lock().expect("meetings.db mutex poisoned");
        let mut stmt = conn
            .prepare("SELECT path FROM tracks WHERE meeting_id = ?1")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![id], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        let paths = rows.filter_map(Result::ok).collect();
        drop(stmt);
        paths
    };
    // Аудио удаляем с диска, если пользователь не снял галочку «Удалить аудиозапись встречи».
    if delete_audio.unwrap_or(true) {
        remove_audio_files(&app, &track_paths, &id);
    }
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    conn.execute(
        "DELETE FROM transcript_lines WHERE meeting_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|error| error.to_string())?;
    if FTS_AVAILABLE.load(Ordering::Acquire) {
        let _ = conn.execute(
            "DELETE FROM transcript_fts WHERE meeting_id = ?1",
            rusqlite::params![id],
        );
    }
    conn.execute(
        "DELETE FROM tracks WHERE meeting_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "DELETE FROM meeting_tags WHERE meeting_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "DELETE FROM meeting_people WHERE meeting_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|error| error.to_string())?;
    conn.execute(
        "DELETE FROM meeting_steps WHERE meeting_id = ?1",
        rusqlite::params![id],
    )
    .map_err(|error| error.to_string())?;
    conn.execute("DELETE FROM meetings WHERE id = ?1", rusqlite::params![id])
        .map_err(|error| error.to_string())?;
    drop(conn);
    Ok(())
}

pub fn micromeet_search(app: AppHandle, query: String) -> Vec<MeetingSummary> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Vec::new();
    }
    let conn = db(&app).lock().expect("meetings.db mutex poisoned");
    // 1) Совпадения в названиях.
    let mut results = Vec::new();
    let pattern = format!("%{}%", query.replace(['%', '_'], ""));
    {
        let sql =
            format!("{MEETING_SUMMARY_QUERY} WHERE m.title LIKE ?1 ORDER BY m.started_at_ms DESC");
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map(rusqlite::params![pattern], |row| {
                meeting_summary_from_row(&conn, row)
            }) {
                for row in rows.filter_map(Result::ok) {
                    if !results.iter().any(|m: &MeetingSummary| m.id == row.id) {
                        results.push(row);
                    }
                }
            }
        }
    }
    // 2) Совпадения в расшифровках (FTS5 или LIKE-фолбэк).
    let transcript_ids: Vec<String> = if FTS_AVAILABLE.load(Ordering::Acquire) {
        let fts_query: String = query
            .split_whitespace()
            .map(|token| format!("\"{}\"", token.replace('"', "")))
            .collect::<Vec<_>>()
            .join(" ");
        let mut stmt = match conn
            .prepare("SELECT DISTINCT meeting_id FROM transcript_fts WHERE transcript_fts MATCH ?1")
        {
            Ok(stmt) => stmt,
            Err(_) => return results,
        };
        let rows = match stmt.query_map(rusqlite::params![fts_query], |row| row.get::<_, String>(0))
        {
            Ok(rows) => rows,
            Err(_) => return results,
        };
        rows.filter_map(Result::ok).collect()
    } else {
        let mut stmt = match conn
            .prepare("SELECT DISTINCT meeting_id FROM transcript_lines WHERE text LIKE ?1")
        {
            Ok(stmt) => stmt,
            Err(_) => return results,
        };
        let rows = match stmt.query_map(rusqlite::params![pattern], |row| row.get::<_, String>(0)) {
            Ok(rows) => rows,
            Err(_) => return results,
        };
        rows.filter_map(Result::ok).collect()
    };
    for id in transcript_ids {
        if results.iter().any(|m: &MeetingSummary| m.id == id) {
            continue;
        }
        let sql = format!("{MEETING_SUMMARY_QUERY} WHERE m.id = ?1");
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(summary) = stmt.query_row(rusqlite::params![id], |row| {
                meeting_summary_from_row(&conn, row)
            }) {
                results.push(summary);
            }
        }
    }
    results
}

// ==== Экспорт / открытие ====

fn format_seconds(total: f64) -> String {
    let secs = total.round() as i64;
    format!(
        "{:02}:{:02}:{:02}",
        secs / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

fn validate_markdown_export_path(path: &Path) -> Result<(), String> {
    if path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case("md"))
    {
        Ok(())
    } else {
        Err("Выберите файл с расширением .md. Экспорт не изменяет выбранное имя файла.".into())
    }
}

fn write_markdown_export(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    validate_markdown_export_path(path)?;
    let parent = path
        .parent()
        .ok_or("Не удалось определить папку экспорта")?;
    fs::create_dir_all(parent).map_err(|error| format!("Не удалось создать каталог: {error}"))?;
    let staged = parent.join(format!(".meeting-export-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    // Acquire ownership before installing cleanup: a create_new collision must
    // never remove a file belonging to somebody else.
    let mut file = options
        .open(&staged)
        .map_err(|error| format!("Не удалось подготовить экспорт: {error}"))?;
    let result = (|| {
        file.write_all(content.as_bytes())?;
        drop(file);
        crate::file_publish::replace(&staged, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staged);
    }
    result.map_err(|error: std::io::Error| format!("Не удалось сохранить экспорт: {error}"))
}

#[cfg(test)]
mod markdown_export_tests {
    use super::*;

    #[test]
    fn wrong_extension_never_overwrites_selected_file_or_markdown_sibling() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&directory).unwrap();
        let selected = directory.join("selected.txt");
        let sibling = directory.join("selected.md");
        fs::write(&selected, b"selected original").unwrap();
        fs::write(&sibling, b"sibling original").unwrap();
        assert!(write_markdown_export(&selected, "new export").is_err());
        assert_eq!(fs::read(&selected).unwrap(), b"selected original");
        assert_eq!(fs::read(&sibling).unwrap(), b"sibling original");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 2);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn completed_markdown_replaces_only_the_exact_selected_path() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let selected = directory.join("selected.MD");
        for text in ["first export", "replacement export"] {
            write_markdown_export(&selected, text).unwrap();
            assert_eq!(fs::read_to_string(&selected).unwrap(), text);
            assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn failed_markdown_publication_removes_staging_and_keeps_destination() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let target = directory.join("directory.md");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"original").unwrap();
        assert!(write_markdown_export(&target, "new export").is_err());
        assert_eq!(fs::read(target.join("keep.txt")).unwrap(), b"original");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn locked_markdown_keeps_old_content_and_cleans_staging() {
        use std::os::windows::fs::OpenOptionsExt;
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&directory).unwrap();
        let selected = directory.join("selected.md");
        fs::write(&selected, b"original").unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&selected)
            .unwrap();
        assert!(write_markdown_export(&selected, "new export").is_err());
        drop(locked);
        assert_eq!(fs::read(&selected).unwrap(), b"original");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        fs::remove_dir_all(directory).unwrap();
    }
}

pub fn micromeet_export_meeting(
    app: AppHandle,
    id: String,
    target_path: Option<String>,
) -> Result<String, String> {
    let detail = micromeet_get_meeting(app.clone(), id.clone())?;
    let mut md = String::new();
    md.push_str(&format!("# {}\n\n", detail.title));
    let started = chrono::DateTime::from_timestamp_millis(detail.started_at_ms)
        .map(|dt| {
            dt.with_timezone(&chrono::Local)
                .format("%d.%m.%Y %H:%M")
                .to_string()
        })
        .unwrap_or_default();
    md.push_str(&format!("- **Дата:** {started}\n"));
    md.push_str(&format!(
        "- **Длительность:** {}\n",
        format_seconds(detail.duration_sec)
    ));
    if !detail.source_app.trim().is_empty() {
        md.push_str(&format!("- **Источник:** {}\n", detail.source_app.trim()));
    }
    if !detail.tags.is_empty() {
        md.push_str(&format!("- **Теги:** {}\n", detail.tags.join(", ")));
    }
    if !detail.people.is_empty() {
        md.push_str(&format!("- **Участники:** {}\n", detail.people.join(", ")));
    }
    md.push('\n');

    if let Some(summary) = &detail.summary {
        md.push_str("## Сводка\n\n");
        if let Some(sections) = summary.get("sections").and_then(Value::as_array) {
            for section in sections {
                if let Some(h) = section.get("h").and_then(Value::as_str) {
                    md.push_str(&format!("### {h}\n\n"));
                }
                if let Some(items) = section.get("items").and_then(Value::as_array) {
                    for item in items {
                        md.push_str(&format!("- {item}\n"));
                    }
                }
                md.push('\n');
            }
        }
        if let Some(steps) = summary.get("steps").and_then(Value::as_array) {
            if !steps.is_empty() {
                md.push_str("### Next steps\n\n");
                for step in steps {
                    let who = step.get("who").and_then(Value::as_str).unwrap_or("—");
                    let task = step.get("task").and_then(Value::as_str).unwrap_or("");
                    let done = step.get("done").and_then(Value::as_bool).unwrap_or(false);
                    md.push_str(&format!(
                        "- [{}] **{}**: {}\n",
                        if done { "x" } else { " " },
                        who,
                        task
                    ));
                }
                md.push('\n');
            }
        }
    } else if let Some(raw) = &detail.summary_raw {
        md.push_str("## Сводка (сырой ответ модели)\n\n");
        md.push_str(raw.trim());
        md.push_str("\n\n");
    }

    // Личные шаги (source user) идут после шагов сводки.
    let personal: Vec<&StepDto> = detail
        .steps
        .iter()
        .filter(|step| step.source == "user")
        .collect();
    if !personal.is_empty() {
        md.push_str("## Следующие шаги (личные)\n\n");
        for step in personal {
            md.push_str(&format!(
                "- [{}] **{}**: {}\n",
                if step.done { "x" } else { " " },
                step.owner,
                step.task
            ));
        }
        md.push('\n');
    }

    if !detail.transcript.is_empty() {
        md.push_str("## Расшифровка\n\n");
        for line in &detail.transcript {
            let who = match line.speaker.as_str() {
                "me" => "Я",
                "them" => "Собеседник",
                other => other,
            };
            md.push_str(&format!(
                "**[{}] {}:** {}\n\n",
                format_seconds(line.t_start_sec),
                who,
                line.text
            ));
        }
    }

    // Путь: выбранный пользователем в диалоге сохранения, иначе папка по умолчанию.
    // Диалог открывается командой pick_save_path, которая регистрирует путь как
    // одобренный пользователем — поэтому ensure_allowed его пропустит.
    let path = match target_path
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
    {
        Some(target) => {
            let path = crate::path_scope::ensure_allowed(&app, &target)?;
            validate_markdown_export_path(&path)?;
            path
        }
        None => {
            let dir = crate::portable::data_dir(&app)
                .map(|dir| dir.join("micromeet").join("exports"))
                .map_err(|error| format!("Не удалось определить каталог экспорта: {error}"))?;
            fs::create_dir_all(&dir)
                .map_err(|error| format!("Не удалось создать каталог экспорта: {error}"))?;
            let safe_title: String = detail
                .title
                .chars()
                .map(|c| {
                    if c.is_alphanumeric() || c == ' ' || c == '-' || c == '_' || c == '.' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let safe_title = safe_title.trim().replace(' ', "_");
            let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
            dir.join(format!("{safe_title}-{stamp}.md"))
        }
    };
    write_markdown_export(&path, &md)?;
    Ok(path.to_string_lossy().to_string())
}

pub fn micromeet_reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    let target = crate::path_scope::ensure_allowed(&app, &path)?;
    let dir = if target.is_dir() {
        target
    } else {
        target
            .parent()
            .map(|p| p.to_path_buf())
            .ok_or("Некорректный путь")?
    };
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer").arg(&dir).spawn();
    #[cfg(not(target_os = "windows"))]
    let result = std::process::Command::new("xdg-open").arg(&dir).spawn();
    let _ = &app;
    result
        .map(|_| ())
        .map_err(|error| format!("Не удалось открыть папку: {error}"))
}

// ==== Команды: настройки / сервер ====

pub fn micromeet_get_config(app: AppHandle) -> Result<Value, String> {
    let settings = read_meet_settings(&app);
    let has_api_key = if settings.provider_id.is_empty() {
        false
    } else {
        ai_providers::provider_api_key(&settings.provider_id)?.is_some()
    };
    let has_connection = if settings.provider_id.is_empty() {
        false
    } else {
        resolve_provider(&app, &settings.provider_id)
            .map(|(kind, _)| has_api_key || !ai_providers::provider_requires_key(&kind))
            .unwrap_or(false)
    };
    // Общий реестр, только метаданные (без ключей).
    let mut providers = Vec::new();
    if let Some(items) = load_settings_value(&app)
        .get("providers")
        .and_then(Value::as_array)
    {
        for provider in items {
            let Some(id) = provider.get("id").and_then(Value::as_str) else {
                continue;
            };
            let models: Vec<Value> = provider
                .get("models")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(|model| {
                            let model_id = model.get("id").and_then(Value::as_str)?;
                            Some(json!({
                                "id": model_id,
                                "enabled": model.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let has_key = ai_providers::provider_api_key(id).ok().flatten().is_some();
            providers.push(json!({
                "id": id,
                "name": provider.get("name").and_then(Value::as_str).unwrap_or(id),
                "type": provider.get("type").and_then(Value::as_str).unwrap_or("openai-format"),
                "hasApiKey": has_key,
                "models": models,
            }));
        }
    }
    Ok(json!({
        "providerId": settings.provider_id,
        "chunkSeconds": settings.chunk_seconds,
        "language": settings.language,
        "transcriptionMode": settings.transcription_mode,
        "summaryModel": settings.summary_model,
        "systemPrompt": settings.system_prompt,
        "transcriptionModel": settings.transcription_model,
        "keepRecordings": settings.keep_recordings,
        "storageDir": settings.storage_dir,
        "defaultStorageDir": crate::portable::data_dir(&app)
            .map(|dir| dir.join("micromeet").to_string_lossy().to_string())
            .unwrap_or_default(),
        "hasProvider": !settings.provider_id.is_empty(),
        "hasApiKey": has_api_key,
        "hasConnection": has_connection,
        "providers": providers,
    }))
}

pub fn micromeet_save_config(
    app: AppHandle,
    window: crate::host::Window,
    patch: Value,
) -> Result<Value, String> {
    let _settings_transaction = crate::settings_store::LOCK
        .lock()
        .map_err(|_| "Не удалось заблокировать настройки")?;

    crate::ipc_scope::require_window(&window, &["main", "micro-meet"])?;
    if window.label() == "micro-meet"
        && patch
            .as_object()
            .map(|patch| {
                patch
                    .keys()
                    .any(|key| !["summaryModel", "transcriptionModel"].contains(&key.as_str()))
            })
            .unwrap_or(true)
    {
        return Err("В этом окне можно изменять только модели встречи".into());
    }
    let path = settings_path(&app)?;
    let mut settings = load_settings_value(&app);
    if !settings.is_object() {
        settings = json!({});
    }
    let root = settings
        .as_object_mut()
        .expect("settings root is an object");
    let meet = root.entry("microMeet").or_insert_with(|| json!({}));
    if !meet.is_object() {
        *meet = json!({});
    }
    let meet = meet
        .as_object_mut()
        .expect("microMeet settings is an object");
    let previous_storage_dir = meet
        .get("storageDir")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    for key in [
        "providerId",
        "chunkSeconds",
        "language",
        "transcriptionMode",
        "summaryModel",
        "systemPrompt",
        "transcriptionModel",
        "keepRecordings",
        "storageDir",
        "microphoneDevice",
        "systemDevice",
    ] {
        if let Some(value) = patch.get(key) {
            meet.insert(key.into(), value.clone());
        }
    }
    // New storage roots must already have been chosen in a native dialog.
    if let Some(storage_dir) = meet
        .get("storageDir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let normalized = crate::path_scope::normalize(storage_dir)
            .ok_or_else(|| "Папка записей microMeet должна быть абсолютным путём.".to_string())?;
        if normalized.exists() && !normalized.is_dir() {
            return Err("Путь для записей microMeet указывает на файл, а не на папку.".into());
        }
        crate::path_scope::authorize_directory_change(&previous_storage_dir, storage_dir)?;
        meet.insert(
            "storageDir".into(),
            Value::String(normalized.to_string_lossy().into_owned()),
        );
    }
    crate::validate_settings(&settings)?;
    crate::settings_store::write(
        &path,
        serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?,
    )
    .map_err(|error| format!("Не удалось сохранить настройки: {error}"))?;
    micromeet_get_config(app)
}

pub fn micromeet_regenerate_summary(app: AppHandle, id: String) -> Result<(), String> {
    emit(
        &app,
        json!({ "kind": "status", "meetingId": id, "status": "summarizing" }),
    );
    spawn_summary_task(app, id);
    Ok(())
}

#[cfg(test)]
mod summary_batching_tests {
    use super::*;

    #[test]
    fn asr_queues_share_budget_with_inflight_jobs_and_reject_after_shutdown() {
        let budget = crate::resource_limits::Budget::new(8, 2);
        let first = TranscribeQueue::with_budget(budget.clone());
        let second = TranscribeQueue::with_budget(budget.clone());
        let job = || TranscribeJob {
            meeting_id: "synthetic".into(),
            speaker: "me".into(),
            offset_sec: 0.0,
            wav: vec![0; 4],
        };
        first.push(job()).unwrap();
        let inflight = first.pop().unwrap();
        second.push(job()).unwrap();
        assert!(second.push(job()).is_err());
        assert!(second.failed.load(Ordering::Acquire));
        assert_eq!(second.stats(), (0, 1));
        first.complete(); // A live request still owns its WAV, even after accounting completion.
        assert!(budget.acquire(1).is_err());
        drop(inflight);
        let permit = budget.acquire(4).unwrap();
        drop(permit);
        second.begin_shutdown();
        assert!(second.push(job()).is_err());
        drop(first);
        drop(second);
        assert!(budget.acquire(8).is_ok());
    }

    #[test]
    fn transcription_queue_drains_and_wakes_all_workers_on_shutdown() {
        let queue = Arc::new(TranscribeQueue::with_budget(
            crate::resource_limits::Budget::new(1024, 1024),
        ));
        let (done_tx, done_rx) = mpsc::channel();
        let workers: Vec<_> = (0..4)
            .map(|_| {
                let queue = queue.clone();
                let done = done_tx.clone();
                std::thread::spawn(move || {
                    while queue.pop().is_some() {
                        queue.complete();
                    }
                    done.send(()).unwrap();
                })
            })
            .collect();
        for _ in 0..500 {
            queue
                .push(TranscribeJob {
                    meeting_id: "fixture".into(),
                    speaker: "me".into(),
                    offset_sec: 0.0,
                    wav: Vec::new(),
                })
                .unwrap();
        }
        queue.wait_drain(Duration::from_secs(2));
        assert_eq!(queue.stats(), (500, 500));
        queue.begin_shutdown();
        for _ in 0..4 {
            done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        }
        for worker in workers {
            worker.join().unwrap();
        }
    }

    #[test]
    fn synthetic_asr_uses_wav_multipart_and_local_mock_only() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            loop {
                let mut chunk = [0u8; 4096];
                let count = socket.read(&mut chunk).unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
                assert!(request.len() < 128 * 1024);
                if let Some(header_end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers =
                        String::from_utf8_lossy(&request[..header_end]).to_ascii_lowercase();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .unwrap()
                        .trim()
                        .parse()
                        .unwrap();
                    if request.len() >= header_end + 4 + length {
                        break;
                    }
                }
            }
            let text = String::from_utf8_lossy(&request);
            assert!(text.starts_with("POST /v1/audio/transcriptions HTTP/1.1"));
            assert!(text.contains("audio/wav"));
            assert!(request.windows(4).any(|part| part == b"RIFF"));
            let body = r#"{"text":"Synthetic ASR sentence"}"#;
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        let client = ai_providers::http_client().unwrap();
        let result = crate::runtime::block_on(transcribe_chunk_request(
            &client,
            &format!("http://{address}"),
            "synthetic-test-key",
            "en",
            "test-model",
            None,
            micro_meet_audio::wav_bytes_from_samples(&[0; 1600]),
        ))
        .unwrap();
        assert_eq!(result, "Synthetic ASR sentence");
        server.join().unwrap();
    }

    #[test]
    fn legacy_database_copy_migrates_notes_once_without_changing_original() {
        let directory =
            std::env::temp_dir().join(format!("microthings-db-copy-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let original = directory.join("legacy.db");
        let copy = directory.join("copy.db");
        {
            let mut connection = rusqlite::Connection::open(&original).unwrap();
            init_schema(&mut connection).unwrap();
            connection.execute_batch("DROP TABLE meeting_steps;
                INSERT INTO meetings (id,title,status,started_at_ms,my_notes,summary_json)
                VALUES ('fixture','Synthetic legacy meeting','ready',1,'Synthetic legacy note','{}');
                INSERT INTO transcript_lines (meeting_id,t_start_sec,speaker,text)
                VALUES ('fixture',0,'Test speaker','Synthetic transcript');").unwrap();
        }
        let before = fs::read(&original).unwrap();
        fs::copy(&original, &copy).unwrap();
        {
            let mut connection = rusqlite::Connection::open(&copy).unwrap();
            init_schema(&mut connection).unwrap();
            init_schema(&mut connection).unwrap();
            let notes: String = connection
                .query_row(
                    "SELECT task FROM meeting_steps WHERE meeting_id='fixture'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(notes, "Synthetic legacy note");
            let steps: i64 = connection
                .query_row("SELECT count(*) FROM meeting_steps", [], |row| row.get(0))
                .unwrap();
            assert_eq!(steps, 1);
            let transcript: String = connection
                .query_row(
                    "SELECT text FROM transcript_lines WHERE meeting_id='fixture'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(transcript, "Synthetic transcript");
            let integrity: String = connection
                .query_row("PRAGMA integrity_check", [], |row| row.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
        }
        assert_eq!(fs::read(&original).unwrap(), before);
        fs::remove_file(original).unwrap();
        fs::remove_file(copy).unwrap();
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn meeting_id_rejects_traversal_absolute_paths_and_noncanonical_ids() {
        for id in [
            "../",
            "..",
            "/",
            "C:\\",
            "not-a-meeting",
            "{00000000-0000-0000-0000-000000000000}",
        ] {
            assert!(!valid_meeting_id(id));
        }
        assert!(valid_meeting_id(&uuid::Uuid::new_v4().to_string()));
    }

    #[test]
    fn audio_cleanup_preserves_unrelated_files_and_parent_directory() {
        let id = uuid::Uuid::new_v4().to_string();
        let base = std::env::temp_dir().join(format!("microthings-audit-{}", uuid::Uuid::new_v4()));
        let dir = base.join(&id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("track_me.wav"), b"audio fixture").unwrap();
        fs::write(dir.join("track_them.wav"), b"audio fixture").unwrap();
        fs::write(dir.join("keep.txt"), b"unrelated").unwrap();
        remove_meeting_audio_dir(&dir, &id);
        assert!(!dir.join("track_me.wav").exists());
        assert!(!dir.join("track_them.wav").exists());
        assert!(dir.join("keep.txt").exists());
        remove_meeting_audio_dir(&base, &id);
        assert!(base.exists());
        fs::remove_file(dir.join("keep.txt")).unwrap();
        remove_meeting_audio_dir(&dir, &id);
        assert!(!dir.exists());
        fs::remove_dir(base).unwrap();
    }

    #[test]
    fn short_transcript_stays_single_batch() {
        let transcript = "[00:01] Я: привет\n[00:05] Собеседник: привет".to_string();
        let batches = split_transcript_batches(&transcript);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0], transcript);
    }

    #[test]
    fn long_transcript_splits_by_budget_without_losing_lines() {
        let line = "[12:34] Собеседник: обсуждаем план на следующий квартал и сроки".repeat(4);
        let transcript = vec![line.as_str(); 600].join("\n");
        let batches = split_transcript_batches(&transcript);
        assert!(batches.len() > 1, "должно быть несколько фрагментов");
        for batch in &batches {
            assert!(
                batch.chars().count() <= SUMMARY_BATCH_CHARS + line.chars().count() + 1,
                "фрагмент не должен сильно превышать бюджет"
            );
        }
        let rejoined = batches.join("\n");
        assert_eq!(
            rejoined, transcript,
            "все строки расшифровки должны сохраниться по порядку"
        );
    }

    #[test]
    fn normalize_summary_dedupes_and_caps() {
        let value = json!({
            "sections": [
                { "h": "Обсудили", "items": ["Пункт один.", "  пункт   один ", "Пункт два", "Пункт три"] },
                { "h": "Решения", "items": (0..12).map(|i| format!("Решение {i}")).collect::<Vec<_>>() },
            ],
            "steps": [
                { "who": "Я", "task": "Отправить отчёт" },
                { "who": " я ", "task": "Отправить   отчёт." },
                { "who": "Аня", "task": "Подготовить презентацию" },
            ],
        });
        let normalized = normalize_summary(value);
        let sections = normalized["sections"].as_array().expect("sections");
        // Дубликаты «Пункт один.» / «пункт один» схлопнуты.
        let first = sections[0]["items"].as_array().expect("items");
        assert_eq!(first.len(), 3, "дубликат пункта должен быть удалён");
        // Лимит: 12 уникальных пунктов обрезаются до MAX_SUMMARY_ITEMS_PER_SECTION.
        let second = sections[1]["items"].as_array().expect("items");
        assert_eq!(second.len(), MAX_SUMMARY_ITEMS_PER_SECTION);
        // Дубли задачи (регистр и пробелы не важны) схлопнуты.
        let steps = normalized["steps"].as_array().expect("steps");
        assert_eq!(steps.len(), 2, "дубликат задачи должен быть удалён");
    }
}
