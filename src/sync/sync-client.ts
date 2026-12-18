import {
  advanceSyncCursor,
  areReviewEventsEqual,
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  );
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

  if (!isNonNegativeSafeInt(raw.cursor) || !isNonNegativeSafeInt(raw.server_seq)) {
    throw new NetworkError({
      kind: "invalid_response",
      message: "Sync response cursor and server_seq must be non-negative integers",
      url,
      retryable: false,
    });
  }

  for (let i = 0; i < raw.snapshots.length; i += 1) {
    const snap = raw.snapshots[i];
    if (
      !isPlainRecord(snap) ||
      typeof snap.entity_id !== "string" ||
      snap.entity_id.length === 0 ||
      !isNonNegativeSafeInt(snap.last_seq) ||
      (snap.channel !== "ja" && snap.channel !== "en")
    ) {
      throw new NetworkError({
        kind: "invalid_response",
        message: `Sync response snapshots[${i}] has invalid shape`,
        url,
        retryable: false,
      });
    }
  }

  return {
    accepted_event_ids: raw.accepted_event_ids as string[],
    snapshots: raw.snapshots as EntitySnapshot[],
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
 * - Enqueues validated events into local `outbox` storage even while offline.
 * - Flushes in batches of at most `MAX_SYNC_BATCH_SIZE` (50) events.
 * - Cleans only exact `accepted_event_ids` returned by the server while
 *   preserving concurrently appended local events.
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
  private inflightSync: Promise<SyncRunResult> | null = null;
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
    if (config.apiBaseUrl !== undefined) {
      this.apiBaseUrl = config.apiBaseUrl.trim();
    }
    if (config.token !== undefined) {
      this.token = config.token.trim();
    }
    this.setState({
      configured: this.isConfigured(),
      ...(this.stateValue.status === "error"
        ? { status: "idle", lastError: null, lastErrorCode: null }
        : {}),
    });
  }

  /**
   * Hydrates cursor, last sync metadata, and pending outbox count from storage.
   */
  async hydrate(): Promise<SyncState> {
    const [meta, outbox] = await Promise.all([
      this.storage.readMeta(),
      this.storage.readOutbox(),
    ]);
    const offline = !this.networkClient.isOnline();
    this.setState({
      cursor: meta.sync_cursor,
      lastServerSeq: meta.last_server_seq,
      lastSyncedAt: meta.last_synced_at,
      pendingCount: outbox.length,
      configured: this.isConfigured(),
      status: offline
        ? "offline"
        : meta.last_synced_at !== null && outbox.length === 0
          ? "synced"
          : "idle",
    });
    return this.stateValue;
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
  }

  /**
   * Flushes local outbox events in <=50-event batches and pulls remote snapshots.
   * Safe to call repeatedly; concurrent calls share the active in-flight run.
   */
  syncNow(): Promise<SyncRunResult> {
    if (this.inflightSync !== null) {
      return this.inflightSync;
    }
    const promise = this.runSyncInternal().finally(() => {
      this.inflightSync = null;
    });
    this.inflightSync = promise;
    return promise;
  }

  private async runSyncInternal(): Promise<SyncRunResult> {
    const initialOutbox = await this.storage.readOutbox();
    const initialMeta = await this.storage.readMeta();

    if (!this.isConfigured()) {
      this.setState({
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
      this.setState({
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
      syncUrl = this.networkClient.resolveApiUrl("/sync", this.apiBaseUrl);
    } catch (err) {
      const code = err instanceof NetworkError ? err.kind : "disallowed_host";
      const message = err instanceof Error ? err.message : "Invalid sync endpoint";
      this.setState({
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
    if (!deviceResult.persisted && deviceResult.quotaError) {
      this.setState({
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
    let currentCursor = meta.sync_cursor;
    let currentServerSeq = meta.last_server_seq;
    let batchesSent = 0;
    let acceptedCount = 0;
    let appliedSnapshots = 0;
    let skippedStaleSnapshots = 0;

    this.setState({
      status: "syncing",
      cursor: currentCursor,
      lastServerSeq: currentServerSeq,
      pendingCount: initialOutbox.length,
      lastError: null,
      lastErrorCode: null,
      configured: true,
    });

    while (true) {
      const currentOutbox = await this.storage.readOutbox();
      const batch = currentOutbox.slice(0, this.maxBatchSize);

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
          token: this.token,
          body: requestBody,
        });
        response = parseSyncResponse(raw, syncUrl);
      } catch (err) {
        const isOffline =
          err instanceof NetworkError && err.kind === "offline";
        const errorCode =
          err instanceof NetworkError ? err.kind : "network_error";
        const message =
          err instanceof Error ? err.message : "Sync request failed";
        const latestOutbox = await this.storage.readOutbox();
        this.setState({
          status: isOffline ? "offline" : "error",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          pendingCount: latestOutbox.length,
          lastError: isOffline ? null : message,
          lastErrorCode: isOffline ? null : errorCode,
        });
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

      batchesSent += 1;

      // 1. Merge downstream snapshots with strict monotonic watermark guard.
      const collapsed = collapseIncomingSnapshots(response.snapshots);
      const snapshotsToWrite: EntitySnapshot[] = [];

      for (const candidate of collapsed) {
        const existing = await this.storage.getSnapshot(candidate.entity_id);
        if (shouldApplySnapshot(existing?.last_seq, candidate.last_seq)) {
          snapshotsToWrite.push(candidate);
        } else {
          skippedStaleSnapshots += 1;
        }
      }
      // Count any lower-watermark duplicates dropped within the same response.
      skippedStaleSnapshots += response.snapshots.length - collapsed.length;

      if (snapshotsToWrite.length > 0) {
        const snapWrite = await this.storage.putSnapshots(snapshotsToWrite);
        if (!snapWrite.ok) {
          const latestOutbox = await this.storage.readOutbox();
          this.setState({
            status: "error",
            cursor: currentCursor,
            lastServerSeq: currentServerSeq,
            pendingCount: latestOutbox.length,
            lastError: snapWrite.error.message,
            lastErrorCode: snapWrite.code,
          });
          return {
            ok: false,
            status: "error",
            batchesSent,
            acceptedCount,
            appliedSnapshots,
            skippedStaleSnapshots,
            pendingCount: latestOutbox.length,
            cursor: currentCursor,
            reason: snapWrite.error.message,
            errorCode: snapWrite.code,
          };
        }
        appliedSnapshots += snapWrite.writtenEntityIds.length;
      }

      // 2. Remove ONLY exact accepted_event_ids from the latest persisted outbox.
      const acceptedSet = new Set<string>(response.accepted_event_ids);
      const latestOutbox = await this.storage.readOutbox();
      let removedInBatch = 0;
      const remainingOutbox: ReviewEvent[] = [];
      for (const item of latestOutbox) {
        if (acceptedSet.has(item.event_id)) {
          removedInBatch += 1;
        } else {
          remainingOutbox.push(item);
        }
      }

      if (removedInBatch > 0) {
        const outboxWrite = await this.storage.writeOutbox(remainingOutbox);
        if (!outboxWrite.ok) {
          this.setState({
            status: "error",
            cursor: currentCursor,
            lastServerSeq: currentServerSeq,
            pendingCount: latestOutbox.length,
            lastError: outboxWrite.error.message,
            lastErrorCode: outboxWrite.code,
          });
          return {
            ok: false,
            status: "error",
            batchesSent,
            acceptedCount,
            appliedSnapshots,
            skippedStaleSnapshots,
            pendingCount: latestOutbox.length,
            cursor: currentCursor,
            reason: outboxWrite.error.message,
            errorCode: outboxWrite.code,
          };
        }
        acceptedCount += removedInBatch;
      }

      // 3. Monotonically advance sync cursor (gaps allowed, never regresses).
      currentCursor = advanceSyncCursor(currentCursor, response.cursor);
      currentServerSeq = advanceSyncCursor(
        currentServerSeq,
        response.server_seq,
      );
      const syncedAt = this.now();
      meta = {
        ...meta,
        device_id: deviceResult.deviceId,
        sync_cursor: currentCursor,
        last_server_seq: currentServerSeq,
        last_synced_at: syncedAt,
      };

      const metaWrite = await this.storage.writeMeta(meta);
      if (!metaWrite.ok) {
        this.setState({
          status: "error",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          pendingCount: remainingOutbox.length,
          lastError: metaWrite.error.message,
          lastErrorCode: metaWrite.code,
        });
        return {
          ok: false,
          status: "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: remainingOutbox.length,
          cursor: currentCursor,
          reason: metaWrite.error.message,
          errorCode: metaWrite.code,
        };
      }

      this.setState({
        cursor: currentCursor,
        lastServerSeq: currentServerSeq,
        lastSyncedAt: syncedAt,
        pendingCount: remainingOutbox.length,
      });

      // Guard against infinite loop if server accepted 0 events from a non-empty batch.
      if (batch.length > 0 && removedInBatch === 0) {
        const reason =
          "Sync server returned 0 accepted events for a non-empty batch";
        this.setState({
          status: "error",
          lastError: reason,
          lastErrorCode: "ZERO_ACCEPTED",
          pendingCount: remainingOutbox.length,
        });
        return {
          ok: false,
          status: "error",
          batchesSent,
          acceptedCount,
          appliedSnapshots,
          skippedStaleSnapshots,
          pendingCount: remainingOutbox.length,
          cursor: currentCursor,
          reason,
          errorCode: "ZERO_ACCEPTED",
        };
      }

      // If no more pending events remain (or this was a pull-only pass), finish.
      if (remainingOutbox.length === 0) {
        this.setState({
          status: "synced",
          cursor: currentCursor,
          lastServerSeq: currentServerSeq,
          lastSyncedAt: syncedAt,
          pendingCount: 0,
          lastError: null,
          lastErrorCode: null,
        });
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
