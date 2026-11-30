import { openAsBlob } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'media',
);

export function fixturePath(name: string): string {
  return join(FIXTURES_DIR, name);
}

/** Opens a fixture as a lazily-read Blob, the same way a browser File behaves. */
export async function fixtureBlob(name: string): Promise<Blob> {
  return openAsBlob(fixturePath(name));
}
