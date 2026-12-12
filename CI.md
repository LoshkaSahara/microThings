# CI and platform verification

The [CI workflow](.github/workflows/ci.yml) runs on every push, pull request and manual dispatch with `contents: read`. Actions are pinned to full upstream commit SHAs; checkout does not retain credentials. Dependency caches are separated by platform and lockfile. Jobs have timeouts and concurrent updates cancel obsolete runs. No workflow creates GitHub Releases or publishes installers.

## Automated coverage

For a Debian test-harness or synthetic desktop repair with unchanged runtime sources, dispatch **CI** with `debian-only=true` and leave `failed-only=false`. It runs the Debian build/native UI, all three installed font scales and security/workflow checks; Windows, Ubuntu and macOS native jobs are skipped. The fresh Debian build supplies the existing install-job dependency. Ordinary pushes and full dispatches retain all jobs. Record the prior successful revision when reusing other platforms' evidence.

The synthetic desktop uses `hsetroot` before Xcompmgr to publish the blue root pixmap used by the strict transparency checks. Button journeys use native pointer input at font scale 1 and native Enter activation at scales 1.5/2; `coverage.json` records that mode. Scaled-pointer interoperability is not covered by the latter runs. Recording stop is invoked from the surviving meeting context, so destroying the recorder does not invalidate the WebDriver response.

Window scenarios specify CSS viewport dimensions; the harness converts these to native screen pixels using the measured `devicePixelRatio` and records both requested and observed geometry. The synthetic desktop is 3600×2400 to fit double-scale windows. Desktop recorder capture waits up to three seconds for its first visible frame, then retains the strict opaque-corner assertions. Linux packages explicitly require `gstreamer1.0-plugins-bad` for WebKit's `fakevideosink`; clean install verifies that dependency before test packages are added. CI additionally checks `gst-inspect` and the real browser metadata of both recorded synthetic WAV tracks.

| Environment | Checks |
| --- | --- |
| Debian 13, `debian:13-slim` | System dependencies, npm install, JS syntax/behavior tests, frontend build, Spec Kit integrity/smoke, Rust fmt/check/test/strict Clippy, Tauri build, DEB build, native UI matrix and Linux integration |
| Fresh Debian 13 containers, font scale 1 / 1.5 / 2 | DEB metadata and dependency installation with apt before GUI test dependencies, installed files, dynamic library resolution, native UI matrix and integration against `/usr/bin/microthings` |
| Ubuntu 24.04 | System dependencies, JS/tests/build, Spec Kit smoke, Rust fmt/check/test/strict Clippy, Tauri compilation |
| Windows 2022 | JS/tests/build, Spec Kit smoke, Rust fmt/check/test/strict Clippy, Tauri compilation with verified FFmpeg preparation |
| macOS 15 | JS/tests/build, Spec Kit smoke, Rust fmt/check/test/strict Clippy, Tauri compilation; no claim of native recording/capture support |
| Security (Ubuntu) | Gitleaks working files and full public history, explicit publication policy, actionlint, npm audit (moderate+), cargo audit, local Semgrep rules |

The Debian job prints OS information and asserts major 13; upgrading the pinned Debian major requires review. PowerShell, Gitleaks and actionlint downloads have pinned versions and SHA-256 verification. `cargo-audit 0.23.0`, `tauri-driver 2.2.0` and `Semgrep 1.188.0` are development tools. Existing Rust maintenance/unsound warnings remain visible; no advisory ignore list is added. Semgrep CI rules are a small additional gate, not a replacement for security review. See the public [security policy](SECURITY.md); internal audit reports remain local.

Linux integration uses an unprivileged user, a private XDG profile, DBus, Xvfb, WebKitWebDriver and a virtual PulseAudio sink/monitor carrying synthetic silence. It checks rendered UI, settings isolation, IPC denials, the unsupported capture error, device enumeration, a real X11 shortcut, clipboard infrastructure/permission boundary, an empty meeting database and virtual audio/WAV finalization. It never uses a host microphone, screen contents, API key or user profile. The WebKit sandbox is retained. Failed assertions or driver startup fail the job.

Only the DEB and test driver are transferred between CI jobs as short-lived artifacts (one day); JSON, diagnostic logs, WebView/desktop PNGs and an HTML gallery are retained for seven days. These are CI evidence, not binary releases. Native job test counts and failures remain in Actions logs.

## Local reproduction

From the root: `npm ci`, `node scripts/check-js.mjs`, `node --test tests/security.test.js tests/publication.test.js`, `npm run build`, `pwsh -NoProfile -File scripts/check-speckit.ps1`.

From `src-tauri/`: `cargo fmt --all -- --check`, `cargo check --locked --all-targets`, `cargo test --locked`, `cargo clippy --locked --all-targets -- -D warnings`.

For Debian use the same `debian:13-slim` container, `bash scripts/ci/linux-deps.sh build`, Node 22, Rust stable and `bash scripts/ci/install-pwsh.sh`. Then run the checks above, `npm run tauri -- build --bundles deb -- --locked`, install the pinned tauri-driver and run `bash scripts/ci/linux-integration.sh "$PWD/src-tauri/target/release/microthings"` as the container root. The harness provisions an unprivileged test user. Clean package installation is a separate workflow job and must not reuse the development container.

Publication uses `node scripts/prepare-publication.mjs` then `node scripts/check-publication.mjs publication-ready`. The preparation script copies allowed source files and exact Spec Kit manifest entries, preserves the destination `.git` and LICENSE and refuses unknown destination files, links and mismatched LICENSE. Run Gitleaks and privacy review on the copy and its staged/public Git history before committing. Never push from the private source repository or use force push.

## Manual Debian desktop verification

These are explicitly uncovered desktop scenarios, not a requirement for the requester to own Linux. They need a separately provisioned desktop test environment before claiming coverage. Run on a complete Debian 13 KDE Plasma desktop in **separate X11 and Wayland sessions**, with synthetic documents/media and an isolated profile:

- Launch the installed DEB from the application menu, check tray, themes, scaling, focus, multi-window placement and clean shutdown. Test different monitor scales and reconnects. Xvfb does not cover compositors or GPU drivers.
- Check global hotkey registration, conflicts, key-down/key-up, repeated presses, focus changes and KDE-reserved combinations. The X11 synthetic shortcut does not prove Wayland global shortcut support.
- Check clipboard text and synthetic image interoperability with KDE applications and ownership after windows close. CI checks the X11 clipboard infrastructure and frontend permission denial; it does not prove screenshot image copying or Wayland clipboard behavior.
- Test microMeet/dictation with PipeWire-pulse and PulseAudio, default microphone and monitor source, mute/pause/stop, device removal, permission denial and cancellation. Named device selection currently applies only to Windows. CI virtual silence does not verify physical devices, routing, latency or drivers.
- Check OS keyring availability, locked/unavailable Secret Service behavior and persistence using a disposable synthetic credential. Never disable TLS verification or substitute real keys for tests.
- Check screenshot selection/cancellation and access denial. Current Linux microSnap calls **GNOME Shell Screenshot DBus APIs**; KDE capture compatibility is not implemented or established. XDG portal consent/denial and KDE/Wayland capture require a separately designed backend; CI must not imply these paths exist.
- microRecord recording, region capture, MP4/GIF export and related clipboard routes remain explicitly disabled on non-Windows platforms. Confirm the unavailable state; do not enable them merely to pass CI.
- Check filesystem chooser/permissions, readonly destinations, existing-file replacement, settings isolation and absence of data disclosure between windows under real desktop interaction.

## Verification results

Results for the current revision belong in its Actions logs. Local verification does not establish Linux/macOS, hardware or hosted CI success. Internal audit reports, diagnostic logs and historical checklists are not included in the repository.


## Native interface state matrix

The primary build job and all three clean-install jobs run the real Tauri application through WebKitWebDriver. There is no mock IPC layer, patched application, sandbox bypass, API credential or host-device access. Openbox and xcompmgr provide a synthetic composited X11 desktop. `GDK_DPI_SCALE` changes test font DPI; it does not prove fractional monitor scaling. Xvfb uses a fixed 3600×2400 screen. Python Pillow, Openbox, xcompmgr, scrot, x11-utils and x11-xserver-utils are CI-only Debian packages.

| Surface | Automated display states |
| --- | --- |
| Hub | Overview, shortcuts, five settings sections; every discovered subtab; every accordion collapsed and expanded; light/dark × 1200×650, 1400×790, 1600×1000 CSS viewport sizes |
| Provider dialogs | OpenAI, Claude, compatible provider, empty dialog, long display name/model ID, populated model list, search with no results; both chat and meeting connection tabs |
| Command dialogs | New and edit preset, long Unicode name and multiline instruction, scope control, cancel without changing data |
| Chat | No model, long multiline draft, command menu, selected command/reset; light/dark × 620×380, 720×560, 900×900; native missing-credential error with a synthetic model |
| Meetings | Empty list/view, no search results, model chooser; populated, 450-line transcript, structured/empty/raw summary, transcription/summary processing, failed state, personal note and delete-confirmation cancellation; light/dark |
| Meeting recorder | Synthetic recording, pause and resume through widget controls; light/dark; pixel checks of transparent corners against known desktop color; audio/WAV regressions retained |
| Record editor | Empty editor and preview controls, light/dark; Linux recording stays unavailable |

Scrollable surfaces also capture and audit top/middle/end states, with links in the gallery. Every checkpoint audits required elements, horizontal clipping, loaded images/icons, design tokens and observed page errors. It saves a WebView PNG and a full desktop PNG; near-flat WebView screenshots fail rather than treating an empty rendering as success. The suite uses bounded readiness waits and no assertion retries. Driver, assertion and screenshot failures are blocking. Assertions are not a pixel-diff baseline or a proof that every color/animation looks correct.

`scripts/ci/linux-ui-coverage.json` inventories all nine bundled entrypoints. A Node regression fails if a new Vite entrypoint has no inventory entry. Its declared `automated` status is planned coverage; only executed checks in each run's `coverage.json` establish passes. Uncovered surfaces and data states are explicit, including dictation, native GNOME screenshot selection, unsupported recording overlays, AI success/streaming, attachments and populated media editors/export dialogs. This does **not** claim all possible rendering cases or all Linux desktops are covered.

Download `debian-integration-evidence` or `debian-installed-evidence-font-*` from Actions, extract it, and open `linux-ui/index.html` for the gallery. `linux-ui/coverage.json` contains individual results and limitations; `*-audit.json` explains layout failures, and `linux-driver.log`, `linux-environment.log`, `linux-window-manager.log`, `linux-compositor.log` preserve environment diagnostics. Evidence lasts seven days. The installed matrix still runs after a primary UI failure when the DEB/driver artifact was successfully staged; failed build/packaging cannot be treated as an install/UI pass.

Harness-only local checks (no Linux required): `python -m unittest discover -s tests -p test_linux_ui.py`, `node --test tests/linux-ui.test.js`. Native reproduction requires the Debian dependencies and existing build steps above; set `GDK_DPI_SCALE=1.5` or `2` before the shell harness to reproduce a font-scale job. This is a developer reproduction path, not a request for user-side Linux testing.


## Recheck the two failures from run 48124275164
The manual CI input `failed-only=true` selects Windows and installed Debian scale 2 only. Supply `source-run-id=48124275164` to reuse its unexpired `debian-install-input` artifact. The primary Debian build, Ubuntu, macOS, other scales and security job do not execute in this mode. Default push, pull request and full manual runs retain their complete matrices. Use this mode only for test/harness changes with unchanged packaged runtime; runtime changes require a fresh Debian build.

Dispatch on the corrected revision: rerunning an old run tests its old commit. A focused repair branch can use a `[skip ci]` commit followed by explicit manual dispatch to avoid a full push run. The installed job has job-scoped Actions read access for the existing artifact. Check the resulting job list and commit in Actions.

WebView evidence polls valid near-flat frames for at most 3 seconds, allowing the first native paint to complete; persistent blank frames, invalid PNGs and driver failures still fail. Desktop evidence is attempted independently even when WebView collection fails. Audits and recording journeys are never retried. Pixel harness checks require Pillow (provided by Debian CI dependencies).

## Manual downloadable package builds
Open Actions → **Build packages** → **Run workflow**, choose the revision and `platform`: `all` (default), `windows`, `linux` or `macos`. This is a separate `workflow_dispatch`-only workflow: pushes/PRs do not start packaging. The three jobs are independent; one failed platform does not cancel the others. Re-run only failed jobs if needed. Default manual builds only upload Artifacts. GitHub Release publication requires the explicit all-platform opt-in below; no store publication is performed.

| Platform | Primary file | Package checks |
| --- | --- | --- |
| Windows x64 | `microThings-<version>-windows-x64-portable.zip` | PE x64 headers, required resources/notices, extracted portable startup with bundled WebView2 |
| Debian/Linux amd64 | `microThings-<version>-linux-amd64.deb` | DEB version/architecture/dependencies, apt installation on Debian 13, ldd |
| macOS Intel + Apple Silicon | `microThings-<version>-macos-universal.dmg` | DMG verification, mounted app lipo arm64+x86_64, ad-hoc signature verification |

Each platform uploads its named package plus `SHA256SUMS` to GitHub Artifacts for 14 days. The three manifests must agree on version; packaging does not increment it. Output absence or invalid contents fail the job.

**Windows portable:** extract the entire folder to a writable directory and start `microThings.exe`. No EXE installer or MSI is created. The ZIP includes the existing pinned FFmpeg and licenses, application resources, `portable.flag` and a pinned Microsoft Fixed WebView2 Runtime. It does not depend on installing WebView2 or a VC runtime package. User data is created under `data` beside the executable; API keys remain in Windows Credential Manager and are not portable. The archive is formed before the isolated startup smoke, so smoke data is never shipped. The fixed runtime makes the ZIP larger and does not update automatically: maintain its official source URL, version, SHA-256 and Microsoft signature checks in `scripts/ci/prepare-webview2.ps1`, and rebuild when updating it. Microsoft runtime license/notices included in the distribution are preserved. Normal app/OS hardware limits remain.

**Debian:** the package is built in Debian 13 with its WebKitGTK/GTK development packages. Existing runtime dependencies include WebKitGTK 4.1, PulseAudio libraries/utilities, GLib tools, libxdo and libxkbcommon; Tauri adds the GTK/AppIndicator/system dependencies. Install with `sudo apt install ./microThings-<version>-linux-amd64.deb` so dependencies resolve through Debian repositories. The workflow verifies installation and linked libraries. It does not claim all other Linux distributions or enable unsupported capture/export features.

**macOS:** the DMG contains one Universal app with both Rust targets. Its ICNS is generated from the existing project icon. Without Developer ID and Apple notarization credentials, this workflow uses **ad-hoc signing**, not a notarized distribution; Gatekeeper may require explicit user approval. Package verification does not establish hardware recording/capture support, Gatekeeper acceptance or notarization. No signing secrets are required or stored by the default workflow.

New packaging tests and platform inspections belong to this workflow. The previously successful application/UI jobs are not rerun as part of package setup; full UI journeys are unnecessary for packaging-only changes. Packaging smoke is limited to startup/runtime/resource handling and native package integrity. Packaging tools continue to use pinned actions, lockfiles, verified downloads and explicit staging; no user profile, cached private data, source tree or Git history belongs in the packages.


## Publish a genuine versioned GitHub Release
For the 1.0.0 release, all manifests and root lock metadata identify 1.0.0 and all three native packages are newly built. Existing 0.5.2 packages are not renamed or reused.

Select **Build packages** → `platform=all` and **publish-release=true**. The default is false: ordinary manual platform builds still only upload Artifacts. Publication with a single-platform selection fails input validation; a release requires all three successful platform jobs.

After native gates succeed, the separate **Publish verified release** job downloads this run's artifacts (with the verified macOS reuse exception below), verifies the exact three versioned filenames and per-package SHA-256, then uploads ZIP, DEB, DMG and a combined SHA256SUMS to a draft `v<version>` targeting the exact source commit. It publishes only after all assets are uploaded. An existing public release is never overwritten; a retry may resume a draft for the same target. Only this publisher receives job-scoped contents:write; build jobs retain read-only access. gh is provided by the official Ubuntu hosted runner; no additional local CLI or persistent token is installed.

The macOS DMG remains ad-hoc signed, without Apple notarization. Release automation does not change application capabilities, licenses, privacy rules or OS dependencies. Source publication uses skip-ci and explicit manual dispatch to avoid repeating unrelated UI/application CI. New packages are required when the application version changes.


### Retry failed Windows/Linux jobs without rebuilding successful macOS
When an all-platform release run already has a verified successful macOS DMG, dispatch `platform=all`, `publish-release=true`, `reuse-macos-run=<that run ID>`. Windows and Linux run; macOS is skipped. Publisher uses authenticated GitHub Actions access to require a completed manual main-branch run of this workflow in the same repository, a successful macOS job, an unexpired exactly versioned artifact and ancestor source commit. The source comparison must contain only explicitly allowlisted packaging/test/documentation files; any app, resource, manifest or lockfile difference rejects reuse. Missing provenance or checksum validation blocks publication. Release notes record the original macOS run/source.

The publisher alone has job-scoped Actions read access for this cross-run download. All packages still undergo exact name/version/checksum checks. No arbitrary different-source package or old application version may be reused. Native preparation removes only stale DEB/DMG files from the validated workspace bundle directory before a new build, retaining strict one-result collection and leaving unrelated cache files intact.
