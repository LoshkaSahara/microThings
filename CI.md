# CI and platform verification

The [CI workflow](.github/workflows/ci.yml) runs for pushes, pull requests and manual dispatches. It uses read-only repository access, pinned action commits, per-platform Rust caches and timeouts. Its DEB and matching test driver are temporary CI inputs. No installers or releases are published by CI.

## Automated coverage

| Environment | Checks |
| --- | --- |
| Debian 13 build | JS syntax, Node and Python tests, Vite, Spec Kit smoke, Rust fmt/check/test/strict Clippy, release backend, Electron DEB and matching driver |
| Three clean Debian 13 containers | Install the DEB before adding test infrastructure, verify dependencies and linked libraries, run X11 at scales 1, 1.5 and 2 and a separate Wayland smoke at scale 1 |
| Ubuntu 24.04, Windows 2022 and macOS 15 | Frontend tests, Vite, Spec Kit smoke, Rust checks and release backend, pinned Electron installation, FFmpeg preparation on Windows |
| Security on Ubuntu | Gitleaks working files and full public history, publication policy, actionlint, npm audit at moderate or higher, cargo audit, Semgrep for the app, Electron host and scripts |

Windows also runs the Electron development entry point against the release Rust backend with disposable settings, a loopback AI provider, synthetic media and clipboard fixtures. The test never opens a remote debugging port.

Test results belong to the exact SHA in Actions. Check individual job results before claiming coverage. A successful build alone leaves hardware recording, synchronization and export unverified. Keep private reports, credentials and profiles out of the repository.

## Debian integration

Only the desktop jobs use [a dedicated Docker seccomp profile](scripts/ci/start-debian-ui.sh). The host verifies the pinned Moby profile by SHA-256 and permits the three namespace calls described in the [Playwright Docker guidance](https://playwright.dev/docs/docker). Each disposable Debian container has private shared memory and receives no extra capabilities. The real renderer check requires a nested PID namespace, no new privileges and an additional seccomp filter beyond Docker's own. The scale 1 job runs Weston even if X11 fails. Its evidence artifact contains both sessions.

Both sessions run the installed application as an unprivileged user with Chromium sandboxing, a fresh XDG profile, DBus and release-matched ChromeDriver. The download is verified against the locked Electron package’s SHA-256. A driver or sandbox failure fails the check.

ChromeDriver connects to Electron over a private debugging pipe. The test does not depend on a DevTools port file in a shared browser profile.

X11 uses Xvfb at 3600×2400, Openbox and Xcompmgr. A blue root pixmap makes opaque widget corners detectable. The harness converts requested CSS sizes to physical pixels for xdotool, verifies the viewport inside Electron and samples the actual X11 bounds. The matrix uses pointer activation at scale 1 and Enter for buttons at scales 1.5 and 2, leaving scaled pointer behavior open. It exercises a global shortcut, clipboard isolation, IPC denials, settings and the expected Linux recording refusal. Synthetic PulseAudio silence tests meeting pause, resume, stop, both WAV tracks and browser media metadata.

Weston runs headless without DISPLAY. The smoke forces native Wayland, verifies both hub themes, nonblank screenshots, settings access and an IPC denial. It does not cover portals, physical GPU behavior or Wayland global shortcuts.

## Manual Debian desktop verification

These are explicitly uncovered desktop scenarios, not a requirement for the requester to own Linux. They need a separately provisioned desktop test environment before claiming coverage. Run on a complete Debian 13 KDE Plasma desktop in **separate X11 and Wayland sessions**, with synthetic documents/media and an isolated profile:

- Launch the installed DEB from the application menu, check tray, themes, scaling, focus, multi-window placement and clean shutdown. Test different monitor scales and reconnects. Xvfb does not cover compositors or GPU drivers.
- Check global hotkey registration, conflicts, key-down/key-up, repeated presses, focus changes and KDE-reserved combinations. The X11 synthetic shortcut does not prove Wayland global shortcut support.
- Check clipboard text and synthetic image interoperability with KDE applications and ownership after windows close. CI checks the X11 clipboard infrastructure and frontend permission denial, it does not prove screenshot image copying or Wayland clipboard behavior.
- Test microMeet/dictation with PipeWire-pulse and PulseAudio, default microphone and monitor source, mute/pause/stop, device removal, permission denial and cancellation. Named device selection currently applies only to Windows. CI virtual silence does not verify physical devices, routing, latency or drivers.
- Check OS keyring availability, locked/unavailable Secret Service behavior and persistence using a disposable synthetic credential. Never disable TLS verification or substitute real keys for tests.
- Check screenshot selection/cancellation and access denial. Current Linux microSnap calls **GNOME Shell Screenshot DBus APIs**, KDE capture compatibility is not implemented or established. XDG portal consent/denial and KDE/Wayland capture require a separately designed backend, CI must not imply these paths exist.
- microRecord recording, region capture, MP4/GIF export and related clipboard routes remain explicitly disabled on non-Windows platforms. Confirm the unavailable state, do not enable them merely to pass CI.
- Check filesystem chooser/permissions, readonly destinations, existing-file replacement, settings isolation and absence of data disclosure between windows under real desktop interaction.

## Native interface state matrix

| Surface | Automated display states |
| --- | --- |
| Hub | Overview, shortcuts, five settings sections, every discovered subtab, every accordion collapsed and expanded, light/dark × 1200×650, 1400×790, 1600×1000 CSS viewport sizes |
| Provider dialogs | OpenAI, Claude, compatible provider, empty dialog, long display name/model ID, populated model list, search with no results, both chat and meeting connection tabs |
| Command dialogs | New and edit preset, long Unicode name and multiline instruction, scope control, cancel without changing data |
| Chat | No model, long multiline draft, command menu, selected command/reset, light/dark × 620×380, 720×560, 900×900, native missing-credential error with a synthetic model |
| Meetings | Empty list/view, no search results, model chooser, populated, 450-line transcript, structured/empty/raw summary, transcription/summary processing, failed state, personal note and delete-confirmation cancellation, light/dark |
| Meeting recorder | Synthetic recording, pause and resume through widget controls, light/dark, pixel checks of transparent corners against known desktop color, audio/WAV regressions retained |
| Record editor | Empty editor and preview controls, light/dark, Linux recording stays unavailable |

For each checkpoint the harness checks required controls, clipping, design tokens, loaded images and icons, and page errors. Scrollable regions have separate top, middle and end captures. Persistent near-flat frames fail after a bounded first-paint wait. Desktop evidence is attempted even when a renderer capture fails. Recording journeys and assertions have no retries.

The [coverage inventory](scripts/ci/linux-ui-coverage.json) describes the planned scope of all nine entrypoints. Dictation, native GNOME screenshot selection, unsupported recording overlays, AI success and streaming, populated media editors and export dialogs remain outside this Debian matrix. The evidence includes `linux-ui/index.html`, `coverage.json`, per-state layout audits and screenshots, environment logs and `linux-wayland*`. The package and driver are retained for one day, diagnostics for seven days.

## Reproduction and retry

Use the commands in [AGENTS.md](AGENTS.md) plus `node --test tests/*.test.js` and `python -m unittest discover -s tests -p test_linux_ui.py` with Pillow. To reproduce the installed tests on a disposable Linux Docker host with curl and jq, unpack the matching DEB and ChromeDriver artifact into `test-results/debian-package`. Export `MICRO_DEVICE_SCALE` as 1, 1.5 or 2 and follow the `debian-install` job from `bash scripts/ci/start-debian-ui.sh` through `docker stop microthings-ui`. Use a fresh container for each scale.

For a Debian-only repair use `debian-only=true` to include Debian, its installed matrix and security. The narrower `failed-only=true` option targets just Windows and installed Debian scale 2 and requires `source-run-id` from an unexpired build with identical packaged source. Runtime changes require a fresh DEB. A rerun checks the original commit.

## Manual downloadable package builds

The [packaging workflow](.github/workflows/build-packages.yml) accepts manual dispatch for all platforms or a single target. Each build uploads its package and SHA256SUMS for 14 days. The npm and Cargo version must agree. Build jobs have read-only access.

| Platform | Primary file | Package checks |
| --- | --- | --- |
| Windows x64 | `microThings-<version>-windows-x64-portable.zip` | PE x64 headers, required resources/notices, extracted portable startup with the bundled Rust sidecar |
| Debian/Linux amd64 | `microThings-<version>-linux-amd64.deb` | DEB version/architecture/dependencies, apt installation on Debian 13, ldd |
| macOS Intel + Apple Silicon | `microThings-<version>-macos-universal.dmg` | DMG verification, mounted app lipo arm64+x86_64, ad-hoc signature verification |

### Runtime layout

The pinned Electron distribution loads the built pages and host from `resources/app`. The native executable resides beside this directory. The Electron installer and CI downloads use checksums distributed with the locked Electron package. Rebuild to ship Chromium updates.

Windows portable includes verified FFmpeg, notices and `portable.flag`. Use a new writable directory. Data is created under `data`, while credentials remain in Windows Credential Manager. The isolated startup smoke follows ZIP creation.

Debian 13 installs the runtime under `/opt/microThings` and exposes `/usr/bin/microthings`. The DEB declares GTK, PulseAudio, GLib and Chromium dependencies and installs the sandbox helper with root ownership. CI checks both executables with `ldd`. Install only on isolated test systems because package and profile identity match the existing app.

The macOS DMG contains an Electron universal app merged from Intel and Apple Silicon distributions with their corresponding Rust binaries. Verification checks both architectures in the launcher and backend. The existing icon supplies the ICNS. Ad-hoc signing does not establish notarization or Gatekeeper acceptance.

Release publication requires an explicit all-platform opt-in on main, successful platform and security jobs and verified assets. The experimental branch cannot run that job. Leave publishing and macOS artifact reuse disabled for this experiment.

## Windows and Debian UI dispatch

Select CI with `desktop=true` to run Windows, Debian (all installed scales and Weston), the isolated renderer jobs and security. Leave the other selectors off. Ordinary CI keeps the Ubuntu and macOS native jobs as well.

The renderer jobs load all nine built pages in both themes, one window per case. They use sandboxed Electron sessions and a synthetic test preload with no native commands. The Debian job runs as an unprivileged user in a Debian 13 container. The Windows job also checks foreground Ctrl+Space handling. These are layout and interaction checks. They do not prove physical recording, global key ownership or shell taskbar behavior.

Inspect the renderer-ui-Windows and renderer-ui-Debian artifacts for PNGs and results.json. A failed page or timeout is recorded before advancing. Independent jobs continue and the final status remains failed. Installed Linux evidence and the windows-regression status list are separate. A failed build, sandbox check or session startup blocks checks that require it.

For renderer and Windows integration regressions, dispatch CI with only `uiRetry=true`. This runs both renderer jobs, Windows native checks and security. It skips the Debian package build and installed UI matrix. Use the desktop dispatch when installed behavior also needs verification.
