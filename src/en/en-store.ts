import type {
  KoeNetworkClient,
  KoeStorage,
  VoicePlayer,
  VoicePlayerSnapshot,
} from "../platform/index.ts";
import type { SyncClient } from "../sync/index.ts";
import {
  createEnSeedLoader,
  resolveBuiltinSegments,
  toBlindSegmentView,
  withEnStorageLock,
  type EnBlindSegmentView,
  type EnRemoteFetchResult,
  type EnResolvedSegment,
  type EnSeedLoader,
} from "./seed-loader.ts";
import type {
  EnSeedPackManifest,
  EnSegmentTier,
} from "./seed-schema.ts";

export const EN_BLIND_PROGRESS_STORAGE_KEY = "en:blind_progress" as const;
export const EN_REWIND_SECONDS = 3 as const;

export type EnTierFilter = "all" | EnSegmentTier;
export type EnWorkspaceStage = "home" | "blind" | "reveal_ready";
export type EnSelfRating = "understood" | "partial" | "fuzzy";
export type EnPlaybackRate = 0.85 | 1.0;
export type EnPlaybackStatus =
  | "idle"
  | "loading"
  | "playing"
  | "paused"
  | "ended";

export interface EnBlindSegmentRecord {
  readonly segmentId: string;
  readonly selfRating: EnSelfRating | null;
  readonly keywordChoiceIndex: (0 | 1 | 2) | null;
  readonly keywordMatched: boolean | null;
  readonly completedAt: number;
  readonly listenCount: number;
}

export interface EnBlindOutcome {
  readonly segmentId: string;
  readonly selfRating: EnSelfRating | null;
  readonly keywordChoiceIndex: (0 | 1 | 2) | null;
  readonly keywordMatched: boolean | null;
  readonly persisted: boolean;
}

export interface EnBlindProgressDocument {
  readonly schemaVersion: 1;
  readonly records: Readonly<Record<string, EnBlindSegmentRecord>>;
  readonly lastSegmentId: string | null;
}

export interface EnStoreState {
  readonly hydrated: boolean;
  readonly loadingSeedPack: boolean;
  readonly loadingKeywordCheck: boolean;
  readonly seedSource: "builtin" | "manifest";
  readonly manifestVersion: string | null;
  readonly segments: readonly EnResolvedSegment[];
  readonly tierFilter: EnTierFilter;
  readonly stage: EnWorkspaceStage;
  readonly selectedSegmentId: string;
  readonly playbackRate: EnPlaybackRate;
  readonly playbackState: EnPlaybackStatus;
  readonly currentTimeSec: number;
  readonly durationSec: number;
  readonly audioNotice: string | null;
  readonly currentSelfRating: EnSelfRating | null;
  readonly currentKeywordChoice: (0 | 1 | 2) | null;
  readonly lastBlindOutcome: EnBlindOutcome | null;
  readonly progressRecords: Readonly<Record<string, EnBlindSegmentRecord>>;
  readonly vocabCount: number;
  readonly quotaNotice: string | null;
}

export interface EnStoreOptions {
  readonly storage: KoeStorage;
  readonly voicePlayer: VoicePlayer;
  readonly syncClient?: SyncClient;
  readonly networkClient?: KoeNetworkClient;
  readonly seedLoader?: EnSeedLoader;
  readonly manifestPath?: string;
  readonly now?: () => number;
}

const VALID_SELF_RATINGS = new Set<string>([
  "understood",
  "partial",
  "fuzzy",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeProgressDocument(raw: unknown): EnBlindProgressDocument {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1) {
    return { schemaVersion: 1, records: {}, lastSegmentId: null };
  }

  const sanitizedRecords: Record<string, EnBlindSegmentRecord> = {};
  if (isPlainRecord(raw.records)) {
    for (const [key, entry] of Object.entries(raw.records)) {
      if (!isPlainRecord(entry)) {
        continue;
      }
      const segmentId =
        typeof entry.segmentId === "string" && entry.segmentId.trim().length > 0
          ? entry.segmentId
          : key;
      const selfRating: EnSelfRating | null =
        typeof entry.selfRating === "string" &&
        VALID_SELF_RATINGS.has(entry.selfRating)
          ? (entry.selfRating as EnSelfRating)
          : null;
      const choice = entry.keywordChoiceIndex;
      let keywordChoiceIndex: (0 | 1 | 2) | null;
      if (choice === 0 || choice === 1 || choice === 2) {
        keywordChoiceIndex = choice;
      } else if (choice === null && selfRating !== null) {
        // R5 offline fallback record where remote segment had no keywordCheck
        keywordChoiceIndex = null;
      } else {
        continue;
      }
      const keywordMatched: boolean | null =
        keywordChoiceIndex === null
          ? null
          : typeof entry.keywordMatched === "boolean"
            ? entry.keywordMatched
            : false;
      const completedAt =
        typeof entry.completedAt === "number" &&
        Number.isFinite(entry.completedAt) &&
        entry.completedAt >= 0
          ? entry.completedAt
          : 0;
      const listenCount =
        typeof entry.listenCount === "number" &&
        Number.isSafeInteger(entry.listenCount) &&
        entry.listenCount >= 1
          ? entry.listenCount
          : 1;

      sanitizedRecords[segmentId] = {
        segmentId,
        selfRating,
        keywordChoiceIndex,
        keywordMatched,
        completedAt,
        listenCount,
      };
    }
  }

  const lastSegmentId =
    typeof raw.lastSegmentId === "string" && raw.lastSegmentId.trim().length > 0
      ? raw.lastSegmentId
      : null;

  return {
    schemaVersion: 1,
    records: sanitizedRecords,
    lastSegmentId,
  };
}

function pickRecommendedSegmentId(
  segments: readonly EnResolvedSegment[],
  records: Readonly<Record<string, EnBlindSegmentRecord>>,
  fallbackLastId: string | null,
): string {
  for (const seg of segments) {
    if (!Object.hasOwn(records, seg.id)) {
      return seg.id;
    }
  }
  if (
    fallbackLastId !== null &&
    segments.some((seg) => seg.id === fallbackLastId)
  ) {
    return fallbackLastId;
  }
  return segments[0]?.id ?? "";
}

export class EnStore {
  readonly storage: KoeStorage;
  readonly voicePlayer: VoicePlayer;
  readonly seedLoader: EnSeedLoader;
  private readonly now: () => number;

  private state: EnStoreState;
  private readonly listeners = new Set<(state: EnStoreState) => void>();
  private readonly unsubs: Array<() => void> = [];
  private hydratePromise: Promise<void> | null = null;
  private sessionCountedForSessionEpoch: number | null = null;
  private lastKnownSyncedCursor = -1;
  private disposed = false;

  /** Monotonic counter incremented on every blind session / navigation boundary (R3/R4). */
  private sessionEpoch = 0;
  /** Monotonic counter incremented whenever local progress persistence runs (R2). */
  private progressMutationEpoch = 0;
  /** Explicit playback ownership so EN never interferes with JA audio or stale sessions (R4). */
  private ownedPlaybackSessionEpoch: number | null = null;
  private ownedPlaybackSrc: string | null = null;

  constructor(options: EnStoreOptions) {
    this.storage = options.storage;
    this.voicePlayer = options.voicePlayer;
    this.now = options.now ?? (() => Date.now());
    this.seedLoader =
      options.seedLoader ??
      createEnSeedLoader({
        storage: options.storage,
        networkClient: options.networkClient,
        manifestPath: options.manifestPath,
      });

    const initialSegments = resolveBuiltinSegments();
    const initialSegment = initialSegments[0];

    this.state = {
      hydrated: false,
      loadingSeedPack: false,
      loadingKeywordCheck: false,
      seedSource: "builtin",
      manifestVersion: null,
      segments: initialSegments,
      tierFilter: "all",
      stage: "home",
      selectedSegmentId: initialSegment?.id ?? "",
      playbackRate: 1.0,
      playbackState: "idle",
      currentTimeSec: 0,
      durationSec: initialSegment?.durationSec ?? 0,
      audioNotice: null,
      currentSelfRating: null,
      currentKeywordChoice: null,
      lastBlindOutcome: null,
      progressRecords: {},
      vocabCount: 0,
      quotaNotice: null,
    };

    this.attachPlayerListeners();

    if (options.syncClient) {
      this.lastKnownSyncedCursor = options.syncClient.getState().cursor;
      this.unsubs.push(
        options.syncClient.subscribe((syncState) => {
          if (
            syncState.status === "synced" &&
            syncState.cursor !== this.lastKnownSyncedCursor
          ) {
            this.lastKnownSyncedCursor = syncState.cursor;
            void this.refreshVocabCount();
          }
        }),
      );
    }
  }

  getState(): EnStoreState {
    return this.state;
  }

  subscribe(listener: (state: EnStoreState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(patch: Partial<EnStoreState>): void {
    if (this.disposed) {
      return;
    }
    this.state = {
      ...this.state,
      ...patch,
    };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private isOwnedPlaybackActive(src: string | null): boolean {
    if (this.disposed) {
      return false;
    }
    if (
      this.ownedPlaybackSessionEpoch === null ||
      this.ownedPlaybackSessionEpoch !== this.sessionEpoch ||
      this.state.stage !== "blind" ||
      this.ownedPlaybackSrc === null ||
      src !== this.ownedPlaybackSrc
    ) {
      return false;
    }
    const seg = this.getSelectedSegment();
    return seg !== null && seg.audioUrl === src;
  }

  /**
   * Stops playback ONLY if EN currently owns the active `VoicePlayer` source,
   * guaranteeing JA channel audio is never disturbed (R4).
   */
  stopOwnedPlayback(): void {
    const ownedSrc = this.ownedPlaybackSrc;
    this.ownedPlaybackSessionEpoch = null;
    this.ownedPlaybackSrc = null;
    if (ownedSrc !== null && this.voicePlayer.src === ownedSrc) {
      this.voicePlayer.stop();
    }
  }

  private attachPlayerListeners(): void {
    this.unsubs.push(
      this.voicePlayer.onProgress((event) => {
        if (!this.isOwnedPlaybackActive(event.src)) {
          return;
        }
        const nextDuration =
          Number.isFinite(event.duration) && event.duration > 0
            ? event.duration
            : this.state.durationSec;
        this.setState({
          currentTimeSec: Math.max(0, event.currentTime),
          durationSec: nextDuration,
        });
      }),
    );

    this.unsubs.push(
      this.voicePlayer.onStateChange((snapshot: VoicePlayerSnapshot) => {
        if (!this.isOwnedPlaybackActive(snapshot.src)) {
          return;
        }
        const nextDuration =
          Number.isFinite(snapshot.duration) && snapshot.duration > 0
            ? snapshot.duration
            : this.state.durationSec;
        this.setState({
          playbackState: snapshot.state,
          currentTimeSec: Math.max(0, snapshot.currentTime),
          durationSec: nextDuration,
        });
      }),
    );

    this.unsubs.push(
      this.voicePlayer.onEnd((src) => {
        if (!this.isOwnedPlaybackActive(src)) {
          return;
        }
        this.setState({
          playbackState: "ended",
        });
      }),
    );

    this.unsubs.push(
      this.voicePlayer.onError((_error, src) => {
        if (!this.isOwnedPlaybackActive(src)) {
          return;
        }
        this.ownedPlaybackSessionEpoch = null;
        this.ownedPlaybackSrc = null;
        this.setState({
          playbackState: "idle",
          audioNotice:
            "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
        });
      }),
    );
  }

  /**
   * Hydrates once on cold start; subsequent UI remounts (e.g. responsive resize
   * or desktop sidebar mounting alongside workspace) skip redundant storage reads (R2).
   */
  ensureHydrated(): Promise<void> {
    if (this.state.hydrated) {
      return Promise.resolve();
    }
    return this.hydrate();
  }

  async hydrate(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.hydratePromise !== null) {
      return this.hydratePromise;
    }
    this.hydratePromise = this.runHydrate();
    try {
      await this.hydratePromise;
    } finally {
      this.hydratePromise = null;
    }
  }

  private async runHydrate(): Promise<void> {
    const startProgressEpoch = this.progressMutationEpoch;
    const startSessionEpoch = this.sessionEpoch;

    this.setState({ loadingSeedPack: true });
    const [catalog, rawProgress, enSnapshots] = await Promise.all([
      this.seedLoader.loadCatalog(),
      this.storage.readJson<unknown>(EN_BLIND_PROGRESS_STORAGE_KEY),
      this.storage.getSnapshotsByChannel("en"),
    ]);

    if (this.disposed) {
      return;
    }

    const progress = sanitizeProgressDocument(rawProgress);
    const vocabCount = countActiveEnVocab(enSnapshots);

    // R2 generation guard: if newer local mutations happened while hydrate() was
    // reading storage, merge older persisted records underneath newer in-memory state
    // so stale reads can never erase freshly saved progress.
    const mergedRecords: Readonly<Record<string, EnBlindSegmentRecord>> =
      this.progressMutationEpoch !== startProgressEpoch
        ? { ...progress.records, ...this.state.progressRecords }
        : progress.records;

    const userNavigatedDuringHydrate = this.sessionEpoch !== startSessionEpoch;
    const nextSelectedId = userNavigatedDuringHydrate
      ? catalog.segments.some((s) => s.id === this.state.selectedSegmentId)
        ? this.state.selectedSegmentId
        : (catalog.segments[0]?.id ?? "")
      : this.state.stage === "home"
        ? pickRecommendedSegmentId(
            catalog.segments,
            mergedRecords,
            progress.lastSegmentId,
          )
        : catalog.segments.some((s) => s.id === this.state.selectedSegmentId)
          ? this.state.selectedSegmentId
          : (catalog.segments[0]?.id ?? "");

    const selected =
      catalog.segments.find((s) => s.id === nextSelectedId) ??
      catalog.segments[0] ??
      null;

    this.setState({
      hydrated: true,
      loadingSeedPack: false,
      seedSource: catalog.source,
      manifestVersion: catalog.manifest?.version ?? null,
      segments: catalog.segments,
      selectedSegmentId: selected?.id ?? "",
      durationSec: userNavigatedDuringHydrate
        ? this.state.durationSec
        : (selected?.durationSec ?? 0),
      progressRecords: mergedRecords,
      vocabCount,
    });
  }

  async refreshVocabCount(): Promise<number> {
    if (this.disposed) {
      return this.state.vocabCount;
    }
    const enSnapshots = await this.storage.getSnapshotsByChannel("en");
    if (this.disposed) {
      return this.state.vocabCount;
    }
    const vocabCount = countActiveEnVocab(enSnapshots);
    this.setState({ vocabCount });
    return vocabCount;
  }

  async syncSeedPackFromCdn(
    overrideManifestPath?: string,
  ): Promise<EnRemoteFetchResult<EnSeedPackManifest>> {
    this.setState({ loadingSeedPack: true });
    try {
      const result =
        await this.seedLoader.fetchAndCacheManifest(overrideManifestPath);
      if (this.disposed) {
        return result;
      }
      if (result.ok) {
        if (!result.cacheWrite.ok) {
          this.setState({
            quotaNotice:
              result.cacheWrite.reason === "quota_exceeded"
                ? `本地存储已达上限，已保留原有数据（${result.cacheWrite.code}）`
                : "本地缓存接近 1.5 MB 热数据预算，已跳过写入",
          });
        }
        const catalog = await this.seedLoader.loadCatalog();
        if (this.disposed) {
          return result;
        }
        const selected =
          catalog.segments.find(
            (s) => s.id === this.state.selectedSegmentId,
          ) ?? catalog.segments[0];
        this.setState({
          seedSource: catalog.source,
          manifestVersion: catalog.manifest?.version ?? null,
          segments: catalog.segments,
          selectedSegmentId: selected?.id ?? "",
          durationSec: selected?.durationSec ?? 0,
        });
      }
      return result;
    } finally {
      this.setState({ loadingSeedPack: false });
    }
  }

  getSelectedSegment(): EnResolvedSegment | null {
    return (
      this.state.segments.find((s) => s.id === this.state.selectedSegmentId) ??
      this.state.segments[0] ??
      null
    );
  }

  getBlindSegmentView(): EnBlindSegmentView | null {
    const segment = this.getSelectedSegment();
    return segment ? toBlindSegmentView(segment) : null;
  }

  getFilteredSegments(): readonly EnResolvedSegment[] {
    const filter = this.state.tierFilter;
    if (filter === "all") {
      return this.state.segments;
    }
    return this.state.segments.filter((s) => s.tier === filter);
  }

  getNextRecommendedSegment(): EnResolvedSegment | null {
    for (const seg of this.state.segments) {
      if (!Object.hasOwn(this.state.progressRecords, seg.id)) {
        return seg;
      }
    }
    return this.state.segments[0] ?? null;
  }

  getCompletedCount(): number {
    let count = 0;
    for (const seg of this.state.segments) {
      if (Object.hasOwn(this.state.progressRecords, seg.id)) {
        count += 1;
      }
    }
    return count;
  }

  setTierFilter(filter: EnTierFilter): void {
    if (this.state.tierFilter === filter) {
      return;
    }
    this.setState({ tierFilter: filter });
  }

  /**
   * For remote-only manifest segments without built-in keywordCheck (R5), fetches
   * and validates `breakdown.json` on demand. If offline or invalid, clears loading
   * so Step 1 smoothly falls back to self-rating completion without deadlocking.
   */
  private async ensureKeywordCheckLoaded(
    segment: EnResolvedSegment,
    capturedSessionEpoch: number,
  ): Promise<void> {
    if (segment.keywordCheck !== null || !segment.breakdownPath) {
      return;
    }
    this.setState({ loadingKeywordCheck: true });
    try {
      const breakdown = await this.seedLoader.resolveSegmentBreakdown(segment, {
        fetchIfMissing: true,
      });
      if (
        this.disposed ||
        this.sessionEpoch !== capturedSessionEpoch ||
        this.state.selectedSegmentId !== segment.id
      ) {
        return;
      }
      if (breakdown !== null) {
        const updatedSegments = this.state.segments.map((item) =>
          item.id === segment.id
            ? { ...item, keywordCheck: breakdown.keywordCheck }
            : item,
        );
        this.setState({
          segments: updatedSegments,
          loadingKeywordCheck: false,
        });
        return;
      }
      this.setState({ loadingKeywordCheck: false });
    } catch {
      if (!this.disposed && this.sessionEpoch === capturedSessionEpoch) {
        this.setState({ loadingKeywordCheck: false });
      }
    }
  }

  selectSegment(
    segmentId: string,
    options: { readonly enterBlind?: boolean } = {},
  ): void {
    const target = this.state.segments.find((s) => s.id === segmentId);
    if (!target) {
      return;
    }

    const switchingSegment = target.id !== this.state.selectedSegmentId;
    const enterBlind = options.enterBlind === true;

    if (switchingSegment || enterBlind) {
      this.sessionEpoch += 1;
      this.stopOwnedPlayback();
      this.sessionCountedForSessionEpoch = null;
    }

    const nextStage: EnWorkspaceStage = enterBlind ? "blind" : this.state.stage;
    const resetSession = switchingSegment || enterBlind;

    this.setState({
      selectedSegmentId: target.id,
      stage: nextStage,
      playbackState: resetSession ? "idle" : this.state.playbackState,
      currentTimeSec: resetSession ? 0 : this.state.currentTimeSec,
      durationSec: target.durationSec,
      audioNotice: resetSession ? null : this.state.audioNotice,
      loadingKeywordCheck: false,
      currentSelfRating: resetSession ? null : this.state.currentSelfRating,
      currentKeywordChoice: resetSession
        ? null
        : this.state.currentKeywordChoice,
      lastBlindOutcome: resetSession ? null : this.state.lastBlindOutcome,
      quotaNotice: resetSession ? null : this.state.quotaNotice,
    });

    if (nextStage === "blind" && target.keywordCheck === null) {
      void this.ensureKeywordCheckLoaded(target, this.sessionEpoch);
    }
  }

  startNextBlindSession(): void {
    const next = this.getNextRecommendedSegment();
    if (!next) {
      return;
    }
    this.selectSegment(next.id, { enterBlind: true });
  }

  returnToHome(): void {
    this.sessionEpoch += 1;
    this.stopOwnedPlayback();
    this.setState({
      stage: "home",
      playbackState: "idle",
      currentTimeSec: 0,
      loadingKeywordCheck: false,
    });
  }

  pausePlayback(): void {
    if (
      this.ownedPlaybackSrc !== null &&
      this.voicePlayer.src === this.ownedPlaybackSrc
    ) {
      this.voicePlayer.pause();
    }
    if (
      this.state.playbackState === "playing" ||
      this.state.playbackState === "loading"
    ) {
      this.setState({ playbackState: "paused" });
    }
  }

  async togglePlayPause(): Promise<void> {
    const segment = this.getSelectedSegment();
    if (!segment || this.state.stage !== "blind") {
      return;
    }

    if (!segment.audioUrl) {
      this.setState({
        playbackState: "idle",
        audioNotice:
          "当前为离线内置段（音频尚未同步），可全程静音直接完成听后自评与关键词小选。",
      });
      return;
    }

    const isOwnedPlaying =
      this.isOwnedPlaybackActive(segment.audioUrl) &&
      (this.voicePlayer.state === "playing" ||
        this.voicePlayer.state === "loading");
    if (isOwnedPlaying) {
      this.voicePlayer.pause();
      this.setState({ playbackState: "paused" });
      return;
    }

    const capturedSessionEpoch = this.sessionEpoch;
    const audioUrl = segment.audioUrl;
    // Always pass an explicit `startAt` (including 0 on idle/ended/re-blind) so
    // reusing an AudioPlayer instance never resumes from a previous session's offset (R4).
    const startAt =
      this.state.playbackState === "ended" ||
      this.state.playbackState === "idle"
        ? 0
        : Math.max(0, this.state.currentTimeSec);

    this.ownedPlaybackSessionEpoch = capturedSessionEpoch;
    this.ownedPlaybackSrc = audioUrl;

    this.setState({
      audioNotice: null,
      playbackState: "loading",
      currentTimeSec: startAt,
    });

    try {
      await this.voicePlayer.play(audioUrl, {
        rate: this.state.playbackRate,
        startAt,
      });
      if (
        this.disposed ||
        this.sessionEpoch !== capturedSessionEpoch ||
        this.state.stage !== "blind"
      ) {
        if (this.voicePlayer.src === audioUrl) {
          this.voicePlayer.stop();
        }
        return;
      }
    } catch {
      if (this.disposed || this.sessionEpoch !== capturedSessionEpoch) {
        return;
      }
      this.ownedPlaybackSessionEpoch = null;
      this.ownedPlaybackSrc = null;
      this.setState({
        playbackState: "idle",
        audioNotice:
          "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
      });
    }
  }

  setPlaybackRate(rate: EnPlaybackRate): void {
    this.voicePlayer.setRate(rate);
    this.setState({ playbackRate: rate });
  }

  togglePlaybackRate(): void {
    const next: EnPlaybackRate = this.state.playbackRate === 1.0 ? 0.85 : 1.0;
    this.setPlaybackRate(next);
  }

  rewind3Seconds(): number {
    const segment = this.getSelectedSegment();
    const hasOwnedAudio =
      segment !== null &&
      segment.audioUrl !== null &&
      this.isOwnedPlaybackActive(segment.audioUrl) &&
      this.voicePlayer.src === segment.audioUrl &&
      Number.isFinite(this.voicePlayer.currentTime);
    const baseTime = hasOwnedAudio
      ? this.voicePlayer.currentTime
      : this.state.currentTimeSec;
    const target = Math.max(0, Number((baseTime - EN_REWIND_SECONDS).toFixed(3)));

    this.setState({ currentTimeSec: target });
    if (hasOwnedAudio) {
      this.voicePlayer.seek(target);
    }
    return target;
  }

  async setSelfRating(rating: EnSelfRating): Promise<void> {
    if (this.disposed || this.state.stage !== "blind") {
      return;
    }
    const segment = this.getSelectedSegment();
    if (!segment) {
      return;
    }
    const capturedSessionEpoch = this.sessionEpoch;
    this.setState({ currentSelfRating: rating });

    // Persist immediately if keyword check is already answered OR unavailable (R5 fallback).
    if (this.state.currentKeywordChoice !== null) {
      await this.persistBlindRecord(
        segment,
        capturedSessionEpoch,
        rating,
        this.state.currentKeywordChoice,
      );
    } else if (segment.keywordCheck === null && !this.state.loadingKeywordCheck) {
      await this.persistBlindRecord(
        segment,
        capturedSessionEpoch,
        rating,
        null,
      );
    }
  }

  async selectKeywordChoice(choiceIndex: 0 | 1 | 2): Promise<void> {
    if (this.disposed || this.state.stage !== "blind") {
      return;
    }
    const segment = this.getSelectedSegment();
    if (!segment || segment.keywordCheck === null) {
      return;
    }
    const capturedSessionEpoch = this.sessionEpoch;
    this.setState({ currentKeywordChoice: choiceIndex });
    await this.persistBlindRecord(
      segment,
      capturedSessionEpoch,
      this.state.currentSelfRating,
      choiceIndex,
    );
  }

  private persistBlindRecord(
    segment: EnResolvedSegment,
    capturedSessionEpoch: number,
    selfRating: EnSelfRating | null,
    keywordChoiceIndex: (0 | 1 | 2) | null,
  ): Promise<boolean> {
    this.progressMutationEpoch += 1;

    // R2: Serialize all read-modify-write operations on `en:blind_progress` per
    // `KoeStorage` so delayed writes for segment A can never clobber segment B.
    return withEnStorageLock(this.storage, async () => {
      if (this.disposed) {
        return false;
      }

      const rawExisting = await this.storage.readJson<unknown>(
        EN_BLIND_PROGRESS_STORAGE_KEY,
      );
      if (this.disposed) {
        return false;
      }

      const persistedDoc = sanitizeProgressDocument(rawExisting);
      const baseRecords: Record<string, EnBlindSegmentRecord> = {
        ...persistedDoc.records,
        ...this.state.progressRecords,
      };

      const existing = baseRecords[segment.id];
      const alreadyCountedThisSession =
        this.sessionCountedForSessionEpoch === capturedSessionEpoch;
      const listenCount = alreadyCountedThisSession
        ? (existing?.listenCount ?? 1)
        : (existing?.listenCount ?? 0) + 1;

      const keywordMatched: boolean | null =
        keywordChoiceIndex === null
          ? null
          : segment.keywordCheck !== null
            ? keywordChoiceIndex === segment.keywordCheck.correctIndex
            : false;

      const nextRecord: EnBlindSegmentRecord = {
        segmentId: segment.id,
        selfRating,
        keywordChoiceIndex,
        keywordMatched,
        completedAt: this.now(),
        listenCount,
      };

      const nextRecords: Record<string, EnBlindSegmentRecord> = {
        ...baseRecords,
        [segment.id]: nextRecord,
      };

      const doc: EnBlindProgressDocument = {
        schemaVersion: 1,
        records: nextRecords,
        lastSegmentId: segment.id,
      };

      // Protocol invariant: blind-listening progress is strictly local (en:blind_progress)
      // and NEVER enqueued into SyncClient outbox (only ja_kana & en_vocab sync).
      const writeResult = await this.storage.writeJsonSafe(
        EN_BLIND_PROGRESS_STORAGE_KEY,
        doc,
      );
      if (this.disposed) {
        return false;
      }

      this.progressMutationEpoch += 1;

      const stillSameSession =
        this.sessionEpoch === capturedSessionEpoch &&
        this.state.selectedSegmentId === segment.id;

      if (!writeResult.ok) {
        // R2 honest failure: do NOT add unsaved record into `progressRecords`
        // and clearly flag `persisted: false` so UI never claims "已记录".
        this.setState({
          quotaNotice: `本地存储已达上限，本段记录未能保存（${writeResult.code}），已有本地进度已保留`,
          ...(stillSameSession
            ? {
                lastBlindOutcome: {
                  segmentId: segment.id,
                  selfRating,
                  keywordChoiceIndex,
                  keywordMatched,
                  persisted: false,
                },
              }
            : {}),
        });
        return false;
      }

      this.sessionCountedForSessionEpoch = capturedSessionEpoch;
      this.setState({
        progressRecords: nextRecords,
        quotaNotice: null,
        ...(stillSameSession
          ? {
              lastBlindOutcome: {
                segmentId: segment.id,
                selfRating,
                keywordChoiceIndex,
                keywordMatched,
                persisted: true,
              },
            }
          : {}),
      });
      return true;
    });
  }

  canEnterReveal(): boolean {
    if (this.state.stage !== "blind" || this.state.loadingKeywordCheck) {
      return false;
    }
    const segment = this.getSelectedSegment();
    if (!segment) {
      return false;
    }
    if (this.state.currentSelfRating === null) {
      return false;
    }
    if (segment.keywordCheck === null) {
      // R5 no-deadlock fallback: remote segment with unavailable breakdown
      // unlocks Step 2 once post-listening self-rating is completed.
      return true;
    }
    return this.state.currentKeywordChoice !== null;
  }

  async enterRevealStep(): Promise<boolean> {
    if (!this.canEnterReveal()) {
      return false;
    }
    const segment = this.getSelectedSegment();
    if (!segment) {
      return false;
    }

    // R3: Capture segment + session generation before async persistence so a
    // mid-flight segment switch cannot push an unanswered segment into reveal_ready.
    const capturedSegmentId = segment.id;
    const capturedSessionEpoch = this.sessionEpoch;
    const capturedRating = this.state.currentSelfRating;
    const capturedChoice = this.state.currentKeywordChoice;

    await this.persistBlindRecord(
      segment,
      capturedSessionEpoch,
      capturedRating,
      capturedChoice,
    );

    if (
      this.disposed ||
      this.sessionEpoch !== capturedSessionEpoch ||
      this.state.stage !== "blind" ||
      this.state.selectedSegmentId !== capturedSegmentId ||
      !this.canEnterReveal()
    ) {
      return false;
    }

    this.stopOwnedPlayback();
    this.setState({
      stage: "reveal_ready",
      playbackState: "idle",
      currentTimeSec: 0,
    });
    return true;
  }

  reenterBlindStep(): void {
    const segment = this.getSelectedSegment();
    this.sessionEpoch += 1;
    this.stopOwnedPlayback();
    this.sessionCountedForSessionEpoch = null;
    this.setState({
      stage: "blind",
      currentTimeSec: 0,
      playbackState: "idle",
      audioNotice: null,
      loadingKeywordCheck: false,
      currentSelfRating: null,
      currentKeywordChoice: null,
      lastBlindOutcome: null,
      quotaNotice: null,
    });
    if (segment && segment.keywordCheck === null) {
      void this.ensureKeywordCheckLoaded(segment, this.sessionEpoch);
    }
  }

  goToNextSegment(): void {
    const segments = this.state.segments;
    if (segments.length === 0) {
      return;
    }
    const currentIndex = segments.findIndex(
      (s) => s.id === this.state.selectedSegmentId,
    );
    const nextIndex =
      currentIndex >= 0 ? (currentIndex + 1) % segments.length : 0;
    const next = segments[nextIndex];
    if (next) {
      this.selectSegment(next.id, { enterBlind: true });
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.sessionEpoch += 1;
    this.stopOwnedPlayback();
    this.disposed = true;
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        // Ignore teardown failures.
      }
    }
    this.unsubs.length = 0;
    this.listeners.clear();
  }
}

function countActiveEnVocab(
  snapshots: readonly { readonly channel: string; readonly state?: unknown }[],
): number {
  let count = 0;
  for (const snap of snapshots) {
    if (snap.channel !== "en" || !snap.state || typeof snap.state !== "object") {
      continue;
    }
    const rec = snap.state as { archived?: unknown };
    if (!rec.archived) {
      count += 1;
    }
  }
  return count;
}

export function createEnStore(options: EnStoreOptions): EnStore {
  return new EnStore(options);
}
