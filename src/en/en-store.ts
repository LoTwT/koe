import { applyEnVocabEvent, replayEnVocabEvents } from "../core/en-fsrs.ts";
import {
  normalizeReviewEvents,
  validateReviewEvent,
  type EnReviewRating,
  type EnVocabArchiveEvent,
  type EnVocabCollectEvent,
  type EnVocabEvent,
  type EnVocabReviewEvent,
  type EnVocabSnapshot,
  type EnVocabState,
  type ReviewEvent,
} from "../core/sync-types.ts";
import {
  createReviewEventFactory,
  getOrCreateDeviceId,
  type ReviewEventInput,
} from "../platform/id.ts";
import type {
  KoeNetworkClient,
  KoeStorage,
  VoicePlayer,
  VoicePlayerSnapshot,
} from "../platform/index.ts";
import type { SyncClient, SyncState } from "../sync/index.ts";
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
import {
  toBreakdownFile,
  type EnBreakdownFile,
  type EnSeedPackManifest,
  type EnSegmentTier,
  type EnWordTimingsFile,
} from "./seed-schema.ts";
import {
  buildEnVocabEntityId,
  normalizeVocabLemma,
} from "./word-sync.ts";
import { locateVocabSentenceSpan } from "./vault-helpers.ts";

export const EN_BLIND_PROGRESS_STORAGE_KEY = "en:blind_progress" as const;
export const EN_REWIND_SECONDS = 3 as const;

export type EnTierFilter = "all" | EnSegmentTier;
export type EnWorkspaceStage = "home" | "blind" | "reveal_ready" | "vault";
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

export interface CollectEnVocabInput {
  readonly word: string;
  readonly lemma?: string;
  readonly clipId?: string;
  readonly gloss?: string;
  readonly context?: string;
}

export type CollectEnVocabResult =
  | {
      readonly ok: true;
      readonly entityId: string;
      readonly lemma: string;
      readonly alreadyCollected: boolean;
      readonly event?: EnVocabCollectEvent;
    }
  | {
      readonly ok: false;
      readonly entityId: string | null;
      readonly code: string;
      readonly message: string;
    };

export type ReviewEnVocabResult =
  | {
      readonly ok: true;
      readonly entityId: string;
      readonly rating: EnReviewRating;
      readonly event: EnVocabReviewEvent;
      readonly state: EnVocabState;
    }
  | {
      readonly ok: false;
      readonly entityId: string;
      readonly code: string;
      readonly message: string;
    };

export type ArchiveEnVocabResult =
  | {
      readonly ok: true;
      readonly entityId: string;
      readonly archived: boolean;
      readonly unchanged?: boolean;
      readonly event?: EnVocabArchiveEvent;
      readonly state: EnVocabState;
    }
  | {
      readonly ok: false;
      readonly entityId: string;
      readonly code: string;
      readonly message: string;
    };

export type EnVaultPlayContextResult =
  | {
      readonly ok: true;
      readonly entityId: string;
      readonly stopped: true;
    }
  | {
      readonly ok: true;
      readonly entityId: string;
      readonly stopped: false;
      readonly src: string;
      readonly startSec: number;
      readonly endSec: number;
      readonly source: "aligned" | "estimated";
    }
  | {
      readonly ok: false;
      readonly entityId: string;
      readonly reason:
        | "disposed"
        | "wrong_stage"
        | "missing_vocab"
        | "missing_segment"
        | "no_audio"
        | "cancelled"
        | "playback_error";
      readonly message: string;
      readonly startSec?: number;
      readonly endSec?: number;
      readonly source?: "aligned" | "estimated";
    };

export interface EnStoreState {
  readonly hydrated: boolean;
  readonly loadingSeedPack: boolean;
  readonly loadingKeywordCheck: boolean;
  readonly loadingRevealAssets: boolean;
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
  readonly vocabStates: Readonly<Record<string, EnVocabState>>;
  readonly vocabCount: number;
  readonly vocabNotice: string | null;
  readonly vocabLoadError: string | null;
  readonly collectingEntityId: string | null;
  readonly reviewingEntityId: string | null;
  readonly vaultPlaybackEntityId: string | null;
  readonly vaultPlaybackNotice: string | null;
  readonly activeBreakdown: EnBreakdownFile | null;
  readonly activeWordTimings: EnWordTimingsFile | null;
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
  /** Optional monotonic wall-clock for playback timers (defaults to `Date.now`). */
  readonly playbackNow?: () => number;
  /** Optional timer hooks for deterministic tests (defaults to `setTimeout` / `clearTimeout`). */
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface EnPlaybackErrorEvent {
  readonly src: string | null;
  readonly stage: EnWorkspaceStage;
}

export interface EnSeekPlayResult {
  readonly ok: boolean;
  readonly currentTimeSec: number;
}

interface EnSegmentAssetIdentity {
  readonly segmentId: string;
  readonly manifestVersion: string | null;
  readonly breakdownPath: string | null;
  readonly timingsPath: string | null;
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
    timingsPath: segment.timingsPath,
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
    a.timingsPath === b.timingsPath &&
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

const VALID_EN_REVIEW_RATINGS = new Set<string>([
  "again",
  "hard",
  "good",
  "easy",
]);

function isSegmentPlaybackStage(stage: EnWorkspaceStage): boolean {
  return stage === "blind" || stage === "reveal_ready";
}

function isPlaybackStage(stage: EnWorkspaceStage): boolean {
  return stage === "blind" || stage === "reveal_ready" || stage === "vault";
}

function extractErrorCode(err: unknown, fallback: string): string {
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    (err as { code: string }).code.trim().length > 0
  ) {
    return (err as { code: string }).code;
  }
  return fallback;
}

function filterEnVocabOutboxEvents(
  events: readonly ReviewEvent[],
): EnVocabEvent[] {
  const result: EnVocabEvent[] = [];
  for (const event of events) {
    if (event.channel === "en" && event.entity_type === "en_vocab") {
      result.push(event);
    }
  }
  return result;
}

/**
 * Projects live EN vocabulary states by layering pending `en_vocab` Outbox
 * events (ordered deterministically by `(occurred_at ASC, event_id ASC)`) on
 * top of server-authoritative `cards:xx` snapshots without ever mutating
 * persisted snapshots directly.
 */
export function projectEnVocabStates(
  authoritativeSnapshots: ReadonlyMap<string, EnVocabSnapshot>,
  outboxEvents: readonly ReviewEvent[],
): Map<string, EnVocabState> {
  const enEvents = filterEnVocabOutboxEvents(outboxEvents);
  const ordered = enEvents.length > 0 ? normalizeReviewEvents(enEvents) : [];
  const pendingByEntity = new Map<string, EnVocabEvent[]>();
  for (const event of ordered) {
    const list = pendingByEntity.get(event.entity_id);
    if (list) {
      list.push(event);
    } else {
      pendingByEntity.set(event.entity_id, [event]);
    }
  }

  const entityIds = new Set<string>();
  for (const id of authoritativeSnapshots.keys()) {
    entityIds.add(id);
  }
  for (const id of pendingByEntity.keys()) {
    entityIds.add(id);
  }

  const projected = new Map<string, EnVocabState>();
  for (const entityId of entityIds) {
    const baseSnap = authoritativeSnapshots.get(entityId) ?? null;
    const pending = pendingByEntity.get(entityId);

    if (!pending || pending.length === 0) {
      if (baseSnap !== null) {
        projected.set(entityId, baseSnap.state);
      }
      continue;
    }

    if (baseSnap === null) {
      projected.set(entityId, replayEnVocabEvents(entityId, pending, 0).state);
      continue;
    }

    let nextState = baseSnap.state;
    for (const event of pending) {
      nextState = applyEnVocabEvent(nextState, event);
    }
    projected.set(entityId, nextState);
  }

  return projected;
}

function projectedMapToStateRecord(
  projected: ReadonlyMap<string, EnVocabState>,
): {
  readonly vocabStates: Readonly<Record<string, EnVocabState>>;
  readonly vocabCount: number;
} {
  const vocabStates: Record<string, EnVocabState> = {};
  let vocabCount = 0;
  for (const [entityId, state] of projected.entries()) {
    vocabStates[entityId] = state;
    if (!state.archived) {
      vocabCount += 1;
    }
  }
  return { vocabStates, vocabCount };
}

function enSyncWatermarkKey(state: SyncState): string {
  return `${state.cursor}:${state.lastServerSeq}:${state.lastSyncedAt ?? "none"}:${state.pendingCount}`;
}

export class EnStore {
  readonly storage: KoeStorage;
  readonly voicePlayer: VoicePlayer;
  readonly seedLoader: EnSeedLoader;
  private readonly syncClient?: SyncClient;
  private readonly now: () => number;
  private readonly playbackNow: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private state: EnStoreState;
  private readonly listeners = new Set<(state: EnStoreState) => void>();
  private readonly playbackErrorListeners = new Set<
    (event: EnPlaybackErrorEvent) => void
  >();
  private readonly unsubs: Array<() => void> = [];
  private hydratePromise: Promise<void> | null = null;
  private listenCountClaimedForSessionEpoch: number | null = null;
  private authoritativeVocabSnapshots = new Map<string, EnVocabSnapshot>();
  private pendingVocabOutboxEvents: EnVocabEvent[] = [];
  private eventFactoryPromise: Promise<
    (input: ReviewEventInput) => ReviewEvent
  > | null = null;
  private vocabWriteQueueTail: Promise<void> = Promise.resolve();
  /** Monotonic sequence incremented on every serialized vocab read/write so delayed hydrate() never rolls back newer collections (R3). */
  private vocabProjectionSeq = 0;
  private sawSyncing = false;
  private lastObservedSyncKey = "";
  private disposed = false;

  /** Monotonic counter incremented on every blind session / navigation / catalog-identity boundary. */
  private sessionEpoch = 0;
  /** Monotonic counter incremented whenever local progress persistence runs (R2). */
  private progressMutationEpoch = 0;
  /** Monotonic token for each EN `play()` call so stale promises never stop newer playback (R4.1). */
  private nextPlayToken = 0;
  private activeOwnedPlayToken: number | null = null;
  private reportedErrorPlayToken = -1;
  private ownedPlaybackSessionEpoch: number | null = null;
  private ownedPlaybackSrc: string | null = null;
  /** Monotonic token for async breakdown loading (R3/R5/R7). */
  private nextBreakdownLoadToken = 0;
  private activeBreakdownLoadToken = 0;
  /** Monotonic token for async Step 2/3 reveal breakdown & timings loading. */
  private nextRevealAssetLoadToken = 0;
  private activeRevealAssetLoadToken = 0;
  /** Monotonic token and sentence end boundary for SUP-1 vault original-sentence playback. */
  private nextVaultPlayRequestToken = 0;
  private activeVaultPlayRequestToken = 0;
  private vaultPlaybackEndSec: number | null = null;
  private vaultStopTimerHandle: unknown = null;
  private vaultAnchorMediaSec: number | null = null;
  private vaultAnchorWallMs: number | null = null;
  private vaultPlaybackConfirmedPlaying = false;
  private vaultPlaybackBuffering = false;
  /**
   * Tracks the highest remote manifest commit sequence applied to this Store (R9.1).
   * Kept distinct from local `hydrate()` reads so a later-started local hydrate
   * never blocks an already-committed remote sync, while a stale local hydrate
   * never rolls back a remote catalog applied while it was in flight.
   */
  private appliedRemoteCatalogSeq = 0;
  private catalogApplyGen = 0;
  private pendingCatalogOps = 0;
  private remoteManifestSyncPromise: Promise<boolean> | null = null;
  private remoteManifestSynced = false;
  private remoteManifestAutoAttempted = false;
  private remoteManifestRetryUsed = false;
  private remoteSyncAbortController: AbortController | null = null;
  private manualSyncInFlight = 0;
  private pendingBackgroundCatalog: {
    readonly commitSeq: number;
    readonly catalog: EnLoadedCatalog;
    readonly isRemote: boolean;
    readonly appliedAtGen: number;
  } | null = null;
  private nextTogglePlayToken = 0;
  private activeTogglePlayToken = 0;

  constructor(options: EnStoreOptions) {
    this.storage = options.storage;
    this.voicePlayer = options.voicePlayer;
    this.syncClient = options.syncClient;
    this.now = options.now ?? (() => Date.now());
    this.playbackNow = options.playbackNow ?? (() => Date.now());
    this.setTimer =
      options.setTimer ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) =>
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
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
      loadingRevealAssets: false,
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
      vocabStates: {},
      vocabCount: 0,
      vocabNotice: null,
      vocabLoadError: null,
      collectingEntityId: null,
      reviewingEntityId: null,
      vaultPlaybackEntityId: null,
      vaultPlaybackNotice: null,
      activeBreakdown: null,
      activeWordTimings: null,
      quotaNotice: null,
    };

    this.attachPlayerListeners();

    if (options.syncClient) {
      const initialSync = options.syncClient.getState();
      this.lastObservedSyncKey = enSyncWatermarkKey(initialSync);
      this.sawSyncing = initialSync.status === "syncing";
      this.unsubs.push(
        options.syncClient.subscribe((syncState) => {
          if (this.disposed) {
            return;
          }
          if (syncState.status === "syncing") {
            this.sawSyncing = true;
            return;
          }
          const key = enSyncWatermarkKey(syncState);
          if (this.sawSyncing || key !== this.lastObservedSyncKey) {
            this.sawSyncing = false;
            this.lastObservedSyncKey = key;
            void this.refreshVocabCount().catch(() => undefined);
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

  /**
   * Subscribes to EN-owned playback failures (deduplicated per play attempt),
   * delivered reliably before playback ownership is cleared (R2).
   */
  onPlaybackError(
    listener: (event: EnPlaybackErrorEvent) => void,
  ): () => void {
    this.playbackErrorListeners.add(listener);
    return () => {
      this.playbackErrorListeners.delete(listener);
    };
  }

  private emitOwnedPlaybackError(
    playToken: number,
    src: string | null,
    stage: EnWorkspaceStage,
  ): void {
    if (this.disposed || this.reportedErrorPlayToken === playToken) {
      return;
    }
    this.reportedErrorPlayToken = playToken;
    for (const listener of this.playbackErrorListeners) {
      try {
        listener({ src, stage });
      } catch {
        // Isolate subscriber errors.
      }
    }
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
      !isPlaybackStage(this.state.stage) ||
      this.ownedPlaybackSrc === null ||
      src !== this.ownedPlaybackSrc
    ) {
      return false;
    }
    if (this.state.stage === "vault") {
      return (
        this.vaultPlaybackEndSec !== null ||
        this.state.vaultPlaybackEntityId !== null
      );
    }
    const seg = this.getSelectedSegment();
    return seg !== null && seg.audioUrl === src;
  }

  /**
   * Public ownership guard for `WordSyncEngine` / `EnRevealView` so JA or
   * stale segment audio can never drive EN word highlighting.
   */
  isOwnedAudioSource(src: string | null): boolean {
    return this.isOwnedPlaybackActive(src);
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

  private clearVaultStopTimer(): void {
    if (this.vaultStopTimerHandle !== null) {
      const handle = this.vaultStopTimerHandle;
      this.vaultStopTimerHandle = null;
      try {
        this.clearTimer(handle);
      } catch {
        // Ignore timer teardown errors.
      }
    }
  }

  private estimateVaultMediaSec(): number {
    if (
      !this.vaultPlaybackConfirmedPlaying ||
      this.vaultPlaybackBuffering ||
      this.vaultAnchorMediaSec === null ||
      this.vaultAnchorWallMs === null
    ) {
      return this.vaultAnchorMediaSec ?? this.state.currentTimeSec;
    }
    const elapsedWallSec = Math.max(
      0,
      (this.playbackNow() - this.vaultAnchorWallMs) / 1000,
    );
    return this.vaultAnchorMediaSec + elapsedWallSec * this.state.playbackRate;
  }

  /**
   * Single unified entry point controlling the SUP-1 vault sentence-end stop
   * timer across `play()` confirmation, `progress`, `buffering`, and `rate`
   * transitions (R2 / R2.1).
   */
  private syncVaultSentenceStopTimer(overrideMediaSec?: number): void {
    this.clearVaultStopTimer();
    if (
      this.disposed ||
      this.state.stage !== "vault" ||
      this.vaultPlaybackEndSec === null ||
      !this.vaultPlaybackConfirmedPlaying ||
      this.activeOwnedPlayToken === null ||
      this.ownedPlaybackSessionEpoch === null ||
      this.ownedPlaybackSessionEpoch !== this.sessionEpoch ||
      !this.isOwnedPlaybackActive(this.voicePlayer.src)
    ) {
      return;
    }

    const mediaSec =
      overrideMediaSec !== undefined && Number.isFinite(overrideMediaSec)
        ? Math.max(0, overrideMediaSec)
        : this.estimateVaultMediaSec();
    this.vaultAnchorMediaSec = mediaSec;

    const remainingMediaSec = this.vaultPlaybackEndSec - mediaSec;
    if (remainingMediaSec <= 0) {
      this.stopVaultPlayback();
      return;
    }

    if (this.vaultPlaybackBuffering || this.voicePlayer.state !== "playing") {
      this.vaultAnchorWallMs = null;
      return;
    }

    this.vaultAnchorWallMs = this.playbackNow();

    const requestToken = this.activeVaultPlayRequestToken;
    const playToken = this.activeOwnedPlayToken;
    const capturedSessionEpoch = this.ownedPlaybackSessionEpoch;
    const rate =
      Number.isFinite(this.state.playbackRate) && this.state.playbackRate > 0
        ? this.state.playbackRate
        : 1.0;
    const delayMs = Math.max(1, Math.ceil((remainingMediaSec / rate) * 1000));

    this.vaultStopTimerHandle = this.setTimer(() => {
      this.vaultStopTimerHandle = null;
      if (
        this.disposed ||
        this.state.stage !== "vault" ||
        this.vaultPlaybackBuffering ||
        this.voicePlayer.state !== "playing" ||
        this.activeVaultPlayRequestToken !== requestToken ||
        this.activeOwnedPlayToken !== playToken ||
        this.sessionEpoch !== capturedSessionEpoch ||
        !this.isOwnedPlaybackActive(this.voicePlayer.src)
      ) {
        return;
      }
      this.stopVaultPlayback();
    }, delayMs);
  }

  /**
   * Stops playback ONLY if EN currently owns the active `VoicePlayer` source,
   * and restores the shared player's default `1.0x` rate afterward so EN `0.85x`
   * never leaks to subsequent JA playback (R4.1 / R4.2).
   * If JA has already taken over `voicePlayer.src`, neither playback nor rate
   * is touched.
   */
  stopOwnedPlayback(): void {
    this.clearVaultStopTimer();
    this.vaultPlaybackConfirmedPlaying = false;
    this.vaultPlaybackBuffering = false;
    this.vaultAnchorMediaSec = null;
    this.vaultAnchorWallMs = null;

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
        if (
          this.state.stage === "vault" &&
          this.vaultPlaybackEndSec !== null
        ) {
          if (event.currentTime >= this.vaultPlaybackEndSec) {
            this.stopVaultPlayback();
            return;
          }
          if (this.vaultPlaybackConfirmedPlaying) {
            this.syncVaultSentenceStopTimer(Math.max(0, event.currentTime));
          }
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
        if (
          this.state.stage === "vault" &&
          this.vaultPlaybackConfirmedPlaying &&
          this.vaultPlaybackEndSec !== null
        ) {
          const snapshotMediaSec = Number.isFinite(snapshot.currentTime)
            ? Math.max(0, snapshot.currentTime)
            : 0;
          if (snapshot.buffering) {
            const frozenMediaSec = this.vaultPlaybackBuffering
              ? Math.max(this.vaultAnchorMediaSec ?? 0, snapshotMediaSec)
              : Math.max(this.estimateVaultMediaSec(), snapshotMediaSec);
            this.vaultPlaybackBuffering = true;
            this.syncVaultSentenceStopTimer(frozenMediaSec);
            if (this.vaultPlaybackEndSec === null) {
              return;
            }
          } else if (this.vaultPlaybackBuffering) {
            this.vaultPlaybackBuffering = false;
            const resumeMediaSec = Math.max(
              this.vaultAnchorMediaSec ?? 0,
              snapshotMediaSec,
            );
            this.syncVaultSentenceStopTimer(resumeMediaSec);
            if (this.vaultPlaybackEndSec === null) {
              return;
            }
          } else if (
            snapshot.state !== "playing" ||
            this.vaultStopTimerHandle === null
          ) {
            const targetMediaSec = Math.max(
              this.estimateVaultMediaSec(),
              snapshotMediaSec,
            );
            this.syncVaultSentenceStopTimer(targetMediaSec);
            if (this.vaultPlaybackEndSec === null) {
              return;
            }
          }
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
        if (this.state.stage === "vault") {
          this.stopVaultPlayback();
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
        const ownedToken = this.activeOwnedPlayToken;
        const ownedSrc = this.ownedPlaybackSrc;
        const currentStage = this.state.stage;
        if (ownedToken !== null) {
          this.emitOwnedPlaybackError(ownedToken, ownedSrc, currentStage);
        }
        this.clearVaultStopTimer();
        this.vaultPlaybackConfirmedPlaying = false;
        this.vaultPlaybackBuffering = false;
        this.vaultAnchorMediaSec = null;
        this.vaultAnchorWallMs = null;
        this.activeOwnedPlayToken = null;
        this.ownedPlaybackSessionEpoch = null;
        this.ownedPlaybackSrc = null;
        this.vaultPlaybackEndSec = null;
        if (
          (this.voicePlayer.src === null || this.voicePlayer.src === ownedSrc) &&
          this.voicePlayer.state === "idle" &&
          this.voicePlayer.rate !== 1.0
        ) {
          this.voicePlayer.setRate(1.0);
        }
        if (currentStage === "vault") {
          this.setState({
            playbackState: "idle",
            vaultPlaybackEntityId: null,
            vaultPlaybackNotice:
              "音频暂时无法播放，仍可查看原句语境并在静音环境中完成复习。",
          });
          return;
        }
        this.setState({
          playbackState: "idle",
          audioNotice:
            currentStage === "reveal_ready"
              ? "音频暂时无法播放，仍可查看精选释义、收藏原句词或使用静音小声跟读。"
              : "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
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
      // R2.1 / R4: Isolate catalog, blind progress, and vocab projection reads
      // so a transient storage failure never rejects ensureHydrated() unhandled,
      // never overwrites existing projected vocab with empty state, and surfaces
      // a clear retryable load error instead of pretending the vault is empty.
      type HydrateVocabOutcome =
        | {
            readonly ok: true;
            readonly vocabStates: Readonly<Record<string, EnVocabState>>;
            readonly vocabCount: number;
            readonly seq: number;
          }
        | {
            readonly ok: false;
            readonly code: string;
            readonly message: string;
          };

      const vocabHydratePromise: Promise<HydrateVocabOutcome> =
        this.readPersistedVocabProjectionQueued()
          .then((projection): HydrateVocabOutcome => {
            if (!this.disposed && projection.seq === this.vocabProjectionSeq) {
              const clearPrevLoadNotice =
                this.state.vocabLoadError !== null &&
                this.state.vocabNotice === this.state.vocabLoadError;
              this.setState({
                vocabStates: projection.vocabStates,
                vocabCount: projection.vocabCount,
                vocabLoadError: null,
                ...(clearPrevLoadNotice ? { vocabNotice: null } : {}),
              });
            }
            return { ok: true, ...projection };
          })
          .catch((err): HydrateVocabOutcome => {
            const code = extractErrorCode(err, "STORAGE_READ_ERROR");
            const message = `读取本地待唤醒词库失败，已有本地数据未受影响，请稍后重试（${code}）`;
            if (!this.disposed) {
              this.setState({
                vocabLoadError: message,
                vocabNotice: message,
              });
            }
            return { ok: false, code, message };
          });

      const catalogPromise = this.seedLoader
        .loadCatalog()
        .catch((): EnLoadedCatalog => ({
          source: "builtin",
          manifest: null,
          segments: resolveBuiltinSegments(),
          discardedCorruptCache: false,
        }));

      const progressPromise = readBlindProgressSerialized(this.storage).catch(
        (): EnBlindProgressDocument => ({
          schemaVersion: 1,
          records: this.state.progressRecords,
          lastSegmentId: this.state.selectedSegmentId || null,
        }),
      );

      const [catalog, progress, vocabOutcome] = await Promise.all([
        catalogPromise,
        progressPromise,
        vocabHydratePromise,
      ]);

      if (this.disposed) {
        return;
      }

      const vocabLoadedOk = vocabOutcome.ok;
      // R3: Only apply hydrated vocab projection when read succeeded and no
      // newer collectVocab() / reviewVocab() / refreshVocabCount() committed
      // while `loadCatalog()` was still pending.
      const applyHydratedVocab =
        vocabOutcome.ok && vocabOutcome.seq === this.vocabProjectionSeq;
      const mergedRecords: Readonly<Record<string, EnBlindSegmentRecord>> =
        this.progressMutationEpoch !== startProgressEpoch
          ? { ...progress.records, ...this.state.progressRecords }
          : progress.records;

      // R9 / R9.1 / PR-C4 R1 / R7: Never let local hydration roll back a newer
      // remote catalog (already applied OR deferred in `pendingBackgroundCatalog`)
      // or interrupt active playback / vault playback preparation. Preserve any
      // newer remote `pendingBackgroundCatalog` and finish non-catalog fields.
      const pendingRemoteSeq = this.pendingBackgroundCatalog?.isRemote
        ? this.pendingBackgroundCatalog.commitSeq
        : 0;
      const hasNewerRemoteCatalog =
        this.appliedRemoteCatalogSeq > startRemoteCatalogSeq ||
        pendingRemoteSeq > startRemoteCatalogSeq;
      const wouldDisruptPlayback =
        !hasNewerRemoteCatalog &&
        this.wouldCatalogDisruptActivePlayback(catalog);

      if (hasNewerRemoteCatalog || wouldDisruptPlayback) {
        if (wouldDisruptPlayback) {
          this.stagePendingBackgroundCatalog(
            startRemoteCatalogSeq,
            catalog,
            false,
          );
        }
        this.setState({
          ...(vocabLoadedOk ? { hydrated: true } : {}),
          progressRecords: mergedRecords,
          ...(applyHydratedVocab
            ? {
                vocabStates: vocabOutcome.vocabStates,
                vocabCount: vocabOutcome.vocabCount,
                vocabLoadError: null,
              }
            : {}),
        });
        return;
      }

      // R7: Direct local hydration supersedes any older local pending catalog
      // at or below `startRemoteCatalogSeq`, while never dropping a newer
      // remote pending catalog (`commitSeq > startRemoteCatalogSeq`).
      if (
        this.pendingBackgroundCatalog !== null &&
        !this.pendingBackgroundCatalog.isRemote &&
        this.pendingBackgroundCatalog.commitSeq <= startRemoteCatalogSeq
      ) {
        this.pendingBackgroundCatalog = null;
      }

      this.applyCatalog(catalog, {
        progressRecords: mergedRecords,
        lastSegmentId: progress.lastSegmentId,
        ...(applyHydratedVocab
          ? {
              vocabStates: vocabOutcome.vocabStates,
              vocabCount: vocabOutcome.vocabCount,
            }
          : {}),
        preserveHomeSelection: this.sessionEpoch !== startSessionEpoch,
        markHydrated: vocabLoadedOk,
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
      readonly vocabStates?: Readonly<Record<string, EnVocabState>>;
      readonly vocabCount?: number;
      readonly preserveHomeSelection?: boolean;
      readonly markHydrated?: boolean;
      readonly suppressAssetPreload?: boolean;
    } = {},
  ): void {
    if (this.disposed) {
      return;
    }

    this.catalogApplyGen += 1;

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
    // R4: When already in `reveal_ready` and ONLY `timingsPath` changed on the
    // exact same `(segmentId, manifestVersion, breakdownPath, audioUrl)`, stay
    // in `reveal_ready`, invalidate any in-flight load, clear stale timings,
    // and immediately reload `word_timings.json` from the new path.
    const onlyTimingsPathChangedInReveal =
      identityChanged &&
      this.state.stage === "reveal_ready" &&
      prevIdentity !== null &&
      nextIdentity !== null &&
      nextSegment !== null &&
      prevIdentity.segmentId === nextIdentity.segmentId &&
      prevIdentity.manifestVersion === nextIdentity.manifestVersion &&
      prevIdentity.breakdownPath === nextIdentity.breakdownPath &&
      prevIdentity.audioUrl === nextIdentity.audioUrl &&
      prevIdentity.timingsPath !== nextIdentity.timingsPath;

    let nextStage: EnWorkspaceStage = this.state.stage;
    if (identityChanged) {
      this.sessionEpoch += 1;
      this.activeBreakdownLoadToken = 0;
      this.activeRevealAssetLoadToken = 0;
      this.activeVaultPlayRequestToken = 0;
      this.vaultPlaybackEndSec = null;
      this.stopOwnedPlayback();
      if (!onlyTimingsPathChangedInReveal) {
        this.listenCountClaimedForSessionEpoch = null;
        if (nextStage === "reveal_ready") {
          nextStage = nextSegment ? "blind" : "home";
        }
      }
    }

    const basePatch: Partial<EnStoreState> = {
      ...(options.markHydrated ? { hydrated: true } : {}),
      seedSource: catalog.source,
      manifestVersion: catalog.manifest?.version ?? null,
      segments: catalog.segments,
      selectedSegmentId: nextSegment?.id ?? "",
      progressRecords: nextRecords,
      ...(options.vocabStates !== undefined
        ? { vocabStates: options.vocabStates }
        : {}),
      ...(options.vocabCount !== undefined
        ? { vocabCount: options.vocabCount }
        : {}),
    };

    if (onlyTimingsPathChangedInReveal && nextSegment !== null) {
      this.setState({
        ...basePatch,
        stage: "reveal_ready",
        playbackState: "idle",
        currentTimeSec: 0,
        durationSec: nextSegment.durationSec,
        audioNotice: null,
        loadingRevealAssets: false,
        activeWordTimings: null,
      });
      if (options.suppressAssetPreload !== true) {
        this.prepareRevealAssetsForSegment(nextSegment, this.sessionEpoch);
      }
      return;
    }

    if (identityChanged) {
      this.setState({
        ...basePatch,
        stage: nextStage,
        playbackState: "idle",
        currentTimeSec: 0,
        durationSec: nextSegment?.durationSec ?? 0,
        audioNotice: null,
        loadingKeywordCheck: false,
        loadingRevealAssets: false,
        activeBreakdown: null,
        activeWordTimings: null,
        vaultPlaybackEntityId: null,
        vaultPlaybackNotice: null,
        currentSelfRating: null,
        currentKeywordChoice: null,
        lastBlindOutcome: null,
        // R11.1: Clear previous segment's quotaNotice when catalog replacement switches segment/asset identity.
        quotaNotice: null,
      });

      if (
        options.suppressAssetPreload !== true &&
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

  private async readPersistedVocabProjectionDirectly(): Promise<{
    readonly vocabStates: Readonly<Record<string, EnVocabState>>;
    readonly vocabCount: number;
    readonly seq: number;
  }> {
    if (this.disposed) {
      return {
        vocabStates: this.state.vocabStates,
        vocabCount: this.state.vocabCount,
        seq: this.vocabProjectionSeq,
      };
    }

    // Atomic critical section strictly obeying `withOutboxLock -> withCardsLock`
    // (via `getSnapshotsByChannel("en")`) so we never observe half-committed
    // `(snapshots, outbox)` states during SyncClient commits or rollbacks.
    const { snapshots, outbox } = await this.storage.withOutboxLock(
      async () => {
        const enSnapshots = await this.storage.getSnapshotsByChannel("en");
        const rawOutbox = await this.storage.readOutbox();
        return { snapshots: enSnapshots, outbox: rawOutbox };
      },
    );

    if (this.disposed) {
      return {
        vocabStates: this.state.vocabStates,
        vocabCount: this.state.vocabCount,
        seq: this.vocabProjectionSeq,
      };
    }

    const nextSnaps = new Map<string, EnVocabSnapshot>();
    for (const snap of snapshots) {
      if (snap.channel === "en" && snap.entity_type === "en_vocab") {
        nextSnaps.set(snap.entity_id, snap);
      }
    }
    const nextPending = filterEnVocabOutboxEvents(outbox);
    this.authoritativeVocabSnapshots = nextSnaps;
    this.pendingVocabOutboxEvents = nextPending;
    const seq = ++this.vocabProjectionSeq;

    const projected = projectEnVocabStates(nextSnaps, nextPending);
    const { vocabStates, vocabCount } = projectedMapToStateRecord(projected);
    return { vocabStates, vocabCount, seq };
  }

  private readPersistedVocabProjectionQueued(): Promise<{
    readonly vocabStates: Readonly<Record<string, EnVocabState>>;
    readonly vocabCount: number;
    readonly seq: number;
  }> {
    const task = this.vocabWriteQueueTail.then(() =>
      this.readPersistedVocabProjectionDirectly(),
    );
    this.vocabWriteQueueTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async refreshVocabCount(): Promise<number> {
    if (this.disposed) {
      return this.state.vocabCount;
    }
    try {
      const projection = await this.readPersistedVocabProjectionQueued();
      if (this.disposed) {
        return this.state.vocabCount;
      }
      if (projection.seq === this.vocabProjectionSeq) {
        const clearPrevLoadNotice =
          this.state.vocabLoadError !== null &&
          this.state.vocabNotice === this.state.vocabLoadError;
        this.setState({
          vocabStates: projection.vocabStates,
          vocabCount: projection.vocabCount,
          vocabLoadError: null,
          ...(clearPrevLoadNotice ? { vocabNotice: null } : {}),
        });
      }
    } catch (err) {
      if (!this.disposed) {
        const code = extractErrorCode(err, "STORAGE_READ_ERROR");
        const message = `读取本地待唤醒词库失败，已有本地数据未受影响，请稍后重试（${code}）`;
        this.setState({
          vocabLoadError: message,
          vocabNotice: message,
        });
      }
    }
    return this.state.vocabCount;
  }

  isVocabCollected(wordOrEntityId: string): boolean {
    let entityId = wordOrEntityId.trim();
    if (!entityId.startsWith("en:vocab:")) {
      const normalized = normalizeVocabLemma(entityId);
      if (normalized.length === 0) {
        return false;
      }
      entityId = `en:vocab:${normalized}`;
    }
    const entry = this.state.vocabStates[entityId];
    return entry !== undefined && !entry.archived;
  }

  clearVocabNotice(): void {
    if (this.state.vocabNotice !== null) {
      this.setState({ vocabNotice: null });
    }
  }

  clearVaultPlaybackNotice(): void {
    if (this.state.vaultPlaybackNotice !== null) {
      this.setState({ vaultPlaybackNotice: null });
    }
  }

  flushPendingVocabWrites(): Promise<void> {
    return this.vocabWriteQueueTail;
  }

  private getEventFactory(): Promise<(input: ReviewEventInput) => ReviewEvent> {
    if (this.eventFactoryPromise === null) {
      this.eventFactoryPromise = getOrCreateDeviceId(this.storage)
        .then(
          (res) =>
            createReviewEventFactory({
              deviceId: res.deviceId,
              now: this.now,
            }),
        )
        .catch((err) => {
          this.eventFactoryPromise = null;
          throw err;
        });
    }
    return this.eventFactoryPromise;
  }

  /**
   * Collects an English word/chunk into the waiting vocabulary deck by
   * enqueueing a validated `EnVocabCollectEvent` to `SyncClient` outbox and
   * projecting live state from `(cards:xx, outbox)`.
   *
   * NEVER calls `storage.putSnapshot()` directly to avoid overriding server
   * authoritative watermarks or losing durability on quota failure.
   */
  collectVocab(input: CollectEnVocabInput): Promise<CollectEnVocabResult> {
    const rawWord = input.word.trim();
    if (rawWord.length === 0) {
      return Promise.resolve({
        ok: false,
        entityId: null,
        code: "INVALID_WORD",
        message: "无法收藏空白词条",
      });
    }

    const lemma = normalizeVocabLemma(input.lemma ?? rawWord);
    if (lemma.length === 0) {
      return Promise.resolve({
        ok: false,
        entityId: null,
        code: "INVALID_LEMMA",
        message: "无法从该标记生成合法词元",
      });
    }

    const entityId = buildEnVocabEntityId(lemma);
    const occurredAt = this.now();

    const task = this.vocabWriteQueueTail.then(
      async (): Promise<CollectEnVocabResult> => {
        if (this.disposed) {
          return {
            ok: false,
            entityId,
            code: "DISPOSED",
            message: "工作台已卸载",
          };
        }

        try {
          // R3 / R6: Deduplicate authoritatively against persisted `(cards:xx, outbox)`
          // under `withOutboxLock` inside the serialized vocab queue and inside the
          // structured `try/catch` so transient storage read failures never reject
          // unhandled, never enqueue duplicates, and always surface `vocabNotice`.
          const latestProjection =
            await this.readPersistedVocabProjectionDirectly();
          if (this.disposed) {
            return {
              ok: false,
              entityId,
              code: "DISPOSED",
              message: "工作台已卸载",
            };
          }

          if (latestProjection.seq === this.vocabProjectionSeq) {
            this.setState({
              vocabStates: latestProjection.vocabStates,
              vocabCount: latestProjection.vocabCount,
              vocabLoadError: null,
            });
          }

          const existingEntry = latestProjection.vocabStates[entityId];
          if (existingEntry !== undefined && !existingEntry.archived) {
            return {
              ok: true,
              entityId,
              lemma,
              alreadyCollected: true,
            };
          }

          if (!this.syncClient) {
            const message = "同步客户端未就绪，暂时无法收藏生词";
            this.setState({ vocabNotice: message });
            return {
              ok: false,
              entityId,
              code: "SYNC_CLIENT_UNAVAILABLE",
              message,
            };
          }

          this.setState({
            collectingEntityId: entityId,
            vocabNotice: null,
          });

          const buildEvent = await this.getEventFactory();
          const payload = {
            word: rawWord,
            lemma,
            ...(input.clipId !== undefined ? { clip_id: input.clipId } : {}),
            ...(input.gloss !== undefined ? { gloss: input.gloss } : {}),
            ...(input.context !== undefined ? { context: input.context } : {}),
          };

          const event = buildEvent({
            channel: "en",
            entity_type: "en_vocab",
            entity_id: entityId,
            kind: "en_vocab_collect",
            payload,
            occurred_at: occurredAt,
          });

          const validation = validateReviewEvent(event);
          if (!validation.ok) {
            const message = `生词事件校验失败：${validation.message}`;
            if (!this.disposed) {
              this.setState({
                collectingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId,
              code: validation.code,
              message,
            };
          }

          const validatedEvent = validation.value as EnVocabCollectEvent;
          let enqueueRes: Awaited<ReturnType<SyncClient["enqueueEvent"]>>;
          try {
            enqueueRes = await this.syncClient.enqueueEvent(validatedEvent);
          } catch (err) {
            const code =
              typeof err === "object" &&
              err !== null &&
              "code" in err &&
              typeof (err as { code?: unknown }).code === "string"
                ? (err as { code: string }).code
                : "ENQUEUE_ERROR";
            const message = `收藏失败，已保留原有词库（${code}）`;
            if (!this.disposed) {
              this.setState({
                collectingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId,
              code,
              message,
            };
          }

          if (!enqueueRes.ok) {
            const message = `收藏失败：本地存储空间不足，已保留原有词库（${enqueueRes.code}）`;
            if (!this.disposed) {
              this.setState({
                collectingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId,
              code: enqueueRes.code,
              message,
            };
          }

          if (!this.disposed) {
            if (
              !this.pendingVocabOutboxEvents.some(
                (e) => e.event_id === validatedEvent.event_id,
              )
            ) {
              this.pendingVocabOutboxEvents = [
                ...this.pendingVocabOutboxEvents,
                validatedEvent,
              ];
            }
            this.vocabProjectionSeq += 1;
            const projected = projectEnVocabStates(
              this.authoritativeVocabSnapshots,
              this.pendingVocabOutboxEvents,
            );
            const { vocabStates, vocabCount } =
              projectedMapToStateRecord(projected);
            this.setState({
              collectingEntityId: null,
              vocabNotice: null,
              vocabStates,
              vocabCount,
            });
          }

          return {
            ok: true,
            entityId,
            lemma,
            alreadyCollected: false,
            event: validatedEvent,
          };
        } catch (err) {
          const code =
            typeof err === "object" &&
            err !== null &&
            "code" in err &&
            typeof (err as { code?: unknown }).code === "string"
              ? (err as { code: string }).code
              : "COLLECT_ERROR";
          const message = `收藏生词时发生异常，已保留原有词库（${code}）`;
          if (!this.disposed) {
            this.setState({
              collectingEntityId: null,
              vocabNotice: message,
            });
          }
          return {
            ok: false,
            entityId,
            code,
            message,
          };
        }
      },
    );

    this.vocabWriteQueueTail = task.then(
      () => undefined,
      () => undefined,
    );

    return task;
  }

  /**
   * Records a gentle `ts-fsrs` review (`again | hard | good | easy`) for a
   * vocabulary entry by enqueueing a validated `EnVocabReviewEvent` into
   * `SyncClient` outbox and re-projecting live state atomically.
   *
   * NEVER calls `storage.putSnapshot()` directly. Preserves existing outbox
   * and state on quota or storage failures without rejecting unhandled.
   */
  reviewVocab(
    entityId: string,
    rating: EnReviewRating,
  ): Promise<ReviewEnVocabResult> {
    const trimmedId = entityId.trim();
    if (trimmedId.length === 0) {
      return Promise.resolve({
        ok: false,
        entityId: trimmedId,
        code: "INVALID_ENTITY_ID",
        message: "无效的词条标识",
      });
    }
    if (!VALID_EN_REVIEW_RATINGS.has(rating)) {
      return Promise.resolve({
        ok: false,
        entityId: trimmedId,
        code: "INVALID_RATING",
        message: "无效的复习评分",
      });
    }

    const occurredAt = this.now();

    const task = this.vocabWriteQueueTail.then(
      async (): Promise<ReviewEnVocabResult> => {
        if (this.disposed) {
          return {
            ok: false,
            entityId: trimmedId,
            code: "DISPOSED",
            message: "工作台已卸载",
          };
        }

        try {
          const latestProjection =
            await this.readPersistedVocabProjectionDirectly();
          if (this.disposed) {
            return {
              ok: false,
              entityId: trimmedId,
              code: "DISPOSED",
              message: "工作台已卸载",
            };
          }

          if (latestProjection.seq === this.vocabProjectionSeq) {
            this.setState({
              vocabStates: latestProjection.vocabStates,
              vocabCount: latestProjection.vocabCount,
              vocabLoadError: null,
            });
          }

          const existingEntry = latestProjection.vocabStates[trimmedId];
          if (!existingEntry) {
            const message = "待唤醒词库中未找到该词条，无法记录复习";
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
            return {
              ok: false,
              entityId: trimmedId,
              code: "VOCAB_NOT_FOUND",
              message,
            };
          }

          if (existingEntry.archived) {
            const message = "该词条已归档，请先恢复到活跃词库后再记录复习";
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
            return {
              ok: false,
              entityId: trimmedId,
              code: "VOCAB_ARCHIVED",
              message,
            };
          }

          if (!this.syncClient) {
            const message = "同步客户端未就绪，暂时无法记录复习";
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
            return {
              ok: false,
              entityId: trimmedId,
              code: "SYNC_CLIENT_UNAVAILABLE",
              message,
            };
          }

          this.setState({
            reviewingEntityId: trimmedId,
            vocabNotice: null,
          });

          const buildEvent = await this.getEventFactory();
          const event = buildEvent({
            channel: "en",
            entity_type: "en_vocab",
            entity_id: trimmedId,
            kind: "en_vocab_review",
            payload: { rating },
            occurred_at: occurredAt,
          });

          const validation = validateReviewEvent(event);
          if (!validation.ok) {
            const message = `复习事件校验失败：${validation.message}`;
            if (!this.disposed) {
              this.setState({
                reviewingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId: trimmedId,
              code: validation.code,
              message,
            };
          }

          const validatedEvent = validation.value as EnVocabReviewEvent;
          let enqueueRes: Awaited<ReturnType<SyncClient["enqueueEvent"]>>;
          try {
            enqueueRes = await this.syncClient.enqueueEvent(validatedEvent);
          } catch (err) {
            const code = extractErrorCode(err, "ENQUEUE_ERROR");
            const message = `复习记录保存失败，已保留原有词库与待同步队列（${code}）`;
            if (!this.disposed) {
              this.setState({
                reviewingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId: trimmedId,
              code,
              message,
            };
          }

          if (!enqueueRes.ok) {
            const message = `复习记录保存失败：本地存储空间不足，已保留原有词库与待同步队列（${enqueueRes.code}）`;
            if (!this.disposed) {
              this.setState({
                reviewingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId: trimmedId,
              code: enqueueRes.code,
              message,
            };
          }

          if (
            !this.pendingVocabOutboxEvents.some(
              (e) => e.event_id === validatedEvent.event_id,
            )
          ) {
            this.pendingVocabOutboxEvents = [
              ...this.pendingVocabOutboxEvents,
              validatedEvent,
            ];
          }
          this.vocabProjectionSeq += 1;
          const projected = projectEnVocabStates(
            this.authoritativeVocabSnapshots,
            this.pendingVocabOutboxEvents,
          );
          const { vocabStates, vocabCount } =
            projectedMapToStateRecord(projected);
          const updatedState = vocabStates[trimmedId]!;

          if (!this.disposed) {
            this.setState({
              reviewingEntityId: null,
              vocabNotice: null,
              vocabStates,
              vocabCount,
            });
          }

          return {
            ok: true,
            entityId: trimmedId,
            rating,
            event: validatedEvent,
            state: updatedState,
          };
        } catch (err) {
          const code = extractErrorCode(err, "REVIEW_ERROR");
          const message = `记录复习时发生异常，已保留原有词库与待同步队列（${code}）`;
          if (!this.disposed) {
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
          }
          return {
            ok: false,
            entityId: trimmedId,
            code,
            message,
          };
        }
      },
    );

    this.vocabWriteQueueTail = task.then(
      () => undefined,
      () => undefined,
    );

    return task;
  }

  /**
   * Archives or restores a vocabulary entry via a validated `EnVocabArchiveEvent`
   * enqueued into `SyncClient` outbox and immediately re-projected.
   *
   * NEVER calls `storage.putSnapshot()` directly.
   */
  setVocabArchived(
    entityId: string,
    archived: boolean,
  ): Promise<ArchiveEnVocabResult> {
    const trimmedId = entityId.trim();
    if (trimmedId.length === 0) {
      return Promise.resolve({
        ok: false,
        entityId: trimmedId,
        code: "INVALID_ENTITY_ID",
        message: "无效的词条标识",
      });
    }

    const occurredAt = this.now();

    const task = this.vocabWriteQueueTail.then(
      async (): Promise<ArchiveEnVocabResult> => {
        if (this.disposed) {
          return {
            ok: false,
            entityId: trimmedId,
            code: "DISPOSED",
            message: "工作台已卸载",
          };
        }

        try {
          const latestProjection =
            await this.readPersistedVocabProjectionDirectly();
          if (this.disposed) {
            return {
              ok: false,
              entityId: trimmedId,
              code: "DISPOSED",
              message: "工作台已卸载",
            };
          }

          if (latestProjection.seq === this.vocabProjectionSeq) {
            this.setState({
              vocabStates: latestProjection.vocabStates,
              vocabCount: latestProjection.vocabCount,
              vocabLoadError: null,
            });
          }

          const existingEntry = latestProjection.vocabStates[trimmedId];
          if (!existingEntry) {
            const message = "待唤醒词库中未找到该词条，无法变更归档状态";
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
            return {
              ok: false,
              entityId: trimmedId,
              code: "VOCAB_NOT_FOUND",
              message,
            };
          }

          if (existingEntry.archived === archived) {
            return {
              ok: true,
              entityId: trimmedId,
              archived,
              unchanged: true,
              state: existingEntry,
            };
          }

          if (!this.syncClient) {
            const message = "同步客户端未就绪，暂时无法变更归档状态";
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
            return {
              ok: false,
              entityId: trimmedId,
              code: "SYNC_CLIENT_UNAVAILABLE",
              message,
            };
          }

          this.setState({
            reviewingEntityId: trimmedId,
            vocabNotice: null,
          });

          const buildEvent = await this.getEventFactory();
          const event = buildEvent({
            channel: "en",
            entity_type: "en_vocab",
            entity_id: trimmedId,
            kind: "en_vocab_archive",
            payload: { archived },
            occurred_at: occurredAt,
          });

          const validation = validateReviewEvent(event);
          if (!validation.ok) {
            const message = `归档事件校验失败：${validation.message}`;
            if (!this.disposed) {
              this.setState({
                reviewingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId: trimmedId,
              code: validation.code,
              message,
            };
          }

          const validatedEvent = validation.value as EnVocabArchiveEvent;
          let enqueueRes: Awaited<ReturnType<SyncClient["enqueueEvent"]>>;
          try {
            enqueueRes = await this.syncClient.enqueueEvent(validatedEvent);
          } catch (err) {
            const code = extractErrorCode(err, "ENQUEUE_ERROR");
            const message = `归档状态更新失败，已保留原有词库与待同步队列（${code}）`;
            if (!this.disposed) {
              this.setState({
                reviewingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId: trimmedId,
              code,
              message,
            };
          }

          if (!enqueueRes.ok) {
            const message = `归档状态更新失败：本地存储空间不足，已保留原有词库与待同步队列（${enqueueRes.code}）`;
            if (!this.disposed) {
              this.setState({
                reviewingEntityId: null,
                vocabNotice: message,
              });
            }
            return {
              ok: false,
              entityId: trimmedId,
              code: enqueueRes.code,
              message,
            };
          }

          if (
            !this.pendingVocabOutboxEvents.some(
              (e) => e.event_id === validatedEvent.event_id,
            )
          ) {
            this.pendingVocabOutboxEvents = [
              ...this.pendingVocabOutboxEvents,
              validatedEvent,
            ];
          }
          this.vocabProjectionSeq += 1;
          const projected = projectEnVocabStates(
            this.authoritativeVocabSnapshots,
            this.pendingVocabOutboxEvents,
          );
          const { vocabStates, vocabCount } =
            projectedMapToStateRecord(projected);
          const updatedState = vocabStates[trimmedId]!;

          if (!this.disposed) {
            this.setState({
              reviewingEntityId: null,
              vocabNotice: null,
              vocabStates,
              vocabCount,
            });
          }

          return {
            ok: true,
            entityId: trimmedId,
            archived,
            event: validatedEvent,
            state: updatedState,
          };
        } catch (err) {
          const code = extractErrorCode(err, "ARCHIVE_ERROR");
          const message = `更新归档状态时发生异常，已保留原有词库与待同步队列（${code}）`;
          if (!this.disposed) {
            this.setState({
              reviewingEntityId: null,
              vocabNotice: message,
            });
          }
          return {
            ok: false,
            entityId: trimmedId,
            code,
            message,
          };
        }
      },
    );

    this.vocabWriteQueueTail = task.then(
      () => undefined,
      () => undefined,
    );

    return task;
  }

  openVault(): void {
    if (this.disposed) {
      return;
    }
    this.sessionEpoch += 1;
    this.activeTogglePlayToken = 0;
    this.activeBreakdownLoadToken = 0;
    this.activeRevealAssetLoadToken = 0;
    this.activeVaultPlayRequestToken = 0;
    this.vaultPlaybackEndSec = null;
    this.stopOwnedPlayback();
    this.consumePendingBackgroundCatalog({
      preserveHomeSelection: true,
      suppressAssetPreload: true,
    });
    this.setState({
      stage: "vault",
      playbackState: "idle",
      currentTimeSec: 0,
      audioNotice: null,
      loadingKeywordCheck: false,
      loadingRevealAssets: false,
      activeBreakdown: null,
      activeWordTimings: null,
      vocabNotice: this.state.vocabLoadError,
      vaultPlaybackEntityId: null,
      vaultPlaybackNotice: null,
    });
    void this.refreshVocabCount();
  }

  closeVault(): void {
    if (this.disposed) {
      return;
    }
    this.returnToHome();
  }

  stopVaultPlayback(): void {
    this.activeVaultPlayRequestToken = 0;
    this.vaultPlaybackEndSec = null;
    this.stopOwnedPlayback();
    if (
      !this.disposed &&
      (this.state.vaultPlaybackEntityId !== null ||
        (this.state.stage === "vault" && this.state.playbackState !== "idle"))
    ) {
      this.setState({
        vaultPlaybackEntityId: null,
        playbackState: "idle",
      });
    }
    if (!this.disposed && this.state.stage === "vault") {
      this.consumePendingBackgroundCatalog({ preserveHomeSelection: true });
    }
  }

  /**
   * Plays the original sentence audio for a vocabulary entry inside the SUP-1
   * vault, locating the sentence window via `clip_id` + aligned `word_timings`
   * (or deterministic estimated grid). Honors EN ownership and `0.85x / 1.0x`
   * pitch-preserved playback rate; degrades softly offline without throwing.
   */
  async playVocabContext(entityId: string): Promise<EnVaultPlayContextResult> {
    const trimmedId = entityId.trim();
    if (this.disposed) {
      return {
        ok: false,
        entityId: trimmedId,
        reason: "disposed",
        message: "工作台已卸载",
      };
    }
    if (this.state.stage !== "vault") {
      return {
        ok: false,
        entityId: trimmedId,
        reason: "wrong_stage",
        message: "当前不在待唤醒词库视图",
      };
    }

    const isSameEntryActive =
      this.state.vaultPlaybackEntityId === trimmedId &&
      (this.state.playbackState === "playing" ||
        this.state.playbackState === "loading");
    if (isSameEntryActive) {
      this.stopVaultPlayback();
      return {
        ok: true,
        entityId: trimmedId,
        stopped: true,
      };
    }

    this.stopVaultPlayback();

    const vocab = this.state.vocabStates[trimmedId];
    if (!vocab) {
      const message = "词库中未找到该词条";
      this.setState({ vaultPlaybackNotice: message });
      return {
        ok: false,
        entityId: trimmedId,
        reason: "missing_vocab",
        message,
      };
    }

    const segment =
      vocab.clip_id !== null
        ? (this.state.segments.find((s) => s.id === vocab.clip_id) ?? null)
        : null;
    if (!segment) {
      const message = "暂未找到该词对应的原段音频，可阅读原句语境并在静音环境中完成复习。";
      this.setState({
        vaultPlaybackEntityId: null,
        playbackState: "idle",
        vaultPlaybackNotice: message,
      });
      return {
        ok: false,
        entityId: trimmedId,
        reason: "missing_segment",
        message,
      };
    }

    const requestToken = ++this.nextVaultPlayRequestToken;
    this.activeVaultPlayRequestToken = requestToken;
    const capturedSessionEpoch = this.sessionEpoch;

    // R3: Register active playback target & loading state synchronously BEFORE
    // any async asset resolution so same-word re-click, switching words, or
    // leaving vault cancels the in-flight load immediately.
    this.setState({
      vaultPlaybackEntityId: trimmedId,
      vaultPlaybackNotice: null,
      playbackState: "loading",
    });

    const isStillValid = (): boolean =>
      !this.disposed &&
      this.activeVaultPlayRequestToken === requestToken &&
      this.sessionEpoch === capturedSessionEpoch &&
      this.state.stage === "vault";

    let breakdown: EnBreakdownFile | null = segment.script
      ? toBreakdownFile(segment.script)
      : null;
    if (breakdown === null && segment.breakdownPath !== null) {
      try {
        breakdown = await this.seedLoader.resolveSegmentBreakdown(segment, {
          fetchIfMissing: true,
        });
      } catch {
        breakdown = null;
      }
      if (!isStillValid()) {
        return {
          ok: false,
          entityId: trimmedId,
          reason: "cancelled",
          message: "播放已取消",
        };
      }
    }

    let timings: EnWordTimingsFile | null = null;
    if (segment.timingsPath !== null) {
      try {
        timings = await this.seedLoader.resolveSegmentWordTimings(segment, {
          fetchIfMissing: true,
          ...(breakdown ? { sentences: breakdown.sentences } : {}),
        });
      } catch {
        timings = null;
      }
      if (!isStillValid()) {
        return {
          ok: false,
          entityId: trimmedId,
          reason: "cancelled",
          message: "播放已取消",
        };
      }
    }

    const span = locateVocabSentenceSpan({
      vocab,
      segment,
      breakdown,
      timings,
    });

    if (!segment.audioUrl) {
      const message =
        "当前为离线内置段（音频尚未同步），可阅读原句语境并在静音环境中完成复习。";
      this.activeVaultPlayRequestToken = 0;
      this.setState({
        vaultPlaybackEntityId: null,
        playbackState: "idle",
        vaultPlaybackNotice: message,
      });
      return {
        ok: false,
        entityId: trimmedId,
        reason: "no_audio",
        message,
        startSec: span.startSec,
        endSec: span.endSec,
        source: span.source,
      };
    }

    const audioUrl = segment.audioUrl;
    const myPlayToken = ++this.nextPlayToken;
    this.activeOwnedPlayToken = myPlayToken;
    this.ownedPlaybackSessionEpoch = capturedSessionEpoch;
    this.ownedPlaybackSrc = audioUrl;
    this.vaultPlaybackEndSec = span.endSec;
    this.vaultPlaybackConfirmedPlaying = false;
    this.vaultPlaybackBuffering = false;
    this.vaultAnchorMediaSec = span.startSec;
    this.vaultAnchorWallMs = null;

    this.setState({
      vaultPlaybackEntityId: trimmedId,
      vaultPlaybackNotice: null,
      playbackState: "loading",
      currentTimeSec: span.startSec,
      durationSec: segment.durationSec,
    });

    try {
      await this.voicePlayer.play(audioUrl, {
        rate: this.state.playbackRate,
        startAt: span.startSec,
      });
      if (
        !isStillValid() ||
        this.activeOwnedPlayToken !== myPlayToken ||
        this.voicePlayer.state !== "playing"
      ) {
        return {
          ok: false,
          entityId: trimmedId,
          reason: "cancelled",
          message: "播放已取消",
        };
      }
      // R2 / R2.1: Arm unified sentence-end stop timer ONLY after `play()`
      // resolves and confirmed `"playing"` (respecting current buffering state),
      // so pending startup and mid-playback buffering never trigger early stop.
      const playerSnapshot = this.voicePlayer.getSnapshot();
      const startMediaSec =
        Number.isFinite(playerSnapshot.currentTime) &&
        playerSnapshot.currentTime >= span.startSec
          ? playerSnapshot.currentTime
          : span.startSec;
      this.vaultPlaybackConfirmedPlaying = true;
      this.vaultPlaybackBuffering = playerSnapshot.buffering === true;
      this.syncVaultSentenceStopTimer(startMediaSec);
      return {
        ok: true,
        entityId: trimmedId,
        stopped: false,
        src: audioUrl,
        startSec: span.startSec,
        endSec: span.endSec,
        source: span.source,
      };
    } catch {
      if (
        this.disposed ||
        this.activeOwnedPlayToken !== myPlayToken ||
        this.sessionEpoch !== capturedSessionEpoch
      ) {
        return {
          ok: false,
          entityId: trimmedId,
          reason: "cancelled",
          message: "播放已取消",
        };
      }
      const message =
        "音频暂时无法播放，仍可查看原句语境并在静音环境中完成复习。";
      this.emitOwnedPlaybackError(myPlayToken, audioUrl, this.state.stage);
      this.clearVaultStopTimer();
      this.vaultPlaybackConfirmedPlaying = false;
      this.vaultPlaybackBuffering = false;
      this.vaultAnchorMediaSec = null;
      this.vaultAnchorWallMs = null;
      this.activeVaultPlayRequestToken = 0;
      this.activeOwnedPlayToken = null;
      this.ownedPlaybackSessionEpoch = null;
      this.ownedPlaybackSrc = null;
      this.vaultPlaybackEndSec = null;
      if (
        (this.voicePlayer.src === null || this.voicePlayer.src === audioUrl) &&
        this.voicePlayer.state === "idle" &&
        this.voicePlayer.rate !== 1.0
      ) {
        this.voicePlayer.setRate(1.0);
      }
      this.setState({
        playbackState: "idle",
        vaultPlaybackEntityId: null,
        vaultPlaybackNotice: message,
      });
      return {
        ok: false,
        entityId: trimmedId,
        reason: "playback_error",
        message,
      };
    }
  }

  hasConfiguredRemoteManifest(): boolean {
    return this.seedLoader.hasConfiguredManifestPath();
  }

  private getCatalogHighWatermark(): number {
    return Math.max(
      this.appliedRemoteCatalogSeq,
      this.pendingBackgroundCatalog?.commitSeq ?? 0,
    );
  }

  private stagePendingBackgroundCatalog(
    commitSeq: number,
    catalog: EnLoadedCatalog,
    isRemote: boolean,
  ): void {
    if (commitSeq < this.getCatalogHighWatermark()) {
      return;
    }
    if (
      !isRemote &&
      this.pendingBackgroundCatalog !== null &&
      this.pendingBackgroundCatalog.isRemote &&
      commitSeq <= this.pendingBackgroundCatalog.commitSeq
    ) {
      return;
    }
    this.pendingBackgroundCatalog = {
      commitSeq,
      catalog,
      isRemote,
      appliedAtGen: this.catalogApplyGen,
    };
  }

  /**
   * Consumes a deferred background/hydration catalog at a safe session boundary
   * under the unified monotonic watermark (`appliedRemoteCatalogSeq`) and
   * local-apply generation guard (`catalogApplyGen`).
   */
  private consumePendingBackgroundCatalog(
    options: {
      readonly preserveHomeSelection?: boolean;
      readonly suppressAssetPreload?: boolean;
    } = {},
  ): boolean {
    if (this.disposed || this.pendingBackgroundCatalog === null) {
      return false;
    }
    const pending = this.pendingBackgroundCatalog;
    this.pendingBackgroundCatalog = null;
    if (pending.commitSeq < this.appliedRemoteCatalogSeq) {
      return false;
    }
    if (!pending.isRemote && pending.appliedAtGen < this.catalogApplyGen) {
      return false;
    }
    this.appliedRemoteCatalogSeq = Math.max(
      this.appliedRemoteCatalogSeq,
      pending.commitSeq,
    );
    this.applyCatalog(pending.catalog, {
      preserveHomeSelection: options.preserveHomeSelection,
      suppressAssetPreload: options.suppressAssetPreload,
    });
    return true;
  }

  private wouldCatalogDisruptActivePlayback(catalog: EnLoadedCatalog): boolean {
    // R3: Protect vault original-sentence preparation (`resolveSegmentBreakdown` /
    // `resolveSegmentWordTimings`) and playback regardless of which segment ID is
    // currently selected on the home/blind side.
    if (
      this.activeVaultPlayRequestToken !== 0 ||
      (this.state.stage === "vault" &&
        (this.state.vaultPlaybackEntityId !== null ||
          this.state.playbackState === "loading" ||
          this.state.playbackState === "playing"))
    ) {
      return true;
    }
    const prevSegment = this.getSelectedSegment();
    const prevIdentity = getSegmentAssetIdentity(prevSegment);
    const nextSegment =
      catalog.segments.find((s) => s.id === this.state.selectedSegmentId) ??
      catalog.segments[0] ??
      null;
    const nextIdentity = getSegmentAssetIdentity(nextSegment);
    if (isSameAssetIdentity(prevIdentity, nextIdentity)) {
      return false;
    }
    if (this.hasActiveSharedPlayerOwnership()) {
      return true;
    }
    return (
      this.activeOwnedPlayToken !== null &&
      (this.state.playbackState === "loading" ||
        this.state.playbackState === "playing" ||
        this.state.playbackState === "paused")
    );
  }

  private wouldCatalogDisruptActiveSession(catalog: EnLoadedCatalog): boolean {
    if (this.wouldCatalogDisruptActivePlayback(catalog)) {
      return true;
    }
    const prevSegment = this.getSelectedSegment();
    const prevIdentity = getSegmentAssetIdentity(prevSegment);
    const nextSegment =
      catalog.segments.find((s) => s.id === this.state.selectedSegmentId) ??
      catalog.segments[0] ??
      null;
    const nextIdentity = getSegmentAssetIdentity(nextSegment);
    if (isSameAssetIdentity(prevIdentity, nextIdentity)) {
      return false;
    }
    if (this.state.stage === "reveal_ready") {
      return true;
    }
    if (
      this.state.stage === "blind" &&
      (this.state.currentSelfRating !== null ||
        this.state.currentKeywordChoice !== null)
    ) {
      return true;
    }
    return false;
  }

  /**
   * Idempotent, concurrency-safe background manifest sync triggered when the EN
   * workspace mounts (and optionally retried once when still on `builtin`).
   *
   * - Deduplicates concurrent / remount calls (e.g. mobile <-> desktop resize
   *   sharing one `EnStore` issues at most 1 request).
   * - Never rejects unhandled, never leaves `loadingSeedPack` stuck `true`, and
   *   never surfaces disruptive error notices on offline / network failure.
   * - Respects `this.disposed`, `AbortController`, `manifestSyncSeq`, and
   *   `withEnStorageLock`, and never interrupts active EN-owned audio playback
   *   or persisted progress/vocab state.
   */
  ensureRemoteSeedPackSynced(
    options: { readonly retryIfBuiltin?: boolean } = {},
  ): Promise<boolean> {
    if (this.disposed || !this.seedLoader.hasConfiguredManifestPath()) {
      return Promise.resolve(false);
    }
    if (this.remoteManifestSyncPromise !== null) {
      return this.remoteManifestSyncPromise;
    }
    if (this.remoteManifestSynced) {
      return Promise.resolve(true);
    }
    if (this.manualSyncInFlight > 0) {
      return Promise.resolve(false);
    }
    if (this.remoteManifestAutoAttempted) {
      if (
        options.retryIfBuiltin !== true ||
        this.state.seedSource !== "builtin" ||
        this.remoteManifestRetryUsed
      ) {
        return Promise.resolve(false);
      }
      this.remoteManifestRetryUsed = true;
    } else {
      this.remoteManifestAutoAttempted = true;
    }

    const task = this.runRemoteSeedPackSync().finally(() => {
      if (this.remoteManifestSyncPromise === task) {
        this.remoteManifestSyncPromise = null;
      }
    });
    this.remoteManifestSyncPromise = task;
    return task;
  }

  private async runRemoteSeedPackSync(): Promise<boolean> {
    if (this.disposed) {
      return false;
    }

    const startSessionEpoch = this.sessionEpoch;
    const controller = new AbortController();
    this.remoteSyncAbortController = controller;

    this.pendingCatalogOps += 1;
    this.setState({ loadingSeedPack: true });

    try {
      const result = await this.seedLoader.fetchAndCacheManifest(undefined, {
        signal: controller.signal,
      });
      if (this.disposed || controller.signal.aborted) {
        return false;
      }
      if (!result.ok) {
        return false;
      }
      if (!result.cacheWrite.ok) {
        return false;
      }
      if (result.commitSeq < this.getCatalogHighWatermark()) {
        return false;
      }

      const catalog = await this.seedLoader.loadCatalog();
      if (
        this.disposed ||
        controller.signal.aborted ||
        result.commitSeq < this.getCatalogHighWatermark()
      ) {
        return false;
      }

      this.remoteManifestSynced = true;

      if (this.wouldCatalogDisruptActiveSession(catalog)) {
        this.stagePendingBackgroundCatalog(result.commitSeq, catalog, true);
        return true;
      }

      this.pendingBackgroundCatalog = null;
      this.appliedRemoteCatalogSeq = result.commitSeq;
      this.applyCatalog(catalog, {
        preserveHomeSelection: this.sessionEpoch !== startSessionEpoch,
      });
      return true;
    } catch {
      return false;
    } finally {
      if (this.remoteSyncAbortController === controller) {
        this.remoteSyncAbortController = null;
      }
      this.pendingCatalogOps = Math.max(0, this.pendingCatalogOps - 1);
      if (!this.disposed) {
        this.setState({ loadingSeedPack: this.pendingCatalogOps > 0 });
      }
    }
  }

  async syncSeedPackFromCdn(
    overrideManifestPath?: string,
  ): Promise<EnRemoteFetchResult<EnSeedPackManifest>> {
    this.manualSyncInFlight += 1;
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
        if (result.commitSeq < this.getCatalogHighWatermark()) {
          return result;
        }
        const catalog = await this.seedLoader.loadCatalog();
        if (
          this.disposed ||
          result.commitSeq < this.getCatalogHighWatermark()
        ) {
          return result;
        }
        this.pendingBackgroundCatalog = null;
        this.remoteManifestSynced = true;
        this.appliedRemoteCatalogSeq = result.commitSeq;
        this.applyCatalog(catalog);
      }
      return result;
    } finally {
      this.manualSyncInFlight = Math.max(0, this.manualSyncInFlight - 1);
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
    const switchingSegment = segmentId !== this.state.selectedSegmentId;
    const enterBlind = options.enterBlind === true;
    const resetSession = switchingSegment || enterBlind;

    const existedInCurrent = this.state.segments.some(
      (s) => s.id === segmentId,
    );
    const existsInPending =
      this.pendingBackgroundCatalog?.catalog.segments.some(
        (s) => s.id === segmentId,
      ) ?? false;
    if (!existedInCurrent && !existsInPending) {
      return;
    }

    // R2: When ending the previous session (switching segments or explicitly
    // entering a fresh blind session), consume any deferred catalog first under
    // the monotonic watermark so the newly selected segment resolves against
    // the latest manifest. In-place re-selection on an active segment does not
    // interrupt playback or reveal state.
    if (
      this.pendingBackgroundCatalog !== null &&
      (resetSession ||
        !this.wouldCatalogDisruptActiveSession(
          this.pendingBackgroundCatalog.catalog,
        ))
    ) {
      this.consumePendingBackgroundCatalog({
        preserveHomeSelection: true,
        suppressAssetPreload: resetSession,
      });
    }

    const target =
      this.state.segments.find((s) => s.id === segmentId) ??
      (existedInCurrent ? (this.state.segments[0] ?? null) : null);
    if (!target) {
      return;
    }

    if (resetSession) {
      this.sessionEpoch += 1;
      this.activeTogglePlayToken = 0;
      this.activeBreakdownLoadToken = 0;
      this.activeRevealAssetLoadToken = 0;
      this.activeVaultPlayRequestToken = 0;
      this.vaultPlaybackEndSec = null;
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
      loadingRevealAssets: false,
      activeBreakdown:
        resetSession && nextStage !== "reveal_ready"
          ? null
          : this.state.activeBreakdown,
      activeWordTimings:
        resetSession && nextStage !== "reveal_ready"
          ? null
          : this.state.activeWordTimings,
      currentSelfRating: resetSession ? null : this.state.currentSelfRating,
      currentKeywordChoice: resetSession
        ? null
        : this.state.currentKeywordChoice,
      lastBlindOutcome: resetSession ? null : this.state.lastBlindOutcome,
      quotaNotice: resetSession ? null : this.state.quotaNotice,
      vocabNotice: resetSession ? null : this.state.vocabNotice,
      vaultPlaybackEntityId: resetSession
        ? null
        : this.state.vaultPlaybackEntityId,
      vaultPlaybackNotice: resetSession
        ? null
        : this.state.vaultPlaybackNotice,
    });

    if (nextStage === "blind" && target.keywordCheck === null) {
      void this.ensureKeywordCheckLoaded(target, this.sessionEpoch);
    } else if (nextStage === "reveal_ready") {
      this.prepareRevealAssetsForSegment(target, this.sessionEpoch);
    }

    if (
      nextStage === "blind" &&
      this.state.seedSource === "builtin" &&
      !this.remoteManifestSynced &&
      this.seedLoader.hasConfiguredManifestPath()
    ) {
      void this.ensureRemoteSeedPackSynced({ retryIfBuiltin: true }).catch(
        () => undefined,
      );
    }
  }

  startNextBlindSession(): void {
    this.consumePendingBackgroundCatalog();
    const next = this.getNextRecommendedSegment();
    if (!next) {
      return;
    }
    this.selectSegment(next.id, { enterBlind: true });
  }

  returnToHome(): void {
    this.sessionEpoch += 1;
    this.activeTogglePlayToken = 0;
    this.activeBreakdownLoadToken = 0;
    this.activeRevealAssetLoadToken = 0;
    this.activeVaultPlayRequestToken = 0;
    this.vaultPlaybackEndSec = null;
    this.stopOwnedPlayback();
    this.setState({
      stage: "home",
      playbackState: "idle",
      currentTimeSec: 0,
      loadingKeywordCheck: false,
      loadingRevealAssets: false,
      activeBreakdown: null,
      activeWordTimings: null,
      vocabNotice: null,
      vaultPlaybackEntityId: null,
      vaultPlaybackNotice: null,
    });
    this.consumePendingBackgroundCatalog();
  }

  pausePlayback(): void {
    this.activeTogglePlayToken = 0;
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
    if (!segment || !isSegmentPlaybackStage(this.state.stage)) {
      return;
    }

    let activeSegment = segment;
    if (
      !activeSegment.audioUrl &&
      this.seedLoader.hasConfiguredManifestPath() &&
      (this.remoteManifestSyncPromise !== null ||
        (!this.remoteManifestSynced &&
          this.state.seedSource === "builtin" &&
          !this.remoteManifestRetryUsed))
    ) {
      const capturedStage = this.state.stage;
      const capturedSegmentId = activeSegment.id;
      const retryToken = ++this.nextTogglePlayToken;
      this.activeTogglePlayToken = retryToken;

      await this.ensureRemoteSeedPackSynced({ retryIfBuiltin: true });

      if (
        this.disposed ||
        this.activeTogglePlayToken !== retryToken ||
        this.state.stage !== capturedStage ||
        this.state.selectedSegmentId !== capturedSegmentId
      ) {
        return;
      }
      this.activeTogglePlayToken = 0;

      const refreshed = this.getSelectedSegment();
      if (!refreshed) {
        return;
      }
      activeSegment = refreshed;
    }

    if (!activeSegment.audioUrl) {
      this.setState({
        playbackState: "idle",
        audioNotice:
          this.state.stage === "reveal_ready"
            ? "当前为离线内置段（音频尚未同步），可查看精选释义、收藏原句词或使用静音模式小声跟读。"
            : "当前为离线内置段（音频尚未同步），可全程静音直接完成听后自评与关键词小选。",
      });
      return;
    }

    const isOwnedPlaying =
      this.isOwnedPlaybackActive(activeSegment.audioUrl) &&
      (this.voicePlayer.state === "playing" ||
        this.voicePlayer.state === "loading");
    if (isOwnedPlaying) {
      this.voicePlayer.pause();
      this.setState({ playbackState: "paused" });
      return;
    }

    const startAt =
      this.state.playbackState === "ended" ||
      this.state.playbackState === "idle"
        ? 0
        : Math.max(0, this.state.currentTimeSec);

    await this.playOwnedFrom(activeSegment, startAt);
  }

  /**
   * Seeks to a target timestamp (e.g. clicking any word in Step 2/3 reveal).
   * If playback is paused or idle and `autoPlay !== false`, starts playing
   * right from `seconds` at the active `0.85x / 1.0x` pitch-preserved rate.
   * Works cleanly offline without audio by moving `currentTimeSec`.
   */
  async seekTo(
    seconds: number,
    options: { readonly autoPlay?: boolean } = {},
  ): Promise<number> {
    const res = await this.seekToWithStatus(seconds, options);
    return res.currentTimeSec;
  }

  /**
   * Seeks and starts audio playback from `seconds`, returning explicit `{ ok }`
   * status so callers like `WhisperShadowingController` immediately detect
   * playback failures and enter silent fallback without hanging (R2).
   */
  playSegmentFrom(seconds: number): Promise<EnSeekPlayResult> {
    return this.seekToWithStatus(seconds, { autoPlay: true });
  }

  private async seekToWithStatus(
    seconds: number,
    options: { readonly autoPlay?: boolean } = {},
  ): Promise<EnSeekPlayResult> {
    const segment = this.getSelectedSegment();
    if (!segment || !isSegmentPlaybackStage(this.state.stage)) {
      return { ok: false, currentTimeSec: this.state.currentTimeSec };
    }

    const maxDuration =
      Number.isFinite(this.state.durationSec) && this.state.durationSec > 0
        ? this.state.durationSec
        : segment.durationSec;
    const clamped = Math.max(
      0,
      Math.min(
        maxDuration > 0 ? maxDuration : Number.MAX_SAFE_INTEGER,
        Number.isFinite(seconds) ? seconds : 0,
      ),
    );
    const target = Number(clamped.toFixed(3));

    if (!segment.audioUrl) {
      this.setState({
        currentTimeSec: target,
        audioNotice:
          this.state.stage === "reveal_ready"
            ? "当前为离线内置段（音频尚未同步），已按句词估算定位，静音模式同样可完整复习。"
            : this.state.audioNotice,
      });
      return { ok: false, currentTimeSec: target };
    }

    const isOwnedActive =
      this.isOwnedPlaybackActive(segment.audioUrl) &&
      this.voicePlayer.src === segment.audioUrl;

    // R1: Only use the in-place seek fast-path when `voicePlayer` is genuinely
    // `"playing"`. When `"loading"` (in-flight async `play()`), `"paused"`,
    // `"idle"`, or `"ended"`, fall through to `playOwnedFrom()` so callers wait
    // for real playback startup before arming any whisper safety timer.
    if (isOwnedActive && this.voicePlayer.state === "playing") {
      try {
        this.voicePlayer.seek(target);
      } catch {
        this.handleOwnedSeekFailure(segment.audioUrl, target);
        return { ok: false, currentTimeSec: target };
      }
      this.setState({ currentTimeSec: target, audioNotice: null });
      return { ok: true, currentTimeSec: target };
    }

    if (options.autoPlay === false) {
      if (isOwnedActive) {
        try {
          this.voicePlayer.seek(target);
        } catch {
          this.handleOwnedSeekFailure(segment.audioUrl, target);
          return { ok: false, currentTimeSec: target };
        }
      }
      this.setState({ currentTimeSec: target });
      return { ok: true, currentTimeSec: target };
    }

    const ok = await this.playOwnedFrom(segment, target);
    return { ok, currentTimeSec: target };
  }

  private handleOwnedSeekFailure(audioUrl: string, targetSec: number): void {
    const currentStage = this.state.stage;
    const playToken = this.activeOwnedPlayToken ?? ++this.nextPlayToken;
    this.stopOwnedPlayback();
    this.emitOwnedPlaybackError(playToken, audioUrl, currentStage);
    if (!this.disposed) {
      this.setState({
        playbackState: "idle",
        currentTimeSec: targetSec,
        audioNotice:
          currentStage === "reveal_ready"
            ? "音频暂时无法播放，仍可查看精选释义、收藏原句词或使用静音小声跟读。"
            : "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
      });
    }
  }

  private async playOwnedFrom(
    segment: EnResolvedSegment,
    startAt: number,
  ): Promise<boolean> {
    const audioUrl = segment.audioUrl;
    if (!audioUrl) {
      return false;
    }

    const capturedSessionEpoch = this.sessionEpoch;
    const myPlayToken = ++this.nextPlayToken;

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
        !isSegmentPlaybackStage(this.state.stage) ||
        this.voicePlayer.state !== "playing"
      ) {
        return false;
      }
      return true;
    } catch {
      if (
        this.disposed ||
        this.activeOwnedPlayToken !== myPlayToken ||
        this.sessionEpoch !== capturedSessionEpoch
      ) {
        return false;
      }
      const currentStage = this.state.stage;
      this.emitOwnedPlaybackError(myPlayToken, audioUrl, currentStage);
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
          currentStage === "reveal_ready"
            ? "音频暂时无法播放，仍可查看精选释义、收藏原句词或使用静音小声跟读。"
            : "音频暂时无法播放，可直接以静音模式完成本段自评与关键词小选。",
      });
      return false;
    }
  }

  /**
   * R4.2: Only mutates the shared `VoicePlayer` rate while EN actively owns
   * playback; otherwise updates EN's local rate preference so subsequent JA
   * playback never inherits EN's `0.85x` speed.
   */
  setPlaybackRate(rate: EnPlaybackRate): void {
    const mediaSecBeforeRateChange =
      this.state.stage === "vault" && this.vaultPlaybackConfirmedPlaying
        ? this.estimateVaultMediaSec()
        : null;
    this.setState({ playbackRate: rate });
    if (this.hasActiveSharedPlayerOwnership()) {
      this.voicePlayer.setRate(rate);
      if (
        mediaSecBeforeRateChange !== null &&
        this.state.stage === "vault" &&
        this.vaultPlaybackConfirmedPlaying
      ) {
        this.syncVaultSentenceStopTimer(mediaSecBeforeRateChange);
      }
    }
  }

  togglePlaybackRate(): void {
    const next: EnPlaybackRate = this.state.playbackRate === 1.0 ? 0.85 : 1.0;
    this.setPlaybackRate(next);
  }

  rewind3Seconds(): number {
    if (!isSegmentPlaybackStage(this.state.stage)) {
      return this.state.currentTimeSec;
    }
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

    this.activeTogglePlayToken = 0;
    this.stopOwnedPlayback();
    const initialBreakdown = segment.script ? toBreakdownFile(segment.script) : null;
    this.setState({
      stage: "reveal_ready",
      playbackState: "idle",
      currentTimeSec: 0,
      audioNotice: null,
      vocabNotice: null,
      activeBreakdown: initialBreakdown,
      activeWordTimings: null,
    });
    this.prepareRevealAssetsForSegment(segment, capturedSessionEpoch);
    return true;
  }

  private prepareRevealAssetsForSegment(
    segment: EnResolvedSegment,
    capturedSessionEpoch: number,
  ): void {
    const needsRemoteBreakdown =
      segment.breakdownPath !== null && segment.script === null;
    const needsRemoteTimings = segment.timingsPath !== null;
    if (!needsRemoteBreakdown && !needsRemoteTimings) {
      const builtinBreakdown = segment.script
        ? toBreakdownFile(segment.script)
        : null;
      this.setState({
        activeBreakdown: builtinBreakdown,
        activeWordTimings: null,
        loadingRevealAssets: false,
      });
      return;
    }
    void this.ensureRevealAssetsLoaded(segment, capturedSessionEpoch);
  }

  private async ensureRevealAssetsLoaded(
    segment: EnResolvedSegment,
    capturedSessionEpoch: number,
  ): Promise<void> {
    const loadToken = ++this.nextRevealAssetLoadToken;
    this.activeRevealAssetLoadToken = loadToken;
    const capturedSegmentId = segment.id;
    const capturedManifestVersion = segment.manifestVersion;
    const capturedBreakdownPath = segment.breakdownPath;
    const capturedTimingsPath = segment.timingsPath;

    const matchesCurrentTarget = (): boolean => {
      if (
        this.disposed ||
        this.activeRevealAssetLoadToken !== loadToken ||
        this.sessionEpoch !== capturedSessionEpoch ||
        this.state.stage !== "reveal_ready"
      ) {
        return false;
      }
      const current = this.getSelectedSegment();
      return (
        current !== null &&
        current.id === capturedSegmentId &&
        current.manifestVersion === capturedManifestVersion &&
        current.breakdownPath === capturedBreakdownPath &&
        current.timingsPath === capturedTimingsPath
      );
    };

    this.setState({ loadingRevealAssets: true });

    try {
      const breakdown = await this.seedLoader.resolveSegmentBreakdown(segment, {
        fetchIfMissing: true,
      });
      if (!matchesCurrentTarget()) {
        return;
      }

      const resolvedBreakdown =
        breakdown ?? (segment.script ? toBreakdownFile(segment.script) : null);

      const timings = await this.seedLoader.resolveSegmentWordTimings(segment, {
        fetchIfMissing: true,
        ...(resolvedBreakdown ? { sentences: resolvedBreakdown.sentences } : {}),
      });
      if (!matchesCurrentTarget()) {
        return;
      }

      this.setState({
        activeBreakdown: resolvedBreakdown,
        activeWordTimings: timings,
        loadingRevealAssets: false,
      });
    } catch {
      if (matchesCurrentTarget()) {
        this.setState({ loadingRevealAssets: false });
      }
    }
  }

  reenterBlindStep(): void {
    this.sessionEpoch += 1;
    this.activeTogglePlayToken = 0;
    this.activeBreakdownLoadToken = 0;
    this.activeRevealAssetLoadToken = 0;
    this.activeVaultPlayRequestToken = 0;
    this.vaultPlaybackEndSec = null;
    this.listenCountClaimedForSessionEpoch = null;
    this.stopOwnedPlayback();
    this.consumePendingBackgroundCatalog({
      preserveHomeSelection: true,
      suppressAssetPreload: true,
    });
    const segment = this.getSelectedSegment();
    this.setState({
      stage: "blind",
      currentTimeSec: 0,
      playbackState: "idle",
      audioNotice: null,
      loadingKeywordCheck: false,
      loadingRevealAssets: false,
      activeBreakdown: null,
      activeWordTimings: null,
      currentSelfRating: null,
      currentKeywordChoice: null,
      lastBlindOutcome: null,
      quotaNotice: null,
      vocabNotice: null,
      vaultPlaybackEntityId: null,
      vaultPlaybackNotice: null,
    });
    if (segment && segment.keywordCheck === null) {
      void this.ensureKeywordCheckLoaded(segment, this.sessionEpoch);
    }
  }

  goToNextSegment(): void {
    const prevSelectedId = this.state.selectedSegmentId;
    this.consumePendingBackgroundCatalog({
      preserveHomeSelection: true,
      suppressAssetPreload: true,
    });
    const segments = this.state.segments;
    if (segments.length === 0) {
      return;
    }
    const currentIndex = segments.findIndex((s) => s.id === prevSelectedId);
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
    this.activeTogglePlayToken = 0;
    this.activeBreakdownLoadToken = 0;
    this.activeRevealAssetLoadToken = 0;
    this.activeVaultPlayRequestToken = 0;
    this.vaultPlaybackEndSec = null;
    this.pendingBackgroundCatalog = null;
    if (this.remoteSyncAbortController !== null) {
      const ctrl = this.remoteSyncAbortController;
      this.remoteSyncAbortController = null;
      try {
        ctrl.abort();
      } catch {
        // Ignore abort teardown errors.
      }
    }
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
    this.playbackErrorListeners.clear();
  }
}

export function createEnStore(options: EnStoreOptions): EnStore {
  return new EnStore(options);
}
