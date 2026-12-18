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
  readonly keywordChoiceIndex: 0 | 1 | 2;
  readonly keywordMatched: boolean;
  readonly completedAt: number;
  readonly listenCount: number;
}

export interface EnBlindProgressDocument {
  readonly schemaVersion: 1;
  readonly records: Readonly<Record<string, EnBlindSegmentRecord>>;
  readonly lastSegmentId: string | null;
}

export interface EnStoreState {
  readonly hydrated: boolean;
  readonly loadingSeedPack: boolean;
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
      if (choice !== 0 && choice !== 1 && choice !== 2) {
        continue;
      }
      const keywordMatched =
        typeof entry.keywordMatched === "boolean"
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
        keywordChoiceIndex: choice,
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
  private sessionCountedForSegmentId: string | null = null;
  private lastKnownSyncedCursor = -1;
  private disposed = false;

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

  private attachPlayerListeners(): void {
    const matchesActiveAudio = (src: string | null): boolean => {
      const seg = this.getSelectedSegment();
      return seg !== null && seg.audioUrl !== null && src === seg.audioUrl;
    };

    this.unsubs.push(
      this.voicePlayer.onProgress((event) => {
        if (!matchesActiveAudio(event.src)) {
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
        if (!matchesActiveAudio(snapshot.src)) {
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
        if (!matchesActiveAudio(src)) {
          return;
        }
        this.setState({
          playbackState: "ended",
        });
      }),
    );

    this.unsubs.push(
      this.voicePlayer.onError((_error, src) => {
        if (!matchesActiveAudio(src)) {
          return;
        }
        this.setState({
          playbackState: "idle",
          audioNotice:
            "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
        });
      }),
    );
  }

  async hydrate(): Promise<void> {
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
    this.setState({ loadingSeedPack: true });
    const [catalog, rawProgress, enSnapshots] = await Promise.all([
      this.seedLoader.loadCatalog(),
      this.storage.readJson<unknown>(EN_BLIND_PROGRESS_STORAGE_KEY),
      this.storage.getSnapshotsByChannel("en"),
    ]);

    const progress = sanitizeProgressDocument(rawProgress);
    const vocabCount = countActiveEnVocab(enSnapshots);
    const nextSelectedId =
      this.state.stage === "home"
        ? pickRecommendedSegmentId(
            catalog.segments,
            progress.records,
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
      durationSec: selected?.durationSec ?? 0,
      progressRecords: progress.records,
      vocabCount,
    });
  }

  async refreshVocabCount(): Promise<number> {
    const enSnapshots = await this.storage.getSnapshotsByChannel("en");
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

  selectSegment(
    segmentId: string,
    options: { readonly enterBlind?: boolean } = {},
  ): void {
    const target = this.state.segments.find((s) => s.id === segmentId);
    if (!target) {
      return;
    }

    const switchingSegment = target.id !== this.state.selectedSegmentId;
    if (switchingSegment) {
      this.voicePlayer.pause();
    }

    const enterBlind = options.enterBlind === true;
    if (switchingSegment || enterBlind) {
      this.sessionCountedForSegmentId = null;
    }

    this.setState({
      selectedSegmentId: target.id,
      stage: enterBlind ? "blind" : this.state.stage,
      playbackState: "idle",
      currentTimeSec: 0,
      durationSec: target.durationSec,
      audioNotice: null,
      currentSelfRating: switchingSegment || enterBlind ? null : this.state.currentSelfRating,
      currentKeywordChoice: switchingSegment || enterBlind ? null : this.state.currentKeywordChoice,
    });
  }

  startNextBlindSession(): void {
    const next = this.getNextRecommendedSegment();
    if (!next) {
      return;
    }
    this.selectSegment(next.id, { enterBlind: true });
  }

  returnToHome(): void {
    this.voicePlayer.pause();
    this.setState({
      stage: "home",
      playbackState:
        this.state.playbackState === "playing" ||
        this.state.playbackState === "loading"
          ? "paused"
          : this.state.playbackState,
    });
  }

  pausePlayback(): void {
    this.voicePlayer.pause();
    if (
      this.state.playbackState === "playing" ||
      this.state.playbackState === "loading"
    ) {
      this.setState({ playbackState: "paused" });
    }
  }

  async togglePlayPause(): Promise<void> {
    const segment = this.getSelectedSegment();
    if (!segment) {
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

    const isSameSource = this.voicePlayer.src === segment.audioUrl;
    if (
      isSameSource &&
      (this.voicePlayer.state === "playing" ||
        this.voicePlayer.state === "loading")
    ) {
      this.voicePlayer.pause();
      this.setState({ playbackState: "paused" });
      return;
    }

    const startAt =
      this.state.playbackState === "ended"
        ? 0
        : Math.max(0, this.state.currentTimeSec);

    this.setState({
      audioNotice: null,
      playbackState: "loading",
    });

    try {
      await this.voicePlayer.play(segment.audioUrl, {
        rate: this.state.playbackRate,
        startAt: startAt > 0 ? startAt : undefined,
      });
    } catch {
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
    const hasActiveSameAudio =
      segment !== null &&
      segment.audioUrl !== null &&
      this.voicePlayer.src === segment.audioUrl &&
      Number.isFinite(this.voicePlayer.currentTime);
    const baseTime = hasActiveSameAudio
      ? this.voicePlayer.currentTime
      : this.state.currentTimeSec;
    const target = Math.max(0, Number((baseTime - EN_REWIND_SECONDS).toFixed(3)));

    this.setState({ currentTimeSec: target });
    if (hasActiveSameAudio) {
      this.voicePlayer.seek(target);
    }
    return target;
  }

  async setSelfRating(rating: EnSelfRating): Promise<void> {
    this.setState({ currentSelfRating: rating });
    if (this.state.currentKeywordChoice !== null) {
      await this.persistBlindRecord(rating, this.state.currentKeywordChoice);
    }
  }

  async selectKeywordChoice(choiceIndex: 0 | 1 | 2): Promise<void> {
    this.setState({ currentKeywordChoice: choiceIndex });
    await this.persistBlindRecord(this.state.currentSelfRating, choiceIndex);
  }

  private async persistBlindRecord(
    selfRating: EnSelfRating | null,
    keywordChoiceIndex: 0 | 1 | 2,
  ): Promise<boolean> {
    const segment = this.getSelectedSegment();
    if (!segment) {
      return false;
    }

    const existing = this.state.progressRecords[segment.id];
    const alreadyCountedThisSession =
      this.sessionCountedForSegmentId === segment.id;
    const listenCount = alreadyCountedThisSession
      ? (existing?.listenCount ?? 1)
      : (existing?.listenCount ?? 0) + 1;
    this.sessionCountedForSegmentId = segment.id;

    const keywordMatched =
      segment.keywordCheck !== null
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
      ...this.state.progressRecords,
      [segment.id]: nextRecord,
    };

    this.setState({
      progressRecords: nextRecords,
      quotaNotice: null,
    });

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
    if (!writeResult.ok) {
      this.setState({
        quotaNotice: `进度保存受限，已有本地数据已保留（${writeResult.code}）`,
      });
      return false;
    }
    return true;
  }

  canEnterReveal(): boolean {
    return this.state.currentKeywordChoice !== null;
  }

  async enterRevealStep(): Promise<boolean> {
    if (this.state.currentKeywordChoice === null) {
      return false;
    }
    await this.persistBlindRecord(
      this.state.currentSelfRating,
      this.state.currentKeywordChoice,
    );
    this.voicePlayer.pause();
    this.setState({
      stage: "reveal_ready",
      playbackState:
        this.state.playbackState === "playing" ||
        this.state.playbackState === "loading"
          ? "paused"
          : this.state.playbackState,
    });
    return true;
  }

  reenterBlindStep(): void {
    this.setState({
      stage: "blind",
      currentTimeSec: 0,
      playbackState: "idle",
      audioNotice: null,
    });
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
