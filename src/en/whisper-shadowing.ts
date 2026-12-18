import type { EnSentenceSpan } from "./word-sync.ts";

export const EN_WHISPER_PAUSE_MS = 3000 as const;
export const EN_WHISPER_DEFAULT_TICK_MS = 50 as const;

const MIN_SILENT_SENTENCE_MS = 900;
const SENTENCE_END_TOLERANCE_SEC = 0.04;
const AUDIO_SAFETY_BUFFER_MS = 400;

export type WhisperShadowingPhase =
  | "idle"
  | "playing_sentence"
  | "pause_countdown"
  | "paused"
  | "completed";

export type WhisperPlaySentenceResult =
  | void
  | boolean
  | { readonly ok: boolean };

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
  readonly pausedMediaTimeSec: number | null;
}

export interface WhisperShadowingOptions {
  readonly sentences: readonly EnSentenceSpan[];
  readonly hasAudio: boolean;
  readonly pauseDurationMs?: number;
  readonly tickIntervalMs?: number;
  readonly silentSentenceDurationMs?: number;
  readonly getPlaybackRate?: () => number;
  readonly getCurrentMediaTimeSec?: () => number | null;
  readonly onPlaySentence: (
    sentence: EnSentenceSpan,
    startSec: number,
  ) => WhisperPlaySentenceResult | Promise<WhisperPlaySentenceResult>;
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

function clampToSentence(sentence: EnSentenceSpan, seconds: number): number {
  const safeEnd = Math.max(sentence.startSec, sentence.endSec);
  if (!Number.isFinite(seconds)) {
    return sentence.startSec;
  }
  return Math.max(sentence.startSec, Math.min(safeEnd, seconds));
}

function isFailedPlayResult(result: WhisperPlaySentenceResult): boolean {
  if (result === false) {
    return true;
  }
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false
  );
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
    pausedMediaTimeSec: null,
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
 *
 * R1 invariants:
 *   - Safety timer is armed ONLY AFTER `onPlaySentence()` resolves cleanly
 *     (and checks generation token so stopped/switched sessions never re-arm).
 *   - Media progress (`notifyMediaTime`) is the primary sentence-end trigger;
 *     changing playback rate (`1.0x <-> 0.85x`) recalculates the safety timer
 *     from remaining media duration so audio is never prematurely truncated.
 *   - Pausing preserves in-sentence media position and resuming continues from
 *     that exact timestamp rather than restarting from sentence start.
 */
export class WhisperShadowingController {
  private sentences: readonly EnSentenceSpan[];
  private hasAudio: boolean;
  private readonly pauseDurationMs: number;
  private readonly tickIntervalMs: number;
  private readonly silentSentenceDurationOverrideMs?: number;
  private readonly getPlaybackRate: () => number;
  private readonly getCurrentMediaTimeSec?: () => number | null;
  private readonly onPlaySentence: (
    sentence: EnSentenceSpan,
    startSec: number,
  ) => WhisperPlaySentenceResult | Promise<WhisperPlaySentenceResult>;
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
  private activeRate: number;
  private lastMediaTimeSec = 0;
  private lastMediaWallMs = 0;
  private audioStartedForSeq = false;
  private pausedMediaTimeSec: number | null = null;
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
    this.getCurrentMediaTimeSec = options.getCurrentMediaTimeSec;
    this.onPlaySentence = options.onPlaySentence;
    this.onPauseAudio = options.onPauseAudio;
    this.onStateChange = options.onStateChange;
    this.now = options.now ?? defaultNowMs;
    this.setTimer =
      options.setTimer ?? ((cb, delay) => setTimeout(cb, delay));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.activeRate = Math.max(0.5, this.getPlaybackRate());
    this.lastMediaWallMs = this.now();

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

  /**
   * Notifies the controller that playback speed changed (`1.0x <-> 0.85x`).
   * Snapshots current media progress at the previous rate and recalculates
   * the remaining safety timer window at the new rate so slowed audio is
   * never prematurely truncated.
   */
  setPlaybackRate(rate: number): void {
    if (this.disposed || !Number.isFinite(rate) || rate <= 0) {
      return;
    }
    const nextRate = Math.max(0.5, rate);
    if (
      this.state.phase === "playing_sentence" &&
      !this.state.silentFallback
    ) {
      const sentence = this.sentences[this.state.sentenceIndex];
      if (sentence) {
        this.lastMediaTimeSec = this.resolveCurrentMediaTimeSec(sentence);
        this.lastMediaWallMs = this.now();
      }
      this.activeRate = nextRate;
      if (this.audioStartedForSeq) {
        this.armAudioSafetyTimer(this.state.sentenceIndex, this.runSeq);
      }
      return;
    }
    this.activeRate = nextRate;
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
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;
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
    const nowMs = this.now();
    const remainingMs = Math.max(0, this.phaseDeadlineMs - nowMs);
    const sentence = this.sentences[this.state.sentenceIndex];

    let capturedMediaSec: number | null = null;
    if (
      fromPhase === "playing_sentence" &&
      !this.state.silentFallback &&
      sentence
    ) {
      capturedMediaSec = this.resolveCurrentMediaTimeSec(sentence);
      this.lastMediaTimeSec = capturedMediaSec;
      this.lastMediaWallMs = nowMs;
      this.pausedMediaTimeSec = capturedMediaSec;
    } else {
      this.pausedMediaTimeSec = null;
    }

    this.cancelActiveTimer();
    this.audioStartedForSeq = false;
    this.runSeq += 1;
    this.onPauseAudio();

    if (fromPhase === "pause_countdown") {
      const clampedRemaining = Math.min(this.pauseDurationMs, remainingMs);
      this.emitState({
        ...this.state,
        active: true,
        phase: "paused",
        pausedFromPhase: "pause_countdown",
        pausedMediaTimeSec: null,
        pauseRemainingMs: clampedRemaining,
        pauseProgress: Math.max(
          0,
          Math.min(1, 1 - clampedRemaining / this.pauseDurationMs),
        ),
      });
    } else {
      const remainingSentenceMs =
        !this.state.silentFallback && sentence && capturedMediaSec !== null
          ? Math.max(
              0,
              Math.round(
                ((Math.max(0, sentence.endSec - capturedMediaSec)) /
                  Math.max(0.5, this.activeRate)) *
                  1000,
              ),
            )
          : Math.min(this.state.sentenceDurationMs, remainingMs);
      this.emitState({
        ...this.state,
        active: true,
        phase: "paused",
        pausedFromPhase: "playing_sentence",
        pausedMediaTimeSec: capturedMediaSec,
        sentenceRemainingMs: remainingSentenceMs,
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
    if (!this.state.silentFallback) {
      const sentence = this.sentences[this.state.sentenceIndex];
      const resumeAtSec =
        this.pausedMediaTimeSec !== null && sentence
          ? clampToSentence(sentence, this.pausedMediaTimeSec)
          : sentence?.startSec;
      this.beginSentence(this.state.sentenceIndex, nextSeq, false, {
        startAtSec: resumeAtSec,
      });
      return;
    }
    this.beginSentence(this.state.sentenceIndex, nextSeq, true, {
      silentRemainingMs: Math.max(50, this.state.sentenceRemainingMs),
    });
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
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;
    const nextSeq = ++this.runSeq;
    this.advanceAfterPause(this.state.sentenceIndex, nextSeq);
  }

  /**
   * Called by audio progress / word-sync loop while audio is playing.
   * Primary sentence-end trigger: pauses audio and starts the 3s silent
   * shadowing gap once media time reaches `sentence.endSec`.
   */
  notifyMediaTime(currentTimeSec: number): void {
    if (
      this.disposed ||
      this.state.phase !== "playing_sentence" ||
      this.state.silentFallback ||
      !Number.isFinite(currentTimeSec)
    ) {
      return;
    }
    const sentence = this.sentences[this.state.sentenceIndex];
    if (!sentence) {
      return;
    }
    this.lastMediaTimeSec = clampToSentence(sentence, currentTimeSec);
    this.lastMediaWallMs = this.now();
    this.activeRate = Math.max(0.5, this.getPlaybackRate());

    if (currentTimeSec >= sentence.endSec - SENTENCE_END_TOLERANCE_SEC) {
      this.cancelActiveTimer();
      this.audioStartedForSeq = false;
      this.pausedMediaTimeSec = null;
      const nextSeq = ++this.runSeq;
      this.onPauseAudio();
      this.beginPauseCountdown(
        this.state.sentenceIndex,
        nextSeq,
        this.pauseDurationMs,
      );
      return;
    }

    if (this.audioStartedForSeq) {
      this.armAudioSafetyTimer(this.state.sentenceIndex, this.runSeq);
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
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;
    const nextSeq = ++this.runSeq;
    this.beginPauseCountdown(
      this.state.sentenceIndex,
      nextSeq,
      this.pauseDurationMs,
    );
  }

  /**
   * Gracefully falls back to silent sentence countdown if audio fails mid-loop
   * or fails to start. Idempotent once already in silent fallback.
   */
  notifyAudioError(): void {
    if (
      this.disposed ||
      this.state.phase !== "playing_sentence" ||
      this.state.silentFallback
    ) {
      return;
    }
    this.cancelActiveTimer();
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;
    const nextSeq = ++this.runSeq;
    this.beginSentence(this.state.sentenceIndex, nextSeq, true);
  }

  stop(options: { readonly keepCompleted?: boolean } = {}): void {
    this.cancelActiveTimer();
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;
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
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;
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

  private resolveCurrentMediaTimeSec(sentence: EnSentenceSpan): number {
    if (this.getCurrentMediaTimeSec) {
      const external = this.getCurrentMediaTimeSec();
      if (
        external !== null &&
        Number.isFinite(external) &&
        external >= sentence.startSec - 0.05 &&
        external <= sentence.endSec + 0.05
      ) {
        return clampToSentence(sentence, external);
      }
    }
    if (!this.audioStartedForSeq) {
      return clampToSentence(sentence, this.lastMediaTimeSec);
    }
    const elapsedSec = Math.max(0, (this.now() - this.lastMediaWallMs) / 1000);
    return clampToSentence(
      sentence,
      this.lastMediaTimeSec + elapsedSec * Math.max(0.5, this.activeRate),
    );
  }

  private computeSilentSentenceDurationMs(sentence: EnSentenceSpan): number {
    if (this.silentSentenceDurationOverrideMs !== undefined) {
      return Math.max(50, Math.round(this.silentSentenceDurationOverrideMs));
    }
    const rate = Math.max(0.5, this.activeRate);
    const rawSpanSec = Math.max(0.8, sentence.endSec - sentence.startSec);
    return Math.max(MIN_SILENT_SENTENCE_MS, Math.round((rawSpanSec / rate) * 1000));
  }

  private armAudioSafetyTimer(sentenceIndex: number, seq: number): void {
    if (
      this.disposed ||
      seq !== this.runSeq ||
      this.state.phase !== "playing_sentence" ||
      this.state.silentFallback ||
      !this.audioStartedForSeq
    ) {
      return;
    }
    const sentence = this.sentences[sentenceIndex];
    if (!sentence) {
      return;
    }
    this.cancelActiveTimer();

    const currentSec = this.resolveCurrentMediaTimeSec(sentence);
    const remainingMediaSec = Math.max(0, sentence.endSec - currentSec);
    const rate = Math.max(0.5, this.activeRate);
    const remainingWallMs = Math.ceil((remainingMediaSec / rate) * 1000);
    const safetyDelayMs = remainingWallMs + AUDIO_SAFETY_BUFFER_MS;
    this.phaseDeadlineMs = this.now() + remainingWallMs;

    this.activeTimer = this.setTimer(() => {
      this.activeTimer = null;
      if (
        this.disposed ||
        seq !== this.runSeq ||
        this.state.phase !== "playing_sentence" ||
        this.state.silentFallback
      ) {
        return;
      }
      this.audioStartedForSeq = false;
      this.pausedMediaTimeSec = null;
      this.onPauseAudio();
      this.beginPauseCountdown(sentenceIndex, seq, this.pauseDurationMs);
    }, safetyDelayMs);
  }

  private beginSentence(
    sentenceIndex: number,
    seq: number,
    silentFallback: boolean,
    options: {
      readonly startAtSec?: number;
      readonly silentRemainingMs?: number;
    } = {},
  ): void {
    const sentence = this.sentences[sentenceIndex];
    if (!sentence || this.disposed || seq !== this.runSeq) {
      return;
    }

    this.activeRate = Math.max(0.5, this.getPlaybackRate());
    this.audioStartedForSeq = false;
    this.pausedMediaTimeSec = null;

    if (!silentFallback) {
      const startSec = clampToSentence(
        sentence,
        options.startAtSec ?? sentence.startSec,
      );
      const remainingMediaSec = Math.max(0.05, sentence.endSec - startSec);
      const durationMs = Math.max(
        50,
        Math.round((remainingMediaSec / this.activeRate) * 1000),
      );

      this.lastMediaTimeSec = startSec;
      this.lastMediaWallMs = this.now();
      this.phaseDeadlineMs = this.lastMediaWallMs + durationMs;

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
        silentFallback: false,
        pausedFromPhase: null,
        pausedMediaTimeSec: null,
      });

      const handlePlayResolved = (result: WhisperPlaySentenceResult): void => {
        if (
          this.disposed ||
          seq !== this.runSeq ||
          this.state.phase !== "playing_sentence" ||
          this.state.silentFallback
        ) {
          return;
        }
        if (isFailedPlayResult(result)) {
          this.notifyAudioError();
          return;
        }
        this.activeRate = Math.max(0.5, this.getPlaybackRate());
        this.audioStartedForSeq = true;
        this.lastMediaWallMs = this.now();
        this.armAudioSafetyTimer(sentenceIndex, seq);
      };

      try {
        const playResult = this.onPlaySentence(sentence, startSec);
        if (
          playResult &&
          typeof (playResult as Promise<WhisperPlaySentenceResult>).then ===
            "function"
        ) {
          void (playResult as Promise<WhisperPlaySentenceResult>).then(
            (res) => {
              handlePlayResolved(res);
            },
            () => {
              if (
                !this.disposed &&
                seq === this.runSeq &&
                this.state.phase === "playing_sentence" &&
                !this.state.silentFallback
              ) {
                this.notifyAudioError();
              }
            },
          );
          return;
        }
        handlePlayResolved(playResult as WhisperPlaySentenceResult);
      } catch {
        if (!this.disposed && seq === this.runSeq) {
          this.notifyAudioError();
        }
      }
      return;
    }

    // Silent / offline mode: tick smoothly through the sentence reading window,
    // then transition automatically to the 3s silent shadowing gap.
    const durationMs =
      options.silentRemainingMs !== undefined
        ? Math.max(50, Math.round(options.silentRemainingMs))
        : this.computeSilentSentenceDurationMs(sentence);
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
      silentFallback: true,
      pausedFromPhase: null,
      pausedMediaTimeSec: null,
    });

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
      pausedMediaTimeSec: null,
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
      pausedMediaTimeSec: null,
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
