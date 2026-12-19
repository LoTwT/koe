import {
  AudioPlayer,
  type AudioBuffering,
  type AudioErrorInfo,
  type AudioLoad,
  type AudioPlayerOptions,
  type AudioPlayerState,
  type AudioProgress,
} from "nsh";

export const MIN_PLAYBACK_RATE = 0.5;
export const MAX_PLAYBACK_RATE = 2.0;

export interface AudioPlayerLike {
  on(event: "load", listener: (load: AudioLoad) => void): () => void;
  on(
    event: "progress",
    listener: (progress: AudioProgress) => void,
  ): () => void;
  on(event: "buffer", listener: (buffer: AudioBuffering) => void): () => void;
  on(event: "end", listener: () => void): () => void;
  on(event: "error", listener: (error: AudioErrorInfo) => void): () => void;
  play(): Promise<void>;
  preload(): void;
  pause(): void;
  seek(seconds: number): void;
  volume: number;
  rate: number;
  loop: boolean;
  readonly currentTime: number;
  readonly duration: number;
  readonly state: AudioPlayerState;
  dispose(): void;
}

export type AudioPlayerFactory = (
  src: string,
  options?: AudioPlayerOptions | null,
) => AudioPlayerLike;

export interface VoicePlayOptions {
  readonly rate?: number;
  readonly volume?: number;
  readonly loop?: boolean;
  readonly startAt?: number;
  readonly restart?: boolean;
}

export interface VoiceProgressEvent {
  readonly src: string | null;
  readonly currentTime: number;
  readonly duration: number;
}

export interface VoicePlayerSnapshot {
  readonly src: string | null;
  readonly state: AudioPlayerState;
  readonly currentTime: number;
  readonly duration: number;
  readonly rate: number;
  readonly volume: number;
  readonly buffering: boolean;
  readonly lastError: AudioErrorInfo | null;
}

export interface VoicePlayerOptions {
  readonly createPlayer?: AudioPlayerFactory;
  readonly defaultRate?: number;
  readonly defaultVolume?: number;
}

function validateRate(rate: number): number {
  if (
    !Number.isFinite(rate) ||
    rate < MIN_PLAYBACK_RATE ||
    rate > MAX_PLAYBACK_RATE
  ) {
    throw new RangeError(
      `VoicePlayer rate must be between ${MIN_PLAYBACK_RATE} and ${MAX_PLAYBACK_RATE}, got ${rate}`,
    );
  }
  return rate;
}

function validateVolume(volume: number): number {
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new RangeError(
      `VoicePlayer volume must be between 0 and 1, got ${volume}`,
    );
  }
  return volume;
}

function validateSeekSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(
      `VoicePlayer seek position must be a finite number >= 0, got ${seconds}`,
    );
  }
  return seconds;
}

/**
 * Unified single-instance voice playback controller built on NSH `AudioPlayer`.
 *
 * Guarantees strict mutual exclusion: switching sources always unsubscribes and
 * safely `dispose()`s the previous `AudioPlayer` before opening the next one,
 * avoiding `Sound.load()`'s WAV-only headless limitation and 64-instance cap.
 */
export class VoicePlayer {
  private readonly createPlayer: AudioPlayerFactory;
  private readonly defaultRate: number;
  private activePlayer: AudioPlayerLike | null = null;
  private activePlayerDisposed = false;
  private activeUnsubs: Array<() => void> = [];
  /** Incremented whenever the underlying AudioPlayer instance changes or is disposed. */
  private instanceGeneration = 0;
  /** Incremented on every play/pause/stop transition to invalidate stale async play() promises. */
  private playOpSeq = 0;
  /** Play operation sequence currently owned by `activePlayer`. */
  private activeInstancePlayOpSeq = 0;
  /** Non-null while `activePlayer.play()` is still pending; blocks overlapping reuse (M2). */
  private inFlightPlayOpSeq: number | null = null;
  /** Non-null during synchronous new-player initialization (`createPlayer`/listeners/initial `seek`). */
  private initializingOpSeq: number | null = null;
  /** Last `playOpSeq` for which failure handling and `onError` already ran (deduplicates dual paths). */
  private reportedErrorOpSeq = -1;

  private currentSrc: string | null = null;
  private currentState: AudioPlayerState = "idle";
  private currentTimeSec = 0;
  private durationSec = Number.NaN;
  private playbackRate: number;
  private playbackVolume: number;
  private isBuffering = false;
  private lastErrorInfo: AudioErrorInfo | null = null;

  private readonly progressListeners = new Set<
    (event: VoiceProgressEvent) => void
  >();
  private readonly stateListeners = new Set<
    (snapshot: VoicePlayerSnapshot) => void
  >();
  private readonly endListeners = new Set<(src: string) => void>();
  private readonly errorListeners = new Set<
    (error: AudioErrorInfo, src: string | null) => void
  >();

  constructor(options: VoicePlayerOptions = {}) {
    this.createPlayer =
      options.createPlayer ??
      ((src, playerOptions) => new AudioPlayer(src, playerOptions));
    this.defaultRate = validateRate(options.defaultRate ?? 1.0);
    this.playbackRate = this.defaultRate;
    this.playbackVolume = validateVolume(options.defaultVolume ?? 1.0);
  }

  getSnapshot(): VoicePlayerSnapshot {
    return {
      src: this.currentSrc,
      state: this.currentState,
      currentTime: this.currentTimeSec,
      duration: this.durationSec,
      rate: this.playbackRate,
      volume: this.playbackVolume,
      buffering: this.isBuffering,
      lastError: this.lastErrorInfo,
    };
  }

  get src(): string | null {
    return this.currentSrc;
  }

  get state(): AudioPlayerState {
    return this.currentState;
  }

  get rate(): number {
    return this.playbackRate;
  }

  get volume(): number {
    return this.playbackVolume;
  }

  get currentTime(): number {
    return this.currentTimeSec;
  }

  get duration(): number {
    return this.durationSec;
  }

  onProgress(listener: (event: VoiceProgressEvent) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  onStateChange(listener: (snapshot: VoicePlayerSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onEnd(listener: (src: string) => void): () => void {
    this.endListeners.add(listener);
    return () => {
      this.endListeners.delete(listener);
    };
  }

  onError(
    listener: (error: AudioErrorInfo, src: string | null) => void,
  ): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  async play(src: string, options: VoicePlayOptions = {}): Promise<void> {
    if (typeof src !== "string" || src.trim().length === 0) {
      throw new RangeError("VoicePlayer.play requires a non-empty source");
    }

    const isSourceSwitch = this.currentSrc !== src;
    const nextRate =
      options.rate !== undefined
        ? validateRate(options.rate)
        : isSourceSwitch
          ? this.defaultRate
          : this.playbackRate;
    const nextVolume =
      options.volume !== undefined
        ? validateVolume(options.volume)
        : this.playbackVolume;
    const startAt =
      options.startAt !== undefined
        ? validateSeekSeconds(options.startAt)
        : undefined;

    this.playbackRate = nextRate;
    this.playbackVolume = nextVolume;
    this.lastErrorInfo = null;

    const canReuse =
      this.activePlayer !== null &&
      !this.activePlayerDisposed &&
      this.inFlightPlayOpSeq === null &&
      this.currentSrc === src &&
      !options.restart;

    if (canReuse && this.activePlayer !== null) {
      const player = this.activePlayer;
      const instanceGen = this.instanceGeneration;
      const opSeq = ++this.playOpSeq;
      this.activeInstancePlayOpSeq = opSeq;

      player.rate = nextRate;
      player.volume = nextVolume;
      if (options.loop !== undefined) {
        player.loop = options.loop;
      }
      if (startAt !== undefined) {
        player.seek(startAt);
        this.currentTimeSec = startAt;
        this.emitProgress();
      } else if (this.currentState === "ended") {
        player.seek(0);
        this.currentTimeSec = 0;
        this.emitProgress();
      }
      this.currentState = "loading";
      this.emitState();
      await this.executePlay(player, src, instanceGen, opSeq);
      return;
    }

    // Strict mutual exclusion & overlapping-play isolation (M2):
    // bump instanceGeneration BEFORE disposing so any late/sync events from the old
    // instance are ignored, then open a brand-new AudioPlayer instance.
    const instanceGen = ++this.instanceGeneration;
    this.disposeActivePlayer();
    const opSeq = ++this.playOpSeq;
    this.activeInstancePlayOpSeq = opSeq;

    let player: AudioPlayerLike;
    this.initializingOpSeq = opSeq;
    try {
      player = this.createPlayer(src, {
        rate: nextRate,
        volume: nextVolume,
        loop: options.loop ?? false,
      });

      this.activePlayer = player;
      this.activePlayerDisposed = false;
      this.currentSrc = src;
      this.currentTimeSec = startAt ?? 0;
      this.durationSec = Number.NaN;
      this.isBuffering = false;
      this.currentState = "loading";

      this.attachPlayerListeners(player, src, instanceGen);

      if (
        startAt !== undefined &&
        startAt > 0 &&
        this.instanceGeneration === instanceGen &&
        this.activePlayer === player &&
        !this.activePlayerDisposed
      ) {
        player.seek(startAt);
      }
    } catch (err) {
      this.handleInitializationFailure(
        src,
        instanceGen,
        opSeq,
        toAudioErrorInfo(err),
      );
      throw err;
    } finally {
      if (this.initializingOpSeq === opSeq) {
        this.initializingOpSeq = null;
      }
    }

    if (
      this.playOpSeq !== opSeq ||
      this.instanceGeneration !== instanceGen ||
      this.activePlayer !== player
    ) {
      return;
    }

    this.emitState();
    this.emitProgress();

    await this.executePlay(player, src, instanceGen, opSeq);
  }

  private async executePlay(
    player: AudioPlayerLike,
    src: string,
    instanceGen: number,
    opSeq: number,
  ): Promise<void> {
    this.inFlightPlayOpSeq = opSeq;
    try {
      await player.play();
      if (
        this.playOpSeq !== opSeq ||
        this.instanceGeneration !== instanceGen ||
        this.activePlayer !== player
      ) {
        // If pause() arrived while player.play() was still in flight on the same
        // instance, re-assert pause on the underlying player and preserve "paused".
        if (
          this.instanceGeneration === instanceGen &&
          this.activePlayer === player &&
          !this.activePlayerDisposed &&
          this.currentState === "paused"
        ) {
          try {
            player.pause();
          } catch {
            // Ignore pause failures when settling a superseded play().
          }
        }
        return;
      }
      this.currentState = "playing";
      this.emitState();
    } catch (err) {
      if (this.playOpSeq !== opSeq) {
        return;
      }
      this.handlePlaybackFailure(
        player,
        src,
        instanceGen,
        opSeq,
        toAudioErrorInfo(err),
      );
      throw err;
    } finally {
      if (this.inFlightPlayOpSeq === opSeq) {
        this.inFlightPlayOpSeq = null;
      }
    }
  }

  /**
   * Unified failure handler deduplicated by `playOpSeq` (N3):
   * - Emits `onError` at most once when NSH both fires `error` and rejects `play()`.
   * - Immediately isolates and disposes the failed instance so retries open a fresh
   *   instance and late `error` callbacks from the failed player cannot regress state.
   */
  private handlePlaybackFailure(
    player: AudioPlayerLike,
    src: string,
    instanceGen: number,
    opSeq: number,
    errorInfo: AudioErrorInfo,
  ): boolean {
    if (
      this.instanceGeneration !== instanceGen ||
      this.playOpSeq !== opSeq ||
      this.activePlayer !== player
    ) {
      return false;
    }
    if (this.reportedErrorOpSeq === opSeq) {
      return false;
    }
    this.reportedErrorOpSeq = opSeq;

    this.instanceGeneration += 1;
    this.disposeActivePlayer();
    this.lastErrorInfo = errorInfo;
    this.isBuffering = false;
    this.currentState = "idle";
    this.emitState();
    this.emitError(errorInfo, src);
    return true;
  }

  /**
   * Handles synchronous failures during `createPlayer()`, listener wiring, or initial seek:
   * - Cleans up any partially initialized player instance.
   * - Resets playback snapshot to a clean, consistent idle state (`src: null`, `state: "idle"`,
   *   `rate: defaultRate`, `buffering: false`, `lastError: errorInfo`).
   * - Deduplicates `onError` notification via `reportedErrorOpSeq`.
   */
  private handleInitializationFailure(
    src: string,
    instanceGen: number,
    opSeq: number,
    errorInfo: AudioErrorInfo,
  ): boolean {
    if (
      this.instanceGeneration !== instanceGen ||
      this.playOpSeq !== opSeq ||
      this.reportedErrorOpSeq === opSeq
    ) {
      return false;
    }
    this.reportedErrorOpSeq = opSeq;
    if (this.initializingOpSeq === opSeq) {
      this.initializingOpSeq = null;
    }

    this.instanceGeneration += 1;
    this.disposeActivePlayer();
    this.currentSrc = null;
    this.currentState = "idle";
    this.currentTimeSec = 0;
    this.durationSec = Number.NaN;
    this.isBuffering = false;
    this.playbackRate = this.defaultRate;
    this.lastErrorInfo = errorInfo;
    this.emitProgress();
    this.emitState();
    this.emitError(errorInfo, src);
    return true;
  }

  pause(): void {
    this.playOpSeq += 1;
    if (this.activePlayer === null || this.activePlayerDisposed) {
      return;
    }
    this.activePlayer.pause();
    if (this.currentState === "playing" || this.currentState === "loading") {
      this.currentState = "paused";
      this.emitState();
    }
  }

  seek(seconds: number): void {
    const target = validateSeekSeconds(seconds);
    if (this.activePlayer === null || this.activePlayerDisposed) {
      return;
    }
    this.activePlayer.seek(target);
    this.currentTimeSec = target;
    this.emitProgress();
    this.emitState();
  }

  setRate(rate: number): void {
    const valid = validateRate(rate);
    this.playbackRate = valid;
    if (this.activePlayer !== null && !this.activePlayerDisposed) {
      this.activePlayer.rate = valid;
    }
    this.emitState();
  }

  setVolume(volume: number): void {
    const valid = validateVolume(volume);
    this.playbackVolume = valid;
    if (this.activePlayer !== null && !this.activePlayerDisposed) {
      this.activePlayer.volume = valid;
    }
    this.emitState();
  }

  stop(): void {
    this.playOpSeq += 1;
    this.instanceGeneration += 1;
    this.disposeActivePlayer();
    this.currentSrc = null;
    this.currentState = "idle";
    this.currentTimeSec = 0;
    this.durationSec = Number.NaN;
    this.isBuffering = false;
    this.emitProgress();
    this.emitState();
  }

  dispose(): void {
    this.stop();
    this.progressListeners.clear();
    this.stateListeners.clear();
    this.endListeners.clear();
    this.errorListeners.clear();
  }

  private attachPlayerListeners(
    player: AudioPlayerLike,
    src: string,
    instanceGen: number,
  ): void {
    // Bind `this.activeUnsubs` BEFORE registering the first listener so that if any
    // mid-registration `player.on(...)` throws or synchronously fires an error event,
    // `disposeActivePlayer()` unsubscribes every previously registered listener cleanly.
    const unsubs: Array<() => void> = [];
    this.activeUnsubs = unsubs;

    const register = (unsub: () => void): boolean => {
      if (
        this.instanceGeneration !== instanceGen ||
        this.activePlayer !== player
      ) {
        try {
          unsub();
        } catch {
          // Ignore teardown errors from already-disposed players.
        }
        return false;
      }
      unsubs.push(unsub);
      return true;
    };

    if (
      !register(
        player.on("load", (load) => {
          if (this.instanceGeneration !== instanceGen) {
            return;
          }
          this.durationSec = load.duration;
          this.emitProgress();
          this.emitState();
        }),
      )
    ) {
      return;
    }

    if (
      !register(
        player.on("progress", (progress) => {
          if (this.instanceGeneration !== instanceGen) {
            return;
          }
          this.currentTimeSec = progress.currentTime;
          if (Number.isFinite(progress.duration)) {
            this.durationSec = progress.duration;
          }
          this.emitProgress();
          this.emitState();
        }),
      )
    ) {
      return;
    }

    if (
      !register(
        player.on("buffer", (buffer) => {
          if (this.instanceGeneration !== instanceGen) {
            return;
          }
          this.isBuffering = buffer.buffering;
          this.emitState();
        }),
      )
    ) {
      return;
    }

    if (
      !register(
        player.on("end", () => {
          if (this.instanceGeneration !== instanceGen) {
            return;
          }
          this.currentState = "ended";
          this.isBuffering = false;
          if (Number.isFinite(this.durationSec)) {
            this.currentTimeSec = this.durationSec;
          }
          this.emitProgress();
          this.emitState();
          for (const listener of this.endListeners) {
            listener(src);
          }
        }),
      )
    ) {
      return;
    }

    register(
      player.on("error", (error) => {
        const opSeq = this.activeInstancePlayOpSeq;
        if (this.initializingOpSeq === opSeq) {
          this.handleInitializationFailure(src, instanceGen, opSeq, error);
        } else {
          this.handlePlaybackFailure(player, src, instanceGen, opSeq, error);
        }
      }),
    );
  }

  private disposeActivePlayer(): void {
    this.inFlightPlayOpSeq = null;
    const unsubs = this.activeUnsubs;
    this.activeUnsubs = [];
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors from already-disposed players.
      }
    }

    const player = this.activePlayer;
    this.activePlayer = null;
    if (player !== null && !this.activePlayerDisposed) {
      this.activePlayerDisposed = true;
      try {
        if (player.state === "playing" || player.state === "loading") {
          player.pause();
        }
      } catch {
        // Ignore pause failures during disposal.
      }
      try {
        player.dispose();
      } catch {
        // Guard against double-dispose or already-released native handles.
      }
    }
  }

  private emitProgress(): void {
    const event: VoiceProgressEvent = {
      src: this.currentSrc,
      currentTime: this.currentTimeSec,
      duration: this.durationSec,
    };
    for (const listener of this.progressListeners) {
      listener(event);
    }
  }

  private emitState(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.stateListeners) {
      listener(snapshot);
    }
  }

  private emitError(error: AudioErrorInfo, src: string | null): void {
    for (const listener of this.errorListeners) {
      listener(error, src);
    }
  }
}

function toAudioErrorInfo(err: unknown): AudioErrorInfo {
  if (typeof err === "object" && err !== null) {
    const rec = err as { code?: unknown; message?: unknown };
    return {
      code: typeof rec.code === "string" ? rec.code : "failed",
      message:
        typeof rec.message === "string" ? rec.message : "Audio playback failed",
    };
  }
  return {
    code: "failed",
    message: typeof err === "string" ? err : "Audio playback failed",
  };
}

export function createVoicePlayer(
  options: VoicePlayerOptions = {},
): VoicePlayer {
  return new VoicePlayer(options);
}
