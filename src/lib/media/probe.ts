import {
  ADTS,
  ALL_FORMATS,
  BlobSource,
  EncodedPacketSink,
  FLAC,
  Input,
  MATROSKA,
  MP3,
  MP4,
  MPEG_TS,
  OGG,
  QTFF,
  WAVE,
  WEBM,
  type InputAudioTrack,
  type InputFormat,
} from 'mediabunny';
import { CONTAINER_LABELS } from './formats';
import { SNIFFED_FORMAT_NAMES, sniffUnsupportedFormat } from './sniff';
import type { AudioTrackInfo, ContainerId, MediaInfo, ProbeResult } from './types';

/** Thrown from the decryption-key callback so encrypted media can be reported clearly. */
export class EncryptedMediaError extends Error {
  constructor() {
    super('The media is encrypted.');
    this.name = 'EncryptedMediaError';
  }
}

export function containerIdFor(format: InputFormat): ContainerId {
  // WebM is a subset of Matroska, so it must be checked first.
  if (format === WEBM) return 'webm';
  if (format === MATROSKA) return 'matroska';
  if (format === MP4) return 'mp4';
  if (format === QTFF) return 'mov';
  if (format === MP3) return 'mp3';
  if (format === WAVE) return 'wav';
  if (format === OGG) return 'ogg';
  if (format === ADTS) return 'adts';
  if (format === FLAC) return 'flac';
  if (format === MPEG_TS) return 'mpegts';
  return 'other';
}

/** Creates a demuxer input for a file. Reads happen lazily, in bounded slices of the file. */
export function openInput(blob: Blob, onKeyRequested?: () => void): Input {
  return new Input({
    source: new BlobSource(blob, { maxCacheSize: 16 * 1024 * 1024 }),
    formats: ALL_FORMATS,
    formatOptions: {
      isobmff: {
        resolveKeyId: () => {
          onKeyRequested?.();
          throw new EncryptedMediaError();
        },
      },
    },
  });
}

async function describeAudioTrack(track: InputAudioTrack, number: number): Promise<AudioTrackInfo> {
  const [codec, internal, channels, sampleRate, language, name, disposition] = await Promise.all([
    track.getCodec(),
    track.getInternalCodecId(),
    track.getNumberOfChannels(),
    track.getSampleRate(),
    track.getLanguageCode(),
    track.getName(),
    track.getDisposition(),
  ]);
  let decodable: boolean;
  try {
    decodable = codec !== null && (await track.canDecode());
  } catch {
    decodable = false;
  }
  let durationSec: number | null;
  try {
    const value = await track.input.getDurationFromMetadata([track]);
    durationSec = value !== null && Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    durationSec = null;
  }
  return {
    id: track.id,
    number,
    codec,
    internalCodec:
      typeof internal === 'string' || typeof internal === 'number' ? String(internal) : null,
    channels,
    sampleRate,
    language: language && language !== 'und' ? language : null,
    name: name && name.trim() ? name.trim() : null,
    isDefault: disposition.default,
    decodable,
    durationSec,
  };
}

/**
 * Inspects a media file without decoding it: container, tracks, codecs, duration, and whether
 * this browser can decode the audio. Only small parts of the file are read.
 */
export async function probeMedia(blob: Blob): Promise<ProbeResult> {
  if (blob.size === 0) {
    return {
      ok: false,
      problem: {
        code: 'empty',
        severity: 'error',
        message: 'This file is empty.',
        hint: 'Select the original recording again; the copy may not have finished saving.',
      },
    };
  }

  let keyRequested = false;
  const input = openInput(blob, () => {
    keyRequested = true;
  });

  try {
    if (!(await input.canRead())) {
      const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
      const sniffed = sniffUnsupportedFormat(header);
      if (sniffed) {
        const name = SNIFFED_FORMAT_NAMES[sniffed];
        return {
          ok: false,
          detectedFormat: name,
          problem: {
            code: 'unsupported-container',
            severity: 'error',
            message: `${name} files can't be opened in the browser.`,
            hint: 'Convert the file to MP4 or M4A first, for example with HandBrake, VLC, or ffmpeg ("ffmpeg -i input -vn -c:a aac output.m4a").',
          },
        };
      }
      return {
        ok: false,
        problem: {
          code: 'unrecognized',
          severity: 'error',
          message: "This doesn't look like a video or audio file Transcriber can read.",
          hint: 'Supported files are MP4, MOV, M4V, MKV, WebM, MP3, M4A, AAC, WAV, FLAC, and Ogg.',
        },
      };
    }

    const format = await input.getFormat();
    const container = containerIdFor(format);
    const tracks = await input.getTracks();
    const audioInputTracks = tracks.filter((track): track is InputAudioTrack =>
      track.isAudioTrack(),
    );
    const videoTrack = tracks.find((track) => track.isVideoTrack()) ?? null;

    const audioTracks: AudioTrackInfo[] = [];
    for (const [index, track] of audioInputTracks.entries()) {
      audioTracks.push(await describeAudioTrack(track, index + 1));
    }

    const primary = await input.getPrimaryAudioTrack();
    const defaultAudioTrackId = primary?.id ?? audioTracks[0]?.id ?? null;

    let durationSec = await input.getDurationFromMetadata().catch(() => null);
    if (durationSec === null || !Number.isFinite(durationSec) || durationSec <= 0) {
      durationSec = await input.computeDuration().catch(() => null);
    }
    if (durationSec !== null && (!Number.isFinite(durationSec) || durationSec <= 0)) {
      durationSec = null;
    }

    // Reading the first packet triggers the decryption-key callback for protected files.
    let encrypted = audioTracks.some((track) => track.internalCodec === 'enca');
    let truncatedAtSec: number | null = null;
    if (primary) {
      try {
        await new EncodedPacketSink(primary).getFirstPacket();
      } catch (error) {
        if (!(error instanceof EncryptedMediaError)) throw error;
      }
      encrypted ||= keyRequested;

      // For MP4/MOV the sample tables make this cheap: compare the declared length with the
      // timing of the packets that are actually present.
      if (!encrypted && (container === 'mp4' || container === 'mov') && durationSec !== null) {
        const packetEnd = await primary.computeDuration().catch(() => null);
        if (packetEnd !== null && packetEnd < durationSec - Math.max(1, durationSec * 0.02)) {
          truncatedAtSec = packetEnd > 0 ? packetEnd : 0;
        }
      }
    }

    const info: MediaInfo = {
      container,
      containerName: CONTAINER_LABELS[container],
      mimeType: await input.getMimeType().catch(() => null),
      durationSec,
      hasVideo: videoTrack !== null,
      videoCodec: videoTrack ? await videoTrack.getCodec() : null,
      audioTracks,
      defaultAudioTrackId,
      encrypted,
      truncatedAtSec,
    };
    return { ok: true, info };
  } catch (error) {
    if (error instanceof EncryptedMediaError) {
      return {
        ok: false,
        problem: {
          code: 'encrypted',
          severity: 'error',
          message: 'This file is encrypted (DRM protected), so its audio cannot be read.',
          hint: 'Use an unprotected copy of the recording.',
        },
      };
    }
    return {
      ok: false,
      problem: {
        code: 'corrupted',
        severity: 'error',
        message: "This file couldn't be read. It may be damaged or incomplete.",
        hint: 'If the file plays in a media player, try re-saving or converting it to MP4 or M4A.',
      },
    };
  } finally {
    input.dispose();
  }
}
