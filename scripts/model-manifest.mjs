#!/usr/bin/env node
/**
 * Records the exact file sizes of every supported Whisper model at its pinned revision, so the
 * app can show accurate download sizes without contacting the network first.
 *
 *   node scripts/model-manifest.mjs
 *
 * Writes src/lib/models/manifest.json. Run it whenever a model revision in
 * src/lib/models/registry.ts changes.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Keep in sync with src/lib/models/registry.ts.
const MODELS = {
  'onnx-community/whisper-tiny_timestamped': '517244293732ee2d58139af5814231b7e6830a0d',
  'onnx-community/whisper-base_timestamped': '608c49e61301901684bc36cac8f74b95ff6b5a8e',
  'onnx-community/whisper-small_timestamped': '65caa70f294b46e1c33ff820aae6b16d048ab818',
  'onnx-community/whisper-medium_timestamped': '9fe933aaa6b0244316eb961f36d33dfedf0c0b0c',
  'onnx-community/whisper-large-v3-turbo_timestamped': 'b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a',
};

const KEEP = /^(onnx\/(encoder_model|decoder_model_merged)[^/]*\.onnx(_data)?|[^/]+\.json)$/;

const manifest = {};
for (const [repo, revision] of Object.entries(MODELS)) {
  const url = `https://huggingface.co/api/models/${repo}/revision/${revision}?blobs=true`;
  const response = await fetch(url, { headers: { 'User-Agent': 'transcriber-manifest-script' } });
  if (!response.ok) throw new Error(`${repo}: HTTP ${response.status}`);
  const data = await response.json();
  if (data.sha !== revision) throw new Error(`${repo}: expected ${revision}, got ${data.sha}`);
  const files = {};
  for (const sibling of data.siblings ?? []) {
    if (!KEEP.test(sibling.rfilename)) continue;
    const size = sibling.lfs?.size ?? sibling.size;
    if (typeof size === 'number') files[sibling.rfilename] = size;
  }
  manifest[repo] = { revision, files };
  console.log(`${repo}: ${Object.keys(files).length} files`);
}

const out = join(root, 'src', 'lib', 'models', 'manifest.json');
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${out}`);
