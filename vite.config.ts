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

/**
 * Content Security Policy for the production page. Scripts and workers may only come from the
 * site itself (WebAssembly compilation is allowed for the speech runtime), and media and images
 * may only be local. The page may contact the site, the Hugging Face Hub for model files, and,
 * for URL imports, any secure (https) host the user asks to import from, plus this device over
 * plain http (a local media server). Imports never send credentials, and the app refuses
 * local-network addresses unless the user allows them. Development keeps Vite's own inline
 * scripts working, so the policy is added to the built page only.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  // React sets element styles (for example progress widths) as attributes.
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

function contentSecurityPolicy(): Plugin {
  return {
    name: 'content-security-policy',
    apply: 'build',
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY },
          injectTo: 'head-prepend',
        },
      ];
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), thirdPartyNotices(), contentSecurityPolicy()],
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
