import type { FileIdentity } from './db';

const SAMPLE_BYTES = 1024 * 1024;

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A cheap content fingerprint: SHA-256 over the file size and its first and last megabyte.
 * Reading two megabytes is instant even for multi-gigabyte files, and together with the name,
 * size, and modification time it reliably tells whether a reselected file is the original.
 */
export async function fingerprintFile(file: Blob): Promise<string> {
  const head = await file.slice(0, SAMPLE_BYTES).arrayBuffer();
  const tailStart = Math.max(SAMPLE_BYTES, file.size - SAMPLE_BYTES);
  const tail = await file.slice(tailStart).arrayBuffer();
  const size = new TextEncoder().encode(String(file.size));
  const data = new Uint8Array(size.byteLength + head.byteLength + tail.byteLength);
  data.set(size, 0);
  data.set(new Uint8Array(head), size.byteLength);
  data.set(new Uint8Array(tail), size.byteLength + head.byteLength);
  return toHex(await crypto.subtle.digest('SHA-256', data));
}

export async function identifyFile(file: File): Promise<FileIdentity> {
  return {
    name: file.name,
    size: file.size,
    lastModified: file.lastModified,
    type: file.type,
    fingerprint: await fingerprintFile(file),
  };
}

export type IdentityMismatch = 'size' | 'content' | null;

/**
 * Checks that a reselected file is the one a job was started with. The name may differ (files
 * get renamed or copied), but size and content must match.
 */
export async function compareIdentity(stored: FileIdentity, file: File): Promise<IdentityMismatch> {
  if (stored.size !== file.size) return 'size';
  if (stored.fingerprint === null) return null;
  return (await fingerprintFile(file)) === stored.fingerprint ? null : 'content';
}
