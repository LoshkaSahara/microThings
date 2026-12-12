# microThings

A modular desktop hub built with Tauri 2, Rust, Vite and vanilla JavaScript: microChat, microRecord, microSnap, microMeet and dictation.

## Development

Install Node.js 22, Rust stable (minimum 1.90) and the [Tauri system prerequisites](https://v2.tauri.app/start/prerequisites/). Linux additionally uses PulseAudio development libraries and DBus; see [CI.md](CI.md) for the exact automated environment.

```sh
npm ci
npm run tauri -- dev
```

Frontend-only: `npm run dev`. Quality checks and platform limitations: [CI.md](CI.md). Security policy and vulnerability reporting: [SECURITY.md](SECURITY.md). Agent workflow and development tooling: [AGENTS.md](AGENTS.md), [SPEC_KIT.md](SPEC_KIT.md).

Windows is the existing full capture/recording implementation. Debian Stable is the primary CI environment; Linux capture/recording and KDE/Wayland have explicit limitations described in CI.md. A successful build does not establish hardware or desktop compatibility.

Version: 1.0.0. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Manual package builds can publish verified GitHub Releases when explicitly selected.
