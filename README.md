# microThings

Experimental branch. See [architecture and validation](ELECTRON.md) before use.

A modular desktop hub built with Electron, Rust, Vite and vanilla JavaScript: microChat, microRecord, microSnap, microMeet and dictation.

## Development

Install Node.js 22.12+, Rust stable (minimum 1.90) and the target system build toolchain. Linux additionally uses PulseAudio development libraries and DBus; see [CI.md](CI.md) for the exact automated environment.

```sh
npm ci
node node_modules/electron/install.js
npm start
```

Frontend-only build: `npm run build`. Quality checks and platform limitations: [CI.md](CI.md). Security policy and vulnerability reporting: [SECURITY.md](SECURITY.md). Agent workflow and development tooling: [AGENTS.md](AGENTS.md), [SPEC_KIT.md](SPEC_KIT.md).

Windows is the existing full capture/recording implementation. Debian Stable is the primary CI environment; Linux capture/recording and KDE/Wayland have explicit limitations described in CI.md. A successful build does not establish hardware or desktop compatibility.

Version: 1.0.0. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Release publication is disabled for this experiment.
