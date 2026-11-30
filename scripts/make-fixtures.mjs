#!/usr/bin/env node
/**
 * Regenerates the small media fixtures in tests/fixtures/media from tests/fixtures/source/jfk.flac.
 *
 * Requires ffmpeg (with libx264, libvpx-vp9, libopus, libmp3lame) on PATH. The generated files are
 * committed, so this only needs to run when fixtures change:
 *
 *   node scripts/make-fixtures.mjs
 *
 * Long recordings for benchmarks are generated separately by scripts/make-long-fixture.mjs and
 * are never committed.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'tests', 'fixtures', 'source', 'jfk.flac');
const out = join(root, 'tests', 'fixtures', 'media');
mkdirSync(out, { recursive: true });

if (!existsSync(source)) {
  console.error(`Missing ${source}`);
  process.exit(1);
}

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: 'inherit',
  });
}

const VIDEO = ['-f', 'lavfi', '-t', '11', '-i', 'color=c=0x2b4acb:s=160x90:r=5'];
const H264 = ['-c:v', 'libx264', '-preset', 'veryslow', '-crf', '38', '-pix_fmt', 'yuv420p'];
const AAC = ['-c:a', 'aac', '-b:a', '64k'];
// Strip encoder tags and metadata so regenerated files are byte-stable where possible.
const CLEAN = [
  '-map_metadata',
  '-1',
  '-fflags',
  '+bitexact',
  '-flags:v',
  '+bitexact',
  '-flags:a',
  '+bitexact',
];

const steps = [
  // Video containers with the common AAC audio codec.
  [
    'speech.mp4',
    [...VIDEO, '-i', source, '-shortest', ...H264, ...AAC, ...CLEAN, '-movflags', '+faststart'],
  ],
  ['speech.mov', [...VIDEO, '-i', source, '-shortest', ...H264, ...AAC, ...CLEAN, '-f', 'mov']],
  ['speech.m4v', [...VIDEO, '-i', source, '-shortest', ...H264, ...AAC, ...CLEAN, '-f', 'mp4']],
  ['speech.mkv', [...VIDEO, '-i', source, '-shortest', ...H264, ...AAC, ...CLEAN]],
  [
    'speech.webm',
    [
      ...VIDEO,
      '-i',
      source,
      '-shortest',
      '-c:v',
      'libvpx-vp9',
      '-b:v',
      '20k',
      '-c:a',
      'libopus',
      '-b:a',
      '48k',
      ...CLEAN,
    ],
  ],
  // Audio-only formats.
  ['speech.m4a', ['-i', source, ...AAC, ...CLEAN, '-vn']],
  ['speech.aac', ['-i', source, ...AAC, ...CLEAN, '-f', 'adts']],
  ['speech.mp3', ['-i', source, '-c:a', 'libmp3lame', '-b:a', '64k', ...CLEAN]],
  ['speech.ogg', ['-i', source, '-c:a', 'libopus', '-b:a', '48k', ...CLEAN]],
  ['speech.flac', ['-i', source, '-ac', '1', '-ar', '22050', '-c:a', 'flac', ...CLEAN]],
  ['speech.wav', ['-i', source, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', ...CLEAN]],
  // Speech separated by silence: 5 s silence, speech, 10 s silence, speech (about 37 s).
  [
    'speech-gaps.m4a',
    [
      '-f',
      'lavfi',
      '-t',
      '5',
      '-i',
      'anullsrc=r=44100:cl=stereo',
      '-i',
      source,
      '-f',
      'lavfi',
      '-t',
      '10',
      '-i',
      'anullsrc=r=44100:cl=stereo',
      '-i',
      source,
      '-filter_complex',
      '[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1[a]',
      '-map',
      '[a]',
      ...AAC,
      ...CLEAN,
    ],
  ],
  // A video file without any audio track.
  ['no-audio.mp4', ['-f', 'lavfi', '-t', '2', '-i', 'testsrc=s=160x90:r=5', ...H264, ...CLEAN]],
  // Two audio tracks with language tags: English speech and a Spanish-tagged tone track.
  [
    'multi-track.mkv',
    [
      ...VIDEO,
      '-i',
      source,
      '-f',
      'lavfi',
      '-t',
      '11',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      '-shortest',
      ...H264,
      ...AAC,
      ...CLEAN,
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:0',
      'title=Main',
      '-metadata:s:a:1',
      'language=spa',
      '-metadata:s:a:1',
      'title=Tone',
      '-disposition:a:0',
      'default',
      '-disposition:a:1',
      '0',
    ],
  ],
  // Common Encryption (CENC) protected audio, which cannot be decoded without a key.
  [
    'encrypted.mp4',
    [
      '-i',
      source,
      '-t',
      '3',
      ...AAC,
      ...CLEAN,
      '-encryption_scheme',
      'cenc-aes-ctr',
      '-encryption_key',
      '00112233445566778899aabbccddeeff',
      '-encryption_kid',
      'a0a1a2a3a4a5a6a7a8a9aaabacadaeaf',
    ],
  ],
  // AVI is not supported by the in-browser demuxer; used to test the explanation shown.
  [
    'sample.avi',
    [
      '-f',
      'lavfi',
      '-t',
      '1',
      '-i',
      'testsrc=s=64x36:r=5',
      '-i',
      source,
      '-t',
      '1',
      '-c:v',
      'mjpeg',
      '-c:a',
      'pcm_s16le',
      ...CLEAN,
    ],
  ],
];

for (const [name, args] of steps) {
  ffmpeg([...args, join(out, name)]);
  console.log(`wrote ${name}`);
}

// A truncated MP4: valid header, missing most of the media data.
const mp4 = readFileSync(join(out, 'speech.mp4'));
writeFileSync(join(out, 'truncated.mp4'), mp4.subarray(0, Math.floor(mp4.length * 0.35)));
console.log('wrote truncated.mp4');

// A text file with a video extension.
writeFileSync(join(out, 'not-media.mp4'), 'This is a text file, not a video.\n');
console.log('wrote not-media.mp4');
