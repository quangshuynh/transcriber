import { isCancellation } from '../workers/protocol';

export type InferenceErrorKind =
  | 'cancelled'
  | 'gpu-device-lost'
  | 'gpu-out-of-memory'
  | 'out-of-memory'
  | 'gpu-unsupported'
  | 'network'
  | 'storage-quota'
  | 'worker-crashed'
  | 'malformed-result'
  | 'unsupported-language'
  | 'unknown';

export interface ClassifiedError {
  kind: InferenceErrorKind;
  /** Message suitable for the interface. */
  message: string;
  /** Switching from the GPU to the CPU is likely to help. */
  tryCpu: boolean;
  /** Retrying the same operation may succeed. */
  retryable: boolean;
}

function textOf(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return `${error.name} ${typeof code === 'string' ? code : ''} ${error.message}`;
  }
  return String(error);
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Maps the many ways WebGPU, WebAssembly, the network, and workers fail onto a small set of
 * cases the interface can explain and recover from.
 */
export function classifyInferenceError(error: unknown, onGpu = false): ClassifiedError {
  if (isCancellation(error)) {
    return { kind: 'cancelled', message: 'Stopped.', tryCpu: false, retryable: false };
  }
  const code = codeOf(error);
  const text = textOf(error);

  if (
    code === 'gpu-device-lost' ||
    /device (was )?lost|device removed|DXGI_ERROR_DEVICE|context lost/i.test(text)
  ) {
    return {
      kind: 'gpu-device-lost',
      message:
        'The graphics device stopped responding (for example after a driver reset or when the GPU was needed elsewhere).',
      tryCpu: true,
      retryable: true,
    };
  }
  if (code === 'unsupported-language') {
    return {
      kind: 'unsupported-language',
      message:
        error instanceof Error ? error.message : 'This model cannot transcribe that language.',
      tryCpu: false,
      retryable: false,
    };
  }
  if (code === 'malformed-result') {
    return {
      kind: 'malformed-result',
      message: 'The model returned an unreadable result for this part of the recording.',
      tryCpu: false,
      retryable: true,
    };
  }
  if (code === 'worker-terminated' || /worker (crashed|stopped)/i.test(text)) {
    return {
      kind: 'worker-crashed',
      message:
        'The transcription process stopped unexpectedly, often because it ran out of memory.',
      tryCpu: onGpu,
      retryable: true,
    };
  }
  if (/QuotaExceeded|quota/i.test(text)) {
    return {
      kind: 'storage-quota',
      message: 'There is not enough browser storage to save the model.',
      tryCpu: false,
      retryable: false,
    };
  }
  const outOfMemory =
    /out of memory|\bOOM\b|allocation failed|Failed to allocate|Array buffer allocation failed|Invalid typed array length|could not allocate|Cannot enlarge memory|memory access out of bounds/i.test(
      text,
    );
  if (outOfMemory) {
    return onGpu
      ? {
          kind: 'gpu-out-of-memory',
          message: 'The graphics card ran out of memory for this model.',
          tryCpu: true,
          retryable: true,
        }
      : {
          kind: 'out-of-memory',
          message: 'The browser ran out of memory. Try a smaller model or close other tabs.',
          tryCpu: false,
          retryable: false,
        };
  }
  if (
    /no available backend|webgpu.*(not supported|unavailable)|requestAdapter|requestDevice|GPUAdapter/i.test(
      text,
    )
  ) {
    return {
      kind: 'gpu-unsupported',
      message: 'WebGPU could not be started in this browser.',
      tryCpu: true,
      retryable: false,
    };
  }
  if (
    /Failed to fetch|NetworkError|network error|Load failed|ERR_|status (4|5)\d\d|HTTP (4|5)\d\d/i.test(
      text,
    )
  ) {
    return {
      kind: 'network',
      message: 'The model could not be downloaded. Check your connection and try again.',
      tryCpu: false,
      retryable: true,
    };
  }
  if (onGpu && /webgpu|shader|GPU|dawn/i.test(text)) {
    return {
      kind: 'gpu-unsupported',
      message: 'The graphics driver could not run this model.',
      tryCpu: true,
      retryable: false,
    };
  }
  // Errors that do not point at the GPU are retried on the same device: moving to the CPU is
  // permanent for the session and would not fix them.
  return {
    kind: 'unknown',
    message: error instanceof Error && error.message ? error.message : 'Something went wrong.',
    tryCpu: false,
    retryable: true,
  };
}
