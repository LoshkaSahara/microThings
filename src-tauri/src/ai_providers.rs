use std::path::Path;
use std::time::Duration;

use crate::bridge::Channel;
use crate::host::AppHandle;
use futures_util::StreamExt;
use keyring::Entry;
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const KEYRING_SERVICE: &str = "com.microthings.ai-providers";
const ANTHROPIC_VERSION: &str = "2026-10-21";
const MAX_CHAT_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_CHAT_IMAGES_PER_MESSAGE: usize = 8;
const MAX_CHAT_IMAGES_PER_REQUEST: usize = 8;
const MAX_CHAT_IMAGE_BYTES_PER_REQUEST: u64 = 32 * 1024 * 1024;
const MAX_RENDERED_PDF_PAGES_PER_REQUEST: usize = 8;
const MAX_RENDERED_PDF_PAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RENDERED_PDF_BYTES_PER_REQUEST: usize = 20 * 1024 * 1024;
const MAX_RENDERED_PDF_DIMENSION: f32 = 2200.0;
const MAX_RENDERED_PDF_PIXELS: f32 = 3_000_000.0;
const PDF_RENDER_TARGET_DPI: f32 = 120.0;
const MAX_CHAT_PDF_BYTES: u64 = 20 * 1024 * 1024;
const MAX_CHAT_PDF_BYTES_PER_REQUEST: u64 = 40 * 1024 * 1024;
const MAX_CHAT_DOCUMENT_TEXT_BYTES: usize = 100_000;
const MAX_CHAT_TEXT_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_CHAT_TEXT_BYTES_PER_REQUEST: u64 = 20 * 1024 * 1024;
const MAX_CHAT_DOCUMENTS_PER_MESSAGE: usize = 6;
const MAX_CHAT_DOCUMENTS_PER_REQUEST: usize = 12;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestInput {
    pub id: String,
    #[serde(rename = "type")]
    pub provider_type: String,
    pub base_url: String,
    pub model_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatApiImage {
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub data_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatApiDocument {
    pub name: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub data_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatApiMessage {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub images: Vec<ChatApiImage>,
    #[serde(default)]
    pub documents: Vec<ChatApiDocument>,
}

struct LoadedChatImage {
    mime_type: &'static str,
    base64: String,
    byte_length: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestResult {
    pub message: String,
    pub models: Vec<String>,
    pub model_list_available: bool,
}

fn validate_provider_id(provider_id: &str) -> Result<(), String> {
    if provider_id.is_empty()
        || provider_id.len() > 100
        || !provider_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("Некорректный идентификатор провайдера".into());
    }
    Ok(())
}

fn credential_entry(provider_id: &str) -> Result<Entry, String> {
    validate_provider_id(provider_id)?;
    Entry::new(KEYRING_SERVICE, provider_id)
        .map_err(|error| format!("Не удалось обратиться к защищённому хранилищу системы: {error}"))
}

fn load_api_key(provider_id: &str) -> Result<Option<String>, String> {
    let entry = credential_entry(provider_id)?;
    Ok(entry
        .get_password()
        .ok()
        .filter(|value| !value.trim().is_empty()))
}

fn resolve_api_key(provider_id: &str, supplied: Option<String>) -> Result<Option<String>, String> {
    if let Some(value) = supplied
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return Ok(Some(value));
    }
    load_api_key(provider_id)
}

pub fn store_provider_api_key(
    window: crate::host::Window,
    provider_id: String,
    api_key: String,
) -> Result<(), String> {
    crate::ipc_scope::require_window(&window, &["main"])?;
    let key = api_key.trim();
    if key.is_empty() {
        return Err("API-ключ не может быть пустым".into());
    }
    if key.len() > 16_384 {
        return Err("API-ключ слишком длинный".into());
    }
    credential_entry(&provider_id)?
        .set_password(key)
        .map_err(|error| {
            format!("Не удалось сохранить API-ключ в защищённом хранилище системы: {error}")
        })
}

pub fn delete_provider_api_key(
    window: crate::host::Window,
    provider_id: String,
) -> Result<(), String> {
    crate::ipc_scope::require_window(&window, &["main"])?;
    let entry = credential_entry(&provider_id)?;
    // Deleting a key that is already absent is an idempotent operation.
    let _ = entry.delete_credential();
    Ok(())
}

fn validate_provider_type(provider_type: &str) -> Result<(), String> {
    match provider_type {
        "openai" | "claude" | "openai-format" | "ollama" | "lm-studio" => Ok(()),
        _ => Err("Неподдерживаемый тип AI-провайдера".into()),
    }
}

pub(crate) fn validate_api_base(base_url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(base_url).map_err(|_| "Некорректный Base URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("Base URL должен начинаться с http:// или https://".into());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "Base URL не должен содержать логин, пароль, query-параметры или fragment".into(),
        );
    }
    let loopback = parsed
        .host_str()
        .map(|host| {
            host.eq_ignore_ascii_case("localhost")
                || host
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .map(|ip| ip.is_loopback())
                    .unwrap_or(false)
        })
        .unwrap_or(false);
    if parsed.scheme() == "http" && !loopback {
        return Err("Для удалённого API требуется HTTPS. HTTP разрешён только для локального сервера на этом компьютере.".into());
    }
    Ok(parsed)
}

pub(crate) fn api_endpoint(base_url: &str, api_path: &str) -> Result<String, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Укажи Base URL провайдера".into());
    }
    let parsed = validate_api_base(base)?;

    let path = api_path.trim_start_matches('/');
    let suffix = if parsed.path().trim_end_matches('/').ends_with("/v1") && path.starts_with("v1/")
    {
        path.trim_start_matches("v1/")
    } else {
        path
    };
    let full = format!("{base}/{suffix}");
    reqwest::Url::parse(&full)
        .map(|url| url.to_string())
        .map_err(|_| "Не удалось сформировать URL API".to_string())
}

pub(crate) fn http_client() -> Result<Client, String> {
    http_client_builder()
        .build()
        .map_err(|error| format!("Не удалось создать HTTP-клиент: {error}"))
}

fn http_client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        // reqwest removes Authorization on cross-host redirects, but custom
        // x-api-key headers can survive. Keep credentials and request bodies
        // on the original origin, including its scheme and port.
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let same_origin = attempt
                .previous()
                .first()
                .map(|first| first.origin() == attempt.url().origin())
                .unwrap_or(false);
            if attempt.previous().len() >= 5 || !same_origin {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .timeout(Duration::from_secs(180))
        .connect_timeout(Duration::from_secs(20))
        .user_agent("microThings/0.1.0")
}

fn add_auth_headers(
    request: reqwest::RequestBuilder,
    provider_type: &str,
    api_key: Option<&str>,
) -> reqwest::RequestBuilder {
    match provider_type {
        "claude" => {
            let request = request.header("anthropic-version", ANTHROPIC_VERSION);
            if let Some(key) = api_key {
                request.header("x-api-key", key)
            } else {
                request
            }
        }
        _ => {
            if let Some(key) = api_key {
                request.bearer_auth(key)
            } else {
                request
            }
        }
    }
}

fn response_error_parts(status: StatusCode, _body: &str) -> String {
    let standard = match status {
        StatusCode::UNAUTHORIZED => "API-ключ не принят. Проверь ключ и его срок действия.",
        StatusCode::FORBIDDEN => "У ключа нет доступа к этому API или выбранному ресурсу.",
        StatusCode::NOT_FOUND => "Endpoint не найден. Проверь Base URL и путь API.",
        StatusCode::TOO_MANY_REQUESTS => "Слишком много запросов или исчерпан лимит провайдера.",
        StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT => {
            "Провайдер не ответил вовремя."
        }
        StatusCode::BAD_REQUEST => "Провайдер отклонил запрос. Проверь модель и параметры.",
        _ if status.is_server_error() => "На стороне AI-провайдера произошла ошибка.",
        _ => "AI-провайдер вернул ошибку.",
    };
    // Providers can echo credentials or submitted documents in errors. This
    // string also reaches background-task logs and the meeting database.
    format!("{standard} (HTTP {})", status.as_u16())
}

/// Паттерны имён моделей, которые не предназначены для чата:
/// распознавание речи (whisper), синтез речи (tts), классификаторы (guard),
/// эмбеддинги (embed). Такие модели не поддерживают чат-стриминг
/// («text classification models do not support streaming» и т.п.),
/// поэтому не показываем их в списке чатовых моделей провайдера.
const NON_CHAT_MODEL_PATTERNS: &[&str] = &["whisper", "tts", "guard", "embed"];

fn is_chat_model(model_id: &str) -> bool {
    let id = model_id.to_lowercase();
    !NON_CHAT_MODEL_PATTERNS
        .iter()
        .any(|pattern| id.contains(pattern))
}

fn extract_model_ids(value: &Value) -> Vec<String> {
    let items = value
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| value.get("models").and_then(Value::as_array));
    let mut models = items
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("id").or_else(|| item.get("name")))
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .filter(|id| is_chat_model(id))
        .map(str::to_string)
        .collect::<Vec<_>>();
    models.sort_by_key(|left| left.to_lowercase());
    models.dedup();
    models.truncate(300);
    models
}

async fn test_chat_completion(
    client: &Client,
    base_url: &str,
    api_key: Option<&str>,
    model_id: &str,
) -> Result<(), String> {
    let url = api_endpoint(base_url, "v1/chat/completions")?;
    let request = client
        .post(url)
        .header("content-type", "application/json")
        .json(&json!({
            "model": model_id,
            "messages": [{"role": "user", "content": "Reply with exactly OK."}]
        }));
    let response = add_auth_headers(request, "openai-format", api_key)
        .send()
        .await
        .map_err(|error| format!("Не удалось подключиться к API: {error}"))?;
    let status = response.status();
    if status.is_success() {
        Ok(())
    } else {
        let body = crate::resource_limits::response_text(response).await?;
        Err(response_error_parts(status, &body))
    }
}

async fn test_claude_completion(
    client: &Client,
    base_url: &str,
    api_key: &str,
    model_id: &str,
) -> Result<(), String> {
    let url = api_endpoint(base_url, "v1/messages")?;
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .header("anthropic-version", ANTHROPIC_VERSION)
        .header("x-api-key", api_key)
        .json(&json!({
            "model": model_id,
            "max_tokens": 8,
            "messages": [{"role": "user", "content": "Reply with OK."}]
        }))
        .send()
        .await
        .map_err(|error| format!("Не удалось подключиться к Claude API: {error}"))?;
    let status = response.status();
    if status.is_success() {
        Ok(())
    } else {
        let body = crate::resource_limits::response_text(response).await?;
        Err(response_error_parts(status, &body))
    }
}

pub async fn test_ai_provider_connection(
    window: crate::host::Window,
    provider: ProviderTestInput,
    api_key: Option<String>,
) -> Result<ProviderTestResult, String> {
    let _request_permit = crate::resource_limits::request_permit()?;
    crate::ipc_scope::require_window(&window, &["main"])?;
    validate_provider_type(&provider.provider_type)?;
    validate_provider_id(&provider.id)?;

    let key = if matches!(provider.provider_type.as_str(), "ollama" | "lm-studio")
        && api_key.as_deref().map(str::trim).unwrap_or("").is_empty()
    {
        let settings = read_settings(window.app_handle())?;
        let saved = settings
            .get("providers")
            .and_then(Value::as_array)
            .and_then(|items| {
                items.iter().find(|item| {
                    item.get("id").and_then(Value::as_str) == Some(provider.id.as_str())
                })
            });
        if saved
            .and_then(|item| item.get("hasApiKey"))
            .and_then(Value::as_bool)
            == Some(true)
        {
            load_api_key(&provider.id)?
        } else {
            None
        }
    } else {
        resolve_api_key(&provider.id, api_key)?
    };
    if matches!(provider.provider_type.as_str(), "openai" | "claude") && key.is_none() {
        return Err("Для этого провайдера требуется API-ключ".into());
    }

    let client = http_client()?;
    let path = if provider.provider_type == "claude" {
        "v1/models?limit=100"
    } else {
        "v1/models"
    };
    let url = api_endpoint(&provider.base_url, path)?;
    let response = add_auth_headers(client.get(url), &provider.provider_type, key.as_deref())
        .send()
        .await
        .map_err(|error| format!("Не удалось подключиться к API: {error}"))?;

    let status = response.status();
    let body = crate::resource_limits::response_text(response).await?;
    if status.is_success() {
        let parsed: Value = serde_json::from_str(&body)
            .map_err(|_| "API ответил невалидным JSON. Проверь Base URL: он должен вести на API, а не на веб-страницу.".to_string())?;
        let models = extract_model_ids(&parsed);
        let count = models.len();
        if count == 0 {
            if let Some(model_id) = provider
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                match provider.provider_type.as_str() {
                    "claude" => {
                        test_claude_completion(
                            &client,
                            &provider.base_url,
                            key.as_deref().ok_or("Для Claude требуется API-ключ")?,
                            model_id,
                        )
                        .await?;
                    }
                    "openai" | "openai-format" | "ollama" | "lm-studio" => {
                        test_chat_completion(&client, &provider.base_url, key.as_deref(), model_id)
                            .await?;
                    }
                    _ => unreachable!(),
                }
                return Ok(ProviderTestResult {
                    message: "Подключение и тестовый запрос успешны. Список моделей не вернулся — используй Model ID, добавленный вручную.".into(),
                    models: Vec::new(),
                    model_list_available: false,
                });
            }
        }
        return Ok(ProviderTestResult {
            message: if count > 0 {
                format!("Подключение успешно. Найдено моделей: {count}.")
            } else {
                "Подключение успешно, но список моделей пуст. Добавь Model ID вручную.".into()
            },
            models,
            model_list_available: count > 0,
        });
    }

    let error_text = response_error_parts(status, &body);
    if let Some(model_id) = provider
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        match provider.provider_type.as_str() {
            "claude" => {
                test_claude_completion(
                    &client,
                    &provider.base_url,
                    key.as_deref().ok_or("Для Claude требуется API-ключ")?,
                    model_id,
                )
                .await?;
            }
            "openai" | "openai-format" | "ollama" | "lm-studio" => {
                test_chat_completion(&client, &provider.base_url, key.as_deref(), model_id).await?;
            }
            _ => unreachable!(),
        }
        return Ok(ProviderTestResult {
            message: "Тестовый запрос успешен. Список моделей недоступен — используй Model ID, добавленный вручную.".into(),
            models: Vec::new(),
            model_list_available: false,
        });
    }

    Err(format!(
        "{error_text}\nДобавь Model ID вручную и нажми «Тест» ещё раз."
    ))
}

fn read_settings(app: &AppHandle) -> Result<Value, String> {
    crate::load_settings(app.clone())
}

fn message_content_to_text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("")
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0] as u32;
        let second = chunk.get(1).copied().unwrap_or(0) as u32;
        let third = chunk.get(2).copied().unwrap_or(0) as u32;
        let value = (first << 16) | (second << 8) | third;
        output.push(TABLE[((value >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((value >> 12) & 0x3f) as usize] as char);
        output.push(if chunk.len() > 1 {
            TABLE[((value >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            TABLE[(value & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn decode_base64(value: &str, image_name: &str) -> Result<Vec<u8>, String> {
    if value.is_empty() || !value.len().is_multiple_of(4) {
        return Err(format!(
            "Не удалось декодировать файл «{}» из буфера обмена.",
            image_name
        ));
    }

    let mut output = Vec::with_capacity(value.len() / 4 * 3);
    let mut accumulator = 0u32;
    let mut bits = 0u32;
    let mut padding_started = false;

    for byte in value.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => (byte - b'A') as u32,
            b'a'..=b'z' => (byte - b'a' + 26) as u32,
            b'0'..=b'9' => (byte - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                padding_started = true;
                continue;
            }
            _ => return Err(format!("Некорректные данные файла «{}».", image_name)),
        };
        if padding_started {
            return Err(format!("Некорректная кодировка файла «{}».", image_name));
        }
        accumulator = (accumulator << 6) | digit;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((accumulator >> bits) as u8);
            accumulator &= (1u32 << bits).saturating_sub(1);
        }
    }

    Ok(output)
}

fn load_chat_image(app: &AppHandle, image: &ChatApiImage) -> Result<LoadedChatImage, String> {
    let (bytes, extension) = if let Some(encoded) = image.data_base64.as_deref() {
        let estimated_bytes = (encoded.len() as u64 / 4).saturating_mul(3);
        if estimated_bytes > MAX_CHAT_IMAGE_BYTES + 2 {
            return Err(format!(
                "Изображение «{}» превышает ограничение 10 МБ.",
                image.name
            ));
        }
        let mime_type = image
            .mime_type
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let extension = match mime_type.as_str() {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            _ => {
                return Err(format!(
                    "Изображение «{}»: поддерживаются только PNG, JPG, GIF и WEBP.",
                    image.name
                ))
            }
        };
        (decode_base64(encoded, &image.name)?, extension.to_string())
    } else {
        let path = image
            .path
            .as_deref()
            .ok_or_else(|| format!("Не удалось получить файл изображения «{}».", image.name))?;
        // Путь вложения должен быть одобрен пользователем (диалог/перетаскивание)
        // или находиться в каталогах данных приложения.
        let file_path = crate::path_scope::ensure_allowed(app, path)?;
        let extension = file_path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
            return Err(format!(
                "Изображение «{}»: поддерживаются только PNG, JPG, GIF и WEBP.",
                image.name
            ));
        }
        let metadata = std::fs::metadata(&file_path).map_err(|error| {
            format!("Не удалось прочитать изображение «{}»: {error}", image.name)
        })?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(format!(
                "Файл «{}» не является корректным изображением.",
                image.name
            ));
        }
        if metadata.len() > MAX_CHAT_IMAGE_BYTES {
            return Err(format!(
                "Изображение «{}» превышает ограничение 10 МБ.",
                image.name
            ));
        }
        let bytes = std::fs::read(&file_path).map_err(|error| {
            format!("Не удалось загрузить изображение «{}»: {error}", image.name)
        })?;
        (bytes, extension)
    };

    if bytes.is_empty() {
        return Err(format!(
            "Файл «{}» не является корректным изображением.",
            image.name
        ));
    }
    if bytes.len() as u64 > MAX_CHAT_IMAGE_BYTES {
        return Err(format!(
            "Изображение «{}» превышает ограничение 10 МБ.",
            image.name
        ));
    }

    let mime_type = match extension.as_str() {
        "png" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => "image/png",
        "jpg" | "jpeg" if bytes.starts_with(&[0xff, 0xd8, 0xff]) => "image/jpeg",
        "gif" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => "image/gif",
        "webp" if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" => {
            "image/webp"
        }
        _ => {
            return Err(format!(
                "Файл «{}» не прошёл проверку формата изображения.",
                image.name
            ))
        }
    };

    Ok(LoadedChatImage {
        mime_type,
        base64: encode_base64(&bytes),
        byte_length: bytes.len() as u64,
    })
}

fn load_chat_pdf(
    app: &AppHandle,
    document: &ChatApiDocument,
    total_pdf_bytes: &mut u64,
) -> Result<Vec<u8>, String> {
    let extension = Path::new(&document.name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if extension != "pdf"
        && !document
            .mime_type
            .as_deref()
            .is_some_and(|mime| mime.eq_ignore_ascii_case("application/pdf"))
    {
        return Err(format!(
            "Файл «{}» не является PDF-документом.",
            document.name
        ));
    }
    if let Some(mime_type) = document.mime_type.as_deref() {
        if !mime_type.is_empty() && !mime_type.eq_ignore_ascii_case("application/pdf") {
            return Err(format!(
                "Файл «{}» имеет неподдерживаемый MIME-тип.",
                document.name
            ));
        }
    }

    let bytes = if let Some(encoded) = document.data_base64.as_deref() {
        let estimated_bytes = (encoded.len() as u64 / 4).saturating_mul(3);
        if estimated_bytes > MAX_CHAT_PDF_BYTES + 2 {
            return Err(format!(
                "PDF «{}» превышает ограничение 20 МБ.",
                document.name
            ));
        }
        decode_base64(encoded, &document.name)?
    } else {
        let path = document
            .path
            .as_deref()
            .ok_or_else(|| format!("Не удалось получить содержимое PDF «{}».", document.name))?;
        // Путь вложения должен быть одобрен пользователем (диалог/перетаскивание)
        // или находиться в каталогах данных приложения.
        let file_path = crate::path_scope::ensure_allowed(app, path)?;
        let metadata = std::fs::metadata(&file_path)
            .map_err(|error| format!("Не удалось прочитать PDF «{}»: {error}", document.name))?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(format!(
                "PDF «{}» пустой или не является файлом.",
                document.name
            ));
        }
        if metadata.len() > MAX_CHAT_PDF_BYTES {
            return Err(format!(
                "PDF «{}» превышает ограничение 20 МБ.",
                document.name
            ));
        }
        std::fs::read(&file_path)
            .map_err(|error| format!("Не удалось загрузить PDF «{}»: {error}", document.name))?
    };

    if bytes.is_empty() {
        return Err(format!("PDF «{}» пустой.", document.name));
    }
    if bytes.len() as u64 > MAX_CHAT_PDF_BYTES {
        return Err(format!(
            "PDF «{}» превышает ограничение 20 МБ.",
            document.name
        ));
    }
    let header = &bytes[..bytes.len().min(1024)];
    if !header.windows(5).any(|window| window == b"%PDF-") {
        return Err(format!(
            "Файл «{}» не прошёл проверку формата PDF.",
            document.name
        ));
    }

    *total_pdf_bytes = (*total_pdf_bytes).saturating_add(bytes.len() as u64);
    if *total_pdf_bytes > MAX_CHAT_PDF_BYTES_PER_REQUEST {
        return Err("Общий размер PDF-файлов в запросе превышает 40 МБ.".into());
    }
    Ok(bytes)
}

fn truncate_pdf_text(text: &str) -> String {
    if text.len() <= MAX_CHAT_DOCUMENT_TEXT_BYTES {
        return text.to_string();
    }
    let mut end = MAX_CHAT_DOCUMENT_TEXT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}\n\n[Текст документа сокращён: превышен лимит извлечения.]",
        &text[..end]
    )
}

fn extract_pdf_text_from_bytes(bytes: &[u8], document_name: &str) -> String {
    match pdf_extract::extract_text_from_mem(bytes) {
        Ok(extracted) => {
            let trimmed = extracted.trim();
            if trimmed.is_empty() {
                format!(
                    "[В PDF «{}» не найден текстовый слой. Для визуального анализа страницы будут переданы как изображения.]",
                    document_name
                )
            } else {
                truncate_pdf_text(trimmed)
            }
        }
        Err(error) => format!(
            "[Не удалось извлечь текстовый слой PDF «{}»: {}. Будет выполнена попытка передать страницы как изображения.]",
            document_name,
            error
        ),
    }
}

fn pdf_render_dpi(width_points: f32, height_points: f32) -> Result<f32, String> {
    if !width_points.is_finite()
        || !height_points.is_finite()
        || width_points <= 0.0
        || height_points <= 0.0
    {
        return Err("PDF содержит страницу с некорректными размерами.".into());
    }

    let max_dimension_points = width_points.max(height_points);
    let area_points = width_points * height_points;
    let max_scale_by_dimension = MAX_RENDERED_PDF_DIMENSION / max_dimension_points;
    let max_scale_by_area = (MAX_RENDERED_PDF_PIXELS / area_points).sqrt();
    let scale = (PDF_RENDER_TARGET_DPI / 72.0)
        .min(max_scale_by_dimension)
        .min(max_scale_by_area);
    let dpi = 72.0 * scale;

    if !dpi.is_finite() || dpi < 8.0 {
        return Err("Размер страницы PDF слишком велик для безопасного рендеринга.".into());
    }
    Ok(dpi)
}

fn render_pdf_page_png(
    page: &rustium_pdf::Page,
    document: &rustium_pdf::Document,
    document_name: &str,
    page_number: usize,
) -> Result<Vec<u8>, String> {
    let initial_dpi = pdf_render_dpi(page.width(), page.height()).map_err(|error| {
        format!("Не удалось подготовить страницу {page_number} PDF «{document_name}»: {error}")
    })?;
    let mut dpi = initial_dpi;
    let mut last_size = 0usize;

    for _ in 0..4 {
        let mut render_options = rustium_pdf::RenderOptions::at_dpi(dpi);
        render_options.background = true;
        render_options.draw_text = true;
        render_options.draw_paths = true;
        render_options.draw_images = true;
        let rendered = page.render(document, render_options).map_err(|error| {
            format!("Не удалось отрендерить страницу {page_number} PDF «{document_name}»: {error}")
        })?;
        let png = rendered.to_png().map_err(|error| {
            format!("Не удалось сформировать изображение страницы {page_number} PDF «{document_name}»: {error}")
        })?;
        last_size = png.len();
        if last_size <= MAX_RENDERED_PDF_PAGE_BYTES {
            return Ok(png);
        }
        dpi *= 0.7;
        if dpi < 8.0 {
            break;
        }
    }

    Err(format!(
        "Изображение страницы {page_number} PDF «{document_name}» слишком велико даже после уменьшения разрешения ({} МБ).",
        last_size / (1024 * 1024)
    ))
}

fn render_pdf_pages(
    document_name: &str,
    bytes: Vec<u8>,
    max_pages: usize,
    max_total_rendered_bytes: usize,
    total_rendered_bytes: &mut usize,
) -> Result<(Vec<ChatApiImage>, usize, Option<String>), String> {
    let document = rustium_pdf::Document::from_bytes(bytes, None).map_err(|error| {
        format!("Не удалось открыть PDF «{document_name}» для визуального анализа: {error}")
    })?;
    let page_count = document.page_count();
    if page_count == 0 {
        return Err(format!("В PDF «{document_name}» нет страниц."));
    }

    let pages_to_render = page_count.min(max_pages);
    let mut images = Vec::with_capacity(pages_to_render);
    let mut partial_render_warning: Option<String> = None;
    for page_index in 0..pages_to_render {
        if *total_rendered_bytes >= max_total_rendered_bytes {
            break;
        }

        let page_number = page_index + 1;
        let page = match document.page(page_index) {
            Ok(page) => page,
            Err(error) => {
                let message = format!(
                    "Не удалось прочитать страницу {page_number} PDF «{document_name}»: {error}"
                );
                if images.is_empty() {
                    return Err(message);
                }
                partial_render_warning = Some(message);
                break;
            }
        };
        let png = match render_pdf_page_png(&page, &document, document_name, page_number) {
            Ok(png) => png,
            Err(error) => {
                if images.is_empty() {
                    return Err(error);
                }
                partial_render_warning = Some(error);
                break;
            }
        };
        if (*total_rendered_bytes).saturating_add(png.len()) > max_total_rendered_bytes {
            break;
        }

        *total_rendered_bytes = (*total_rendered_bytes).saturating_add(png.len());
        images.push(ChatApiImage {
            name: format!("{} — страница {}.png", document_name, page_number),
            path: None,
            mime_type: Some("image/png".into()),
            data_base64: Some(encode_base64(&png)),
        });
    }

    Ok((images, page_count, partial_render_warning))
}

fn document_extension(name: &str) -> String {
    let base_name = name.rsplit(['/', '\\']).next().unwrap_or(name);
    if base_name.eq_ignore_ascii_case(".env") {
        return "env".to_string();
    }
    if base_name.eq_ignore_ascii_case("Dockerfile") {
        return "dockerfile".to_string();
    }
    if base_name.eq_ignore_ascii_case("Makefile") {
        return "makefile".to_string();
    }
    Path::new(base_name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_pdf_document(document: &ChatApiDocument) -> bool {
    document_extension(&document.name) == "pdf"
        || document
            .mime_type
            .as_deref()
            .is_some_and(|mime| mime.eq_ignore_ascii_case("application/pdf"))
}

fn is_supported_text_document(document: &ChatApiDocument) -> bool {
    const EXTENSIONS: &[&str] = &[
        "txt",
        "md",
        "markdown",
        "csv",
        "tsv",
        "json",
        "jsonc",
        "jsonl",
        "ndjson",
        "xml",
        "yaml",
        "yml",
        "toml",
        "ini",
        "cfg",
        "conf",
        "properties",
        "log",
        "html",
        "htm",
        "css",
        "js",
        "mjs",
        "cjs",
        "ts",
        "tsx",
        "jsx",
        "py",
        "pyw",
        "rs",
        "go",
        "java",
        "kt",
        "kts",
        "c",
        "h",
        "cc",
        "cpp",
        "hpp",
        "cs",
        "php",
        "rb",
        "swift",
        "sql",
        "sh",
        "bash",
        "zsh",
        "ps1",
        "bat",
        "cmd",
        "gradle",
        "graphql",
        "gql",
        "proto",
        "ipynb",
        "env",
        "dockerfile",
        "makefile",
        "rtf",
        "rst",
        "adoc",
        "tex",
        "latex",
        "diff",
        "patch",
        "config",
    ];
    let extension = document_extension(&document.name);
    let mime = document
        .mime_type
        .as_deref()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    EXTENSIONS.contains(&extension.as_str())
        || mime.starts_with("text/")
        || matches!(
            mime.as_str(),
            "application/json"
                | "application/ld+json"
                | "application/xml"
                | "application/yaml"
                | "application/x-yaml"
                | "application/toml"
                | "application/javascript"
                | "application/x-ndjson"
                | "application/x-ipynb+json"
                | "application/rtf"
                | "application/sql"
        )
}

fn load_chat_text_document(
    app: &AppHandle,
    document: &ChatApiDocument,
    total_text_bytes: &mut u64,
) -> Result<Vec<u8>, String> {
    if !is_supported_text_document(document) {
        return Err(format!(
            "Формат файла «{}» не поддерживается для чтения. Поддерживаются TXT, Markdown, CSV, JSON, XML, YAML, TOML и текстовые файлы с исходным кодом.",
            document.name
        ));
    }

    let mime = document
        .mime_type
        .as_deref()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if !mime.is_empty()
        && !(mime.starts_with("text/")
            || matches!(
                mime.as_str(),
                "application/json"
                    | "application/ld+json"
                    | "application/xml"
                    | "application/yaml"
                    | "application/x-yaml"
                    | "application/toml"
                    | "application/javascript"
                    | "application/x-ndjson"
                    | "application/x-ipynb+json"
                    | "application/rtf"
                    | "application/vnd.ms-excel"
                    | "application/sql"
                    | "application/octet-stream"
            ))
    {
        return Err(format!(
            "Файл «{}» имеет неподдерживаемый тип содержимого.",
            document.name
        ));
    }

    let bytes = if let Some(encoded) = document.data_base64.as_deref() {
        let estimated_bytes = (encoded.len() as u64 / 4).saturating_mul(3);
        if estimated_bytes > MAX_CHAT_TEXT_FILE_BYTES + 2 {
            return Err(format!(
                "Текстовый файл «{}» превышает ограничение 5 МБ.",
                document.name
            ));
        }
        decode_base64(encoded, &document.name)?
    } else {
        let path = document
            .path
            .as_deref()
            .ok_or_else(|| format!("Не удалось получить содержимое файла «{}».", document.name))?;
        // Путь вложения должен быть одобрен пользователем (диалог/перетаскивание)
        // или находиться в каталогах данных приложения.
        let file_path = crate::path_scope::ensure_allowed(app, path)?;
        let metadata = std::fs::metadata(&file_path)
            .map_err(|error| format!("Не удалось прочитать файл «{}»: {error}", document.name))?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(format!(
                "Файл «{}» пустой или не является обычным файлом.",
                document.name
            ));
        }
        if metadata.len() > MAX_CHAT_TEXT_FILE_BYTES {
            return Err(format!(
                "Текстовый файл «{}» превышает ограничение 5 МБ.",
                document.name
            ));
        }
        std::fs::read(&file_path)
            .map_err(|error| format!("Не удалось загрузить файл «{}»: {error}", document.name))?
    };

    if bytes.is_empty() {
        return Err(format!("Файл «{}» пустой.", document.name));
    }
    if bytes.len() as u64 > MAX_CHAT_TEXT_FILE_BYTES {
        return Err(format!(
            "Текстовый файл «{}» превышает ограничение 5 МБ.",
            document.name
        ));
    }
    *total_text_bytes = (*total_text_bytes).saturating_add(bytes.len() as u64);
    if *total_text_bytes > MAX_CHAT_TEXT_BYTES_PER_REQUEST {
        return Err("Общий размер текстовых файлов в запросе превышает 20 МБ.".into());
    }
    Ok(bytes)
}

fn truncate_document_text(text: &str, document_name: &str) -> String {
    if text.len() <= MAX_CHAT_DOCUMENT_TEXT_BYTES {
        return text.to_string();
    }
    let mut end = MAX_CHAT_DOCUMENT_TEXT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}\n\n[Содержимое файла «{}» сокращено: превышен лимит извлечения текста.]",
        &text[..end],
        document_name
    )
}

fn extract_text_document(
    app: &AppHandle,
    document: &ChatApiDocument,
    total_text_bytes: &mut u64,
) -> Result<String, String> {
    let bytes = load_chat_text_document(app, document, total_text_bytes)?;
    let text = if bytes.starts_with(&[0xff, 0xfe]) {
        let body = &bytes[2..];
        if body.len() % 2 != 0 {
            return Err(format!(
                "Файл «{}» содержит некорректный UTF-16 текст.",
                document.name
            ));
        }
        let units = body
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        String::from_utf16(&units)
            .map_err(|_| format!("Не удалось декодировать UTF-16 файл «{}».", document.name))?
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        let body = &bytes[2..];
        if body.len() % 2 != 0 {
            return Err(format!(
                "Файл «{}» содержит некорректный UTF-16 текст.",
                document.name
            ));
        }
        let units = body
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        String::from_utf16(&units)
            .map_err(|_| format!("Не удалось декодировать UTF-16 файл «{}».", document.name))?
    } else {
        String::from_utf8(bytes).map_err(|_| {
            format!(
                "Не удалось прочитать «{}»: поддерживаются UTF-8 и UTF-16 с BOM. Пересохрани файл в одной из этих кодировок.",
                document.name
            )
        })?
    };
    if text.contains('\0') {
        return Err(format!(
            "Файл «{}» содержит бинарные данные и не может быть прочитан как текст.",
            document.name
        ));
    }
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text).trim();
    if text.is_empty() {
        return Err(format!("В файле «{}» нет текста.", document.name));
    }
    Ok(truncate_document_text(text, &document.name))
}

fn estimate_chat_image_bytes(image: &ChatApiImage) -> u64 {
    if let Some(encoded) = image.data_base64.as_deref() {
        return ((encoded.len() as u64) / 4).saturating_mul(3);
    }
    image
        .path
        .as_deref()
        .and_then(|path| std::fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

fn prepare_chat_messages(
    app: &AppHandle,
    mut messages: Vec<ChatApiMessage>,
) -> Result<Vec<ChatApiMessage>, String> {
    let mut total_pdf_bytes = 0u64;
    let mut total_text_bytes = 0u64;
    let mut total_document_count = 0usize;
    let mut total_rendered_pdf_bytes = 0usize;
    let mut remaining_image_slots = MAX_CHAT_IMAGES_PER_REQUEST.saturating_sub(
        messages
            .iter()
            .map(|message| message.images.len())
            .sum::<usize>(),
    );
    let mut remaining_pdf_documents = messages
        .iter()
        .flat_map(|message| message.documents.iter())
        .filter(|document| is_pdf_document(document))
        .count();
    let existing_image_bytes = messages
        .iter()
        .flat_map(|message| message.images.iter())
        .map(estimate_chat_image_bytes)
        .fold(0u64, u64::saturating_add);
    let max_total_rendered_pdf_bytes = MAX_RENDERED_PDF_BYTES_PER_REQUEST
        .min(MAX_CHAT_IMAGE_BYTES_PER_REQUEST.saturating_sub(existing_image_bytes) as usize);

    for message in &mut messages {
        if message.documents.len() > MAX_CHAT_DOCUMENTS_PER_MESSAGE {
            return Err("К одному сообщению можно прикрепить не более шести документов.".into());
        }
        let documents = std::mem::take(&mut message.documents);
        for document in documents {
            total_document_count += 1;
            if total_document_count > MAX_CHAT_DOCUMENTS_PER_REQUEST {
                return Err(
                    "В одном запросе можно передать не более двенадцати документов.".into(),
                );
            }

            let name = document.name.clone();
            if is_pdf_document(&document) {
                let bytes = load_chat_pdf(app, &document, &mut total_pdf_bytes)?;
                let extracted_text = extract_pdf_text_from_bytes(&bytes, &name);
                let page_budget = if remaining_pdf_documents == 0 {
                    0
                } else {
                    remaining_image_slots.div_ceil(remaining_pdf_documents)
                }
                .min(MAX_RENDERED_PDF_PAGES_PER_REQUEST);
                remaining_pdf_documents = remaining_pdf_documents.saturating_sub(1);

                let render_result = render_pdf_pages(
                    &name,
                    bytes,
                    page_budget,
                    max_total_rendered_pdf_bytes,
                    &mut total_rendered_pdf_bytes,
                );
                let (page_images, total_pages, render_note) = match render_result {
                    Ok((images, page_count, partial_warning)) => {
                        let sent_pages = images.len();
                        let mut note = if sent_pages == 0 {
                            "Визуальные страницы не переданы: достигнут лимит изображений или размера запроса.".to_string()
                        } else if sent_pages < page_count {
                            format!(
                                "Визуально передано страниц: {} из {}. Остальные страницы представлены только извлечённым текстом.",
                                sent_pages, page_count
                            )
                        } else {
                            format!(
                                "Все {} страниц PDF переданы нейросети как изображения.",
                                page_count
                            )
                        };
                        if let Some(warning) = partial_warning {
                            note.push_str(&format!(" Дополнительно: {warning}"));
                        }
                        (images, page_count, note)
                    }
                    Err(error) => (
                        Vec::new(),
                        0,
                        format!("Не удалось передать страницы PDF как изображения: {error}"),
                    ),
                };
                remaining_image_slots = remaining_image_slots.saturating_sub(page_images.len());

                let page_info = if total_pages > 0 {
                    format!("Количество страниц: {}. {}", total_pages, render_note)
                } else {
                    render_note
                };
                message.content.push_str(&format!(
                    "\n\n--- Начало содержимого PDF «{}» ---\n{}\n{}\n--- Конец содержимого PDF «{}» ---\n",
                    name, extracted_text, page_info, name
                ));
                message.images.extend(page_images);
            } else {
                let extracted_text = extract_text_document(app, &document, &mut total_text_bytes)?;
                message.content.push_str(&format!(
                    "\n\n--- Начало содержимого текстового файла «{}» ---\n{}\n--- Конец содержимого текстового файла «{}» ---\n",
                    name, extracted_text, name
                ));
            }
        }
    }
    Ok(messages)
}

fn validate_chat_messages(messages: &[ChatApiMessage]) -> Result<(), String> {
    if messages.len() > 200 {
        return Err("В одном запросе можно передать не более 200 сообщений".into());
    }
    let mut text_bytes = 0usize;
    let mut image_count = 0usize;
    let mut document_count = 0usize;
    for message in messages {
        text_bytes = text_bytes.saturating_add(message.content.len());
        if text_bytes > 2 * 1024 * 1024 {
            return Err("Общий текст запроса превышает 2 МиБ".into());
        }
        if message.content.len() > 500_000 {
            return Err("Сообщение слишком большое для отправки".into());
        }
        if message.images.len() > MAX_CHAT_IMAGES_PER_MESSAGE {
            return Err("К одному сообщению можно прикрепить не более восьми изображений с учётом страниц PDF.".into());
        }
        image_count += message.images.len();
        if message.documents.len() > MAX_CHAT_DOCUMENTS_PER_MESSAGE {
            return Err("К одному сообщению можно прикрепить не более шести документов.".into());
        }
        document_count += message.documents.len();
    }
    if image_count > MAX_CHAT_IMAGES_PER_REQUEST {
        return Err("В одном запросе можно передать не более восьми изображений.".into());
    }
    if document_count > MAX_CHAT_DOCUMENTS_PER_REQUEST {
        return Err("В одном запросе можно передать не более двенадцати документов.".into());
    }
    Ok(())
}

fn openai_message_value(
    app: &AppHandle,
    message: &ChatApiMessage,
    total_image_bytes: &mut u64,
) -> Result<Value, String> {
    if message.images.is_empty() {
        return Ok(json!({ "role": message.role, "content": message.content }));
    }

    let mut content = vec![json!({ "type": "text", "text": message.content })];
    for image in &message.images {
        let loaded = load_chat_image(app, image)?;
        *total_image_bytes += loaded.byte_length;
        if *total_image_bytes > MAX_CHAT_IMAGE_BYTES_PER_REQUEST {
            return Err("Общий размер изображений в запросе превышает 32 МБ.".into());
        }
        let data_url = format!("data:{};base64,{}", loaded.mime_type, loaded.base64);
        content.push(json!({
            "type": "image_url",
            "image_url": { "url": data_url }
        }));
    }

    Ok(json!({ "role": message.role, "content": content }))
}

fn claude_message_value(
    app: &AppHandle,
    message: &ChatApiMessage,
    total_image_bytes: &mut u64,
) -> Result<Value, String> {
    if message.images.is_empty() {
        return Ok(json!({ "role": message.role, "content": message.content }));
    }

    let mut content = vec![json!({ "type": "text", "text": message.content })];
    for image in &message.images {
        let loaded = load_chat_image(app, image)?;
        *total_image_bytes += loaded.byte_length;
        if *total_image_bytes > MAX_CHAT_IMAGE_BYTES_PER_REQUEST {
            return Err("Общий размер изображений в запросе превышает 32 МБ.".into());
        }
        content.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": loaded.mime_type,
                "data": loaded.base64
            }
        }));
    }

    Ok(json!({ "role": message.role, "content": content }))
}

fn build_openai_messages(
    app: &AppHandle,
    messages: &[ChatApiMessage],
) -> Result<Vec<Value>, String> {
    let mut total_image_bytes = 0u64;
    messages
        .iter()
        .map(|message| openai_message_value(app, message, &mut total_image_bytes))
        .collect()
}

async fn openai_chat_request(
    app: &AppHandle,
    client: &Client,
    provider_type: &str,
    base_url: &str,
    api_key: Option<&str>,
    model_id: &str,
    messages: &[ChatApiMessage],
) -> Result<String, String> {
    let url = api_endpoint(base_url, "v1/chat/completions")?;
    let body = json!({
        "model": model_id,
        "messages": build_openai_messages(app, messages)?
    });
    let request = client
        .post(url)
        .header("content-type", "application/json")
        .json(&body);
    let response = add_auth_headers(request, provider_type, api_key)
        .send()
        .await
        .map_err(|error| format!("Ошибка запроса к AI-провайдеру: {error}"))?;
    let status = response.status();
    let body_text = crate::resource_limits::response_text(response).await?;
    if !status.is_success() {
        return Err(response_error_parts(status, &body_text));
    }
    let value: Value = serde_json::from_str(&body_text)
        .map_err(|_| "AI-провайдер вернул ответ в неизвестном формате".to_string())?;
    let content = value
        .pointer("/choices/0/message/content")
        .map(message_content_to_text)
        .unwrap_or_default();
    if content.trim().is_empty() {
        return Err("Провайдер ответил успешно, но текст ответа отсутствует.".into());
    }
    Ok(content)
}

async fn claude_chat_request(
    app: &AppHandle,
    client: &Client,
    base_url: &str,
    api_key: &str,
    model_id: &str,
    messages: &[ChatApiMessage],
) -> Result<String, String> {
    let url = api_endpoint(base_url, "v1/messages")?;
    let mut system_parts = Vec::new();
    let mut conversation = Vec::new();
    let mut total_image_bytes = 0u64;
    for message in messages {
        match message.role.as_str() {
            "system" => system_parts.push(message.content.as_str()),
            "user" | "assistant" => {
                conversation.push(claude_message_value(app, message, &mut total_image_bytes)?)
            }
            _ => {}
        }
    }
    if conversation.is_empty() {
        return Err("В запросе нет пользовательского сообщения".into());
    }
    let mut body = json!({
        "model": model_id,
        "max_tokens": 4096,
        "messages": conversation
    });
    let system = system_parts.join("\n\n");
    if !system.trim().is_empty() {
        body["system"] = Value::String(system);
    }
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .header("anthropic-version", ANTHROPIC_VERSION)
        .header("x-api-key", api_key)
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("Ошибка запроса к Claude: {error}"))?;
    let status = response.status();
    let body_text = crate::resource_limits::response_text(response).await?;
    if !status.is_success() {
        return Err(response_error_parts(status, &body_text));
    }
    let value: Value = serde_json::from_str(&body_text)
        .map_err(|_| "Claude вернул ответ в неизвестном формате".to_string())?;
    let content = message_content_to_text(&value["content"]);
    if content.trim().is_empty() {
        return Err("Claude ответил успешно, но текст ответа отсутствует.".into());
    }
    Ok(content)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStreamChunk {
    pub kind: String,
    pub text: String,
}

fn send_stream_delta(channel: &Channel<AiStreamChunk>, text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    channel
        .send(AiStreamChunk {
            kind: "delta".to_string(),
            text: text.to_string(),
        })
        .map_err(|error| format!("Не удалось передать фрагмент ответа в microChat: {error}"))
}

fn send_stream_reasoning(channel: &Channel<AiStreamChunk>, text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    channel
        .send(AiStreamChunk {
            kind: "reasoning".to_string(),
            text: text.to_string(),
        })
        .map_err(|error| format!("Не удалось передать фрагмент размышления в microChat: {error}"))
}

fn send_stream_status(channel: &Channel<AiStreamChunk>, text: &str) -> Result<(), String> {
    channel
        .send(AiStreamChunk {
            kind: "status".to_string(),
            text: text.to_string(),
        })
        .map_err(|error| format!("Не удалось передать состояние генерации в microChat: {error}"))
}

fn take_sse_frame(buffer: &[u8], cursor: &mut usize) -> Option<Vec<u8>> {
    let remaining = &buffer[*cursor..];
    for (index, byte) in remaining.iter().enumerate() {
        let delimiter = if *byte == b'\n' && remaining[index..].starts_with(b"\n\n") {
            2
        } else if *byte == b'\r' && remaining[index..].starts_with(b"\r\n\r\n") {
            4
        } else {
            continue;
        };
        let frame = remaining[..index].to_vec();
        *cursor += index + delimiter;
        return Some(frame);
    }
    None
}

fn sse_data(frame: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(frame);
    let mut lines = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(value) = line.strip_prefix("data:") {
            lines.push(value.strip_prefix(' ').unwrap_or(value));
        }
    }
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

fn extract_openai_stream_events(data: &str) -> Result<Vec<(String, String)>, String> {
    if data.trim() == "[DONE]" {
        return Ok(Vec::new());
    }
    let value: Value = match serde_json::from_str(data) {
        Ok(value) => value,
        Err(_) => return Ok(Vec::new()),
    };
    if value
        .pointer("/error/message")
        .and_then(Value::as_str)
        .is_some()
    {
        return Err("AI-провайдер вернул ошибку во время потоковой генерации".into());
    }

    let Some(delta) = value.pointer("/choices/0/delta") else {
        return Ok(Vec::new());
    };
    let mut events = Vec::new();
    for key in [
        "reasoning_content",
        "reasoning",
        "thinking",
        "reasoning_text",
        "analysis",
    ] {
        if let Some(text) = delta
            .get(key)
            .map(message_content_to_text)
            .filter(|text| !text.is_empty())
        {
            events.push(("reasoning".to_string(), text));
            break;
        }
    }
    if !events.iter().any(|(kind, _)| kind == "reasoning") {
        if let Some(details) = delta.get("reasoning_details").and_then(Value::as_array) {
            for detail in details {
                let detail_type = detail
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if detail_type.contains("reasoning") || detail_type.contains("summary") {
                    let text = detail
                        .get("text")
                        .or_else(|| detail.get("content"))
                        .map(message_content_to_text)
                        .unwrap_or_default();
                    if !text.is_empty() {
                        events.push(("reasoning".to_string(), text));
                    }
                }
            }
        }
    }
    if let Some(text) = delta
        .get("content")
        .map(message_content_to_text)
        .filter(|text| !text.is_empty())
    {
        events.push(("delta".to_string(), text));
    }
    Ok(events)
}

struct ChatStreamInput<'a> {
    model_id: &'a str,
    messages: &'a [ChatApiMessage],
    thinking_mode: &'a str,
}

async fn stream_openai_chat_request(
    app: &AppHandle,
    client: &Client,
    provider_type: &str,
    base_url: &str,
    api_key: Option<&str>,
    input: ChatStreamInput<'_>,
    channel: &Channel<AiStreamChunk>,
) -> Result<(), String> {
    let ChatStreamInput {
        model_id,
        messages,
        thinking_mode,
    } = input;
    let url = api_endpoint(base_url, "v1/chat/completions")?;
    let mut body = json!({
        "model": model_id,
        "messages": build_openai_messages(app, messages)?,
        "stream": true
    });
    if matches!(provider_type, "openai" | "openai-format") {
        match thinking_mode {
            "low" | "medium" | "high" | "xhigh" => {
                body["reasoning_effort"] = json!(thinking_mode);
            }
            "off" if provider_type == "openai-format" => {
                body["chat_template_kwargs"] = json!({"enable_thinking": false});
            }
            "off" => body["reasoning_effort"] = json!("none"),
            _ => {}
        }
    }
    let request = client
        .post(url)
        .header("content-type", "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .json(&body);
    let response = add_auth_headers(request, provider_type, api_key)
        .send()
        .await
        .map_err(|error| format!("Ошибка запроса к AI-провайдеру: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = crate::resource_limits::response_text(response).await?;
        return Err(response_error_parts(status, &body));
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !content_type.contains("text/event-stream") {
        // Some OpenAI-compatible services ignore stream=true. Keep them usable,
        // but notify the UI that this endpoint will return a completed response.
        send_stream_status(
            channel,
            "Провайдер не поддерживает потоковую выдачу. Ожидаю готовый ответ…",
        )?;
        let body = crate::resource_limits::response_text(response).await?;
        let value: Value = serde_json::from_str(&body)
            .map_err(|_| "AI-провайдер вернул неизвестный формат ответа".to_string())?;
        let message = &value["choices"][0]["message"];
        let reasoning = ["reasoning_content", "reasoning", "thinking"]
            .iter()
            .find_map(|key| message.get(*key).map(message_content_to_text))
            .unwrap_or_default();
        let content = message
            .get("content")
            .map(message_content_to_text)
            .unwrap_or_default();
        if !reasoning.is_empty() {
            send_stream_reasoning(channel, &reasoning)?;
        }
        if content.trim().is_empty() {
            return Err("Провайдер вернул пустой ответ и не предоставил SSE-поток.".into());
        }
        return send_stream_delta(channel, &content);
    }

    send_stream_status(channel, "Поток открыт. Получаю ответ…")?;
    let mut response_stream = response.bytes_stream();
    let mut budget = crate::resource_limits::StreamBudget::default();
    let mut buffer = Vec::<u8>::new();
    let mut emitted_answer = 0usize;
    let mut received_done = false;
    while let Some(chunk) = response_stream.next().await {
        let chunk = chunk.map_err(|error| format!("Поток ответа оборвался: {error}"))?;
        budget.receive(&mut buffer, &chunk)?;
        let mut cursor = 0;
        while let Some(frame) = take_sse_frame(&buffer, &mut cursor) {
            budget.frame(&frame)?;
            let Some(data) = sse_data(&frame) else {
                continue;
            };
            if data.trim() == "[DONE]" {
                received_done = true;
                break;
            }
            for (kind, text) in extract_openai_stream_events(&data)? {
                budget.emit(&text)?;
                if kind == "reasoning" {
                    send_stream_reasoning(channel, &text)?;
                } else {
                    emitted_answer += text.len();
                    send_stream_delta(channel, &text)?;
                }
            }
        }
        buffer.drain(..cursor); // Compact once per transport chunk, not once per SSE event.
        crate::resource_limits::StreamBudget::check_frame(&buffer)?;
        if received_done {
            break;
        }
    }
    if !received_done && !buffer.is_empty() {
        if let Some(data) = sse_data(&buffer) {
            for (kind, text) in extract_openai_stream_events(&data)? {
                budget.emit(&text)?;
                if kind == "reasoning" {
                    send_stream_reasoning(channel, &text)?;
                } else {
                    emitted_answer += text.len();
                    send_stream_delta(channel, &text)?;
                }
            }
        }
    }
    if emitted_answer == 0 {
        return Err("AI-провайдер завершил поток без текстовых фрагментов ответа.".into());
    }
    Ok(())
}

fn extract_claude_stream_events(data: &str) -> Result<Vec<(String, String)>, String> {
    let value: Value = match serde_json::from_str(data) {
        Ok(value) => value,
        Err(_) => return Ok(Vec::new()),
    };
    if value.get("type").and_then(Value::as_str) == Some("error") {
        return Err("Claude вернул ошибку во время потоковой генерации".into());
    }
    if value.get("type").and_then(Value::as_str) != Some("content_block_delta") {
        return Ok(Vec::new());
    }
    let delta = &value["delta"];
    let delta_type = delta
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match delta_type {
        "text_delta" => Ok(delta
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(|text| vec![("delta".to_string(), text.to_string())])
            .unwrap_or_default()),
        "thinking_delta" => Ok(delta
            .get("thinking")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(|text| vec![("reasoning".to_string(), text.to_string())])
            .unwrap_or_default()),
        _ => Ok(Vec::new()),
    }
}

// Keep in sync with supportsClaudeXHigh in chat-preferences.js.
fn claude_supports_xhigh(model_id: &str) -> bool {
    let model = model_id.to_ascii_lowercase();
    [
        "claude-opus-4-7",
        "claude-opus-4-8",
        "claude-opus-5",
        "claude-sonnet-5",
        "claude-haiku-5-5",
        "claude-fable-5",
        "claude-mythos-5",
    ]
    .iter()
    .any(|family| {
        model == *family
            || model
                .strip_prefix(*family)
                .is_some_and(|suffix| suffix.starts_with('-'))
    })
}

async fn stream_claude_chat_request(
    app: &AppHandle,
    client: &Client,
    base_url: &str,
    api_key: &str,
    input: ChatStreamInput<'_>,
    channel: &Channel<AiStreamChunk>,
) -> Result<(), String> {
    let ChatStreamInput {
        model_id,
        messages,
        thinking_mode,
    } = input;
    let url = api_endpoint(base_url, "v1/messages")?;
    let mut system_parts = Vec::new();
    let mut conversation = Vec::new();
    let mut total_image_bytes = 0u64;
    for message in messages {
        match message.role.as_str() {
            "system" => system_parts.push(message.content.as_str()),
            "user" | "assistant" => {
                conversation.push(claude_message_value(app, message, &mut total_image_bytes)?)
            }
            _ => {}
        }
    }
    if conversation.is_empty() {
        return Err("В запросе нет пользовательского сообщения".into());
    }
    let mut body = json!({
        "model": model_id,
        "max_tokens": 4096,
        "stream": true,
        "messages": conversation
    });

    let model_lower = model_id.to_ascii_lowercase();
    let supports_xhigh = claude_supports_xhigh(&model_lower);
    let supports_adaptive = supports_xhigh
        || model_lower.contains("-4-6")
        || model_lower.contains("-4-7")
        || model_lower.contains("-4-8")
        || model_lower.contains("-5-");
    match thinking_mode {
        "xhigh" if supports_xhigh => {
            body["thinking"] = json!({"type": "adaptive"});
            body["output_config"] = json!({"effort": "xhigh"});
        }
        "low" | "medium" | "high" if supports_adaptive => {
            body["thinking"] = json!({"type": "adaptive"});
            body["output_config"] = json!({"effort": thinking_mode});
        }
        "low" | "medium" | "high" => {
            let budget = match thinking_mode {
                "low" => 1024,
                "medium" => 2048,
                _ => 3072,
            };
            body["thinking"] = json!({"type": "enabled", "budget_tokens": budget});
        }
        "xhigh" => {
            return Err("XHigh не настроен для этой модели Claude. Выберите другой уровень.".into())
        }
        "off" if model_lower.contains("claude-sonnet-5-5") => {
            body["thinking"] = json!({"type": "between_tools"});
        }
        "off"
            if !model_lower.contains("claude-opus-5-5")
                && !model_lower.contains("claude-fable-5-1")
                && !model_lower.contains("claude-mythos-5-1") =>
        {
            body["thinking"] = json!({"type": "disabled"});
        }
        "off" => {
            send_stream_status(channel, "Эта модель не позволяет полностью отключить размышление. Используется настройка провайдера.")?;
        }
        _ => {}
    }

    let system = system_parts.join("\n\n");
    if !system.trim().is_empty() {
        body["system"] = Value::String(system);
    }
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .header("anthropic-version", ANTHROPIC_VERSION)
        .header("x-api-key", api_key)
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("Ошибка запроса к Claude: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = crate::resource_limits::response_text(response).await?;
        return Err(response_error_parts(status, &body));
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !content_type.contains("text/event-stream") {
        send_stream_status(channel, "Claude не вернул SSE-поток. Ожидаю готовый ответ…")?;
        let mut fallback_budget = crate::resource_limits::StreamBudget::default();
        let body = crate::resource_limits::response_text(response).await?;
        let value: Value = serde_json::from_str(&body)
            .map_err(|_| "Claude вернул неизвестный формат ответа".to_string())?;
        let blocks = value["content"].as_array().cloned().unwrap_or_default();
        let mut content = String::new();
        for block in blocks {
            match block
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
            {
                "thinking" => {
                    if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                        fallback_budget.emit(text)?;
                        send_stream_reasoning(channel, text)?;
                    }
                }
                "text" => {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        content.push_str(text);
                    }
                }
                _ => {}
            }
        }
        if content.is_empty() {
            content = message_content_to_text(&value["content"]);
        }
        if content.trim().is_empty() {
            return Err("Claude вернул пустой ответ и не предоставил SSE-поток.".into());
        }
        fallback_budget.emit(&content)?;
        return send_stream_delta(channel, &content);
    }

    send_stream_status(channel, "Поток открыт. Получаю ответ Claude…")?;
    let mut response_stream = response.bytes_stream();
    let mut budget = crate::resource_limits::StreamBudget::default();
    let mut buffer = Vec::<u8>::new();
    let mut emitted = 0usize;
    while let Some(chunk) = response_stream.next().await {
        let chunk = chunk.map_err(|error| format!("Поток Claude оборвался: {error}"))?;
        budget.receive(&mut buffer, &chunk)?;
        let mut cursor = 0;
        while let Some(frame) = take_sse_frame(&buffer, &mut cursor) {
            budget.frame(&frame)?;
            let Some(data) = sse_data(&frame) else {
                continue;
            };
            for (kind, text) in extract_claude_stream_events(&data)? {
                budget.emit(&text)?;
                if kind == "reasoning" {
                    send_stream_reasoning(channel, &text)?;
                } else {
                    emitted += text.len();
                    send_stream_delta(channel, &text)?;
                }
            }
        }
        buffer.drain(..cursor); // Compact once per transport chunk, not once per SSE event.
        crate::resource_limits::StreamBudget::check_frame(&buffer)?;
    }
    if !buffer.is_empty() {
        if let Some(data) = sse_data(&buffer) {
            for (kind, text) in extract_claude_stream_events(&data)? {
                budget.emit(&text)?;
                if kind == "reasoning" {
                    send_stream_reasoning(channel, &text)?;
                } else {
                    emitted += text.len();
                    send_stream_delta(channel, &text)?;
                }
            }
        }
    }
    if emitted == 0 {
        return Err("Claude завершил поток без текстовых фрагментов.".into());
    }
    Ok(())
}

pub async fn stream_ai_response(
    app: AppHandle,
    provider_id: String,
    model_id: String,
    messages: Vec<ChatApiMessage>,
    thinking_mode: String,
    on_event: Channel<AiStreamChunk>,
) -> Result<(), String> {
    let _request_permit = crate::resource_limits::request_permit()?;
    eprintln!(
        "[microChat][AI][Rust] stream worker started: provider_id={}, model_id={}, messages={}",
        provider_id,
        model_id,
        messages.len()
    );
    validate_provider_id(&provider_id)?;
    if model_id.trim().is_empty() {
        return Err("Не выбрана модель".into());
    }
    if messages.is_empty() {
        return Err("Запрос не содержит сообщений".into());
    }
    let thinking_mode = match thinking_mode.as_str() {
        "on" => "medium",
        "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "xhigh" => "xhigh",
        "off" => "off",
        _ => "default",
    };
    validate_chat_messages(&messages)?;
    let prepare_app = app.clone();
    let messages =
        crate::runtime::spawn_blocking(move || prepare_chat_messages(&prepare_app, messages))
            .await
            .map_err(|error| {
                format!("Не удалось обработать документы в фоновом потоке: {error}")
            })??;
    validate_chat_messages(&messages)?;

    let settings = read_settings(&app)?;
    let provider = settings
        .get("providers")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(provider_id.as_str()))
        })
        .ok_or_else(|| "AI-провайдер не найден. Проверь настройки подключения.".to_string())?;
    let provider_type = provider
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    validate_provider_type(provider_type)?;
    let base_url = provider
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let enabled_model = provider
        .get("models")
        .and_then(Value::as_array)
        .and_then(|models| {
            models.iter().find(|model| {
                model.get("id").and_then(Value::as_str) == Some(model_id.as_str())
                    && model
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
            })
        });
    if enabled_model.is_none() {
        return Err("Эта модель не включена в настройках провайдера.".into());
    }

    let api_key = configured_api_key(&provider_id, provider)?;
    if matches!(provider_type, "openai" | "claude") && api_key.is_none() {
        return Err("API-ключ не найден в защищённом хранилище. Открой настройки провайдера и сохрани ключ заново.".into());
    }
    let client = http_client()?;
    send_stream_status(&on_event, "Подключаюсь к AI-провайдеру…")?;
    if provider_type == "claude" {
        stream_claude_chat_request(
            &app,
            &client,
            base_url,
            api_key.as_deref().ok_or("Для Claude требуется API-ключ")?,
            ChatStreamInput {
                model_id: &model_id,
                messages: &messages,
                thinking_mode,
            },
            &on_event,
        )
        .await
    } else {
        stream_openai_chat_request(
            &app,
            &client,
            provider_type,
            base_url,
            api_key.as_deref(),
            ChatStreamInput {
                model_id: &model_id,
                messages: &messages,
                thinking_mode,
            },
            &on_event,
        )
        .await
    }
}

/// Migrate the former meeting registry without copying or exposing credentials.
/// Conflicting IDs must never silently redirect a meeting to another connection.
pub(crate) fn merge_legacy_providers(settings: &mut Value) {
    let legacy = settings
        .get_mut("microMeet")
        .and_then(Value::as_object_mut)
        .and_then(|meet| meet.remove("providers"));
    let Some(Value::Array(legacy)) = legacy else {
        return;
    };
    if !settings.get("providers").is_some_and(Value::is_array) {
        settings["providers"] = json!([]);
    }
    let selected = settings
        .pointer("/microMeet/providerId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let mut renamed = None;
    let providers = settings["providers"]
        .as_array_mut()
        .expect("provider array");
    let reserved_ids: std::collections::HashSet<String> = legacy
        .iter()
        .filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    for mut provider in legacy {
        // Only provider metadata may cross from the old meeting-only scope.
        if let Some(fields) = provider.as_object_mut() {
            fields.retain(|k, _| {
                matches!(
                    k.as_str(),
                    "id" | "type"
                        | "name"
                        | "baseUrl"
                        | "hasApiKey"
                        | "models"
                        | "lastTestSucceeded"
                        | "lastTestMessage"
                )
            });
            if let Some(models) = fields.get_mut("models").and_then(Value::as_array_mut) {
                for model in models {
                    if let Some(fields) = model.as_object_mut() {
                        fields.retain(|k, _| matches!(k.as_str(), "id" | "enabled" | "source"));
                    }
                }
            }
        }
        let Some(id) = provider
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            continue;
        };
        if let Some(index) = providers
            .iter()
            .position(|p| p.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            let existing = &mut providers[index];
            if existing.get("type") == provider.get("type")
                && existing.get("baseUrl") == provider.get("baseUrl")
            {
                if !existing.get("models").is_some_and(Value::is_array) {
                    existing["models"] = json!([]);
                }
                let models = existing["models"].as_array_mut().expect("model array");
                if let Some(legacy_models) = provider.get("models").and_then(Value::as_array) {
                    for model in legacy_models {
                        if !models.iter().any(|m| m.get("id") == model.get("id")) {
                            models.push(model.clone());
                        }
                    }
                }
                continue;
            }
            // Different endpoints cannot safely share one keyring identifier.
            let prefix: String = id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .take(75)
                .collect();
            let mut n = 1;
            let new_id = loop {
                let candidate = format!("{prefix}-meet-{n}");
                if !reserved_ids.contains(&candidate)
                    && !providers
                        .iter()
                        .any(|p| p.get("id").and_then(Value::as_str) == Some(candidate.as_str()))
                {
                    break candidate;
                }
                n += 1;
            };
            if selected == id {
                renamed = Some(new_id.clone());
            }
            provider["id"] = json!(new_id);
            provider["hasApiKey"] = json!(false);
            provider["lastTestSucceeded"] = json!(false);
            provider["lastTestMessage"] =
                json!("После объединения подключений проверь ключ этого провайдера заново.");
        }
        providers.push(provider);
    }
    if let Some(id) = renamed {
        settings["microMeet"]["providerId"] = json!(id);
    }
}

fn providers_array<'a>(settings: &'a Value, _scope: &str) -> Option<&'a Vec<Value>> {
    settings.get("providers").and_then(Value::as_array)
}

pub(crate) fn provider_requires_key(provider_type: &str) -> bool {
    matches!(provider_type, "openai" | "claude")
}

pub async fn generate_ai_response(
    app: AppHandle,
    provider_id: String,
    model_id: String,
    messages: Vec<ChatApiMessage>,
    providers_scope: Option<String>,
) -> Result<String, String> {
    let _request_permit = crate::resource_limits::request_permit()?;
    validate_provider_id(&provider_id)?;
    if model_id.trim().is_empty() {
        return Err("Не выбрана модель".into());
    }
    if messages.is_empty() {
        return Err("Запрос не содержит сообщений".into());
    }
    validate_chat_messages(&messages)?;
    let prepare_app = app.clone();
    let messages =
        crate::runtime::spawn_blocking(move || prepare_chat_messages(&prepare_app, messages))
            .await
            .map_err(|error| {
                format!("Не удалось обработать документы в фоновом потоке: {error}")
            })??;
    validate_chat_messages(&messages)?;

    let settings = read_settings(&app)?;
    let provider = providers_array(&settings, providers_scope.as_deref().unwrap_or("chat"))
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(provider_id.as_str()))
        })
        .ok_or_else(|| "AI-провайдер не найден. Проверь настройки подключения.".to_string())?;
    let provider_type = provider
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    validate_provider_type(provider_type)?;
    let base_url = provider
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let enabled_model = provider
        .get("models")
        .and_then(Value::as_array)
        .and_then(|models| {
            models.iter().find(|model| {
                model.get("id").and_then(Value::as_str) == Some(model_id.as_str())
                    && model
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
            })
        });
    if enabled_model.is_none() {
        return Err("Эта модель не включена в настройках провайдера.".into());
    }

    let api_key = configured_api_key(&provider_id, provider)?;
    if matches!(provider_type, "openai" | "claude") && api_key.is_none() {
        return Err("API-ключ не найден в защищённом хранилище. Открой настройки провайдера и сохрани ключ заново.".into());
    }
    let client = http_client()?;
    if provider_type == "claude" {
        claude_chat_request(
            &app,
            &client,
            base_url,
            api_key.as_deref().ok_or("Для Claude требуется API-ключ")?,
            &model_id,
            &messages,
        )
        .await
    } else {
        openai_chat_request(
            &app,
            &client,
            provider_type,
            base_url,
            api_key.as_deref(),
            &model_id,
            &messages,
        )
        .await
    }
}

/// Ключ провайдера для внутренних модулей (microMeet использует общий реестр провайдеров).
fn configured_api_key(provider_id: &str, provider: &Value) -> Result<Option<String>, String> {
    let kind = provider.get("type").and_then(Value::as_str).unwrap_or("");
    if matches!(kind, "ollama" | "lm-studio")
        && provider.get("hasApiKey").and_then(Value::as_bool) != Some(true)
    {
        return Ok(None);
    }
    load_api_key(provider_id)
}

pub fn provider_api_key(provider_id: &str) -> Result<Option<String>, String> {
    let settings = read_settings(&AppHandle)?;
    if let Some(provider) = settings
        .get("providers")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(provider_id))
        })
    {
        return configured_api_key(provider_id, provider);
    }
    load_api_key(provider_id)
}

#[cfg(test)]
mod security_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn chat_history_has_aggregate_byte_and_message_limits() {
        let message = |size| ChatApiMessage {
            role: "user".into(),
            content: "x".repeat(size),
            images: vec![],
            documents: vec![],
        };
        assert!(validate_chat_messages(&[message(500_000)]).is_ok());
        let history: Vec<_> = (0..5).map(|_| message(450_000)).collect();
        assert!(validate_chat_messages(&history).is_err());
        let history: Vec<_> = (0..201).map(|_| message(0)).collect();
        assert!(validate_chat_messages(&history).is_err());
    }

    #[test]
    fn sse_cursor_preserves_frames_and_partial_delimiters_without_repeated_compaction() {
        let mut buffer = b"data: first\r\n\r\ndata: second\n\ndata: tail\r\n\r".to_vec();
        let mut cursor = 0;
        assert_eq!(
            take_sse_frame(&buffer, &mut cursor).unwrap(),
            b"data: first"
        );
        assert_eq!(
            take_sse_frame(&buffer, &mut cursor).unwrap(),
            b"data: second"
        );
        assert!(take_sse_frame(&buffer, &mut cursor).is_none());
        buffer.drain(..cursor);
        buffer.push(b'\n');
        let mut cursor = 0;
        assert_eq!(take_sse_frame(&buffer, &mut cursor).unwrap(), b"data: tail");
        assert_eq!(cursor, buffer.len());
    }

    #[test]
    fn provider_errors_never_echo_private_response_text() {
        let body = r#"{"type":"error","error":{"message":"audit-private-fixture"}}"#;
        for error in [
            response_error_parts(StatusCode::UNAUTHORIZED, body),
            extract_openai_stream_events(body).unwrap_err(),
            extract_claude_stream_events(body).unwrap_err(),
        ] {
            assert!(!error.contains("audit-private-fixture"));
        }
    }

    #[test]
    fn remote_api_requires_https_and_rejects_embedded_credentials() {
        for denied in [
            "http://api.example.com/v1",
            "http://192.0.2.1/v1",
            "file:///example",
            "https://user:pass@example.com",
            "https://example.com?key=example",
            "https://example.com#fragment",
            "http://localhost.example.com",
        ] {
            assert!(validate_api_base(denied).is_err());
        }
        for allowed in [
            "https://api.example.com/v1",
            "http://localhost:8000/v1",
            "http://127.0.0.1:8000/v1",
            "http://[::1]:8000/v1",
        ] {
            assert!(validate_api_base(allowed).is_ok());
        }
    }

    #[test]
    fn shared_registry_migrates_existing_ids_without_copying_keys() {
        let mut settings = json!({"providers":[{"id":"shared","type":"openai-format","baseUrl":"https://api.example.com/v1","models":[{"id":"chat"}]}],"microMeet":{"providerId":"shared","providers":[{"id":"shared","type":"openai-format","baseUrl":"https://api.example.com/v1","models":[{"id":"asr"}]},{"id":"local","type":"ollama","baseUrl":"http://localhost:11434/v1","models":[]}]}});
        merge_legacy_providers(&mut settings);
        assert_eq!(settings["microMeet"]["providerId"], "shared");
        assert!(settings["microMeet"].get("providers").is_none());
        assert_eq!(settings["providers"].as_array().unwrap().len(), 2);
        assert_eq!(
            settings["providers"][0]["models"].as_array().unwrap().len(),
            2
        );
        let once = settings.clone();
        merge_legacy_providers(&mut settings);
        assert_eq!(settings, once);
    }

    #[test]
    fn shared_registry_renames_conflicting_endpoint_instead_of_reusing_key() {
        let mut settings = json!({"providers":[{"id":"shared","type":"openai-format","baseUrl":"https://a.example.com/v1"}],"microMeet":{"providerId":"shared","providers":[{"id":"shared","type":"openai-format","baseUrl":"https://b.example.com/v1","hasApiKey":true}]}});
        merge_legacy_providers(&mut settings);
        assert_eq!(settings["providers"][0]["id"], "shared");
        assert_eq!(settings["providers"][1]["id"], "shared-meet-1");
        assert_eq!(settings["providers"][1]["hasApiKey"], false);
        assert_eq!(settings["microMeet"]["providerId"], "shared-meet-1");
    }

    #[test]
    fn local_provider_types_use_openai_compatible_endpoints() {
        for (kind, base) in [
            ("ollama", "http://localhost:11434/v1"),
            ("lm-studio", "http://localhost:1234/v1"),
        ] {
            assert!(validate_provider_type(kind).is_ok());
            assert!(!provider_requires_key(kind));
            assert_eq!(
                api_endpoint(base, "v1/models").unwrap(),
                format!("{base}/models")
            );
            assert_eq!(
                api_endpoint(base, "v1/chat/completions").unwrap(),
                format!("{base}/chat/completions")
            );
        }
    }

    #[test]
    fn endpoint_keeps_existing_v1_prefix() {
        assert_eq!(
            api_endpoint("https://api.example.com/v1/", "v1/models").unwrap(),
            "https://api.example.com/v1/models"
        );
    }

    #[test]
    fn transcription_endpoint_accepts_root_and_versioned_base() {
        for base in [
            "https://api.example.com",
            "https://api.example.com/",
            "https://api.example.com/v1",
            "https://api.example.com/v1/",
        ] {
            assert_eq!(
                api_endpoint(base, "v1/audio/transcriptions").unwrap(),
                "https://api.example.com/v1/audio/transcriptions"
            );
        }
    }

    fn has_redirect_canary(mut reader: impl Read) -> std::io::Result<bool> {
        let mut request = [0; 4096];
        let mut used = 0;
        while used < request.len() {
            let count = reader.read(&mut request[used..])?;
            if count == 0 {
                break;
            }
            used += count;
            // This fixture sends a GET with no body.
            if request[..used].ends_with(b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..used]);
                return Ok(headers
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case("x-api-key: audit-canary")));
            }
        }
        Ok(false)
    }

    #[test]
    fn redirect_fixture_requires_complete_bounded_headers() {
        let head = &b"GET / HTTP/1.1\r\nx-api-key: audit-canary\r\n\r"[..];
        assert!(has_redirect_canary(head.chain(&b"\n"[..])).unwrap());
        assert!(!has_redirect_canary(head).unwrap());
        assert!(!has_redirect_canary(&b"GET / HTTP/1.1\r\n\r\n"[..]).unwrap());
        let oversized = head.chain(std::io::repeat(b'x').take(4096));
        assert!(!has_redirect_canary(oversized.chain(&b"\r\n\r\n"[..])).unwrap());
    }

    #[test]
    fn redirect_never_sends_custom_credentials_to_another_origin() {
        let source = TcpListener::bind("127.0.0.1:0").unwrap();
        source.set_nonblocking(true).unwrap();
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let source_url = format!("http://{}/", source.local_addr().unwrap());
        let target_url = format!("http://{}/", target.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            let (mut stream, _) = loop {
                match source.accept() {
                    Ok(connection) => break connection,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("loopback connection unavailable: {error}"),
                }
            };
            // Windows can inherit the listener's nonblocking mode before
            // the first request bytes arrive. Only accept needs polling.
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            assert!(has_redirect_canary(&mut stream).unwrap());
            write!(stream, "HTTP/1.1 307 Temporary Redirect\r\nLocation: {target_url}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        });
        let response = crate::runtime::block_on(async {
            http_client_builder()
                .no_proxy()
                .build()
                .unwrap()
                .get(source_url)
                .header("x-api-key", "audit-canary")
                .timeout(Duration::from_secs(2))
                .send()
                .await
        });
        server.join().unwrap();
        assert_eq!(response.unwrap().status(), StatusCode::TEMPORARY_REDIRECT);
        assert!(
            matches!(target.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
        );
    }
}
