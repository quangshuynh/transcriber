import { sanitizeDisplayName } from '../text/sanitize';
import type { ImportErrorInfo } from '../import/types';
import type { CompanionSupport } from './permission';
import type { CompanionFailure } from './protocol';

interface Explanation {
  message: string;
  hint?: string;
}

const UPLOAD_INSTEAD =
  'Where you are allowed to, download the file yourself and add it with Upload files.';
const TRY_LATER = 'Try again in a few minutes.';
const UPDATE_BOTH = 'Update the companion and reload this page, then retry.';

/**
 * What the companion's error codes mean here. The companion has words of its own, but these know
 * the interface around them; its words are used for codes this version has never heard of.
 */
const EXPLANATIONS: Readonly<Record<string, Explanation>> = {
  // The connection.
  'no-answer': {
    message: 'The companion stopped answering.',
    hint: 'Make sure it is still running on this computer, then retry.',
  },
  'unexpected-answer': {
    message: 'The companion answered in a way this page does not understand.',
    hint: UPDATE_BOTH,
  },
  'not-paired': {
    message: 'The connection to the companion has ended.',
    hint: 'Connect the companion again to continue.',
  },
  'pairing-code-wrong': {
    message: 'That code is not right.',
    hint: "Check the code in the companion's window and type it again.",
  },
  'pairing-expired': {
    message: 'This code no longer works.',
    hint: 'Select Connect companion to get a new one.',
  },
  'rate-limited': {
    message: 'The companion is getting too many requests.',
    hint: 'Wait a moment, then try again.',
  },
  'host-refused': {
    message: 'The companion did not accept the address it was reached at.',
    hint: UPDATE_BOTH,
  },
  'origin-refused': {
    message: 'The companion does not accept requests from this website.',
    hint: 'It was started for another website. Its setup guide explains how to allow this one.',
  },
  'request-refused': {
    message: 'The companion did not accept the request.',
    hint: UPDATE_BOTH,
  },
  'invalid-request': {
    message: 'The companion did not understand the request.',
    hint: UPDATE_BOTH,
  },
  'request-too-large': {
    message: 'The request was too large for the companion.',
    hint: 'Use a shorter link.',
  },
  internal: {
    message: 'The companion ran into a problem.',
    hint: 'Its window may say more. Retry, or restart the companion first.',
  },
  // Imports.
  'not-found': {
    message: 'The companion no longer has this media.',
    hint: 'Retry to retrieve it again.',
  },
  'audio-not-ready': {
    message: 'The companion no longer has this media.',
    hint: 'Retry to retrieve it again.',
  },
  'too-many-imports': {
    message: 'The companion has as many imports as it can hold.',
    hint: 'Let some of them finish, then retry.',
  },
  'invalid-link': {
    message: 'The companion cannot use this link.',
    hint: 'Check that the address is complete and correct.',
  },
  'insecure-link': {
    message: 'The companion only opens secure https:// links.',
    hint: 'Use an https:// link.',
  },
  'private-address': {
    message: 'This link leads to a private network, which the companion never opens.',
    hint: 'Use a link to a public website.',
  },
  'unsupported-source': {
    message: 'The companion does not support this website or page.',
    hint: UPLOAD_INSTEAD,
  },
  'not-media': {
    message: 'This link does not lead to a video or audio recording.',
    hint: 'Use a link to the recording itself.',
  },
  'several-recordings': {
    message: 'This page has several recordings.',
    hint: 'Open the one you want on that page and use its own link.',
  },
  'live-stream': {
    message: 'Live streams cannot be imported.',
    hint: 'Once a recording of it is published, import that.',
  },
  protected: { message: 'This media is copy-protected (DRM) and cannot be imported.' },
  'sign-in-required': {
    message: 'This media requires signing in.',
    hint: `The companion never uses your accounts. ${UPLOAD_INSTEAD}`,
  },
  'access-denied': {
    message: 'The website refused access to this media.',
    hint: 'It may not be public, or not available in your region.',
  },
  unavailable: {
    message: 'This media is not available, or no longer exists.',
    hint: 'Check the link.',
  },
  unreachable: {
    message: 'The companion could not reach the website.',
    hint: 'Check your internet connection, then retry.',
  },
  interrupted: {
    message: 'The website stopped sending the media part-way.',
    hint: 'Retry to continue from where it stopped.',
  },
  'no-audio': { message: 'This media has no sound, so there is nothing to transcribe.' },
  'file-too-large': {
    message: "This media is larger than the companion's limit.",
    hint: 'Its setup guide explains how to raise the limit.',
  },
  'storage-full': {
    message: 'There is not enough free disk space on this computer to retrieve this media.',
    hint: 'Free up some space, then retry.',
  },
  'ffmpeg-required': {
    message: 'This media has to be converted first, and the companion needs FFmpeg for that.',
    hint: 'Install FFmpeg, restart the companion, and connect it again.',
  },
  'preparation-failed': {
    message: 'The companion could not read the sound of this media.',
    hint: 'The file may be damaged.',
  },
  'retrieval-failed': { message: 'The website did not deliver this media.', hint: TRY_LATER },
};

/** The error codes this version has words of its own for. */
export const EXPLAINED_CODES: readonly string[] = Object.keys(EXPLANATIONS);

/** Failures of the connection, which connecting the companion again may solve. */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'companion-required',
  'companion-no-answer',
  'companion-not-paired',
]);

/** Final for the companion, which would answer the same again. A retry here starts over instead. */
const STARTS_OVER: ReadonlySet<string> = new Set(['not-paired', 'not-found', 'audio-not-ready']);

/** True when an import failed only because the companion was not connected or not running. */
export function needsConnection(error: ImportErrorInfo | null | undefined): boolean {
  return Boolean(error && CONNECTION_CODES.has(error.code));
}

/** Explains a failure of the companion: what happened, and what the user can do about it. */
export function describeCompanionFailure(
  failure: Pick<CompanionFailure, 'code' | 'message' | 'retryable'>,
): ImportErrorInfo {
  const known = Object.hasOwn(EXPLANATIONS, failure.code) ? EXPLANATIONS[failure.code] : undefined;
  const explanation: Explanation = known ?? {
    message: sanitizeDisplayName(failure.message, 'The companion could not import this.').slice(
      0,
      300,
    ),
  };
  return {
    code: `companion-${failure.code}`,
    ...explanation,
    retryable: failure.retryable || STARTS_OVER.has(failure.code),
  };
}

const CONNECT: Record<CompanionSupport, string> = {
  supported: 'The companion is an optional app that runs on your computer. Connect it to continue.',
  safari: `Safari does not let websites connect to it. Use Chrome, Edge, or Firefox. ${UPLOAD_INSTEAD}`,
  mobile: `The companion is an app for computers with Windows, macOS, or Linux. ${UPLOAD_INSTEAD}`,
};

/** Explains that a link is imported through the companion, which is not connected. */
export function companionRequired(
  sourceName: string | null,
  support: CompanionSupport = 'supported',
): ImportErrorInfo {
  return {
    code: 'companion-required',
    message: sourceName
      ? `Recordings on ${sourceName} pages are imported through the companion, which is not connected.`
      : 'This link is imported through the companion, which is not connected.',
    hint: CONNECT[support],
    retryable: true,
  };
}
