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
export const EN_HOT_DATA_BUDGET_BYTES = 1_500_000 as const;
export const EN_DEFAULT_WAVEFORM_BAR_COUNT = 32 as const;

export const EN_SEED_STORAGE_KEYS = {
  MANIFEST: "en:seed_manifest",
  WAVEFORM_PREFIX: "en:waveform:",
  BREAKDOWN_PREFIX: "en:breakdown:",
  TIMINGS_PREFIX: "en:timings:",
} as const;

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
    }
  | {
      readonly ok: false;
      readonly reason:
        | "unconfigured"
        | "network_error"
        | "invalid_schema"
        | "missing_asset_path";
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

  private async writeJsonWithBudget<T>(
    key: string,
    value: T,
  ): Promise<EnCacheWriteResult> {
    const serialized = JSON.stringify(value);
    const incomingBytes = estimateUtf8Bytes(key) + estimateUtf8Bytes(serialized);

    const [usage, existingRaw] = await Promise.all([
      this.storage.estimateUsage(),
      this.storage.getRaw(key),
    ]);
    const existingBytes =
      existingRaw !== null
        ? estimateUtf8Bytes(key) + estimateUtf8Bytes(existingRaw)
        : 0;
    const projectedBytes = Math.max(0, usage.totalBytes - existingBytes) + incomingBytes;

    if (projectedBytes > this.budgetBytes) {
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
  }

  private async discardCorruptKey(key: string): Promise<void> {
    try {
      await this.storage.removeKey(key);
    } catch {
      // Best-effort cleanup; never throw during fallback.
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
      await this.discardCorruptKey(EN_SEED_STORAGE_KEYS.MANIFEST);
      return { manifest: null, discardedCorrupt: true };
    }

    const validation = validateSeedPackManifest(parsed);
    if (!validation.ok) {
      await this.discardCorruptKey(EN_SEED_STORAGE_KEYS.MANIFEST);
      return { manifest: null, discardedCorrupt: true };
    }

    return { manifest: validation.value, discardedCorrupt: false };
  }

  async saveManifest(
    manifest: EnSeedPackManifest,
  ): Promise<EnCacheWriteResult | { readonly ok: false; readonly reason: "invalid_schema" }> {
    const validation = validateSeedPackManifest(manifest);
    if (!validation.ok) {
      return { ok: false, reason: "invalid_schema" };
    }
    return this.writeJsonWithBudget(
      EN_SEED_STORAGE_KEYS.MANIFEST,
      validation.value,
    );
  }

  async readCachedWaveform(segmentId: string): Promise<EnWaveformFile | null> {
    const key = waveformCacheKey(segmentId);
    const raw = await this.storage.getRaw(key);
    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.discardCorruptKey(key);
      return null;
    }

    const validation = validateWaveformFile(parsed, segmentId);
    if (!validation.ok) {
      await this.discardCorruptKey(key);
      return null;
    }
    return validation.value;
  }

  async readCachedBreakdown(
    segmentId: string,
  ): Promise<EnBreakdownFile | null> {
    const key = breakdownCacheKey(segmentId);
    const raw = await this.storage.getRaw(key);
    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.discardCorruptKey(key);
      return null;
    }

    const validation = validateBreakdownFile(parsed, segmentId);
    if (!validation.ok) {
      await this.discardCorruptKey(key);
      return null;
    }
    return validation.value;
  }

  async readCachedWordTimings(
    segmentId: string,
    options: ValidateWordTimingsOptions = {},
  ): Promise<EnWordTimingsFile | null> {
    const key = timingsCacheKey(segmentId);
    const raw = await this.storage.getRaw(key);
    if (raw === null) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.discardCorruptKey(key);
      return null;
    }

    const validation = validateWordTimings(parsed, {
      ...options,
      expectedSegmentId: segmentId,
    });
    if (!validation.ok) {
      await this.discardCorruptKey(key);
      return null;
    }
    return validation.value;
  }

  /**
   * Loads the active catalog from cached manifest if valid, merging cached
   * waveforms/breakdowns, and falling back seamlessly to the 36 built-in seed
   * scripts when offline, unconfigured, or cache is corrupt.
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

    for (const meta of cached.manifest.segments) {
      const [wf, bd] = await Promise.all([
        this.readCachedWaveform(meta.id),
        this.readCachedBreakdown(meta.id),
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
  ): Promise<EnRemoteFetchResult<EnSeedPackManifest>> {
    const targetPath = (overrideManifestPath ?? this.manifestPath ?? "").trim();
    if (!this.networkClient || targetPath.length === 0) {
      return {
        ok: false,
        reason: "unconfigured",
        message: "Remote manifest path or network client is not configured",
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

    let payload: unknown;
    try {
      payload = await this.networkClient.requestJson<unknown>({
        url,
        method: "GET",
        target: "cdn",
      });
    } catch (err) {
      return {
        ok: false,
        reason: "network_error",
        message: err instanceof Error ? err.message : "Manifest fetch failed",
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

    const cacheWrite = await this.writeJsonWithBudget(
      EN_SEED_STORAGE_KEYS.MANIFEST,
      validation.value,
    );
    return {
      ok: true,
      value: validation.value,
      cacheWrite,
    };
  }

  /**
   * Resolves a segment's waveform bars: checks validated local cache first,
   * optionally fetches from CDN if `fetchIfMissing` is true, and always falls
   * back to deterministic static bars.
   */
  async resolveSegmentWaveform(
    segment: EnResolvedSegment,
    options: { readonly fetchIfMissing?: boolean } = {},
  ): Promise<EnWaveformBars> {
    const cached = await this.readCachedWaveform(segment.id);
    if (cached !== null) {
      return cached.bars;
    }

    if (
      options.fetchIfMissing === true &&
      this.networkClient &&
      segment.waveformPath
    ) {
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
          await this.writeJsonWithBudget(
            waveformCacheKey(segment.id),
            validated.value,
          );
          return validated.value.bars;
        }
      } catch {
        // Offline or invalid remote payload -> fall back gracefully.
      }
    }

    return segment.waveformBars;
  }

  /**
   * Resolves a segment's breakdown file (cache -> optional CDN -> built-in script).
   * Intended for Step 2 (PR-8) and keywordCheck enrichment; never called to spoil Step 1.
   */
  async resolveSegmentBreakdown(
    segment: EnResolvedSegment,
    options: { readonly fetchIfMissing?: boolean } = {},
  ): Promise<EnBreakdownFile | null> {
    const cached = await this.readCachedBreakdown(segment.id);
    if (cached !== null) {
      return cached;
    }

    if (
      options.fetchIfMissing === true &&
      this.networkClient &&
      segment.breakdownPath
    ) {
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
          await this.writeJsonWithBudget(
            breakdownCacheKey(segment.id),
            validated.value,
          );
          return validated.value;
        }
      } catch {
        // Offline or invalid remote payload -> fall back gracefully.
      }
    }

    const builtin = segment.script ?? this.builtinIndex.get(segment.id) ?? null;
    return builtin ? toBreakdownFile(builtin) : null;
  }

  /**
   * Resolves a segment's word timings file (cache -> optional CDN), validating
   * `.m4a` alignment and monotonicity via `validateWordTimings`.
   */
  async resolveSegmentWordTimings(
    segment: EnResolvedSegment,
    options: {
      readonly fetchIfMissing?: boolean;
      readonly sentences?: readonly string[];
    } = {},
  ): Promise<EnWordTimingsFile | null> {
    const validationOpts: ValidateWordTimingsOptions = {
      expectedSegmentId: segment.id,
      expectedSentenceCount: segment.sentenceCount,
      ...(options.sentences ? { sentences: options.sentences } : {}),
    };

    const cached = await this.readCachedWordTimings(segment.id, validationOpts);
    if (cached !== null) {
      return cached;
    }

    if (
      options.fetchIfMissing === true &&
      this.networkClient &&
      segment.timingsPath
    ) {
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
          await this.writeJsonWithBudget(
            timingsCacheKey(segment.id),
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
