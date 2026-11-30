import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const readJson = (path: string) => JSON.parse(readFileSync(join(process.cwd(), path), 'utf8'));

describe('runtime dependencies', () => {
  it('pins ONNX Runtime Web to the exact build Transformers.js was released with', () => {
    // The self-hosted WebAssembly files must match the JavaScript that loads them.
    const app = readJson('package.json');
    const transformers = readJson('node_modules/@huggingface/transformers/package.json');
    expect(app.dependencies['onnxruntime-web']).toBe(transformers.dependencies['onnxruntime-web']);
    expect(app.dependencies['@huggingface/transformers']).toBe(transformers.version);
  });
});
