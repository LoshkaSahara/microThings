//! Experimental Media Foundation writer for GPU-backed NV12 frames.
//!
//! The module is intentionally not connected to the active MP4 export route
//! yet. The existing RGB32/WIC writer remains the production fallback until
//! the Source Reader and D3D11 composition stages can provide NV12 textures.
//!
//! A fixed-size NV12 texture pool is used to bound the number of frames that
//! can be in flight. A slot is returned only by IMFTrackedSample after Media
//! Foundation releases the corresponding sample. The active WebView/WIC MP4
//! exporter remains the fallback; this module is still experimental.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::marker::PhantomData;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::rc::Rc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use windows::core::{implement, GUID, IUnknown, Interface, PCWSTR, Ref};
use windows::Win32::Graphics::Direct3D11::{
    ID3D11Device, ID3D11Texture2D, D3D11_TEXTURE2D_DESC,
    D3D11_BIND_RENDER_TARGET, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_USAGE_DEFAULT,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};
use windows::Win32::Media::MediaFoundation::{
    MFCreateAttributes, MFCreateDXGIDeviceManager, MFCreateDXGISurfaceBuffer,
    MFCreateMediaType, MFCreateSinkWriterFromURL, MFCreateVideoSampleFromSurface,
    MFShutdown, MFStartup, IMFAsyncCallback, IMFAsyncCallback_Impl, IMFAsyncResult,
    IMFAttributes, IMFByteStream, IMFDXGIDeviceManager, IMFMediaBuffer,
    IMFSample, IMFSinkWriter, IMFTrackedSample, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
    MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE,
    MF_MT_TRANSFER_FUNCTION, MF_MT_VIDEO_NOMINAL_RANGE,
    MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX, MF_LOW_LATENCY,
    MF_SA_D3D11_AWARE, MF_SA_D3D11_BINDFLAGS, MFT_CATEGORY_VIDEO_ENCODER,
    MFT_ENUM_HARDWARE_URL_Attribute, MFT_FRIENDLY_NAME_Attribute,
    IMFTransform, IMFSinkWriterEx,
    MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, MF_SINK_WRITER_D3D_MANAGER,
    MF_SINK_WRITER_DISABLE_THROTTLING, MFASYNC_CALLBACK_QUEUE_MULTITHREADED,
    MFSTARTUP_FULL, MF_TRANSCODE_CONTAINERTYPE,
    MF_VERSION, MFMediaType_Video, MFTranscodeContainerType_MPEG4,
    MFVideoFormat_H264, MFVideoFormat_NV12, MFVideoInterlace_Progressive,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};


const GPU_TEXTURE_POOL_CAPACITY: usize = 8;
const GPU_TEXTURE_POOL_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(10);
const GPU_TEXTURE_POOL_FINALIZE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
struct PoolQueueState {
    available: VecDeque<usize>,
    leased: Vec<bool>,
    shutting_down: bool,
}

/// Thread-safe queue shared with Media Foundation's MTA callback thread.
/// It deliberately stores indices only: D3D11 COM objects stay on the writer
/// thread and are never accessed from the callback.
struct PoolSignal {
    state: Mutex<PoolQueueState>,
    changed: Condvar,
}

impl PoolSignal {
    fn new(capacity: usize) -> Self {
        Self {
            state: Mutex::new(PoolQueueState {
                available: VecDeque::with_capacity(capacity),
                leased: vec![false; capacity],
                shutting_down: false,
            }),
            changed: Condvar::new(),
        }
    }

    fn release_slot(&self, slot_index: usize) {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot_index >= state.leased.len() || !state.leased[slot_index] {
            return;
        }

        state.leased[slot_index] = false;
        if !state.shutting_down {
            state.available.push_back(slot_index);
        }
        self.changed.notify_all();
    }

    fn shutdown(&self) {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.shutting_down = true;
        state.available.clear();
        self.changed.notify_all();
    }

    fn wait_until_idle(&self, timeout: Duration) -> Result<(), String> {
        let started = Instant::now();
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

        loop {
            let in_flight = state.leased.iter().filter(|leased| **leased).count();
            if in_flight == 0 {
                return Ok(());
            }
            if state.shutting_down {
                return Err(format!("GPU texture pool завершает работу при {in_flight} занятых слотах"));
            }

            let remaining = timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Err(format!("Таймаут ожидания возврата GPU samples: занято слотов={in_flight}"));
            }

            let (next_state, wait_result) = self
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next_state;
            if wait_result.timed_out() {
                let in_flight = state.leased.iter().filter(|leased| **leased).count();
                if in_flight != 0 {
                    return Err(format!("Таймаут ожидания возврата GPU samples: занято слотов={in_flight}"));
                }
            }
        }
    }

    fn acquire(&self, timeout: Duration) -> Result<usize, String> {
        let started = Instant::now();
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

        loop {
            if state.shutting_down {
                return Err("GPU texture pool уже закрывается".into());
            }
            if let Some(slot_index) = state.available.pop_front() {
                if state.leased[slot_index] {
                    return Err(format!("Нарушено состояние GPU texture pool: слот {slot_index} уже занят"));
                }
                state.leased[slot_index] = true;
                return Ok(slot_index);
            }

            let remaining = timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                let in_flight = state.leased.iter().filter(|leased| **leased).count();
                return Err(format!(
                    "GPU texture pool исчерпан: все поверхности заняты (in-flight={in_flight}, capacity={})",
                    state.leased.len()
                ));
            }

            let (next_state, wait_result) = self
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next_state;
            if wait_result.timed_out() && state.available.is_empty() {
                let in_flight = state.leased.iter().filter(|leased| **leased).count();
                return Err(format!(
                    "Таймаут ожидания свободной GPU NV12 surface: in-flight={in_flight}, capacity={}",
                    state.leased.len()
                ));
            }
        }
    }
}

#[implement(IMFAsyncCallback)]
struct TextureReleaseCallback {
    signal: Arc<PoolSignal>,
    slot_index: usize,
}

impl IMFAsyncCallback_Impl for TextureReleaseCallback_Impl {
    fn GetParameters(&self, flags: *mut u32, queue: *mut u32) -> windows::core::Result<()> {
        if !flags.is_null() {
            unsafe { *flags = 0; }
        }
        if !queue.is_null() {
            unsafe { *queue = MFASYNC_CALLBACK_QUEUE_MULTITHREADED; }
        }
        Ok(())
    }

    fn Invoke(&self, _async_result: Ref<'_, IMFAsyncResult>) -> windows::core::Result<()> {
        self.signal.release_slot(self.slot_index);
        Ok(())
    }
}

struct GpuNv12TextureSlot {
    texture: ID3D11Texture2D,
    callback: IMFAsyncCallback,
}

/// A leased texture is returned automatically when dropped before submission.
/// After IMFTrackedSample::SetAllocator succeeds, Media Foundation owns the
/// return path and the slot becomes available only from TextureReleaseCallback.
pub(super) struct GpuNv12TextureLease {
    texture: ID3D11Texture2D,
    callback: IMFAsyncCallback,
    signal: Arc<PoolSignal>,
    slot_index: usize,
    tracked_by_media_foundation: bool,
}

impl GpuNv12TextureLease {
    pub(super) fn texture(&self) -> &ID3D11Texture2D {
        &self.texture
    }

    fn mark_tracked(&mut self) {
        self.tracked_by_media_foundation = true;
    }
}

impl Drop for GpuNv12TextureLease {
    fn drop(&mut self) {
        if !self.tracked_by_media_foundation {
            self.signal.release_slot(self.slot_index);
        }
    }
}

/// Eight D3D11 NV12 surfaces, returned only after MF drops their samples.
/// `D3D11_BIND_RENDER_TARGET` is required for a future VideoProcessor output
/// view; encoder-specific bind flags are read from the selected MFT.
struct GpuNv12TexturePool {
    slots: Vec<GpuNv12TextureSlot>,
    signal: Arc<PoolSignal>,
}

impl GpuNv12TexturePool {
    fn new(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        encoder_bind_flags: Option<u32>,
    ) -> Result<Self, String> {
        let signal = Arc::new(PoolSignal::new(GPU_TEXTURE_POOL_CAPACITY));
        let mut slots = Vec::with_capacity(GPU_TEXTURE_POOL_CAPACITY);
        let bind_flags = encoder_bind_flags.unwrap_or(0) | D3D11_BIND_RENDER_TARGET.0 as u32;
        let description = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: bind_flags,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };

        for slot_index in 0..GPU_TEXTURE_POOL_CAPACITY {
            let mut texture: Option<ID3D11Texture2D> = None;
            unsafe {
                device.CreateTexture2D(&description, None, Some(&mut texture))
                    .map_err(|error| format!("Не удалось создать NV12 texture {slot_index} в GPU pool (bind_flags=0x{bind_flags:08X}): {error}"))?;
            }
            let texture = texture
                .ok_or_else(|| format!("D3D11 не вернул NV12 texture для GPU pool slot {slot_index}"))?;
            let callback: IMFAsyncCallback = TextureReleaseCallback {
                signal: Arc::clone(&signal),
                slot_index,
            }
            .into();

            slots.push(GpuNv12TextureSlot { texture, callback });
            let mut state = signal.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.available.push_back(slot_index);
        }

        eprintln!(
            "[microCapture][MP4][GPU-POOL][READY] capacity={}; size={}x{}; format=NV12; bind_flags=0x{bind_flags:08X}; return=IMFTrackedSample",
            slots.len(), width, height
        );

        Ok(Self { slots, signal })
    }

    fn acquire(&self) -> Result<GpuNv12TextureLease, String> {
        let slot_index = self.signal.acquire(GPU_TEXTURE_POOL_ACQUIRE_TIMEOUT)?;
        let Some(slot) = self.slots.get(slot_index) else {
            self.signal.release_slot(slot_index);
            return Err(format!("GPU texture pool вернул неизвестный слот {slot_index}"));
        };

        Ok(GpuNv12TextureLease {
            texture: slot.texture.clone(),
            callback: slot.callback.clone(),
            signal: Arc::clone(&self.signal),
            slot_index,
            tracked_by_media_foundation: false,
        })
    }

    fn wait_until_idle(&self, timeout: Duration) -> Result<(), String> {
        self.signal.wait_until_idle(timeout)
    }
}

impl Drop for GpuNv12TexturePool {
    fn drop(&mut self) {
        self.signal.shutdown();
        eprintln!("[microCapture][MP4][GPU-POOL][DROP] releasing {} pool surfaces", self.slots.len());
    }
}

#[derive(Debug)]
struct EncoderDiagnostics {
    name: String,
    is_hardware: bool,
    d3d11_aware: bool,
    d3d11_bind_flags: Option<u32>,
}

fn read_mf_string_attribute(attributes: &IMFAttributes, key: &GUID) -> Option<String> {
    let length = unsafe { attributes.GetStringLength(key) }.ok()? as usize;
    if length == 0 || length > 4096 {
        return None;
    }

    let mut buffer = vec![0u16; length + 1];
    unsafe { attributes.GetString(key, &mut buffer, None) }.ok()?;
    let end = buffer.iter().position(|unit| *unit == 0).unwrap_or(buffer.len());
    let value = String::from_utf16_lossy(&buffer[..end]).trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// Inspects the actual transform selected by Media Foundation, including the
/// D3D11 bind flags requested by its input stream. The GPU-only path rejects
/// software/non-D3D11 encoders; the existing CPU exporter remains the fallback.
fn inspect_video_encoder(
    writer: &IMFSinkWriter,
    stream_index: u32,
) -> Result<EncoderDiagnostics, String> {
    let extended: IMFSinkWriterEx = writer
        .cast()
        .map_err(|error| format!("Не удалось получить IMFSinkWriterEx для диагностики encoder: {error}"))?;

    for transform_index in 0..8u32 {
        let mut category: GUID = unsafe { std::mem::zeroed() };
        let mut transform: Option<IMFTransform> = None;
        let result = unsafe {
            extended.GetTransformForStream(
                stream_index,
                transform_index,
                Some(&mut category),
                &mut transform,
            )
        };
        if result.is_err() {
            break;
        }

        let Some(transform) = transform else {
            break;
        };
        if category != MFT_CATEGORY_VIDEO_ENCODER {
            continue;
        }

        let attributes = unsafe { transform.GetAttributes() }
            .map_err(|error| format!("Не удалось получить атрибуты выбранного H.264 encoder: {error}"))?;
        let name = read_mf_string_attribute(&attributes, &MFT_FRIENDLY_NAME_Attribute)
            .unwrap_or_else(|| "Media Foundation H.264 encoder".to_string());
        let is_hardware = read_mf_string_attribute(&attributes, &MFT_ENUM_HARDWARE_URL_Attribute)
            .is_some();
        let d3d11_aware = unsafe { attributes.GetUINT32(&MF_SA_D3D11_AWARE) }
            .map(|value| value != 0)
            .unwrap_or(false);
        let d3d11_bind_flags = unsafe { transform.GetInputStreamAttributes(0) }
            .ok()
            .and_then(|input_attributes| unsafe { input_attributes.GetUINT32(&MF_SA_D3D11_BINDFLAGS) }.ok());

        return Ok(EncoderDiagnostics {
            name,
            is_hardware,
            d3d11_aware,
            d3d11_bind_flags,
        });
    }

    Err("Media Foundation не предоставила выбранный video encoder через IMFSinkWriterEx".into())
}

struct MfRuntimeGuard {
    mf_started: bool,
    com_initialized: bool,
}

impl MfRuntimeGuard {
    fn new() -> Result<Self, String> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(|error| format!("Не удалось инициализировать COM для GPU Sink Writer: {error}"))?;
        }

        if let Err(error) = unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) } {
            unsafe { CoUninitialize(); }
            return Err(format!("Не удалось запустить Media Foundation для GPU Sink Writer: {error}"));
        }

        Ok(Self {
            mf_started: true,
            com_initialized: true,
        })
    }
}

impl Drop for MfRuntimeGuard {
    fn drop(&mut self) {
        if self.mf_started {
            let _ = unsafe { MFShutdown() };
            self.mf_started = false;
        }
        if self.com_initialized {
            unsafe { CoUninitialize(); }
            self.com_initialized = false;
        }
    }
}

/// Media Foundation H.264 writer that accepts D3D11 NV12 textures.
///
/// Keep this object on the same thread where it was created: the Windows
/// Media Foundation interfaces and COM apartment are thread-affine here.
pub(super) struct GpuMp4Writer {
    writer: Option<IMFSinkWriter>,
    device_manager: Option<IMFDXGIDeviceManager>,
    runtime: Option<MfRuntimeGuard>,
    stream_index: u32,
    width: u32,
    height: u32,
    frames_written: u64,
    last_sample_end_100ns: Option<i64>,
    finalized: bool,
    texture_pool: Option<GpuNv12TexturePool>,
    // Prevent moving this COM/MTA-bound writer to another thread.
    _thread_affinity: PhantomData<Rc<()>>,
}

impl GpuMp4Writer {
    /// Creates an MP4 Sink Writer bound to the exact D3D11 device used by the
    /// upstream compositor. Input media type is NV12; output is H.264/MP4.
    pub(super) fn new(
        device: &ID3D11Device,
        output_path: &Path,
        width: u32,
        height: u32,
        fps: u32,
        target_bitrate: u32,
    ) -> Result<Self, String> {
        if width < 2 || height < 2 || width % 2 != 0 || height % 2 != 0 {
            return Err("Для GPU NV12-экспорта ширина и высота должны быть положительными чётными числами".into());
        }
        if !(1..=120).contains(&fps) {
            return Err("Частота кадров GPU Sink Writer должна быть в диапазоне 1–120 FPS".into());
        }
        if target_bitrate < 250_000 {
            return Err("Битрейт H.264 слишком мал для GPU Sink Writer".into());
        }

        let creation_flags = unsafe { device.GetCreationFlags() };
        if creation_flags & (D3D11_CREATE_DEVICE_VIDEO_SUPPORT.0 as u32) == 0 {
            return Err(
                "GPU Sink Writer требует D3D11 device, созданный с D3D11_CREATE_DEVICE_VIDEO_SUPPORT".into(),
            );
        }

        let runtime = MfRuntimeGuard::new()?;
        let output_wide: Vec<u16> = output_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut reset_token = 0u32;
        let mut device_manager_option: Option<IMFDXGIDeviceManager> = None;
        unsafe {
            MFCreateDXGIDeviceManager(&mut reset_token, &mut device_manager_option)
                .map_err(|error| format!("Не удалось создать Media Foundation DXGI Device Manager: {error}"))?;
        }
        let device_manager = device_manager_option
            .ok_or_else(|| "Media Foundation не вернула DXGI Device Manager".to_string())?;
        unsafe { device_manager.ResetDevice(device, reset_token) }
            .map_err(|error| format!("Не удалось привязать D3D11 device к Media Foundation: {error}"))?;

        let mut attributes_option: Option<IMFAttributes> = None;
        unsafe {
            MFCreateAttributes(&mut attributes_option, 7)
                .map_err(|error| format!("Не удалось создать атрибуты GPU Sink Writer: {error}"))?;
        }
        let attributes = attributes_option
            .ok_or_else(|| "Media Foundation не вернула атрибуты GPU Sink Writer".to_string())?;

        unsafe {
            attributes.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)
                .map_err(|error| format!("Не удалось разрешить аппаратные MFT: {error}"))?;
            attributes.SetUINT32(&MF_LOW_LATENCY, 1)
                .map_err(|error| format!("Не удалось включить low-latency режим: {error}"))?;
            attributes.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4)
                .map_err(|error| format!("Не удалось выбрать контейнер MP4: {error}"))?;
            attributes.SetUnknown(&MF_SINK_WRITER_D3D_MANAGER, &device_manager)
                .map_err(|error| format!("Не удалось передать D3D11 Device Manager в Sink Writer: {error}"))?;
            // Safe only because every input surface now comes from a fixed-size
            // pool and is recycled through IMFTrackedSample after MF releases it.
            attributes.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1)
                .map_err(|error| format!("Не удалось отключить Sink Writer throttling для ограниченного GPU pool: {error}"))?;
        }

        let writer = unsafe {
            MFCreateSinkWriterFromURL(
                PCWSTR(output_wide.as_ptr()),
                None::<&IMFByteStream>,
                Some(&attributes),
            )
        }
        .map_err(|error| format!("Не удалось создать GPU Media Foundation Sink Writer: {error}"))?;

        let frame_size = ((width as u64) << 32) | height as u64;
        let frame_rate = ((fps as u64) << 32) | 1u64;
        let pixel_aspect = (1u64 << 32) | 1u64;

        let output_type = unsafe { MFCreateMediaType() }
            .map_err(|error| format!("Не удалось создать H.264 output media type: {error}"))?;
        unsafe {
            output_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|error| format!("Не удалось указать тип выходного потока: {error}"))?;
            output_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                .map_err(|error| format!("Не удалось выбрать H.264 output: {error}"))?;
            output_type.SetUINT32(&MF_MT_AVG_BITRATE, target_bitrate)
                .map_err(|error| format!("Не удалось задать битрейт H.264: {error}"))?;
            output_type.SetUINT32(&MF_MT_MPEG2_PROFILE, 77)
                .map_err(|error| format!("Не удалось задать профиль H.264 Main: {error}"))?;
            output_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(|error| format!("Не удалось включить progressive output: {error}"))?;
            output_type.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)
                .map_err(|error| format!("Не удалось задать размер H.264 output: {error}"))?;
            output_type.SetUINT64(&MF_MT_FRAME_RATE, frame_rate)
                .map_err(|error| format!("Не удалось задать FPS H.264 output: {error}"))?;
            output_type.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pixel_aspect)
                .map_err(|error| format!("Не удалось задать pixel aspect ratio H.264 output: {error}"))?;
        }

        let input_type = unsafe { MFCreateMediaType() }
            .map_err(|error| format!("Не удалось создать NV12 input media type: {error}"))?;
        unsafe {
            input_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|error| format!("Не удалось указать тип входного потока: {error}"))?;
            input_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .map_err(|error| format!("Не удалось выбрать NV12 input: {error}"))?;
            input_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(|error| format!("Не удалось включить progressive input: {error}"))?;
            input_type.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)
                .map_err(|error| format!("Не удалось задать размер NV12 input: {error}"))?;
            input_type.SetUINT64(&MF_MT_FRAME_RATE, frame_rate)
                .map_err(|error| format!("Не удалось задать FPS NV12 input: {error}"))?;
            input_type.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pixel_aspect)
                .map_err(|error| format!("Не удалось задать pixel aspect ratio NV12 input: {error}"))?;

            // The native compositor is expected to output limited-range BT.709
            // NV12, matching the colour contract used by ShareX's GPU processor.
            for (key, value, label) in [
                (&MF_MT_VIDEO_PRIMARIES, 2u32, "BT.709 primaries"),
                (&MF_MT_TRANSFER_FUNCTION, 5u32, "BT.709 transfer function"),
                (&MF_MT_YUV_MATRIX, 1u32, "BT.709 YUV matrix"),
                (&MF_MT_VIDEO_NOMINAL_RANGE, 2u32, "limited video range"),
            ] {
                input_type.SetUINT32(key, value)
                    .map_err(|error| format!("Не удалось задать {label} для NV12 input: {error}"))?;
                output_type.SetUINT32(key, value)
                    .map_err(|error| format!("Не удалось задать {label} для H.264 output: {error}"))?;
            }
        }

        let stream_index = unsafe { writer.AddStream(&output_type) }
            .map_err(|error| format!("Не удалось добавить H.264 stream: {error}"))?;
        unsafe {
            writer.SetInputMediaType(stream_index, &input_type, None::<&IMFAttributes>)
                .map_err(|error| format!("Не удалось согласовать NV12 input с H.264 encoder: {error}"))?;
        }

        let encoder_diagnostics = inspect_video_encoder(&writer, stream_index)?;
        eprintln!(
            "[microCapture][MP4][GPU-WRITER][ENCODER] name=\"{}\" hardware={} d3d11_aware={} input_bind_flags={:?}",
            encoder_diagnostics.name,
            encoder_diagnostics.is_hardware,
            encoder_diagnostics.d3d11_aware,
            encoder_diagnostics.d3d11_bind_flags
        );
        if !encoder_diagnostics.is_hardware || !encoder_diagnostics.d3d11_aware {
            return Err(format!(
                "Выбранный H.264 encoder '{}' не поддерживает D3D11 hardware input; GPU Sink Writer отменён, используйте штатный CPU/WIC fallback",
                encoder_diagnostics.name
            ));
        }

        let texture_pool = GpuNv12TexturePool::new(
            device,
            width,
            height,
            encoder_diagnostics.d3d11_bind_flags,
        )?;

        unsafe {
            writer.BeginWriting()
                .map_err(|error| format!("Не удалось начать GPU H.264 encoding: {error}"))?;
        }

        eprintln!(
            "[microCapture][MP4][GPU-WRITER][READY] {}x{} @ {} FPS; bitrate={} Mbps; input=NV12/D3D11; output=H.264/MP4; hardware transforms=ON; low latency=ON; disable throttling=ON; pool_capacity={}",
            width,
            height,
            fps,
            target_bitrate as f64 / 1_000_000.0,
            GPU_TEXTURE_POOL_CAPACITY
        );

        Ok(Self {
            writer: Some(writer),
            device_manager: Some(device_manager),
            runtime: Some(runtime),
            stream_index,
            width,
            height,
            frames_written: 0,
            last_sample_end_100ns: None,
            finalized: false,
            texture_pool: Some(texture_pool),
            _thread_affinity: PhantomData,
        })
    }

    /// Acquires one free NV12 surface. If every surface is still owned by an
    /// in-flight MF sample, this waits up to the bounded pool timeout and then
    /// returns a diagnostic error instead of allocating more GPU memory.
    pub(super) fn acquire_texture(&self) -> Result<GpuNv12TextureLease, String> {
        if self.finalized {
            return Err("Нельзя получать GPU texture после Finalize Sink Writer".into());
        }
        self.texture_pool
            .as_ref()
            .ok_or_else(|| "GPU NV12 texture pool недоступен".to_string())?
            .acquire()
    }

    /// Sends a pool-owned NV12 surface to the H.264 encoder. The texture lease
    /// is transferred to Media Foundation only after IMFTrackedSample accepts
    /// the release callback. Before that point, any error returns the slot.
    pub(super) fn write_frame(
        &mut self,
        mut lease: GpuNv12TextureLease,
        timestamp_100ns: i64,
        duration_100ns: i64,
    ) -> Result<(), String> {
        if self.finalized {
            return Err("Нельзя передать кадр после Finalize GPU Sink Writer".into());
        }
        let lease_belongs_to_writer = self.texture_pool
            .as_ref()
            .is_some_and(|pool| Arc::ptr_eq(&pool.signal, &lease.signal));
        if !lease_belongs_to_writer {
            return Err("GPU texture lease получен из другого Sink Writer/pool".into());
        }
        if timestamp_100ns < 0 || duration_100ns <= 0 {
            return Err("У кадра GPU Sink Writer должны быть неотрицательный timestamp и положительная длительность".into());
        }
        let sample_end_100ns = timestamp_100ns
            .checked_add(duration_100ns)
            .ok_or_else(|| "Timestamp конца кадра превышает диапазон Media Foundation".to_string())?;
        if let Some(previous_end) = self.last_sample_end_100ns {
            if timestamp_100ns < previous_end {
                return Err(format!(
                    "Нарушен порядок timestamps GPU Sink Writer: кадр начинается на {} ticks раньше предыдущего конца {}",
                    previous_end - timestamp_100ns,
                    previous_end
                ));
            }
        }

        let texture = &lease.texture;
        let mut description: D3D11_TEXTURE2D_DESC = unsafe { std::mem::zeroed() };
        unsafe { texture.GetDesc(&mut description); }
        if description.Format != DXGI_FORMAT_NV12
            || description.Width != self.width
            || description.Height != self.height
            || description.ArraySize != 1
            || description.SampleDesc.Count != 1
        {
            return Err(format!(
                "GPU Sink Writer ожидает однослойную NV12-текстуру {}x{} без MSAA; получено {:?} {}x{}, array={}, samples={}",
                self.width,
                self.height,
                description.Format,
                description.Width,
                description.Height,
                description.ArraySize,
                description.SampleDesc.Count
            ));
        }

        let nv12_length = (self.width as u64)
            .checked_mul(self.height as u64)
            .and_then(|pixels| pixels.checked_mul(3))
            .map(|bytes| bytes / 2)
            .and_then(|bytes| u32::try_from(bytes).ok())
            .ok_or_else(|| "Размер NV12 surface превышает лимит Media Foundation".to_string())?;

        let buffer: IMFMediaBuffer = unsafe {
            MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, texture, 0, false)
        }
        .map_err(|error| format!("Не удалось обернуть NV12 texture в IMFMediaBuffer: {error}"))?;
        unsafe { buffer.SetCurrentLength(nv12_length) }
            .map_err(|error| format!("Не удалось задать размер NV12 surface buffer: {error}"))?;

        let sample: IMFSample = unsafe {
            MFCreateVideoSampleFromSurface(None::<&IUnknown>)
        }
        .map_err(|error| format!("Не удалось создать tracked Media Foundation video sample: {error}"))?;
        unsafe {
            sample.AddBuffer(&buffer)
                .map_err(|error| format!("Не удалось добавить DXGI surface в sample: {error}"))?;
        }

        let tracked: IMFTrackedSample = sample
            .cast()
            .map_err(|error| format!("Созданный MF sample не поддерживает IMFTrackedSample: {error}"))?;
        unsafe {
            tracked.SetAllocator(&lease.callback, None::<&IUnknown>)
                .map_err(|error| format!("Не удалось назначить callback возврата NV12 surface: {error}"))?;
        }
        lease.mark_tracked();

        unsafe {
            sample.SetSampleTime(timestamp_100ns)
                .map_err(|error| format!("Не удалось задать timestamp кадра: {error}"))?;
            sample.SetSampleDuration(duration_100ns)
                .map_err(|error| format!("Не удалось задать длительность кадра: {error}"))?;
            self.writer
                .as_ref()
                .ok_or_else(|| "GPU Sink Writer уже закрыт".to_string())?
                .WriteSample(self.stream_index, &sample)
                .map_err(|error| format!("Media Foundation не приняла GPU NV12 sample: {error}"))?;
        }

        self.frames_written += 1;
        self.last_sample_end_100ns = Some(sample_end_100ns);
        if self.frames_written == 1 || self.frames_written % 120 == 0 {
            eprintln!(
                "[microCapture][MP4][GPU-WRITER][FRAME] written={}; timestamp={:.3}s; duration={:.3}ms; pool_slot={}",
                self.frames_written,
                timestamp_100ns as f64 / 10_000_000.0,
                duration_100ns as f64 / 10_000.0,
                lease.slot_index
            );
        }
        Ok(())
    }

    /// Finalizes the MP4 container. Errors are returned to the caller; Drop
    /// deliberately does not hide a failed Finalize call.
    pub(super) fn finalize(&mut self) -> Result<u64, String> {
        if self.finalized {
            return Ok(self.frames_written);
        }
        if self.frames_written == 0 {
            return Err("GPU Sink Writer не получил ни одного кадра".into());
        }
        let writer = self.writer.as_ref()
            .ok_or_else(|| "GPU Sink Writer уже закрыт до Finalize".to_string())?;
        let started = std::time::Instant::now();
        unsafe {
            writer.NotifyEndOfSegment(self.stream_index)
                .map_err(|error| format!("Media Foundation не смогла закрыть GPU video segment: {error}"))?;
            writer.Finalize()
                .map_err(|error| format!("Media Foundation не смогла финализировать GPU MP4: {error}"))?;
        }
        self.finalized = true;
        if let Some(pool) = &self.texture_pool {
            match pool.wait_until_idle(GPU_TEXTURE_POOL_FINALIZE_TIMEOUT) {
                Ok(()) => eprintln!("[microCapture][MP4][GPU-POOL][DRAINED] all tracked samples released"),
                Err(error) => eprintln!("[microCapture][MP4][GPU-POOL][WARN] MP4 finalized but pool drain was incomplete: {error}"),
            }
        }
        eprintln!(
            "[microCapture][MP4][GPU-WRITER][FINALIZE] frames={}; elapsed={:.1}ms",
            self.frames_written,
            started.elapsed().as_secs_f64() * 1000.0
        );
        Ok(self.frames_written)
    }
}

impl Drop for GpuMp4Writer {
    fn drop(&mut self) {
        // Release all MF interfaces before MFShutdown; the runtime guard is
        // deliberately dropped last on the same COM-initialized thread.
        self.writer.take();
        if let Some(pool) = &self.texture_pool {
            if let Err(error) = pool.wait_until_idle(Duration::from_secs(2)) {
                eprintln!("[microCapture][MP4][GPU-POOL][DROP][WARN] {error}");
            }
        }
        self.texture_pool.take();
        self.device_manager.take();
        self.runtime.take();
    }
}
