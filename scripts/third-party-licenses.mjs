#!/usr/bin/env node
/**
 * Finds the third-party packages that end up in the production build (the main bundle and both
 * workers) by building the app and recording every bundled module, and writes
 * THIRD_PARTY_NOTICES.md with their licenses. Run it after changing dependencies:
 *
 *   node scripts/third-party-licenses.mjs            (prints the package list)
 *   node scripts/third-party-licenses.mjs --write    (regenerates THIRD_PARTY_NOTICES.md)
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Packages whose code is inlined in another package's prebuilt file. */
const INLINED = {
  '@huggingface/transformers': ['@huggingface/jinja', '@huggingface/tokenizers'],
};

/** License text for packages published without a license file. */
const MISSING_LICENSE_TEXT = {
  'onnxruntime-web': 'onnxruntime',
  'onnxruntime-common': 'onnxruntime',
};
const ONNXRUNTIME_LICENSE = `MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const packages = new Map();

function packageRoot(moduleId) {
  const path = moduleId.replace(/^\0/, '').split('?')[0];
  const marker = `${sep}node_modules${sep}`;
  const index = path.lastIndexOf(marker);
  if (index < 0) return null;
  let dir = dirname(path);
  while (dir.length > index + marker.length) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name) return dir;
    dir = dirname(dir);
  }
  return null;
}

function recorder(label) {
  return {
    name: 'record-bundled-packages',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const id of Object.keys(output.modules)) {
          const dir = packageRoot(id.replaceAll('/', sep));
          if (!dir) continue;
          if (!packages.has(dir)) packages.set(dir, new Set());
          packages.get(dir).add(label);
        }
      }
    },
  };
}

function describe(dir, bundles) {
  const data = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const licenseFile = readdirSync(dir).find((file) => /^licen[cs]e/i.test(file));
  const repository =
    typeof data.repository === 'string' ? data.repository : (data.repository?.url ?? '');
  return {
    name: data.name,
    version: data.version,
    license: data.license ?? 'see license text',
    homepage:
      data.homepage ??
      repository
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
        .replace(/^git:/, 'https:'),
    usedIn: bundles,
    text: licenseFile
      ? readFileSync(join(dir, licenseFile), 'utf8').trim()
      : MISSING_LICENSE_TEXT[data.name] === 'onnxruntime'
        ? ONNXRUNTIME_LICENSE
        : null,
  };
}

const outDir = mkdtempSync(join(tmpdir(), 'transcriber-licenses-'));
let rows;
try {
  await build({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'error',
    plugins: [recorder('page')],
    worker: { format: 'es', plugins: () => [recorder('workers')] },
    build: { outDir, emptyOutDir: true },
  });
  rows = [...packages].map(([dir, bundles]) => describe(dir, [...bundles].sort().join(', ')));
  for (const [host, inlined] of Object.entries(INLINED)) {
    if (!rows.some((row) => row.name === host)) continue;
    for (const name of inlined) {
      const row = describe(join(root, 'node_modules', ...name.split('/')), `workers (in ${host})`);
      rows.push(row);
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

if (!process.argv.includes('--write')) {
  for (const row of rows) console.log(`${row.name}@${row.version}\t${row.license}\t${row.usedIn}`);
  process.exit(0);
}

const registry = readFileSync(join(root, 'src', 'lib', 'models', 'registry.ts'), 'utf8');
const models = [
  ...registry.matchAll(
    /name: '([^']+)',\s*repo: '([^']+)',\s*revision: '([0-9a-f]+)',[\s\S]*?license: '([^']+)'/g,
  ),
].map(([, name, repo, revision, license]) => ({ name, repo, revision, license }));

const lines = [
  '# Third-party notices',
  '',
  'Transcriber includes the open-source software listed below. This file is generated by',
  '`node scripts/third-party-licenses.mjs --write` from the packages that are actually bundled',
  'into the production build, and contains each package’s license text as published.',
  '',
  '## Software included in the website',
  '',
  '| Package | Version | License | Used in |',
  '| --- | --- | --- | --- |',
  ...rows.map(
    (row) =>
      `| [${row.name}](${row.homepage || `https://www.npmjs.com/package/${row.name}`}) | ${row.version} | ${row.license} | ${row.usedIn} |`,
  ),
  '',
  'Mediabunny is distributed under the Mozilla Public License 2.0. Its unmodified source code is',
  'available at https://github.com/Vanilagy/mediabunny and in the npm package `mediabunny`.',
  '',
  'ONNX Runtime contains third-party components listed in its own notices:',
  'https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt',
  '',
  '## Speech recognition models',
  '',
  'Models are not part of the website or this repository. When you choose one, your browser',
  'downloads it directly from the Hugging Face Hub at the revision listed here. The weights are',
  'OpenAI’s Whisper models (https://github.com/openai/whisper), converted to ONNX by the',
  'onnx-community organization.',
  '',
  '| Model | Repository (pinned revision) | License |',
  '| --- | --- | --- |',
  ...models.map(
    (model) =>
      `| ${model.name} | [${model.repo}](https://huggingface.co/${model.repo}/tree/${model.revision}) \`${model.revision.slice(0, 7)}\` | ${model.license} |`,
  ),
  '',
  '## License texts',
  '',
];
for (const row of rows) {
  lines.push(
    `### ${row.name} ${row.version}`,
    '',
    '```text',
    row.text ?? `License: ${row.license}`,
    '```',
    '',
  );
}
writeFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), `${lines.join('\n').trimEnd()}\n`);
console.log(`Wrote THIRD_PARTY_NOTICES.md (${rows.length} packages, ${models.length} models)`);
