# Electron experiment

The comparison point is main at `323428f`, version 1.0.0. This branch is for evaluation. Keep the stable installation and its profile separate. Development defaults to `test-results/dev-profile`. Use a disposable OS account for packaged tests because installed builds retain the application directory identifiers, OS keyring and login settings. A portable build uses the adjacent data folder but still uses the OS keyring. Never run this experiment against live credentials, recordings or a shared database.

## What changed

One Electron instance owns the hub, editors, overlays, tray, shortcuts, dialogs, clipboard and local protocol. The existing Vite pages share a narrow preload facade. The historical `src-tauri` directory now builds an independent Rust executable. The npm and Cargo dependency checks reject the former host and system webviews. Existing drag-region attributes are CSS hooks.

Rust still owns settings transactions, keyring access, API clients, meeting storage and native media pipelines. Windows monitor enumeration preserves device names and physical coordinates. Recording frames stay inside Rust. The editor still renders annotations and may upload export chunks. A screenshot is a one-shot binary transfer. Preview reads use range requests, window-specific grants and native path checks.

Private child-process pipes avoid a listening port and a native Node ABI dependency. Each frame has two little-endian 32-bit lengths followed by UTF-8 JSON (up to 32 MiB) and optional bytes (up to 128 MiB). Rust reads callbacks independently of command workers. Main binds requests to the actual top frame and window role. Rust checks the command allowlist and deserializes typed arguments. Streams are scoped to the calling window. Renderers use isolation, sandboxing, separate sessions, a local content security policy and no Node access. Keep the bundled Chromium patched as part of Electron updates.

## Validation on Windows x64

The synthetic Windows harness uses an ephemeral loopback port and disposable profiles. After building the debug backend and frontend, run `node node_modules/electron/cli.js tests/windows-regression.mjs`. The two additional clipboard cases run only on a disposable Actions runner. For a startup sample append `--startup-only`.

On 2026-12-13 the development run passed 32 local checks including inter-window restrictions, settings, hotkey replacement, streamed chat with attachments, theme propagation, meeting queries, dictation error rendering, concurrent exports, native MP4, chunk finalization and synthetic WAV mixing. All 56 native tests passed. Three fresh profiles reached the hub IPC probe in 727, 580 and 831 ms (median 727 ms). Summed Electron working sets at that probe were 757128, 742940 and 735276 KiB (median 742940 KiB). This starts at harness initialization, excludes the Rust process and may double-count shared pages. Both immediate-exit samples logged a Chromium GPU state warning during teardown. The full harness exited successfully.

## Open verification

Use [the workflow matrix](CI.md) and check the exact Actions revision. Local figures do not establish parity with the previous host. Comparable cold-start, RAM, CPU/GPU and package-size figures require matching builds, hardware and profiles. Chromium is distributed with the application and adds separate renderer processes.

Windows needs an isolated 60 Hz display with a synthetic frame counter and paired sound/flash markers. Over 60 seconds measure unique frames, duplicate and dropped frames, audio offsets at both ends (target at most 100 ms), pause/resume, both audio sources, preview, timeline interactions and decoded MP4/GIF edits. Synthetic exports alone leave the 59–61 unique FPS target and sync unverified.

Verify tray, login, second launch, process cleanup, copied profiles, device permissions and mixed-DPI displays on real desktops. Linux recording remains disabled. X11 virtual audio and headless Weston cannot establish KDE portal, physical GPU or hardware support. Outside Windows the shortcut adapter synthesizes release immediately after key-down handling, so hold-to-talk is not equivalent to physical release. The macOS universal package and Linux desktop sessions require their own checks. No release or merge is implied.
