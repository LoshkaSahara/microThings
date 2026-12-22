# CI and platform verification

The [CI workflow](.github/workflows/ci.yml) runs for pushes, pull requests and manual dispatches. It uses read-only repository access, pinned action commits, per-platform Rust caches and timeouts. Its DEB and matching test driver are temporary CI inputs. No installers or releases are published by CI.

## Automated coverage

| Environment | Checks |
| --- | --- |
| Debian 13 build | JS syntax, Node and Python tests, Vite, Spec Kit smoke, Rust fmt/check/test/strict Clippy, release backend, Electron DEB and matching driver |
| Installed Debian 13 | Install the DEB before adding test infrastructure, verify dependencies and linked libraries, run X11 functional integration and a simple native Weston smoke |
| Windows 2025 | JS, Vite, Spec Kit smoke, Rust checks and release backend, pinned Electron, FFmpeg and functional integration |
| Security on Ubuntu | Gitleaks working files and full public history, publication policy, actionlint, shared application npm audit at moderate or higher, cargo audit, Semgrep for the app, Electron host and scripts |

Windows uses a disposable profile, loopback AI provider and synthetic media. The regression harness tests desktop screenshot selection, PNG pixels on the clipboard, chat input and the rendered response, a region recording with pause/resume, no shade after selection, and restoration of the video editor with playable output. The runner uses build 26100 for the recorder's [WGC secondary-window option](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.includesecondarywindows). The test invokes the registered Snap shortcut callback and sends the Record selection gesture through Electron's in-process debugger. Native foreground activation, actual OS hotkey delivery, mixed-DPI multi-monitor capture, taskbar shell and physical audio/GPU behavior need an interactive Windows system.

Test results belong to the exact SHA in Actions. Check individual job results before claiming coverage. A successful build alone leaves hardware recording, synchronization and export unverified. Keep private reports, credentials and profiles out of the repository.

## Debian integration

Only desktop integration uses [a dedicated Docker seccomp profile](scripts/ci/start-debian-ui.sh). The host verifies the pinned Moby profile by SHA-256 and permits the three namespace calls described in the [Playwright Docker guidance](https://playwright.dev/docs/docker). Each disposable Debian container has private shared memory and receives no extra capabilities. The renderer must have a nested PID namespace, no new privileges and an additional seccomp filter beyond Docker's own. Weston runs independently after desktop setup, including after an X11 test failure.

Both sessions run the installed application as an unprivileged user with Chromium sandboxing, a fresh XDG profile, DBus and release-matched ChromeDriver. The download is verified against the locked Electron package’s SHA-256. ChromeDriver connects over a private debugging pipe.

X11 uses Xvfb, Openbox and Xcompmgr. The harness checks a visible hub, global chat shortcut, input and missing-credential feedback, clipboard isolation and IPC boundaries. A private GNOME service fixture supplies screenshot pixels through the real application command and clipboard path. It checks the Electron editor and exported PNG. A virtual PulseAudio sink tests meeting pause, resume, stop, both WAV tracks and browser media metadata. It also checks the explicit Linux refusal for microRecord screen video.

Weston runs headless without DISPLAY and checks native Wayland startup, a nonblank hub, settings and an IPC denial. GNOME consent, KDE capture and Wayland global shortcuts require separate desktop testing.

## Manual Debian desktop verification

These are explicitly uncovered desktop scenarios, not a requirement for the requester to own Linux. They need a separately provisioned desktop test environment before claiming coverage. Run on a complete Debian 13 KDE Plasma desktop in **separate X11 and Wayland sessions**, with synthetic documents/media and an isolated profile:

- Launch the installed DEB from the application menu, check tray, themes, scaling, focus, multi-window placement and clean shutdown. Test different monitor scales and reconnects. Xvfb does not cover compositors or GPU drivers.
- Check global hotkey registration, conflicts, key-down/key-up, repeated presses, focus changes and KDE-reserved combinations. The X11 synthetic shortcut does not prove Wayland global shortcut support.
- Check clipboard text and synthetic image interoperability with KDE applications and ownership after windows close. CI verifies X11 clipboard infrastructure, screenshot image copying from the private fixture and frontend permission denial. Wayland clipboard behavior requires separate testing.
- Test microMeet/dictation with PipeWire-pulse and PulseAudio, default microphone and monitor source, mute/pause/stop, device removal, permission denial and cancellation. Named device selection currently applies only to Windows. CI virtual silence does not verify physical devices, routing, latency or drivers.
- Check OS keyring availability, locked/unavailable Secret Service behavior and persistence using a disposable synthetic credential. Never disable TLS verification or substitute real keys for tests.
- Check screenshot selection/cancellation and access denial. Current Linux microSnap calls **GNOME Shell Screenshot DBus APIs**, KDE capture compatibility is not implemented or established. XDG portal consent/denial and KDE/Wayland capture require a separately designed backend, CI must not imply these paths exist.
- microRecord recording, region capture, MP4/GIF export and related clipboard routes remain explicitly disabled on non-Windows platforms. Confirm the unavailable state, do not enable them merely to pass CI.
- Check filesystem chooser/permissions, readonly destinations, existing-file replacement, settings isolation and absence of data disclosure between windows under real desktop interaction.

## Reproduction and retry

To reproduce the installed tests on a disposable Linux Docker host with curl and jq, unpack the matching DEB and ChromeDriver artifact into `test-results/debian-package`. Follow the `debian-install` job from `bash scripts/ci/start-debian-ui.sh` through `docker stop microthings-ui`. The package and driver are retained for one day and diagnostics for seven days. A rerun checks the original commit. Runtime changes require a fresh DEB.

## Manual downloadable package builds

The [packaging workflow](.github/workflows/build-packages.yml) accepts manual dispatch for all platforms, the Windows and Debian pair, or a single target. Each build uploads its package and SHA256SUMS for 14 days. The npm and Cargo version must agree. Build jobs have read-only access.

| Platform | Primary file | Package checks |
| --- | --- | --- |
| Windows x64 | `microThings-<version>-windows-x64-portable.zip` | PE x64 headers, required resources/notices, extracted portable startup with the bundled Rust sidecar |
| Debian/Linux amd64 | `microThings-<version>-linux-amd64.deb` | DEB version/architecture/dependencies, apt installation on Debian 13, ldd |
| macOS Intel + Apple Silicon | `microThings-<version>-macos-universal.dmg` | DMG verification, mounted app lipo arm64+x86_64, ad-hoc signature verification |

### Runtime layout

The pinned Electron distribution loads the built pages and host from `resources/app`. The native executable resides beside this directory. The Electron installer and CI downloads use checksums distributed with the locked Electron package. Rebuild to ship Chromium updates.

Windows portable includes verified FFmpeg, notices and `portable.flag`. Use a new writable directory. Data is created under `data`, while credentials remain in Windows Credential Manager. The isolated startup smoke follows ZIP creation.

Debian 13 installs the runtime under `/opt/microThings` and exposes `/usr/bin/microthings`. The DEB declares GTK, PulseAudio, GLib and Chromium dependencies and installs the sandbox helper with root ownership. CI checks both executables with `ldd`. Install only on isolated test systems because package and profile identity match the existing app.

The macOS DMG contains an Electron universal app merged from Intel and Apple Silicon distributions with their corresponding Rust binaries. Its packaging tools use a separate locked dependency graph in `scripts/ci/macos`. The packaging security job audits it for macOS and all-platform dispatches, including reuse of a macOS artifact. Verification checks both architectures in the launcher and backend. The existing icon supplies the ICNS. Ad-hoc signing does not establish notarization or Gatekeeper acceptance.

Release publication requires an explicit opt-in on main, successful platform and security jobs, and verified assets from the release run. Select `windows-linux` to publish the Windows ZIP and Debian DEB with one SHA256SUMS file. Select `all` for the three-platform release, including verified macOS artifact reuse when requested. Single-platform selections produce downloadable Actions artifacts.

## Windows and Debian dispatch

Default application CI runs Windows integration, Debian build and installed integration, and security. For a targeted retry, use the failed job rerun or dispatch with `windows-only` or `debian-only`. Selecting both runs the full application workflow. Inspect `windows-regression` and `debian-installed-integration` for scenario outcomes.

The renderer appearance matrix remains available for directed use with [the design verification commands](docs/DESIGN_SYSTEM.md#6-приёмка-и-регрессия).
