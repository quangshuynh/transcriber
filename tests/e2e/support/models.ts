import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { BrowserContext } from '@playwright/test';

/*
 * End-to-end tests use the real Whisper Tiny model. Its files are downloaded once from the
 * Hugging Face Hub at the revision the app pins, kept in .cache/e2e-models, and served to the
 * browser by intercepting its requests to huggingface.co. The app's real download, caching, and
 * inference code runs unchanged; tests are just fast and work offline after the first run.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CACHE_DIR = join(ROOT, '.cache', 'e2e-models');

type Manifest = Record<string, { revision: string; files: Record<string, number> }>;
const manifest = JSON.parse(
  readFileSync(join(ROOT, 'src', 'lib', 'models', 'manifest.json'), 'utf8'),
) as Manifest;

export const TINY_REPO = 'onnx-community/whisper-tiny_timestamped';
const tiny = manifest[TINY_REPO];
if (!tiny) throw new Error(`${TINY_REPO} is missing from the model manifest`);

/** Files the app loads for Whisper Tiny on the CPU (8-bit quantized encoder and decoder). */
const TINY_CPU_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx',
].flatMap((file) => (`${file}_data` in tiny.files ? [file, `${file}_data`] : [file]));

/** The GPU variant (16-bit encoder, 4-bit decoder), for the opt-in GPU project (E2E_GPU=1). */
const TINY_GPU_FILES = ['onnx/encoder_model_fp16.onnx', 'onnx/decoder_model_merged_q4f16.onnx'];

function cachedPath(repo: string, revision: string, file: string): string {
  return join(CACHE_DIR, repo, revision, ...file.split('/'));
}

/** Downloads any missing model file, checking each against the size in the manifest. */
export async function ensureModelFiles(): Promise<void> {
  const files = process.env.E2E_GPU ? [...TINY_CPU_FILES, ...TINY_GPU_FILES] : TINY_CPU_FILES;
  for (const file of files) {
    const target = cachedPath(TINY_REPO, tiny!.revision, file);
    const expected = tiny!.files[file];
    if (existsSync(target) && (expected === undefined || statSync(target).size === expected)) {
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    const url = `https://huggingface.co/${TINY_REPO}/resolve/${tiny!.revision}/${file}`;
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      throw new Error(`Downloading ${url} failed with HTTP ${response.status}`);
    }
    const partial = `${target}.part`;
    await pipeline(Readable.fromWeb(response.body as never), createWriteStream(partial));
    if (expected !== undefined && statSync(partial).size !== expected) {
      throw new Error(`${file} has an unexpected size; the download may be incomplete`);
    }
    renameSync(partial, target);
    console.log(`Downloaded ${file} for end-to-end tests`);
  }
}

const CONTENT_TYPES: Record<string, string> = {
  json: 'application/json',
  onnx: 'application/octet-stream',
  onnx_data: 'application/octet-stream',
};

/**
 * Serves model files from the local cache and blocks every other request that leaves the test
 * server. Reports the model files served and the blocked URLs, which tests expect to stay empty:
 * the app must not contact any other host.
 */
export async function routeNetwork(
  context: BrowserContext,
): Promise<{ blocked: string[]; served: string[] }> {
  const blocked: string[] = [];
  const served: string[] = [];
  await context.route(
    // blob: and data: URLs stay inside the browser; only network requests are checked.
    (url) =>
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname !== 'localhost' &&
      url.hostname !== '127.0.0.1',
    async (route) => {
      const url = new URL(route.request().url());
      const match =
        url.hostname === 'huggingface.co' && /^\/(.+?)\/resolve\/([^/]+)\/(.+)$/.exec(url.pathname);
      if (match) {
        const path = cachedPath(match[1]!, match[2]!, decodeURIComponent(match[3]!));
        const headers = { 'access-control-allow-origin': '*' };
        if (!existsSync(path)) {
          await route.fulfill({ status: 404, headers, body: 'Not found' });
          return;
        }
        served.push(decodeURIComponent(match[3]!));
        const extension = path.split('.').pop() ?? '';
        await route.fulfill({
          status: 200,
          path,
          headers: {
            ...headers,
            'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
            'content-length': String(statSync(path).size),
          },
        });
        return;
      }
      blocked.push(url.href);
      await route.abort('blockedbyclient');
    },
  );
  return { blocked, served };
}
