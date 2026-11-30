import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * The production site is served from https://quangshuynh.github.io/transcriber/,
 * so every asset (scripts, workers, WASM, icons) must resolve below /transcriber/.
 * Override with TRANSCRIBER_BASE for other hosts (for example "/" for a root domain).
 */
const base = process.env.TRANSCRIBER_BASE ?? '/transcriber/';

/**
 * Ships the third-party notices with the site itself (as plain text, which browsers display), so
 * the license texts travel with every copy of the bundled code.
 */
function thirdPartyNotices(): Plugin {
  return {
    name: 'third-party-notices',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'third-party-notices.txt',
        source: readFileSync(new URL('./THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8'),
      });
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), thirdPartyNotices()],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    // Both are only imported by the workers, so the dev server would otherwise discover them
    // on first use and force a full page reload, losing the files in the queue.
    include: ['mediabunny', '@huggingface/transformers'],
  },
});
