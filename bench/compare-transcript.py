"""
Compares a transcript exported as JSON with the script that was spoken (from
bench/make-speech-recording.mjs) to check completeness on a real-model run:

  python bench/compare-transcript.py .cache/long/tts-60m.txt transcript.json

Reports the word error rate against the spoken part of the script, the longest run of script words
missing from the transcript (a sign of skipped speech), the largest silence between consecutive
segments, and whether segments are in order without overlaps.
"""

import json
import re
import sys


def words(text):
    return re.findall(r"[a-z0-9']+", text.lower())


def edit_distance(reference, hypothesis):
    """Word-level Levenshtein distance with the counts of each operation."""
    previous = list(range(len(hypothesis) + 1))
    for i, ref in enumerate(reference, 1):
        current = [i] + [0] * len(hypothesis)
        for j, hyp in enumerate(hypothesis, 1):
            current[j] = min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (ref != hyp),
            )
        previous = current
    return previous[-1]


def main(script_path, transcript_path):
    script = words(open(script_path, encoding="utf-8").read())
    data = json.load(open(transcript_path, encoding="utf-8"))
    segments = data["segments"]
    hypothesis = words(" ".join(segment["text"] for segment in segments))

    # The recording was cut at its length, so only a prefix of the script was spoken. Find the
    # prefix length that best matches the transcript (searching around the transcript's length).
    best = None
    for length in range(max(1, len(hypothesis) - 60), min(len(script), len(hypothesis) + 60) + 1, 5):
        tail_ref = script[length - 200 : length] if length > 200 else script[:length]
        tail_hyp = hypothesis[-200:]
        distance = edit_distance(tail_ref, tail_hyp)
        if best is None or distance < best[1]:
            best = (length, distance)
    spoken = script[: best[0]]

    # Full word error rate in 1,000-word chunks (exact distance per chunk, aligned by position).
    errors = 0
    chunk = 1000
    for start in range(0, len(spoken), chunk):
        ref = spoken[start : start + chunk]
        hyp_start = round(start * len(hypothesis) / len(spoken))
        hyp_end = round(min(len(spoken), start + chunk) * len(hypothesis) / len(spoken))
        errors += edit_distance(ref, hypothesis[hyp_start:hyp_end])

    # Longest stretch of script words absent from the transcript, via matching blocks.
    from difflib import SequenceMatcher

    matcher = SequenceMatcher(a=spoken, b=hypothesis, autojunk=False)
    longest_missing = 0
    position = 0
    for block in matcher.get_matching_blocks():
        longest_missing = max(longest_missing, block.a - position)
        position = block.a + block.size

    gaps = [b["start"] - a["end"] for a, b in zip(segments, segments[1:])]
    ordered = all(b["start"] >= a["start"] for a, b in zip(segments, segments[1:]))
    overlaps = sum(1 for gap in gaps if gap < -0.05)

    print(json.dumps({
        "segments": len(segments),
        # Estimated from where the transcript ends, so it matches the transcript length closely.
        "scriptWordsCompared": len(spoken),
        "transcribedWords": len(hypothesis),
        "wordErrorRate": round(errors / len(spoken), 4),
        "longestMissingRunWords": longest_missing,
        "largestSilenceBetweenSegmentsSec": round(max(gaps), 2) if gaps else 0,
        "segmentsInOrder": ordered,
        "overlappingSegments": overlaps,
        "lastSegmentEndSec": segments[-1]["end"] if segments else 0,
        "complete": data.get("complete"),
    }, indent=2))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
