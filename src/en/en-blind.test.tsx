import type {
  AudioBuffering,
  AudioErrorInfo,
  AudioLoad,
  AudioPlayerOptions,
  AudioPlayerState,
  AudioProgress,
} from "nsh";
import { expect, open, test } from "nsh/test";
import type { EnVocabSnapshot, JaKanaSnapshot } from "../core/sync-types.ts";
import {
  cardBucketKey,
  createKoeStorage,
  createNetworkClient,
  createVoicePlayer,
  utf8ByteLength,
  type AudioPlayerLike,
  type StorageBackend,
} from "../platform/index.ts";
import { createSyncClient } from "../sync/index.ts";
import {
  breakdownCacheKey,
  createCachedAssetEnvelope,
  createEnSeedLoader,
  createEnStore,
  EN_BLIND_PROGRESS_STORAGE_KEY,
  EN_HOT_DATA_BUDGET_BYTES,
  EN_PRODUCTION_MANIFEST_PATH,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  EN_SEED_STORAGE_KEYS,
  generateFallbackWaveformBars,
  timingsCacheKey,
  toBreakdownFile,
  tokenizeWords,
  validateWaveformBars,
  waveformCacheKey,
  withEnStorageLock,
  type EnBreakdownFile,
  type EnSeedPackManifest,
  type EnSegmentMeta,
  type EnWordTimingsFile,
} from "./index.ts";

const FORBIDDEN_ANXIETY_TERMS = [
  "打卡",
  "连胜",
  "连续天数",
  "火焰",
  "欠账",
  "逾期",
  "红点",
];

const FORBIDDEN_JA_TERMS = ["平假名", "假名", "日语频道", "JA Lavender", "あ"];

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MemoryStorageBackend extends StorageBackend {
  readonly data: Map<string, string>;
  failQuotaOnKeys: Set<string>;
  getCountByKey: Map<string, number>;
  beforeGet?: (key: string) => Promise<void> | void;
  beforeSet?: (key: string, value: string) => Promise<void> | void;
}

function createMemoryBackend(
  initial: Record<string, string> = {},
): MemoryStorageBackend {
  const data = new Map<string, string>(Object.entries(initial));
  const failQuotaOnKeys = new Set<string>();
  const getCountByKey = new Map<string, number>();
  const backend: MemoryStorageBackend = {
    data,
    failQuotaOnKeys,
    getCountByKey,
    async getItem(key: string): Promise<string | null> {
      getCountByKey.set(key, (getCountByKey.get(key) ?? 0) + 1);
      if (backend.beforeGet) {
        await backend.beforeGet(key);
      }
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (backend.beforeSet) {
        await backend.beforeSet(key, value);
      }
      if (failQuotaOnKeys.has(key) || failQuotaOnKeys.has("*")) {
        const err = new Error("ERR_NSH_QUOTA_EXCEEDED: simulated quota limit");
        (err as Error & { code: string }).code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      data.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      data.delete(key);
    },
    async keys(): Promise<string[]> {
      return Array.from(data.keys());
    },
    async clear(): Promise<void> {
      data.clear();
    },
  };
  return backend;
}

function buildValidManifest(
  count = 2,
  options: {
    readonly version?: string;
    readonly hashPrefix?: string;
  } = {},
): EnSeedPackManifest {
  const version = options.version ?? EN_SEED_PACK_SCHEMA_VERSION;
  const hashPrefix = options.hashPrefix ?? "hash";
  const subset = EN_SEED_SCRIPTS.slice(0, count);
  const segments: EnSegmentMeta[] = subset.map((seg, idx) => ({
    id: seg.id,
    order: idx + 1,
    tier: seg.tier,
    title: seg.title,
    topic: seg.topic,
    durationSec: seg.estimatedDurationSec,
    sentenceCount: seg.sentences.length,
    wordCount: seg.sentences.reduce(
      (sum, s) => sum + tokenizeWords(s).length,
      0,
    ),
    audioPath: `en/${hashPrefix}0${idx + 1}/audio.m4a`,
    timingsPath: `en/${hashPrefix}0${idx + 1}/word_timings.json`,
    breakdownPath: `en/${hashPrefix}0${idx + 1}/breakdown.json`,
    waveformPath: `en/${hashPrefix}0${idx + 1}/waveform.json`,
  }));
  return {
    version,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: segments.length,
    segments,
    hashAlgorithm: "hmac-sha256",
  };
}

function buildRemoteNewSegmentManifest(id = "en-99-edge-streaming"): EnSeedPackManifest {
  return {
    version: "1.0.0",
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: 1,
    segments: [
      {
        id,
        order: 1,
        tier: 2,
        title: "Streaming Tokens Across Edge Workers",
        topic: "Edge Streaming",
        durationSec: 26,
        sentenceCount: 3,
        wordCount: 58,
        audioPath: "en/newseg01/audio.m4a",
        breakdownPath: "en/newseg01/breakdown.json",
        waveformPath: "en/newseg01/waveform.json",
        timingsPath: "en/newseg01/word_timings.json",
      },
    ],
    hashAlgorithm: "hmac-sha256",
  };
}

function buildRemoteNewSegmentBreakdown(
  id = "en-99-edge-streaming",
): EnBreakdownFile {
  return {
    segmentId: id,
    sentences: [
      "Streaming responses from edge workers lowers perceived latency because clients render the first chunk while the backend still computes.",
      "If a proxy buffers the entire payload before forwarding bytes, users stare at a blank screen and assume the request stalled.",
      "Configuring explicit flush boundaries keeps interactive streams crisp even when upstream models slow down.",
    ],
    vocabNotes: [
      {
        word: "perceived",
        ipa: "/pərˈsiːvd/",
        pos: "adj.",
        meaningZh: "主观感知到的",
        contextChunk: "lowers perceived latency",
      },
      {
        word: "buffers",
        ipa: "/ˈbʌf.ərz/",
        pos: "v.",
        meaningZh: "缓存攒批",
        contextChunk: "proxy buffers the entire payload",
      },
    ],
    linkingCues: [
      {
        phrase: "the entire payload",
        pronunciationHint: "/ðiː‿ɪnˈtaɪər ˈpeɪ.loʊd/",
        noteZh: "元音前 the 读 /ðiː/ 并自然滑入。",
        category: "consonant-vowel",
      },
    ],
    keywordCheck: {
      questionZh: "如果代理层攒满整个响应才转发，会造成什么体验问题？",
      options: [
        "用户看到长时间白屏并以为请求卡死",
        "模型会自动停止生成后续片段",
        "客户端会丢失所有 HTTPS 证书",
      ],
      correctIndex: 0,
    },
  };
}

interface MockAudioPlayerRecord {
  readonly src: string;
  readonly options?: AudioPlayerOptions | null;
  readonly seekHistory: number[];
  readonly rateHistory: number[];
  playCalls: number;
  pauseCalls: number;
  disposed: boolean;
  emitProgress(currentTime: number, duration?: number): void;
  emitEnd(): void;
  emitError(message: string): void;
  readonly player: AudioPlayerLike;
}

function createMockAudioFactory(options: {
  readonly rejectPlay?: boolean;
  readonly onPlayAttempt?: (
    callIndex: number,
    src: string,
  ) => Promise<void> | void;
} = {}) {
  const records: MockAudioPlayerRecord[] = [];
  let totalPlayAttempts = 0;
  const factory = (
    src: string,
    playerOptions?: AudioPlayerOptions | null,
  ): AudioPlayerLike => {
    const loadListeners = new Set<(e: AudioLoad) => void>();
    const progressListeners = new Set<(e: AudioProgress) => void>();
    const bufferListeners = new Set<(e: AudioBuffering) => void>();
    const endListeners = new Set<() => void>();
    const errorListeners = new Set<(e: AudioErrorInfo) => void>();

    let currentTime = 0;
    let duration = 27;
    let rate = playerOptions?.rate ?? 1.0;
    let volume = playerOptions?.volume ?? 1.0;
    let loop = playerOptions?.loop ?? false;
    let state: AudioPlayerState = "idle";

    const seekHistory: number[] = [];
    const rateHistory: number[] = [rate];

    const on = ((
      event: "load" | "progress" | "buffer" | "end" | "error",
      listener: unknown,
    ): (() => void) => {
      if (event === "load") {
        const fn = listener as (e: AudioLoad) => void;
        loadListeners.add(fn);
        return () => {
          loadListeners.delete(fn);
        };
      }
      if (event === "progress") {
        const fn = listener as (e: AudioProgress) => void;
        progressListeners.add(fn);
        return () => {
          progressListeners.delete(fn);
        };
      }
      if (event === "buffer") {
        const fn = listener as (e: AudioBuffering) => void;
        bufferListeners.add(fn);
        return () => {
          bufferListeners.delete(fn);
        };
      }
      if (event === "end") {
        const fn = listener as () => void;
        endListeners.add(fn);
        return () => {
          endListeners.delete(fn);
        };
      }
      const fn = listener as (e: AudioErrorInfo) => void;
      errorListeners.add(fn);
      return () => {
        errorListeners.delete(fn);
      };
    }) as AudioPlayerLike["on"];

    const player: AudioPlayerLike = {
      on,
      async play() {
        record.playCalls += 1;
        const attempt = ++totalPlayAttempts;
        if (options.onPlayAttempt) {
          await options.onPlayAttempt(attempt, src);
        }
        if (options.rejectPlay) {
          throw new Error("Simulated offline audio playback error");
        }
        state = "playing";
      },
      preload() {},
      pause() {
        record.pauseCalls += 1;
        state = "paused";
      },
      seek(seconds: number) {
        seekHistory.push(seconds);
        currentTime = seconds;
      },
      get volume() {
        return volume;
      },
      set volume(v: number) {
        volume = v;
      },
      get rate() {
        return rate;
      },
      set rate(r: number) {
        rate = r;
        rateHistory.push(r);
      },
      get loop() {
        return loop;
      },
      set loop(l: boolean) {
        loop = l;
      },
      get currentTime() {
        return currentTime;
      },
      get duration() {
        return duration;
      },
      get state() {
        return state;
      },
      dispose() {
        record.disposed = true;
      },
    };

    const record: MockAudioPlayerRecord = {
      src,
      options: playerOptions,
      seekHistory,
      rateHistory,
      playCalls: 0,
      pauseCalls: 0,
      disposed: false,
      emitProgress(t: number, d = duration) {
        currentTime = t;
        duration = d;
        for (const fn of progressListeners) {
          fn({ currentTime: t, duration: d });
        }
      },
      emitEnd() {
        state = "ended";
        for (const fn of endListeners) {
          fn();
        }
      },
      emitError(message: string) {
        for (const fn of errorListeners) {
          fn({ code: "network", message });
        }
      },
      player,
    };

    records.push(record);
    return player;
  };

  return { factory, records };
}

function makeEnVocabSnapshot(
  word: string,
  archived = false,
  lastSeq = 1,
): EnVocabSnapshot {
  return {
    entity_id: `en:vocab:${word}`,
    entity_type: "en_vocab",
    channel: "en",
    last_seq: lastSeq,
    updated_at: 1_766_000_000_000,
    state: {
      word,
      lemma: word,
      clip_id: EN_SEED_SCRIPTS[0].id,
      gloss: "测试词义",
      context: "test context",
      collected_at: 1_766_000_000_000,
      archived,
      card: {
        due: "2026-12-19T00:00:00.000Z",
        stability: 1,
        difficulty: 5,
        elapsed_days: 0,
        scheduled_days: 1,
        learning_steps: 0,
        reps: 1,
        lapses: 0,
        state: 1,
        last_review: "2026-12-18T00:00:00.000Z",
      },
      last_rating: "good",
      last_reviewed_at: 1_766_000_000_000,
    },
  };
}

function makeJaKanaSnapshot(): JaKanaSnapshot {
  return {
    entity_id: "ja:kana:a",
    entity_type: "ja_kana",
    channel: "ja",
    last_seq: 2,
    updated_at: 1_766_000_000_000,
    state: {
      box: 2,
      status: "lit",
      seen_count: 2,
      correct_count: 2,
      wrong_count: 0,
      streak: 2,
      last_reviewed_at: 1_766_000_000_000,
      next_due_at: 1_766_086_400_000,
    },
  };
}

function makeValidWordTimings(segIndex = 0): EnWordTimingsFile {
  const seg = EN_SEED_SCRIPTS[segIndex];
  const words: Array<{
    index: number;
    word: string;
    startMs: number;
    endMs: number;
    sentenceIndex: number;
  }> = [];
  let idx = 0;
  for (let s = 0; s < seg.sentences.length; s += 1) {
    for (const tok of tokenizeWords(seg.sentences[s])) {
      words.push({
        index: idx,
        word: tok,
        startMs: idx * 200,
        endMs: idx * 200 + 180,
        sentenceIndex: s,
      });
      idx += 1;
    }
  }
  return {
    segmentId: seg.id,
    alignedOnFormat: "m4a",
    audioDurationMs: idx * 200 + 500,
    words,
  };
}

test("seed-loader: validates cached manifest & version-bound assets, discards corrupt cache to 36 built-in scripts, and enforces quota & zero-auth CDN", async () => {
  // 1. Valid cached manifest + version- & assetPath-bound waveform cache
  const validManifest = buildValidManifest(2);
  const seg0 = EN_SEED_SCRIPTS[0];
  const customBars = Array.from({ length: 28 }, (_, i) =>
    Number((0.2 + (i % 7) * 0.1).toFixed(2)),
  );
  expect(validateWaveformBars(customBars).ok).toBe(true);

  const backend1 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(validManifest),
    [waveformCacheKey(seg0.id)]: JSON.stringify(
      createCachedAssetEnvelope(
        {
          segmentId: seg0.id,
          barCount: 28,
          bars: customBars,
          audioDurationMs: 27000,
        },
        {
          assetPath: validManifest.segments[0].waveformPath!,
          manifestVersion: validManifest.version,
        },
      ),
    ),
  });
  const storage1 = createKoeStorage({ backend: backend1 });
  const loader1 = createEnSeedLoader({ storage: storage1 });

  const catalog1 = await loader1.loadCatalog();
  expect(catalog1.source).toBe("manifest");
  expect(catalog1.discardedCorruptCache).toBe(false);
  expect(catalog1.segments.length).toBe(2);
  expect(catalog1.segments[0].audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/hash01/audio.m4a",
  );
  expect(catalog1.segments[0].waveformBars).toEqual(customBars);
  // Segment 2 has no cached waveform -> falls back to deterministic static bars
  expect(catalog1.segments[1].waveformBars).toEqual(
    generateFallbackWaveformBars(EN_SEED_SCRIPTS[1].id),
  );

  // 2. Corrupt cached manifest -> gracefully discarded & falls back to all 36 built-in scripts
  const backend2 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify({
      version: "1.0.0",
      generatedAt: "2026-12-18T00:00:00.000Z",
      totalSegments: 1,
      segments: [
        {
          id: "BAD ID",
          order: 1,
          tier: 9,
          audioPath: "../evil.wav",
        },
      ],
    }),
  });
  const storage2 = createKoeStorage({ backend: backend2 });
  const loader2 = createEnSeedLoader({ storage: storage2 });

  const catalog2 = await loader2.loadCatalog();
  expect(catalog2.source).toBe("builtin");
  expect(catalog2.discardedCorruptCache).toBe(true);
  expect(catalog2.segments.length).toBe(36);
  expect(catalog2.segments[0].hasRemoteAudio).toBe(false);
  expect(backend2.data.has(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(false);

  // 3. Remote CDN fetch: enforces koe-cdn.eruoo.dev, zero Authorization header, caches via writeJsonSafe
  const capturedRequests: Array<{ url: string; headers: Record<string, string> }> =
    [];
  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input, init) => {
      capturedRequests.push({
        url: input,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(JSON.stringify(validManifest), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backend3 = createMemoryBackend();
  const storage3 = createKoeStorage({ backend: backend3 });
  const loader3 = createEnSeedLoader({
    storage: storage3,
    networkClient,
    manifestPath: "en/packs/1.0.0/abcdef0123456789/manifest.json",
  });

  const fetched = await loader3.fetchAndCacheManifest();
  expect(fetched.ok).toBe(true);
  expect(capturedRequests).toHaveLength(1);
  expect(capturedRequests[0].url).toBe(
    "https://koe-cdn.eruoo.dev/en/packs/1.0.0/abcdef0123456789/manifest.json",
  );
  const headerKeys = Object.keys(capturedRequests[0].headers).map((k) =>
    k.toLowerCase(),
  );
  expect(headerKeys.includes("authorization")).toBe(false);
  expect(backend3.data.has(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(true);

  // Corrupt cached breakdown & word timings are rejected and discarded
  backend3.data.set(
    breakdownCacheKey(seg0.id),
    JSON.stringify(
      createCachedAssetEnvelope(
        { segmentId: seg0.id, sentences: ["too short"] },
        {
          assetPath: validManifest.segments[0].breakdownPath!,
          manifestVersion: validManifest.version,
        },
      ),
    ),
  );
  expect(
    await loader3.readCachedBreakdown(seg0.id, {
      expectedAssetPath: validManifest.segments[0].breakdownPath!,
      expectedManifestVersion: validManifest.version,
    }),
  ).toBeNull();
  expect(backend3.data.has(breakdownCacheKey(seg0.id))).toBe(false);

  backend3.data.set(
    timingsCacheKey(seg0.id),
    JSON.stringify(
      createCachedAssetEnvelope(
        {
          segmentId: seg0.id,
          alignedOnFormat: "wav",
          audioDurationMs: 1000,
          words: [],
        },
        {
          assetPath: validManifest.segments[0].timingsPath!,
          manifestVersion: validManifest.version,
        },
      ),
    ),
  );
  expect(
    await loader3.readCachedWordTimings(seg0.id, {
      expectedAssetPath: validManifest.segments[0].timingsPath!,
      expectedManifestVersion: validManifest.version,
    }),
  ).toBeNull();
  expect(backend3.data.has(timingsCacheKey(seg0.id))).toBe(false);

  // Valid breakdown resolves cleanly from built-in fallback
  const fallbackBreakdown = await loader3.resolveSegmentBreakdown(
    catalog2.segments[0],
  );
  expect(fallbackBreakdown).toEqual(toBreakdownFile(seg0));

  // 4. ERR_NSH_QUOTA_EXCEEDED protection preserves existing cached data without throwing
  const existingManifestRaw = JSON.stringify(buildValidManifest(1));
  const backend4 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: existingManifestRaw,
  });
  backend4.failQuotaOnKeys.add(EN_SEED_STORAGE_KEYS.MANIFEST);
  const storage4 = createKoeStorage({ backend: backend4 });
  const loader4 = createEnSeedLoader({ storage: storage4 });

  const quotaResult = await loader4.saveManifest(validManifest);
  expect(quotaResult.ok).toBe(false);
  if (!quotaResult.ok && quotaResult.reason === "quota_exceeded") {
    expect(quotaResult.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
    expect(quotaResult.previousPreserved).toBe(true);
  }
  expect(backend4.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(
    existingManifestRaw,
  );
});

test("Regression R6: strict < 1.5 MB budget rejects exact boundary and serializes concurrent cache writes", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const seg1 = EN_SEED_SCRIPTS[1];
  const bars = Array.from({ length: 24 }, () => 0.5);

  const wf0 = {
    segmentId: seg0.id,
    barCount: 24,
    bars,
    audioDurationMs: 27000,
  };
  const wf1 = {
    segmentId: seg1.id,
    barCount: 24,
    bars,
    audioDurationMs: 28000,
  };

  const env0 = createCachedAssetEnvelope(wf0, {
    assetPath: "en/h1/waveform.json",
    manifestVersion: "1.0.0",
  });
  const key0 = waveformCacheKey(seg0.id);
  const entry0Bytes =
    utf8ByteLength(key0) + utf8ByteLength(JSON.stringify(env0));

  // Part A: Exact 1_500_000 bytes MUST be rejected (strict `< 1_500_000`)
  const fillerKey = "cards:00";
  const exactFillerLen =
    EN_HOT_DATA_BUDGET_BYTES - entry0Bytes - utf8ByteLength(fillerKey);
  const backendExact = createMemoryBackend({
    [fillerKey]: "x".repeat(exactFillerLen),
  });
  const storageExact = createKoeStorage({ backend: backendExact });
  const loaderExact = createEnSeedLoader({ storage: storageExact });

  const exactResult = await loaderExact.saveCachedWaveform(wf0, {
    assetPath: "en/h1/waveform.json",
    manifestVersion: "1.0.0",
  });
  expect(exactResult.ok).toBe(false);
  if (!exactResult.ok) {
    expect(exactResult.reason).toBe("budget_exceeded");
  }
  expect(backendExact.data.has(key0)).toBe(false);

  // Part B: Two concurrent waveform writes where 1 fits (< 1.5MB) but 2 together exceed 1.5MB
  const roomForOneOnly =
    EN_HOT_DATA_BUDGET_BYTES -
    Math.floor(entry0Bytes * 1.5) -
    utf8ByteLength(fillerKey);
  const backendConcurrent = createMemoryBackend({
    [fillerKey]: "x".repeat(roomForOneOnly),
  });
  // Yield during setItem to surface any unlocked read-check-write interleaving
  backendConcurrent.beforeSet = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const storageConcurrent = createKoeStorage({ backend: backendConcurrent });
  const loaderA = createEnSeedLoader({ storage: storageConcurrent });
  const loaderB = createEnSeedLoader({ storage: storageConcurrent });

  const [resA, resB] = await Promise.all([
    loaderA.saveCachedWaveform(wf0, {
      assetPath: "en/h1/waveform.json",
      manifestVersion: "1.0.0",
    }),
    loaderB.saveCachedWaveform(wf1, {
      assetPath: "en/h2/waveform.json",
      manifestVersion: "1.0.0",
    }),
  ]);

  expect([resA.ok, resB.ok].filter(Boolean).length).toBe(1);
  const rejected = resA.ok ? resB : resA;
  expect(rejected.ok).toBe(false);
  if (!rejected.ok) {
    expect(rejected.reason).toBe("budget_exceeded");
  }
  const finalUsage = await storageConcurrent.estimateUsage();
  expect(finalUsage.totalBytes).toBeLessThan(EN_HOT_DATA_BUDGET_BYTES);
});

test("Regression R7: cross-version manifest upgrade & rotated asset paths invalidate old cached waveform/breakdown/timings", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const manifestV1 = buildValidManifest(1, {
    version: "1.0.0",
    hashPrefix: "v1hash",
  });
  const manifestV2 = buildValidManifest(1, {
    version: "1.0.1",
    hashPrefix: "v2hash",
  });

  const v1Bars = Array.from({ length: 24 }, () => 0.91);
  const v1Breakdown = toBreakdownFile(seg0);
  const v1Timings = makeValidWordTimings(0);

  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const loader = createEnSeedLoader({ storage });

  // Cache v1 manifest + v1 assets
  expect((await loader.saveManifest(manifestV1)).ok).toBe(true);
  expect(
    (
      await loader.saveCachedWaveform(
        {
          segmentId: seg0.id,
          barCount: 24,
          bars: v1Bars,
          audioDurationMs: 27000,
        },
        {
          assetPath: manifestV1.segments[0].waveformPath!,
          manifestVersion: manifestV1.version,
        },
      )
    ).ok,
  ).toBe(true);
  expect(
    (
      await loader.saveCachedBreakdown(v1Breakdown, {
        assetPath: manifestV1.segments[0].breakdownPath!,
        manifestVersion: manifestV1.version,
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await loader.saveCachedWordTimings(v1Timings, {
        assetPath: manifestV1.segments[0].timingsPath!,
        manifestVersion: manifestV1.version,
      })
    ).ok,
  ).toBe(true);

  // Under v1 manifest, all three assets hit cache
  const catV1 = await loader.loadCatalog();
  expect(catV1.segments[0].waveformBars).toEqual(v1Bars);
  expect(
    await loader.readCachedBreakdown(seg0.id, {
      expectedAssetPath: manifestV1.segments[0].breakdownPath!,
      expectedManifestVersion: manifestV1.version,
    }),
  ).not.toBeNull();
  expect(
    await loader.readCachedWordTimings(seg0.id, {
      expectedAssetPath: manifestV1.segments[0].timingsPath!,
      expectedManifestVersion: manifestV1.version,
    }),
  ).not.toBeNull();

  // Upgrade to v2 manifest with rotated asset paths -> v1 cached assets MUST miss!
  expect((await loader.saveManifest(manifestV2)).ok).toBe(true);
  const catV2 = await loader.loadCatalog();
  expect(catV2.segments[0].waveformBars).not.toEqual(v1Bars);
  expect(catV2.segments[0].waveformBars).toEqual(
    generateFallbackWaveformBars(seg0.id),
  );
  expect(
    await loader.readCachedBreakdown(seg0.id, {
      expectedAssetPath: manifestV2.segments[0].breakdownPath!,
      expectedManifestVersion: manifestV2.version,
    }),
  ).toBeNull();
  expect(
    await loader.readCachedWordTimings(seg0.id, {
      expectedAssetPath: manifestV2.segments[0].timingsPath!,
      expectedManifestVersion: manifestV2.version,
    }),
  ).toBeNull();

  // Legacy unassociated raw JSON (no assetPath / cacheSchemaVersion) must also miss & be discarded
  backend.data.set(
    waveformCacheKey(seg0.id),
    JSON.stringify({
      segmentId: seg0.id,
      barCount: 24,
      bars: v1Bars,
    }),
  );
  expect(
    await loader.readCachedWaveform(seg0.id, {
      expectedAssetPath: manifestV2.segments[0].waveformPath!,
      expectedManifestVersion: manifestV2.version,
    }),
  ).toBeNull();
  expect(backend.data.has(waveformCacheKey(seg0.id))).toBe(false);
});

test("en-store: 0.85x/1.0x rate, -3s rewind clamp, silent fallback, local persistence without touching SyncClient outbox", async () => {
  const manifest = buildValidManifest(2);
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
  });
  const storage = createKoeStorage({ backend });

  const enSnap1 = makeEnVocabSnapshot("ephemeral", false, 1);
  const enSnap2 = makeEnVocabSnapshot("prune", false, 2);
  const enSnapArchived = makeEnVocabSnapshot("archived", true, 3);
  const jaSnap = makeJaKanaSnapshot();
  await storage.putSnapshots([enSnap1, enSnap2, enSnapArchived, jaSnap]);

  const syncClient = createSyncClient({ storage });
  const mockAudio = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: mockAudio.factory });

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    now: () => 1_766_000_000_000,
  });

  await store.hydrate();
  expect(store.getState().vocabCount).toBe(2);
  expect(store.getState().seedSource).toBe("manifest");

  store.startNextBlindSession();
  expect(store.getState().stage).toBe("blind");

  await store.togglePlayPause();
  expect(mockAudio.records).toHaveLength(1);
  expect(mockAudio.records[0].src).toBe(
    "https://koe-cdn.eruoo.dev/en/hash01/audio.m4a",
  );
  expect(store.getState().playbackState).toBe("playing");

  store.togglePlaybackRate();
  expect(store.getState().playbackRate).toBe(0.85);
  expect(voicePlayer.rate).toBe(0.85);
  expect(mockAudio.records[0].rateHistory).toContain(0.85);

  store.togglePlaybackRate();
  expect(store.getState().playbackRate).toBe(1.0);
  expect(voicePlayer.rate).toBe(1.0);

  mockAudio.records[0].emitProgress(10.5, 27);
  expect(store.rewind3Seconds()).toBe(7.5);
  expect(mockAudio.records[0].seekHistory.at(-1)).toBe(7.5);

  mockAudio.records[0].emitProgress(1.2, 27);
  expect(store.rewind3Seconds()).toBe(0);
  expect(mockAudio.records[0].seekHistory.at(-1)).toBe(0);
  expect(store.getState().currentTimeSec).toBe(0);

  // Cannot enter reveal before self-rating + keyword check
  expect(await store.enterRevealStep()).toBe(false);
  expect(store.getState().stage).toBe("blind");

  await store.setSelfRating("understood");
  // Still cannot enter reveal before keyword check on segments with keywordCheck
  expect(await store.enterRevealStep()).toBe(false);
  await store.selectKeywordChoice(0);

  const savedRaw = backend.data.get(EN_BLIND_PROGRESS_STORAGE_KEY);
  expect(savedRaw).toBeDefined();
  const savedDoc = JSON.parse(savedRaw!);
  expect(savedDoc.schemaVersion).toBe(1);
  expect(savedDoc.records[EN_SEED_SCRIPTS[0].id]).toEqual({
    segmentId: EN_SEED_SCRIPTS[0].id,
    selfRating: "understood",
    keywordChoiceIndex: 0,
    keywordMatched: true,
    completedAt: 1_766_000_000_000,
    listenCount: 1,
  });

  // Protocol red line: SyncClient outbox MUST remain completely empty!
  expect(await storage.readOutbox()).toEqual([]);
  expect(syncClient.getState().pendingCount).toBe(0);

  expect(await store.enterRevealStep()).toBe(true);
  expect(store.getState().stage).toBe("reveal_ready");

  store.dispose();
  voicePlayer.dispose();
});

test("Regression R2 & R3: serialized progress writes, generation-guarded hydrate, ensureHydrated dedup, quota-failure honesty, and session-guarded enterRevealStep", async () => {
  const segA = EN_SEED_SCRIPTS[0];
  const segB = EN_SEED_SCRIPTS[1];

  // --- R2a: Delayed write for A + immediate save for B must preserve BOTH A and B ---
  const backendA = createMemoryBackend();
  const gateWriteA = createDeferred<void>();
  let progressWriteCount = 0;
  backendA.beforeSet = async (key) => {
    if (key === EN_BLIND_PROGRESS_STORAGE_KEY) {
      progressWriteCount += 1;
      if (progressWriteCount === 1) {
        await gateWriteA.promise;
      }
    }
  };
  const storageA = createKoeStorage({ backend: backendA });
  const playerA = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const storeA = createEnStore({ storage: storageA, voicePlayer: playerA });
  await storeA.hydrate();

  storeA.selectSegment(segA.id, { enterBlind: true });
  await storeA.setSelfRating("understood");
  const saveAPromise = storeA.selectKeywordChoice(0);

  // Switch to B while A's write is still blocked, and complete B
  storeA.selectSegment(segB.id, { enterBlind: true });
  await storeA.setSelfRating("partial");
  const saveBPromise = storeA.selectKeywordChoice(0);

  gateWriteA.resolve();
  await Promise.all([saveAPromise, saveBPromise]);

  const savedDocA = JSON.parse(backendA.data.get(EN_BLIND_PROGRESS_STORAGE_KEY)!);
  expect(Object.keys(savedDocA.records).sort()).toEqual([segA.id, segB.id].sort());
  expect(Object.keys(storeA.getState().progressRecords).sort()).toEqual(
    [segA.id, segB.id].sort(),
  );

  // --- R2c: ensureHydrated() skips redundant storage reads once hydrated ---
  const readsBefore = backendA.getCountByKey.get(EN_BLIND_PROGRESS_STORAGE_KEY) ?? 0;
  await storeA.ensureHydrated();
  await storeA.ensureHydrated();
  expect(backendA.getCountByKey.get(EN_BLIND_PROGRESS_STORAGE_KEY)).toBe(readsBefore);
  storeA.dispose();
  playerA.dispose();

  // --- R2b: Stale hydrate() (captures old empty progress BEFORE B completes while manifest read is delayed) must NOT overwrite B ---
  const backendB = createMemoryBackend();
  const gateHydrateManifest = createDeferred<void>();
  let progressReadDone = false;
  let heldManifest = false;
  backendB.beforeGet = async (key) => {
    if (key === EN_BLIND_PROGRESS_STORAGE_KEY && !progressReadDone) {
      progressReadDone = true;
      return;
    }
    if (key === EN_SEED_STORAGE_KEYS.MANIFEST && !heldManifest) {
      heldManifest = true;
      await gateHydrateManifest.promise;
    }
  };
  const storageB = createKoeStorage({ backend: backendB });
  const playerB = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const storeB = createEnStore({ storage: storageB, voicePlayer: playerB });

  const hydratePromise = storeB.hydrate();
  // Yield so `readBlindProgressSerialized` finishes reading the genuinely old empty value `{}`
  await Promise.resolve();
  await Promise.resolve();
  expect(progressReadDone).toBe(true);

  // Now complete segment B while hydrate() still holds stale `{}` waiting on manifest read
  storeB.selectSegment(segB.id, { enterBlind: true });
  await storeB.setSelfRating("understood");
  await storeB.selectKeywordChoice(0);

  gateHydrateManifest.resolve();
  await hydratePromise;

  expect(storeB.getState().progressRecords[segB.id]).toBeDefined();
  expect(storeB.getCompletedCount()).toBe(1);
  storeB.dispose();
  playerB.dispose();

  // --- R2d: Quota failure must NOT fabricate saved progress or claim "已记录" ---
  const backendQ = createMemoryBackend();
  const storageQ = createKoeStorage({ backend: backendQ });
  const playerQ = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const storeQ = createEnStore({ storage: storageQ, voicePlayer: playerQ });
  await storeQ.hydrate();

  // Save segment A successfully first
  storeQ.selectSegment(segA.id, { enterBlind: true });
  await storeQ.setSelfRating("understood");
  await storeQ.selectKeywordChoice(0);
  expect(storeQ.getCompletedCount()).toBe(1);

  // Simulate quota exceeded on segment B
  backendQ.failQuotaOnKeys.add(EN_BLIND_PROGRESS_STORAGE_KEY);
  storeQ.selectSegment(segB.id, { enterBlind: true });
  await storeQ.setSelfRating("fuzzy");
  await storeQ.selectKeywordChoice(1);

  expect(storeQ.getState().quotaNotice).toContain("ERR_NSH_QUOTA_EXCEEDED");
  expect(storeQ.getState().progressRecords[segB.id]).toBeUndefined();
  expect(storeQ.getCompletedCount()).toBe(1);
  expect(storeQ.getState().lastBlindOutcome?.persisted).toBe(false);

  // Entering reveal still succeeds gracefully, but outcome.persisted is strictly false
  expect(await storeQ.enterRevealStep()).toBe(true);
  expect(storeQ.getState().lastBlindOutcome?.persisted).toBe(false);
  expect(storeQ.getState().progressRecords[segB.id]).toBeUndefined();
  storeQ.dispose();
  playerQ.dispose();

  // --- R3: Async enterRevealStep() on A must NOT push newly selected unanswered B to reveal_ready ---
  const backendR3 = createMemoryBackend();
  const gateRevealSave = createDeferred<void>();
  let holdNextProgressWrite = false;
  backendR3.beforeSet = async (key) => {
    if (key === EN_BLIND_PROGRESS_STORAGE_KEY && holdNextProgressWrite) {
      holdNextProgressWrite = false;
      await gateRevealSave.promise;
    }
  };
  const storageR3 = createKoeStorage({ backend: backendR3 });
  const playerR3 = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const storeR3 = createEnStore({ storage: storageR3, voicePlayer: playerR3 });
  await storeR3.hydrate();

  storeR3.selectSegment(segA.id, { enterBlind: true });
  await storeR3.setSelfRating("understood");
  await storeR3.selectKeywordChoice(0);

  holdNextProgressWrite = true;
  const revealPromise = storeR3.enterRevealStep();

  // Before A's async reveal save finishes, switch to unanswered B
  storeR3.selectSegment(segB.id, { enterBlind: true });
  expect(storeR3.canEnterReveal()).toBe(false);

  gateRevealSave.resolve();
  const revealResult = await revealPromise;

  expect(revealResult).toBe(false);
  expect(storeR3.getState().selectedSegmentId).toBe(segB.id);
  expect(storeR3.getState().stage).toBe("blind");
  storeR3.dispose();
  playerR3.dispose();
});

test("Regression R4: playback ownership, re-blind startAt 0, same-segment reselect stop, dispose stop, and JA audio isolation", async () => {
  const manifest = buildValidManifest(2);
  const seg0 = EN_SEED_SCRIPTS[0];
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
  });
  const storage = createKoeStorage({ backend });
  const mockAudio = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: mockAudio.factory });
  const store = createEnStore({ storage, voicePlayer });
  await store.hydrate();

  // 1. Play to 12s -> complete -> enter reveal -> re-blind -> replay MUST start from 0s (not 12s)
  store.selectSegment(seg0.id, { enterBlind: true });
  await store.togglePlayPause();
  expect(mockAudio.records).toHaveLength(1);
  mockAudio.records[0].emitProgress(12, 27);
  expect(store.getState().currentTimeSec).toBe(12);

  await store.setSelfRating("partial");
  await store.selectKeywordChoice(0);
  expect(await store.enterRevealStep()).toBe(true);
  expect(voicePlayer.state).toBe("idle");
  expect(mockAudio.records[0].disposed).toBe(true);

  store.reenterBlindStep();
  expect(store.getState().currentTimeSec).toBe(0);
  expect(store.getState().playbackState).toBe("idle");

  await store.togglePlayPause();
  expect(mockAudio.records).toHaveLength(2);
  expect(mockAudio.records[1].player.currentTime).toBe(0);
  expect(store.getState().currentTimeSec).toBe(0);
  expect(voicePlayer.state).toBe("playing");

  // 2. Same-segment reselect while playing MUST stop underlying player (no ghost playing!)
  store.selectSegment(seg0.id, { enterBlind: true });
  expect(store.getState().playbackState).toBe("idle");
  expect(voicePlayer.state).toBe("idle");
  expect(mockAudio.records[1].disposed).toBe(true);

  // 3. Stale events from previous session / another URL do NOT mutate EN state
  await store.togglePlayPause();
  expect(mockAudio.records).toHaveLength(3);
  expect(voicePlayer.state).toBe("playing");

  // 4. Direct store.dispose() while playing stops owned EN audio and detaches listeners
  store.dispose();
  expect(voicePlayer.state).toBe("idle");
  expect(mockAudio.records[2].disposed).toBe(true);

  // 5. JA channel audio isolation: EN store stop/dispose MUST NEVER stop JA audio!
  const store2 = createEnStore({ storage, voicePlayer });
  await store2.hydrate();
  await voicePlayer.play("asset:/ja/a.m4a");
  expect(voicePlayer.state).toBe("playing");
  expect(voicePlayer.src).toBe("asset:/ja/a.m4a");

  store2.selectSegment(seg0.id, { enterBlind: true });
  store2.returnToHome();
  store2.dispose();
  expect(voicePlayer.state).toBe("playing");
  expect(voicePlayer.src).toBe("asset:/ja/a.m4a");

  voicePlayer.dispose();
});

test("Regression R5: remote new segment loads breakdown on demand and never deadlocks when offline", async () => {
  const newId = "en-99-edge-streaming";
  const remoteManifest = buildRemoteNewSegmentManifest(newId);
  const remoteBreakdown = buildRemoteNewSegmentBreakdown(newId);

  // Case A: Online -> fetches and validates breakdown.json from CDN (zero auth), populates keywordCheck
  const fetchedUrls: string[] = [];
  const onlineNet = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input, init) => {
      fetchedUrls.push(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(
        Object.keys(headers).some((k) => k.toLowerCase() === "authorization"),
      ).toBe(false);
      return new Response(JSON.stringify(remoteBreakdown), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const backendOnline = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(remoteManifest),
  });
  const storageOnline = createKoeStorage({ backend: backendOnline });
  const playerOnline = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeOnline = createEnStore({
    storage: storageOnline,
    voicePlayer: playerOnline,
    networkClient: onlineNet,
  });

  await storeOnline.hydrate();
  expect(storeOnline.getState().segments[0].keywordCheck).toBeNull();
  storeOnline.startNextBlindSession();

  // Wait for on-demand breakdown load to populate keywordCheck
  await new Promise((r) => setTimeout(r, 10));
  expect(fetchedUrls).toEqual([
    "https://koe-cdn.eruoo.dev/en/newseg01/breakdown.json",
  ]);
  expect(storeOnline.getState().segments[0].keywordCheck?.questionZh).toBe(
    remoteBreakdown.keywordCheck.questionZh,
  );

  await storeOnline.setSelfRating("understood");
  await storeOnline.selectKeywordChoice(0);
  expect(await storeOnline.enterRevealStep()).toBe(true);
  expect(storeOnline.getState().stage).toBe("reveal_ready");
  storeOnline.dispose();
  playerOnline.dispose();

  // Case B: Offline / failed breakdown -> never deadlocks; self-rating unlocks Step 2 cleanly
  const offlineNet = createNetworkClient({ isOnline: () => false });
  const backendOffline = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(remoteManifest),
  });
  const storageOffline = createKoeStorage({ backend: backendOffline });
  const playerOffline = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeOffline = createEnStore({
    storage: storageOffline,
    voicePlayer: playerOffline,
    networkClient: offlineNet,
  });

  await storeOffline.hydrate();
  storeOffline.startNextBlindSession();
  await new Promise((r) => setTimeout(r, 10));

  expect(storeOffline.getState().loadingKeywordCheck).toBe(false);
  expect(storeOffline.getState().segments[0].keywordCheck).toBeNull();
  expect(storeOffline.canEnterReveal()).toBe(false);

  await storeOffline.setSelfRating("partial");
  expect(storeOffline.canEnterReveal()).toBe(true);
  expect(await storeOffline.enterRevealStep()).toBe(true);
  expect(storeOffline.getState().stage).toBe("reveal_ready");
  expect(storeOffline.getState().progressRecords[newId]?.keywordChoiceIndex).toBeNull();
  storeOffline.dispose();
  playerOffline.dispose();
});

test("en-store: silent mode & audio error recovery complete cleanly with zero uncaught errors", async () => {
  const backendA = createMemoryBackend();
  const storageA = createKoeStorage({ backend: backendA });
  const mockAudioA = createMockAudioFactory();
  const playerA = createVoicePlayer({ createPlayer: mockAudioA.factory });
  const storeA = createEnStore({ storage: storageA, voicePlayer: playerA });
  await storeA.hydrate();
  storeA.startNextBlindSession();

  await storeA.togglePlayPause();
  expect(mockAudioA.records).toHaveLength(0);
  expect(storeA.getState().audioNotice).not.toBeNull();
  expect(storeA.rewind3Seconds()).toBe(0);
  await storeA.setSelfRating("fuzzy");
  await storeA.selectKeywordChoice(1);
  expect(await storeA.enterRevealStep()).toBe(true);
  storeA.dispose();
  playerA.dispose();

  const backendB = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(buildValidManifest(1)),
  });
  const storageB = createKoeStorage({ backend: backendB });
  const mockAudioB = createMockAudioFactory({ rejectPlay: true });
  const playerB = createVoicePlayer({ createPlayer: mockAudioB.factory });
  const storeB = createEnStore({ storage: storageB, voicePlayer: playerB });
  await storeB.hydrate();
  storeB.startNextBlindSession();

  await storeB.togglePlayPause();
  expect(storeB.getState().playbackState).toBe("idle");
  expect(storeB.getState().audioNotice).toContain("静音模式");
  storeB.dispose();
  playerB.dispose();
});

test("UI EN-1 & EN-2 (R1 Q3 gate): initial blind render hides keywordCheck + options + transcript until self-rating, then unlocks Step 2", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const enSnap = makeEnVocabSnapshot("boilerplate", false, 1);
  const initialStorage: Record<string, string> = {
    settings: JSON.stringify({
      activeChannel: "en",
      themePreference: "light",
      syncApiUrl: "https://koe-api.eruoo.dev",
      syncToken: "",
      whisperPauseEnabled: true,
    }),
    [cardBucketKey(enSnap.entity_id)]: JSON.stringify({
      [enSnap.entity_id]: enSnap,
    }),
  };

  const app = await open("../../App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: initialStorage,
  });

  await app.waitFor("id:en-home-view");
  await app.waitUntil(() => app.texts().some((t) => t.includes("1 词")));

  const homeText = app.texts().join(" ");
  expect(homeText).toContain("/ 36 段已盲听");
  expect(homeText).toContain("1 词");
  expect(homeText).toContain(seg0.title);

  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(homeText).not.toContain(forbidden);
  }
  for (const jaTerm of FORBIDDEN_JA_TERMS) {
    expect(homeText).not.toContain(jaTerm);
  }

  // Tier filters update queue count accurately (36 -> 12 -> 36)
  expect(homeText).toContain("当前显示 36 段");
  await app.press("id:en-tier-filter-2");
  await app.waitUntil(() => app.texts().some((t) => t.includes("当前显示 12 段")));
  expect(app.shows(`id:en-queue-item-${EN_SEED_SCRIPTS[12].id}`)).toBe(true);
  expect(app.shows(`id:en-queue-item-${seg0.id}`)).toBe(false);

  await app.press("id:en-tier-filter-all");
  await app.waitUntil(() => app.texts().some((t) => t.includes("当前显示 36 段")));

  // Enter EN-2 Step 1 blind listening on segment #01
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");
  expect(app.shows("id:en-blind-waveform")).toBe(true);

  const initialBlindText = app.texts().join(" ");
  expect(initialBlindText).toContain(seg0.title);
  expect(initialBlindText).toContain(
    `${seg0.estimatedDurationSec}s · ${seg0.sentences.length} 句`,
  );

  // R1 & Q3 HARD ANTI-SPOILER ASSERTION: Before post-listening self-rating,
  // Step 1 render tree MUST NOT contain transcript sentences, vocab glosses,
  // linking cues, OR keywordCheck prompt / any of its 3 options!
  expect(app.shows("id:en-keyword-check")).toBe(false);
  expect(initialBlindText).not.toContain(seg0.keywordCheck.questionZh);
  for (const opt of seg0.keywordCheck.options) {
    expect(initialBlindText).not.toContain(opt);
  }
  for (const sentence of seg0.sentences) {
    expect(initialBlindText).not.toContain(sentence);
    const samplePhrase = sentence.split(" ").slice(0, 5).join(" ");
    expect(initialBlindText).not.toContain(samplePhrase);
  }
  for (const vocab of seg0.vocabNotes) {
    expect(initialBlindText).not.toContain(vocab.meaningZh);
    expect(initialBlindText).not.toContain(vocab.ipa);
    expect(initialBlindText).not.toContain(vocab.contextChunk);
  }
  for (const cue of seg0.linkingCues) {
    expect(initialBlindText).not.toContain(cue.pronunciationHint);
    expect(initialBlindText).not.toContain(cue.noteZh);
  }

  // Test speed toggle (1.0x -> 0.85x), rewind (-3s), and silent play without error
  expect(initialBlindText).toContain("1.0x");
  await app.press("id:en-speed-toggle");
  await app.waitUntil(() => app.texts().includes("0.85x"));
  await app.press("id:en-rewind-btn");
  expect(app.texts()).toContain("0:00");
  await app.press("id:en-play-pause-btn");
  expect(app.shows("id:en-silent-notice")).toBe(true);

  // Before self-rating, reveal button is locked/disabled
  expect(app.shows("id:en-reveal-lock-hint")).toBe(true);
  let lockedRejected = false;
  try {
    await app.press("id:en-enter-reveal-btn");
  } catch {
    lockedRejected = true;
  }
  expect(lockedRejected).toBe(true);
  expect(app.shows("id:en-blind-view")).toBe(true);

  // Silent-friendly path: select self-rating -> reveals 1s keyword check (still no transcript!)
  await app.press("id:en-rating-partial");
  await app.waitFor("id:en-keyword-check");
  const afterRatingText = app.texts().join(" ");
  expect(afterRatingText).toContain(seg0.keywordCheck.questionZh);
  for (const sentence of seg0.sentences) {
    expect(afterRatingText).not.toContain(sentence);
  }

  // Select keyword choice -> persists to en:blind_progress with ZERO outbox writes
  await app.press("id:en-keyword-opt-0");
  await app.waitFor("id:en-keyword-feedback");

  await app.waitUntil(
    () => app.storage()[EN_BLIND_PROGRESS_STORAGE_KEY] !== undefined,
  );
  const persistedDoc = JSON.parse(app.storage()[EN_BLIND_PROGRESS_STORAGE_KEY]);
  expect(persistedDoc.records[seg0.id].selfRating).toBe("partial");
  expect(persistedDoc.records[seg0.id].keywordChoiceIndex).toBe(0);
  expect(app.storage().outbox).toBeUndefined();

  // Enter default Step 2/3 reveal view -> shows persisted "Step 1 盲听已记录" & transcript
  await app.press("id:en-enter-reveal-btn");
  await app.waitFor("id:en-reveal-view");
  const revealText = app.texts().join(" ");
  expect(revealText).toContain("Step 1 盲听已记录");
  expect(revealText).toContain("逐词复听原文");

  await app.press("id:en-reveal-home-btn");
  await app.waitFor("id:en-home-view");
  await app.waitUntil(() => app.shows(`id:en-queue-done-${seg0.id}`));
  expect(app.texts()).toContain("1");
});

test("PR-8 extension point & R2 quota-failure UI honesty: custom renderRevealStep slot and unsaved placeholder state", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const app = await open("./__fixtures__/EnRevealSlotHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: {
      settings: JSON.stringify({
        activeChannel: "en",
        themePreference: "light",
        syncApiUrl: "https://koe-api.eruoo.dev",
        syncToken: "",
        whisperPauseEnabled: true,
      }),
    },
  });

  await app.waitFor("id:en-home-view");
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");

  await app.press("id:en-rating-understood");
  await app.waitFor("id:en-keyword-check");
  await app.press("id:en-keyword-opt-0");
  await app.press("id:en-enter-reveal-btn");

  await app.waitFor("id:custom-pr8-reveal-slot");
  const slotTexts = app.texts();
  expect(slotTexts).toContain(`reveal:${seg0.id}`);
  expect(slotTexts).toContain("rating:understood");
  expect(slotTexts).toContain("choice:0");
  expect(slotTexts).toContain("persisted:true");

  // Callback onNextSegment advances cleanly to segment #02 in Step 1 blind mode
  await app.press("id:custom-reveal-next");
  await app.waitFor("id:en-blind-view");
  expect(app.texts().join(" ")).toContain(EN_SEED_SCRIPTS[1].title);
});

test("Regression R2 & R4 UI: quota-failure placeholder never claims saved, resize preserves blind session, and channel leave cleans up", async () => {
  const app = await open("./__fixtures__/EnQuotaRevealHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  await app.waitFor("id:en-home-view");
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");

  // Responsive resize mobile -> desktop keeps the active Step 1 blind session alive
  await app.setViewport(1024, 768);
  expect(app.shows("id:en-blind-view")).toBe(true);
  expect(app.shows("id:en-sidebar-extra")).toBe(true);

  await app.press("id:en-rating-partial");
  await app.waitFor("id:en-keyword-check");
  // R2.2: Select non-matched option 1 under quota failure -> must NOT say "已记录" or "已记"
  await app.press("id:en-keyword-opt-1");
  await app.waitFor("id:en-quota-notice");
  await app.waitFor("id:en-keyword-feedback");
  const blindQuotaText = app.texts().join(" ");
  expect(blindQuotaText).toContain("这是你的第一直觉");
  expect(blindQuotaText).toContain("本段记录未能保存");
  expect(blindQuotaText).not.toContain("已记录");
  expect(blindQuotaText).not.toContain("已记");

  // Enter Step 2 reveal view -> MUST show unsaved status and NEVER claim "已记录"
  await app.press("id:en-enter-reveal-btn");
  await app.waitFor("id:en-reveal-view");
  const revealText = app.texts().join(" ");
  expect(revealText).toContain("Step 1 盲听已完成（本地未保存）");
  expect(revealText).not.toContain("Step 1 盲听已记录");
  expect(app.shows("id:en-reveal-unsaved-notice")).toBe(true);

  // Switch EN -> JA unmounts EN workspace & sidebar cleanly without error
  await app.press("id:channel-tab-ja");
  await app.waitFor("id:ja-workspace");
  expect(app.shows("id:en-workspace")).toBe(false);
  expect(app.shows("id:en-sidebar-extra")).toBe(false);
});

test("Regression R2.1: dispose while write lock is held preserves commit; cross-store delayed write A + new store save B never rolls back A", async () => {
  const segA = EN_SEED_SCRIPTS[0];
  const segB = EN_SEED_SCRIPTS[1];

  // Part 1: Hold storage lock -> select keyword choice -> dispose store -> release lock -> record MUST still persist
  const backend1 = createMemoryBackend();
  const storage1 = createKoeStorage({ backend: backend1 });
  const player1 = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const store1 = createEnStore({ storage: storage1, voicePlayer: player1 });
  await store1.hydrate();

  store1.selectSegment(segA.id, { enterBlind: true });
  await store1.setSelfRating("understood");

  const gateExternalLock = createDeferred<void>();
  const holder = withEnStorageLock(storage1, () => gateExternalLock.promise);

  const saveWhileLocked = store1.selectKeywordChoice(0);
  // Dispose store BEFORE lock releases
  store1.dispose();
  gateExternalLock.resolve();
  await Promise.all([holder, saveWhileLocked]);

  const persistedAfterDispose = JSON.parse(
    backend1.data.get(EN_BLIND_PROGRESS_STORAGE_KEY)!,
  );
  expect(persistedAfterDispose.records[segA.id]).toBeDefined();
  expect(persistedAfterDispose.records[segA.id].keywordChoiceIndex).toBe(0);
  player1.dispose();

  // Part 2: Old store delays write of A -> new store created & hydrates -> release A -> new store saves B -> BOTH A and B remain
  const backend2 = createMemoryBackend();
  const gateWriteA = createDeferred<void>();
  let heldWriteA = false;
  backend2.beforeSet = async (key) => {
    if (key === EN_BLIND_PROGRESS_STORAGE_KEY && !heldWriteA) {
      heldWriteA = true;
      await gateWriteA.promise;
    }
  };
  const storage2 = createKoeStorage({ backend: backend2 });
  const player2 = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });

  const oldStore = createEnStore({ storage: storage2, voicePlayer: player2 });
  await oldStore.hydrate();
  oldStore.selectSegment(segA.id, { enterBlind: true });
  await oldStore.setSelfRating("understood");
  const oldWriteA = oldStore.selectKeywordChoice(0);
  oldStore.dispose();

  // New store starts hydrating while old store's write of A is still pending under the lock
  const newStore = createEnStore({ storage: storage2, voicePlayer: player2 });
  const newHydrate = newStore.hydrate();

  gateWriteA.resolve();
  await Promise.all([oldWriteA, newHydrate]);

  // New store waited on the lock and observed A
  expect(newStore.getState().progressRecords[segA.id]).toBeDefined();
  expect(newStore.getCompletedCount()).toBe(1);

  // Saving B on new store preserves both A and B (never rolls back A to 0)
  newStore.selectSegment(segB.id, { enterBlind: true });
  await newStore.setSelfRating("partial");
  await newStore.selectKeywordChoice(0);

  const finalDoc = JSON.parse(
    backend2.data.get(EN_BLIND_PROGRESS_STORAGE_KEY)!,
  );
  expect(Object.keys(finalDoc.records).sort()).toEqual([segA.id, segB.id].sort());
  expect(newStore.getCompletedCount()).toBe(2);
  newStore.dispose();
  player2.dispose();
});

test("Regression R4.1 & R4.2: overlapping same-URL play() never kills newer session; EN 0.85x never leaks to JA playback", async () => {
  const manifest = buildValidManifest(2);
  const seg0 = EN_SEED_SCRIPTS[0];

  // --- R4.1: Overlapping play() on the same URL ---
  const gateFirstPlay = createDeferred<void>();
  const mockAudioOverlap = createMockAudioFactory({
    onPlayAttempt: async (attempt) => {
      if (attempt === 1) {
        await gateFirstPlay.promise;
      }
    },
  });
  const backend1 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
  });
  const storage1 = createKoeStorage({ backend: backend1 });
  const player1 = createVoicePlayer({ createPlayer: mockAudioOverlap.factory });
  const store1 = createEnStore({ storage: storage1, voicePlayer: player1 });
  await store1.hydrate();

  store1.selectSegment(seg0.id, { enterBlind: true });
  const firstPlayPromise = store1.togglePlayPause();
  expect(mockAudioOverlap.records).toHaveLength(1);

  // Reselect same segment and start a second play() before first play() resolves
  store1.selectSegment(seg0.id, { enterBlind: true });
  await store1.togglePlayPause();
  expect(mockAudioOverlap.records).toHaveLength(2);
  expect(player1.state).toBe("playing");

  // Resolve superseded first play() -> MUST NOT stop the active second play() session!
  gateFirstPlay.resolve();
  await firstPlayPromise;

  expect(player1.state).toBe("playing");
  expect(store1.getState().playbackState).toBe("playing");
  expect(mockAudioOverlap.records[1].disposed).toBe(false);
  store1.dispose();
  player1.dispose();

  // --- R4.2: EN 0.85x never leaks into shared VoicePlayer for subsequent JA playback ---
  const mockAudioRate = createMockAudioFactory();
  const backend2 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
  });
  const storage2 = createKoeStorage({ backend: backend2 });
  const sharedPlayer = createVoicePlayer({ createPlayer: mockAudioRate.factory });

  // Case A: Toggle 0.85x while EN is idle -> shared VoicePlayer stays 1.0x
  const storeIdle = createEnStore({ storage: storage2, voicePlayer: sharedPlayer });
  await storeIdle.hydrate();
  storeIdle.selectSegment(seg0.id, { enterBlind: true });
  storeIdle.setPlaybackRate(0.85);
  expect(storeIdle.getState().playbackRate).toBe(0.85);
  expect(sharedPlayer.rate).toBe(1.0);
  storeIdle.dispose();

  await sharedPlayer.play("asset:/ja/a.m4a");
  expect(sharedPlayer.rate).toBe(1.0);
  expect(mockAudioRate.records.at(-1)?.options?.rate).toBe(1.0);
  sharedPlayer.stop();

  // Case B: Play EN -> toggle live to 0.85x -> dispose EN -> shared player resets to 1.0x for JA
  const storeActive = createEnStore({ storage: storage2, voicePlayer: sharedPlayer });
  await storeActive.hydrate();
  storeActive.selectSegment(seg0.id, { enterBlind: true });
  await storeActive.togglePlayPause();
  storeActive.setPlaybackRate(0.85);
  expect(sharedPlayer.rate).toBe(0.85);
  storeActive.dispose();
  expect(sharedPlayer.state).toBe("idle");
  expect(sharedPlayer.rate).toBe(1.0);

  await sharedPlayer.play("asset:/ja/a.m4a");
  expect(sharedPlayer.rate).toBe(1.0);
  expect(mockAudioRate.records.at(-1)?.options?.rate).toBe(1.0);

  // Case C: JA takes over shared player WITHOUT passing explicit `rate` while EN is playing at 0.85x ->
  // PR-C1 VoicePlayer resets cross-source rate to default 1.0x, and EN setPlaybackRate / dispose MUST NOT disturb JA
  const storeBg = createEnStore({ storage: storage2, voicePlayer: sharedPlayer });
  await storeBg.hydrate();
  storeBg.selectSegment(seg0.id, { enterBlind: true });
  await storeBg.togglePlayPause();
  storeBg.setPlaybackRate(0.85);
  expect(sharedPlayer.getSnapshot().rate).toBe(0.85);

  // JA takes over directly with no explicit `rate` argument (relies on VoicePlayer defaultRate 1.0x)
  await sharedPlayer.play("asset:/ja/i.m4a");
  const jaPlayerRecord = mockAudioRate.records.at(-1)!;
  expect(sharedPlayer.src).toBe("asset:/ja/i.m4a");
  expect(sharedPlayer.getSnapshot().rate).toBe(1.0);
  expect(jaPlayerRecord.options?.rate).toBe(1.0);
  expect(jaPlayerRecord.player.rate).toBe(1.0);

  storeBg.setPlaybackRate(0.85);
  storeBg.dispose();
  expect(sharedPlayer.state).toBe("playing");
  expect(sharedPlayer.src).toBe("asset:/ja/i.m4a");
  expect(sharedPlayer.getSnapshot().rate).toBe(1.0);
  expect(jaPlayerRecord.player.rate).toBe(1.0);
  expect(jaPlayerRecord.disposed).toBe(false);
  sharedPlayer.dispose();
});

test("Regression R3/R5/R7: unified applyCatalog resets stale answers on segment replacement, clears stuck breakdown loading, and rejects stale v1 breakdown on v2 upgrade", async () => {
  const newId = "en-99-edge-streaming";
  const remoteManifestV1 = buildRemoteNewSegmentManifest(newId);

  // --- Case 1: Cold-start delayed manifest replaces built-in A with remote-only B ---
  const gateManifestRead = createDeferred<void>();
  let heldManifest = false;
  const backend1 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(remoteManifestV1),
  });
  backend1.beforeGet = async (key) => {
    if (key === EN_SEED_STORAGE_KEYS.MANIFEST && !heldManifest) {
      heldManifest = true;
      await gateManifestRead.promise;
    }
  };
  const storage1 = createKoeStorage({ backend: backend1 });
  const player1 = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const store1 = createEnStore({
    storage: storage1,
    voicePlayer: player1,
    networkClient: createNetworkClient({ isOnline: () => false }),
  });

  const hydrate1 = store1.hydrate();
  // Before manifest finishes loading, answer built-in segment A
  store1.selectSegment(EN_SEED_SCRIPTS[0].id, { enterBlind: true });
  await store1.setSelfRating("understood");
  await store1.selectKeywordChoice(0);
  expect(store1.canEnterReveal()).toBe(true);

  gateManifestRead.resolve();
  await hydrate1;
  await new Promise((r) => setTimeout(r, 10));

  // Remote segment B MUST NOT inherit A's rating/keywordChoice or unlock reveal
  expect(store1.getState().selectedSegmentId).toBe(newId);
  expect(store1.getState().currentSelfRating).toBeNull();
  expect(store1.getState().currentKeywordChoice).toBeNull();
  expect(store1.canEnterReveal()).toBe(false);
  expect(await store1.enterRevealStep()).toBe(false);
  store1.dispose();
  player1.dispose();

  // --- Case 2: Breakdown loading on remote A replaced by catalog without A must not stick loadingKeywordCheck ---
  const gateBreakdownA = createDeferred<void>();
  const builtinOnlyManifest = buildValidManifest(1, {
    version: "2.0.0",
    hashPrefix: "m2hash",
  });
  const net2 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.endsWith("newseg01/breakdown.json")) {
        await gateBreakdownA.promise;
        return new Response(JSON.stringify(buildRemoteNewSegmentBreakdown(newId)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(builtinOnlyManifest), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backend2 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(remoteManifestV1),
  });
  const storage2 = createKoeStorage({ backend: backend2 });
  const player2 = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const store2 = createEnStore({
    storage: storage2,
    voicePlayer: player2,
    networkClient: net2,
  });

  await store2.hydrate();
  store2.selectSegment(newId, { enterBlind: true });
  expect(store2.getState().loadingKeywordCheck).toBe(true);

  await store2.syncSeedPackFromCdn("en/packs/2.0.0/manifest.json");
  expect(store2.getState().selectedSegmentId).toBe(EN_SEED_SCRIPTS[0].id);
  expect(store2.getState().loadingKeywordCheck).toBe(false);

  gateBreakdownA.resolve();
  await new Promise((r) => setTimeout(r, 10));
  expect(store2.getState().loadingKeywordCheck).toBe(false);
  expect(store2.getState().segments[0].keywordCheck?.questionZh).toBe(
    EN_SEED_SCRIPTS[0].keywordCheck.questionZh,
  );
  store2.dispose();
  player2.dispose();

  // --- Case 3: Same segment upgrades v1 -> v2 with rotated breakdownPath; delayed v1 response MUST NOT pollute v2 ---
  const gateV1Breakdown = createDeferred<void>();
  const v1Breakdown: EnBreakdownFile = {
    ...buildRemoteNewSegmentBreakdown(newId),
    keywordCheck: {
      questionZh: "V1 旧版本问题（绝不能注入 V2）",
      options: ["V1 选项 A", "V1 选项 B", "V1 选项 C"],
      correctIndex: 0,
    },
  };
  const v2Breakdown: EnBreakdownFile = {
    ...buildRemoteNewSegmentBreakdown(newId),
    keywordCheck: {
      questionZh: "V2 新版本问题",
      options: ["V2 选项 A", "V2 选项 B", "V2 选项 C"],
      correctIndex: 1,
    },
  };
  const remoteManifestV2: EnSeedPackManifest = {
    ...remoteManifestV1,
    version: "2.0.0",
    segments: [
      {
        ...remoteManifestV1.segments[0],
        audioPath: "en/newseg02/audio.m4a",
        breakdownPath: "en/newseg02/breakdown.json",
        waveformPath: "en/newseg02/waveform.json",
        timingsPath: "en/newseg02/word_timings.json",
      },
    ],
  };

  const net3 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.endsWith("newseg01/breakdown.json")) {
        await gateV1Breakdown.promise;
        return new Response(JSON.stringify(v1Breakdown), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (input.endsWith("newseg02/breakdown.json")) {
        return new Response(JSON.stringify(v2Breakdown), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(remoteManifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const backend3 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(remoteManifestV1),
  });
  const storage3 = createKoeStorage({ backend: backend3 });
  const player3 = createVoicePlayer({ createPlayer: createMockAudioFactory().factory });
  const store3 = createEnStore({
    storage: storage3,
    voicePlayer: player3,
    networkClient: net3,
  });

  await store3.hydrate();
  store3.selectSegment(newId, { enterBlind: true });
  expect(store3.getState().loadingKeywordCheck).toBe(true);

  // Upgrade same segment from v1 -> v2 while v1 breakdown fetch is still pending
  await store3.syncSeedPackFromCdn("en/packs/2.0.0/manifest.json");
  await new Promise((r) => setTimeout(r, 15));
  expect(store3.getState().manifestVersion).toBe("2.0.0");
  expect(store3.getState().segments[0].keywordCheck?.questionZh).toBe(
    "V2 新版本问题",
  );

  // Now delayed v1 breakdown resolves -> MUST be discarded, leaving v2 intact
  gateV1Breakdown.resolve();
  await new Promise((r) => setTimeout(r, 15));
  expect(store3.getState().segments[0].keywordCheck?.questionZh).toBe(
    "V2 新版本问题",
  );
  expect(store3.getState().loadingKeywordCheck).toBe(false);
  store3.dispose();
  player3.dispose();
});

test("Regression R8: corrupt cache compare-and-delete never deletes concurrently written valid manifest or waveform", async () => {
  const validManifest = buildValidManifest(1);
  const seg0 = EN_SEED_SCRIPTS[0];

  // Part A: Direct `Promise.all([saveManifest(valid), readCachedManifest()])` against corrupt initial cache
  const backendM = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: "{corrupt-json",
  });
  const storageM = createKoeStorage({ backend: backendM });
  const loaderM = createEnSeedLoader({ storage: storageM });

  const [saveRes, readRes] = await Promise.all([
    loaderM.saveManifest(validManifest),
    loaderM.readCachedManifest(),
  ]);
  expect(saveRes.ok).toBe(true);
  const storedRaw = backendM.data.get(EN_SEED_STORAGE_KEYS.MANIFEST);
  expect(storedRaw).toBeDefined();
  expect(JSON.parse(storedRaw!)).toEqual(validManifest);
  expect(
    readRes.manifest === null ||
      readRes.manifest.version === validManifest.version,
  ).toBe(true);

  // Part B: Deterministic worst-case interleaving (read observes "{corrupt-json" first ->
  // saveManifest acquires lock & writes valid -> compare-and-delete runs after save & sees new value -> MUST NOT delete)
  const backendM2 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: "{corrupt-json",
  });
  const storageM2 = createKoeStorage({ backend: backendM2 });
  const loaderM2 = createEnSeedLoader({ storage: storageM2 });

  const holdLock = createDeferred<void>();
  const lockHolder = withEnStorageLock(storageM2, () => holdLock.promise);
  // readCachedManifest reads "{corrupt-json" immediately, then queues on lock for compare-and-delete
  const staleReadPromise = loaderM2.readCachedManifest();
  await Promise.resolve();
  // Overwrite raw key directly before releasing lock to simulate concurrent save landing first
  backendM2.data.set(
    EN_SEED_STORAGE_KEYS.MANIFEST,
    JSON.stringify(validManifest),
  );
  holdLock.resolve();
  await Promise.all([lockHolder, staleReadPromise]);

  expect(backendM2.data.has(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(true);
  expect(JSON.parse(backendM2.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!)).toEqual(
    validManifest,
  );

  // Part C: Same compare-and-delete guarantee for waveform cache
  const backendW = createMemoryBackend({
    [waveformCacheKey(seg0.id)]: "{corrupt-waveform",
  });
  const storageW = createKoeStorage({ backend: backendW });
  const loaderW = createEnSeedLoader({ storage: storageW });
  const validWf = {
    segmentId: seg0.id,
    barCount: 24,
    bars: Array.from({ length: 24 }, () => 0.5),
    audioDurationMs: 27000,
  };
  const wfIdentity = {
    assetPath: validManifest.segments[0].waveformPath!,
    manifestVersion: validManifest.version,
  };

  const [wfSaveRes] = await Promise.all([
    loaderW.saveCachedWaveform(validWf, wfIdentity),
    loaderW.readCachedWaveform(seg0.id, {
      expectedAssetPath: wfIdentity.assetPath,
      expectedManifestVersion: wfIdentity.manifestVersion,
    }),
  ]);
  expect(wfSaveRes.ok).toBe(true);
  expect(backendW.data.has(waveformCacheKey(seg0.id))).toBe(true);
  expect(
    await loaderW.readCachedWaveform(seg0.id, {
      expectedAssetPath: wfIdentity.assetPath,
      expectedManifestVersion: wfIdentity.manifestVersion,
    }),
  ).toEqual(validWf);
});

test("Regression R9: stale v1 hydrate() delayed on waveform read never rolls back newer v2 catalog or clears active v2 blind session", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const manifestV1 = buildValidManifest(1, {
    version: "1.0.0",
    hashPrefix: "v1h",
  });
  const manifestV2 = buildValidManifest(1, {
    version: "2.0.0",
    hashPrefix: "v2h",
  });

  const gateV1WaveformRead = createDeferred<void>();
  const waveformReadStarted = createDeferred<void>();
  let delayedFirstWaveformRead = false;
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  backend.beforeGet = async (key) => {
    if (key === waveformCacheKey(seg0.id) && !delayedFirstWaveformRead) {
      delayedFirstWaveformRead = true;
      waveformReadStarted.resolve();
      await gateV1WaveformRead.promise;
    }
  };
  const storage = createKoeStorage({ backend });
  const player = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const net = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const store = createEnStore({
    storage,
    voicePlayer: player,
    networkClient: net,
  });

  // 1. Start v1 hydrate() -> reads v1 manifest then stalls on waveform read
  const staleHydratePromise = store.hydrate();
  await waveformReadStarted.promise;
  expect(delayedFirstWaveformRead).toBe(true);

  // 2. syncSeedPackFromCdn() loads & applies v2 cleanly
  const syncRes = await store.syncSeedPackFromCdn("en/packs/2.0.0/manifest.json");
  expect(syncRes.ok).toBe(true);
  expect(store.getState().manifestVersion).toBe("2.0.0");

  // 3. Enter v2 blind listening and select self-rating
  store.selectSegment(seg0.id, { enterBlind: true });
  await store.setSelfRating("understood");
  expect(store.getState().currentSelfRating).toBe("understood");

  // 4. Release stale v1 hydrate() -> MUST NOT roll back manifestVersion to 1.0.0 or clear v2 self-rating!
  gateV1WaveformRead.resolve();
  await staleHydratePromise;

  expect(store.getState().hydrated).toBe(true);
  expect(store.getState().manifestVersion).toBe("2.0.0");
  expect(store.getState().stage).toBe("blind");
  expect(store.getState().currentSelfRating).toBe("understood");
  expect(store.getState().loadingSeedPack).toBe(false);
  store.dispose();
  player.dispose();
});

test("Regression R10: late v1 remote breakdown/waveform/word_timings responses never overwrite newer v2 offline caches", async () => {
  const newId = "en-99-edge-streaming";
  const remoteManifestV1 = buildRemoteNewSegmentManifest(newId);
  const remoteManifestV2: EnSeedPackManifest = {
    ...remoteManifestV1,
    version: "2.0.0",
    segments: [
      {
        ...remoteManifestV1.segments[0],
        audioPath: "en/newseg02/audio.m4a",
        breakdownPath: "en/newseg02/breakdown.json",
        waveformPath: "en/newseg02/waveform.json",
        timingsPath: "en/newseg02/word_timings.json",
      },
    ],
  };

  const v1Breakdown: EnBreakdownFile = {
    ...buildRemoteNewSegmentBreakdown(newId),
    keywordCheck: {
      questionZh: "V1 旧题（禁止覆盖 V2 缓存）",
      options: ["V1-A", "V1-B", "V1-C"],
      correctIndex: 0,
    },
  };
  const v2Breakdown: EnBreakdownFile = {
    ...buildRemoteNewSegmentBreakdown(newId),
    keywordCheck: {
      questionZh: "V2 离线保留题目",
      options: ["V2-A", "V2-B", "V2-C"],
      correctIndex: 2,
    },
  };

  const gateV1Breakdown = createDeferred<void>();
  const gateV1Waveform = createDeferred<void>();
  const gateV1Timings = createDeferred<void>();

  const v1Bars = Array.from({ length: 24 }, () => 0.25);
  const v2Bars = Array.from({ length: 24 }, () => 0.88);
  const makeRemoteTimings = (durationMs: number): EnWordTimingsFile => {
    const words: Array<{
      index: number;
      word: string;
      startMs: number;
      endMs: number;
      sentenceIndex: number;
    }> = [];
    let idx = 0;
    for (let s = 0; s < v1Breakdown.sentences.length; s += 1) {
      for (const tok of tokenizeWords(v1Breakdown.sentences[s])) {
        words.push({
          index: idx,
          word: tok,
          startMs: idx * 100,
          endMs: idx * 100 + 80,
          sentenceIndex: s,
        });
        idx += 1;
      }
    }
    return {
      segmentId: newId,
      alignedOnFormat: "m4a",
      audioDurationMs: Math.max(durationMs, idx * 100 + 100),
      words,
    };
  };
  const v1Timings = makeRemoteTimings(10_000);
  const v2Timings = makeRemoteTimings(26_000);

  const net = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.endsWith("newseg01/breakdown.json")) {
        await gateV1Breakdown.promise;
        return new Response(JSON.stringify(v1Breakdown), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (input.endsWith("newseg02/breakdown.json")) {
        return new Response(JSON.stringify(v2Breakdown), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (input.endsWith("newseg01/waveform.json")) {
        await gateV1Waveform.promise;
        return new Response(
          JSON.stringify({
            segmentId: newId,
            barCount: 24,
            bars: v1Bars,
            audioDurationMs: 26000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (input.endsWith("newseg02/waveform.json")) {
        return new Response(
          JSON.stringify({
            segmentId: newId,
            barCount: 24,
            bars: v2Bars,
            audioDurationMs: 26000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (input.endsWith("newseg01/word_timings.json")) {
        await gateV1Timings.promise;
        return new Response(JSON.stringify(v1Timings), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (input.endsWith("newseg02/word_timings.json")) {
        return new Response(JSON.stringify(v2Timings), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(remoteManifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(remoteManifestV1),
  });
  const storage = createKoeStorage({ backend });
  const player = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const store1 = createEnStore({
    storage,
    voicePlayer: player,
    networkClient: net,
  });

  // 1. Hydrate v1 and start v1 breakdown + waveform + timings fetches (all delayed)
  await store1.hydrate();
  const v1Seg = store1.getState().segments[0];
  store1.selectSegment(newId, { enterBlind: true });
  const lateV1WaveformPromise = store1.seedLoader.resolveSegmentWaveform(v1Seg, {
    fetchIfMissing: true,
  });
  const lateV1TimingsPromise = store1.seedLoader.resolveSegmentWordTimings(v1Seg, {
    fetchIfMissing: true,
  });

  // 2. Upgrade to v2 and cache v2 breakdown + waveform + word_timings
  await store1.syncSeedPackFromCdn("en/packs/2.0.0/manifest.json");
  await new Promise((r) => setTimeout(r, 15));
  const v2Seg = store1.getState().segments[0];
  expect(v2Seg.keywordCheck?.questionZh).toBe("V2 离线保留题目");

  await store1.seedLoader.resolveSegmentWaveform(v2Seg, { fetchIfMissing: true });
  await store1.seedLoader.resolveSegmentWordTimings(v2Seg, {
    fetchIfMissing: true,
  });

  // Verify v2 envelopes are stored before releasing stale v1 responses
  expect(JSON.parse(backend.data.get(breakdownCacheKey(newId))!).manifestVersion).toBe("2.0.0");
  expect(JSON.parse(backend.data.get(waveformCacheKey(newId))!).manifestVersion).toBe("2.0.0");
  expect(JSON.parse(backend.data.get(timingsCacheKey(newId))!).manifestVersion).toBe("2.0.0");

  // 3. Release all delayed v1 responses -> manifest guard MUST reject writing stale v1 envelopes
  gateV1Breakdown.resolve();
  gateV1Waveform.resolve();
  gateV1Timings.resolve();
  await Promise.all([lateV1WaveformPromise, lateV1TimingsPromise]);
  await new Promise((r) => setTimeout(r, 15));

  expect(JSON.parse(backend.data.get(breakdownCacheKey(newId))!).manifestVersion).toBe("2.0.0");
  expect(JSON.parse(backend.data.get(waveformCacheKey(newId))!).manifestVersion).toBe("2.0.0");
  expect(JSON.parse(backend.data.get(timingsCacheKey(newId))!).manifestVersion).toBe("2.0.0");

  // 4. Dispose and recreate offline Store -> MUST still read v2 breakdown, waveform, and word_timings!
  store1.dispose();
  const offlineStore = createEnStore({
    storage,
    voicePlayer: player,
    networkClient: createNetworkClient({ isOnline: () => false }),
  });
  await offlineStore.hydrate();
  const offlineSeg = offlineStore.getState().segments[0];
  expect(offlineStore.getState().manifestVersion).toBe("2.0.0");
  expect(offlineSeg.keywordCheck?.questionZh).toBe("V2 离线保留题目");
  expect(offlineSeg.waveformBars).toEqual(v2Bars);
  const offlineTimings = await offlineStore.seedLoader.resolveSegmentWordTimings(
    offlineSeg,
  );
  expect(offlineTimings?.audioDurationMs).toBe(26_000);

  offlineStore.dispose();
  player.dispose();
});

test("Regression R11: delayed quota failure or late success from segment A never mutates segment B's quotaNotice", async () => {
  const segA = EN_SEED_SCRIPTS[0];
  const segB = EN_SEED_SCRIPTS[1];

  // Part A: Delayed quota failure on A after switching to unanswered B must NOT show error on B
  const backendFail = createMemoryBackend();
  const gateWriteA = createDeferred<void>();
  let heldA = false;
  backendFail.beforeSet = async (key) => {
    if (key === EN_BLIND_PROGRESS_STORAGE_KEY && !heldA) {
      heldA = true;
      await gateWriteA.promise;
    }
  };
  backendFail.failQuotaOnKeys.add(EN_BLIND_PROGRESS_STORAGE_KEY);

  const storageFail = createKoeStorage({ backend: backendFail });
  const playerFail = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeFail = createEnStore({
    storage: storageFail,
    voicePlayer: playerFail,
  });
  await storeFail.hydrate();

  storeFail.selectSegment(segA.id, { enterBlind: true });
  await storeFail.setSelfRating("partial");
  const delayedFailA = storeFail.selectKeywordChoice(0);

  // Switch to unanswered segment B before A's quota failure resolves
  storeFail.selectSegment(segB.id, { enterBlind: true });
  expect(storeFail.getState().quotaNotice).toBeNull();

  gateWriteA.resolve();
  await delayedFailA;

  // Unanswered segment B MUST NOT display A's "本段记录未能保存" quota notice
  expect(storeFail.getState().selectedSegmentId).toBe(segB.id);
  expect(storeFail.getState().quotaNotice).toBeNull();
  expect(storeFail.getState().lastBlindOutcome).toBeNull();
  storeFail.dispose();
  playerFail.dispose();

  // Part B: Delayed success on A followed by quota failure on B preserves A in records and surfaces quotaNotice strictly on B
  const backendMix = createMemoryBackend();
  const gateWriteASuccess = createDeferred<void>();
  let writeSeq = 0;
  backendMix.beforeSet = async (key) => {
    if (key === EN_BLIND_PROGRESS_STORAGE_KEY) {
      writeSeq += 1;
      if (writeSeq === 1) {
        await gateWriteASuccess.promise;
      } else if (writeSeq === 2) {
        backendMix.failQuotaOnKeys.add(EN_BLIND_PROGRESS_STORAGE_KEY);
      }
    }
  };
  const storageMix = createKoeStorage({ backend: backendMix });
  const playerMix = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeMix = createEnStore({
    storage: storageMix,
    voicePlayer: playerMix,
  });
  await storeMix.hydrate();

  storeMix.selectSegment(segA.id, { enterBlind: true });
  await storeMix.setSelfRating("understood");
  const delayedSuccessA = storeMix.selectKeywordChoice(0);

  // Switch to B and trigger quota failure on B (queues behind A's write lock)
  storeMix.selectSegment(segB.id, { enterBlind: true });
  await storeMix.setSelfRating("fuzzy");
  const queuedFailB = storeMix.selectKeywordChoice(1);

  gateWriteASuccess.resolve();
  await Promise.all([delayedSuccessA, queuedFailB]);

  expect(storeMix.getState().selectedSegmentId).toBe(segB.id);
  expect(storeMix.getState().progressRecords[segA.id]).toBeDefined();
  expect(storeMix.getState().progressRecords[segB.id]).toBeUndefined();
  expect(storeMix.getState().quotaNotice).toContain("ERR_NSH_QUOTA_EXCEEDED");
  storeMix.dispose();
  playerMix.dispose();
});

test("Regression R9.1: out-of-order CDN syncs never overwrite newer manifest in Storage, and later-started hydrate() never blocks earlier remote sync", async () => {
  const manifestV1 = buildValidManifest(1, {
    version: "1.0.0",
    hashPrefix: "v1cdn",
  });
  const manifestV2 = buildValidManifest(1, {
    version: "2.0.0",
    hashPrefix: "v2cdn",
  });

  // --- Scenario A: Two CDN syncs finish out of order (v1 delayed -> v2 completes -> release v1) ---
  const gateV1Fetch = createDeferred<void>();
  const v1FetchStarted = createDeferred<void>();
  const netA = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.includes("1.0.0")) {
        v1FetchStarted.resolve();
        await gateV1Fetch.promise;
        return new Response(JSON.stringify(manifestV1), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backendA = createMemoryBackend();
  const storageA = createKoeStorage({ backend: backendA });
  const playerA = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeA = createEnStore({
    storage: storageA,
    voicePlayer: playerA,
    networkClient: netA,
  });

  const v1SyncPromise = storeA.syncSeedPackFromCdn("en/packs/1.0.0/manifest.json");
  await v1FetchStarted.promise;

  // v2 sync completes cleanly first
  const v2Res = await storeA.syncSeedPackFromCdn("en/packs/2.0.0/manifest.json");
  expect(v2Res.ok).toBe(true);
  expect(storeA.getState().manifestVersion).toBe("2.0.0");
  expect(JSON.parse(backendA.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version).toBe("2.0.0");

  // Now release delayed v1 response -> MUST be rejected as superseded & NEVER overwrite Storage!
  gateV1Fetch.resolve();
  const v1Res = await v1SyncPromise;
  expect(v1Res.ok).toBe(false);
  if (!v1Res.ok) {
    expect(v1Res.reason).toBe("superseded");
  }
  expect(storeA.getState().manifestVersion).toBe("2.0.0");
  expect(JSON.parse(backendA.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version).toBe("2.0.0");

  // Dispose and recreate offline Store -> MUST still load v2 ("2.0.0"), never downgraded to v1
  storeA.dispose();
  const offlineStoreA = createEnStore({
    storage: storageA,
    voicePlayer: playerA,
    networkClient: createNetworkClient({ isOnline: () => false }),
  });
  await offlineStoreA.hydrate();
  expect(offlineStoreA.getState().manifestVersion).toBe("2.0.0");
  offlineStoreA.dispose();
  playerA.dispose();

  // --- Scenario B: Remote v2 sync starts FIRST and stalls -> ensureHydrated() reads local v1 -> release v2 ---
  const gateV2Fetch = createDeferred<void>();
  const v2FetchStarted = createDeferred<void>();
  const netB = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => {
      v2FetchStarted.resolve();
      await gateV2Fetch.promise;
      return new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backendB = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  const storageB = createKoeStorage({ backend: backendB });
  const playerB = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeB = createEnStore({
    storage: storageB,
    voicePlayer: playerB,
    networkClient: netB,
  });

  // Start remote v2 sync FIRST
  const remoteV2Promise = storeB.syncSeedPackFromCdn("en/packs/2.0.0/manifest.json");
  await v2FetchStarted.promise;

  // Start local ensureHydrated() SECOND -> reads local v1 cache cleanly
  await storeB.ensureHydrated();
  expect(storeB.getState().manifestVersion).toBe("1.0.0");

  // Release remote v2 sync -> MUST commit to Storage AND update live Store to 2.0.0!
  gateV2Fetch.resolve();
  const remoteV2Res = await remoteV2Promise;
  expect(remoteV2Res.ok).toBe(true);
  expect(JSON.parse(backendB.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version).toBe("2.0.0");
  expect(storeB.getState().manifestVersion).toBe("2.0.0");
  storeB.dispose();
  playerB.dispose();
});

test("Regression R11.1: catalog replacement via applyCatalog() clears previous segment's stale quotaNotice", async () => {
  const segA = EN_SEED_SCRIPTS[0];
  const remoteIdB = "en-99-edge-streaming";
  const manifestOnlyB = buildRemoteNewSegmentManifest(remoteIdB);

  const backend = createMemoryBackend();
  backend.failQuotaOnKeys.add(EN_BLIND_PROGRESS_STORAGE_KEY);
  const storage = createKoeStorage({ backend });
  const player = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const net = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.endsWith("breakdown.json")) {
        return new Response(
          JSON.stringify(buildRemoteNewSegmentBreakdown(remoteIdB)),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(manifestOnlyB), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const store = createEnStore({ storage, voicePlayer: player, networkClient: net });
  await store.hydrate();

  // Trigger ERR_NSH_QUOTA_EXCEEDED on segment A
  store.selectSegment(segA.id, { enterBlind: true });
  await store.setSelfRating("partial");
  await store.selectKeywordChoice(0);
  expect(store.getState().quotaNotice).toContain("ERR_NSH_QUOTA_EXCEEDED");

  // Storage recovers, then sync new catalog containing ONLY segment B
  backend.failQuotaOnKeys.clear();
  const syncRes = await store.syncSeedPackFromCdn("en/packs/1.0.0/only-b/manifest.json");
  expect(syncRes.ok).toBe(true);

  expect(store.getState().selectedSegmentId).toBe(remoteIdB);
  expect(store.getState().quotaNotice).toBeNull();
  store.dispose();
  player.dispose();
});

test("PR-C4: EN_PRODUCTION_MANIFEST_PATH is exported and createEnSeedLoader keeps manifestPath optional by default", async () => {
  expect(EN_PRODUCTION_MANIFEST_PATH).toBe(
    "en/packs/1.0.0/4f576ddff5086f946a5df5ca8083c0cd/manifest.json",
  );

  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  let fetchCalls = 0;
  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify(buildValidManifest(1)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const loaderWithoutPath = createEnSeedLoader({ storage, networkClient });
  expect(loaderWithoutPath.hasConfiguredManifestPath()).toBe(false);
  const res = await loaderWithoutPath.fetchAndCacheManifest();
  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.reason).toBe("unconfigured");
  }
  expect(fetchCalls).toBe(0);
});

test("PR-C4 UI: EnWorkspace auto-syncs configured manifestPath once across mobile <-> desktop resizes and ignores late response after EN -> JA unmount", async () => {
  const harnessUrl =
    "https://koe-cdn.eruoo.dev/en/packs/1.0.0/harness-auto-sync/manifest.json";
  const remoteManifest = buildValidManifest(2, {
    version: "1.0.0",
    hashPrefix: "autosync",
  });

  // --- Part A: Auto-sync upgrades builtin -> manifest and mobile <-> desktop resizes issue strictly 1 request ---
  let manifestFetchCount = 0;
  const app = await open("./__fixtures__/EnAutoSyncHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: {
      settings: JSON.stringify({
        activeChannel: "en",
        themePreference: "light",
        syncApiUrl: "https://koe-api.eruoo.dev",
        syncToken: "",
        whisperPauseEnabled: true,
      }),
    },
    network: {
      [`GET ${harnessUrl}`]: (req) => {
        manifestFetchCount += 1;
        const headerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
        expect(headerKeys.includes("authorization")).toBe(false);
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: remoteManifest,
        };
      },
    },
  });

  await app.waitFor("id:en-home-view");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("音频就绪 · 0.85x / 1.0x 原调")),
  );
  expect(manifestFetchCount).toBe(1);
  expect(app.storage()[EN_SEED_STORAGE_KEYS.MANIFEST]).toBeDefined();

  // Resize mobile -> desktop -> mobile sharing the same EnStore -> MUST NOT re-fetch manifest!
  await app.setViewport(1024, 768);
  expect(app.shows("id:en-home-view")).toBe(true);
  expect(app.shows("id:en-sidebar-extra")).toBe(true);
  await app.setViewport(390, 844);
  expect(app.shows("id:en-home-view")).toBe(true);
  await app.wait(30);
  expect(manifestFetchCount).toBe(1);

  const manifestRequests = app
    .requests()
    .filter((r) => r.url === harnessUrl && r.method === "GET");
  expect(manifestRequests).toHaveLength(1);

  // --- Part B: Channel switch EN -> JA disposes offline store; switching back JA -> EN creates fresh store and syncs ---
  let secondAppOnline = false;
  let secondAppFetches = 0;
  const appChannelCycle = await open("./__fixtures__/EnAutoSyncHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    network: {
      [`GET ${harnessUrl}`]: () => {
        secondAppFetches += 1;
        if (!secondAppOnline) {
          return { status: 503, body: { error: "offline" } };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: remoteManifest,
        };
      },
    },
  });

  // First entry to EN while offline -> degrades smoothly to builtin 36 scripts
  await appChannelCycle.press("id:channel-tab-en");
  await appChannelCycle.waitFor("id:en-home-view");
  expect(secondAppFetches).toBe(1);
  expect(appChannelCycle.texts().join(" ")).toContain("内置种子包 · 静音可练");

  // Switch EN -> JA -> unmounts ENWorkspace & disposes the failed EnStore
  await appChannelCycle.press("id:channel-tab-ja");
  await appChannelCycle.waitFor("id:ja-workspace");
  expect(appChannelCycle.shows("id:en-workspace")).toBe(false);

  // Network recovers -> switch JA -> EN creates a fresh EnStore and auto-syncs cleanly
  secondAppOnline = true;
  await appChannelCycle.press("id:channel-tab-en");
  await appChannelCycle.waitFor("id:en-home-view");
  await appChannelCycle.waitUntil(() =>
    appChannelCycle
      .texts()
      .some((t) => t.includes("音频就绪 · 0.85x / 1.0x 原调")),
  );
  expect(secondAppFetches).toBe(2);
});

test("PR-C4 store: offline failure degrades silently, allows 1-time retry without storms, preserves active playback, and respects monotonic watermark with manual sync", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const manifestV1 = buildValidManifest(2, {
    version: "1.0.0",
    hashPrefix: "bgv1",
  });
  const manifestV2 = buildValidManifest(2, {
    version: "2.0.0",
    hashPrefix: "manv2",
  });

  // --- Case 1: Initial offline/network failure -> silent fallback, loadingSeedPack=false, 1-time retry without storm ---
  let online = false;
  let fetchAttempts = 0;
  const netRetry = createNetworkClient({
    isOnline: () => online,
    fetchFn: async () => {
      fetchAttempts += 1;
      return new Response(JSON.stringify(manifestV1), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backend1 = createMemoryBackend();
  const storage1 = createKoeStorage({ backend: backend1 });
  const mockAudio1 = createMockAudioFactory();
  const player1 = createVoicePlayer({ createPlayer: mockAudio1.factory });
  const store1 = createEnStore({
    storage: storage1,
    voicePlayer: player1,
    networkClient: netRetry,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store1.ensureHydrated();
  const firstSync = await store1.ensureRemoteSeedPackSynced();
  expect(firstSync).toBe(false);
  expect(store1.getState().loadingSeedPack).toBe(false);
  expect(store1.getState().seedSource).toBe("builtin");
  expect(store1.getState().segments).toHaveLength(36);
  expect(store1.getState().quotaNotice).toBeNull();
  expect(store1.getState().audioNotice).toBeNull();

  // Remount-style repeat call (without retryIfBuiltin) must NOT retry
  online = true;
  expect(await store1.ensureRemoteSeedPackSynced()).toBe(false);
  expect(fetchAttempts).toBe(0);

  // Entering blind while still builtin & network back triggers the 1-time retry and upgrades to manifest
  store1.selectSegment(seg0.id, { enterBlind: true });
  await new Promise((r) => setTimeout(r, 15));
  expect(fetchAttempts).toBe(1);
  expect(store1.getState().seedSource).toBe("manifest");
  expect(store1.getState().segments[0].hasRemoteAudio).toBe(true);
  expect(store1.getState().loadingSeedPack).toBe(false);

  // Further calls after success never re-fetch
  expect(await store1.ensureRemoteSeedPackSynced({ retryIfBuiltin: true })).toBe(
    true,
  );
  expect(fetchAttempts).toBe(1);
  store1.dispose();
  player1.dispose();

  // --- Case 2: Persistent HTTP 500 -> initial attempt + 1 retry max, zero request storm on repeated Play clicks ---
  let stormAttempts = 0;
  const net500 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => {
      stormAttempts += 1;
      return new Response("upstream failure", { status: 503 });
    },
  });
  const storage2 = createKoeStorage({ backend: createMemoryBackend() });
  const player2 = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const store2 = createEnStore({
    storage: storage2,
    voicePlayer: player2,
    networkClient: net500,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store2.ensureHydrated();
  expect(await store2.ensureRemoteSeedPackSynced()).toBe(false);
  expect(stormAttempts).toBe(1);
  expect(store2.getState().loadingSeedPack).toBe(false);

  store2.selectSegment(seg0.id, { enterBlind: true });
  await new Promise((r) => setTimeout(r, 15));
  expect(stormAttempts).toBe(2);

  // Repeated togglePlayPause() while still failing must NOT trigger any further requests
  await store2.togglePlayPause();
  await store2.togglePlayPause();
  await store2.togglePlayPause();
  expect(stormAttempts).toBe(2);
  expect(store2.getState().loadingSeedPack).toBe(false);
  expect(store2.getState().seedSource).toBe("builtin");
  store2.dispose();
  player2.dispose();

  // --- Case 3: Concurrency with manual syncSeedPackFromCdn() obeys monotonic manifestSyncSeq ---
  const gateBgV1 = createDeferred<void>();
  const bgV1Started = createDeferred<void>();
  const netRace = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.includes(EN_PRODUCTION_MANIFEST_PATH)) {
        bgV1Started.resolve();
        await gateBgV1.promise;
        return new Response(JSON.stringify(manifestV1), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backend3 = createMemoryBackend();
  const storage3 = createKoeStorage({ backend: backend3 });
  const player3 = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const store3 = createEnStore({
    storage: storage3,
    voicePlayer: player3,
    networkClient: netRace,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store3.ensureHydrated();
  const bgSyncPromise = store3.ensureRemoteSeedPackSynced();
  await bgV1Started.promise;

  // Manual sync finishes FIRST with v2.0.0
  const manualRes = await store3.syncSeedPackFromCdn(
    "en/packs/2.0.0/manual/manifest.json",
  );
  expect(manualRes.ok).toBe(true);
  expect(store3.getState().manifestVersion).toBe("2.0.0");

  // Delayed background v1 resolves -> MUST be superseded and NEVER overwrite v2 in Storage or Store!
  gateBgV1.resolve();
  const bgOutcome = await bgSyncPromise;
  expect(bgOutcome).toBe(false);
  expect(store3.getState().manifestVersion).toBe("2.0.0");
  expect(store3.getState().loadingSeedPack).toBe(false);
  expect(
    JSON.parse(backend3.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("2.0.0");
  store3.dispose();
  player3.dispose();

  // --- Case 4: Background sync with rotated manifest NEVER interrupts active EN audio playback ---
  const gateBgUpgrade = createDeferred<void>();
  const bgUpgradeStarted = createDeferred<void>();
  const netUpgrade = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => {
      bgUpgradeStarted.resolve();
      await gateBgUpgrade.promise;
      return new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backend4 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  const storage4 = createKoeStorage({ backend: backend4 });
  const mockAudio4 = createMockAudioFactory();
  const player4 = createVoicePlayer({ createPlayer: mockAudio4.factory });
  const store4 = createEnStore({
    storage: storage4,
    voicePlayer: player4,
    networkClient: netUpgrade,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store4.ensureHydrated();
  expect(store4.getState().manifestVersion).toBe("1.0.0");

  const bgUpgradePromise = store4.ensureRemoteSeedPackSynced();
  await bgUpgradeStarted.promise;

  // User starts playing v1 audio while background sync is in flight
  store4.selectSegment(seg0.id, { enterBlind: true });
  await store4.togglePlayPause();
  expect(store4.getState().playbackState).toBe("playing");
  expect(mockAudio4.records).toHaveLength(1);
  expect(mockAudio4.records[0].disposed).toBe(false);

  // Background v2 arrives -> persisted to storage, but active v1 playback MUST NOT be interrupted!
  gateBgUpgrade.resolve();
  expect(await bgUpgradePromise).toBe(true);
  expect(store4.getState().playbackState).toBe("playing");
  expect(mockAudio4.records[0].disposed).toBe(false);
  expect(
    JSON.parse(backend4.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("2.0.0");

  // Once user safely returns to home, deferred v2 catalog applies cleanly
  store4.returnToHome();
  expect(store4.getState().manifestVersion).toBe("2.0.0");
  expect(store4.getState().segments[0].audioUrl).toContain("/en/manv201/audio.m4a");
  store4.dispose();
  player4.dispose();

  // --- Case 5: Disposing store while background manifest fetch is in flight aborts and ignores late response ---
  const gateDisposeLate = createDeferred<void>();
  const disposeFetchStarted = createDeferred<void>();
  let observedAbort = false;
  const netDispose = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_input, init) => {
      init?.signal?.addEventListener("abort", () => {
        observedAbort = true;
      });
      disposeFetchStarted.resolve();
      // Intentionally resolve late even after signal aborts to verify post-dispose guards
      await gateDisposeLate.promise;
      return new Response(JSON.stringify(manifestV1), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backend5 = createMemoryBackend();
  const storage5 = createKoeStorage({ backend: backend5 });
  const player5 = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const store5 = createEnStore({
    storage: storage5,
    voicePlayer: player5,
    networkClient: netDispose,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store5.ensureHydrated();
  let stateEmissionsAfterDispose = 0;
  let isDisposed = false;
  store5.subscribe(() => {
    if (isDisposed) {
      stateEmissionsAfterDispose += 1;
    }
  });

  const inFlightBeforeDispose = store5.ensureRemoteSeedPackSynced();
  await disposeFetchStarted.promise;

  // Unmount / switch to JA -> disposes store while fetch is pending
  isDisposed = true;
  store5.dispose();
  expect(observedAbort).toBe(true);

  // Release delayed response -> MUST be completely ignored without polluting Storage or Store state
  gateDisposeLate.resolve();
  expect(await inFlightBeforeDispose).toBe(false);
  expect(stateEmissionsAfterDispose).toBe(0);
  expect(store5.getState().seedSource).toBe("builtin");
  expect(backend5.data.has(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(false);
  player5.dispose();
});

test("PR-C4 Fix R1: re-hydration after earlier read failure preserves active v1 playback and deferred v2 pending catalog", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const manifestV1 = buildValidManifest(2, {
    version: "1.0.0",
    hashPrefix: "r1v1",
  });
  const manifestV2 = buildValidManifest(2, {
    version: "2.0.0",
    hashPrefix: "r1v2",
  });
  const savedSnap = makeEnVocabSnapshot("slices", false, 1);

  let failKeys = true;
  const rawData = new Map<string, string>([
    [EN_SEED_STORAGE_KEYS.MANIFEST, JSON.stringify(manifestV1)],
    [
      cardBucketKey(savedSnap.entity_id),
      JSON.stringify({ [savedSnap.entity_id]: savedSnap }),
    ],
  ]);
  const backend: StorageBackend = {
    async getItem(key: string) {
      return rawData.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      rawData.set(key, value);
    },
    async removeItem(key: string) {
      rawData.delete(key);
    },
    async keys() {
      if (failKeys) {
        const err = new Error("Simulated transient keys() failure");
        (err as Error & { code: string }).code = "ERR_TRANSIENT_IO";
        throw err;
      }
      return Array.from(rawData.keys());
    },
    async clear() {
      rawData.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const mockAudio = createMockAudioFactory();
  const player = createVoicePlayer({ createPlayer: mockAudio.factory });
  const net = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const store = createEnStore({
    storage,
    voicePlayer: player,
    networkClient: net,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  // 1. Initial hydrate fails vocab keys() read -> hydrated remains false, but v1 catalog loads
  await store.ensureHydrated();
  expect(store.getState().hydrated).toBe(false);
  expect(store.getState().manifestVersion).toBe("1.0.0");

  // 2. User starts playing v1 audio in blind stage
  store.selectSegment(seg0.id, { enterBlind: true });
  await store.togglePlayPause();
  expect(store.getState().playbackState).toBe("playing");
  expect(mockAudio.records).toHaveLength(1);
  expect(mockAudio.records[0].disposed).toBe(false);

  // 3. Storage heals & background sync persists v2 and defers it into pendingBackgroundCatalog
  failKeys = false;
  expect(await store.ensureRemoteSeedPackSynced()).toBe(true);
  expect(store.getState().manifestVersion).toBe("1.0.0");
  expect(store.getState().playbackState).toBe("playing");
  expect(mockAudio.records[0].disposed).toBe(false);
  expect(JSON.parse(rawData.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version).toBe(
    "2.0.0",
  );

  // 4. Re-hydration runs while v1 audio is STILL playing -> MUST recover hydrated/vocab WITHOUT interrupting playback!
  await store.ensureHydrated();
  expect(store.getState().hydrated).toBe(true);
  expect(store.getState().vocabCount).toBe(1);
  expect(store.getState().manifestVersion).toBe("1.0.0");
  expect(store.getState().playbackState).toBe("playing");
  expect(mockAudio.records[0].disposed).toBe(false);

  // 5. Leaving active session consumes the deferred v2 catalog cleanly
  store.returnToHome();
  expect(store.getState().manifestVersion).toBe("2.0.0");
  expect(store.getState().segments[0].audioUrl).toContain("/en/r1v201/audio.m4a");
  store.dispose();
  player.dispose();
});

test("PR-C4 Fix R2: goToNextSegment and selectSegment consume deferred manifest at session boundaries without disrupting in-place reselect or regressing manual watermark", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const seg1 = EN_SEED_SCRIPTS[1];
  const seg2 = EN_SEED_SCRIPTS[2];
  const manifestV1 = buildValidManifest(3, {
    version: "1.0.0",
    hashPrefix: "r2v1",
  });
  const manifestV2 = buildValidManifest(3, {
    version: "2.0.0",
    hashPrefix: "r2v2",
  });
  const manifestV3 = buildValidManifest(3, {
    version: "3.0.0",
    hashPrefix: "r2v3",
  });

  // --- Part A: Reveal -> goToNextSegment() immediately applies deferred v1 manifest ---
  const gateBg = createDeferred<void>();
  const bgStarted = createDeferred<void>();
  const netA = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => {
      bgStarted.resolve();
      await gateBg.promise;
      return new Response(JSON.stringify(manifestV1), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const storageA = createKoeStorage({ backend: createMemoryBackend() });
  const playerA = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeA = createEnStore({
    storage: storageA,
    voicePlayer: playerA,
    networkClient: netA,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await storeA.ensureHydrated();
  expect(storeA.getState().seedSource).toBe("builtin");

  const bgPromise = storeA.ensureRemoteSeedPackSynced();
  await bgStarted.promise;

  // User completes Step 1 on builtin seg0 and enters reveal_ready
  storeA.selectSegment(seg0.id, { enterBlind: true });
  await storeA.setSelfRating("understood");
  await storeA.selectKeywordChoice(0);
  expect(await storeA.enterRevealStep()).toBe(true);
  expect(storeA.getState().stage).toBe("reveal_ready");

  // Background v1 manifest resolves while in reveal_ready -> deferred cleanly
  gateBg.resolve();
  expect(await bgPromise).toBe(true);
  expect(storeA.getState().stage).toBe("reveal_ready");
  expect(storeA.getState().seedSource).toBe("builtin");

  // In-place re-selection of same active segment without enterBlind must NOT disrupt reveal_ready
  storeA.selectSegment(seg0.id);
  expect(storeA.getState().stage).toBe("reveal_ready");
  expect(storeA.getState().seedSource).toBe("builtin");

  // Direct "下一段" (goToNextSegment) from reveal_ready immediately consumes deferred v1 manifest!
  storeA.goToNextSegment();
  expect(storeA.getState().stage).toBe("blind");
  expect(storeA.getState().selectedSegmentId).toBe(seg1.id);
  expect(storeA.getState().seedSource).toBe("manifest");
  expect(storeA.getState().manifestVersion).toBe("1.0.0");
  expect(storeA.getSelectedSegment()?.hasRemoteAudio).toBe(true);
  expect(storeA.getSelectedSegment()?.audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/r2v102/audio.m4a",
  );
  storeA.dispose();
  playerA.dispose();

  // --- Part B: selectSegment switch consumes deferred v2, and manual v3 watermark never regresses ---
  const gateBgV2 = createDeferred<void>();
  const bgV2Started = createDeferred<void>();
  const netB = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.includes("v3")) {
        return new Response(JSON.stringify(manifestV3), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      bgV2Started.resolve();
      await gateBgV2.promise;
      return new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const backendB = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  const storageB = createKoeStorage({ backend: backendB });
  const playerB = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const storeB = createEnStore({
    storage: storageB,
    voicePlayer: playerB,
    networkClient: netB,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await storeB.ensureHydrated();
  const bgV2Promise = storeB.ensureRemoteSeedPackSynced();
  await bgV2Started.promise;

  storeB.selectSegment(seg0.id, { enterBlind: true });
  await storeB.setSelfRating("partial");
  await storeB.selectKeywordChoice(0);
  expect(await storeB.enterRevealStep()).toBe(true);

  gateBgV2.resolve();
  expect(await bgV2Promise).toBe(true);
  expect(storeB.getState().manifestVersion).toBe("1.0.0");

  // Switching to seg2 via selectSegment consumes deferred v2 cleanly
  storeB.selectSegment(seg2.id, { enterBlind: true });
  expect(storeB.getState().selectedSegmentId).toBe(seg2.id);
  expect(storeB.getState().manifestVersion).toBe("2.0.0");
  expect(storeB.getSelectedSegment()?.audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/r2v203/audio.m4a",
  );

  // Manual v3 sync advances watermark -> subsequent goToNextSegment stays on v3 (never rolls back)
  const v3Res = await storeB.syncSeedPackFromCdn("en/packs/3.0.0/v3/manifest.json");
  expect(v3Res.ok).toBe(true);
  expect(storeB.getState().manifestVersion).toBe("3.0.0");
  storeB.goToNextSegment();
  expect(storeB.getState().manifestVersion).toBe("3.0.0");
  storeB.dispose();
  playerB.dispose();
});

test("PR-C4 Fix R4: dispose during storage budget read inside withEnStorageLock aborts before writeJsonSafe and never advances committedSeq", async () => {
  const manifestV1 = buildValidManifest(1, {
    version: "1.0.0",
    hashPrefix: "r4aborted",
  });
  const manifestV2 = buildValidManifest(1, {
    version: "2.0.0",
    hashPrefix: "r4next",
  });

  const budgetReadEntered = createDeferred<void>();
  const budgetReadGate = createDeferred<void>();
  let manifestSetCalls = 0;
  let manifestGetCalls = 0;

  const backend = createMemoryBackend();
  backend.beforeGet = async (key) => {
    if (key === EN_SEED_STORAGE_KEYS.MANIFEST) {
      manifestGetCalls += 1;
      // Call #1 is hydrate()'s readCachedManifest(); Call #2 is fetchAndCacheManifest()'s budget getRaw() inside withEnStorageLock
      if (manifestGetCalls === 2) {
        budgetReadEntered.resolve();
        await budgetReadGate.promise;
      }
    }
  };
  backend.beforeSet = async (key) => {
    if (key === EN_SEED_STORAGE_KEYS.MANIFEST) {
      manifestSetCalls += 1;
    }
  };

  const storage = createKoeStorage({ backend });
  const player = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const net1 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      new Response(JSON.stringify(manifestV1), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const store = createEnStore({
    storage,
    voicePlayer: player,
    networkClient: net1,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store.ensureHydrated();
  expect(manifestGetCalls).toBe(1);

  const syncPromise = store.ensureRemoteSeedPackSynced();
  await budgetReadEntered.promise;

  // Dispose happens right inside the budget-read await gap before writeJsonSafe()!
  store.dispose();
  budgetReadGate.resolve();

  expect(await syncPromise).toBe(false);
  expect(manifestSetCalls).toBe(0);
  expect(backend.data.has(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(false);

  // Confirm committedSeq was not polluted: a subsequent fetch on the same storage commits cleanly
  const net2 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const loader2 = createEnSeedLoader({
    storage,
    networkClient: net2,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });
  const followUpRes = await loader2.fetchAndCacheManifest();
  expect(followUpRes.ok).toBe(true);
  expect(manifestSetCalls).toBe(1);
  expect(
    JSON.parse(backend.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("2.0.0");
  player.dispose();
});

test("PR-C4 Fix R5: aborting during writeJsonSafe still advances committedSeq so an earlier delayed v1 response cannot overwrite persisted v2", async () => {
  const manifestV1 = buildValidManifest(1, {
    version: "1.0.0",
    hashPrefix: "r5oldv1",
  });
  const manifestV2 = buildValidManifest(1, {
    version: "2.0.0",
    hashPrefix: "r5newv2",
  });

  const v1FetchStarted = createDeferred<void>();
  const v1FetchGate = createDeferred<void>();
  const v2SetStarted = createDeferred<void>();
  const v2SetGate = createDeferred<void>();
  let heldFirstManifestWrite = false;

  const backend = createMemoryBackend();
  backend.beforeSet = async (key) => {
    if (key === EN_SEED_STORAGE_KEYS.MANIFEST && !heldFirstManifestWrite) {
      heldFirstManifestWrite = true;
      v2SetStarted.resolve();
      await v2SetGate.promise;
    }
  };
  const storage = createKoeStorage({ backend });

  // 1. Earlier v1 request on the same KoeStorage acquires lower requestSeq and stalls on network
  const netV1 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => {
      v1FetchStarted.resolve();
      await v1FetchGate.promise;
      return new Response(JSON.stringify(manifestV1), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const loaderV1 = createEnSeedLoader({
    storage,
    networkClient: netV1,
    manifestPath: "en/packs/1.0.0/r5/manifest.json",
  });
  const delayedV1Promise = loaderV1.fetchAndCacheManifest();
  await v1FetchStarted.promise;

  // 2. Newer background v2 sync enters writeJsonSafe() and blocks in setItem()
  const netV2 = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      new Response(JSON.stringify(manifestV2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const player = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const store = createEnStore({
    storage,
    voicePlayer: player,
    networkClient: netV2,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store.ensureHydrated();
  const bgV2Promise = store.ensureRemoteSeedPackSynced();
  await v2SetStarted.promise;

  // 3. Dispose store while v2's writeJsonSafe() is already in flight -> abort signal fires
  store.dispose();

  // 4. Let v2's already-started setItem() finish committing v2 to storage -> committedSeq MUST advance!
  v2SetGate.resolve();
  expect(await bgV2Promise).toBe(false);
  expect(
    JSON.parse(backend.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("2.0.0");

  // 5. Release earlier delayed v1 response -> MUST be rejected as superseded and NEVER roll back v2 to v1!
  v1FetchGate.resolve();
  const v1Result = await delayedV1Promise;
  expect(v1Result.ok).toBe(false);
  if (!v1Result.ok) {
    expect(v1Result.reason).toBe("superseded");
  }
  expect(
    JSON.parse(backend.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("2.0.0");
  player.dispose();
});

test("PR-C4 Fix R6: after audio playback naturally ends (ended), explicit store.hydrate() hot-reloads updated cached manifest immediately", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const manifestV1 = buildValidManifest(2, {
    version: "1.0.0",
    hashPrefix: "r6v1",
  });
  const manifestV3 = buildValidManifest(2, {
    version: "3.0.0",
    hashPrefix: "r6v3",
  });

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  const storage = createKoeStorage({ backend });
  const mockAudio = createMockAudioFactory();
  const player = createVoicePlayer({ createPlayer: mockAudio.factory });
  const store = createEnStore({
    storage,
    voicePlayer: player,
  });

  // 1. Hydrate v1 and play seg0 in blind stage
  await store.hydrate();
  expect(store.getState().manifestVersion).toBe("1.0.0");

  store.selectSegment(seg0.id, { enterBlind: true });
  await store.togglePlayPause();
  expect(store.getState().playbackState).toBe("playing");
  expect(mockAudio.records).toHaveLength(1);

  // 2. Natural audio end transitions playbackState to "ended"
  mockAudio.records[0].emitEnd();
  expect(store.getState().playbackState).toBe("ended");

  // 3. External storage update writes v3, then explicit hydrate() must hot-reload immediately
  backend.data.set(EN_SEED_STORAGE_KEYS.MANIFEST, JSON.stringify(manifestV3));
  await store.hydrate();

  expect(store.getState().manifestVersion).toBe("3.0.0");
  expect(store.getSelectedSegment()?.audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/r6v301/audio.m4a",
  );
  store.dispose();
  player.dispose();
});

test("PR-C4 Fix R7: explicit hydrate applying v3 clears superseded local pending v2 while preserving newer concurrent remote pending", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const manifestV1 = buildValidManifest(2, {
    version: "1.0.0",
    hashPrefix: "r7v1",
  });
  const manifestV2 = buildValidManifest(2, {
    version: "2.0.0",
    hashPrefix: "r7v2",
  });
  const manifestV3 = buildValidManifest(2, {
    version: "3.0.0",
    hashPrefix: "r7v3",
  });
  const manifestRemoteV4 = buildValidManifest(2, {
    version: "4.0.0",
    hashPrefix: "r7remotev4",
  });

  // --- Part A: Exact 5-step R7 reproduction ---
  const backendA = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  const storageA = createKoeStorage({ backend: backendA });
  const mockAudioA = createMockAudioFactory();
  const playerA = createVoicePlayer({ createPlayer: mockAudioA.factory });
  const storeA = createEnStore({
    storage: storageA,
    voicePlayer: playerA,
  });

  // 1. Hydrate v1 -> enter blind and start playing
  await storeA.hydrate();
  expect(storeA.getState().manifestVersion).toBe("1.0.0");
  storeA.selectSegment(seg0.id, { enterBlind: true });
  await storeA.togglePlayPause();
  expect(storeA.getState().playbackState).toBe("playing");

  // 2. Write v2 to cache and call hydrate() -> playback protected, v2 staged in local pending
  backendA.data.set(EN_SEED_STORAGE_KEYS.MANIFEST, JSON.stringify(manifestV2));
  await storeA.hydrate();
  expect(storeA.getState().playbackState).toBe("playing");
  expect(storeA.getState().manifestVersion).toBe("1.0.0");

  // 3. Natural playback end -> playbackState becomes "ended"
  mockAudioA.records[0].emitEnd();
  expect(storeA.getState().playbackState).toBe("ended");

  // 4. Write v3 to cache and call hydrate() -> directly applies v3 & clears superseded local pending v2
  backendA.data.set(EN_SEED_STORAGE_KEYS.MANIFEST, JSON.stringify(manifestV3));
  await storeA.hydrate();
  expect(storeA.getState().manifestVersion).toBe("3.0.0");

  // 5. returnToHome() MUST stay strictly on v3 (never roll back to stale local pending v2!)
  storeA.returnToHome();
  expect(storeA.getState().manifestVersion).toBe("3.0.0");
  expect(storeA.getState().segments[0].audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/r7v301/audio.m4a",
  );
  expect(
    JSON.parse(backendA.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("3.0.0");
  storeA.dispose();
  playerA.dispose();

  // --- Part B: Positive assertion — newer concurrent remote pending v4 survives overlapping local hydrate ---
  const gateHydrateRead = createDeferred<void>();
  const hydrateReadEntered = createDeferred<void>();
  let manifestReads = 0;
  const backendB = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  backendB.beforeGet = async (key) => {
    if (key === EN_SEED_STORAGE_KEYS.MANIFEST) {
      manifestReads += 1;
      // Stall only on the 2nd local hydrate() read (after initial hydrate #1)
      if (manifestReads === 2) {
        hydrateReadEntered.resolve();
        await gateHydrateRead.promise;
      }
    }
  };
  const storageB = createKoeStorage({ backend: backendB });
  const mockAudioB = createMockAudioFactory();
  const playerB = createVoicePlayer({ createPlayer: mockAudioB.factory });
  const netB = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      new Response(JSON.stringify(manifestRemoteV4), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const storeB = createEnStore({
    storage: storageB,
    voicePlayer: playerB,
    networkClient: netB,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await storeB.hydrate();
  expect(storeB.getState().manifestVersion).toBe("1.0.0");

  // Play v1 in blind stage, then start a local hydrate() that stalls on reading cache
  storeB.selectSegment(seg0.id, { enterBlind: true });
  await storeB.togglePlayPause();
  expect(storeB.getState().playbackState).toBe("playing");

  const staleLocalHydrate = storeB.hydrate();
  await hydrateReadEntered.promise;

  // Concurrent remote background sync commits v4 (commitSeq > startRemoteCatalogSeq) and defers it
  expect(await storeB.ensureRemoteSeedPackSynced()).toBe(true);
  expect(storeB.getState().manifestVersion).toBe("1.0.0");
  expect(storeB.getState().playbackState).toBe("playing");

  // Audio ends naturally, then stalled local hydrate finishes -> MUST preserve newer remote pending v4!
  mockAudioB.records[0].emitEnd();
  gateHydrateRead.resolve();
  await staleLocalHydrate;
  expect(storeB.getState().manifestVersion).toBe("1.0.0");

  // Leaving active session consumes the preserved remote pending v4 cleanly
  storeB.returnToHome();
  expect(storeB.getState().manifestVersion).toBe("4.0.0");
  expect(storeB.getState().segments[0].audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/r7remotev401/audio.m4a",
  );
  expect(
    JSON.parse(backendB.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("4.0.0");
  storeB.dispose();
  playerB.dispose();
});
