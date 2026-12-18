import { AudioPlayer, type AudioPlayerOptions } from "nsh";
import {
  JA_BEGINNER_WORDS,
  JA_KANA_BY_CHAR,
  JA_KANA_BY_ID,
  JA_KANA_BY_ROMAJI,
  JA_WORD_BY_ID,
  type JaBeginnerWord,
  type JaKanaEntry,
} from "./kana-manifest.ts";

export interface JaClipPlayOptions {
  readonly volume?: number;
  readonly rate?: number;
}

/**
 * Minimal exclusive audio-clip player contract.
 * Default implementation wraps NSH `AudioPlayer`; future PR-5 UI can also inject
 * PR-3's `VoicePlayer` or test doubles without touching JA domain logic.
 */
export interface JaClipPlayer {
  play(src: string, options?: JaClipPlayOptions): Promise<void>;
  stop(): void;
  dispose(): void;
  getActiveSrc?(): string | null;
}

/**
 * Narrow structural subset of NSH `AudioPlayer` used by `NshExclusiveAudioPlayer`,
 * keeping the lifecycle logic easy to wrap or inspect.
 */
export interface NshAudioPlayerLike {
  on(event: "end", listener: () => void): () => void;
  on(
    event: "error",
    listener: (error: { code: string; message?: string }) => void,
  ): () => void;
  play(): Promise<void>;
  pause(): void;
  dispose(): void;
}

export type NshAudioPlayerFactory = (
  src: string,
  options?: AudioPlayerOptions,
) => NshAudioPlayerLike;

/**
 * Single-instance exclusive `.m4a` player built on NSH `AudioPlayer`.
 *
 * Playing a new clip immediately disposes the previous `AudioPlayer` instance,
 * avoiding `Sound.load()`'s WAV-only decoding and 64-sound quota limits.
 */
export class NshExclusiveAudioPlayer implements JaClipPlayer {
  readonly #createPlayer: NshAudioPlayerFactory;
  #current: NshAudioPlayerLike | null = null;
  #unsubscribers: (() => void)[] = [];
  #activeSrc: string | null = null;
  #generation = 0;
  #disposed = false;

  constructor(
    createPlayer: NshAudioPlayerFactory = (src, options) =>
      new AudioPlayer(src, options),
  ) {
    this.#createPlayer = createPlayer;
  }

  getActiveSrc(): string | null {
    return this.#activeSrc;
  }

  async play(src: string, options?: JaClipPlayOptions): Promise<void> {
    if (this.#disposed) {
      throw new Error("NshExclusiveAudioPlayer has been disposed");
    }

    this.#generation += 1;
    const myGen = this.#generation;
    this.#releaseCurrent();

    const playerOptions: AudioPlayerOptions = {
      loop: false,
      ...(options?.volume !== undefined ? { volume: options.volume } : {}),
      ...(options?.rate !== undefined ? { rate: options.rate } : {}),
    };

    const player = this.#createPlayer(src, playerOptions);
    this.#current = player;
    this.#activeSrc = src;

    const offEnd = player.on("end", () => {
      if (this.#generation === myGen && this.#current === player) {
        this.#releaseCurrent();
      }
    });
    const offError = player.on("error", () => {
      if (this.#generation === myGen && this.#current === player) {
        this.#releaseCurrent();
      }
    });
    this.#unsubscribers = [offEnd, offError];

    try {
      await player.play();
    } catch (error) {
      // If a newer clip (or stop/dispose) preempted this playback, swallow the
      // expected cancellation error from disposing the superseded instance.
      if (this.#generation !== myGen || this.#disposed) {
        return;
      }
      this.#releaseCurrent();
      throw error;
    }

    // Guard against preemption that raced right as `play()` resolved.
    if (this.#generation !== myGen || this.#disposed) {
      if (this.#current === player) {
        this.#releaseCurrent();
      } else {
        this.#safeDispose(player);
      }
    }
  }

  stop(): void {
    this.#generation += 1;
    this.#releaseCurrent();
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#generation += 1;
    this.#releaseCurrent();
  }

  #releaseCurrent(): void {
    const unsubs = this.#unsubscribers;
    this.#unsubscribers = [];
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Listener teardown may throw if the player was already freed.
      }
    }

    const player = this.#current;
    this.#current = null;
    this.#activeSrc = null;
    if (player) {
      this.#safeDispose(player);
    }
  }

  #safeDispose(player: NshAudioPlayerLike): void {
    try {
      player.dispose();
    } catch {
      // Idempotent cleanup: ignore already-disposed errors.
    }
  }
}

export type JaAudioAssetMap = Readonly<Record<string, string | null | undefined>>;

export type JaAudioAssetResolver = (
  assetPath: string,
  itemId?: string,
) => string | null | undefined;

export type JaAudioFailureReason =
  | "unknown_item"
  | "missing_asset"
  | "muted"
  | "disposed"
  | "preempted"
  | "playback_error";

export type JaAudioPlayResult =
  | {
      readonly ok: true;
      readonly itemId: string;
      readonly assetPath: string;
      readonly src: string;
    }
  | {
      readonly ok: false;
      readonly reason: JaAudioFailureReason;
      readonly itemId?: string;
      readonly assetPath?: string;
      readonly query?: string;
      readonly errorMessage?: string;
    };

export interface JaAudioServiceOptions {
  /** Custom clip player (e.g. PR-3 VoicePlayer or test stub). Defaults to `NshExclusiveAudioPlayer`. */
  readonly player?: JaClipPlayer;
  /** Mapping or resolver from manifest `audioAssetPath` (or item id) to runtime asset URL. */
  readonly assets?: JaAudioAssetMap | ReadonlyMap<string, string> | JaAudioAssetResolver;
  /** Default volume in [0, 1]. */
  readonly volume?: number;
  /** Default playback rate in [0.5, 2]. */
  readonly rate?: number;
  /** Silent mode toggle: when true, playback returns `{ ok: false, reason: "muted" }` without audio calls. */
  readonly muted?: boolean;
}

const JA_WORD_BY_KANA: ReadonlyMap<string, JaBeginnerWord> = new Map(
  JA_BEGINNER_WORDS.map((word) => [word.kana, word]),
);

function normalizeResolver(
  assets?: JaAudioAssetMap | ReadonlyMap<string, string> | JaAudioAssetResolver,
): JaAudioAssetResolver {
  if (!assets) {
    return () => undefined;
  }
  if (typeof assets === "function") {
    return assets;
  }
  if (assets instanceof Map) {
    return (assetPath: string, itemId?: string) => {
      const byPath = assets.get(assetPath);
      if (byPath) return byPath;
      return itemId ? assets.get(itemId) : undefined;
    };
  }
  const record = assets as JaAudioAssetMap;
  return (assetPath: string, itemId?: string) => {
    if (Object.prototype.hasOwnProperty.call(record, assetPath)) {
      const val = record[assetPath];
      if (typeof val === "string" && val.length > 0) {
        return val;
      }
    }
    if (itemId && Object.prototype.hasOwnProperty.call(record, itemId)) {
      const val = record[itemId];
      if (typeof val === "string" && val.length > 0) {
        return val;
      }
    }
    return undefined;
  };
}

function resolveKanaEntry(query: string): JaKanaEntry | undefined {
  return (
    JA_KANA_BY_CHAR.get(query) ??
    JA_KANA_BY_ID.get(query) ??
    JA_KANA_BY_ROMAJI.get(query)
  );
}

function resolveWordEntry(query: string): JaBeginnerWord | undefined {
  return JA_WORD_BY_ID.get(query) ?? JA_WORD_BY_KANA.get(query);
}

/**
 * Exclusive Japanese audio playback service for the 46 seion kana and 60 beginner words.
 *
 * Gracefully degrades when offline `.m4a` assets have not been bundled yet
 * (`{ ok: false, reason: "missing_asset" }`) or when muted (`{ ok: false, reason: "muted" }`),
 * so silent mode and asset-free development remain 100% playable.
 */
export class JaAudioService {
  readonly #player: JaClipPlayer;
  readonly #ownsPlayer: boolean;
  readonly #resolveAsset: JaAudioAssetResolver;
  readonly #defaultVolume: number | undefined;
  readonly #defaultRate: number | undefined;
  #muted: boolean;
  #disposed = false;
  #activeItemId: string | null = null;
  #requestSeq = 0;

  constructor(options: JaAudioServiceOptions = {}) {
    if (options.player) {
      this.#player = options.player;
      this.#ownsPlayer = false;
    } else {
      this.#player = new NshExclusiveAudioPlayer();
      this.#ownsPlayer = true;
    }
    this.#resolveAsset = normalizeResolver(options.assets);
    this.#defaultVolume = options.volume;
    this.#defaultRate = options.rate;
    this.#muted = options.muted ?? false;
  }

  isMuted(): boolean {
    return this.#muted;
  }

  setMuted(muted: boolean): void {
    this.#muted = muted;
    if (muted) {
      this.stop();
    }
  }

  getActiveItemId(): string | null {
    if (this.#player.getActiveSrc && this.#player.getActiveSrc() === null) {
      this.#activeItemId = null;
    }
    return this.#activeItemId;
  }

  getActiveSrc(): string | null {
    return this.#player.getActiveSrc ? this.#player.getActiveSrc() : null;
  }

  hasAsset(assetPathOrItemId: string): boolean {
    const kana = resolveKanaEntry(assetPathOrItemId);
    if (kana) {
      const url = this.#resolveAsset(kana.audioAssetPath, kana.id);
      return typeof url === "string" && url.length > 0;
    }
    const word = resolveWordEntry(assetPathOrItemId);
    if (word) {
      const url = this.#resolveAsset(word.audioAssetPath, word.id);
      return typeof url === "string" && url.length > 0;
    }
    const url = this.#resolveAsset(assetPathOrItemId);
    return typeof url === "string" && url.length > 0;
  }

  async playKana(
    kanaOrIdOrRomaji: string,
    options?: JaClipPlayOptions,
  ): Promise<JaAudioPlayResult> {
    const entry = resolveKanaEntry(kanaOrIdOrRomaji);
    if (!entry) {
      return {
        ok: false,
        reason: "unknown_item",
        query: kanaOrIdOrRomaji,
      };
    }
    return this.playAssetPath(entry.audioAssetPath, entry.id, options);
  }

  async playWord(
    wordIdOrKana: string,
    options?: JaClipPlayOptions,
  ): Promise<JaAudioPlayResult> {
    const entry = resolveWordEntry(wordIdOrKana);
    if (!entry) {
      return {
        ok: false,
        reason: "unknown_item",
        query: wordIdOrKana,
      };
    }
    return this.playAssetPath(entry.audioAssetPath, entry.id, options);
  }

  async playAssetPath(
    assetPath: string,
    itemId: string = assetPath,
    options?: JaClipPlayOptions,
  ): Promise<JaAudioPlayResult> {
    if (this.#disposed) {
      return {
        ok: false,
        reason: "disposed",
        itemId,
        assetPath,
      };
    }

    if (this.#muted) {
      return {
        ok: false,
        reason: "muted",
        itemId,
        assetPath,
      };
    }

    const src = this.#resolveAsset(assetPath, itemId);
    if (typeof src !== "string" || src.length === 0) {
      return {
        ok: false,
        reason: "missing_asset",
        itemId,
        assetPath,
      };
    }

    const seq = ++this.#requestSeq;
    this.#activeItemId = itemId;

    const mergedOptions: JaClipPlayOptions = {
      ...(options?.volume !== undefined
        ? { volume: options.volume }
        : this.#defaultVolume !== undefined
          ? { volume: this.#defaultVolume }
          : {}),
      ...(options?.rate !== undefined
        ? { rate: options.rate }
        : this.#defaultRate !== undefined
          ? { rate: this.#defaultRate }
          : {}),
    };

    try {
      await this.#player.play(src, mergedOptions);
      if (this.#disposed) {
        return {
          ok: false,
          reason: "disposed",
          itemId,
          assetPath,
        };
      }
      if (this.#requestSeq !== seq) {
        return {
          ok: false,
          reason: "preempted",
          itemId,
          assetPath,
        };
      }
      return {
        ok: true,
        itemId,
        assetPath,
        src,
      };
    } catch (error) {
      if (this.#disposed) {
        return {
          ok: false,
          reason: "disposed",
          itemId,
          assetPath,
        };
      }
      if (this.#requestSeq !== seq) {
        return {
          ok: false,
          reason: "preempted",
          itemId,
          assetPath,
        };
      }
      this.#activeItemId = null;
      return {
        ok: false,
        reason: "playback_error",
        itemId,
        assetPath,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  stop(): void {
    this.#requestSeq += 1;
    this.#activeItemId = null;
    this.#player.stop();
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#requestSeq += 1;
    this.#activeItemId = null;
    if (this.#ownsPlayer) {
      this.#player.dispose();
    } else {
      this.#player.stop();
    }
  }
}
