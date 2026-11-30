#!/usr/bin/env node
/**
 * Generates long test recordings for benchmarks and long-video checks. They are written to
 * .cache/long/ (ignored by git) because they can be gigabytes in size.
 *
 *   node scripts/make-long-fixture.mjs --minutes 60
 *   node scripts/make-long-fixture.mjs --minutes 240 --format wav
 *
 * Content: the public-domain JFK clip (11 s of speech) followed by 4 s of silence, repeated for
 * the requested length. Every 15 s cycle therefore starts with the same known sentence, which
 * makes chunk continuity and timestamp accuracy easy to check at any point in the recording.
 *
 * Formats:
 *   mp4 (default)  H.264 video (64x36, 1 fps) + AAC audio, a realistic small video file
 *   m4a            AAC audio only
 *   wav            48 kHz stereo 16-bit PCM, about 690 MB per hour (exercises large files)
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const minutes = Number(option('minutes', '30'));
const format = option('format', 'mp4');
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes must be positive');
if (!['mp4', 'm4a', 'wav'].includes(format)) throw new Error('--format must be mp4, m4a or wav');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'tests', 'fixtures', 'source', 'jfk.flac');
const outDir = join(root, '.cache', 'long');
mkdirSync(outDir, { recursive: true });
const seconds = Math.round(minutes * 60);
const output = join(outDir, `speech-${minutes}m.${format}`);

const cycle = join(outDir, 'cycle.wav');
execFileSync(
  'ffmpeg',
  [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    source,
    '-f',
    'lavfi',
    '-t',
    '4',
    '-i',
    'anullsrc=r=44100:cl=stereo',
    '-filter_complex',
    '[0:a][1:a]concat=n=2:v=0:a=1[a]',
    '-map',
    '[a]',
    '-ar',
    '44100',
    '-ac',
    '2',
    cycle,
  ],
  { stdio: 'inherit' },
);

const audioInput = ['-stream_loop', '-1', '-i', cycle];
const common = ['-hide_banner', '-loglevel', 'error', '-y'];
let ffmpegArgs;
if (format === 'mp4') {
  ffmpegArgs = [
    ...common,
    '-f',
    'lavfi',
    '-i',
    'color=c=0x171721:s=64x36:r=1',
    ...audioInput,
    '-t',
    String(seconds),
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '40',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-movflags',
    '+faststart',
    output,
  ];
} else if (format === 'm4a') {
  ffmpegArgs = [
    ...common,
    ...audioInput,
    '-t',
    String(seconds),
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    output,
  ];
} else {
  ffmpegArgs = [
    ...common,
    ...audioInput,
    '-t',
    String(seconds),
    '-ar',
    '48000',
    '-c:a',
    'pcm_s16le',
    output,
  ];
}
execFileSync('ffmpeg', ffmpegArgs, { stdio: 'inherit' });
const size = statSync(output).size;
console.log(`wrote ${output} (${(size / 1e6).toFixed(1)} MB, ${minutes} min)`);
