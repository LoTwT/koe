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
  type EnLoadedCatalog,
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

interface EnSegmentAssetIdentity {
  readonly segmentId: string;
  readonly manifestVersion: string | null;
  readonly breakdownPath: string | null;
  readonly audioUrl: string | null;
}

interface BlindRecordPatchInput {
  readonly segmentId: string;
  readonly selfRating: EnSelfRating | null;
  readonly keywordChoiceIndex: (0 | 1 | 2) | null;
  readonly keywordMatched: boolean | null;
  readonly completedAt: number;
  readonly incrementListenCount: boolean;
}

type BlindPatchWriteResult =
  | {
      readonly ok: true;
      readonly record: EnBlindSegmentRecord;
      readonly records: Readonly<Record<string, EnBlindSegmentRecord>>;
    }
  | {
      readonly ok: false;
      readonly code: "ERR_NSH_QUOTA_EXCEEDED";
    };

const VALID_SELF_RATINGS = new Set<string>([
  "understood",
  "partial",
  "fuzzy",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getSegmentAssetIdentity(
  segment: EnResolvedSegment | null,
): EnSegmentAssetIdentity | null {
  if (!segment) {
    return null;
  }
  return {
    segmentId: segment.id,
    manifestVersion: segment.manifestVersion,
    breakdownPath: segment.breakdownPath,
    audioUrl: segment.audioUrl,
  };
}

function isSameAssetIdentity(
  a: EnSegmentAssetIdentity | null,
  b: EnSegmentAssetIdentity | null,
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    a.segmentId === b.segmentId &&
    a.manifestVersion === b.manifestVersion &&
    a.breakdownPath === b.breakdownPath &&
    a.audioUrl === b.audioUrl
  );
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

/**
 * R2.1: Store-lifecycle-independent single-segment patch persistence.
 *
 * Once accepted, runs inside the shared per-`KoeStorage` mutex even if the
 * originating `EnStore` is disposed before the lock is acquired. Inside the
 * lock it always re-reads the latest persisted `en:blind_progress` document
 * and merges ONLY `patch.segmentId`, so a stale store can never roll back
 * records written by another store instance.
 */
function persistBlindSegmentPatch(
  storage: KoeStorage,
  patch: BlindRecordPatchInput,
): Promise<BlindPatchWriteResult> {
  return withEnStorageLock(storage, async () => {
    const rawExisting = await storage.readJson<unknown>(
      EN_BLIND_PROGRESS_STORAGE_KEY,
    );
    const persistedDoc = sanitizeProgressDocument(rawExisting);
    const existing = persistedDoc.records[patch.segmentId];
    const listenCount = patch.incrementListenCount
      ? (existing?.listenCount ?? 0) + 1
      : (existing?.listenCount ?? 1);

    const nextRecord: EnBlindSegmentRecord = {
      segmentId: patch.segmentId,
      selfRating: patch.selfRating,
      keywordChoiceIndex: patch.keywordChoiceIndex,
      keywordMatched: patch.keywordMatched,
      completedAt: patch.completedAt,
      listenCount,
    };

    const nextRecords: Record<string, EnBlindSegmentRecord> = {
      ...persistedDoc.records,
      [patch.segmentId]: nextRecord,
    };

    const doc: EnBlindProgressDocument = {
      schemaVersion: 1,
      records: nextRecords,
      lastSegmentId: patch.segmentId,
    };

    // Protocol invariant: blind-listening progress is strictly local
    // (`en:blind_progress`) and NEVER enqueued into SyncClient outbox.
    const writeResult = await storage.writeJsonSafe(
      EN_BLIND_PROGRESS_STORAGE_KEY,
      doc,
    );
    if (!writeResult.ok) {
      return { ok: false, code: writeResult.code };
    }

    return {
      ok: true,
      record: nextRecord,
      records: nextRecords,
    };
  });
}

function readBlindProgressSerialized(
  storage: KoeStorage,
): Promise<EnBlindProgressDocument> {
  return withEnStorageLock(storage, async () => {
    const raw = await storage.readJson<unknown>(EN_BLIND_PROGRESS_STORAGE_KEY);
    return sanitizeProgressDocument(raw);
  });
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
  private listenCountClaimedForSessionEpoch: number | null = null;
  private lastKnownSyncedCursor = -1;
  private disposed = false;

  /** Monotonic counter incremented on every blind session / navigation / catalog-identity boundary. */
  private sessionEpoch = 0;
  /** Monotonic counter incremented whenever local progress persistence runs (R2). */
  private progressMutationEpoch = 0;
  /** Monotonic token for each EN `play()` call so stale promises never stop newer playback (R4.1). */
  private nextPlayToken = 0;
  private activeOwnedPlayToken: number | null = null;
  private ownedPlaybackSessionEpoch: number | null = null;
  private ownedPlaybackSrc: string | null = null;
  /** Monotonic token for async breakdown loading (R3/R5/R7). */
  private nextBreakdownLoadToken = 0;
  private activeBreakdownLoadToken = 0;
  /**
   * Tracks the highest remote manifest commit sequence applied to this Store (R9.1).
   * Kept distinct from local `hydrate()` reads so a later-started local hydrate
   * never blocks an already-committed remote sync, while a stale local hydrate
   * never rolls back a remote catalog applied while it was in flight.
   */
  private appliedRemoteCatalogSeq = 0;
  private pendingCatalogOps = 0;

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
      this.activeOwnedPlayToken === null ||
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

  private hasActiveSharedPlayerOwnership(): boolean {
    if (
      this.activeOwnedPlayToken === null ||
      this.ownedPlaybackSrc === null ||
      this.voicePlayer.src !== this.ownedPlaybackSrc
    ) {
      return false;
    }
    const s = this.voicePlayer.state;
    return s === "playing" || s === "loading" || s === "paused";
  }

  /**
   * Stops playback ONLY if EN currently owns the active `VoicePlayer` source,
   * and restores the shared player's default `1.0x` rate afterward so EN `0.85x`
   * never leaks to subsequent JA playback (R4.1 / R4.2).
   * If JA has already taken over `voicePlayer.src`, neither playback nor rate
   * is touched.
   */
  stopOwnedPlayback(): void {
    const ownedSrc = this.ownedPlaybackSrc;
    const hadOwnership =
      this.activeOwnedPlayToken !== null && ownedSrc !== null;
    this.activeOwnedPlayToken = null;
    this.ownedPlaybackSessionEpoch = null;
    this.ownedPlaybackSrc = null;

    if (hadOwnership && this.voicePlayer.src === ownedSrc) {
      this.voicePlayer.stop();
      if (this.voicePlayer.src === null && this.voicePlayer.rate !== 1.0) {
        this.voicePlayer.setRate(1.0);
      }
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
        const ownedSrc = this.ownedPlaybackSrc;
        this.activeOwnedPlayToken = null;
        this.ownedPlaybackSessionEpoch = null;
        this.ownedPlaybackSrc = null;
        if (
          (this.voicePlayer.src === null || this.voicePlayer.src === ownedSrc) &&
          this.voicePlayer.state === "idle" &&
          this.voicePlayer.rate !== 1.0
        ) {
          this.voicePlayer.setRate(1.0);
        }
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
    const startRemoteCatalogSeq = this.appliedRemoteCatalogSeq;
    const startProgressEpoch = this.progressMutationEpoch;
    const startSessionEpoch = this.sessionEpoch;

    this.pendingCatalogOps += 1;
    this.setState({ loadingSeedPack: true });

    try {
      // R2.1: Read `en:blind_progress` through the same shared per-storage lock so
      // a newly mounted Store automatically waits for any old Store's in-flight write.
      const [catalog, progress, enSnapshots] = await Promise.all([
        this.seedLoader.loadCatalog(),
        readBlindProgressSerialized(this.storage),
        this.storage.getSnapshotsByChannel("en"),
      ]);

      if (this.disposed) {
        return;
      }

      const vocabCount = countActiveEnVocab(enSnapshots);
      const mergedRecords: Readonly<Record<string, EnBlindSegmentRecord>> =
        this.progressMutationEpoch !== startProgressEpoch
          ? { ...progress.records, ...this.state.progressRecords }
          : progress.records;

      // R9 / R9.1: If a remote catalog commit was applied while this local
      // hydrate was in flight, never roll back the newer remote catalog or
      // clear the active session — only finish non-catalog hydration fields.
      if (this.appliedRemoteCatalogSeq > startRemoteCatalogSeq) {
        this.setState({
          hydrated: true,
          progressRecords: mergedRecords,
          vocabCount,
        });
        return;
      }

      this.applyCatalog(catalog, {
        progressRecords: mergedRecords,
        lastSegmentId: progress.lastSegmentId,
        vocabCount,
        preserveHomeSelection: this.sessionEpoch !== startSessionEpoch,
        markHydrated: true,
      });
    } finally {
      this.pendingCatalogOps = Math.max(0, this.pendingCatalogOps - 1);
      if (!this.disposed) {
        this.setState({ loadingSeedPack: this.pendingCatalogOps > 0 });
      }
    }
  }

  /**
   * Unified catalog replacement entrypoint (R3 / R5 / R7).
   *
   * Compares the full asset identity `(segmentId, manifestVersion, breakdownPath,
   * audioUrl)` of the currently selected segment before and after replacement.
   * Whenever the segment vanishes or any version/path changes, immediately bumps
   * `sessionEpoch`, stops EN-owned playback, clears stale answers & breakdown
   * loading flags, and triggers fresh keywordCheck loading if in blind stage.
   */
  private applyCatalog(
    catalog: EnLoadedCatalog,
    options: {
      readonly progressRecords?: Readonly<Record<string, EnBlindSegmentRecord>>;
      readonly lastSegmentId?: string | null;
      readonly vocabCount?: number;
      readonly preserveHomeSelection?: boolean;
      readonly markHydrated?: boolean;
    } = {},
  ): void {
    if (this.disposed) {
      return;
    }

    const nextRecords = options.progressRecords ?? this.state.progressRecords;
    const prevSegment = this.getSelectedSegment();
    const prevIdentity = getSegmentAssetIdentity(prevSegment);

    const keepExistingSegmentId =
      (this.state.stage !== "home" || options.preserveHomeSelection === true) &&
      catalog.segments.some((s) => s.id === this.state.selectedSegmentId);

    const nextSelectedId = keepExistingSegmentId
      ? this.state.selectedSegmentId
      : pickRecommendedSegmentId(
          catalog.segments,
          nextRecords,
          options.lastSegmentId ?? null,
        );

    const nextSegment =
      catalog.segments.find((s) => s.id === nextSelectedId) ??
      catalog.segments[0] ??
      null;
    const nextIdentity = getSegmentAssetIdentity(nextSegment);
    const identityChanged = !isSameAssetIdentity(prevIdentity, nextIdentity);

    let nextStage: EnWorkspaceStage = this.state.stage;
    if (identityChanged) {
      this.sessionEpoch += 1;
      this.activeBreakdownLoadToken = 0;
      this.listenCountClaimedForSessionEpoch = null;
      this.stopOwnedPlayback();
      if (nextStage === "reveal_ready") {
        nextStage = nextSegment ? "blind" : "home";
      }
    }

    const basePatch: Partial<EnStoreState> = {
      ...(options.markHydrated ? { hydrated: true } : {}),
      seedSource: catalog.source,
      manifestVersion: catalog.manifest?.version ?? null,
      segments: catalog.segments,
      selectedSegmentId: nextSegment?.id ?? "",
      progressRecords: nextRecords,
      ...(options.vocabCount !== undefined
        ? { vocabCount: options.vocabCount }
        : {}),
    };

    if (identityChanged) {
      this.setState({
        ...basePatch,
        stage: nextStage,
        playbackState: "idle",
        currentTimeSec: 0,
        durationSec: nextSegment?.durationSec ?? 0,
        audioNotice: null,
        loadingKeywordCheck: false,
        currentSelfRating: null,
        currentKeywordChoice: null,
        lastBlindOutcome: null,
        // R11.1: Clear previous segment's quotaNotice when catalog replacement switches segment/asset identity.
        quotaNotice: null,
      });

      if (
        nextStage === "blind" &&
        nextSegment !== null &&
        nextSegment.keywordCheck === null &&
        nextSegment.breakdownPath !== null
      ) {
        void this.ensureKeywordCheckLoaded(nextSegment, this.sessionEpoch);
      }
      return;
    }

    this.setState({
      ...basePatch,
      durationSec:
        this.state.playbackState === "idle"
          ? (nextSegment?.durationSec ?? this.state.durationSec)
          : this.state.durationSec,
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
    this.pendingCatalogOps += 1;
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
          return result;
        }

        // R9.1: Coordinate remote commits by their Storage commit sequence so
        // an out-of-order older CDN response never overwrites a newer commit,
        // while a local hydrate() never blocks this remote update.
        if (result.commitSeq < this.appliedRemoteCatalogSeq) {
          return result;
        }
        const catalog = await this.seedLoader.loadCatalog();
        if (this.disposed || result.commitSeq < this.appliedRemoteCatalogSeq) {
          return result;
        }
        this.appliedRemoteCatalogSeq = result.commitSeq;
        this.applyCatalog(catalog);
      }
      return result;
    } finally {
      this.pendingCatalogOps = Math.max(0, this.pendingCatalogOps - 1);
      if (!this.disposed) {
        this.setState({ loadingSeedPack: this.pendingCatalogOps > 0 });
      }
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
   * and validates `breakdown.json` on demand. Captures the full 4-tuple
   * `(sessionEpoch, segmentId, manifestVersion, breakdownPath)` plus load token
   * so stale v1 responses can never pollute v2 segments or clear newer loading
   * state (R3 / R5 / R7).
   */
  private async ensureKeywordCheckLoaded(
    segment: EnResolvedSegment,
    capturedSessionEpoch: number,
  ): Promise<void> {
    if (segment.keywordCheck !== null || !segment.breakdownPath) {
      return;
    }

    const loadToken = ++this.nextBreakdownLoadToken;
    this.activeBreakdownLoadToken = loadToken;
    const capturedSegmentId = segment.id;
    const capturedManifestVersion = segment.manifestVersion;
    const capturedBreakdownPath = segment.breakdownPath;

    this.setState({ loadingKeywordCheck: true });

    const matchesCurrentTarget = (): boolean => {
      if (
        this.disposed ||
        this.activeBreakdownLoadToken !== loadToken ||
        this.sessionEpoch !== capturedSessionEpoch
      ) {
        return false;
      }
      const current = this.getSelectedSegment();
      return (
        current !== null &&
        current.id === capturedSegmentId &&
        current.manifestVersion === capturedManifestVersion &&
        current.breakdownPath === capturedBreakdownPath
      );
    };

    try {
      const breakdown = await this.seedLoader.resolveSegmentBreakdown(segment, {
        fetchIfMissing: true,
      });
      if (!matchesCurrentTarget()) {
        return;
      }
      if (breakdown !== null) {
        const updatedSegments = this.state.segments.map((item) =>
          item.id === capturedSegmentId &&
          item.manifestVersion === capturedManifestVersion &&
          item.breakdownPath === capturedBreakdownPath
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
      if (matchesCurrentTarget()) {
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
    const resetSession = switchingSegment || enterBlind;

    if (resetSession) {
      this.sessionEpoch += 1;
      this.activeBreakdownLoadToken = 0;
      this.listenCountClaimedForSessionEpoch = null;
      this.stopOwnedPlayback();
    }

    const nextStage: EnWorkspaceStage = enterBlind ? "blind" : this.state.stage;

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
    this.activeBreakdownLoadToken = 0;
    this.stopOwnedPlayback();
    this.setState({
      stage: "home",
      playbackState: "idle",
      currentTimeSec: 0,
      loadingKeywordCheck: false,
    });
  }

  pausePlayback(): void {
    if (this.hasActiveSharedPlayerOwnership()) {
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
    const myPlayToken = ++this.nextPlayToken;
    const audioUrl = segment.audioUrl;
    const startAt =
      this.state.playbackState === "ended" ||
      this.state.playbackState === "idle"
        ? 0
        : Math.max(0, this.state.currentTimeSec);

    this.activeOwnedPlayToken = myPlayToken;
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
      // R4.1: Check exact play token! If superseded by a newer EN play() on the
      // same URL, or by stop/dispose, simply exit without calling voicePlayer.stop()
      // (VoicePlayer already isolated/disposed the superseded underlying player).
      if (
        this.disposed ||
        this.activeOwnedPlayToken !== myPlayToken ||
        this.sessionEpoch !== capturedSessionEpoch ||
        this.state.stage !== "blind"
      ) {
        return;
      }
    } catch {
      if (
        this.disposed ||
        this.activeOwnedPlayToken !== myPlayToken ||
        this.sessionEpoch !== capturedSessionEpoch
      ) {
        return;
      }
      this.activeOwnedPlayToken = null;
      this.ownedPlaybackSessionEpoch = null;
      this.ownedPlaybackSrc = null;
      if (
        (this.voicePlayer.src === null || this.voicePlayer.src === audioUrl) &&
        this.voicePlayer.state === "idle" &&
        this.voicePlayer.rate !== 1.0
      ) {
        this.voicePlayer.setRate(1.0);
      }
      this.setState({
        playbackState: "idle",
        audioNotice:
          "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
      });
    }
  }

  /**
   * R4.2: Only mutates the shared `VoicePlayer` rate while EN actively owns
   * playback; otherwise updates EN's local rate preference so subsequent JA
   * playback never inherits EN's `0.85x` speed.
   */
  setPlaybackRate(rate: EnPlaybackRate): void {
    this.setState({ playbackRate: rate });
    if (this.hasActiveSharedPlayerOwnership()) {
      this.voicePlayer.setRate(rate);
    }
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

  private async persistBlindRecord(
    segment: EnResolvedSegment,
    capturedSessionEpoch: number,
    selfRating: EnSelfRating | null,
    keywordChoiceIndex: (0 | 1 | 2) | null,
  ): Promise<boolean> {
    this.progressMutationEpoch += 1;

    const incrementListenCount =
      this.listenCountClaimedForSessionEpoch !== capturedSessionEpoch;
    this.listenCountClaimedForSessionEpoch = capturedSessionEpoch;

    const keywordMatched: boolean | null =
      keywordChoiceIndex === null
        ? null
        : segment.keywordCheck !== null
          ? keywordChoiceIndex === segment.keywordCheck.correctIndex
          : false;

    const result = await persistBlindSegmentPatch(this.storage, {
      segmentId: segment.id,
      selfRating,
      keywordChoiceIndex,
      keywordMatched,
      completedAt: this.now(),
      incrementListenCount,
    });

    // Storage write has already committed cleanly even if the store was disposed
    // while waiting on the lock (R2.1). Only skip updating in-memory UI state.
    if (this.disposed) {
      return result.ok;
    }

    this.progressMutationEpoch += 1;
    const stillSameSession =
      this.sessionEpoch === capturedSessionEpoch &&
      this.state.selectedSegmentId === segment.id;

    if (!result.ok) {
      if (
        incrementListenCount &&
        this.listenCountClaimedForSessionEpoch === capturedSessionEpoch
      ) {
        this.listenCountClaimedForSessionEpoch = null;
      }
      // R11: Only surface segment-level quotaNotice if this failed write still
      // belongs to the active (sessionEpoch, segmentId).
      if (stillSameSession) {
        this.setState({
          quotaNotice: `本地存储已达上限，本段记录未能保存（${result.code}），已有本地进度已保留`,
          lastBlindOutcome: {
            segmentId: segment.id,
            selfRating,
            keywordChoiceIndex,
            keywordMatched,
            persisted: false,
          },
        });
      }
      return false;
    }

    // R11: Always refresh progressRecords with committed storage state, but only
    // clear quotaNotice / update lastBlindOutcome for the active session.
    this.setState({
      progressRecords: result.records,
      ...(stillSameSession
        ? {
            quotaNotice: null,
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
    this.activeBreakdownLoadToken = 0;
    this.listenCountClaimedForSessionEpoch = null;
    this.stopOwnedPlayback();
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
    this.activeBreakdownLoadToken = 0;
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
