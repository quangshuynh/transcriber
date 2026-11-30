import { describe, expect, it } from 'vitest';
import type { TranscriptSegment } from '../transcript/types';
import {
  EMPTY_HISTORY,
  applyChanges,
  countCharacters,
  countWords,
  displayText,
  findMatches,
  isEdited,
  recordOperation,
  redo,
  replaceAll,
  replaceMatch,
  setTextChange,
  undo,
  type Edits,
} from './edits';

const segments: TranscriptSegment[] = [
  { id: 'a', start: 0, end: 2, text: 'The quick brown fox.' },
  { id: 'b', start: 2, end: 4, text: 'The fox jumps over the dog.' },
  { id: 'c', start: 4, end: 6, text: 'Foxes are quick.' },
];

describe('editing', () => {
  it('shows edited text in place of the original and tracks what is edited', () => {
    const edits = applyChanges({}, [setTextChange(segments[0]!, {}, 'A quick brown fox.')]);
    expect(displayText(segments[0]!, edits)).toBe('A quick brown fox.');
    expect(isEdited(segments[0]!, edits)).toBe(true);
    expect(displayText(segments[1]!, edits)).toBe(segments[1]!.text);
  });

  it('removes the edit when text is set back to the original', () => {
    const edits: Edits = { a: 'changed' };
    const next = applyChanges(edits, [setTextChange(segments[0]!, edits, segments[0]!.text)]);
    expect(isEdited(segments[0]!, next)).toBe(false);
  });

  it('undoes and redoes operations, merging rapid typing into one step', () => {
    let edits: Edits = {};
    let history = EMPTY_HISTORY;
    for (const [text, at] of [
      ['T', 0],
      ['Th', 100],
      ['The', 200],
    ] as const) {
      const operation = {
        changes: [setTextChange(segments[0]!, edits, text)],
        coalesceKey: 'a',
        at,
      };
      edits = applyChanges(edits, operation.changes);
      history = recordOperation(history, operation);
    }
    expect(history.past).toHaveLength(1);
    const undone = undo(edits, history)!;
    expect(displayText(segments[0]!, undone.edits)).toBe('The quick brown fox.');
    const redone = redo(undone.edits, undone.history)!;
    expect(displayText(segments[0]!, redone.edits)).toBe('The');
    expect(undo({}, EMPTY_HISTORY)).toBeNull();
    expect(redo({}, EMPTY_HISTORY)).toBeNull();
  });

  it('starts a new undo step after a pause in typing', () => {
    let history = EMPTY_HISTORY;
    history = recordOperation(history, {
      changes: [{ id: 'a', before: undefined, after: 'x' }],
      coalesceKey: 'a',
      at: 0,
    });
    history = recordOperation(history, {
      changes: [{ id: 'a', before: 'x', after: 'xy' }],
      coalesceKey: 'a',
      at: 5000,
    });
    expect(history.past).toHaveLength(2);
  });
});

describe('find and replace', () => {
  it('finds matches across segments case-insensitively by default', () => {
    const matches = findMatches(segments, {}, 'fox');
    expect(matches.map((match) => [match.segmentId, match.index])).toEqual([
      ['a', 16],
      ['b', 4],
      ['c', 0],
    ]);
    expect(findMatches(segments, {}, 'Fox', { caseSensitive: true })).toHaveLength(1);
  });

  it('matches whole words only when asked', () => {
    expect(findMatches(segments, {}, 'fox', { wholeWord: true })).toHaveLength(2);
  });

  it('treats the query literally, not as a pattern', () => {
    const special: TranscriptSegment[] = [
      { id: 'x', start: 0, end: 1, text: 'Cost: $5 (approx.) a+b' },
    ];
    expect(findMatches(special, {}, '$5 (approx.)')).toHaveLength(1);
    expect(findMatches(special, {}, 'a+b')).toHaveLength(1);
  });

  it('searches the edited text', () => {
    expect(findMatches(segments, { b: 'A cat.' }, 'fox')).toHaveLength(2);
  });

  it('replaces one match or all matches as a single undoable step', () => {
    const [first] = findMatches(segments, {}, 'quick');
    const single = replaceMatch(segments, {}, first!, 'slow')!;
    expect(displayText(segments[0]!, applyChanges({}, single.changes))).toBe('The slow brown fox.');

    const all = replaceAll(segments, {}, 'the', 'a')!;
    const edits = applyChanges({}, all.changes);
    expect(displayText(segments[1]!, edits)).toBe('a fox jumps over a dog.');
    expect(all.changes).toHaveLength(2);
    expect(applyChanges(edits, all.changes, true)).toEqual({});
  });

  it('inserts replacement text literally', () => {
    const op = replaceAll(segments, {}, 'fox', '$& and $1')!;
    expect(displayText(segments[0]!, applyChanges({}, op.changes))).toBe(
      'The quick brown $& and $1.',
    );
  });
});

describe('counts', () => {
  it('counts words in spaced and unspaced scripts', () => {
    expect(countWords('Hello, world! This is a test.')).toBe(6);
    expect(countWords('   ')).toBe(0);
    expect(countWords('今日はいい天気です')).toBeGreaterThan(1);
  });

  it('counts user-perceived characters', () => {
    expect(countCharacters('naïve')).toBe(5);
    expect(countCharacters('👍🏽')).toBe(1);
  });
});
