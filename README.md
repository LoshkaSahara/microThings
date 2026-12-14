# microThings

Electron is the default desktop runtime on `main`. See [architecture and validation](ELECTRON.md).

A modular desktop hub built with Electron, Rust, Vite and vanilla JavaScript: microChat, microRecord, microSnap, microMeet and dictation.

## Development

Install Node.js 22.12+, Rust stable (minimum 1.90) and the target system build toolchain. Linux additionally uses PulseAudio development libraries and DBus; see [CI.md](CI.md) for the exact automated environment.

```sh
npm ci
node node_modules/electron/install.js
npm start
```

### Applying source updates in VS Code

Open the folder containing `package.json` and `electron/`. Quit the running app, then merge trusted source folders into this root, preserving relative paths. Keep your local `.git`, `.vscode`, `node_modules`, `test-results` and `src-tauri/target` directories. Review changed files in Source Control, including any deletions listed separately by the author.

Run `npm start` in the integrated terminal after each update. It rebuilds the interface and the Rust helper before launching Electron. The helper still lives in `src-tauri/`. If npm dependencies changed, repeat the installation steps above first.

Frontend-only build: `npm run build`. Quality checks and platform limitations: [CI.md](CI.md). Security policy and vulnerability reporting: [SECURITY.md](SECURITY.md). Agent workflow and development tooling: [AGENTS.md](AGENTS.md), [SPEC_KIT.md](SPEC_KIT.md).

Windows is the existing full capture/recording implementation. Debian Stable is the primary CI environment; Linux capture/recording and KDE/Wayland have explicit limitations described in CI.md. A successful build does not establish hardware or desktop compatibility.

Version: 1.0.0. See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Release publication remains disabled.
