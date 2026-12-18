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
  type AudioPlayerLike,
  type StorageBackend,
} from "../platform/index.ts";
import { createSyncClient } from "../sync/index.ts";
import {
  createEnSeedLoader,
  createEnStore,
  EN_BLIND_PROGRESS_STORAGE_KEY,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  EN_SEED_STORAGE_KEYS,
  generateFallbackWaveformBars,
  toBreakdownFile,
  tokenizeWords,
  validateWaveformBars,
  waveformCacheKey,
  type EnSeedPackManifest,
  type EnSegmentMeta,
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

interface MemoryStorageBackend extends StorageBackend {
  readonly data: Map<string, string>;
  failQuotaOnKeys: Set<string>;
}

function createMemoryBackend(
  initial: Record<string, string> = {},
): MemoryStorageBackend {
  const data = new Map<string, string>(Object.entries(initial));
  const failQuotaOnKeys = new Set<string>();
  return {
    data,
    failQuotaOnKeys,
    async getItem(key: string): Promise<string | null> {
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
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
}

function buildValidManifest(count = 2): EnSeedPackManifest {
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
    audioPath: `en/hash0${idx + 1}/audio.m4a`,
    timingsPath: `en/hash0${idx + 1}/word_timings.json`,
    breakdownPath: `en/hash0${idx + 1}/breakdown.json`,
    waveformPath: `en/hash0${idx + 1}/waveform.json`,
  }));
  return {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: segments.length,
    segments,
    hashAlgorithm: "hmac-sha256",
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
  emitError(message: string): void;
  readonly player: AudioPlayerLike;
}

function createMockAudioFactory(options: {
  readonly rejectPlay?: boolean;
} = {}) {
  const records: MockAudioPlayerRecord[] = [];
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

test("seed-loader: validates cached manifest & segment assets, discards corrupt cache to 36 built-in scripts, and enforces quota & zero-auth CDN", async () => {
  // 1. Valid cached manifest + cached waveform/breakdown/timings
  const validManifest = buildValidManifest(2);
  const seg0 = EN_SEED_SCRIPTS[0];
  const customBars = Array.from({ length: 28 }, (_, i) =>
    Number((0.2 + (i % 7) * 0.1).toFixed(2)),
  );
  expect(validateWaveformBars(customBars).ok).toBe(true);

  const backend1 = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(validManifest),
    [waveformCacheKey(seg0.id)]: JSON.stringify({
      segmentId: seg0.id,
      barCount: 28,
      bars: customBars,
      audioDurationMs: 27000,
    }),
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

  // Also verify breakdown & word timings validators reject corrupt cached entries
  backend3.data.set(
    `en:breakdown:${seg0.id}`,
    JSON.stringify({ segmentId: seg0.id, sentences: ["too short"] }),
  );
  expect(await loader3.readCachedBreakdown(seg0.id)).toBeNull();
  expect(backend3.data.has(`en:breakdown:${seg0.id}`)).toBe(false);

  backend3.data.set(
    `en:timings:${seg0.id}`,
    JSON.stringify({
      segmentId: seg0.id,
      alignedOnFormat: "wav",
      audioDurationMs: 1000,
      words: [],
    }),
  );
  expect(await loader3.readCachedWordTimings(seg0.id)).toBeNull();
  expect(backend3.data.has(`en:timings:${seg0.id}`)).toBe(false);

  // Valid breakdown resolves cleanly from built-in fallback
  const fallbackBreakdown = await loader3.resolveSegmentBreakdown(
    catalog2.segments[0],
  );
  expect(fallbackBreakdown).toEqual(toBreakdownFile(seg0));

  // 4. < 1.5 MB hot-data budget guard refuses writes that would exceed budget without overwriting
  const backendBudget = createMemoryBackend({
    "cards:00": "x".repeat(1_499_900),
  });
  const storageBudget = createKoeStorage({ backend: backendBudget });
  const loaderBudget = createEnSeedLoader({ storage: storageBudget });
  const budgetResult = await loaderBudget.saveManifest(validManifest);
  expect(budgetResult.ok).toBe(false);
  if (!budgetResult.ok) {
    expect(budgetResult.reason).toBe("budget_exceeded");
  }
  expect(backendBudget.data.has(EN_SEED_STORAGE_KEYS.MANIFEST)).toBe(false);

  // 5. ERR_NSH_QUOTA_EXCEEDED protection preserves existing cached data without throwing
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

test("en-store: 0.85x/1.0x rate, -3s rewind clamp, silent fallback, local persistence without touching SyncClient outbox", async () => {
  const manifest = buildValidManifest(2);
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
  });
  const storage = createKoeStorage({ backend });

  // Seed 2 active EN vocab snapshots + 1 archived EN snapshot + 1 JA snapshot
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

  // Enter blind mode and start audio
  store.startNextBlindSession();
  expect(store.getState().stage).toBe("blind");

  await store.togglePlayPause();
  expect(mockAudio.records).toHaveLength(1);
  expect(mockAudio.records[0].src).toBe(
    "https://koe-cdn.eruoo.dev/en/hash01/audio.m4a",
  );
  expect(store.getState().playbackState).toBe("playing");

  // Switch rate 1.0x -> 0.85x -> 1.0x directly propagates to VoicePlayer
  store.togglePlaybackRate();
  expect(store.getState().playbackRate).toBe(0.85);
  expect(voicePlayer.rate).toBe(0.85);
  expect(mockAudio.records[0].rateHistory).toContain(0.85);

  store.togglePlaybackRate();
  expect(store.getState().playbackRate).toBe(1.0);
  expect(voicePlayer.rate).toBe(1.0);

  // Rewind -3s from 10.5s -> 7.5s, then from 1.2s -> clamped to 0s
  mockAudio.records[0].emitProgress(10.5, 27);
  expect(store.rewind3Seconds()).toBe(7.5);
  expect(mockAudio.records[0].seekHistory.at(-1)).toBe(7.5);

  mockAudio.records[0].emitProgress(1.2, 27);
  expect(store.rewind3Seconds()).toBe(0);
  expect(mockAudio.records[0].seekHistory.at(-1)).toBe(0);
  expect(store.getState().currentTimeSec).toBe(0);

  // Cannot enter reveal before keyword check
  expect(await store.enterRevealStep()).toBe(false);
  expect(store.getState().stage).toBe("blind");

  // Complete 3-tier self-rating + 1s keyword choice -> persists strictly to en:blind_progress, ZERO outbox events
  await store.setSelfRating("understood");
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

  // Now reveal unlocks cleanly
  expect(await store.enterRevealStep()).toBe(true);
  expect(store.getState().stage).toBe("reveal_ready");

  store.dispose();
  voicePlayer.dispose();
});

test("en-store: silent mode & audio error recovery complete cleanly with zero uncaught errors", async () => {
  // Case A: built-in offline segment (no remote audio URL)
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

  // Case B: remote audio fails to play -> handled gracefully without throwing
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

test("UI EN-1 & EN-2: queue/tier filter, Q3 no-spoiler hard assertion, silent completion, and PR-8 reveal slot", async () => {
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

  // Anti-anxiety & strict channel isolation checks on EN-1
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(homeText).not.toContain(forbidden);
  }
  for (const jaTerm of FORBIDDEN_JA_TERMS) {
    expect(homeText).not.toContain(jaTerm);
  }

  // Tier filters update queue count accurately (36 -> 12 -> 12 -> 12 -> 36)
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

  const blindText = app.texts().join(" ");
  expect(blindText).toContain(seg0.title);
  expect(blindText).toContain(`${seg0.estimatedDurationSec}s · ${seg0.sentences.length} 句`);
  expect(blindText).toContain(seg0.keywordCheck.questionZh);

  // Q3 HARD ANTI-SPOILER ASSERTION: Step 1 render tree MUST NOT contain any transcript sentence,
  // vocab gloss/IPA/contextChunk, or linking cue notes!
  for (const sentence of seg0.sentences) {
    expect(blindText).not.toContain(sentence);
    // Also assert distinctive 4-word phrases from each sentence never appear
    const words = sentence.split(" ");
    const samplePhrase = words.slice(0, 5).join(" ");
    expect(blindText).not.toContain(samplePhrase);
  }
  for (const vocab of seg0.vocabNotes) {
    expect(blindText).not.toContain(vocab.meaningZh);
    expect(blindText).not.toContain(vocab.ipa);
    expect(blindText).not.toContain(vocab.contextChunk);
  }
  for (const cue of seg0.linkingCues) {
    expect(blindText).not.toContain(cue.pronunciationHint);
    expect(blindText).not.toContain(cue.noteZh);
  }

  // Test speed toggle (1.0x -> 0.85x), rewind (-3s), and silent play without error
  expect(blindText).toContain("1.0x");
  await app.press("id:en-speed-toggle");
  await app.waitUntil(() => app.texts().includes("0.85x"));
  await app.press("id:en-rewind-btn");
  expect(app.texts()).toContain("0:00");
  await app.press("id:en-play-pause-btn");
  expect(app.shows("id:en-silent-notice")).toBe(true);

  // Before keyword choice, reveal button is locked/disabled and stays on Step 1
  expect(app.shows("id:en-reveal-lock-hint")).toBe(true);
  let lockedRejected = false;
  try {
    await app.press("id:en-enter-reveal-btn");
  } catch {
    lockedRejected = true;
  }
  expect(lockedRejected).toBe(true);
  expect(app.shows("id:en-blind-view")).toBe(true);
  expect(app.shows("id:en-reveal-placeholder")).toBe(false);

  // Select self-rating + 1s keyword choice -> unlocks Step 2 and persists to en:blind_progress
  await app.press("id:en-rating-partial");
  await app.press("id:en-keyword-opt-0");
  await app.waitFor("id:en-keyword-feedback");

  await app.waitUntil(() => app.storage()[EN_BLIND_PROGRESS_STORAGE_KEY] !== undefined);
  const persistedDoc = JSON.parse(app.storage()[EN_BLIND_PROGRESS_STORAGE_KEY]);
  expect(persistedDoc.records[seg0.id].selfRating).toBe("partial");
  expect(persistedDoc.records[seg0.id].keywordChoiceIndex).toBe(0);
  expect(app.storage().outbox).toBeUndefined();

  // Enter default Step 2 placeholder and return to queue -> shows 1 / 36 completed
  await app.press("id:en-enter-reveal-btn");
  await app.waitFor("id:en-reveal-placeholder");
  expect(app.texts().join(" ")).toContain("PR-8");

  await app.press("id:en-reveal-home-btn");
  await app.waitFor("id:en-home-view");
  await app.waitUntil(() => app.shows(`id:en-queue-done-${seg0.id}`));
  expect(app.texts()).toContain("1");
});

test("PR-8 extension point: custom renderRevealStep slot receives segment, blind record, and navigation callbacks", async () => {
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
  await app.press("id:en-keyword-opt-0");
  await app.press("id:en-enter-reveal-btn");

  await app.waitFor("id:custom-pr8-reveal-slot");
  const slotTexts = app.texts();
  expect(slotTexts).toContain(`reveal:${seg0.id}`);
  expect(slotTexts).toContain("rating:understood");
  expect(slotTexts).toContain("choice:0");

  // Callback onNextSegment advances cleanly to segment #02 in Step 1 blind mode
  await app.press("id:custom-reveal-next");
  await app.waitFor("id:en-blind-view");
  expect(app.texts().join(" ")).toContain(EN_SEED_SCRIPTS[1].title);
});
