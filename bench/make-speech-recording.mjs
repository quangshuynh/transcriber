#!/usr/bin/env node
/**
 * Generates a long, varied English speech recording for real-model benchmarks, entirely offline:
 * seeded random sentences are spoken by Windows' built-in text-to-speech (System.Speech) and
 * encoded by ffmpeg. Unlike the repeated JFK clip, the speech never repeats, so Whisper decodes
 * it the way it decodes ordinary speech (repetition triggers extra decoding attempts).
 *
 *   node bench/make-speech-recording.mjs --minutes 60
 *
 * Writes .cache/long/tts-<minutes>m.mp4 (AAC audio with a tiny video track) and the spoken text
 * next to it. Windows only (System.Speech); requires ffmpeg on the PATH.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const minutesIndex = args.indexOf('--minutes');
const minutes = Number(minutesIndex >= 0 ? args[minutesIndex + 1] : 60);
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes must be positive');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, '.cache', 'long');
mkdirSync(outDir, { recursive: true });

// Deterministic generator (mulberry32) so every run produces the same recording.
let seed = 20261130;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const subjects = [
  'The river guide',
  'Our neighbor',
  'A young engineer',
  'The museum curator',
  'My grandmother',
  'The night nurse',
  'A visiting scientist',
  'The orchestra',
  'The city council',
  'Every farmer',
  'The new teacher',
  'A quiet student',
  'The ship captain',
  'Most travelers',
  'The baker',
  'A local reporter',
  'The research team',
  'The mountain village',
  'Our coach',
  'The librarian',
];
const verbs = [
  'carefully explained',
  'quickly repaired',
  'proudly described',
  'slowly measured',
  'happily shared',
  'patiently studied',
  'loudly questioned',
  'gently returned',
  'finally found',
  'nervously checked',
  'eagerly planned',
  'thoroughly cleaned',
  'briefly mentioned',
  'rebuilt',
];
const objects = [
  'the broken lantern',
  'an old map of the harbor',
  'the spring schedule',
  'a box of letters',
  'the solar panels',
  'three wooden chairs',
  'the weather report',
  'a forgotten recipe',
  'the bridge design',
  'a stack of photographs',
  'the garden fence',
  'the budget proposal',
  'a set of brass keys',
  'the volunteer list',
  'an unusual seashell',
  'the radio antenna',
];
const endings = [
  'before the storm arrived',
  'during the long winter',
  'after the evening meeting',
  'while the children watched',
  'near the train station',
  'for the first time in years',
  'without asking for help',
  'at the edge of the forest',
  'on a bright Tuesday morning',
  'despite the heavy traffic',
  'with surprising patience',
  'as the sun went down',
];
const transitions = [
  'Later that week,',
  'Meanwhile,',
  'In the end,',
  'Surprisingly,',
  'At first,',
  'Afterwards,',
  'By the afternoon,',
  'Not long after,',
  'For a while,',
  'Eventually,',
];

// About 150 spoken words per minute; generate a little more than needed.
const sentences = [];
let wordCount = 0;
while (wordCount < minutes * 160) {
  const subject = pick(subjects);
  const opening =
    random() < 0.3
      ? `${pick(transitions)} ${subject.charAt(0).toLowerCase()}${subject.slice(1)}`
      : subject;
  const sentence = `${opening} ${pick(verbs)} ${pick(objects)} ${pick(endings)}.`;
  sentences.push(sentence);
  wordCount += sentence.split(/\s+/).length;
}
const text = sentences.join(' ');
const base = join(outDir, `tts-${minutes}m`);
writeFileSync(`${base}.txt`, `${text}\n`);

const wav = `${base}.wav`;
const script = `
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SelectVoice('Microsoft David Desktop')
$synth.Rate = 0
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$synth.SetOutputToWaveFile('${wav.replace(/'/g, "''")}', $format)
$synth.Speak([System.IO.File]::ReadAllText('${`${base}.txt`.replace(/'/g, "''")}'))
$synth.Dispose()
`;
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
  stdio: 'inherit',
});

// Trim to the requested length and encode as a small MP4 (AAC), like a typical video file.
const output = `${base}.mp4`;
execFileSync(
  'ffmpeg',
  [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    wav,
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=64x36:r=1',
    '-t',
    String(minutes * 60),
    '-map',
    '1:v',
    '-map',
    '0:a',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'stillimage',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-shortest',
    output,
  ],
  { stdio: 'inherit' },
);
rmSync(wav);
console.log(
  `wrote ${output} (${(statSync(output).size / 1024 / 1024).toFixed(1)} MB, ${minutes} min)`,
);
