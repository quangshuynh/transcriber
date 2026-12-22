/**
 * A local media server for the URL import tests: deterministic, offline, and able to misbehave
 * the way real servers do. Fixtures come from tests/fixtures/media; nothing is fetched from the
 * internet.
 *
 * Routes (NAME is a fixture file name, for example speech.mp4):
 *   /media/NAME            the file, with CORS, Range requests, and Last-Modified
 *   /no-length/NAME        streamed without a Content-Length (chunked)
 *   /octet/NAME            sent as application/octet-stream
 *   /wrong-type/NAME       sent as text/plain (the bytes are what count)
 *   /disposition/NAME      with a Content-Disposition file name
 *   /redirect/NAME         a 302 redirect to /media/NAME
 *   /no-cors/NAME          without CORS headers (the browser blocks the response)
 *   /slow/NAME?kbps=64     sent slowly, for progress and cancelling (add &cors=0 to leave the
 *                          CORS headers out)
 *   /flaky/NAME?...        the first request breaks off half-way; later ones answer Range
 *                          (tracked per path and query, so a unique query starts afresh)
 *   /signed/NAME?...       a signed-looking link that works
 *   /expired/NAME?...      a signed-looking link that answers 403
 *   /status/CODE           answers with that status
 *   /page.html             an HTML page
 *   /generated/long.wav?seconds=N   a WAV of N seconds (a quiet tone), generated as it is sent
 *                          (add &mbps=M to send it at about M megabytes per second, and
 *                          &cors=0 to leave the CORS headers out)
 *   /__requests            the requests received so far, as JSON
 *   /__reset               forgets the requests and the state of /flaky
 *
 * Usage: node tests/e2e/support/media-server.mjs [port]   (default 4321, or MEDIA_SERVER_PORT)
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MEDIA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'media');
const PORT = Number(process.argv[2] ?? process.env.MEDIA_SERVER_PORT ?? 4321);
const LAST_MODIFIED = new Date(Date.UTC(2026, 0, 2, 3, 4, 5)).toUTCString();

const TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  avi: 'video/x-msvideo',
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers':
    'content-length, content-range, content-disposition, content-type, last-modified, accept-ranges',
};

/** @type {{ method: string, path: string, range: string | null }[]} */
let requests = [];
/** Paths (with their query) of /flaky that already broke off once. */
let flakyServed = new Set();

function fixtureFile(name) {
  const safe = basename(decodeURIComponent(name));
  const path = join(MEDIA_DIR, safe);
  return existsSync(path) && statSync(path).isFile() ? { path, name: safe } : null;
}

function typeOf(name) {
  return TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

/** Parses "bytes=N-" or "bytes=N-M" against a size; null when absent or unsatisfiable. */
function parseRange(header, size) {
  const match = header ? /^bytes=(\d+)-(\d*)$/.exec(header) : null;
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || end < start) return { unsatisfiable: true };
  return { start, end };
}

/**
 * Sends a fixture, honouring Range. Options: headers (extra or replacing), length (false to
 * stream without Content-Length), cors (false to leave CORS out), breakAfter (bytes, then the
 * connection is destroyed), bytesPerSecond (throttling).
 */
function sendFile(req, res, file, options = {}) {
  const size = statSync(file.path).size;
  const range = parseRange(req.headers.range ?? null, size);
  const headers = {
    ...(options.cors === false ? {} : CORS),
    'content-type': typeOf(file.name),
    'accept-ranges': 'bytes',
    'last-modified': LAST_MODIFIED,
    'cache-control': 'no-store',
    ...options.headers,
  };
  if (range?.unsatisfiable) {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` });
    res.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  if (options.length !== false) headers['content-length'] = String(end - start + 1);
  if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(file.path, {
    start,
    end,
    highWaterMark: options.bytesPerSecond ? 4096 : 64 * 1024,
  });
  let sent = 0;
  stream.on('data', (chunk) => {
    if (options.breakAfter !== undefined && sent + chunk.length > options.breakAfter) {
      res.write(chunk.subarray(0, Math.max(0, options.breakAfter - sent)));
      stream.destroy();
      // Breaks the connection without ending the response, like a dropped network.
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    sent += chunk.length;
    const more = res.write(chunk);
    if (options.bytesPerSecond) {
      stream.pause();
      setTimeout(() => stream.resume(), (chunk.length / options.bytesPerSecond) * 1000);
    } else if (!more) {
      stream.pause();
      res.once('drain', () => stream.resume());
    }
  });
  stream.on('end', () => res.end());
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
}

/** A 16 kHz mono 16-bit WAV of `seconds`, generated while it is sent: memory use stays flat. */
function sendGeneratedWav(req, res, seconds, bytesPerSecond = null, cors = true) {
  const rate = 16000;
  const dataBytes = Math.round(seconds * rate) * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  res.writeHead(200, {
    ...(cors ? CORS : {}),
    'content-type': 'audio/wav',
    'content-length': String(44 + dataBytes),
    'cache-control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.write(header);
  // One second of a quiet 220 Hz tone, repeated.
  const second = Buffer.alloc(rate * 2);
  for (let index = 0; index < rate; index++) {
    second.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * index) / rate) * 800), index * 2);
  }
  let left = dataBytes;
  const started = Date.now();
  let sent = 0;
  let closed = false;
  res.on('close', () => {
    closed = true;
  });
  const pump = () => {
    while (left > 0 && !closed) {
      // At a set speed, wait until the time for the next second of audio has come.
      if (bytesPerSecond !== null) {
        const due = started + (sent / bytesPerSecond) * 1000;
        if (Date.now() < due) {
          setTimeout(pump, Math.min(50, due - Date.now()));
          return;
        }
      }
      const chunk = left >= second.length ? second : second.subarray(0, left);
      left -= chunk.length;
      sent += chunk.length;
      if (!res.write(chunk)) {
        res.once('drain', pump);
        return;
      }
    }
    if (!closed) res.end();
  };
  pump();
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const [, route = '', ...rest] = url.pathname.split('/');
  const name = rest.join('/');
  const cors = url.searchParams.get('cors') !== '0';
  if (route !== '__requests' && route !== '__reset') {
    requests.push({
      method: req.method ?? 'GET',
      path: `${url.pathname}${url.search}`,
      range: req.headers.range ?? null,
    });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...CORS,
      'access-control-allow-methods': 'GET, HEAD',
      'access-control-allow-headers': 'range',
      'access-control-max-age': '600',
    });
    res.end();
    return;
  }

  const notFound = () => {
    res.writeHead(404, { ...CORS, 'content-type': 'text/plain' });
    res.end('Not found');
  };

  switch (route) {
    case '__requests':
      res.writeHead(200, { ...CORS, 'content-type': 'application/json' });
      res.end(JSON.stringify(requests));
      return;
    case '__reset':
      requests = [];
      flakyServed = new Set();
      res.writeHead(204, CORS);
      res.end();
      return;
    case 'status': {
      // /status/404 or /status/404/name.mp3: the leading number is the status.
      const code = Number.parseInt(name, 10) || 500;
      res.writeHead(code, { ...CORS, 'content-type': 'text/plain' });
      res.end(`Status ${code}`);
      return;
    }
    case 'page.html':
      res.writeHead(200, { ...CORS, 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Not media</title></head><body>Hello</body></html>',
      );
      return;
    case 'generated': {
      const seconds = Math.min(
        6 * 3600,
        Math.max(1, Number(url.searchParams.get('seconds')) || 60),
      );
      const mbps = Number(url.searchParams.get('mbps'));
      sendGeneratedWav(req, res, seconds, mbps > 0 ? mbps * 1e6 : null, cors);
      return;
    }
    case 'redirect': {
      res.writeHead(302, { ...CORS, location: `/media/${name}` });
      res.end();
      return;
    }
    default:
      break;
  }

  const file = fixtureFile(name);
  if (!file) {
    notFound();
    return;
  }
  switch (route) {
    case 'media':
    case 'signed':
      sendFile(req, res, file);
      return;
    case 'expired':
      res.writeHead(403, { ...CORS, 'content-type': 'application/xml' });
      res.end('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>');
      return;
    case 'no-length':
      sendFile(req, res, file, { length: false, headers: { 'accept-ranges': 'none' } });
      return;
    case 'octet':
      sendFile(req, res, file, { headers: { 'content-type': 'application/octet-stream' } });
      return;
    case 'wrong-type':
      sendFile(req, res, file, { headers: { 'content-type': 'text/plain' } });
      return;
    case 'disposition':
      sendFile(req, res, file, {
        headers: {
          'content-disposition': `attachment; filename="download.bin"; filename*=UTF-8''Interview%20%E2%80%94%20${encodeURIComponent(file.name)}`,
        },
      });
      return;
    case 'no-cors':
      sendFile(req, res, file, { cors: false });
      return;
    case 'slow': {
      const kbps = Math.max(1, Number(url.searchParams.get('kbps')) || 64);
      sendFile(req, res, file, { bytesPerSecond: kbps * 1024, cors });
      return;
    }
    case 'flaky': {
      const key = `${url.pathname}${url.search}`;
      if (!flakyServed.has(key) && !req.headers.range) {
        flakyServed.add(key);
        sendFile(req, res, file, { breakAfter: Math.floor(statSync(file.path).size / 2) });
        return;
      }
      sendFile(req, res, file);
      return;
    }
    default:
      notFound();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Media test server on http://127.0.0.1:${PORT}`);
});
