import type { EnSentenceSpan } from "./word-sync.ts";

export const EN_WHISPER_PAUSE_MS = 3000 as const;
export const EN_WHISPER_DEFAULT_TICK_MS = 50 as const;

const MIN_SILENT_SENTENCE_MS = 900;
const SENTENCE_END_TOLERANCE_SEC = 0.04;

export type WhisperShadowingPhase =
  | "idle"
  | "playing_sentence"
  | "pause_countdown"
  | "paused"
  | "completed";

export interface WhisperShadowingState {
  readonly active: boolean;
  readonly phase: WhisperShadowingPhase;
  readonly sentenceIndex: number;
  readonly totalSentences: number;
  readonly pauseDurationMs: number;
  readonly pauseRemainingMs: number;
  readonly pauseProgress: number;
  readonly sentenceDurationMs: number;
  readonly sentenceRemainingMs: number;
  readonly silentFallback: boolean;
  readonly pausedFromPhase: "playing_sentence" | "pause_countdown" | null;
}

export interface WhisperShadowingOptions {
  readonly sentences: readonly EnSentenceSpan[];
  readonly hasAudio: boolean;
  readonly pauseDurationMs?: number;
  readonly tickIntervalMs?: number;
  readonly silentSentenceDurationMs?: number;
  readonly getPlaybackRate?: () => number;
  readonly onPlaySentence: (sentence: EnSentenceSpan) => void | Promise<void>;
  readonly onPauseAudio: () => void;
  readonly onStateChange: (state: WhisperShadowingState) => void;
  readonly now?: () => number;
  readonly setTimer?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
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

function createInitialState(
  totalSentences: number,
  pauseDurationMs: number,
  silentFallback: boolean,
): WhisperShadowingState {
  return {
    active: false,
    phase: "idle",
    sentenceIndex: 0,
    totalSentences,
    pauseDurationMs,
    pauseRemainingMs: pauseDurationMs,
    pauseProgress: 0,
    sentenceDurationMs: 0,
    sentenceRemainingMs: 0,
    silentFallback,
    pausedFromPhase: null,
  };
}

/**
 * Low-pressure sentence-by-sentence whisper shadowing loop (Q4 Scheme A).
 *
 * Cycle per sentence:
 *   1. Play sentence audio (or gentle silent reading timer when offline/muted)
 *   2. Automatically pause for a 3-second silent shadowing gap with progress bar
 *      (zero microphone permissions, zero recording, zero scoring)
 *   3. Advance automatically to the next sentence until completion.
 *
 * All timers are rigorously tracked and cancelled on pause, skip, stop,
 * segment switch, word click, or component unmount.
 */
export class WhisperShadowingController {
  private sentences: readonly EnSentenceSpan[];
  private hasAudio: boolean;
  private readonly pauseDurationMs: number;
  private readonly tickIntervalMs: number;
  private readonly silentSentenceDurationOverrideMs?: number;
  private readonly getPlaybackRate: () => number;
  private readonly onPlaySentence: (
    sentence: EnSentenceSpan,
  ) => void | Promise<void>;
  private readonly onPauseAudio: () => void;
  private readonly onStateChange: (state: WhisperShadowingState) => void;
  private readonly now: () => number;
  private readonly setTimer: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private state: WhisperShadowingState;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private runSeq = 0;
  private phaseDeadlineMs = 0;
  private disposed = false;

  constructor(options: WhisperShadowingOptions) {
    this.sentences = options.sentences;
    this.hasAudio = options.hasAudio;
    this.pauseDurationMs = Math.max(
      100,
      Math.round(options.pauseDurationMs ?? EN_WHISPER_PAUSE_MS),
    );
    this.tickIntervalMs = Math.max(
      10,
      Math.round(options.tickIntervalMs ?? EN_WHISPER_DEFAULT_TICK_MS),
    );
    this.silentSentenceDurationOverrideMs = options.silentSentenceDurationMs;
    this.getPlaybackRate = options.getPlaybackRate ?? (() => 1.0);
    this.onPlaySentence = options.onPlaySentence;
    this.onPauseAudio = options.onPauseAudio;
    this.onStateChange = options.onStateChange;
    this.now = options.now ?? defaultNowMs;
    this.setTimer =
      options.setTimer ?? ((cb, delay) => setTimeout(cb, delay));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle));

    this.state = createInitialState(
      this.sentences.length,
      this.pauseDurationMs,
      !this.hasAudio,
    );
  }

  getState(): WhisperShadowingState {
    return this.state;
  }

  hasActiveTimers(): boolean {
    return this.activeTimer !== null;
  }

  setSegmentContext(
    sentences: readonly EnSentenceSpan[],
    hasAudio: boolean,
  ): void {
    if (this.disposed) {
      return;
    }
    this.stop();
    this.sentences = sentences;
    this.hasAudio = hasAudio;
    this.emitState(
      createInitialState(
        this.sentences.length,
        this.pauseDurationMs,
        !this.hasAudio,
      ),
    );
  }

  start(fromSentenceIndex = 0): void {
    if (this.disposed || this.sentences.length === 0) {
      return;
    }
    const clampedIndex = Math.max(
      0,
      Math.min(this.sentences.length - 1, Math.floor(fromSentenceIndex)),
    );
    this.cancelActiveTimer();
    this.runSeq += 1;
    this.beginSentence(clampedIndex, this.runSeq, !this.hasAudio);
  }

  pause(): void {
    if (this.disposed || !this.state.active) {
      return;
    }
    if (
      this.state.phase !== "playing_sentence" &&
      this.state.phase !== "pause_countdown"
    ) {
      return;
    }

    const fromPhase = this.state.phase;
    const remainingMs = Math.max(0, this.phaseDeadlineMs - this.now());
    this.cancelActiveTimer();
    this.runSeq += 1;
    this.onPauseAudio();

    if (fromPhase === "pause_countdown") {
      const clampedRemaining = Math.min(this.pauseDurationMs, remainingMs);
      this.emitState({
        ...this.state,
        active: true,
        phase: "paused",
        pausedFromPhase: "pause_countdown",
        pauseRemainingMs: clampedRemaining,
        pauseProgress: Math.max(
          0,
          Math.min(1, 1 - clampedRemaining / this.pauseDurationMs),
        ),
      });
    } else {
      this.emitState({
        ...this.state,
        active: true,
        phase: "paused",
        pausedFromPhase: "playing_sentence",
        sentenceRemainingMs: Math.min(
          this.state.sentenceDurationMs,
          remainingMs,
        ),
      });
    }
  }

  resume(): void {
    if (this.disposed || this.state.phase !== "paused") {
      return;
    }
    const nextSeq = ++this.runSeq;
    if (this.state.pausedFromPhase === "pause_countdown") {
      const remaining = Math.max(10, this.state.pauseRemainingMs);
      this.beginPauseCountdown(this.state.sentenceIndex, nextSeq, remaining);
      return;
    }
    this.beginSentence(
      this.state.sentenceIndex,
      nextSeq,
      this.state.silentFallback,
    );
  }

  togglePause(): void {
    if (this.state.phase === "paused") {
      this.resume();
    } else if (this.state.active) {
      this.pause();
    }
  }

  skipPause(): void {
    if (
      this.disposed ||
      (this.state.phase !== "pause_countdown" &&
        !(
          this.state.phase === "paused" &&
          this.state.pausedFromPhase === "pause_countdown"
        ))
    ) {
      return;
    }
    this.cancelActiveTimer();
    const nextSeq = ++this.runSeq;
    this.advanceAfterPause(this.state.sentenceIndex, nextSeq);
  }

  /**
   * Called by audio progress / word-sync loop while audio is playing.
   * Automatically pauses audio and starts the 3s silent shadowing gap once
   * the active sentence finishes.
   */
  notifyMediaTime(currentTimeSec: number): void {
    if (
      this.disposed ||
      this.state.phase !== "playing_sentence" ||
      this.state.silentFallback
    ) {
      return;
    }
    const sentence = this.sentences[this.state.sentenceIndex];
    if (!sentence) {
      return;
    }
    if (currentTimeSec >= sentence.endSec - SENTENCE_END_TOLERANCE_SEC) {
      this.cancelActiveTimer();
      const nextSeq = ++this.runSeq;
      this.onPauseAudio();
      this.beginPauseCountdown(
        this.state.sentenceIndex,
        nextSeq,
        this.pauseDurationMs,
      );
    }
  }

  /**
   * Called when underlying audio reaches end-of-file during sentence playback.
   */
  notifyAudioEnded(): void {
    if (
      this.disposed ||
      this.state.phase !== "playing_sentence" ||
      this.state.silentFallback
    ) {
      return;
    }
    this.cancelActiveTimer();
    const nextSeq = ++this.runSeq;
    this.beginPauseCountdown(
      this.state.sentenceIndex,
      nextSeq,
      this.pauseDurationMs,
    );
  }

  /**
   * Gracefully falls back to silent sentence countdown if audio fails mid-loop.
   */
  notifyAudioError(): void {
    if (this.disposed || this.state.phase !== "playing_sentence") {
      return;
    }
    this.cancelActiveTimer();
    const nextSeq = ++this.runSeq;
    this.beginSentence(this.state.sentenceIndex, nextSeq, true);
  }

  stop(options: { readonly keepCompleted?: boolean } = {}): void {
    this.cancelActiveTimer();
    this.runSeq += 1;
    const wasActive = this.state.active;
    if (wasActive) {
      this.onPauseAudio();
    }
    if (
      this.disposed ||
      (options.keepCompleted && this.state.phase === "completed")
    ) {
      return;
    }
    if (this.state.phase !== "idle" || this.state.active) {
      this.emitState(
        createInitialState(
          this.sentences.length,
          this.pauseDurationMs,
          !this.hasAudio,
        ),
      );
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.cancelActiveTimer();
    this.runSeq += 1;
    const wasActive = this.state.active;
    this.disposed = true;
    if (wasActive) {
      try {
        this.onPauseAudio();
      } catch {
        // Ignore teardown audio pause errors.
      }
    }
  }

  private computeSentenceDurationMs(
    sentence: EnSentenceSpan,
    silentFallback: boolean,
  ): number {
    if (silentFallback && this.silentSentenceDurationOverrideMs !== undefined) {
      return Math.max(50, Math.round(this.silentSentenceDurationOverrideMs));
    }
    const rate = Math.max(0.5, this.getPlaybackRate());
    const rawSpanSec = Math.max(0.8, sentence.endSec - sentence.startSec);
    return Math.max(MIN_SILENT_SENTENCE_MS, Math.round((rawSpanSec / rate) * 1000));
  }

  private beginSentence(
    sentenceIndex: number,
    seq: number,
    silentFallback: boolean,
  ): void {
    const sentence = this.sentences[sentenceIndex];
    if (!sentence || this.disposed || seq !== this.runSeq) {
      return;
    }

    const durationMs = this.computeSentenceDurationMs(sentence, silentFallback);
    this.phaseDeadlineMs = this.now() + durationMs;

    this.emitState({
      active: true,
      phase: "playing_sentence",
      sentenceIndex,
      totalSentences: this.sentences.length,
      pauseDurationMs: this.pauseDurationMs,
      pauseRemainingMs: this.pauseDurationMs,
      pauseProgress: 0,
      sentenceDurationMs: durationMs,
      sentenceRemainingMs: durationMs,
      silentFallback,
      pausedFromPhase: null,
    });

    if (!silentFallback) {
      try {
        const playResult = this.onPlaySentence(sentence);
        if (playResult && typeof (playResult as Promise<void>).catch === "function") {
          void (playResult as Promise<void>).catch(() => {
            if (!this.disposed && seq === this.runSeq) {
              this.notifyAudioError();
            }
          });
        }
      } catch {
        this.beginSentence(sentenceIndex, seq, true);
        return;
      }

      // Safety fallback timer in case an audio stream stalls past sentence end.
      const safetyDelayMs = durationMs + 400;
      this.activeTimer = this.setTimer(() => {
        this.activeTimer = null;
        if (this.disposed || seq !== this.runSeq) {
          return;
        }
        this.onPauseAudio();
        this.beginPauseCountdown(sentenceIndex, seq, this.pauseDurationMs);
      }, safetyDelayMs);
      return;
    }

    // Silent / offline mode: tick smoothly through the sentence reading window,
    // then transition automatically to the 3s silent shadowing gap.
    const scheduleSilentTick = (): void => {
      if (this.disposed || seq !== this.runSeq) {
        return;
      }
      const remaining = Math.max(0, this.phaseDeadlineMs - this.now());
      if (remaining <= 0) {
        this.beginPauseCountdown(sentenceIndex, seq, this.pauseDurationMs);
        return;
      }
      this.emitState({
        ...this.state,
        sentenceRemainingMs: remaining,
      });
      this.activeTimer = this.setTimer(() => {
        this.activeTimer = null;
        scheduleSilentTick();
      }, Math.min(this.tickIntervalMs, remaining));
    };

    this.activeTimer = this.setTimer(() => {
      this.activeTimer = null;
      scheduleSilentTick();
    }, Math.min(this.tickIntervalMs, durationMs));
  }

  private beginPauseCountdown(
    sentenceIndex: number,
    seq: number,
    remainingMs: number,
  ): void {
    if (this.disposed || seq !== this.runSeq) {
      return;
    }
    const clampedRemaining = Math.max(
      0,
      Math.min(this.pauseDurationMs, remainingMs),
    );
    this.phaseDeadlineMs = this.now() + clampedRemaining;

    this.emitState({
      ...this.state,
      active: true,
      phase: "pause_countdown",
      sentenceIndex,
      pauseDurationMs: this.pauseDurationMs,
      pauseRemainingMs: clampedRemaining,
      pauseProgress: Math.max(
        0,
        Math.min(1, 1 - clampedRemaining / this.pauseDurationMs),
      ),
      sentenceRemainingMs: 0,
      pausedFromPhase: null,
    });

    if (clampedRemaining <= 0) {
      this.advanceAfterPause(sentenceIndex, seq);
      return;
    }

    const schedulePauseTick = (): void => {
      if (this.disposed || seq !== this.runSeq) {
        return;
      }
      const remaining = Math.max(0, this.phaseDeadlineMs - this.now());
      if (remaining <= 0) {
        this.advanceAfterPause(sentenceIndex, seq);
        return;
      }
      this.emitState({
        ...this.state,
        pauseRemainingMs: remaining,
        pauseProgress: Math.max(
          0,
          Math.min(1, 1 - remaining / this.pauseDurationMs),
        ),
      });
      this.activeTimer = this.setTimer(() => {
        this.activeTimer = null;
        schedulePauseTick();
      }, Math.min(this.tickIntervalMs, remaining));
    };

    this.activeTimer = this.setTimer(() => {
      this.activeTimer = null;
      schedulePauseTick();
    }, Math.min(this.tickIntervalMs, clampedRemaining));
  }

  private advanceAfterPause(sentenceIndex: number, seq: number): void {
    if (this.disposed || seq !== this.runSeq) {
      return;
    }
    const nextSentenceIndex = sentenceIndex + 1;
    if (nextSentenceIndex < this.sentences.length) {
      this.beginSentence(nextSentenceIndex, seq, this.state.silentFallback);
      return;
    }
    this.emitState({
      ...this.state,
      active: false,
      phase: "completed",
      sentenceIndex,
      pauseRemainingMs: 0,
      pauseProgress: 1,
      sentenceRemainingMs: 0,
      pausedFromPhase: null,
    });
  }

  private cancelActiveTimer(): void {
    if (this.activeTimer !== null) {
      const handle = this.activeTimer;
      this.activeTimer = null;
      try {
        this.clearTimer(handle);
      } catch {
        // Ignore teardown cancellation errors.
      }
    }
  }

  private emitState(next: WhisperShadowingState): void {
    this.state = next;
    if (!this.disposed) {
      this.onStateChange(next);
    }
  }
}

export function createWhisperShadowingController(
  options: WhisperShadowingOptions,
): WhisperShadowingController {
  return new WhisperShadowingController(options);
}
