import { AudioSampleSink, type AudioSample, type Input, type InputAudioTrack } from 'mediabunny';
import { downmixToMono } from './downmix';
import { TimelineAligner, type AlignedPiece, type Discontinuity } from './timeline';

export interface DecodeStreamOptions {
  /** Media time to start from. Decoding begins at the packet containing this time. */
  startSec: number;
  /** Optional media time to stop at (exclusive). */
  endSec?: number;
}

/**
 * Pulls decoded audio from one track, one codec frame at a time, and turns it into a gap-free
 * mono stream aligned to media time. Only the audio track is read and decoded; video packets
 * are never touched. Memory use is a few kilobytes of scratch space regardless of file length.
 */
export class AudioDecodeStream {
  private readonly aligner: TimelineAligner;
  private iterator: AsyncGenerator<AudioSample, void, unknown> | null;
  private planes: Float32Array[] = [];
  private mono = new Float32Array(0);
  private finished = false;
  readonly endSec: number | undefined;
  readonly track: InputAudioTrack;

  private constructor(track: InputAudioTrack, options: DecodeStreamOptions) {
    this.track = track;
    this.aligner = new TimelineAligner({ startSec: options.startSec });
    this.endSec = options.endSec;
    const sink = new AudioSampleSink(track);
    this.iterator = sink.samples(options.startSec, options.endSec);
  }

  static async open(
    input: Input,
    trackId: number,
    options: DecodeStreamOptions,
  ): Promise<AudioDecodeStream> {
    const tracks = await input.getAudioTracks();
    const track = tracks.find((candidate) => candidate.id === trackId);
    if (!track) throw new Error(`Audio track ${trackId} was not found in the file.`);
    return new AudioDecodeStream(track, options);
  }

  /** Media time just after the last sample returned so far. */
  get positionSec(): number {
    return this.aligner.positionSec;
  }

  get sampleRate(): number {
    return this.aligner.sampleRate;
  }

  get discontinuities(): readonly Discontinuity[] {
    return this.aligner.discontinuities;
  }

  get done(): boolean {
    return this.finished;
  }

  /**
   * Decodes the next codec frame. Returns aligned pieces, an empty array when a frame produced no
   * new audio (for example pre-roll before the start time), or null at the end of the track.
   * Audio pieces are views into a reused buffer and must be consumed before the next call.
   */
  async next(): Promise<AlignedPiece[] | null> {
    if (this.finished || !this.iterator) return null;
    const result = await this.iterator.next();
    if (result.done) {
      this.finished = true;
      this.iterator = null;
      return null;
    }
    const sample = result.value;
    try {
      const frames = sample.numberOfFrames;
      const channels = sample.numberOfChannels;
      this.ensureScratch(channels, frames);
      for (let c = 0; c < channels; c++) {
        const plane = (this.planes[c] as Float32Array).subarray(0, frames);
        sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
      }
      const mono = downmixToMono(this.planes.slice(0, channels), frames, this.mono);
      return this.aligner.push(sample.timestamp, mono, sample.sampleRate);
    } finally {
      sample.close();
    }
  }

  close(): void {
    this.finished = true;
    const iterator = this.iterator;
    this.iterator = null;
    // Ends the generator so the sink releases its decoder.
    void iterator?.return(undefined).catch(() => undefined);
  }

  private ensureScratch(channels: number, frames: number): void {
    if (this.mono.length < frames) this.mono = new Float32Array(frames);
    for (let c = 0; c < channels; c++) {
      const existing = this.planes[c];
      if (!existing || existing.length < frames) this.planes[c] = new Float32Array(frames);
    }
  }
}
