import type {
  KoeNetworkClient,
  KoeStorage,
  StorageQuotaError,
} from "../platform/index.ts";
import {
  countSegmentWords,
  toBreakdownFile,
  validateBreakdownFile,
  validateSeedPackManifest,
  validateWaveformBars,
  validateWaveformFile,
  validateWordTimings,
  type EnBreakdownFile,
  type EnKeywordCheck,
  type EnSeedPackManifest,
  type EnSeedSegment,
  type EnSegmentMeta,
  type EnSegmentTier,
  type EnWaveformBars,
  type EnWaveformFile,
  type EnWordTimingsFile,
  type ValidateWordTimingsOptions,
} from "./seed-schema.ts";
import { EN_SEED_SCRIPTS } from "./seed-scripts.ts";

export const EN_DEFAULT_CDN_BASE_URL = "https://koe-cdn.eruoo.dev" as const;
export const EN_PRODUCTION_MANIFEST_PATH =
  "en/packs/1.0.0/4f576ddff5086f946a5df5ca8083c0cd/manifest.json" as const;
export const EN_HOT_DATA_BUDGET_BYTES = 1_500_000 as const;
export const EN_DEFAULT_WAVEFORM_BAR_COUNT = 32 as const;
export const EN_ASSET_CACHE_SCHEMA_VERSION = 1 as const;

export const EN_SEED_STORAGE_KEYS = {
  MANIFEST: "en:seed_manifest",
  WAVEFORM_PREFIX: "en:waveform:",
  BREAKDOWN_PREFIX: "en:breakdown:",
  TIMINGS_PREFIX: "en:timings:",
} as const;

/**
 * Shared per-`KoeStorage` async mutex so concurrent EN cache/progress writes
 * cannot interleave budget estimates or overwrite newer persisted records.
 */
const storageWriteLocks = new WeakMap<KoeStorage, Promise<void>>();

/**
 * R9.1: Per-`KoeStorage` monotonic sequence tracking for remote manifest commits
 * so older out-of-order `fetchAndCacheManifest()` responses can never overwrite
 * a newer manifest already persisted to Storage.
 */
interface ManifestSyncSeqState {
  nextSeq: number;
  committedSeq: number;
}

const manifestSyncStateByStorage = new WeakMap<
  KoeStorage,
  ManifestSyncSeqState
>();

function getManifestSyncState(storage: KoeStorage): ManifestSyncSeqState {
  let state = manifestSyncStateByStorage.get(storage);
  if (!state) {
    state = { nextSeq: 0, committedSeq: 0 };
    manifestSyncStateByStorage.set(storage, state);
  }
  return state;
}

export function withEnStorageLock<T>(
  storage: KoeStorage,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = storageWriteLocks.get(storage) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  storageWriteLocks.set(storage, tail);

  return previous.then(fn).finally(() => {
    release();
    if (storageWriteLocks.get(storage) === tail) {
      storageWriteLocks.delete(storage);
    }
  });
}

export interface EnCachedAssetEnvelope<T> {
  readonly cacheSchemaVersion: 1;
  readonly assetPath: string;
  readonly manifestVersion?: string;
  readonly payload: T;
}

export interface EnAssetCacheIdentity {
  readonly expectedAssetPath: string;
  readonly expectedManifestVersion?: string;
}

export interface EnResolvedSegment {
  readonly id: string;
  readonly order: number;
  readonly tier: EnSegmentTier;
  readonly title: string;
  readonly topic: string;
  readonly durationSec: number;
  readonly sentenceCount: number;
  readonly wordCount: number;
  readonly audioUrl: string | null;
  readonly slowAudioUrl: string | null;
  readonly timingsPath: string | null;
  readonly breakdownPath: string | null;
  readonly waveformPath: string | null;
  readonly waveformBars: EnWaveformBars;
  readonly keywordCheck: EnKeywordCheck | null;
  readonly manifestVersion: string | null;
  readonly source: "manifest" | "builtin";
  readonly hasRemoteAudio: boolean;
  readonly script: EnSeedSegment | null;
  readonly meta: EnSegmentMeta | null;
}

/**
 * Q3 spoiler-free projection for Step 1 blind listening.
 * Physically omits `sentences`, `vocabNotes`, and `linkingCues` so transcript
 * or gloss text cannot accidentally leak into the Step 1 render tree.
 */
export interface EnBlindSegmentView {
  readonly id: string;
  readonly order: number;
  readonly tier: EnSegmentTier;
  readonly title: string;
  readonly topic: string;
  readonly durationSec: number;
  readonly sentenceCount: number;
  readonly waveformBars: EnWaveformBars;
  readonly keywordCheck: EnKeywordCheck | null;
  readonly audioUrl: string | null;
  readonly hasRemoteAudio: boolean;
  readonly source: "manifest" | "builtin";
}

export interface EnLoadedCatalog {
  readonly source: "manifest" | "builtin";
  readonly manifest: EnSeedPackManifest | null;
  readonly segments: readonly EnResolvedSegment[];
  readonly discardedCorruptCache: boolean;
}

export type EnCacheWriteResult =
  | { readonly ok: true; readonly bytesWritten: number }
  | {
      readonly ok: false;
      readonly reason: "budget_exceeded";
      readonly projectedBytes: number;
      readonly budgetBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason: "quota_exceeded";
      readonly code: "ERR_NSH_QUOTA_EXCEEDED";
      readonly error: StorageQuotaError;
      readonly previousPreserved: true;
    };

export type EnRemoteFetchResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly cacheWrite: EnCacheWriteResult;
      readonly commitSeq: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "unconfigured"
        | "network_error"
        | "invalid_schema"
        | "missing_asset_path"
        | "superseded";
      readonly message: string;
    };

export interface EnSeedLoaderOptions {
  readonly storage: KoeStorage;
  readonly networkClient?: KoeNetworkClient;
  readonly cdnBaseUrl?: string;
  readonly manifestPath?: string;
  readonly budgetBytes?: number;
  readonly builtinScripts?: readonly EnSeedSegment[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function estimateUtf8Bytes(text: string): number {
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

function hashFnv1a(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0 || 0x9e3779b9;
}

/**
 * Generates deterministic normalized static waveform bars in [0, 1] for offline
 * or pre-waveform segments so EN-1 and EN-2 render crisp acoustic profiles with
 * zero client FFT or audio decoding.
 */
export function generateFallbackWaveformBars(
  segmentId: string,
  barCount: number = EN_DEFAULT_WAVEFORM_BAR_COUNT,
): EnWaveformBars {
  const count = Math.max(24, Math.min(48, Math.round(barCount)));
  let state = hashFnv1a(segmentId);
  const bars: number[] = [];

  for (let i = 0; i < count; i += 1) {
    // xorshift32
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const raw = (state >>> 0) / 0xffffffff;

    // Gentle sentence-cadence envelope (tapers softly at edges, breathes in middle)
    const pos = count > 1 ? i / (count - 1) : 0.5;
    const edgeEnvelope = 0.45 + 0.55 * Math.sin(Math.PI * pos);
    const cadence = 0.78 + 0.22 * Math.sin(pos * Math.PI * 5);
    const amplitude = Math.max(
      0.16,
      Math.min(0.96, (0.24 + raw * 0.72) * edgeEnvelope * cadence),
    );
    bars.push(Number(amplitude.toFixed(4)));
  }

  return bars;
}

function buildBuiltinScriptIndex(
  scripts: readonly EnSeedSegment[],
): ReadonlyMap<string, EnSeedSegment> {
  const map = new Map<string, EnSeedSegment>();
  for (const script of scripts) {
    map.set(script.id, script);
  }
  return map;
}

function resolveSafeCdnUrl(
  relativePath: string | undefined,
  networkClient?: KoeNetworkClient,
  cdnBaseUrl: string = EN_DEFAULT_CDN_BASE_URL,
): string | null {
  if (!relativePath || relativePath.trim().length === 0) {
    return null;
  }
  const normalizedPath = relativePath.replace(/^\/+/, "");
  if (networkClient) {
    try {
      return networkClient.resolveCdnUrl(normalizedPath, cdnBaseUrl);
    } catch {
      return null;
    }
  }
  try {
    const base = cdnBaseUrl.trim().replace(/\/+$/, "");
    const parsed = new URL(`${base}/${normalizedPath}`);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "koe-cdn.eruoo.dev" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveBuiltinSegments(
  scripts: readonly EnSeedSegment[] = EN_SEED_SCRIPTS,
): readonly EnResolvedSegment[] {
  return [...scripts]
    .sort((a, b) => a.order - b.order)
    .map((script) => ({
      id: script.id,
      order: script.order,
      tier: script.tier,
      title: script.title,
      topic: script.topic,
      durationSec: script.estimatedDurationSec,
      sentenceCount: script.sentences.length,
      wordCount: countSegmentWords(script.sentences),
      audioUrl: null,
      slowAudioUrl: null,
      timingsPath: null,
      breakdownPath: null,
      waveformPath: null,
      waveformBars: generateFallbackWaveformBars(script.id),
      keywordCheck: script.keywordCheck,
      manifestVersion: null,
      source: "builtin" as const,
      hasRemoteAudio: false,
      script,
      meta: null,
    }));
}

export function resolveManifestSegments(
  manifest: EnSeedPackManifest,
  options: {
    readonly builtinScripts?: readonly EnSeedSegment[];
    readonly networkClient?: KoeNetworkClient;
    readonly cdnBaseUrl?: string;
    readonly waveformOverrides?: ReadonlyMap<string, EnWaveformBars>;
    readonly breakdownOverrides?: ReadonlyMap<string, EnBreakdownFile>;
  } = {},
): readonly EnResolvedSegment[] {
  const builtinIndex = buildBuiltinScriptIndex(
    options.builtinScripts ?? EN_SEED_SCRIPTS,
  );
  const cdnBase = options.cdnBaseUrl ?? EN_DEFAULT_CDN_BASE_URL;

  return [...manifest.segments]
    .sort((a, b) => a.order - b.order)
    .map((meta) => {
      const builtin = builtinIndex.get(meta.id) ?? null;
      const breakdown = options.breakdownOverrides?.get(meta.id) ?? null;
      const audioUrl = resolveSafeCdnUrl(
        meta.audioPath,
        options.networkClient,
        cdnBase,
      );
      const slowAudioUrl = resolveSafeCdnUrl(
        meta.slowAudioPath,
        options.networkClient,
        cdnBase,
      );
      const customBars = options.waveformOverrides?.get(meta.id);
      const validCustomBars =
        customBars !== undefined && validateWaveformBars(customBars).ok
          ? customBars
          : null;

      return {
        id: meta.id,
        order: meta.order,
        tier: meta.tier,
        title: meta.title,
        topic: meta.topic,
        durationSec: Math.round(meta.durationSec),
        sentenceCount: meta.sentenceCount,
        wordCount: meta.wordCount,
        audioUrl,
        slowAudioUrl,
        timingsPath: meta.timingsPath ?? null,
        breakdownPath: meta.breakdownPath ?? null,
        waveformPath: meta.waveformPath ?? null,
        waveformBars: validCustomBars ?? generateFallbackWaveformBars(meta.id),
        keywordCheck: breakdown?.keywordCheck ?? builtin?.keywordCheck ?? null,
        manifestVersion: manifest.version,
        source: "manifest" as const,
        hasRemoteAudio: audioUrl !== null,
        script: builtin,
        meta,
      };
    });
}

export function toBlindSegmentView(
  segment: EnResolvedSegment,
): EnBlindSegmentView {
  return {
    id: segment.id,
    order: segment.order,
    tier: segment.tier,
    title: segment.title,
    topic: segment.topic,
    durationSec: segment.durationSec,
    sentenceCount: segment.sentenceCount,
    waveformBars: segment.waveformBars,
    keywordCheck: segment.keywordCheck,
    audioUrl: segment.audioUrl,
    hasRemoteAudio: segment.hasRemoteAudio,
    source: segment.source,
  };
}

export function waveformCacheKey(segmentId: string): string {
  return `${EN_SEED_STORAGE_KEYS.WAVEFORM_PREFIX}${segmentId}`;
}

export function breakdownCacheKey(segmentId: string): string {
  return `${EN_SEED_STORAGE_KEYS.BREAKDOWN_PREFIX}${segmentId}`;
}

export function timingsCacheKey(segmentId: string): string {
  return `${EN_SEED_STORAGE_KEYS.TIMINGS_PREFIX}${segmentId}`;
}

export function createCachedAssetEnvelope<T>(
  payload: T,
  identity: {
    readonly assetPath: string;
    readonly manifestVersion?: string | null;
  },
): EnCachedAssetEnvelope<T> {
  return {
    cacheSchemaVersion: EN_ASSET_CACHE_SCHEMA_VERSION,
    assetPath: identity.assetPath,
    ...(isNonEmptyString(identity.manifestVersion)
      ? { manifestVersion: identity.manifestVersion }
      : {}),
    payload,
  };
}

function unwrapValidatedEnvelope(
  parsed: unknown,
  identity?: EnAssetCacheIdentity,
): { readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly discard: boolean } {
  if (!identity || !isNonEmptyString(identity.expectedAssetPath)) {
    return { ok: false, discard: false };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, discard: true };
  }
  if (
    parsed.cacheSchemaVersion !== EN_ASSET_CACHE_SCHEMA_VERSION ||
    !isNonEmptyString(parsed.assetPath) ||
    !Object.hasOwn(parsed, "payload")
  ) {
    // Missing assetPath/version association (e.g. unassociated legacy entry) -> miss and discard.
    return { ok: false, discard: true };
  }
  if (parsed.assetPath !== identity.expectedAssetPath) {
    return { ok: false, discard: false };
  }
  if (
    isNonEmptyString(identity.expectedManifestVersion) &&
    parsed.manifestVersion !== identity.expectedManifestVersion
  ) {
    return { ok: false, discard: false };
  }
  return { ok: true, payload: parsed.payload };
}

export class EnSeedLoader {
  private readonly storage: KoeStorage;
  private readonly networkClient?: KoeNetworkClient;
  private readonly cdnBaseUrl: string;
  private readonly manifestPath?: string;
  private readonly budgetBytes: number;
  private readonly builtinScripts: readonly EnSeedSegment[];
  private readonly builtinIndex: ReadonlyMap<string, EnSeedSegment>;

  constructor(options: EnSeedLoaderOptions) {
    this.storage = options.storage;
    this.networkClient = options.networkClient;
    this.cdnBaseUrl = options.cdnBaseUrl ?? EN_DEFAULT_CDN_BASE_URL;
    this.manifestPath = options.manifestPath;
    this.budgetBytes = options.budgetBytes ?? EN_HOT_DATA_BUDGET_BYTES;
    this.builtinScripts = options.builtinScripts ?? EN_SEED_SCRIPTS;
    this.builtinIndex = buildBuiltinScriptIndex(this.builtinScripts);
  }

  hasConfiguredManifestPath(): boolean {
    return (
      this.networkClient !== undefined && isNonEmptyString(this.manifestPath)
    );
  }

  /**
   * Serializes budget measurement and `writeJsonSafe` per `KoeStorage` instance
   * (R6) so concurrent cache writes cannot race past the strict `< 1.5 MB` cap.
   */
  private writeJsonWithBudget<T>(
    key: string,
    value: T,
  ): Promise<EnCacheWriteResult> {
    return withEnStorageLock(this.storage, async () => {
      const serialized = JSON.stringify(value);
      const incomingBytes =
        estimateUtf8Bytes(key) + estimateUtf8Bytes(serialized);

      const [usage, existingRaw] = await Promise.all([
        this.storage.estimateUsage(),
        this.storage.getRaw(key),
      ]);
      const existingBytes =
        existingRaw !== null
          ? estimateUtf8Bytes(key) + estimateUtf8Bytes(existingRaw)
          : 0;
      const projectedBytes =
        Math.max(0, usage.totalBytes - existingBytes) + incomingBytes;

      // Strict `< budgetBytes` hot-data cap (rejects `>= 1_500_000`).
      if (projectedBytes >= this.budgetBytes) {
        return {
          ok: false,
          reason: "budget_exceeded",
          projectedBytes,
          budgetBytes: this.budgetBytes,
        };
      }

      const result = await this.storage.writeJsonSafe(key, value);
      if (!result.ok) {
        return {
          ok: false,
          reason: "quota_exceeded",
          code: result.code,
          error: result.error,
          previousPreserved: true,
        };
      }

      return { ok: true, bytesWritten: result.bytesWritten };
    });
  }

  /**
   * R10: Writes a remotely fetched segment asset (`waveform` / `breakdown` /
   * `word_timings`) ONLY if the currently persisted `en:seed_manifest` inside
   * `withEnStorageLock` still strictly matches `manifestVersion` and the
   * segment's expected asset path. Prevents late v1 responses from overwriting
   * newer v2 offline caches.
   */
  private writeSegmentAssetWithManifestGuard<T>(
    key: string,
    segmentId: string,
    pathField: "waveformPath" | "breakdownPath" | "timingsPath",
    identity: {
      readonly assetPath: string;
      readonly manifestVersion: string | null;
    },
    payload: T,
  ): Promise<
    EnCacheWriteResult | { readonly ok: false; readonly reason: "stale_manifest" }
  > {
    return withEnStorageLock(this.storage, async () => {
      if (
        !isNonEmptyString(identity.manifestVersion) ||
        !isNonEmptyString(identity.assetPath)
      ) {
        return { ok: false, reason: "stale_manifest" };
      }

      const rawManifest = await this.storage.getRaw(
        EN_SEED_STORAGE_KEYS.MANIFEST,
      );
      if (rawManifest === null) {
        return { ok: false, reason: "stale_manifest" };
      }

      let parsedManifest: unknown;
      try {
        parsedManifest = JSON.parse(rawManifest);
      } catch {
        return { ok: false, reason: "stale_manifest" };
      }

      const validatedManifest = validateSeedPackManifest(parsedManifest);
      if (!validatedManifest.ok) {
        return { ok: false, reason: "stale_manifest" };
      }

      if (validatedManifest.value.version !== identity.manifestVersion) {
        return { ok: false, reason: "stale_manifest" };
      }

      const currentSeg = validatedManifest.value.segments.find(
        (s) => s.id === segmentId,
      );
      if (!currentSeg || currentSeg[pathField] !== identity.assetPath) {
        return { ok: false, reason: "stale_manifest" };
      }

      const envelope = createCachedAssetEnvelope(payload, identity);
      const serialized = JSON.stringify(envelope);
      const incomingBytes =
        estimateUtf8Bytes(key) + estimateUtf8Bytes(serialized);

      const [usage, existingRaw] = await Promise.all([
        this.storage.estimateUsage(),
        this.storage.getRaw(key),
      ]);
      const existingBytes =
        existingRaw !== null
          ? estimateUtf8Bytes(key) + estimateUtf8Bytes(existingRaw)
          : 0;
      const projectedBytes =
        Math.max(0, usage.totalBytes - existingBytes) + incomingBytes;

      if (projectedBytes >= this.budgetBytes) {
        return {
          ok: false,
          reason: "budget_exceeded",
          projectedBytes,
          budgetBytes: this.budgetBytes,
        };
      }

      const result = await this.storage.writeJsonSafe(key, envelope);
      if (!result.ok) {
        return {
          ok: false,
          reason: "quota_exceeded",
          code: result.code,
          error: result.error,
          previousPreserved: true,
        };
      }

      return { ok: true, bytesWritten: result.bytesWritten };
    });
  }

  /**
   * Compare-and-delete guard (R8): removes a corrupt cache key ONLY if the
   * stored raw string inside `withEnStorageLock` still strictly equals the
   * corrupt value observed on read, preventing concurrent `save*` writes from
   * being clobbered.
   */
  private async removeCorruptKeyIfUnchanged(
    key: string,
    observedCorruptRaw: string,
  ): Promise<boolean> {
    try {
      return await withEnStorageLock(this.storage, async () => {
        const currentRaw = await this.storage.getRaw(key);
        if (currentRaw !== observedCorruptRaw) {
          return false;
        }
        await this.storage.removeKey(key);
        return true;
      });
    } catch {
      // Best-effort cleanup; never throw during fallback.
      return false;
    }
  }

  async readCachedManifest(): Promise<{
    readonly manifest: EnSeedPackManifest | null;
    readonly discardedCorrupt: boolean;
  }> {
    const raw = await this.storage.getRaw(EN_SEED_STORAGE_KEYS.MANIFEST);
    if (raw === null) {
      return { manifest: null, discardedCorrupt: false };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.removeCorruptKeyIfUnchanged(EN_SEED_STORAGE_KEYS.MANIFEST, raw);
      return { manifest: null, discardedCorrupt: true };
    }

    const validation = validateSeedPackManifest(parsed);
    if (!validation.ok) {
      await this.removeCorruptKeyIfUnchanged(EN_SEED_STORAGE_KEYS.MANIFEST, raw);
      return { manifest: null, discardedCorrupt: true };
    }

    return { manifest: validation.value, discardedCorrupt: false };
  }

  async saveManifest(
    manifest: EnSeedPackManifest,
  ): Promise<
    EnCacheWriteResult | { readonly ok: false; readonly reason: "invalid_schema" }
  > {
    const validation = validateSeedPackManifest(manifest);
    if (!validation.ok) {
      return { ok: false, reason: "invalid_schema" };
    }
    const syncState = getManifestSyncState(this.storage);
    const requestSeq = ++syncState.nextSeq;
    const result = await this.writeJsonWithBudget(
      EN_SEED_STORAGE_KEYS.MANIFEST,
      validation.value,
    );
    if (result.ok && requestSeq > syncState.committedSeq) {
      syncState.committedSeq = requestSeq;
    }
    return result;
  }

  async saveCachedWaveform(
    waveform: EnWaveformFile,
    identity: {
      readonly assetPath: string;
      readonly manifestVersion?: string | null;
    },
  ): Promise<
    EnCacheWriteResult | { readonly ok: false; readonly reason: "invalid_schema" }
  > {
    if (!isNonEmptyString(identity.assetPath)) {
      return { ok: false, reason: "invalid_schema" };
    }
    const validation = validateWaveformFile(waveform);
    if (!validation.ok) {
      return { ok: false, reason: "invalid_schema" };
    }
    return this.writeJsonWithBudget(
      waveformCacheKey(validation.value.segmentId),
      createCachedAssetEnvelope(validation.value, identity),
    );
  }

  async saveCachedBreakdown(
    breakdown: EnBreakdownFile,
    identity: {
      readonly assetPath: string;
      readonly manifestVersion?: string | null;
    },
  ): Promise<
    EnCacheWriteResult | { readonly ok: false; readonly reason: "invalid_schema" }
  > {
    if (!isNonEmptyString(identity.assetPath)) {
      return { ok: false, reason: "invalid_schema" };
    }
    const validation = validateBreakdownFile(breakdown);
    if (!validation.ok) {
      return { ok: false, reason: "invalid_schema" };
    }
    return this.writeJsonWithBudget(
      breakdownCacheKey(validation.value.segmentId),
      createCachedAssetEnvelope(validation.value, identity),
    );
  }

  async saveCachedWordTimings(
    timings: EnWordTimingsFile,
    identity: {
      readonly assetPath: string;
      readonly manifestVersion?: string | null;
    },
    validationOptions: ValidateWordTimingsOptions = {},
  ): Promise<
    EnCacheWriteResult | { readonly ok: false; readonly reason: "invalid_schema" }
  > {
    if (!isNonEmptyString(identity.assetPath)) {
      return { ok: false, reason: "invalid_schema" };
    }
    const validation = validateWordTimings(timings, validationOptions);
    if (!validation.ok) {
      return { ok: false, reason: "invalid_schema" };
    }
    return this.writeJsonWithBudget(
      timingsCacheKey(validation.value.segmentId),
      createCachedAssetEnvelope(validation.value, identity),
    );
  }

  async readCachedWaveform(
    segmentId: string,
    identity?: EnAssetCacheIdentity,
  ): Promise<EnWaveformFile | null> {
    if (!identity || !isNonEmptyString(identity.expectedAssetPath)) {
      return null;
    }
    const key = waveformCacheKey(segmentId);
    const raw = await this.storage.getRaw(key);
    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.removeCorruptKeyIfUnchanged(key, raw);
      return null;
    }

    const unwrapped = unwrapValidatedEnvelope(parsed, identity);
    if (!unwrapped.ok) {
      if (unwrapped.discard) {
        await this.removeCorruptKeyIfUnchanged(key, raw);
      }
      return null;
    }

    const validation = validateWaveformFile(unwrapped.payload, segmentId);
    if (!validation.ok) {
      await this.removeCorruptKeyIfUnchanged(key, raw);
      return null;
    }
    return validation.value;
  }

  async readCachedBreakdown(
    segmentId: string,
    identity?: EnAssetCacheIdentity,
  ): Promise<EnBreakdownFile | null> {
    if (!identity || !isNonEmptyString(identity.expectedAssetPath)) {
      return null;
    }
    const key = breakdownCacheKey(segmentId);
    const raw = await this.storage.getRaw(key);
    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.removeCorruptKeyIfUnchanged(key, raw);
      return null;
    }

    const unwrapped = unwrapValidatedEnvelope(parsed, identity);
    if (!unwrapped.ok) {
      if (unwrapped.discard) {
        await this.removeCorruptKeyIfUnchanged(key, raw);
      }
      return null;
    }

    const validation = validateBreakdownFile(unwrapped.payload, segmentId);
    if (!validation.ok) {
      await this.removeCorruptKeyIfUnchanged(key, raw);
      return null;
    }
    return validation.value;
  }

  async readCachedWordTimings(
    segmentId: string,
    options: ValidateWordTimingsOptions & Partial<EnAssetCacheIdentity> = {},
  ): Promise<EnWordTimingsFile | null> {
    if (!isNonEmptyString(options.expectedAssetPath)) {
      return null;
    }
    const key = timingsCacheKey(segmentId);
    const raw = await this.storage.getRaw(key);
    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.removeCorruptKeyIfUnchanged(key, raw);
      return null;
    }

    const unwrapped = unwrapValidatedEnvelope(parsed, {
      expectedAssetPath: options.expectedAssetPath,
      expectedManifestVersion: options.expectedManifestVersion,
    });
    if (!unwrapped.ok) {
      if (unwrapped.discard) {
        await this.removeCorruptKeyIfUnchanged(key, raw);
      }
      return null;
    }

    const validation = validateWordTimings(unwrapped.payload, {
      expectedSegmentId: segmentId,
      expectedWordCount: options.expectedWordCount,
      expectedSentenceCount: options.expectedSentenceCount,
      sentences: options.sentences,
    });
    if (!validation.ok) {
      await this.removeCorruptKeyIfUnchanged(key, raw);
      return null;
    }
    return validation.value;
  }

  /**
   * Loads the active catalog from cached manifest if valid, merging version- and
   * path-verified cached waveforms/breakdowns, and falling back seamlessly to
   * the 36 built-in seed scripts when offline, unconfigured, or cache is corrupt.
   */
  async loadCatalog(): Promise<EnLoadedCatalog> {
    const cached = await this.readCachedManifest();
    if (cached.manifest === null) {
      return {
        source: "builtin",
        manifest: null,
        segments: resolveBuiltinSegments(this.builtinScripts),
        discardedCorruptCache: cached.discardedCorrupt,
      };
    }

    const waveformOverrides = new Map<string, EnWaveformBars>();
    const breakdownOverrides = new Map<string, EnBreakdownFile>();
    const manifestVersion = cached.manifest.version;

    for (const meta of cached.manifest.segments) {
      const [wf, bd] = await Promise.all([
        meta.waveformPath
          ? this.readCachedWaveform(meta.id, {
              expectedAssetPath: meta.waveformPath,
              expectedManifestVersion: manifestVersion,
            })
          : Promise.resolve(null),
        meta.breakdownPath
          ? this.readCachedBreakdown(meta.id, {
              expectedAssetPath: meta.breakdownPath,
              expectedManifestVersion: manifestVersion,
            })
          : Promise.resolve(null),
      ]);
      if (wf !== null) {
        waveformOverrides.set(meta.id, wf.bars);
      }
      if (bd !== null) {
        breakdownOverrides.set(meta.id, bd);
      }
    }

    return {
      source: "manifest",
      manifest: cached.manifest,
      segments: resolveManifestSegments(cached.manifest, {
        builtinScripts: this.builtinScripts,
        networkClient: this.networkClient,
        cdnBaseUrl: this.cdnBaseUrl,
        waveformOverrides,
        breakdownOverrides,
      }),
      discardedCorruptCache: false,
    };
  }

  /**
   * Fetches a remote seed-pack manifest from the allowlisted public CDN
   * (`https://koe-cdn.eruoo.dev`, zero Authorization headers), validates it
   * strictly with `validateSeedPackManifest`, and persists via `writeJsonSafe`.
   */
  async fetchAndCacheManifest(
    overrideManifestPath?: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<EnRemoteFetchResult<EnSeedPackManifest>> {
    const targetPath = (overrideManifestPath ?? this.manifestPath ?? "").trim();
    if (!this.networkClient || targetPath.length === 0) {
      return {
        ok: false,
        reason: "unconfigured",
        message: "Remote manifest path or network client is not configured",
      };
    }

    if (options?.signal?.aborted) {
      return {
        ok: false,
        reason: "network_error",
        message: "Manifest fetch aborted",
      };
    }

    let url: string;
    try {
      url = this.networkClient.resolveCdnUrl(targetPath, this.cdnBaseUrl);
    } catch (err) {
      return {
        ok: false,
        reason: "network_error",
        message: err instanceof Error ? err.message : "Invalid CDN manifest URL",
      };
    }

    const syncState = getManifestSyncState(this.storage);
    const requestSeq = ++syncState.nextSeq;

    let payload: unknown;
    try {
      payload = await this.networkClient.requestJson<unknown>({
        url,
        method: "GET",
        target: "cdn",
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      return {
        ok: false,
        reason: "network_error",
        message: err instanceof Error ? err.message : "Manifest fetch failed",
      };
    }

    if (options?.signal?.aborted) {
      return {
        ok: false,
        reason: "network_error",
        message: "Manifest fetch aborted",
      };
    }

    const validation = validateSeedPackManifest(payload);
    if (!validation.ok) {
      return {
        ok: false,
        reason: "invalid_schema",
        message: validation.errors[0]?.message ?? "Invalid seed pack manifest",
      };
    }

    // R9.1: Check sequence inside `withEnStorageLock` before persisting so an
    // older delayed CDN response can NEVER overwrite a newer committed manifest.
    const guardedWrite = await withEnStorageLock(this.storage, async () => {
      if (options?.signal?.aborted) {
        return { aborted: true as const };
      }
      if (requestSeq < syncState.committedSeq) {
        return { superseded: true as const };
      }

      const key = EN_SEED_STORAGE_KEYS.MANIFEST;
      const serialized = JSON.stringify(validation.value);
      const incomingBytes =
        estimateUtf8Bytes(key) + estimateUtf8Bytes(serialized);

      const [usage, existingRaw] = await Promise.all([
        this.storage.estimateUsage(),
        this.storage.getRaw(key),
      ]);
      if (options?.signal?.aborted) {
        return { aborted: true as const };
      }
      if (requestSeq < syncState.committedSeq) {
        return { superseded: true as const };
      }

      const existingBytes =
        existingRaw !== null
          ? estimateUtf8Bytes(key) + estimateUtf8Bytes(existingRaw)
          : 0;
      const projectedBytes =
        Math.max(0, usage.totalBytes - existingBytes) + incomingBytes;

      if (projectedBytes >= this.budgetBytes) {
        return {
          superseded: false as const,
          cacheWrite: {
            ok: false as const,
            reason: "budget_exceeded" as const,
            projectedBytes,
            budgetBytes: this.budgetBytes,
          },
        };
      }

      const writeRes = await this.storage.writeJsonSafe(key, validation.value);
      if (!writeRes.ok) {
        return {
          superseded: false as const,
          cacheWrite: {
            ok: false as const,
            reason: "quota_exceeded" as const,
            code: writeRes.code,
            error: writeRes.error,
            previousPreserved: true as const,
          },
        };
      }

      // Storage write has already committed: advance committedSeq first inside
      // the lock so an earlier delayed request can never roll back the persisted
      // manifest even if this caller was aborted while writeJsonSafe() ran (R5).
      syncState.committedSeq = Math.max(syncState.committedSeq, requestSeq);

      if (options?.signal?.aborted) {
        return { aborted: true as const };
      }

      return {
        superseded: false as const,
        cacheWrite: {
          ok: true as const,
          bytesWritten: writeRes.bytesWritten,
        },
      };
    });

    if ("aborted" in guardedWrite && guardedWrite.aborted) {
      return {
        ok: false,
        reason: "network_error",
        message: "Manifest fetch aborted",
      };
    }

    if (guardedWrite.superseded) {
      return {
        ok: false,
        reason: "superseded",
        message: "Manifest fetch superseded by a newer committed manifest",
      };
    }

    return {
      ok: true,
      value: validation.value,
      cacheWrite: guardedWrite.cacheWrite,
      commitSeq: requestSeq,
    };
  }

  /**
   * Resolves a segment's waveform bars: checks path- and version-bound local
   * cache first, optionally fetches from CDN if `fetchIfMissing` is true, and
   * always falls back to deterministic static bars.
   */
  async resolveSegmentWaveform(
    segment: EnResolvedSegment,
    options: { readonly fetchIfMissing?: boolean } = {},
  ): Promise<EnWaveformBars> {
    if (segment.waveformPath) {
      const identity: EnAssetCacheIdentity = {
        expectedAssetPath: segment.waveformPath,
        expectedManifestVersion: segment.manifestVersion ?? undefined,
      };
      const cached = await this.readCachedWaveform(segment.id, identity);
      if (cached !== null) {
        return cached.bars;
      }

      if (options.fetchIfMissing === true && this.networkClient) {
        try {
          const url = this.networkClient.resolveCdnUrl(
            segment.waveformPath,
            this.cdnBaseUrl,
          );
          const payload = await this.networkClient.requestJson<unknown>({
            url,
            method: "GET",
            target: "cdn",
          });
          const validated = validateWaveformFile(payload, segment.id);
          if (validated.ok) {
            await this.writeSegmentAssetWithManifestGuard(
              waveformCacheKey(segment.id),
              segment.id,
              "waveformPath",
              {
                assetPath: segment.waveformPath,
                manifestVersion: segment.manifestVersion,
              },
              validated.value,
            );
            return validated.value.bars;
          }
        } catch {
          // Offline or invalid remote payload -> fall back gracefully.
        }
      }
    }

    return segment.waveformBars;
  }

  /**
   * Resolves a segment's breakdown file (version-verified cache -> optional CDN
   * -> built-in script).
   */
  async resolveSegmentBreakdown(
    segment: EnResolvedSegment,
    options: { readonly fetchIfMissing?: boolean } = {},
  ): Promise<EnBreakdownFile | null> {
    if (segment.breakdownPath) {
      const identity: EnAssetCacheIdentity = {
        expectedAssetPath: segment.breakdownPath,
        expectedManifestVersion: segment.manifestVersion ?? undefined,
      };
      const cached = await this.readCachedBreakdown(segment.id, identity);
      if (cached !== null) {
        return cached;
      }

      if (options.fetchIfMissing === true && this.networkClient) {
        try {
          const url = this.networkClient.resolveCdnUrl(
            segment.breakdownPath,
            this.cdnBaseUrl,
          );
          const payload = await this.networkClient.requestJson<unknown>({
            url,
            method: "GET",
            target: "cdn",
          });
          const validated = validateBreakdownFile(payload, segment.id);
          if (validated.ok) {
            await this.writeSegmentAssetWithManifestGuard(
              breakdownCacheKey(segment.id),
              segment.id,
              "breakdownPath",
              {
                assetPath: segment.breakdownPath,
                manifestVersion: segment.manifestVersion,
              },
              validated.value,
            );
            return validated.value;
          }
        } catch {
          // Offline or invalid remote payload -> fall back gracefully.
        }
      }
    }

    const builtin = segment.script ?? this.builtinIndex.get(segment.id) ?? null;
    return builtin ? toBreakdownFile(builtin) : null;
  }

  /**
   * Resolves a segment's word timings file (version-verified cache -> optional
   * CDN), validating `.m4a` alignment and monotonicity via `validateWordTimings`.
   */
  async resolveSegmentWordTimings(
    segment: EnResolvedSegment,
    options: {
      readonly fetchIfMissing?: boolean;
      readonly sentences?: readonly string[];
    } = {},
  ): Promise<EnWordTimingsFile | null> {
    if (!segment.timingsPath) {
      return null;
    }

    const validationOpts: ValidateWordTimingsOptions = {
      expectedSegmentId: segment.id,
      expectedSentenceCount: segment.sentenceCount,
      ...(options.sentences ? { sentences: options.sentences } : {}),
    };

    const cached = await this.readCachedWordTimings(segment.id, {
      ...validationOpts,
      expectedAssetPath: segment.timingsPath,
      expectedManifestVersion: segment.manifestVersion ?? undefined,
    });
    if (cached !== null) {
      return cached;
    }

    if (options.fetchIfMissing === true && this.networkClient) {
      try {
        const url = this.networkClient.resolveCdnUrl(
          segment.timingsPath,
          this.cdnBaseUrl,
        );
        const payload = await this.networkClient.requestJson<unknown>({
          url,
          method: "GET",
          target: "cdn",
        });
        const validated = validateWordTimings(payload, validationOpts);
        if (validated.ok) {
          await this.writeSegmentAssetWithManifestGuard(
            timingsCacheKey(segment.id),
            segment.id,
            "timingsPath",
            {
              assetPath: segment.timingsPath,
              manifestVersion: segment.manifestVersion,
            },
            validated.value,
          );
          return validated.value;
        }
      } catch {
        // Offline or invalid remote payload -> return null gracefully.
      }
    }

    return null;
  }
}

export function createEnSeedLoader(options: EnSeedLoaderOptions): EnSeedLoader {
  return new EnSeedLoader(options);
}
