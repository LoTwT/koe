#!/usr/bin/env python3
"""
Offline English audio generation, transcode-then-align, and waveform extraction pipeline for koe.

Design invariant (from docs/design-plan.md Section 3):
  1. Synthesize raw WAV locally via Kokoro-82M (zero paid cloud TTS).
  2. Transcode WAV -> final .m4a FIRST using Apple AudioToolbox AAC:
       ffmpeg -y -i <in.wav> -ac 1 -ar 44100 -c:a aac_at -b:a 64k -movflags +faststart <out.m4a>
  3. Feed the FINAL .m4a directly into local mlx-whisper to generate word_timings.json
     with alignedOnFormat="m4a", eliminating AAC priming/padding drift.
  4. Extract 24-48 precomputed normalized static amplitude bars (waveform.json) directly
     from the final .m4a so clients never run real-time FFT.

Isolated execution (NEVER install packages into global Python):
  Full seed-pack synthesis + alignment:
    node scripts/audio-en/pack-r2.mjs --export-scripts /tmp/koe-en-scripts.json
    uv run --python 3.12 --with "torch<2.8" --with pip --with kokoro --with soundfile --with mlx-whisper --with numpy \\
      scripts/audio-en/pipeline.py \\
      --scripts-json /tmp/koe-en-scripts.json \\
      --out-dir .local/en-artifacts
    # Behind a SOCKS proxy, also pass: --with socksio

  Align-only mode (reusable for P3 L3 real podcast .m4a slices <= 60s):
    uv run --python 3.12 --with mlx-whisper \\
      scripts/audio-en/pipeline.py \\
      --only-align path/to/clip.m4a \\
      --segment-id en-podcast-01 \\
      --out-dir .local/en-podcast-out
    # Behind a SOCKS proxy, also pass: --with socksio

  Dry-run (stdlib only, zero dependency installs, zero file writes):
    python3 scripts/audio-en/pipeline.py --dry-run --only-align sample.m4a --segment-id en-sample
"""

from __future__ import annotations

import argparse
import array
import difflib
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

WORD_TOKEN_RE = re.compile(r"[A-Za-z0-9]+(?:[.'’-][A-Za-z0-9]+)*")
SEGMENT_ID_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
DEFAULT_VOICE = "af_heart"
DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-turbo"
DEFAULT_AAC_CODEC = "aac_at"
DEFAULT_BITRATE = "64k"
DEFAULT_SAMPLE_RATE = 44100
DEFAULT_WAVEFORM_BARS = 36
MIN_WAVEFORM_BARS = 24
MAX_WAVEFORM_BARS = 48
MIN_ALIGNMENT_MATCH_RATIO = 0.5

TIER_DEFAULT_SPEED = {
    1: 0.92,
    2: 1.00,
    3: 1.08,
}


@dataclass(frozen=True)
class CanonicalToken:
    word: str
    norm: str
    sentence_index: int


def tokenize_words(text: str) -> list[str]:
    return WORD_TOKEN_RE.findall(text)


def normalize_token(token: str) -> str:
    return token.replace("’", "'").lower()


def validate_segment_id(segment_id: Any) -> str:
    if not isinstance(segment_id, str) or not SEGMENT_ID_RE.fullmatch(segment_id):
        raise ValueError(
            f"Invalid segment ID {segment_id!r}; must match {SEGMENT_ID_RE.pattern}"
        )
    return segment_id


def resolve_confined_segment_dir(out_root: Path, segment_id: Any) -> Path:
    valid_id = validate_segment_id(segment_id)
    root_resolved = out_root.resolve()
    target_resolved = (root_resolved / valid_id).resolve()
    if target_resolved.parent != root_resolved or not target_resolved.is_relative_to(root_resolved):
        raise ValueError(
            f"Segment output path {target_resolved} escapes output root {root_resolved}"
        )
    return target_resolved


def build_canonical_tokens(sentences: list[str]) -> list[CanonicalToken]:
    tokens: list[CanonicalToken] = []
    for sentence_idx, sentence in enumerate(sentences):
        for word in tokenize_words(sentence):
            tokens.append(
                CanonicalToken(
                    word=word,
                    norm=normalize_token(word),
                    sentence_index=sentence_idx,
                )
            )
    return tokens


def build_ffmpeg_transcode_cmd(
    wav_path: Path,
    m4a_path: Path,
    *,
    aac_codec: str = DEFAULT_AAC_CODEC,
    bitrate: str = DEFAULT_BITRATE,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
) -> list[str]:
    return [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-i",
        str(wav_path),
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-c:a",
        aac_codec,
        "-b:a",
        bitrate,
        "-movflags",
        "+faststart",
        str(m4a_path),
    ]


def probe_audio_duration_ms(m4a_path: Path) -> int:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("ffprobe not found in PATH; install ffmpeg to inspect .m4a duration")
    cmd = [
        ffprobe,
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(m4a_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    raw = proc.stdout.strip()
    duration_sec = float(raw)
    if not math.isfinite(duration_sec) or duration_sec <= 0:
        raise ValueError(f"Invalid probed duration for {m4a_path}: {raw!r}")
    return max(1, int(round(duration_sec * 1000)))


def extract_waveform_bars(m4a_path: Path, bar_count: int = DEFAULT_WAVEFORM_BARS) -> list[float]:
    """Decode final .m4a to mono 16kHz PCM via ffmpeg and compute normalized RMS bars."""
    if bar_count < MIN_WAVEFORM_BARS or bar_count > MAX_WAVEFORM_BARS:
        raise ValueError(
            f"bar_count must be between {MIN_WAVEFORM_BARS} and {MAX_WAVEFORM_BARS}, got {bar_count}"
        )
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found in PATH; required for waveform extraction")

    cmd = [
        ffmpeg,
        "-v",
        "error",
        "-i",
        str(m4a_path),
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=True)
    pcm = array.array("h")
    pcm.frombytes(proc.stdout)
    if sys.byteorder != "little":
        pcm.byteswap()

    sample_count = len(pcm)
    if sample_count == 0:
        return [0.0 for _ in range(bar_count)]

    raw_rms: list[float] = []
    for idx in range(bar_count):
        start = int(idx * sample_count / bar_count)
        end = max(start + 1, int((idx + 1) * sample_count / bar_count))
        end = min(end, sample_count)
        sq_sum = 0.0
        for sample in pcm[start:end]:
            sq_sum += float(sample) * float(sample)
        bucket_len = max(1, end - start)
        raw_rms.append(math.sqrt(sq_sum / bucket_len))

    peak = max(raw_rms)
    if peak <= 0.0:
        return [0.0 for _ in range(bar_count)]

    return [round(min(1.0, max(0.0, value / peak)), 4) for value in raw_rms]


def enforce_monotonic_word_timings(
    raw_words: list[dict[str, Any]],
    audio_duration_ms: int,
) -> list[dict[str, Any]]:
    """Clamp all word ranges into [0, audio_duration_ms] and enforce non-overlapping order."""
    normalized: list[dict[str, Any]] = []
    prev_end = 0
    prev_sentence = 0

    for idx, item in enumerate(raw_words):
        start_ms = int(round(float(item["startMs"])))
        end_ms = int(round(float(item["endMs"])))
        sentence_idx = max(prev_sentence, int(item.get("sentenceIndex", prev_sentence)))

        start_ms = max(prev_end, min(audio_duration_ms, start_ms))
        end_ms = max(start_ms, min(audio_duration_ms, end_ms))

        normalized.append(
            {
                "index": idx,
                "word": str(item["word"]).strip(),
                "startMs": start_ms,
                "endMs": end_ms,
                "sentenceIndex": sentence_idx,
            }
        )
        prev_end = end_ms
        prev_sentence = sentence_idx

    return normalized


def align_whisper_words_to_sentences(
    whisper_words: list[dict[str, Any]],
    sentences: list[str],
    audio_duration_ms: int,
    *,
    min_match_ratio: float = MIN_ALIGNMENT_MATCH_RATIO,
) -> list[dict[str, Any]]:
    """
    Map mlx-whisper word timestamps onto canonical script tokens so wordCount and
    sentenceIndex boundaries match seed-schema.ts strictly. Unmatched tokens are
    interpolated proportionally between neighboring matched anchors, after verifying
    Whisper recognized non-empty speech with an acceptable token match ratio.
    """
    canonical = build_canonical_tokens(sentences)
    if not canonical:
        raise ValueError("Reference sentences contain zero word tokens")

    cleaned_whisper: list[tuple[str, int, int]] = []
    for entry in whisper_words:
        word_text = str(entry.get("word", "")).strip()
        subtokens = tokenize_words(word_text)
        if not subtokens:
            continue
        start_ms = max(0, int(round(float(entry.get("start", 0.0)) * 1000)))
        end_ms = max(start_ms, int(round(float(entry.get("end", start_ms / 1000.0)) * 1000)))
        span = max(0, end_ms - start_ms)
        for sub_idx, sub in enumerate(subtokens):
            sub_start = start_ms + int(round(span * sub_idx / len(subtokens)))
            sub_end = start_ms + int(round(span * (sub_idx + 1) / len(subtokens)))
            cleaned_whisper.append((normalize_token(sub), sub_start, max(sub_start, sub_end)))

    if not cleaned_whisper:
        raise RuntimeError(
            "mlx-whisper returned zero recognized word tokens; refusing to fabricate interpolated timings"
        )

    canonical_norms = [tok.norm for tok in canonical]
    whisper_norms = [tok[0] for tok in cleaned_whisper]

    assigned: list[tuple[int, int] | None] = [None] * len(canonical)
    matched_equal_tokens = 0
    matcher = difflib.SequenceMatcher(None, canonical_norms, whisper_norms, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            matched_equal_tokens += i2 - i1
            for offset in range(i2 - i1):
                _, w_start, w_end = cleaned_whisper[j1 + offset]
                assigned[i1 + offset] = (w_start, w_end)
        elif tag == "replace" and (j2 - j1) > 0:
            if (i2 - i1) == (j2 - j1):
                for offset in range(i2 - i1):
                    _, w_start, w_end = cleaned_whisper[j1 + offset]
                    assigned[i1 + offset] = (w_start, w_end)
            else:
                span_start = cleaned_whisper[j1][1]
                span_end = max(span_start, cleaned_whisper[j2 - 1][2])
                count = i2 - i1
                for offset in range(count):
                    t0 = span_start + int(round((span_end - span_start) * offset / count))
                    t1 = span_start + int(round((span_end - span_start) * (offset + 1) / count))
                    assigned[i1 + offset] = (t0, max(t0, t1))

    match_ratio = matched_equal_tokens / len(canonical)
    if match_ratio < min_match_ratio:
        raise RuntimeError(
            f"Whisper alignment match ratio too low ({matched_equal_tokens}/{len(canonical)} = "
            f"{match_ratio:.2%} < {min_match_ratio:.0%}); refusing to emit unreliable timings"
        )

    # Interpolate any unmatched spans between nearest anchored timestamps.
    idx = 0
    total = len(assigned)
    while idx < total:
        if assigned[idx] is not None:
            idx += 1
            continue
        gap_start = idx
        while idx < total and assigned[idx] is None:
            idx += 1
        gap_end = idx

        left_ms = assigned[gap_start - 1][1] if gap_start > 0 and assigned[gap_start - 1] else 0
        right_ms = (
            assigned[gap_end][0]
            if gap_end < total and assigned[gap_end]
            else audio_duration_ms
        )
        if right_ms < left_ms:
            right_ms = left_ms
        gap_count = gap_end - gap_start
        for offset in range(gap_count):
            t0 = left_ms + int(round((right_ms - left_ms) * offset / gap_count))
            t1 = left_ms + int(round((right_ms - left_ms) * (offset + 1) / gap_count))
            assigned[gap_start + offset] = (t0, max(t0, t1))

    raw_output: list[dict[str, Any]] = []
    for i, tok in enumerate(canonical):
        span = assigned[i] or (0, 0)
        raw_output.append(
            {
                "index": i,
                "word": tok.word,
                "startMs": span[0],
                "endMs": span[1],
                "sentenceIndex": tok.sentence_index,
            }
        )

    return enforce_monotonic_word_timings(raw_output, audio_duration_ms)


def align_m4a_with_mlx_whisper(
    m4a_path: Path,
    segment_id: str,
    *,
    whisper_model: str = DEFAULT_WHISPER_MODEL,
    sentences: list[str] | None = None,
) -> dict[str, Any]:
    """
    Run local mlx-whisper word alignment DIRECTLY on the final .m4a file so timestamps
    include the exact AAC container framing and priming delay.
    """
    validate_segment_id(segment_id)
    if m4a_path.suffix.lower() != ".m4a":
        raise ValueError(
            f"Refusing to align non-.m4a input ({m4a_path.name}); transcode to .m4a first "
            "to avoid AAC encoder priming offset."
        )
    if not m4a_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {m4a_path}")

    try:
        import mlx_whisper  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "mlx_whisper is not installed in the active environment. Run via isolated uv:\n"
            "  uv run --python 3.12 --with mlx-whisper scripts/audio-en/pipeline.py --only-align <input.m4a>\n"
            "  (Behind a SOCKS proxy, also pass --with socksio.)"
        ) from exc

    audio_duration_ms = probe_audio_duration_ms(m4a_path)
    result = mlx_whisper.transcribe(
        str(m4a_path),
        path_or_hf_repo=whisper_model,
        word_timestamps=True,
        language="en",
    )

    segments = result.get("segments", [])
    whisper_words_with_sentence: list[dict[str, Any]] = []
    for seg_idx, seg in enumerate(segments):
        for w in seg.get("words", []) or []:
            entry = dict(w)
            entry["_sentenceIndex"] = seg_idx
            whisper_words_with_sentence.append(entry)

    if sentences:
        words = align_whisper_words_to_sentences(
            whisper_words_with_sentence,
            sentences,
            audio_duration_ms,
        )
    else:
        raw_words: list[dict[str, Any]] = []
        sentence_remap: dict[int, int] = {}
        for entry in whisper_words_with_sentence:
            tokens = tokenize_words(str(entry.get("word", "")))
            if not tokens:
                continue
            orig_sent = int(entry.get("_sentenceIndex", 0))
            if orig_sent not in sentence_remap:
                sentence_remap[orig_sent] = len(sentence_remap)
            contiguous_sent = sentence_remap[orig_sent]
            start_ms = max(0, int(round(float(entry.get("start", 0.0)) * 1000)))
            end_ms = max(start_ms, int(round(float(entry.get("end", start_ms / 1000.0)) * 1000)))
            span = max(0, end_ms - start_ms)
            for sub_idx, token in enumerate(tokens):
                sub_start = start_ms + int(round(span * sub_idx / len(tokens)))
                sub_end = start_ms + int(round(span * (sub_idx + 1) / len(tokens)))
                raw_words.append(
                    {
                        "word": token,
                        "startMs": sub_start,
                        "endMs": max(sub_start, sub_end),
                        "sentenceIndex": contiguous_sent,
                    }
                )
        if not raw_words:
            raise RuntimeError(f"mlx-whisper returned zero word timestamps for {m4a_path}")
        words = enforce_monotonic_word_timings(raw_words, audio_duration_ms)

    return {
        "segmentId": segment_id,
        "alignedOnFormat": "m4a",
        "audioDurationMs": audio_duration_ms,
        "aligner": "mlx-whisper",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "words": words,
    }


_KOKORO_PIPELINES: dict[str, Any] = {}


def get_kokoro_pipeline(lang_code: str = "a") -> Any:
    """Return a cached Kokoro KPipeline instance keyed by lang_code to avoid per-segment re-init."""
    cached = _KOKORO_PIPELINES.get(lang_code)
    if cached is not None:
        return cached
    try:
        from kokoro import KPipeline  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "Kokoro TTS dependencies (kokoro, soundfile, numpy) are not available. "
            "Run via isolated uv:\n"
            '  uv run --python 3.12 --with "torch<2.8" --with pip --with kokoro --with soundfile --with mlx-whisper --with numpy '
            "scripts/audio-en/pipeline.py --scripts-json <scripts.json> --out-dir <dir>\n"
            "  (Behind a SOCKS proxy, also pass --with socksio.)"
        ) from exc
    pipeline = KPipeline(lang_code=lang_code)
    _KOKORO_PIPELINES[lang_code] = pipeline
    return pipeline


def synthesize_wav_with_kokoro(
    text: str,
    wav_path: Path,
    *,
    voice: str = DEFAULT_VOICE,
    speed: float = 1.0,
    lang_code: str = "a",
) -> None:
    """Synthesize speech WAV locally using Kokoro-82M (via isolated uv run --with kokoro)."""
    try:
        import numpy as np  # type: ignore[import-not-found]
        import soundfile as sf  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "Kokoro TTS dependencies (kokoro, soundfile, numpy) are not available. "
            "Run via isolated uv:\n"
            '  uv run --python 3.12 --with "torch<2.8" --with pip --with kokoro --with soundfile --with mlx-whisper --with numpy '
            "scripts/audio-en/pipeline.py --scripts-json <scripts.json> --out-dir <dir>\n"
            "  (Behind a SOCKS proxy, also pass --with socksio.)"
        ) from exc

    pipeline = get_kokoro_pipeline(lang_code=lang_code)
    chunks: list[Any] = []
    for _, _, audio in pipeline(text, voice=voice, speed=speed):
        if audio is not None and len(audio) > 0:
            chunks.append(np.asarray(audio, dtype=np.float32))

    if not chunks:
        raise RuntimeError("Kokoro-82M generated empty audio output")

    combined = np.concatenate(chunks)
    sf.write(str(wav_path), combined, 24000, subtype="PCM_16")


def transcode_wav_to_m4a(
    wav_path: Path,
    m4a_path: Path,
    *,
    aac_codec: str = DEFAULT_AAC_CODEC,
    bitrate: str = DEFAULT_BITRATE,
) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found in PATH; required for WAV -> .m4a transcode")
    cmd = build_ffmpeg_transcode_cmd(
        wav_path,
        m4a_path,
        aac_codec=aac_codec,
        bitrate=bitrate,
    )
    subprocess.run(cmd, check=True)


def run_only_align(args: argparse.Namespace) -> int:
    input_m4a = Path(args.only_align)
    if input_m4a.suffix.lower() != ".m4a":
        print(
            f"error: --only-align requires an .m4a file (got {input_m4a.name}); "
            "transcode to .m4a first so alignment matches final AAC framing.",
            file=sys.stderr,
        )
        return 2

    if args.segment_id is not None:
        raw_segment_id = args.segment_id
    else:
        raw_segment_id = re.sub(r"[^a-z0-9]+", "-", input_m4a.stem.lower()).strip("-") or "en-clip"

    try:
        segment_id = validate_segment_id(raw_segment_id)
        out_dir = resolve_confined_segment_dir(Path(args.out_dir), segment_id)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    sentences: list[str] | None = None
    if args.sentences_json:
        loaded = json.loads(Path(args.sentences_json).read_text(encoding="utf-8"))
        if isinstance(loaded, dict) and isinstance(loaded.get("sentences"), list):
            sentences = [str(s) for s in loaded["sentences"]]
        elif isinstance(loaded, list):
            sentences = [str(s) for s in loaded]
        else:
            print("error: --sentences-json must be a JSON string array or object with 'sentences'", file=sys.stderr)
            return 2

    plan = {
        "mode": "only-align",
        "dryRun": bool(args.dry_run),
        "segmentId": segment_id,
        "inputM4a": str(input_m4a),
        "alignedOnFormat": "m4a",
        "whisperModel": args.whisper_model,
        "waveformBars": args.bars,
        "hasReferenceSentences": sentences is not None,
        "outputs": {
            "wordTimings": str(out_dir / "word_timings.json"),
            "waveform": str(out_dir / "waveform.json"),
        },
        "isolatedUvCommand": (
            f"uv run --python 3.12 --with mlx-whisper scripts/audio-en/pipeline.py "
            f"--only-align {input_m4a} --segment-id {segment_id} --out-dir {args.out_dir}"
        ),
        "proxyNote": "Behind a SOCKS proxy, also pass --with socksio.",
    }

    if args.dry_run:
        print(json.dumps(plan, indent=2, ensure_ascii=False))
        return 0

    out_dir.mkdir(parents=True, exist_ok=True)
    timings = align_m4a_with_mlx_whisper(
        input_m4a,
        segment_id,
        whisper_model=args.whisper_model,
        sentences=sentences,
    )
    bars = extract_waveform_bars(input_m4a, bar_count=args.bars)
    waveform = {
        "segmentId": segment_id,
        "barCount": len(bars),
        "audioDurationMs": timings["audioDurationMs"],
        "bars": bars,
    }

    (out_dir / "word_timings.json").write_text(
        json.dumps(timings, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    (out_dir / "waveform.json").write_text(
        json.dumps(waveform, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"aligned {segment_id}: {len(timings['words'])} words, {timings['audioDurationMs']}ms -> {out_dir}")
    return 0


def load_scripts(scripts_json_path: Path, segment_filter: set[str] | None) -> list[dict[str, Any]]:
    raw = json.loads(scripts_json_path.read_text(encoding="utf-8"))
    if isinstance(raw, dict) and isinstance(raw.get("segments"), list):
        scripts = raw["segments"]
    elif isinstance(raw, list):
        scripts = raw
    else:
        raise ValueError("scripts JSON must be a list of segments or an object containing 'segments'")

    if segment_filter:
        scripts = [s for s in scripts if s.get("id") in segment_filter]
    return scripts


def run_full_pipeline(args: argparse.Namespace) -> int:
    if not args.scripts_json:
        print(
            "error: specify --scripts-json <path> for full synthesis or --only-align <input.m4a> "
            "for align-only mode.",
            file=sys.stderr,
        )
        return 2

    scripts_path = Path(args.scripts_json)
    segment_filter = set(args.segment) if args.segment else None
    scripts = load_scripts(scripts_path, segment_filter)
    if not scripts:
        print("error: no matching segments found in scripts JSON", file=sys.stderr)
        return 2

    out_root = Path(args.out_dir)
    planned_segments: list[dict[str, Any]] = []
    resolved_seg_dirs: list[Path] = []

    for seg in scripts:
        raw_seg_id = seg.get("id") if isinstance(seg, dict) else None
        try:
            seg_id = validate_segment_id(raw_seg_id)
            seg_dir = resolve_confined_segment_dir(out_root, seg_id)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        tier = int(seg.get("tier", 2))
        speed = float(args.speed) if args.speed is not None else TIER_DEFAULT_SPEED.get(tier, 1.0)
        m4a_path = seg_dir / "audio.m4a"
        wav_placeholder = seg_dir / "source.wav"
        resolved_seg_dirs.append(seg_dir)

        planned_segments.append(
            {
                "segmentId": seg_id,
                "order": seg.get("order"),
                "tier": tier,
                "voice": args.voice,
                "speed": speed,
                "transcodeCmd": build_ffmpeg_transcode_cmd(
                    wav_placeholder,
                    m4a_path,
                    aac_codec=args.aac_codec,
                    bitrate=args.bitrate,
                ),
                "alignInput": str(m4a_path),
                "alignedOnFormat": "m4a",
                "outputs": {
                    "audio": str(m4a_path),
                    "wordTimings": str(seg_dir / "word_timings.json"),
                    "waveform": str(seg_dir / "waveform.json"),
                    "breakdown": str(seg_dir / "breakdown.json"),
                },
            }
        )

    if args.dry_run:
        summary = {
            "mode": "full-pipeline",
            "dryRun": True,
            "pipelineOrder": [
                "1. Kokoro-82M -> temporary WAV",
                f"2. ffmpeg -c:a {args.aac_codec} -b:a {args.bitrate} -movflags +faststart -> final audio.m4a",
                "3. mlx-whisper word alignment DIRECTLY on final audio.m4a -> word_timings.json (alignedOnFormat='m4a')",
                f"4. ffmpeg PCM decode on final audio.m4a -> {args.bars}-bar normalized waveform.json",
            ],
            "segmentCount": len(planned_segments),
            "whisperModel": args.whisper_model,
            "waveformBars": args.bars,
            "isolatedUvCommand": (
                'uv run --python 3.12 --with "torch<2.8" --with pip '
                "--with kokoro --with soundfile --with mlx-whisper --with numpy "
                f"scripts/audio-en/pipeline.py --scripts-json {scripts_path} --out-dir {out_root}"
            ),
            "proxyNote": "Behind a SOCKS proxy, also pass --with socksio.",
            "segments": planned_segments,
        }
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return 0

    for seg, plan_item, seg_dir in zip(scripts, planned_segments, resolved_seg_dirs):
        seg_id = plan_item["segmentId"]
        seg_dir.mkdir(parents=True, exist_ok=True)
        m4a_path = seg_dir / "audio.m4a"
        sentences = [str(s) for s in seg["sentences"]]
        full_text = " ".join(sentences)

        with tempfile.TemporaryDirectory(prefix=f"koe-en-{seg_id}-") as tmp_dir:
            wav_path = (seg_dir / "source.wav") if args.keep_wav else (Path(tmp_dir) / "source.wav")
            synthesize_wav_with_kokoro(
                full_text,
                wav_path,
                voice=args.voice,
                speed=plan_item["speed"],
            )
            transcode_wav_to_m4a(
                wav_path,
                m4a_path,
                aac_codec=args.aac_codec,
                bitrate=args.bitrate,
            )

        timings = align_m4a_with_mlx_whisper(
            m4a_path,
            seg_id,
            whisper_model=args.whisper_model,
            sentences=sentences,
        )
        bars = extract_waveform_bars(m4a_path, bar_count=args.bars)
        waveform = {
            "segmentId": seg_id,
            "barCount": len(bars),
            "audioDurationMs": timings["audioDurationMs"],
            "bars": bars,
        }
        breakdown = {
            "segmentId": seg_id,
            "sentences": sentences,
            "vocabNotes": seg["vocabNotes"],
            "linkingCues": seg["linkingCues"],
            "keywordCheck": seg["keywordCheck"],
        }

        (seg_dir / "word_timings.json").write_text(
            json.dumps(timings, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        (seg_dir / "waveform.json").write_text(
            json.dumps(waveform, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        (seg_dir / "breakdown.json").write_text(
            json.dumps(breakdown, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        print(
            f"generated {seg_id}: {len(timings['words'])} words, "
            f"{timings['audioDurationMs']}ms -> {seg_dir}"
        )

    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Offline EN audio pipeline for koe: Kokoro-82M WAV -> ffmpeg AAC .m4a -> "
            "mlx-whisper alignment on final .m4a -> static waveform bars."
        )
    )
    parser.add_argument(
        "--scripts-json",
        help="Path to exported EN seed scripts JSON (via pack-r2.mjs --export-scripts).",
    )
    parser.add_argument(
        "--only-align",
        metavar="INPUT_M4A",
        help="Skip TTS/transcode and align an existing .m4a file directly (P3 L3 podcast mode).",
    )
    parser.add_argument(
        "--segment-id",
        help="Segment ID to record in output JSON when using --only-align.",
    )
    parser.add_argument(
        "--sentences-json",
        help="Optional JSON file containing reference sentences for --only-align mode.",
    )
    parser.add_argument(
        "--segment",
        action="append",
        help="Filter to one or more specific segment IDs in full pipeline mode.",
    )
    parser.add_argument(
        "--out-dir",
        default=".local/en-artifacts",
        help="Local output directory for generated segment artifacts (default: .local/en-artifacts).",
    )
    parser.add_argument(
        "--voice",
        default=DEFAULT_VOICE,
        help=f"Kokoro-82M voice identifier (default: {DEFAULT_VOICE}).",
    )
    parser.add_argument(
        "--speed",
        type=float,
        default=None,
        help="Override Kokoro speech speed (default: tier-based 0.92 / 1.00 / 1.08).",
    )
    parser.add_argument(
        "--aac-codec",
        default=DEFAULT_AAC_CODEC,
        help=f"ffmpeg AAC encoder (default: {DEFAULT_AAC_CODEC}).",
    )
    parser.add_argument(
        "--bitrate",
        default=DEFAULT_BITRATE,
        help=f"ffmpeg audio bitrate (default: {DEFAULT_BITRATE}).",
    )
    parser.add_argument(
        "--whisper-model",
        default=DEFAULT_WHISPER_MODEL,
        help=f"mlx-whisper HuggingFace/local repo (default: {DEFAULT_WHISPER_MODEL}).",
    )
    parser.add_argument(
        "--bars",
        type=int,
        default=DEFAULT_WAVEFORM_BARS,
        help=f"Precomputed waveform bar count in [{MIN_WAVEFORM_BARS}, {MAX_WAVEFORM_BARS}] (default: {DEFAULT_WAVEFORM_BARS}).",
    )
    parser.add_argument(
        "--keep-wav",
        action="store_true",
        help="Retain intermediate source.wav alongside final audio.m4a for debugging.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print exact pipeline execution plan without synthesizing, aligning, or writing files.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.bars < MIN_WAVEFORM_BARS or args.bars > MAX_WAVEFORM_BARS:
        parser.error(f"--bars must be between {MIN_WAVEFORM_BARS} and {MAX_WAVEFORM_BARS}")

    if args.only_align:
        return run_only_align(args)
    return run_full_pipeline(args)


if __name__ == "__main__":
    raise SystemExit(main())
