import type {
  VoicePlayer,
  VoicePlayerSnapshot,
  VoiceProgressEvent,
} from "../platform/audio.ts";
import {
  normalizeWordToken,
  tokenizeWords,
  type EnVocabNote,
  type EnWordTimingsFile,
} from "./seed-schema.ts";

const WORD_TOKEN_SCAN_PATTERN = /[A-Za-z0-9]+(?:[.'’-][A-Za-z0-9]+)*/g;
const END_OF_SPEECH_GRACE_SEC = 0.35;
const FALLBACK_FRAME_INTERVAL_MS = 16;

export interface EnSyncedWord {
  readonly index: number;
  readonly word: string;
  readonly leadingPunct: string;
  readonly trailingPunct: string;
  readonly display: string;
  readonly normalized: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly sentenceIndex: number;
  readonly estimated: boolean;
}

export interface EnSentenceSpan {
  readonly sentenceIndex: number;
  readonly text: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly wordStartIndex: number;
  readonly wordEndIndex: number;
  readonly words: readonly EnSyncedWord[];
}

export interface EnWordTimeline {
  readonly segmentId: string;
  readonly durationSec: number;
  readonly source: "aligned" | "estimated";
  readonly words: readonly EnSyncedWord[];
  readonly sentences: readonly EnSentenceSpan[];
}

export interface BuildWordTimelineInput {
  readonly segmentId: string;
  readonly sentences: readonly string[];
  readonly durationSec: number;
  readonly timings?: EnWordTimingsFile | null;
}

interface RawSentenceToken {
  readonly word: string;
  readonly leadingPunct: string;
  readonly trailingPunct: string;
  readonly display: string;
  readonly normalized: string;
  readonly sentenceIndex: number;
}

function roundSec(seconds: number): number {
  return Math.max(0, Number(seconds.toFixed(3)));
}

/**
 * Extracts word tokens along with immediately adjacent punctuation so sentences
 * render as natural English prose while preserving 1-to-1 alignment with
 * `tokenizeWords()` and `word_timings.json`.
 */
function extractSentenceDisplayTokens(
  sentence: string,
  sentenceIndex: number,
): RawSentenceToken[] {
  const matches: Array<{
    readonly word: string;
    readonly start: number;
    readonly end: number;
  }> = [];

  WORD_TOKEN_SCAN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = WORD_TOKEN_SCAN_PATTERN.exec(sentence);
  while (match !== null) {
    matches.push({
      word: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
    match = WORD_TOKEN_SCAN_PATTERN.exec(sentence);
  }

  const tokens: RawSentenceToken[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i]!;
    const prevEnd = i > 0 ? matches[i - 1]!.end : 0;
    const nextStart =
      i + 1 < matches.length ? matches[i + 1]!.start : sentence.length;

    const betweenPrev = sentence.slice(prevEnd, current.start);
    const leadingMatch = /(\S+)$/.exec(betweenPrev);
    const leadingPunct =
      i === 0
        ? betweenPrev.trim()
        : /\s/.test(betweenPrev)
          ? (leadingMatch?.[1] ?? "")
          : "";

    const betweenNext = sentence.slice(current.end, nextStart);
    const trailingMatch = /^(\S+)/.exec(betweenNext);
    const trailingPunct =
      i === matches.length - 1
        ? betweenNext.trim()
        : /\s/.test(betweenNext)
          ? (trailingMatch?.[1] ?? "")
          : betweenNext;

    tokens.push({
      word: current.word,
      leadingPunct,
      trailingPunct,
      display: `${leadingPunct}${current.word}${trailingPunct}`,
      normalized: normalizeWordToken(current.word),
      sentenceIndex,
    });
  }

  return tokens;
}

function buildSentenceSpans(
  sentences: readonly string[],
  words: readonly EnSyncedWord[],
  totalDurationSec: number,
): EnSentenceSpan[] {
  const sentenceCount = Math.max(
    sentences.length,
    words.reduce((max, w) => Math.max(max, w.sentenceIndex + 1), 0),
  );
  const grouped: EnSyncedWord[][] = Array.from(
    { length: sentenceCount },
    () => [],
  );
  for (const w of words) {
    if (w.sentenceIndex >= 0 && w.sentenceIndex < grouped.length) {
      grouped[w.sentenceIndex]!.push(w);
    }
  }

  const spans: EnSentenceSpan[] = [];
  for (let s = 0; s < sentenceCount; s += 1) {
    const sentenceWords = grouped[s]!;
    const text =
      sentences[s] ?? sentenceWords.map((w) => w.display).join(" ");
    if (sentenceWords.length > 0) {
      const first = sentenceWords[0]!;
      const last = sentenceWords[sentenceWords.length - 1]!;
      spans.push({
        sentenceIndex: s,
        text,
        startSec: first.startSec,
        endSec: Math.max(first.startSec, last.endSec),
        wordStartIndex: first.index,
        wordEndIndex: last.index,
        words: sentenceWords,
      });
    } else {
      const sliceStart =
        sentenceCount > 0 ? (s / sentenceCount) * totalDurationSec : 0;
      const sliceEnd =
        sentenceCount > 0 ? ((s + 1) / sentenceCount) * totalDurationSec : 0;
      spans.push({
        sentenceIndex: s,
        text,
        startSec: roundSec(sliceStart),
        endSec: roundSec(sliceEnd),
        wordStartIndex: -1,
        wordEndIndex: -1,
        words: [],
      });
    }
  }
  return spans;
}

/**
 * Builds a unified word timeline from aligned `word_timings.json` when available,
 * or falls back to a deterministic estimated timing grid when offline/unaligned.
 */
export function buildWordTimeline(
  input: BuildWordTimelineInput,
): EnWordTimeline {
  const safeDuration =
    Number.isFinite(input.durationSec) && input.durationSec > 0
      ? input.durationSec
      : 1;

  const displayTokens: RawSentenceToken[] = [];
  for (let s = 0; s < input.sentences.length; s += 1) {
    displayTokens.push(...extractSentenceDisplayTokens(input.sentences[s]!, s));
  }

  if (input.timings && input.timings.words.length > 0) {
    const alignedWords = input.timings.words;
    const canAttachPunct = displayTokens.length === alignedWords.length;
    const syncedWords: EnSyncedWord[] = alignedWords.map((tw, idx) => {
      const displayToken = canAttachPunct ? displayTokens[idx] : undefined;
      const leadingPunct = displayToken?.leadingPunct ?? "";
      const trailingPunct = displayToken?.trailingPunct ?? "";
      const startSec = roundSec(tw.startMs / 1000);
      const endSec = Math.max(startSec, roundSec(tw.endMs / 1000));
      return {
        index: idx,
        word: tw.word,
        leadingPunct,
        trailingPunct,
        display: `${leadingPunct}${tw.word}${trailingPunct}`,
        normalized: normalizeWordToken(tw.word),
        startSec,
        endSec,
        sentenceIndex: tw.sentenceIndex,
        estimated: false,
      };
    });

    const lastEnd = syncedWords[syncedWords.length - 1]?.endSec ?? 0;
    const totalDurationSec = Math.max(
      safeDuration,
      roundSec(input.timings.audioDurationMs / 1000),
      lastEnd,
    );

    return {
      segmentId: input.segmentId,
      durationSec: totalDurationSec,
      source: "aligned",
      words: syncedWords,
      sentences: buildSentenceSpans(
        input.sentences,
        syncedWords,
        totalDurationSec,
      ),
    };
  }

  // Deterministic estimated timing grid for offline / pre-alignment segments.
  const tokenCount = displayTokens.length;
  if (tokenCount === 0) {
    return {
      segmentId: input.segmentId,
      durationSec: safeDuration,
      source: "estimated",
      words: [],
      sentences: buildSentenceSpans(input.sentences, [], safeDuration),
    };
  }

  const sentenceBoundaryCount = Math.max(0, input.sentences.length - 1);
  const pausePerBoundary =
    sentenceBoundaryCount > 0
      ? Math.min(0.35, (safeDuration * 0.12) / sentenceBoundaryCount)
      : 0;
  const speakingBudget = Math.max(
    0.5,
    safeDuration - pausePerBoundary * sentenceBoundaryCount,
  );

  const weights = displayTokens.map((t) => Math.max(2, t.word.length) + 1.5);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);

  const syncedWords: EnSyncedWord[] = [];
  let cursor = 0;

  for (let i = 0; i < tokenCount; i += 1) {
    const token = displayTokens[i]!;
    if (i > 0 && token.sentenceIndex !== displayTokens[i - 1]!.sentenceIndex) {
      cursor += pausePerBoundary;
    }
    const wordSpan = (weights[i]! / totalWeight) * speakingBudget;
    const startSec = roundSec(Math.min(safeDuration, cursor));
    cursor += wordSpan;
    const rawEnd =
      i === tokenCount - 1 ? safeDuration : Math.min(safeDuration, cursor);
    const endSec = Math.max(startSec, roundSec(rawEnd));

    syncedWords.push({
      index: i,
      word: token.word,
      leadingPunct: token.leadingPunct,
      trailingPunct: token.trailingPunct,
      display: token.display,
      normalized: token.normalized,
      startSec,
      endSec,
      sentenceIndex: token.sentenceIndex,
      estimated: true,
    });
  }

  return {
    segmentId: input.segmentId,
    durationSec: safeDuration,
    source: "estimated",
    words: syncedWords,
    sentences: buildSentenceSpans(input.sentences, syncedWords, safeDuration),
  };
}

/**
 * Binary-searches the active word index for a playback timestamp (seconds).
 * Returns `-1` before the first word starts or well past the final word.
 * Holds the most recently started word across tiny inter-word alignment gaps
 * so highlighting never flickers off between adjacent words.
 */
export function findActiveWordIndex(
  words: readonly EnSyncedWord[],
  timeSec: number,
): number {
  const count = words.length;
  if (count === 0 || !Number.isFinite(timeSec) || timeSec < 0) {
    return -1;
  }
  if (timeSec < words[0]!.startSec) {
    return -1;
  }

  let low = 0;
  let high = count - 1;
  let best = 0;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (words[mid]!.startSec <= timeSec) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (
    best === count - 1 &&
    timeSec > words[best]!.endSec + END_OF_SPEECH_GRACE_SEC
  ) {
    return -1;
  }

  return best;
}

/**
 * Normalizes a word or phrase into a stable kebab-case lemma key suitable for
 * `en:vocab:<normalized_lemma>` entity IDs.
 */
export function normalizeVocabLemma(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9\s-]+/g, " ")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned;
}

/**
 * Builds the canonical sync entity ID for an EN vocabulary entry:
 * `en:vocab:<normalized_lemma>`.
 */
export function buildEnVocabEntityId(wordOrLemma: string): string {
  const normalized = normalizeVocabLemma(wordOrLemma);
  if (normalized.length === 0) {
    throw new RangeError(
      `Cannot build en:vocab entity_id from empty word "${wordOrLemma}"`,
    );
  }
  return `en:vocab:${normalized}`;
}

/**
 * Maps every word index belonging to a curated `EnVocabNote` (including
 * multi-word chunks like "from scratch" or "bust the cache") to that note.
 */
export function matchVocabNotesToWords(
  words: readonly EnSyncedWord[],
  vocabNotes: readonly EnVocabNote[],
): ReadonlyMap<number, EnVocabNote> {
  const matched = new Map<number, EnVocabNote>();
  if (words.length === 0 || vocabNotes.length === 0) {
    return matched;
  }

  const parsedNotes = vocabNotes
    .map((note) => ({
      note,
      tokens: tokenizeWords(note.word)
        .map((t) => normalizeWordToken(t))
        .filter((t) => t.length > 0),
    }))
    .filter((item) => item.tokens.length > 0)
    // Match longer multi-word phrases first so single-word matches don't shadow them.
    .sort((a, b) => b.tokens.length - a.tokens.length);

  for (const { note, tokens } of parsedNotes) {
    const len = tokens.length;
    for (let i = 0; i <= words.length - len; i += 1) {
      const sentenceIdx = words[i]!.sentenceIndex;
      let allMatch = true;
      for (let j = 0; j < len; j += 1) {
        const w = words[i + j]!;
        if (w.sentenceIndex !== sentenceIdx || w.normalized !== tokens[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        for (let j = 0; j < len; j += 1) {
          if (!matched.has(i + j)) {
            matched.set(i + j, note);
          }
        }
      }
    }
  }

  return matched;
}

export interface WordSyncEngineOptions {
  readonly timeline: EnWordTimeline;
  readonly onActiveWordChange: (
    wordIndex: number,
    sentenceIndex: number,
  ) => void;
  readonly onInterpolatedTime?: (timeSec: number) => void;
  readonly now?: () => number;
  readonly scheduleFrame?: (callback: (timestampMs: number) => void) => number;
  readonly cancelFrame?: (handle: number) => void;
}

interface FrameScheduler {
  readonly schedule: (callback: (timestampMs: number) => void) => number;
  readonly cancel: (handle: number) => void;
}

function resolveDefaultFrameScheduler(now: () => number): FrameScheduler {
  const g = globalThis as {
    requestAnimationFrame?: (cb: (ts: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  if (
    typeof g.requestAnimationFrame === "function" &&
    typeof g.cancelAnimationFrame === "function"
  ) {
    const raf = g.requestAnimationFrame.bind(globalThis);
    const caf = g.cancelAnimationFrame.bind(globalThis);
    return {
      schedule: (cb) => raf(cb),
      cancel: (id) => caf(id),
    };
  }
  return {
    schedule: (cb) =>
      setTimeout(() => {
        cb(now());
      }, FALLBACK_FRAME_INTERVAL_MS) as unknown as number,
    cancel: (id) => {
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    },
  };
}

function defaultNowMs(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

/**
 * Client-side word-highlight interpolation engine.
 *
 * Bridges NSH `AudioPlayer`'s ~250ms (4 Hz) `progress` anchors with smooth
 * `requestAnimationFrame` (or timer fallback) client interpolation, firing
 * `onActiveWordChange` STRICTLY when `activeWordIndex` actually changes.
 */
export class WordSyncEngine {
  private timeline: EnWordTimeline;
  private readonly onActiveWordChange: (
    wordIndex: number,
    sentenceIndex: number,
  ) => void;
  private readonly onInterpolatedTime?: (timeSec: number) => void;
  private readonly now: () => number;
  private readonly scheduleFrame: (cb: (ts: number) => void) => number;
  private readonly cancelFrame: (id: number) => void;

  private anchorMediaSec = 0;
  private anchorWallMs: number;
  private rate = 1.0;
  private running = false;
  private frameHandle: number | null = null;
  private activeWordIndex = -1;
  private activeSentenceIndex = -1;
  private disposed = false;

  constructor(options: WordSyncEngineOptions) {
    this.timeline = options.timeline;
    this.onActiveWordChange = options.onActiveWordChange;
    this.onInterpolatedTime = options.onInterpolatedTime;
    this.now = options.now ?? defaultNowMs;

    if (options.scheduleFrame && options.cancelFrame) {
      this.scheduleFrame = options.scheduleFrame;
      this.cancelFrame = options.cancelFrame;
    } else {
      const resolved = resolveDefaultFrameScheduler(this.now);
      this.scheduleFrame = options.scheduleFrame ?? resolved.schedule;
      this.cancelFrame = options.cancelFrame ?? resolved.cancel;
    }

    this.anchorWallMs = this.now();
  }

  getTimeline(): EnWordTimeline {
    return this.timeline;
  }

  getActiveWordIndex(): number {
    return this.activeWordIndex;
  }

  getActiveSentenceIndex(): number {
    return this.activeSentenceIndex;
  }

  isRunning(): boolean {
    return this.running;
  }

  hasScheduledFrame(): boolean {
    return this.frameHandle !== null;
  }

  getInterpolatedTimeSec(): number {
    if (!this.running) {
      return this.clampTime(this.anchorMediaSec);
    }
    const elapsedSec = Math.max(0, (this.now() - this.anchorWallMs) / 1000);
    return this.clampTime(this.anchorMediaSec + elapsedSec * this.rate);
  }

  setTimeline(nextTimeline: EnWordTimeline): void {
    if (this.disposed) {
      return;
    }
    this.timeline = nextTimeline;
    const timeSec = this.getInterpolatedTimeSec();
    if (this.running || this.activeWordIndex !== -1) {
      this.evaluateAtTime(timeSec);
    }
  }

  setRate(rate: number): void {
    if (this.disposed || !Number.isFinite(rate) || rate <= 0) {
      return;
    }
    // Re-anchor at current interpolated time before changing playback speed
    // so changing 1.0x <-> 0.85x mid-playback produces zero highlight jump.
    if (this.running) {
      this.anchorMediaSec = this.getInterpolatedTimeSec();
      this.anchorWallMs = this.now();
    }
    this.rate = rate;
  }

  /**
   * Updates the playback anchor from a ~250ms `AudioPlayer` progress event.
   */
  syncAnchor(mediaTimeSec: number, rate?: number): void {
    if (this.disposed) {
      return;
    }
    if (rate !== undefined && Number.isFinite(rate) && rate > 0) {
      this.rate = rate;
    }
    this.anchorMediaSec = this.clampTime(mediaTimeSec);
    this.anchorWallMs = this.now();
    this.evaluateAtTime(this.anchorMediaSec);
  }

  start(mediaTimeSec?: number, rate?: number): void {
    if (this.disposed) {
      return;
    }
    if (rate !== undefined && Number.isFinite(rate) && rate > 0) {
      this.rate = rate;
    }
    if (mediaTimeSec !== undefined) {
      this.anchorMediaSec = this.clampTime(mediaTimeSec);
    }
    this.anchorWallMs = this.now();
    this.running = true;
    this.evaluateAtTime(this.anchorMediaSec);
    this.scheduleNextFrame();
  }

  pause(mediaTimeSec?: number): void {
    if (this.disposed) {
      return;
    }
    const resolvedTime =
      mediaTimeSec !== undefined
        ? this.clampTime(mediaTimeSec)
        : this.getInterpolatedTimeSec();
    this.running = false;
    this.clearScheduledFrame();
    this.anchorMediaSec = resolvedTime;
    this.anchorWallMs = this.now();
    this.evaluateAtTime(resolvedTime);
  }

  seek(mediaTimeSec: number): void {
    if (this.disposed) {
      return;
    }
    this.anchorMediaSec = this.clampTime(mediaTimeSec);
    this.anchorWallMs = this.now();
    this.evaluateAtTime(this.anchorMediaSec);
  }

  stop(): void {
    if (this.disposed) {
      return;
    }
    this.running = false;
    this.clearScheduledFrame();
    this.anchorMediaSec = 0;
    this.anchorWallMs = this.now();
    this.emitWordIndex(-1);
  }

  /**
   * Manually advances one interpolation step (useful in deterministic tests).
   */
  tick(): number {
    if (this.disposed) {
      return this.activeWordIndex;
    }
    const timeSec = this.getInterpolatedTimeSec();
    this.evaluateAtTime(timeSec);
    return this.activeWordIndex;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.running = false;
    this.clearScheduledFrame();
    this.disposed = true;
  }

  private clampTime(seconds: number): number {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return 0;
    }
    return Math.min(this.timeline.durationSec, seconds);
  }

  private evaluateAtTime(timeSec: number): void {
    this.onInterpolatedTime?.(timeSec);
    const nextIdx = findActiveWordIndex(this.timeline.words, timeSec);
    this.emitWordIndex(nextIdx);
  }

  private emitWordIndex(nextIdx: number): void {
    if (nextIdx === this.activeWordIndex) {
      return;
    }
    this.activeWordIndex = nextIdx;
    this.activeSentenceIndex =
      nextIdx >= 0 ? (this.timeline.words[nextIdx]?.sentenceIndex ?? -1) : -1;
    this.onActiveWordChange(this.activeWordIndex, this.activeSentenceIndex);
  }

  private scheduleNextFrame(): void {
    if (this.disposed || !this.running || this.frameHandle !== null) {
      return;
    }
    this.frameHandle = this.scheduleFrame(() => {
      this.frameHandle = null;
      if (this.disposed || !this.running) {
        return;
      }
      const timeSec = this.getInterpolatedTimeSec();
      this.evaluateAtTime(timeSec);
      if (this.running && !this.disposed) {
        this.scheduleNextFrame();
      }
    });
  }

  private clearScheduledFrame(): void {
    if (this.frameHandle !== null) {
      const handle = this.frameHandle;
      this.frameHandle = null;
      try {
        this.cancelFrame(handle);
      } catch {
        // Ignore teardown timer cancellation errors.
      }
    }
  }
}

export function createWordSyncEngine(
  options: WordSyncEngineOptions,
): WordSyncEngine {
  return new WordSyncEngine(options);
}

export interface BindWordSyncOptions {
  /**
   * Returns true ONLY when `src` belongs to the active EN reveal segment so
   * JA audio or stale segments can never drive EN word highlighting.
   */
  readonly isActiveSource: (src: string | null) => boolean;
  readonly getPlaybackRate?: () => number;
  readonly onPlaybackTime?: (timeSec: number) => void;
  readonly onPlaybackEnd?: () => void;
  readonly onPlaybackError?: () => void;
}

/**
 * Binds a `WordSyncEngine` to a shared `VoicePlayer`, strictly filtered by
 * `isActiveSource(src)`. Returns a single `dispose()` cleanup callback that
 * unsubscribes all listeners and cancels any pending animation frame.
 */
export function bindWordSyncToVoicePlayer(
  engine: WordSyncEngine,
  voicePlayer: VoicePlayer,
  options: BindWordSyncOptions,
): () => void {
  const resolveRate = (): number =>
    options.getPlaybackRate?.() ?? voicePlayer.rate ?? 1.0;

  // R2: Remember the active owned EN source observed during loading/playing so
  // even if an earlier `voicePlayer.onError` listener (e.g. `EnStore`) clears
  // playback ownership synchronously in the same error dispatch, this binding
  // still delivers `onPlaybackError()` reliably without leaking JA errors.
  let trackedOwnedSrc: string | null = options.isActiveSource(voicePlayer.src)
    ? voicePlayer.src
    : null;

  const unsubProgress = voicePlayer.onProgress((event: VoiceProgressEvent) => {
    if (!options.isActiveSource(event.src)) {
      return;
    }
    trackedOwnedSrc = event.src;
    engine.syncAnchor(event.currentTime, resolveRate());
    options.onPlaybackTime?.(event.currentTime);
  });

  const unsubState = voicePlayer.onStateChange(
    (snapshot: VoicePlayerSnapshot) => {
      if (!options.isActiveSource(snapshot.src)) {
        if (snapshot.src !== null && snapshot.src !== trackedOwnedSrc) {
          trackedOwnedSrc = null;
        }
        if (engine.isRunning()) {
          engine.pause();
        }
        return;
      }
      if (snapshot.state === "loading" || snapshot.state === "playing") {
        trackedOwnedSrc = snapshot.src;
      }
      if (snapshot.state === "playing") {
        engine.start(snapshot.currentTime, resolveRate());
      } else if (snapshot.state === "paused") {
        engine.pause(snapshot.currentTime);
      } else if (snapshot.state === "ended" || snapshot.state === "idle") {
        if (snapshot.state === "ended") {
          trackedOwnedSrc = null;
        }
        engine.stop();
      }
    },
  );

  const unsubEnd = voicePlayer.onEnd((src) => {
    const matches =
      options.isActiveSource(src) ||
      (trackedOwnedSrc !== null && src === trackedOwnedSrc);
    if (!matches) {
      return;
    }
    trackedOwnedSrc = null;
    engine.stop();
    options.onPlaybackEnd?.();
  });

  const unsubError = voicePlayer.onError((_error, src) => {
    const matches =
      options.isActiveSource(src) ||
      (src !== null && trackedOwnedSrc !== null && src === trackedOwnedSrc);
    if (!matches) {
      return;
    }
    trackedOwnedSrc = null;
    engine.stop();
    options.onPlaybackError?.();
  });

  return () => {
    trackedOwnedSrc = null;
    unsubProgress();
    unsubState();
    unsubEnd();
    unsubError();
    engine.dispose();
  };
}
