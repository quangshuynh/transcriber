/**
 * Averages planar channels into one mono channel. Whisper only uses a single channel, and an
 * equal-weight average keeps speech that is panned to one side.
 *
 * Writes into `out` when it is large enough (to avoid allocations in the decode loop) and
 * returns a view of exactly `frames` samples.
 */
export function downmixToMono(
  planes: readonly Float32Array[],
  frames: number,
  out?: Float32Array,
): Float32Array {
  const target = out && out.length >= frames ? out.subarray(0, frames) : new Float32Array(frames);
  const channels = planes.length;
  if (channels === 0) {
    target.fill(0);
    return target;
  }
  const first = planes[0] as Float32Array;
  if (channels === 1) {
    target.set(first.subarray(0, frames));
    return target;
  }
  const scale = 1 / channels;
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += (planes[c] as Float32Array)[i] as number;
    target[i] = sum * scale;
  }
  return target;
}
