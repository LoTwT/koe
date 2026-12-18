import { Storage } from "nsh";
import type { Channel, EntitySnapshot, ReviewEvent } from "../core/sync-types.ts";

/**
 * Storage quota thresholds locked by Phase A probing (`docs/design-plan.md`).
 * - Hot data budget: < 1.5 MB (1,500,000 B)
 * - Warning watermark: 3.5 MiB (3,670,016 B)
 * - Hard platform cap: 5 MiB (5,242,880 B)
 */
export const STORAGE_BUDGET_BYTES = 1_500_000;
export const STORAGE_WARNING_BYTES = 3_670_016;
export const STORAGE_HARD_LIMIT_BYTES = 5_242_880;
export const CARD_BUCKET_COUNT = 256;

export const STORAGE_KEYS = {
  META: "meta",
  OUTBOX: "outbox",
  SETTINGS: "settings",
  CARDS_PREFIX: "cards:",
} as const;

export type StorageBudgetLevel =
  | "ok"
  | "budget_exceeded"
  | "warning"
  | "critical";

export interface StorageBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
  clear(): Promise<void>;
}

export interface StorageMeta {
  readonly schema_version: 1;
  readonly device_id?: string;
  readonly sync_cursor: number;
  readonly last_server_seq: number;
  readonly last_synced_at: number | null;
}

export type ThemePreference = "system" | "light" | "dark";

export interface AppSettings {
  readonly activeChannel: Channel;
  readonly themePreference: ThemePreference;
  readonly syncApiUrl: string;
  readonly syncToken: string;
  readonly whisperPauseEnabled: boolean;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  activeChannel: "ja",
  themePreference: "system",
  syncApiUrl: "https://koe-api.eruoo.dev",
  syncToken: "",
  whisperPauseEnabled: true,
};

export const DEFAULT_STORAGE_META: StorageMeta = {
  schema_version: 1,
  sync_cursor: 0,
  last_server_seq: 0,
  last_synced_at: null,
};

export interface StorageUsageBreakdown {
  readonly cardsBytes: number;
  readonly outboxBytes: number;
  readonly metaBytes: number;
  readonly settingsBytes: number;
  readonly otherBytes: number;
}

export interface StorageUsage {
  readonly totalBytes: number;
  readonly keyCount: number;
  readonly budgetBytes: number;
  readonly warningBytes: number;
  readonly hardLimitBytes: number;
  readonly level: StorageBudgetLevel;
  readonly breakdown: StorageUsageBreakdown;
}

export class StorageQuotaError extends Error {
  readonly code = "ERR_NSH_QUOTA_EXCEEDED" as const;
  readonly key: string;
  readonly attemptedBytes: number;
  override readonly cause: unknown;

  constructor(key: string, attemptedBytes: number, cause?: unknown) {
    super(
      `Storage quota exceeded while writing key "${key}" (${attemptedBytes} bytes); existing data preserved`,
    );
    this.name = "StorageQuotaError";
    this.key = key;
    this.attemptedBytes = attemptedBytes;
    this.cause = cause;
  }
}

export type StorageWriteResult =
  | {
      readonly ok: true;
      readonly bytesWritten: number;
    }
  | {
      readonly ok: false;
      readonly code: "ERR_NSH_QUOTA_EXCEEDED";
      readonly error: StorageQuotaError;
      readonly previousPreserved: true;
    };

export type SnapshotBatchWriteResult =
  | {
      readonly ok: true;
      readonly writtenEntityIds: readonly string[];
      readonly touchedBuckets: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: "ERR_NSH_QUOTA_EXCEEDED";
      readonly error: StorageQuotaError;
      readonly writtenEntityIds: readonly string[];
      readonly failedEntityIds: readonly string[];
      readonly previousPreserved: true;
    };

export interface KoeStorageOptions {
  readonly backend?: StorageBackend;
  readonly onQuotaExceeded?: (error: StorageQuotaError) => void;
}

type CardBucketMap = Record<string, EntitySnapshot>;

/**
 * Exact UTF-8 byte length of a JS string without relying on Node `Buffer`.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Deterministic FNV-1a 32-bit hash folded to a 2-hex-digit bucket (`00`..`ff`).
 */
export function hashEntityBucket(entityId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < entityId.length; i += 1) {
    hash ^= entityId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const bucket = (hash >>> 0) & 0xff;
  return bucket.toString(16).padStart(2, "0");
}

export function cardBucketKey(entityId: string): string {
  return `${STORAGE_KEYS.CARDS_PREFIX}${hashEntityBucket(entityId)}`;
}

export function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof StorageQuotaError) {
    return true;
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as { code?: unknown; name?: unknown; message?: unknown };
    if (rec.code === "ERR_NSH_QUOTA_EXCEEDED") {
      return true;
    }
    if (rec.name === "QuotaExceededError") {
      return true;
    }
    if (
      typeof rec.message === "string" &&
      rec.message.includes("ERR_NSH_QUOTA_EXCEEDED")
    ) {
      return true;
    }
  }
  if (typeof err === "string" && err.includes("ERR_NSH_QUOTA_EXCEEDED")) {
    return true;
  }
  return false;
}

export function classifyStorageBudget(totalBytes: number): StorageBudgetLevel {
  if (totalBytes >= STORAGE_HARD_LIMIT_BYTES) {
    return "critical";
  }
  if (totalBytes >= STORAGE_WARNING_BYTES) {
    return "warning";
  }
  if (totalBytes >= STORAGE_BUDGET_BYTES) {
    return "budget_exceeded";
  }
  return "ok";
}

export function formatStorageMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / 1_000_000;
  return `${mb.toFixed(2)} MB`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonSafe<T>(raw: string | null): T | null {
  if (raw === null) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export class KoeStorage {
  private readonly backend: StorageBackend;
  private readonly onQuotaExceeded?: (error: StorageQuotaError) => void;
  private lastQuotaErrorValue: StorageQuotaError | null = null;
  private metaLockTail: Promise<void> = Promise.resolve();
  private outboxLockTail: Promise<void> = Promise.resolve();

  constructor(options: KoeStorageOptions = {}) {
    this.backend = options.backend ?? Storage;
    this.onQuotaExceeded = options.onQuotaExceeded;
  }

  /**
   * Serializes read-modify-write operations on `meta` for this storage instance.
   */
  withMetaLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.metaLockTail;
    let release!: () => void;
    this.metaLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(fn).finally(() => {
      release();
    });
  }

  /**
   * Serializes read-modify-write operations on `outbox` for this storage instance.
   */
  withOutboxLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.outboxLockTail;
    let release!: () => void;
    this.outboxLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(fn).finally(() => {
      release();
    });
  }

  get lastQuotaError(): StorageQuotaError | null {
    return this.lastQuotaErrorValue;
  }

  clearLastQuotaError(): void {
    this.lastQuotaErrorValue = null;
  }

  async getRaw(key: string): Promise<string | null> {
    return this.backend.getItem(key);
  }

  async removeKey(key: string): Promise<void> {
    await this.backend.removeItem(key);
  }

  async setRawSafe(key: string, value: string): Promise<StorageWriteResult> {
    const bytesWritten = utf8ByteLength(key) + utf8ByteLength(value);
    try {
      await this.backend.setItem(key, value);
      return { ok: true, bytesWritten };
    } catch (err) {
      if (isQuotaExceededError(err)) {
        const quotaError =
          err instanceof StorageQuotaError
            ? err
            : new StorageQuotaError(key, bytesWritten, err);
        this.lastQuotaErrorValue = quotaError;
        this.onQuotaExceeded?.(quotaError);
        return {
          ok: false,
          code: "ERR_NSH_QUOTA_EXCEEDED",
          error: quotaError,
          previousPreserved: true,
        };
      }
      throw err;
    }
  }

  async readJson<T>(key: string): Promise<T | null> {
    const raw = await this.backend.getItem(key);
    return parseJsonSafe<T>(raw);
  }

  async writeJsonSafe<T>(key: string, value: T): Promise<StorageWriteResult> {
    const serialized = JSON.stringify(value);
    return this.setRawSafe(key, serialized);
  }

  async readMeta(): Promise<StorageMeta> {
    const parsed = await this.readJson<Partial<StorageMeta>>(STORAGE_KEYS.META);
    if (!isPlainRecord(parsed)) {
      return DEFAULT_STORAGE_META;
    }
    const syncCursor =
      typeof parsed.sync_cursor === "number" &&
      Number.isSafeInteger(parsed.sync_cursor) &&
      parsed.sync_cursor >= 0
        ? parsed.sync_cursor
        : 0;
    const lastServerSeq =
      typeof parsed.last_server_seq === "number" &&
      Number.isSafeInteger(parsed.last_server_seq) &&
      parsed.last_server_seq >= 0
        ? parsed.last_server_seq
        : syncCursor;
    const lastSyncedAt =
      typeof parsed.last_synced_at === "number" &&
      Number.isFinite(parsed.last_synced_at)
        ? parsed.last_synced_at
        : null;
    const deviceId =
      typeof parsed.device_id === "string" && parsed.device_id.trim().length > 0
        ? parsed.device_id
        : undefined;

    return {
      schema_version: 1,
      ...(deviceId !== undefined ? { device_id: deviceId } : {}),
      sync_cursor: syncCursor,
      last_server_seq: lastServerSeq,
      last_synced_at: lastSyncedAt,
    };
  }

  async writeMeta(meta: StorageMeta): Promise<StorageWriteResult> {
    return this.writeJsonSafe(STORAGE_KEYS.META, meta);
  }

  async readOutbox(): Promise<ReviewEvent[]> {
    const parsed = await this.readJson<unknown>(STORAGE_KEYS.OUTBOX);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed as ReviewEvent[];
  }

  async writeOutbox(events: readonly ReviewEvent[]): Promise<StorageWriteResult> {
    return this.writeJsonSafe(STORAGE_KEYS.OUTBOX, events);
  }

  async readSettings(): Promise<AppSettings> {
    const parsed = await this.readJson<Partial<AppSettings>>(
      STORAGE_KEYS.SETTINGS,
    );
    if (!isPlainRecord(parsed)) {
      return DEFAULT_APP_SETTINGS;
    }
    const activeChannel: Channel = parsed.activeChannel === "en" ? "en" : "ja";
    const themePreference: ThemePreference =
      parsed.themePreference === "light" ||
      parsed.themePreference === "dark" ||
      parsed.themePreference === "system"
        ? parsed.themePreference
        : DEFAULT_APP_SETTINGS.themePreference;
    const syncApiUrl =
      typeof parsed.syncApiUrl === "string" && parsed.syncApiUrl.trim().length > 0
        ? parsed.syncApiUrl.trim()
        : DEFAULT_APP_SETTINGS.syncApiUrl;
    const syncToken =
      typeof parsed.syncToken === "string" ? parsed.syncToken : "";
    const whisperPauseEnabled =
      typeof parsed.whisperPauseEnabled === "boolean"
        ? parsed.whisperPauseEnabled
        : DEFAULT_APP_SETTINGS.whisperPauseEnabled;

    return {
      activeChannel,
      themePreference,
      syncApiUrl,
      syncToken,
      whisperPauseEnabled,
    };
  }

  async writeSettings(settings: AppSettings): Promise<StorageWriteResult> {
    return this.writeJsonSafe(STORAGE_KEYS.SETTINGS, settings);
  }

  private async readCardBucket(bucketKey: string): Promise<CardBucketMap> {
    const parsed = await this.readJson<unknown>(bucketKey);
    if (!isPlainRecord(parsed)) {
      return {};
    }
    return { ...(parsed as CardBucketMap) };
  }

  async getSnapshot(entityId: string): Promise<EntitySnapshot | null> {
    const bucket = await this.readCardBucket(cardBucketKey(entityId));
    return Object.hasOwn(bucket, entityId) ? bucket[entityId] : null;
  }

  async putSnapshot(snapshot: EntitySnapshot): Promise<StorageWriteResult> {
    const bucketKey = cardBucketKey(snapshot.entity_id);
    const bucket = await this.readCardBucket(bucketKey);
    bucket[snapshot.entity_id] = snapshot;
    return this.writeJsonSafe(bucketKey, bucket);
  }

  async putSnapshots(
    snapshots: readonly EntitySnapshot[],
  ): Promise<SnapshotBatchWriteResult> {
    if (snapshots.length === 0) {
      return { ok: true, writtenEntityIds: [], touchedBuckets: [] };
    }

    const grouped = new Map<string, EntitySnapshot[]>();
    for (const snapshot of snapshots) {
      const key = cardBucketKey(snapshot.entity_id);
      const list = grouped.get(key);
      if (list) {
        list.push(snapshot);
      } else {
        grouped.set(key, [snapshot]);
      }
    }

    const bucketKeys = Array.from(grouped.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    // Record exact pre-batch raw values for every affected bucket before writing
    // so any mid-batch quota or backend failure can roll back prior buckets atomically.
    const prepared: Array<{
      readonly bucketKey: string;
      readonly items: readonly EntitySnapshot[];
      readonly originalRaw: string | null;
      readonly nextBucket: CardBucketMap;
    }> = [];

    for (const bucketKey of bucketKeys) {
      const items = grouped.get(bucketKey)!;
      const originalRaw = await this.backend.getItem(bucketKey);
      const parsed = parseJsonSafe<unknown>(originalRaw);
      const nextBucket: CardBucketMap = isPlainRecord(parsed)
        ? { ...(parsed as CardBucketMap) }
        : {};
      for (const item of items) {
        nextBucket[item.entity_id] = item;
      }
      prepared.push({ bucketKey, items, originalRaw, nextBucket });
    }

    const committed: Array<{
      readonly bucketKey: string;
      readonly originalRaw: string | null;
    }> = [];

    const rollbackCommitted = async (): Promise<void> => {
      let rollbackErr: unknown = null;
      // Remove newly created buckets first to reclaim quota before restoring existing buckets.
      for (let idx = committed.length - 1; idx >= 0; idx -= 1) {
        const entry = committed[idx];
        if (entry.originalRaw !== null) {
          continue;
        }
        try {
          await this.backend.removeItem(entry.bucketKey);
        } catch (err) {
          rollbackErr ??= err;
        }
      }
      for (let idx = committed.length - 1; idx >= 0; idx -= 1) {
        const entry = committed[idx];
        if (entry.originalRaw === null) {
          continue;
        }
        try {
          await this.backend.setItem(entry.bucketKey, entry.originalRaw);
        } catch (err) {
          rollbackErr ??= err;
        }
      }
      if (rollbackErr !== null) {
        throw rollbackErr;
      }
    };

    const writtenEntityIds: string[] = [];
    const touchedBuckets: string[] = [];

    for (const entry of prepared) {
      let result: StorageWriteResult;
      try {
        result = await this.writeJsonSafe(entry.bucketKey, entry.nextBucket);
      } catch (err) {
        await rollbackCommitted();
        throw err;
      }
      if (!result.ok) {
        await rollbackCommitted();
        const failedEntityIds: string[] = [];
        for (const itemEntry of prepared) {
          for (const item of itemEntry.items) {
            failedEntityIds.push(item.entity_id);
          }
        }
        return {
          ok: false,
          code: "ERR_NSH_QUOTA_EXCEEDED",
          error: result.error,
          writtenEntityIds: [],
          failedEntityIds,
          previousPreserved: true,
        };
      }
      committed.push({
        bucketKey: entry.bucketKey,
        originalRaw: entry.originalRaw,
      });
      touchedBuckets.push(entry.bucketKey);
      for (const item of entry.items) {
        writtenEntityIds.push(item.entity_id);
      }
    }

    return { ok: true, writtenEntityIds, touchedBuckets };
  }

  async deleteSnapshot(entityId: string): Promise<StorageWriteResult> {
    const bucketKey = cardBucketKey(entityId);
    const bucket = await this.readCardBucket(bucketKey);
    if (!Object.hasOwn(bucket, entityId)) {
      return { ok: true, bytesWritten: 0 };
    }
    delete bucket[entityId];
    if (Object.keys(bucket).length === 0) {
      await this.backend.removeItem(bucketKey);
      return { ok: true, bytesWritten: 0 };
    }
    return this.writeJsonSafe(bucketKey, bucket);
  }

  async getAllSnapshots(): Promise<EntitySnapshot[]> {
    const allKeys = await this.backend.keys();
    const cardKeys = allKeys
      .filter((key) => key.startsWith(STORAGE_KEYS.CARDS_PREFIX))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const snapshots: EntitySnapshot[] = [];
    for (const key of cardKeys) {
      const bucket = await this.readCardBucket(key);
      for (const entityId of Object.keys(bucket)) {
        snapshots.push(bucket[entityId]);
      }
    }

    snapshots.sort((a, b) =>
      a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0,
    );
    return snapshots;
  }

  async getSnapshotsByChannel(channel: Channel): Promise<EntitySnapshot[]> {
    const all = await this.getAllSnapshots();
    return all.filter((item) => item.channel === channel);
  }

  async estimateUsage(): Promise<StorageUsage> {
    const keys = await this.backend.keys();
    let cardsBytes = 0;
    let outboxBytes = 0;
    let metaBytes = 0;
    let settingsBytes = 0;
    let otherBytes = 0;

    for (const key of keys) {
      const raw = await this.backend.getItem(key);
      if (raw === null) {
        continue;
      }
      const entryBytes = utf8ByteLength(key) + utf8ByteLength(raw);
      if (key.startsWith(STORAGE_KEYS.CARDS_PREFIX)) {
        cardsBytes += entryBytes;
      } else if (key === STORAGE_KEYS.OUTBOX) {
        outboxBytes += entryBytes;
      } else if (key === STORAGE_KEYS.META) {
        metaBytes += entryBytes;
      } else if (key === STORAGE_KEYS.SETTINGS) {
        settingsBytes += entryBytes;
      } else {
        otherBytes += entryBytes;
      }
    }

    const totalBytes =
      cardsBytes + outboxBytes + metaBytes + settingsBytes + otherBytes;

    return {
      totalBytes,
      keyCount: keys.length,
      budgetBytes: STORAGE_BUDGET_BYTES,
      warningBytes: STORAGE_WARNING_BYTES,
      hardLimitBytes: STORAGE_HARD_LIMIT_BYTES,
      level: classifyStorageBudget(totalBytes),
      breakdown: {
        cardsBytes,
        outboxBytes,
        metaBytes,
        settingsBytes,
        otherBytes,
      },
    };
  }
}

export function createKoeStorage(options: KoeStorageOptions = {}): KoeStorage {
  return new KoeStorage(options);
}
