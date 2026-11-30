import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The production site is served from https://quangshuynh.github.io/transcriber/,
 * so every asset (scripts, workers, WASM, icons) must resolve below /transcriber/.
 * Override with TRANSCRIBER_BASE for other hosts (for example "/" for a root domain).
 */
const base = process.env.TRANSCRIBER_BASE ?? '/transcriber/';

export default defineConfig({
  base,
  plugins: [react()],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  worker: {
    format: 'es',
  },
});
