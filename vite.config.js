import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset URLs are required for bundled Electron windows (including chat.html).
  base: './',
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        main: 'index.html',
        chat: 'chat.html',
        microcapture: 'microcapture.html',
        captureOverlay: 'capture-overlay.html',
        captureControls: 'capture-controls.html',
        microSnap: 'micro-snap.html',
        microMeet: 'micromeet.html',
        microMeetRecorder: 'micromeet-recorder.html',
        dictate: 'dictate.html',
      },
    },
  },
});
