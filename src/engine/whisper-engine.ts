import {
  AutoProcessor,
  AutoTokenizer,
  BaseStreamer,
  InterruptableStoppingCriteria,
  LogitsProcessor,
  LogitsProcessorList,
  Tensor,
  WhisperForConditionalGeneration,
  WhisperTimeStampLogitsProcessor,
  env,
} from '@huggingface/transformers';
import type { DtypeConfig } from '../lib/models/registry';
import { CancelledError } from '../lib/workers/protocol';
import { languageForWordSplitting, languageName } from '../lib/whisper/languages';
import {
  compressionRatio,
  findTrailingRepetition,
  isNoSpeech,
  bestAttempt,
  needsFallback,
  trimRepetition,
} from '../lib/whisper/quality';
import { segmentWindow, type TokenSegment } from '../lib/whisper/segments';

export const SAMPLE_RATE = 16000;
export const WINDOW_SECONDS = 30;
const HOP_LENGTH = 160;
/** OpenAI's sample length: half of the 448-token decoder context. */
const MAX_NEW_TOKENS = 224;
const MAX_PROMPT_TOKENS = 223;
const DEFAULT_TEMPERATURES = [0, 0.2, 0.4, 0.6];

export type EngineDevice = 'webgpu' | 'wasm' | 'cpu';

export interface LoadProgress {
  status: string;
  file?: string;
  loaded?: number;
  total?: number;
}

export interface EngineLoadOptions {
  repo: string;
  revision: string;
  device: EngineDevice;
  dtype: DtypeConfig;
  onProgress?: (progress: LoadProgress) => void;
}

export interface TranscribeOptions {
  /** Whisper language code, or null to detect it from this window. */
  language: string | null;
  task: 'transcribe' | 'translate';
  /** Vocabulary or style prompt, already tokenized. */
  promptTokens?: number[];
  /** Text tokens from the previous window, for continuity across window boundaries. */
  contextTokens?: number[];
  wordTimestamps?: boolean;
  temperatures?: number[];
  /** True when this window reaches the end of the recording. */
  isLast: boolean;
  /** Called with the text decoded so far while the window is being transcribed. */
  onPartial?: (text: string) => void;
}

export interface EngineWord {
  text: string;
  start: number;
  end: number;
}

export interface EngineSegment {
  /** Seconds from the window start. */
  start: number;
  end: number;
  text: string;
  words?: EngineWord[];
}

export interface EngineWindowResult {
  language: string;
  languageProbability: number | null;
  segments: EngineSegment[];
  /** Seconds of audio this window covered; the next window starts this far later. */
  advanceSec: number;
  complete: boolean;
  noSpeech: boolean;
  noSpeechProb: number | null;
  avgLogprob: number;
  compressionRatio: number;
  temperature: number;
  attempts: number;
  repetitionTrimmed: boolean;
  /** Text tokens of the accepted segments, used as context for the next window. */
  textTokens: number[];
  /** Generated token count (all attempts), for throughput measurement. */
  generatedTokens: number;
  decodeMs: number;
}

interface TokenIds {
  sot: number;
  eot: number;
  noTimestamps: number;
  timestampBegin: number;
  startOfPrev: number;
  noSpeech: number | null;
  tasks: Record<string, number>;
  languages: Record<string, number>;
}

interface GenerationConfigLike {
  eos_token_id: number | number[];
  no_timestamps_token_id: number;
  decoder_start_token_id: number;
  prev_sot_token_id?: number;
  lang_to_id?: Record<string, number>;
  task_to_id?: Record<string, number>;
  alignment_heads?: unknown;
  max_initial_timestamp_index?: number;
}

type ForwardFn = (inputs: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface WhisperModelLike {
  generation_config: GenerationConfigLike;
  forward: ForwardFn;
  generate: (options: Record<string, unknown>) => Promise<unknown>;
  dispose: () => Promise<unknown>;
  _extract_token_timestamps: (
    outputs: unknown,
    alignmentHeads: unknown,
    numFrames: number,
    timePrecision: number,
    numInputIds: number,
  ) => TensorLike;
}

interface TokenizerLike {
  decode: (tokens: number[], options?: Record<string, unknown>) => string;
  encode: (text: string, options?: Record<string, unknown>) => number[];
  convert_tokens_to_ids: (token: string) => number;
  combineTokensIntoWords: (
    tokens: number[],
    language: string,
  ) => [string[], number[][], number[][]];
}

type ProcessorLike = (audio: Float32Array) => Promise<{ input_features: Tensor }>;

interface TensorLike {
  dims: number[];
  data: ArrayLike<number | bigint>;
  location?: string;
  to?: (type: string) => TensorLike;
  dispose?: () => void;
  tolist: () => unknown;
}

function isTensorLike(value: unknown): value is TensorLike {
  return typeof value === 'object' && value !== null && 'dims' in value && 'data' in value;
}

function floatData(tensor: TensorLike): Float32Array {
  const converted = tensor.to ? tensor.to('float32') : tensor;
  return converted.data as Float32Array;
}

/** Releases GPU buffers held by output tensors; CPU tensors are garbage collected. */
function disposeGpuTensors(values: Iterable<unknown>): void {
  for (const value of values) {
    if (isTensorLike(value) && value.location === 'gpu-buffer') value.dispose?.();
  }
}

/** Records the processed logits of each decoding step (for log-probabilities). */
class LogitsRecorder extends LogitsProcessor {
  last: TensorLike | null = null;

  override _call(_inputIds: bigint[][], logits: Tensor): Tensor {
    this.last = logits as unknown as TensorLike;
    return logits;
  }
}

/** Observes generated tokens: accumulates log-probabilities and reports partial text. */
class TokenTracker extends BaseStreamer {
  private seenPrompt = false;
  readonly tokens: number[] = [];
  sumLogprob = 0;
  private lastPartial = 0;
  private readonly recorder: LogitsRecorder;
  private readonly temperature: number;
  private readonly onToken: (tokens: number[]) => void;

  constructor(recorder: LogitsRecorder, temperature: number, onToken: (tokens: number[]) => void) {
    super();
    this.recorder = recorder;
    this.temperature = temperature;
    this.onToken = onToken;
  }

  override put(value: bigint[][]): void {
    if (!this.seenPrompt) {
      this.seenPrompt = true;
      return;
    }
    const token = Number(value[0]?.[0] ?? -1);
    if (token < 0) return;
    this.tokens.push(token);
    const logits = this.recorder.last;
    if (logits)
      this.sumLogprob += tokenLogprob(logits.data as Float32Array, token, this.temperature);
    const now = Date.now();
    if (now - this.lastPartial > 250) {
      this.lastPartial = now;
      this.onToken(this.tokens);
    }
  }

  override end(): void {
    this.onToken(this.tokens);
  }
}

/** log-softmax at `token`, undoing temperature scaling so values match temperature 1. */
function tokenLogprob(logits: Float32Array, token: number, temperature: number): number {
  const scale = temperature > 0 ? temperature : 1;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < logits.length; i++) {
    const value = (logits[i] as number) * scale;
    if (value > max) max = value;
  }
  if (!Number.isFinite(max)) return Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    const value = (logits[i] as number) * scale;
    if (value > Number.NEGATIVE_INFINITY) sum += Math.exp(value - max);
  }
  const chosen = (logits[token] as number) * scale;
  return chosen - max - Math.log(sum);
}

interface DecodeAttempt {
  generated: number[];
  tokenTimestamps: number[] | null;
  temperature: number;
  avgLogprob: number;
  noSpeechProb: number | null;
  text: string;
  compressionRatio: number;
}

/**
 * Runs Whisper on one window of audio at a time.
 *
 * The model, tokenizer, and processor are loaded once and reused for every window. Each window
 * is decoded with Whisper's timestamp rules, scored (average log-probability, compression ratio,
 * no-speech probability), and retried at higher sampling temperatures when the output looks
 * like a hallucination, following OpenAI's reference long-form procedure.
 */
export class WhisperEngine {
  private readonly model: WhisperModelLike;
  private readonly tokenizer: TokenizerLike;
  private readonly processor: ProcessorLike;
  private readonly ids: TokenIds;
  private readonly originalForward: ForwardFn;
  private readonly stopping = new InterruptableStoppingCriteria();
  private capture: { index: number; noSpeechProb: number | null; done: boolean } | null = null;
  private interrupted = false;
  readonly device: EngineDevice;
  readonly supportsWordTimestamps: boolean;

  private constructor(
    model: WhisperModelLike,
    tokenizer: TokenizerLike,
    processor: ProcessorLike,
    device: EngineDevice,
  ) {
    this.model = model;
    this.tokenizer = tokenizer;
    this.processor = processor;
    this.device = device;
    const config = model.generation_config;
    const eot = Array.isArray(config.eos_token_id) ? config.eos_token_id[0] : config.eos_token_id;
    const lookup = (token: string): number | null => {
      try {
        const id = tokenizer.convert_tokens_to_ids(token);
        return typeof id === 'number' && id >= 0 ? id : null;
      } catch {
        return null;
      }
    };
    const languages: Record<string, number> = {};
    for (const [token, id] of Object.entries(config.lang_to_id ?? {})) {
      languages[token.replace(/^<\||\|>$/g, '')] = id;
    }
    this.ids = {
      sot: config.decoder_start_token_id,
      eot: eot ?? 50257,
      noTimestamps: config.no_timestamps_token_id,
      timestampBegin: config.no_timestamps_token_id + 1,
      startOfPrev: config.prev_sot_token_id ?? lookup('<|startofprev|>') ?? -1,
      noSpeech: lookup('<|nospeech|>') ?? lookup('<|nocaptions|>'),
      tasks: config.task_to_id ?? {},
      languages,
    };
    this.supportsWordTimestamps = Boolean(config.alignment_heads);

    // Capture the first decoder step's logits to read the no-speech probability at the
    // start-of-transcript position, which generate() does not expose.
    this.originalForward = model.forward.bind(model);
    model.forward = async (inputs) => {
      const output = await this.originalForward(inputs);
      const capture = this.capture;
      if (capture && !capture.done) {
        capture.done = true;
        capture.noSpeechProb = this.noSpeechFromLogits(output.logits, capture.index);
      }
      return output;
    };
  }

  static async load(options: EngineLoadOptions): Promise<WhisperEngine> {
    const progress_callback = (event: unknown) => {
      if (typeof event !== 'object' || event === null) return;
      const record = event as Record<string, unknown>;
      options.onProgress?.({
        status: String(record.status ?? ''),
        ...(typeof record.file === 'string' ? { file: record.file } : {}),
        ...(typeof record.loaded === 'number' ? { loaded: record.loaded } : {}),
        ...(typeof record.total === 'number' ? { total: record.total } : {}),
      });
    };
    // Some lookups inside Transformers.js ignore the requested revision and use the default
    // branch: the tokenizer file check asks for "main" and bypasses the cache for it, which also
    // made a downloaded model fail to load offline. Putting the pinned commit in the path template
    // sends every request to the pinned files, which are the ones in the browser cache.
    env.remotePathTemplate = `{model}/resolve/${encodeURIComponent(options.revision)}/`;
    const common = { revision: options.revision, progress_callback };
    const [tokenizer, processor, model] = await Promise.all([
      AutoTokenizer.from_pretrained(options.repo, common),
      AutoProcessor.from_pretrained(options.repo, common),
      WhisperForConditionalGeneration.from_pretrained(options.repo, {
        ...common,
        dtype: { ...options.dtype },
        device: options.device,
      }),
    ]);
    return new WhisperEngine(
      model as unknown as WhisperModelLike,
      tokenizer as unknown as TokenizerLike,
      processor as unknown as ProcessorLike,
      options.device,
    );
  }

  /** Tokenizes a vocabulary or style prompt the way Whisper expects (leading space). */
  encodePrompt(text: string): number[] {
    const trimmed = text.trim();
    if (!trimmed) return [];
    return this.tokenizer
      .encode(` ${trimmed}`, { add_special_tokens: false })
      .slice(-MAX_PROMPT_TOKENS);
  }

  /** Stops the current window as soon as possible; transcribe() then rejects. */
  interrupt(): void {
    this.interrupted = true;
    this.stopping.interrupt();
  }

  async dispose(): Promise<void> {
    await this.model.dispose();
  }

  /** Runs the model once on silence so shaders and kernels are compiled before real work. */
  async warmUp(): Promise<void> {
    const { input_features } = await this.processor(new Float32Array(SAMPLE_RATE));
    const output = await this.model.generate({
      inputs: input_features,
      decoder_input_ids: [this.ids.sot],
      max_new_tokens: 1,
    });
    disposeGpuTensors([output]);
  }

  async detectLanguage(features: Tensor): Promise<{ language: string; probability: number }> {
    const sot = new Tensor('int64', BigInt64Array.from([BigInt(this.ids.sot)]), [1, 1]);
    const output = await this.originalForward({ input_features: features, decoder_input_ids: sot });
    try {
      const logits = output.logits;
      if (!isTensorLike(logits)) throw new Error('Language detection produced no logits.');
      const data = floatData(logits);
      const vocab = logits.dims[logits.dims.length - 1] ?? 0;
      const offset = data.length - vocab;
      let best = '';
      let bestLogit = Number.NEGATIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      for (const id of Object.values(this.ids.languages))
        max = Math.max(max, data[offset + id] ?? -Infinity);
      let sum = 0;
      for (const [code, id] of Object.entries(this.ids.languages)) {
        const value = data[offset + id] ?? Number.NEGATIVE_INFINITY;
        sum += Math.exp(value - max);
        if (value > bestLogit) {
          bestLogit = value;
          best = code;
        }
      }
      if (!best) throw new Error('This model does not support language detection.');
      return { language: best, probability: Math.exp(bestLogit - max) / sum };
    } finally {
      disposeGpuTensors(Object.values(output));
    }
  }

  async transcribe(pcm: Float32Array, options: TranscribeOptions): Promise<EngineWindowResult> {
    if (pcm.length === 0) throw new Error('Cannot transcribe an empty window.');
    this.interrupted = false;
    const started = performance.now();
    const { input_features: features } = await this.processor(pcm);
    this.throwIfInterrupted();

    let language = options.language;
    let languageProbability: number | null = null;
    if (!language) {
      const detected = await this.detectLanguage(features);
      language = detected.language;
      languageProbability = detected.probability;
      this.throwIfInterrupted();
    }
    if (!(language in this.ids.languages)) {
      throw Object.assign(
        new Error(
          `This model cannot transcribe ${languageName(language)}. Choose another model or language.`,
        ),
        { code: 'unsupported-language' },
      );
    }

    const temperatures = options.temperatures?.length ? options.temperatures : DEFAULT_TEMPERATURES;
    const wordTimestamps = Boolean(options.wordTimestamps && this.supportsWordTimestamps);
    let attempt: DecodeAttempt | null = null;
    const tried: DecodeAttempt[] = [];
    let attempts = 0;
    let generatedTokens = 0;
    let noSpeech = false;
    for (const temperature of temperatures) {
      // Like the reference implementation, drop previous-text context at high temperatures
      // so a hallucination cannot keep feeding itself.
      const context = temperature > 0.5 ? [] : (options.contextTokens ?? []);
      const initTokens = this.initTokens(
        language,
        options.task,
        options.promptTokens ?? [],
        context,
      );
      attempt = await this.decode(
        features,
        initTokens,
        temperature,
        wordTimestamps,
        pcm.length,
        options.onPartial,
      );
      attempts += 1;
      tried.push(attempt);
      generatedTokens += attempt.generated.length;
      this.throwIfInterrupted();
      const quality = {
        avgLogprob: attempt.avgLogprob,
        compressionRatio: attempt.compressionRatio,
        noSpeechProb: attempt.noSpeechProb,
      };
      if (isNoSpeech(quality)) {
        noSpeech = true;
        break;
      }
      if (!needsFallback(quality)) break;
    }
    let final = attempt as DecodeAttempt;
    if (!noSpeech && needsFallback(final) && tried.length > 1) final = bestAttempt(tried);
    const windowSec = pcm.length / SAMPLE_RATE;

    if (noSpeech) {
      return {
        language,
        languageProbability,
        segments: [],
        advanceSec: windowSec,
        complete: true,
        noSpeech: true,
        noSpeechProb: final.noSpeechProb,
        avgLogprob: final.avgLogprob,
        compressionRatio: final.compressionRatio,
        temperature: final.temperature,
        attempts,
        repetitionTrimmed: false,
        textTokens: [],
        generatedTokens,
        decodeMs: performance.now() - started,
      };
    }

    const segmentation = segmentWindow(final.generated, {
      timestampBegin: this.ids.timestampBegin,
      eotId: this.ids.eot,
      windowSec,
      isLast: options.isLast,
    });

    let repetitionTrimmed = false;
    const segments: EngineSegment[] = [];
    const textTokens: number[] = [];
    for (const segment of segmentation.segments) {
      let text = this.decodeText(segment.tokens);
      const loop = findTrailingRepetition(text);
      if (loop) {
        text = trimRepetition(text, loop);
        repetitionTrimmed = true;
      }
      if (!text.trim()) continue;
      const entry: EngineSegment = { start: segment.start, end: segment.end, text };
      if (wordTimestamps && final.tokenTimestamps) {
        entry.words = this.wordsFor(segment, final.tokenTimestamps, language, windowSec);
      }
      segments.push(entry);
      textTokens.push(...segment.tokens);
    }

    return {
      language,
      languageProbability,
      segments,
      advanceSec: segmentation.advanceSec,
      complete: segmentation.complete,
      noSpeech: false,
      noSpeechProb: final.noSpeechProb,
      avgLogprob: final.avgLogprob,
      compressionRatio: final.compressionRatio,
      temperature: final.temperature,
      attempts,
      repetitionTrimmed,
      textTokens,
      generatedTokens,
      decodeMs: performance.now() - started,
    };
  }

  /** Decodes text tokens; the tokenizer rejects empty input, which is valid here. */
  private decodeText(tokens: number[]): string {
    return tokens.length > 0 ? this.tokenizer.decode(tokens, { skip_special_tokens: true }) : '';
  }

  private throwIfInterrupted(): void {
    if (this.interrupted) throw new CancelledError('Transcription was interrupted.');
  }

  private initTokens(
    language: string,
    task: 'transcribe' | 'translate',
    prompt: number[],
    context: number[],
  ): number[] {
    const tokens: number[] = [];
    const history = [...prompt, ...context].slice(-MAX_PROMPT_TOKENS);
    if (history.length > 0 && this.ids.startOfPrev >= 0)
      tokens.push(this.ids.startOfPrev, ...history);
    const languageId = this.ids.languages[language];
    const taskId = this.ids.tasks[task];
    if (languageId === undefined || taskId === undefined) {
      throw new Error(`Unsupported language or task: ${language}, ${task}`);
    }
    tokens.push(this.ids.sot, languageId, taskId);
    return tokens;
  }

  private async decode(
    features: Tensor,
    initTokens: number[],
    temperature: number,
    wordTimestamps: boolean,
    sampleCount: number,
    onPartial: ((text: string) => void) | undefined,
  ): Promise<DecodeAttempt> {
    const processors = new LogitsProcessorList();
    processors.push(
      new WhisperTimeStampLogitsProcessor(
        this.model.generation_config as unknown as ConstructorParameters<
          typeof WhisperTimeStampLogitsProcessor
        >[0],
        initTokens,
      ),
    );
    const recorder = new LogitsRecorder();
    processors.push(recorder);
    const tracker = new TokenTracker(recorder, temperature, (tokens) => {
      if (!onPartial) return;
      onPartial(this.decodeText(tokens.filter((token) => token < this.ids.eot)));
    });

    this.stopping.reset();
    if (this.interrupted) this.stopping.interrupt();
    this.capture = { index: initTokens.indexOf(this.ids.sot), noSpeechProb: null, done: false };
    let output: unknown;
    try {
      output = await this.model.generate({
        inputs: features,
        decoder_input_ids: initTokens,
        max_new_tokens: Math.min(MAX_NEW_TOKENS, 448 - initTokens.length),
        return_timestamps: false,
        logits_processor: processors,
        stopping_criteria: this.stopping,
        streamer: tracker,
        do_sample: temperature > 0,
        temperature: temperature > 0 ? temperature : 1,
        // Word timing needs the decoder's cross-attention weights; they are aligned below.
        ...(wordTimestamps ? { output_attentions: true, return_dict_in_generate: true } : {}),
      });
    } finally {
      this.stopping.reset();
    }
    const noSpeechProb = this.capture?.noSpeechProb ?? null;
    this.capture = null;

    let sequences: TensorLike;
    let tokenTimestamps: number[] | null = null;
    if (isTensorLike(output)) {
      sequences = output;
    } else {
      const dict = output as Record<string, unknown>;
      sequences = dict.sequences as TensorLike;
      if (wordTimestamps && dict.cross_attentions) {
        tokenTimestamps = this.tokenTimes(dict, initTokens.length, sampleCount);
      }
      const cache = dict.past_key_values as { dispose?: () => Promise<void> } | undefined;
      await cache?.dispose?.();
      disposeGpuTensors(
        Object.entries(dict)
          .filter(([key]) => key !== 'sequences' && key !== 'token_timestamps')
          .flatMap(([, value]) => (Array.isArray(value) ? value : [value])),
      );
    }
    const all = (sequences.tolist() as bigint[][])[0] ?? [];
    const generated = all.slice(initTokens.length).map(Number);
    const counted = tracker.tokens.length || generated.length;
    const avgLogprob = tracker.sumLogprob / Math.max(1, counted);
    const text = this.decodeText(generated.filter((token) => token < this.ids.eot));
    return {
      generated,
      tokenTimestamps,
      temperature,
      avgLogprob,
      noSpeechProb,
      text,
      compressionRatio: await compressionRatio(text),
    };
  }

  /**
   * Aligns generated tokens to audio time with dynamic time warping over the alignment heads'
   * cross-attention, as in OpenAI's timing.py. Two details differ from Transformers.js's
   * built-in path: the attention row of the last prompt token is kept, because it is the row
   * that predicts the first generated token (dropping it shifts every word by one token), and
   * the attention is cropped to encoder frames (mel frames / 2) covering only real audio.
   */
  private tokenTimes(
    outputs: Record<string, unknown>,
    initLength: number,
    sampleCount: number,
  ): number[] | null {
    try {
      const encoderFrames = Math.max(1, Math.floor(sampleCount / (HOP_LENGTH * 2)));
      const times = this.model._extract_token_timestamps(
        outputs,
        this.model.generation_config.alignment_heads,
        encoderFrames,
        0.02,
        initLength - 1,
      );
      // Index initLength - 1 + k holds the start time of generated token k.
      return Array.from(floatData(times)).slice(initLength - 1);
    } catch {
      return null;
    }
  }

  private noSpeechFromLogits(logits: unknown, index: number): number | null {
    if (this.ids.noSpeech === null || !isTensorLike(logits) || index < 0) return null;
    const dims = logits.dims;
    const steps = dims[1] ?? 0;
    const vocab = dims[2] ?? 0;
    if (index >= steps || vocab === 0) return null;
    const data = floatData(logits);
    const offset = index * vocab;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < vocab; i++) max = Math.max(max, data[offset + i] as number);
    let sum = 0;
    for (let i = 0; i < vocab; i++) sum += Math.exp((data[offset + i] as number) - max);
    return Math.exp((data[offset + this.ids.noSpeech] as number) - max) / sum;
  }

  private wordsFor(
    segment: TokenSegment,
    timestamps: number[],
    language: string,
    windowSec: number,
  ): EngineWord[] {
    const [words, , indices] = this.tokenizer.combineTokensIntoWords(
      segment.tokens,
      languageForWordSplitting(language),
    );
    const base = segment.tokenRange[0];
    const result: EngineWord[] = [];
    for (let i = 0; i < words.length; i++) {
      const tokenIndices = indices[i] ?? [];
      const first = tokenIndices[0];
      const last = tokenIndices[tokenIndices.length - 1];
      if (first === undefined || last === undefined) continue;
      const start = timestamps[base + first] ?? segment.start;
      const end = timestamps[base + last + 1] ?? timestamps[base + last] ?? segment.end;
      const clampedStart = Math.min(Math.max(start, segment.start), windowSec);
      const clampedEnd = Math.min(
        Math.max(end, clampedStart),
        segment.end > 0 ? segment.end : windowSec,
      );
      result.push({
        text: words[i] ?? '',
        start: clampedStart,
        end: Math.max(clampedEnd, clampedStart),
      });
    }
    return result;
  }
}
