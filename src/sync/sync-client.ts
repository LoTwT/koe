import {
  JA_LEITNER_MAX_BOX,
  JA_LEITNER_MIN_BOX,
} from "../core/ja-leitner.ts";
import {
  advanceSyncCursor,
  areReviewEventsEqual,
  isValidEventTimestamp,
  MAX_SYNC_BATCH_SIZE,
  shouldApplySnapshot,
  validateReviewEvent,
  type EntitySnapshot,
  type ReviewEvent,
  type SyncRequest,
  type SyncResponse,
} from "../core/sync-types.ts";
import { getOrCreateDeviceId } from "../platform/id.ts";
import {
  createNetworkClient,
  DEFAULT_API_BASE_URL,
  KoeNetworkClient,
  NetworkError,
} from "../platform/network.ts";
import {
  KoeStorage,
  type StorageQuotaError,
} from "../platform/storage.ts";

export type SyncStatus = "idle" | "syncing" | "synced" | "offline" | "error";

export interface SyncConfig {
  readonly apiBaseUrl: string;
  readonly token: string;
}

export interface SyncState {
  readonly status: SyncStatus;
  readonly cursor: number;
  readonly lastServerSeq: number;
  readonly pendingCount: number;
  readonly lastSyncedAt: number | null;
  readonly lastError: string | null;
  readonly lastErrorCode: string | null;
  readonly configured: boolean;
}

export type EnqueueResult =
  | {
      readonly ok: true;
      readonly pendingCount: number;
      readonly addedCount: number;
    }
  | {
      readonly ok: false;
      readonly code: "ERR_NSH_QUOTA_EXCEEDED";
      readonly error: StorageQuotaError;
      readonly pendingCount: number;
    };

export interface SyncRunResult {
  readonly ok: boolean;
  readonly status: SyncStatus;
  readonly batchesSent: number;
  readonly acceptedCount: number;
  readonly appliedSnapshots: number;
  readonly skippedStaleSnapshots: number;
  readonly pendingCount: number;
  readonly cursor: number;
  readonly reason?: string;
  readonly errorCode?: string;
}

export interface SyncClientOptions {
  readonly storage: KoeStorage;
  readonly networkClient?: KoeNetworkClient;
  readonly apiBaseUrl?: string;
  readonly token?: string;
  readonly now?: () => number;
  readonly maxBatchSize?: number;
}

const VALID_JA_STATUSES = new Set<string>(["new", "learning", "lit"]);
const VALID_EN_RATINGS = new Set<string>(["again", "hard", "good", "easy"]);
const ROLLBACK_ERROR_PREFIX = "Failed to roll back snapshot bucket ";

function isSnapshotRollbackError(err: unknown): boolean {
  return (
    err instanceof Error && err.message.startsWith(ROLLBACK_ERROR_PREFIX)
  );
}

function extractStorageErrorCode(
  err: unknown,
  fallback = "STORAGE_IO_ERROR",
): string {
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    (err as { code: string }).code.trim().length > 0
  ) {
    return (err as { code: string }).code.trim();
  }
  return fallback;
}

function toStorageIoError(err: unknown): Error {
  if (err instanceof Error) {
    return err;
  }
  return new Error(
    typeof err === "string" && err.length > 0 ? err : "Storage I/O error",
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  );
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function validateJaKanaState(
  state: unknown,
  index: number,
  url: string,
): void {
  if (!isPlainRecord(state)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state must be an object`,
      url,
      retryable: false,
    });
  }
  if (typeof state.status !== "string" || !VALID_JA_STATUSES.has(state.status)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.status is invalid`,
      url,
      retryable: false,
    });
  }
  if (
    !isNonNegativeSafeInt(state.box) ||
    state.box < JA_LEITNER_MIN_BOX ||
    state.box > JA_LEITNER_MAX_BOX
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.box is out of range`,
      url,
      retryable: false,
    });
  }
  if (
    !isNonNegativeSafeInt(state.seen_count) ||
    !isNonNegativeSafeInt(state.correct_count) ||
    !isNonNegativeSafeInt(state.wrong_count) ||
    !isNonNegativeSafeInt(state.streak)
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state counters must be non-negative integers`,
      url,
      retryable: false,
    });
  }
  if (
    state.last_reviewed_at !== null &&
    !isValidEventTimestamp(state.last_reviewed_at)
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.last_reviewed_at is invalid`,
      url,
      retryable: false,
    });
  }
  if (state.next_due_at !== null && !isNonNegativeSafeInt(state.next_due_at)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.next_due_at is invalid`,
      url,
      retryable: false,
    });
  }
}

function validateEnVocabState(
  state: unknown,
  index: number,
  url: string,
): void {
  if (!isPlainRecord(state)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state must be an object`,
      url,
      retryable: false,
    });
  }
  if (typeof state.word !== "string" || state.word.trim().length === 0) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.word must be a non-empty string`,
      url,
      retryable: false,
    });
  }
  if (
    !isNullableString(state.lemma) ||
    !isNullableString(state.clip_id) ||
    !isNullableString(state.gloss) ||
    !isNullableString(state.context)
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state optional text fields must be string or null`,
      url,
      retryable: false,
    });
  }
  if (!isValidEventTimestamp(state.collected_at)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.collected_at is invalid`,
      url,
      retryable: false,
    });
  }
  if (typeof state.archived !== "boolean") {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.archived must be a boolean`,
      url,
      retryable: false,
    });
  }
  if (
    state.last_rating !== null &&
    (typeof state.last_rating !== "string" ||
      !VALID_EN_RATINGS.has(state.last_rating))
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.last_rating is invalid`,
      url,
      retryable: false,
    });
  }
  if (
    state.last_reviewed_at !== null &&
    !isValidEventTimestamp(state.last_reviewed_at)
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.last_reviewed_at is invalid`,
      url,
      retryable: false,
    });
  }

  const card = state.card;
  if (!isPlainRecord(card)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.card must be an object`,
      url,
      retryable: false,
    });
  }
  if (
    !isValidIsoTimestamp(card.due) ||
    !isNonNegativeFiniteNumber(card.stability) ||
    !isNonNegativeFiniteNumber(card.difficulty) ||
    !isNonNegativeFiniteNumber(card.elapsed_days) ||
    !isNonNegativeFiniteNumber(card.scheduled_days) ||
    !isNonNegativeSafeInt(card.learning_steps) ||
    !isNonNegativeSafeInt(card.reps) ||
    !isNonNegativeSafeInt(card.lapses) ||
    (card.state !== 0 &&
      card.state !== 1 &&
      card.state !== 2 &&
      card.state !== 3) ||
    (card.last_review !== null && !isValidIsoTimestamp(card.last_review))
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].state.card has invalid FSRS fields`,
      url,
      retryable: false,
    });
  }
}

function validateEntitySnapshot(
  snap: unknown,
  index: number,
  url: string,
): EntitySnapshot {
  if (!isPlainRecord(snap)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}] must be an object`,
      url,
      retryable: false,
    });
  }
  if (typeof snap.entity_id !== "string" || snap.entity_id.trim().length === 0) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].entity_id must be a non-empty string`,
      url,
      retryable: false,
    });
  }
  if (!isNonNegativeSafeInt(snap.last_seq)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].last_seq must be a non-negative integer`,
      url,
      retryable: false,
    });
  }
  if (!isValidEventTimestamp(snap.updated_at)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: `Sync response snapshots[${index}].updated_at is invalid`,
      url,
      retryable: false,
    });
  }

  if (snap.channel === "ja" && snap.entity_type === "ja_kana") {
    validateJaKanaState(snap.state, index, url);
    return snap as unknown as EntitySnapshot;
  }
  if (snap.channel === "en" && snap.entity_type === "en_vocab") {
    validateEnVocabState(snap.state, index, url);
    return snap as unknown as EntitySnapshot;
  }

  throw new NetworkError({
    kind: "invalid_response",
    message: `Sync response snapshots[${index}] has invalid channel/entity_type pair`,
    url,
    retryable: false,
  });
}

function parseSyncResponse(raw: unknown, url: string): SyncResponse {
  if (!isPlainRecord(raw)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: "Sync response must be a JSON object",
      url,
      retryable: false,
    });
  }

  if (
    !Array.isArray(raw.accepted_event_ids) ||
    !raw.accepted_event_ids.every((id) => typeof id === "string")
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message: "Sync response missing valid accepted_event_ids array",
      url,
      retryable: false,
    });
  }

  if (!Array.isArray(raw.snapshots)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: "Sync response missing valid snapshots array",
      url,
      retryable: false,
    });
  }

  if (
    !isNonNegativeSafeInt(raw.cursor) ||
    !isNonNegativeSafeInt(raw.server_seq)
  ) {
    throw new NetworkError({
      kind: "invalid_response",
      message:
        "Sync response cursor and server_seq must be non-negative integers",
      url,
      retryable: false,
    });
  }

  const validatedSnapshots: EntitySnapshot[] = [];
  for (let i = 0; i < raw.snapshots.length; i += 1) {
    validatedSnapshots.push(validateEntitySnapshot(raw.snapshots[i], i, url));
  }

  return {
    accepted_event_ids: raw.accepted_event_ids as string[],
    snapshots: validatedSnapshots,
    cursor: raw.cursor,
    server_seq: raw.server_seq,
  };
}

/**
 * Collapses multiple snapshots for the same `entity_id` in a single response by
 * keeping only the highest `last_seq` watermark.
 */
function collapseIncomingSnapshots(
  snapshots: readonly EntitySnapshot[],
): EntitySnapshot[] {
  const bestByEntity = new Map<string, EntitySnapshot>();
  for (const snapshot of snapshots) {
    const existing = bestByEntity.get(snapshot.entity_id);
    if (
      existing === undefined ||
      shouldApplySnapshot(existing.last_seq, snapshot.last_seq)
    ) {
      bestByEntity.set(snapshot.entity_id, snapshot);
    }
  }
  return Array.from(bestByEntity.values());
}

/**
 * Local-first Outbox & silent synchronization client for `POST /sync`.
 *
 * - Serializes all local `outbox` read-modify-write mutations via `KoeStorage.withOutboxLock`.
 * - Freezes `{ apiBaseUrl, token }` per sync run and cancels in-flight syncs on config changes.
 * - Flushes in batches of at most `MAX_SYNC_BATCH_SIZE` (50) events.
 * - Validates full snapshot schemas and restricts cleanup strictly to the submitted batch.
 * - Merges downstream snapshots with strict monotonic `shouldApplySnapshot`
 *   and `advanceSyncCursor` watermark guards so out-of-order packets never regress state.
 */
export class SyncClient {
  private readonly storage: KoeStorage;
  private readonly networkClient: KoeNetworkClient;
  private readonly now: () => number;
  private readonly maxBatchSize: number;

  private apiBaseUrl: string;
  private token: string;
  private configVersion = 0;
  private inflightSync: Promise<SyncRunResult> | null = null;
  private inflightConfigVersion: number | null = null;
  private activeAbortController: AbortController | null = null;
  private stateValue: SyncState;
  private readonly listeners = new Set<(state: SyncState) => void>();

  constructor(options: SyncClientOptions) {
    this.storage = options.storage;
    this.networkClient = options.networkClient ?? createNetworkClient();
    this.now = options.now ?? (() => Date.now());
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).trim();
    this.token = (options.token ?? "").trim();

    const requestedBatch = options.maxBatchSize ?? MAX_SYNC_BATCH_SIZE;
    if (
      !Number.isSafeInteger(requestedBatch) ||
      requestedBatch < 1 ||
      requestedBatch > MAX_SYNC_BATCH_SIZE
    ) {
      throw new RangeError(
        `SyncClient maxBatchSize must be an integer between 1 and ${MAX_SYNC_BATCH_SIZE}, got ${requestedBatch}`,
      );
    }
    this.maxBatchSize = requestedBatch;

    this.stateValue = {
      status: "idle",
      cursor: 0,
      lastServerSeq: 0,
      pendingCount: 0,
      lastSyncedAt: null,
      lastError: null,
      lastErrorCode: null,
      configured: this.isConfigured(),
    };
  }

  getState(): SyncState {
    return this.stateValue;
  }

  subscribe(listener: (state: SyncState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isConfigured(): boolean {
    return this.apiBaseUrl.length > 0 && this.token.length > 0;
  }

  configure(config: Partial<SyncConfig>): void {
    const nextUrl =
      config.apiBaseUrl !== undefined
        ? config.apiBaseUrl.trim()
        : this.apiBaseUrl;
    const nextToken =
      config.token !== undefined ? config.token.trim() : this.token;
    const changed = nextUrl !== this.apiBaseUrl || nextToken !== this.token;

    this.apiBaseUrl = nextUrl;
    this.token = nextToken;

    if (changed) {
      this.configVersion += 1;
      if (this.activeAbortController !== null) {
        this.activeAbortController.abort(new Error("Sync configuration changed"));
      }
    }

    const configured = this.isConfigured();
    this.setState({
      configured,
      ...(!configured
        ? {
            status: "idle",
            lastError: null,
            lastErrorCode: null,
          }
        : this.stateValue.status === "error" || changed
          ? {
              status:
                this.stateValue.status === "offline"
                  ? "offline"
                  : "idle",
              lastError: null,
              lastErrorCode: null,
            }
          : {}),
    });
  }

  /**
   * Shared persisted-state reader (L1):
   * Reads `meta` under `withMetaLock` first, then enters `withOutboxLock` to read
   * the freshest outbox length and publish state inside the same critical section.
   * Prevents an enqueue completed during `readMeta()` from being overwritten by a
   * stale `pendingCount`.
   */
  private async readAndPublishPersistedState(
    expectedConfigVersion: number,
    mode: "hydrate" | "reconcile",
  ): Promise<{
    readonly versionMatched: boolean;
    readonly pendingCount: number;
    readonly cursor: number;
  }> {
    const meta = await this.storage.withMetaLock(() => this.storage.readMeta());
    return this.storage.withOutboxLock(async () => {
      const pendingCount = (await this.storage.readOutbox()).length;
      if (this.configVersion !== expectedConfigVersion) {
        return {
          versionMatched: false,
          pendingCount,
          cursor: meta.sync_cursor,
        };
      }
      // Do not stomp an active sync run that already owns this configVersion.
      if (this.inflightConfigVersion !== expectedConfigVersion) {
        const configured = this.isConfigured();
        if (mode === "hydrate") {
          const offline = !this.networkClient.isOnline();
          const status: SyncStatus = !configured
            ? "idle"
            : offline
              ? "offline"
              : meta.last_synced_at !== null && pendingCount === 0
                ? "synced"
                : "idle";
          this.setState({
            cursor: meta.sync_cursor,
            lastServerSeq: meta.last_server_seq,
            lastSyncedAt: meta.last_synced_at,
            pendingCount,
            configured,
            status,
          });
        } else {
          const nextStatus: SyncStatus | undefined = !configured
            ? "idle"
            : pendingCount > 0 && this.stateValue.status === "synced"
              ? "idle"
              : undefined;
          this.setState({
            cursor: meta.sync_cursor,
            lastServerSeq: meta.last_server_seq,
            lastSyncedAt: meta.last_synced_at,
            pendingCount,
            configured,
            ...(nextStatus !== undefined ? { status: nextStatus } : {}),
          });
        }
      }
      return {
        versionMatched: true,
        pendingCount,
        cursor: meta.sync_cursor,
      };
    });
  }

  /**
   * Hydrates cursor, last sync metadata, and pending outbox count from storage.
   * Unconfigured clients always restore to local mode (`status: "idle"`).
   */
  async hydrate(): Promise<SyncState> {
    await this.readAndPublishPersistedState(this.configVersion, "hydrate");
    return this.stateValue;
  }

  /**
   * Reconciles in-memory `pendingCount` and `meta` watermarks from persisted storage
   * after a superseded sync exits, respecting the current config generation so a stale
   * run never overwrites newer config or active sync state.
   */
  private async reconcilePersistedMetricsForCurrentConfig(): Promise<{
    readonly pendingCount: number;
    readonly cursor: number;
  }> {
    let attempts = 0;
    while (true) {
      const observedVersion = this.configVersion;
      const result = await this.readAndPublishPersistedState(
        observedVersion,
        "reconcile",
      );
      if (result.versionMatched || attempts >= 2) {
        return {
          pendingCount: result.pendingCount,
          cursor: result.cursor,
        };
      }
      attempts += 1;
    }
  }

  async getPendingEvents(): Promise<ReviewEvent[]> {
    return this.storage.readOutbox();
  }

  async enqueueEvent(event: ReviewEvent): Promise<EnqueueResult> {
    return this.enqueueEvents([event]);
  }

  async enqueueEvents(events: readonly ReviewEvent[]): Promise<EnqueueResult> {
    for (let i = 0; i < events.length; i += 1) {
      const checked = validateReviewEvent(events[i]);
      if (!checked.ok) {
        throw new Error(`Invalid outbox event[${i}]: ${checked.message}`);
      }
    }

    return this.storage.withOutboxLock(async (): Promise<EnqueueResult> => {
      const existing = await this.storage.readOutbox();
      const byId = new Map<string, ReviewEvent>();
      const nextOutbox: ReviewEvent[] = [];

      for (const item of existing) {
        byId.set(item.event_id, item);
        nextOutbox.push(item);
      }

      let addedCount = 0;
      for (const incoming of events) {
        const prev = byId.get(incoming.event_id);
        if (prev !== undefined) {
          if (!areReviewEventsEqual(prev, incoming)) {
            throw new Error(
              `Conflicting duplicate event_id "${incoming.event_id}" in outbox`,
            );
          }
          continue;
        }
        byId.set(incoming.event_id, incoming);
        nextOutbox.push(incoming);
        addedCount += 1;
      }

      if (addedCount === 0) {
        this.setState({ pendingCount: existing.length });
        return {
          ok: true,
          pendingCount: existing.length,
          addedCount: 0,
        };
      }

      const writeResult = await this.storage.writeOutbox(nextOutbox);
      if (!writeResult.ok) {
        this.setState({
          status: "error",
          lastError: writeResult.error.message,
          lastErrorCode: writeResult.code,
          pendingCount: existing.length,
        });
        return {
          ok: false,
          code: writeResult.code,
          error: writeResult.error,
          pendingCount: existing.length,
        };
      }

      const nextStatus: SyncStatus = !this.networkClient.isOnline()
        ? "offline"
        : this.stateValue.status === "synced"
          ? "idle"
          : this.stateValue.status;

      this.setState({
        status: nextStatus,
        pendingCount: nextOutbox.length,
      });

      return {
        ok: true,
        pendingCount: nextOutbox.length,
        addedCount,
      };
    });
  }

  /**
   * Flushes local outbox events in <=50-event batches and pulls remote snapshots.
   * Coalesces concurrent calls under the same config; if config changed while a
   * previous sync was winding down, awaits cancellation and starts a fresh run.
   */
  syncNow(): Promise<SyncRunResult> {
    if (this.inflightSync !== null) {
      if (this.inflightConfigVersion === this.configVersion) {
        return this.inflightSync;
      }
      const previous = this.inflightSync;
      return previous.then(() => this.syncNow());
    }

    const runConfigVersion = this.configVersion;
    const frozenConfig: SyncConfig = {
      apiBaseUrl: this.apiBaseUrl,
      token: this.token,
    };

    const runAbortController = new AbortController();
    this.activeAbortController = runAbortController;
    this.inflightConfigVersion = runConfigVersion;

    const promise = this.runSyncInternal(
      frozenConfig,
      runConfigVersion,
      runAbortController,
    ).finally(() => {
      if (this.inflightSync === promise) {
        this.inflightSync = null;
        this.inflightConfigVersion = null;
      }
      if (this.activeAbortController === runAbortController) {
        this.activeAbortController = null;
      }
    });
    this.inflightSync = promise;
    return promise;
  }

  private async runSyncInternal(
    frozenConfig: SyncConfig,
    runConfigVersion: number,
    runAbortController: AbortController,
  ): Promise<SyncRunResult> {
    const isSuperseded = () =>
      this.configVersion !== runConfigVersion ||
      runAbortController.signal.aborted;

    const setRunState = (patch: Partial<SyncState>): boolean => {
      if (isSuperseded()) {
        return false;
      }
      this.setState(patch);
      return true;
    };

    let currentCursor = this.stateValue.cursor;
    let currentServerSeq = this.stateValue.lastServerSeq;
    let batchesSent = 0;
    let acceptedCount = 0;
    let appliedSnapshots = 0;
    let skippedStaleSnapshots = 0;

    const makeSupersededResult = async (): Promise<SyncRunResult> => {
      let pendingCount = this.stateValue.pendingCount;
      let cursor = this.stateValue.cursor;
      try {
        const reconciled = await this.reconcilePersistedMetricsForCurrentConfig();
        pendingCount = reconciled.pendingCount;
        cursor = reconciled.cursor;
      } catch {
        // Degrade safely if storage reads fail while reconciling a superseded run,
        // preserving the newer configuration state and still returning CONFIG_CHANGED.
      }
      return {
        ok: false,
        status: this.stateValue.status,
        batchesSent,
        acceptedCount,
        appliedSnapshots,
        skippedStaleSnapshots,
        pendingCount,
        cursor,
        reason: "config_changed",
        errorCode: "CONFIG_CHANGED",
      };
    };

    try {
    const initialOutbox = await this.storage.readOutbox();
    const initialMeta = await this.storage.readMeta();
    currentCursor = initialMeta.sync_cursor;
    currentServerSeq = initialMeta.last_server_seq;
    if (isSuperseded()) {
      return makeSupersededResult();
    }

    const configured =
      frozenConfig.apiBaseUrl.length > 0 && frozenConfig.token.length > 0;
    if (!configured) {
      setRunState({
        status: "idle",
        cursor: initialMeta.sync_cursor,
        lastServerSeq: initialMeta.last_server_seq,
        pendingCount: initialOutbox.length,
        configured: false,
        lastError: null,
        lastErrorCode: null,
      });
      return {
        ok: false,
        status: "idle",
        batchesSent: 0,
        acceptedCount: 0,
        appliedSnapshots: 0,
        skippedStaleSnapshots: 0,
        pendingCount: initialOutbox.length,
        cursor: initialMeta.sync_cursor,
        reason: "unconfigured",
      };
    }

    if (!this.networkClient.isOnline()) {
      setRunState({
        status: "offline",
        cursor: initialMeta.sync_cursor,
        lastServerSeq: initialMeta.last_server_seq,
        pendingCount: initialOutbox.length,
        configured: true,
        lastError: null,
        lastErrorCode: null,
      });
      return {
        ok: false,
        status: "offline",
        batchesSent: 0,
        acceptedCount: 0,
        appliedSnapshots: 0,
        skippedStaleSnapshots: 0,
        pendingCount: initialOutbox.length,
        cursor: initialMeta.sync_cursor,
        reason: "offline",
      };
    }

    let syncUrl: string;
    try {
      // Strictly enforces Sync API host rules (rejects public CDN koe-cdn.eruoo.dev).
      syncUrl = this.networkClient.resolveApiUrl(
        "/sync",
        frozenConfig.apiBaseUrl,
      );
    } catch (err) {
      const code = err instanceof NetworkError ? err.kind : "disallowed_host";
      const message =
        err instanceof Error ? err.message : "Invalid sync endpoint";
      setRunState({
        status: "error",
        lastError: message,
        lastErrorCode: code,
        pendingCount: initialOutbox.length,
      });
      return {
        ok: false,
        status: "error",
        batchesSent: 0,
        acceptedCount: 0,
        appliedSnapshots: 0,
        skippedStaleSnapshots: 0,
        pendingCount: initialOutbox.length,
        cursor: initialMeta.sync_cursor,
        reason: message,
        errorCode: code,
      };
    }

    const deviceResult = await getOrCreateDeviceId(this.storage);
    if (isSuperseded()) {
      return makeSupersededResult();
    }
    if (!deviceResult.persisted && deviceResult.quotaError) {
      setRunState({
        status: "error",
        lastError: deviceResult.quotaError.message,
        lastErrorCode: deviceResult.quotaError.code,
        pendingCount: initialOutbox.length,
      });
      return {
        ok: false,
        status: "error",
        batchesSent: 0,
        acceptedCount: 0,
        appliedSnapshots: 0,
        skippedStaleSnapshots: 0,
        pendingCount: initialOutbox.length,
        cursor: initialMeta.sync_cursor,
        reason: deviceResult.quotaError.message,
        errorCode: deviceResult.quotaError.code,
      };
    }

    let meta = await this.storage.readMeta();
    currentCursor = meta.sync_cursor;
    currentServerSeq = meta.last_server_seq;

    if (!setRunState({
      status: "syncing",
      cursor: currentCursor,
      lastServerSeq: currentServerSeq,
      pendingCount: initialOutbox.length,
      lastError: null,
      lastErrorCode: null,
      configured: true,
    })) {
      return makeSupersededResult();
    }

    while (true) {
      if (isSuperseded()) {
        return makeSupersededResult();
      }

      const batch = await this.storage.withOutboxLock(async () => {
        const currentOutbox = await this.storage.readOutbox();
        return currentOutbox.slice(0, this.maxBatchSize);
      });
      if (isSuperseded()) {
        return makeSupersededResult();
      }
      const batchIdSet = new Set<string>(batch.map((e) => e.event_id));

      const requestBody: SyncRequest = {
        device_id: deviceResult.deviceId,
        cursor: currentCursor,
        events: batch,
      };

      let response: SyncResponse;
      try {
        const raw = await this.networkClient.requestJson<unknown>({
          url: syncUrl,
          method: "POST",
          token: frozenConfig.token,
          body: requestBody,
          signal: runAbortController.signal,
          target: "sync_api",
        });
        // Validate full response + snapshot schemas BEFORE touching any local storage.
        response = parseSyncResponse(raw, syncUrl);
      } catch (err) {
        if (isSuperseded()) {
          return makeSupersededResult();
        }
        const isOffline =
          err instanceof NetworkError && err.kind === "offline";
        const errorCode =
          err instanceof NetworkError ? err.kind : "network_error";
        const message =
          err instanceof Error ? err.message : "Sync request failed";
        const latestOutbox = await this.storage.readOutbox();
        if (!setRunState({
          status: isOffline ? "offline" : "error",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          pendingCount: latestOutbox.length,
          lastError: isOffline ? null : message,
          lastErrorCode: isOffline ? null : errorCode,
        })) {
          return makeSupersededResult();
        }
        return {
          ok: false,
          status: isOffline ? "offline" : "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: latestOutbox.length,
          cursor: currentCursor,
          reason: message,
          errorCode,
        };
      }

      if (isSuperseded()) {
        return makeSupersededResult();
      }

      batchesSent += 1;

      // Protocol check (R2): every accepted_event_id MUST belong to the submitted batch.
      const unexpectedAcceptedIds: string[] = [];
      const acceptedInBatchSet = new Set<string>();
      for (const id of response.accepted_event_ids) {
        if (batchIdSet.has(id)) {
          acceptedInBatchSet.add(id);
        } else {
          unexpectedAcceptedIds.push(id);
        }
      }
      if (unexpectedAcceptedIds.length > 0) {
        const reason = `Sync server returned accepted_event_ids outside submitted batch: ${unexpectedAcceptedIds[0]}`;
        const latestOutbox = await this.storage.readOutbox();
        if (!setRunState({
          status: "error",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          pendingCount: latestOutbox.length,
          lastError: reason,
          lastErrorCode: "PROTOCOL_UNEXPECTED_ACCEPTED_ID",
        })) {
          return makeSupersededResult();
        }
        return {
          ok: false,
          status: "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: latestOutbox.length,
          cursor: currentCursor,
          reason,
          errorCode: "PROTOCOL_UNEXPECTED_ACCEPTED_ID",
        };
      }

      // 1 & 2. Atomically validate snapshot watermarks, persist snapshots, and trim
      // accepted events from outbox inside one critical section following the strict
      // lock order `withOutboxLock` -> `withCardsLock`.
      //
      // Commit boundary semantics:
      // - Before `writeOutbox()` starts (including right after `putSnapshots()` returns),
      //   any superseding `configure()` rolls back every written card bucket via
      //   `KoeStorage`'s bucket-level rollback and aborts without touching `outbox`.
      // - Any `writeOutbox()` quota failure or thrown error rolls back every written
      //   card bucket in the same critical section; rollback errors propagate loudly.
      // - Once `writeOutbox()` succeeds, `(snapshots, outbox)` are durably committed
      //   together as the atomic commit point; if `configure()` arrived during
      //   `writeOutbox()`, we record the committed counts and reconcile persisted state.
      const collapsed = collapseIncomingSnapshots(response.snapshots);
      const duplicateCollapsedCount = response.snapshots.length - collapsed.length;

      const commitOutcome = await this.storage.withOutboxLock(() =>
        this.storage.withCardsLock(async (cardsTx) => {
          if (isSuperseded()) {
            return {
              ok: "superseded" as const,
              remainingCount: 0,
              removedInBatch: 0,
              appliedInBatch: 0,
              skippedInBatch: 0,
            };
          }

          const latestOutbox = await this.storage.readOutbox();
          if (isSuperseded()) {
            return {
              ok: "superseded" as const,
              remainingCount: latestOutbox.length,
              removedInBatch: 0,
              appliedInBatch: 0,
              skippedInBatch: 0,
            };
          }

          const snapshotsToWrite: EntitySnapshot[] = [];
          let skippedInBatch = duplicateCollapsedCount;

          for (const candidate of collapsed) {
            if (isSuperseded()) {
              return {
                ok: "superseded" as const,
                remainingCount: latestOutbox.length,
                removedInBatch: 0,
                appliedInBatch: 0,
                skippedInBatch: 0,
              };
            }
            const existing = await cardsTx.getSnapshot(candidate.entity_id);
            if (shouldApplySnapshot(existing?.last_seq, candidate.last_seq)) {
              snapshotsToWrite.push(candidate);
            } else {
              skippedInBatch += 1;
            }
          }

          // Superseding check right before mutating card buckets.
          if (isSuperseded()) {
            return {
              ok: "superseded" as const,
              remainingCount: latestOutbox.length,
              removedInBatch: 0,
              appliedInBatch: 0,
              skippedInBatch: 0,
            };
          }

          let removedInBatch = 0;
          const remainingOutbox: ReviewEvent[] = [];
          for (const item of latestOutbox) {
            if (
              batchIdSet.has(item.event_id) &&
              acceptedInBatchSet.has(item.event_id)
            ) {
              removedInBatch += 1;
            } else {
              remainingOutbox.push(item);
            }
          }

          let appliedInBatch = 0;
          let rollbackSnapshots: (() => Promise<void>) | null = null;
          if (snapshotsToWrite.length > 0) {
            let snapWrite;
            try {
              snapWrite = await cardsTx.putSnapshots(snapshotsToWrite);
            } catch (err) {
              if (isSnapshotRollbackError(err)) {
                throw err;
              }
              // cardsTx.putSnapshots already rolled back any earlier buckets; outbox stays untouched.
              return {
                ok: false as const,
                error: toStorageIoError(err),
                code: extractStorageErrorCode(err),
                remainingCount: latestOutbox.length,
                removedInBatch: 0,
                appliedInBatch: 0,
                skippedInBatch,
              };
            }
            if (!snapWrite.ok) {
              // cardsTx.putSnapshots atomically rolled back any earlier buckets; outbox stays untouched.
              return {
                ok: false as const,
                error: snapWrite.error,
                code: snapWrite.code,
                remainingCount: latestOutbox.length,
                removedInBatch: 0,
                appliedInBatch: 0,
                skippedInBatch,
              };
            }
            appliedInBatch = snapWrite.writtenEntityIds.length;
            rollbackSnapshots = snapWrite.rollback;
          }

          // Re-check superseding AFTER putSnapshots() returns and BEFORE trimming outbox.
          // If configuration changed during bucket writes, roll back every written bucket
          // inside the same lock and leave outbox untouched.
          if (isSuperseded()) {
            if (rollbackSnapshots !== null) {
              await rollbackSnapshots();
            }
            return {
              ok: "superseded" as const,
              remainingCount: latestOutbox.length,
              removedInBatch: 0,
              appliedInBatch: 0,
              skippedInBatch: 0,
            };
          }

          if (removedInBatch > 0) {
            let outboxWrite;
            try {
              outboxWrite = await this.storage.writeOutbox(remainingOutbox);
            } catch (err) {
              if (rollbackSnapshots !== null) {
                await rollbackSnapshots();
              }
              // Snapshots rolled back cleanly; convert non-quota storage I/O error to structured error state.
              return {
                ok: false as const,
                error: toStorageIoError(err),
                code: extractStorageErrorCode(err),
                remainingCount: latestOutbox.length,
                removedInBatch: 0,
                appliedInBatch: 0,
                skippedInBatch,
              };
            }
            if (!outboxWrite.ok) {
              if (rollbackSnapshots !== null) {
                await rollbackSnapshots();
              }
              return {
                ok: false as const,
                error: outboxWrite.error,
                code: outboxWrite.code,
                remainingCount: latestOutbox.length,
                removedInBatch: 0,
                appliedInBatch: 0,
                skippedInBatch,
              };
            }
          }

          return {
            ok: true as const,
            remainingCount: remainingOutbox.length,
            removedInBatch,
            appliedInBatch,
            skippedInBatch,
          };
        }),
      );

      skippedStaleSnapshots += commitOutcome.skippedInBatch;

      if (commitOutcome.ok === "superseded") {
        return makeSupersededResult();
      }

      if (!commitOutcome.ok) {
        if (!setRunState({
          status: "error",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          pendingCount: commitOutcome.remainingCount,
          lastError: commitOutcome.error.message,
          lastErrorCode: commitOutcome.code,
        })) {
          return makeSupersededResult();
        }
        return {
          ok: false,
          status: "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: commitOutcome.remainingCount,
          cursor: currentCursor,
          reason: commitOutcome.error.message,
          errorCode: commitOutcome.code,
        };
      }

      appliedSnapshots += commitOutcome.appliedInBatch;
      acceptedCount += commitOutcome.removedInBatch;

      if (isSuperseded()) {
        return makeSupersededResult();
      }

      // 3. Monotonically advance sync cursor inside meta lock (gaps allowed, never regresses).
      const syncedAt = this.now();
      const metaUpdate = await this.storage.withMetaLock(async () => {
        const latestMeta = await this.storage.readMeta();
        if (isSuperseded()) {
          return { superseded: true as const, nextMeta: latestMeta };
        }
        const nextCursor = advanceSyncCursor(
          Math.max(currentCursor, latestMeta.sync_cursor),
          response.cursor,
        );
        const nextServerSeq = advanceSyncCursor(
          Math.max(currentServerSeq, latestMeta.last_server_seq),
          response.server_seq,
        );
        const nextMeta = {
          ...latestMeta,
          device_id: latestMeta.device_id ?? deviceResult.deviceId,
          sync_cursor: nextCursor,
          last_server_seq: nextServerSeq,
          last_synced_at: syncedAt,
        };
        let write;
        try {
          write = await this.storage.writeMeta(nextMeta);
        } catch (err) {
          return {
            superseded: false as const,
            write: {
              ok: false as const,
              code: extractStorageErrorCode(err),
              error: toStorageIoError(err),
            },
            nextMeta,
          };
        }
        return { superseded: false as const, write, nextMeta };
      });

      if (metaUpdate.superseded || isSuperseded()) {
        return makeSupersededResult();
      }

      if (!metaUpdate.write.ok) {
        const metaError = metaUpdate.write.error;
        const metaCode = metaUpdate.write.code;
        const errDecision = await this.storage.withOutboxLock(async () => {
          const latestCount = (await this.storage.readOutbox()).length;
          if (isSuperseded()) {
            return { superseded: true as const, latestCount };
          }
          setRunState({
            status: "error",
            cursor: currentCursor,
            lastServerSeq: currentServerSeq,
            pendingCount: latestCount,
            lastError: metaError.message,
            lastErrorCode: metaCode,
          });
          return { superseded: false as const, latestCount };
        });
        if (errDecision.superseded) {
          return makeSupersededResult();
        }
        return {
          ok: false,
          status: "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: errDecision.latestCount,
          cursor: currentCursor,
          reason: metaError.message,
          errorCode: metaCode,
        };
      }

      meta = metaUpdate.nextMeta;
      currentCursor = meta.sync_cursor;
      currentServerSeq = meta.last_server_seq;

      // 4. Re-check latest outbox and publish batch/final state atomically inside withOutboxLock (N1 + N2).
      const postMetaDecision = await this.storage.withOutboxLock(async () => {
        const latestPendingCount = (await this.storage.readOutbox()).length;
        if (isSuperseded()) {
          return { action: "superseded" as const, latestPendingCount };
        }

        // Guard against infinite loop if server accepted 0 events from a non-empty batch.
        if (batch.length > 0 && commitOutcome.removedInBatch === 0) {
          const reason =
            "Sync server returned 0 accepted events for a non-empty batch";
          setRunState({
            status: "error",
            cursor: currentCursor,
            lastServerSeq: currentServerSeq,
            lastSyncedAt: syncedAt,
            lastError: reason,
            lastErrorCode: "ZERO_ACCEPTED",
            pendingCount: latestPendingCount,
          });
          return {
            action: "zero_accepted" as const,
            latestPendingCount,
            reason,
          };
        }

        if (latestPendingCount === 0) {
          setRunState({
            status: "synced",
            cursor: currentCursor,
            lastServerSeq: currentServerSeq,
            lastSyncedAt: syncedAt,
            pendingCount: 0,
            lastError: null,
            lastErrorCode: null,
          });
          return { action: "done" as const, latestPendingCount: 0 };
        }

        setRunState({
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          lastSyncedAt: syncedAt,
          pendingCount: latestPendingCount,
        });
        return { action: "continue" as const, latestPendingCount };
      });

      if (postMetaDecision.action === "superseded") {
        return makeSupersededResult();
      }
      if (postMetaDecision.action === "zero_accepted") {
        return {
          ok: false,
          status: "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: postMetaDecision.latestPendingCount,
          cursor: currentCursor,
          reason: postMetaDecision.reason,
          errorCode: "ZERO_ACCEPTED",
        };
      }
      if (postMetaDecision.action === "done") {
        return {
          ok: true,
          status: "synced",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: 0,
          cursor: currentCursor,
        };
      }
    }
    } catch (err) {
      const storageError = toStorageIoError(err);
      const isRollback = isSnapshotRollbackError(err);
      const errorCode = extractStorageErrorCode(
        err,
        isRollback ? "STORAGE_ROLLBACK_ERROR" : "STORAGE_IO_ERROR",
      );
      let latestPending = this.stateValue.pendingCount;
      try {
        latestPending = (await this.storage.readOutbox()).length;
      } catch {
        // Keep last known pendingCount if reading outbox also fails.
      }
      if (isRollback) {
        setRunState({
          status: "error",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          pendingCount: latestPending,
          lastError: storageError.message,
          lastErrorCode: errorCode,
        });
        throw err;
      }
      if (isSuperseded()) {
        return makeSupersededResult();
      }
      if (!setRunState({
        status: "error",
        cursor: currentCursor,
        lastServerSeq: currentServerSeq,
        pendingCount: latestPending,
        lastError: storageError.message,
        lastErrorCode: errorCode,
      })) {
        return makeSupersededResult();
      }
      return {
        ok: false,
        status: "error",
        batchesSent,
        acceptedCount,
        appliedSnapshots,
        skippedStaleSnapshots,
        pendingCount: latestPending,
        cursor: currentCursor,
        reason: storageError.message,
        errorCode,
      };
    }
  }

  private setState(patch: Partial<SyncState>): void {
    this.stateValue = {
      ...this.stateValue,
      ...patch,
    };
    const snapshot = this.stateValue;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export function createSyncClient(options: SyncClientOptions): SyncClient {
  return new SyncClient(options);
}
