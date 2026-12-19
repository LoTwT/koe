import type {
  AudioBuffering,
  AudioErrorInfo,
  AudioLoad,
  AudioPlayerOptions,
  AudioPlayerState,
  AudioProgress,
} from "nsh";
import { expect, open, test } from "nsh/test";
import {
  validateReviewEvent,
  type EnReviewRating,
  type EnVocabArchiveEvent,
  type EnVocabReviewEvent,
  type ReviewEvent,
} from "../core/sync-types.ts";
import {
  createKoeStorage,
  createNetworkClient,
  createVoicePlayer,
  type AudioPlayerLike,
  type StorageBackend,
} from "../platform/index.ts";
import { createSyncClient } from "../sync/index.ts";
import {
  createCachedAssetEnvelope,
  createEnSeedLoader,
  createEnStore,
  EN_PRODUCTION_MANIFEST_PATH,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  EN_SEED_STORAGE_KEYS,
  timingsCacheKey,
  tokenizeWords,
  type EnSeedPackManifest,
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

interface MemoryStorageBackend extends StorageBackend {
  readonly data: Map<string, string>;
  readonly failQuotaOnKeys: Set<string>;
  readonly cardsWriteKeys: string[];
  failNextReads: boolean;
}

function createMemoryBackend(
  initial: Record<string, string> = {},
): MemoryStorageBackend {
  const data = new Map<string, string>(Object.entries(initial));
  const failQuotaOnKeys = new Set<string>();
  const cardsWriteKeys: string[] = [];

  const backend: MemoryStorageBackend = {
    data,
    failQuotaOnKeys,
    cardsWriteKeys,
    failNextReads: false,
    async getItem(key: string): Promise<string | null> {
      if (backend.failNextReads) {
        const err = new Error("simulated storage read failure");
        (err as Error & { code: string }).code = "ERR_STORAGE_READ";
        throw err;
      }
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (key.startsWith("cards:")) {
        cardsWriteKeys.push(key);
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
      if (backend.failNextReads) {
        const err = new Error("simulated storage keys failure");
        (err as Error & { code: string }).code = "ERR_STORAGE_READ";
        throw err;
      }
      return Array.from(data.keys());
    },
    async clear(): Promise<void> {
      data.clear();
    },
  };

  return backend;
}

interface MockAudioPlayerRecord {
  readonly src: string;
  readonly seekHistory: number[];
  readonly rateHistory: number[];
  playCalls: number;
  pauseCalls: number;
  disposed: boolean;
  emitProgress(currentTime: number, duration?: number): void;
  emitBuffer(buffering: boolean): void;
  emitEnd(): void;
  emitError(message: string): void;
}

function createMockAudioFactory() {
  const records: MockAudioPlayerRecord[] = [];

  const factory = (
    src: string,
    playerOptions?: AudioPlayerOptions | null,
  ): AudioPlayerLike => {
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

    const record: MockAudioPlayerRecord = {
      src,
      seekHistory,
      rateHistory,
      playCalls: 0,
      pauseCalls: 0,
      disposed: false,
      emitProgress(time: number, dur?: number): void {
        if (record.disposed) {
          return;
        }
        currentTime = time;
        if (dur !== undefined) {
          duration = dur;
        }
        for (const listener of progressListeners) {
          listener({ currentTime, duration });
        }
      },
      emitBuffer(buffering: boolean): void {
        if (record.disposed) {
          return;
        }
        for (const listener of bufferListeners) {
          listener({ buffering });
        }
      },
      emitEnd(): void {
        if (record.disposed) {
          return;
        }
        state = "ended";
        for (const listener of endListeners) {
          listener();
        }
      },
      emitError(message: string): void {
        if (record.disposed) {
          return;
        }
        state = "idle";
        for (const listener of errorListeners) {
          listener({ code: "ERR_AUDIO", message });
        }
      },
    };

    records.push(record);

    const player: AudioPlayerLike = {
      on(
        event: "load" | "progress" | "buffer" | "end" | "error",
        listener:
          | ((e: AudioLoad) => void)
          | ((e: AudioProgress) => void)
          | ((e: AudioBuffering) => void)
          | (() => void)
          | ((e: AudioErrorInfo) => void),
      ): () => void {
        if (event === "progress") {
          progressListeners.add(listener as (e: AudioProgress) => void);
          return () => {
            progressListeners.delete(listener as (e: AudioProgress) => void);
          };
        }
        if (event === "buffer") {
          bufferListeners.add(listener as (e: AudioBuffering) => void);
          return () => {
            bufferListeners.delete(listener as (e: AudioBuffering) => void);
          };
        }
        if (event === "end") {
          endListeners.add(listener as () => void);
          return () => {
            endListeners.delete(listener as () => void);
          };
        }
        if (event === "error") {
          errorListeners.add(listener as (e: AudioErrorInfo) => void);
          return () => {
            errorListeners.delete(listener as (e: AudioErrorInfo) => void);
          };
        }
        return () => {};
      },
      async play(): Promise<void> {
        record.playCalls += 1;
        state = "playing";
      },
      preload(): void {},
      pause(): void {
        record.pauseCalls += 1;
        if (state === "playing") {
          state = "paused";
        }
      },
      seek(seconds: number): void {
        currentTime = seconds;
        seekHistory.push(seconds);
      },
      get volume(): number {
        return volume;
      },
      set volume(v: number) {
        volume = v;
      },
      get rate(): number {
        return rate;
      },
      set rate(r: number) {
        rate = r;
        rateHistory.push(r);
      },
      get loop(): boolean {
        return loop;
      },
      set loop(l: boolean) {
        loop = l;
      },
      get currentTime(): number {
        return currentTime;
      },
      get duration(): number {
        return duration;
      },
      get state(): AudioPlayerState {
        return state;
      },
      dispose(): void {
        record.disposed = true;
        state = "idle";
        progressListeners.clear();
        bufferListeners.clear();
        endListeners.clear();
        errorListeners.clear();
      },
    };

    return player;
  };

  return { factory, records };
}

function buildAlignedTimingsForSegment(
  segmentIndex: number,
): EnWordTimingsFile {
  const script = EN_SEED_SCRIPTS[segmentIndex]!;
  const words: EnWordTimingsFile["words"][number][] = [];
  let globalIdx = 0;
  for (let s = 0; s < script.sentences.length; s += 1) {
    const tokens = tokenizeWords(script.sentences[s]!);
    const sentenceStartMs = s * 9_000;
    for (let i = 0; i < tokens.length; i += 1) {
      const startMs = sentenceStartMs + i * 250;
      const endMs = startMs + 220;
      words.push({
        index: globalIdx,
        word: tokens[i]!,
        startMs,
        endMs,
        sentenceIndex: s,
      });
      globalIdx += 1;
    }
  }
  return {
    segmentId: script.id,
    alignedOnFormat: "m4a",
    audioDurationMs: script.estimatedDurationSec * 1000,
    words,
  };
}

test("SUP-1 Vault store: ts-fsrs 4-tier review + archive/restore enqueue valid events, never call putSnapshot, and survive restart", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const { factory } = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: factory });

  let clock = 1_766_000_000_000;
  const store1 = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    now: () => {
      clock += 60_000;
      return clock;
    },
  });

  await store1.hydrate();
  const seg = EN_SEED_SCRIPTS[0]!;

  // Collect two words: one curated (with gloss), one non-curated (no gloss)
  const c1 = await store1.collectVocab({
    word: "slices",
    lemma: "slices",
    clipId: seg.id,
    gloss: "切分、拆成小块",
    context: seg.sentences[0]!,
  });
  expect(c1.ok).toBe(true);

  const c2 = await store1.collectVocab({
    word: "Most",
    lemma: "most",
    clipId: seg.id,
    context: seg.sentences[0]!,
  });
  expect(c2.ok).toBe(true);
  expect(store1.getState().vocabCount).toBe(2);

  // Review across all 4 ts-fsrs ratings
  const ratings: readonly EnReviewRating[] = ["again", "hard", "good", "easy"];
  for (const rating of ratings) {
    const res = await store1.reviewVocab("en:vocab:slices", rating);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(validateReviewEvent(res.event).ok).toBe(true);
      expect(res.event.kind).toBe("en_vocab_review");
      expect(res.event.payload.rating).toBe(rating);
      expect(res.state.last_rating).toBe(rating);
      expect(res.state.card.reps).toBeGreaterThan(0);
    }
  }

  const reviewedEntry = store1.getState().vocabStates["en:vocab:slices"]!;
  expect(reviewedEntry.card.reps).toBe(4);
  expect(reviewedEntry.card.scheduled_days).toBeGreaterThanOrEqual(1);

  // Archive and restore second word
  const arch = await store1.setVocabArchived("en:vocab:most", true);
  expect(arch.ok).toBe(true);
  if (arch.ok) {
    expect(arch.event).toBeDefined();
    expect(validateReviewEvent(arch.event!).ok).toBe(true);
    expect(arch.state.archived).toBe(true);
  }
  expect(store1.getState().vocabCount).toBe(1);

  const restored = await store1.setVocabArchived("en:vocab:most", false);
  expect(restored.ok).toBe(true);
  expect(store1.getState().vocabCount).toBe(2);

  // Archive again to verify archived persistence across restart
  await store1.setVocabArchived("en:vocab:most", true);
  expect(store1.getState().vocabCount).toBe(1);

  // Invariant: NEVER wrote cards:* snapshot directly (no putSnapshot)
  expect(backend.cardsWriteKeys).toHaveLength(0);

  // Verify outbox contains exact validated event sequence
  const outbox = (await storage.readOutbox()) as ReviewEvent[];
  expect(outbox).toHaveLength(9);
  for (const ev of outbox) {
    expect(validateReviewEvent(ev).ok).toBe(true);
  }
  const reviewEvents = outbox.filter(
    (e): e is EnVocabReviewEvent => e.kind === "en_vocab_review",
  );
  const archiveEvents = outbox.filter(
    (e): e is EnVocabArchiveEvent => e.kind === "en_vocab_archive",
  );
  expect(reviewEvents.map((e) => e.payload.rating)).toEqual([
    "again",
    "hard",
    "good",
    "easy",
  ]);
  expect(archiveEvents.map((e) => e.payload.archived)).toEqual([
    true,
    false,
    true,
  ]);

  store1.dispose();

  // Cold restart on the same persisted storage -> identical FSRS & archived projection
  const store2 = createEnStore({
    storage: createKoeStorage({ backend }),
    voicePlayer: createVoicePlayer({ createPlayer: factory }),
    syncClient: createSyncClient({ storage: createKoeStorage({ backend }) }),
  });
  await store2.hydrate();

  expect(store2.getState().vocabCount).toBe(1);
  const hydratedSlices = store2.getState().vocabStates["en:vocab:slices"]!;
  const hydratedMost = store2.getState().vocabStates["en:vocab:most"]!;
  expect(hydratedSlices.card.reps).toBe(4);
  expect(hydratedSlices.card.due).toBe(reviewedEntry.card.due);
  expect(hydratedSlices.card.scheduled_days).toBe(
    reviewedEntry.card.scheduled_days,
  );
  expect(hydratedSlices.last_rating).toBe("easy");
  expect(hydratedMost.archived).toBe(true);
  expect(hydratedMost.gloss).toBeNull();

  store2.dispose();
});

test("SUP-1 Vault store: quota & read errors preserve outbox/state, surface vocabNotice, and never deadlock subsequent operations", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const { factory } = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: factory });

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    now: () => 1_766_100_000_000,
  });

  await store.hydrate();
  const seg = EN_SEED_SCRIPTS[0]!;
  await store.collectVocab({
    word: "slices",
    lemma: "slices",
    clipId: seg.id,
    gloss: "切分、拆成小块",
    context: seg.sentences[0]!,
  });

  const outboxBefore = backend.data.get("outbox");
  expect(outboxBefore).toBeDefined();

  // 1. Quota error during reviewVocab -> structured failure, outbox & state preserved
  backend.failQuotaOnKeys.add("outbox");
  const quotaReview = await store.reviewVocab("en:vocab:slices", "good");
  expect(quotaReview.ok).toBe(false);
  if (!quotaReview.ok) {
    expect(quotaReview.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
  }
  expect(backend.data.get("outbox")).toBe(outboxBefore);
  expect(store.getState().vocabStates["en:vocab:slices"]!.card.reps).toBe(0);
  expect(store.getState().vocabNotice).toContain("ERR_NSH_QUOTA_EXCEEDED");
  expect(store.getState().reviewingEntityId).toBeNull();

  // 2. Quota error during setVocabArchived -> structured failure, outbox preserved
  const quotaArchive = await store.setVocabArchived("en:vocab:slices", true);
  expect(quotaArchive.ok).toBe(false);
  if (!quotaArchive.ok) {
    expect(quotaArchive.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
  }
  expect(backend.data.get("outbox")).toBe(outboxBefore);
  expect(store.getState().vocabStates["en:vocab:slices"]!.archived).toBe(false);
  backend.failQuotaOnKeys.clear();

  // 3. Underlying storage read error -> structured failure, does not reject unhandled
  backend.failNextReads = true;
  const readFail = await store.reviewVocab("en:vocab:slices", "easy");
  expect(readFail.ok).toBe(false);
  expect(store.getState().vocabNotice).toContain("已保留原有词库与待同步队列");
  expect(store.getState().reviewingEntityId).toBeNull();
  backend.failNextReads = false;

  // 4. Subsequent write succeeds cleanly -> queue never deadlocked
  const recovered = await store.reviewVocab("en:vocab:slices", "easy");
  expect(recovered.ok).toBe(true);
  expect(store.getState().vocabStates["en:vocab:slices"]!.card.reps).toBe(1);
  expect(store.getState().vocabNotice).toBeNull();
  expect(backend.cardsWriteKeys).toHaveLength(0);

  store.dispose();
});

test("SUP-1 Vault audio: plays original sentence span via VoicePlayer, respects 0.85x/1.0x, degrades offline, and never interferes with JA audio", async () => {
  const seg0 = EN_SEED_SCRIPTS[0]!;
  const seg1 = EN_SEED_SCRIPTS[1]!;
  const timings0 = buildAlignedTimingsForSegment(0);

  const manifest: EnSeedPackManifest = {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: 2,
    segments: [
      {
        id: seg0.id,
        order: seg0.order,
        tier: seg0.tier,
        title: seg0.title,
        topic: seg0.topic,
        durationSec: seg0.estimatedDurationSec,
        sentenceCount: seg0.sentences.length,
        wordCount: seg0.sentences.reduce(
          (sum, s) => sum + tokenizeWords(s).length,
          0,
        ),
        audioPath: "en/hash0/audio.m4a",
        timingsPath: "en/hash0/word_timings.json",
        breakdownPath: "en/hash0/breakdown.json",
        waveformPath: "en/hash0/waveform.json",
      },
      {
        id: seg1.id,
        order: seg1.order,
        tier: seg1.tier,
        title: seg1.title,
        topic: seg1.topic,
        durationSec: seg1.estimatedDurationSec,
        sentenceCount: seg1.sentences.length,
        wordCount: seg1.sentences.reduce(
          (sum, s) => sum + tokenizeWords(s).length,
          0,
        ),
        audioPath: "en/hash1/audio.m4a",
        timingsPath: "en/hash1/word_timings.json",
        breakdownPath: "en/hash1/breakdown.json",
        waveformPath: "en/hash1/waveform.json",
      },
    ],
  };

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
    [timingsCacheKey(seg0.id)]: JSON.stringify(
      createCachedAssetEnvelope(timings0, {
        manifestVersion: manifest.version,
        assetPath: "en/hash0/word_timings.json",
      }),
    ),
  });

  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const seedLoader = createEnSeedLoader({ storage });
  const { factory, records } = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: factory });

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    seedLoader,
    now: () => 1_766_200_000_000,
  });
  await store.hydrate();

  // Collect word from sentence index 1 (starts at 9.0s in aligned timings0)
  await store.collectVocab({
    word: "context",
    lemma: "context",
    clipId: seg0.id,
    context: seg0.sentences[1]!,
  });
  // Collect word from seg1 (estimated grid)
  await store.collectVocab({
    word: "prefix",
    lemma: "prefix",
    clipId: seg1.id,
    context: seg1.sentences[0]!,
  });
  // Collect word with missing clip_id (offline/orphan graceful fallback)
  await store.collectVocab({
    word: "orphan",
    lemma: "orphan",
    context: "Standalone context sentence.",
  });

  store.openVault();
  expect(store.getState().stage).toBe("vault");

  // Set 0.85x pitch-preserved playback rate and play sentence 1 of seg0
  store.setPlaybackRate(0.85);
  const play1 = await store.playVocabContext("en:vocab:context");
  expect(play1.ok).toBe(true);
  if (play1.ok && !play1.stopped) {
    expect(play1.source).toBe("aligned");
    expect(play1.startSec).toBe(9);
    expect(play1.src).toBe("https://koe-cdn.eruoo.dev/en/hash0/audio.m4a");
  }
  expect(records).toHaveLength(1);
  expect(records[0]!.seekHistory).toEqual([9]);
  expect(voicePlayer.rate).toBe(0.85);
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:context");

  // Progress past sentence end automatically stops playback and restores 1.0x rate
  if (play1.ok && !play1.stopped) {
    records[0]!.emitProgress(play1.endSec + 0.1, seg0.estimatedDurationSec);
  }
  expect(records[0]!.disposed).toBe(true);
  expect(voicePlayer.state).toBe("idle");
  expect(voicePlayer.rate).toBe(1.0);
  expect(store.getState().vaultPlaybackEntityId).toBeNull();

  // Switching to another word plays seg1, and leaving vault stops it immediately
  const play2 = await store.playVocabContext("en:vocab:prefix");
  expect(play2.ok).toBe(true);
  expect(records).toHaveLength(2);
  expect(records[1]!.src).toBe("https://koe-cdn.eruoo.dev/en/hash1/audio.m4a");
  store.closeVault();
  expect(records[1]!.disposed).toBe(true);
  expect(voicePlayer.rate).toBe(1.0);
  expect(store.getState().stage).toBe("home");

  // Re-open vault: missing clip_id degrades softly without throwing
  store.openVault();
  const orphanPlay = await store.playVocabContext("en:vocab:orphan");
  expect(orphanPlay.ok).toBe(false);
  expect(store.getState().vaultPlaybackNotice).toContain("静音环境");

  // JA audio isolation: if JA takes over VoicePlayer, EN vault close/dispose NEVER stops JA audio or resets JA rate
  await store.playVocabContext("en:vocab:context");
  await voicePlayer.play("asset:/ja/a.m4a", { rate: 1.0 });
  const jaRecord = records[records.length - 1]!;
  expect(jaRecord.src).toBe("asset:/ja/a.m4a");
  expect(jaRecord.disposed).toBe(false);

  store.stopVaultPlayback();
  store.closeVault();
  store.dispose();
  expect(jaRecord.disposed).toBe(false);
  expect(voicePlayer.src).toBe("asset:/ja/a.m4a");
  expect(voicePlayer.state).toBe("playing");

  // Built-in offline segment (no remote audio) degrades calmly
  const offlineStorage = createKoeStorage({ backend: createMemoryBackend() });
  const offlineStore = createEnStore({
    storage: offlineStorage,
    voicePlayer: createVoicePlayer({ createPlayer: factory }),
    syncClient: createSyncClient({ storage: offlineStorage }),
  });
  await offlineStore.hydrate();
  await offlineStore.collectVocab({
    word: "slices",
    lemma: "slices",
    clipId: seg0.id,
    context: seg0.sentences[0]!,
  });
  offlineStore.openVault();
  const offlineRes = await offlineStore.playVocabContext("en:vocab:slices");
  expect(offlineRes.ok).toBe(false);
  if (!offlineRes.ok) {
    expect(offlineRes.reason).toBe("no_audio");
  }
  expect(offlineStore.getState().vaultPlaybackNotice).toContain("离线内置段");
  offlineStore.dispose();
});

test("SUP-1 Vault UI integration on real App.tsx: entries from Home/Sidebar/Reveal, honest glosses, gentle FSRS review, archive/restore, and desktop shortcut isolation", async () => {
  const app = await open("../../App.tsx", {
    width: 1024,
    height: 768,
    colorScheme: "light",
  });

  // Switch to EN channel and enter Step 1 -> Step 2 Reveal to collect curated + non-curated words
  await app.press("id:channel-tab-en");
  await app.waitFor("id:en-home-view");
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");
  await app.press("id:en-rating-understood");
  await app.waitFor("id:en-keyword-check");
  await app.press("id:en-keyword-opt-0");
  await app.press("id:en-enter-reveal-btn");
  await app.waitFor("id:en-reveal-view");

  // Collect curated word ("slices")
  await app.press("id:en-vocab-chip-0");
  await app.waitFor("id:en-vocab-collect-btn");
  await app.press("id:en-vocab-collect-btn");
  await app.waitUntil(() => app.texts().includes("已在词库 ✓"));

  // Collect non-curated word ("Most")
  await app.press("id:en-word-0");
  await app.waitFor("id:en-vocab-collect-btn");
  await app.press("id:en-vocab-collect-btn");
  await app.waitUntil(() => app.texts().includes("已在词库 ✓"));

  // Enter SUP-1 Vault directly from EN-3 Reveal
  await app.press("id:en-reveal-open-vault-btn");
  await app.waitFor("id:en-vault-view");

  const vaultText = app.texts().join(" ");
  expect(vaultText).toContain("已收藏 2 词 · 可随时回听");
  expect(vaultText).toContain("切分、拆成小块");
  expect(vaultText).toContain("暂无精选释义（已保留原句语境）");

  // Strict zero anti-anxiety copy & strict EN isolation (no JA content)
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(vaultText).not.toContain(forbidden);
  }
  for (const jaTerm of FORBIDDEN_JA_TERMS) {
    expect(vaultText).not.toContain(jaTerm);
  }

  // Desktop Space/R/S/W shortcuts in vault must NOT trigger blind/reveal/whisper mutations
  await app.keyboard.press("space");
  await app.keyboard.press("r");
  await app.keyboard.press("s");
  await app.keyboard.press("w");
  expect(app.shows("id:en-vault-view")).toBe(true);
  expect(app.shows("id:en-whisper-stop-btn")).toBe(false);
  expect(app.texts()).toContain("1.0x");

  // Offline "听原句" degrades gently without throwing
  await app.press("id:en-vault-play-en:vocab:slices");
  await app.waitFor("id:en-vault-audio-notice");
  expect(app.texts().join(" ")).toContain("离线内置段");

  // Expand curated word and record gentle FSRS review ("easy")
  await app.press("id:en-vault-select-en:vocab:slices");
  await app.waitFor("id:en-vault-detail-en:vocab:slices");
  await app.press("id:en-vault-rate-easy");
  await app.waitFor("id:en-vault-review-feedback");
  const afterReviewText = app.texts().join(" ");
  expect(afterReviewText).toContain("已记录「slices」");
  expect(afterReviewText).toContain("建议");

  // Archive "slices" -> moves to Archived tab; R1: archived detail hides 4-tier rating buttons
  await app.press("id:en-vault-archive-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("已收藏 1 词 · 可随时回听"));
  await app.press("id:en-vault-filter-archived");
  await app.waitFor("id:en-vault-item-en:vocab:slices");
  await app.press("id:en-vault-select-en:vocab:slices");
  await app.waitFor("id:en-vault-archive-btn");
  expect(app.shows("id:en-vault-rate-again")).toBe(false);
  expect(app.shows("id:en-vault-rate-hard")).toBe(false);
  expect(app.shows("id:en-vault-rate-good")).toBe(false);
  expect(app.shows("id:en-vault-rate-easy")).toBe(false);
  expect(app.shows("id:en-vault-archived-hint-en:vocab:slices")).toBe(true);
  expect(app.shows("id:en-vault-play-en:vocab:slices")).toBe(true);
  await app.press("id:en-vault-archive-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("已收藏 2 词 · 可随时回听"));

  // Navigate back to Home, then verify Home pill and Desktop Sidebar both open Vault smoothly
  await app.press("id:en-vault-back-btn");
  await app.waitFor("id:en-home-view");
  await app.press("id:en-vocab-pill");
  await app.waitFor("id:en-vault-view");
  await app.press("id:en-vault-back-btn");
  await app.waitFor("id:en-home-view");
  await app.press("id:en-sidebar-vault-btn");
  await app.waitFor("id:en-vault-view");
});

test("Regression R1: concurrent archive-then-review rejects rating archived entry with VOCAB_ARCHIVED and never enqueues review", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const { factory } = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: factory });

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    now: () => 1_766_300_000_000,
  });

  await store.hydrate();
  const seg = EN_SEED_SCRIPTS[0]!;
  await store.collectVocab({
    word: "slices",
    lemma: "slices",
    clipId: seg.id,
    gloss: "切分、拆成小块",
    context: seg.sentences[0]!,
  });

  // Submit archive and review concurrently -> serialized queue commits archive first, then rejects review
  const [archiveRes, reviewRes] = await Promise.all([
    store.setVocabArchived("en:vocab:slices", true),
    store.reviewVocab("en:vocab:slices", "good"),
  ]);

  expect(archiveRes.ok).toBe(true);
  expect(reviewRes.ok).toBe(false);
  if (!reviewRes.ok) {
    expect(reviewRes.code).toBe("VOCAB_ARCHIVED");
  }

  const entry = store.getState().vocabStates["en:vocab:slices"]!;
  expect(entry.archived).toBe(true);
  expect(entry.card.reps).toBe(0);
  expect(store.getState().vocabNotice).toContain("已归档");

  const outbox = await storage.readOutbox();
  expect(outbox).toHaveLength(2);
  expect(outbox.map((e) => e.kind)).toEqual([
    "en_vocab_collect",
    "en_vocab_archive",
  ]);

  store.dispose();
});

test("Regression R2: vault sentence playback arms stop timer only after play() confirms and stops accurately at 0.85x between progress ticks without affecting JA", async () => {
  const seg0 = EN_SEED_SCRIPTS[0]!;
  const tokensS1 = tokenizeWords(seg0.sentences[1]!);
  // Build aligned timings where sentence 1 spans exactly 9.00s -> 13.72s
  const words: EnWordTimingsFile["words"][number][] = [];
  let idx = 0;
  for (let s = 0; s < seg0.sentences.length; s += 1) {
    const toks = tokenizeWords(seg0.sentences[s]!);
    if (s === 1) {
      const spanMs = 4_720;
      for (let i = 0; i < toks.length; i += 1) {
        const startMs = 9_000 + Math.floor((i * spanMs) / toks.length);
        const endMs =
          i === toks.length - 1
            ? 13_720
            : 9_000 + Math.floor(((i + 1) * spanMs) / toks.length);
        words.push({
          index: idx++,
          word: toks[i]!,
          startMs,
          endMs: Math.max(startMs, endMs),
          sentenceIndex: s,
        });
      }
    } else {
      const baseMs = s === 0 ? 0 : 14_500;
      for (let i = 0; i < toks.length; i += 1) {
        const startMs = baseMs + i * 200;
        words.push({
          index: idx++,
          word: toks[i]!,
          startMs,
          endMs: startMs + 180,
          sentenceIndex: s,
        });
      }
    }
  }
  const timings0: EnWordTimingsFile = {
    segmentId: seg0.id,
    alignedOnFormat: "m4a",
    audioDurationMs: seg0.estimatedDurationSec * 1000,
    words,
  };
  expect(tokensS1.length).toBeGreaterThan(0);

  const manifest: EnSeedPackManifest = {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: 1,
    segments: [
      {
        id: seg0.id,
        order: seg0.order,
        tier: seg0.tier,
        title: seg0.title,
        topic: seg0.topic,
        durationSec: seg0.estimatedDurationSec,
        sentenceCount: seg0.sentences.length,
        wordCount: words.length,
        audioPath: "en/hash0/audio.m4a",
        timingsPath: "en/hash0/word_timings.json",
        breakdownPath: "en/hash0/breakdown.json",
        waveformPath: "en/hash0/waveform.json",
      },
    ],
  };

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
    [timingsCacheKey(seg0.id)]: JSON.stringify(
      createCachedAssetEnvelope(timings0, {
        manifestVersion: manifest.version,
        assetPath: "en/hash0/word_timings.json",
      }),
    ),
  });

  // Virtual timer + deferred play() promise harness
  let virtualClockMs = 1_000;
  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; at: number }>();
  const advanceTimers = (deltaMs: number): void => {
    virtualClockMs += deltaMs;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= virtualClockMs && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const due = timers.get(earliestId)!;
      timers.delete(earliestId);
      due.cb();
    }
  };

  let resolveDeferredPlay: (() => void) | null = null;
  let deferNextPlay = true;
  const { factory: baseFactory, records } = createMockAudioFactory();
  const deferredFactory = (
    src: string,
    opts?: AudioPlayerOptions | null,
  ): AudioPlayerLike => {
    const inner = baseFactory(src, opts);
    if (!deferNextPlay) {
      return inner;
    }
    deferNextPlay = false;
    return {
      on: inner.on.bind(inner) as AudioPlayerLike["on"],
      async play(): Promise<void> {
        await new Promise<void>((resolve) => {
          resolveDeferredPlay = resolve;
        });
        await inner.play();
      },
      preload: () => inner.preload(),
      pause: () => inner.pause(),
      seek: (sec) => inner.seek(sec),
      get volume() {
        return inner.volume;
      },
      set volume(v) {
        inner.volume = v;
      },
      get rate() {
        return inner.rate;
      },
      set rate(r) {
        inner.rate = r;
      },
      get loop() {
        return inner.loop;
      },
      set loop(l) {
        inner.loop = l;
      },
      get currentTime() {
        return inner.currentTime;
      },
      get duration() {
        return inner.duration;
      },
      get state() {
        return inner.state;
      },
      dispose: () => inner.dispose(),
    };
  };

  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const seedLoader = createEnSeedLoader({ storage });
  const voicePlayer = createVoicePlayer({ createPlayer: deferredFactory });
  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    seedLoader,
    playbackNow: () => virtualClockMs,
    setTimer: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { cb, at: virtualClockMs + ms });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });

  await store.hydrate();
  await store.collectVocab({
    word: "context",
    lemma: "context",
    clipId: seg0.id,
    context: seg0.sentences[1]!,
  });
  store.openVault();
  store.setPlaybackRate(0.85);

  // 1. Pending startup: play() not yet resolved -> zero stop timers armed
  const playPromise = store.playVocabContext("en:vocab:context");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(timers.size).toBe(0);
  advanceTimers(10_000);
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:context");

  // 2. Confirm playback -> timer armed; emit last progress 17ms before 13.72s
  resolveDeferredPlay!();
  const playRes = await playPromise;
  expect(playRes.ok).toBe(true);
  expect(timers.size).toBe(1);
  expect(voicePlayer.state).toBe("playing");
  expect(voicePlayer.rate).toBe(0.85);

  records[0]!.emitProgress(13.703, seg0.estimatedDurationSec);
  expect(voicePlayer.state).toBe("playing");
  expect(timers.size).toBe(1);

  // 3. Advance 25ms (< 160ms) without any further progress events -> exact stop & 1.0x reset
  advanceTimers(25);
  expect(voicePlayer.state).toBe("idle");
  expect(voicePlayer.rate).toBe(1.0);
  expect(records[0]!.disposed).toBe(true);
  expect(store.getState().vaultPlaybackEntityId).toBeNull();
  expect(timers.size).toBe(0);

  // 4. Regression R2.1: buffering=true pauses stop timer across deadline, ignores rate/progress re-arming, and resumes accurately on buffering=false
  store.setPlaybackRate(0.85);
  const playBuf = await store.playVocabContext("en:vocab:context");
  expect(playBuf.ok).toBe(true);
  const bufRec = records[records.length - 1]!;
  expect(voicePlayer.state).toBe("playing");
  expect(voicePlayer.rate).toBe(0.85);
  expect(timers.size).toBe(1);

  // At 13.55s (170ms media remaining -> 200ms wall-clock at 0.85x), enter buffering via real VoicePlayer buffer event
  bufRec.emitProgress(13.55, seg0.estimatedDurationSec);
  expect(timers.size).toBe(1);
  bufRec.emitBuffer(true);
  expect(timers.size).toBe(0);

  // Advance 220ms (past original 200ms deadline) -> must stay playing and undisposed
  advanceTimers(220);
  expect(voicePlayer.state).toBe("playing");
  expect(voicePlayer.src).toBe("https://koe-cdn.eruoo.dev/en/hash0/audio.m4a");
  expect(bufRec.disposed).toBe(false);
  expect(timers.size).toBe(0);

  // During buffering: setPlaybackRate(1.0) and progress < endSec update anchor/rate without arming timer
  store.setPlaybackRate(1.0);
  expect(voicePlayer.rate).toBe(1.0);
  expect(timers.size).toBe(0);
  bufRec.emitProgress(13.6, seg0.estimatedDurationSec);
  expect(timers.size).toBe(0);
  advanceTimers(300);
  expect(voicePlayer.state).toBe("playing");
  expect(bufRec.disposed).toBe(false);
  expect(timers.size).toBe(0);

  // Resume from buffering -> re-arms for (13.72 - 13.60) / 1.0 = 120ms
  bufRec.emitBuffer(false);
  expect(timers.size).toBe(1);
  advanceTimers(100);
  expect(voicePlayer.state).toBe("playing");
  expect(bufRec.disposed).toBe(false);
  expect(timers.size).toBe(1);

  advanceTimers(25);
  expect(voicePlayer.state).toBe("idle");
  expect(voicePlayer.src).toBeNull();
  expect(voicePlayer.rate).toBe(1.0);
  expect(bufRec.disposed).toBe(true);
  expect(store.getState().vaultPlaybackEntityId).toBeNull();
  expect(timers.size).toBe(0);

  // 5. Mid-sentence rate switch (0.85x -> 1.0x) recalculates remaining time & JA takeover is never stopped
  store.setPlaybackRate(0.85);
  const play2 = await store.playVocabContext("en:vocab:context");
  expect(play2.ok).toBe(true);
  advanceTimers(1_000); // 0.85s media elapsed -> 9.85s
  store.setPlaybackRate(1.0);
  expect(voicePlayer.rate).toBe(1.0);
  // JA takes over VoicePlayer before timer fires -> timer must NOT touch JA
  await voicePlayer.play("asset:/ja/a.m4a", { rate: 1.0 });
  const jaRec = records[records.length - 1]!;
  advanceTimers(10_000);
  expect(jaRec.disposed).toBe(false);
  expect(voicePlayer.src).toBe("asset:/ja/a.m4a");
  expect(voicePlayer.state).toBe("playing");

  store.dispose();
  expect(timers.size).toBe(0);
});

test("Regression R3: cancelling same word or switching to another word while word_timings is loading prevents late playback", async () => {
  const seg0 = EN_SEED_SCRIPTS[0]!;
  const seg1 = EN_SEED_SCRIPTS[1]!;
  const timings0 = buildAlignedTimingsForSegment(0);

  const manifest: EnSeedPackManifest = {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: 2,
    segments: [
      {
        id: seg0.id,
        order: seg0.order,
        tier: seg0.tier,
        title: seg0.title,
        topic: seg0.topic,
        durationSec: seg0.estimatedDurationSec,
        sentenceCount: seg0.sentences.length,
        wordCount: seg0.sentences.reduce(
          (sum, s) => sum + tokenizeWords(s).length,
          0,
        ),
        audioPath: "en/hash0/audio.m4a",
        timingsPath: "en/hash0/word_timings.json",
        breakdownPath: "en/hash0/breakdown.json",
        waveformPath: "en/hash0/waveform.json",
      },
      {
        id: seg1.id,
        order: seg1.order,
        tier: seg1.tier,
        title: seg1.title,
        topic: seg1.topic,
        durationSec: seg1.estimatedDurationSec,
        sentenceCount: seg1.sentences.length,
        wordCount: seg1.sentences.reduce(
          (sum, s) => sum + tokenizeWords(s).length,
          0,
        ),
        audioPath: "en/hash1/audio.m4a",
        timingsPath: "en/hash1/word_timings.json",
        breakdownPath: "en/hash1/breakdown.json",
        waveformPath: "en/hash1/waveform.json",
      },
    ],
  };

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
  });
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const baseLoader = createEnSeedLoader({ storage });

  const deferredResolvers: Array<(val: EnWordTimingsFile | null) => void> = [];
  const customLoader = Object.assign(Object.create(Object.getPrototypeOf(baseLoader)), baseLoader, {
    resolveSegmentWordTimings: async (
      segment: { readonly id: string },
    ): Promise<EnWordTimingsFile | null> => {
      if (segment.id === seg0.id) {
        return new Promise<EnWordTimingsFile | null>((resolve) => {
          deferredResolvers.push(resolve);
        });
      }
      return null;
    },
  });

  const { factory, records } = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: factory });
  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    seedLoader: customLoader,
  });

  await store.hydrate();
  await store.collectVocab({
    word: "context",
    lemma: "context",
    clipId: seg0.id,
    context: seg0.sentences[1]!,
  });
  await store.collectVocab({
    word: "prefix",
    lemma: "prefix",
    clipId: seg1.id,
    context: seg1.sentences[0]!,
  });

  store.openVault();

  // Case 1: Same-word re-click during pending word_timings cancels immediately
  const firstCall = store.playVocabContext("en:vocab:context");
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:context");
  expect(store.getState().playbackState).toBe("loading");

  const toggleStop = await store.playVocabContext("en:vocab:context");
  expect(toggleStop).toEqual({
    ok: true,
    entityId: "en:vocab:context",
    stopped: true,
  });
  expect(store.getState().vaultPlaybackEntityId).toBeNull();
  expect(store.getState().playbackState).toBe("idle");

  // Late resolution of first word_timings must NOT start audio
  deferredResolvers.shift()!(timings0);
  const firstResult = await firstCall;
  expect(firstResult.ok).toBe(false);
  if (!firstResult.ok) {
    expect(firstResult.reason).toBe("cancelled");
  }
  expect(records).toHaveLength(0);

  // Case 2: Switch to different word during pending word_timings cancels old and plays new cleanly
  const secondCallA = store.playVocabContext("en:vocab:context");
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:context");

  const playB = await store.playVocabContext("en:vocab:prefix");
  expect(playB.ok).toBe(true);
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:prefix");
  expect(records).toHaveLength(1);
  expect(records[0]!.src).toBe("https://koe-cdn.eruoo.dev/en/hash1/audio.m4a");

  // Late resolution of word A's timings must NOT clobber word B
  deferredResolvers.shift()!(timings0);
  const resA = await secondCallA;
  expect(resA.ok).toBe(false);
  if (!resA.ok) {
    expect(resA.reason).toBe("cancelled");
  }
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:prefix");
  expect(records).toHaveLength(1);
  expect(records[0]!.disposed).toBe(false);

  store.dispose();
});

test("Regression R4: backend.keys() failure on cold start never rejects ensureHydrated, shows load error instead of empty vault, and recovers on retry", async () => {
  // 1. Store-level cold-start fault injection + recovery
  const backend = createMemoryBackend();
  const storage1 = createKoeStorage({ backend });
  const syncClient1 = createSyncClient({ storage: storage1 });
  const { factory } = createMockAudioFactory();
  const setupStore = createEnStore({
    storage: storage1,
    voicePlayer: createVoicePlayer({ createPlayer: factory }),
    syncClient: syncClient1,
  });
  await setupStore.hydrate();
  const seg = EN_SEED_SCRIPTS[0]!;
  await setupStore.collectVocab({
    word: "slices",
    lemma: "slices",
    clipId: seg.id,
    gloss: "切分、拆成小块",
    context: seg.sentences[0]!,
  });
  setupStore.dispose();

  backend.failNextReads = true;
  const storage2 = createKoeStorage({ backend });
  const store2 = createEnStore({
    storage: storage2,
    voicePlayer: createVoicePlayer({ createPlayer: factory }),
    syncClient: createSyncClient({ storage: storage2 }),
  });

  // ensureHydrated() must resolve cleanly without throwing
  await store2.ensureHydrated();
  expect(store2.getState().vocabLoadError).not.toBeNull();
  expect(store2.getState().vocabNotice).not.toBeNull();

  store2.openVault();
  await store2.flushPendingVocabWrites();
  expect(store2.getState().vocabLoadError).not.toBeNull();

  // Heal backend and retry -> recovers persisted word cleanly
  backend.failNextReads = false;
  await store2.refreshVocabCount();
  expect(store2.getState().vocabLoadError).toBeNull();
  expect(store2.getState().vocabNotice).toBeNull();
  expect(store2.getState().vocabCount).toBe(1);
  expect(store2.getState().vocabStates["en:vocab:slices"]?.word).toBe("slices");
  store2.dispose();

  // 2. Real UI verification via EnVaultReadErrorHarness: never displays empty vault on read failure
  const app = await open("./__fixtures__/EnVaultReadErrorHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  await app.waitFor("id:en-home-view");
  await app.press("id:en-vocab-pill");
  await app.waitFor("id:en-vault-view");
  await app.waitFor("id:en-vault-load-error");

  expect(app.shows("id:en-vault-empty")).toBe(false);
  expect(app.shows("id:en-vault-retry-load-btn")).toBe(true);
  const errorText = app.texts().join(" ");
  expect(errorText).toContain("暂时无法读取本地词库");
  expect(errorText).not.toContain("待唤醒词库还是空的");

  // Heal storage and press retry -> persisted word loads immediately
  await app.press("id:r4-heal-storage-btn");
  await app.press("id:en-vault-retry-load-btn");
  await app.waitFor("id:en-vault-item-en:vocab:slices");
  expect(app.shows("id:en-vault-load-error")).toBe(false);
  expect(app.texts().join(" ")).toContain("已收藏 1 词 · 可随时回听");
});

test("PR-C4 Fix R3: background manifest sync during playVocabContext word_timings loading defers cleanly instead of cancelling vault playback", async () => {
  const seg0 = EN_SEED_SCRIPTS[0]!;
  const makeVaultManifest = (
    version: string,
    hashPrefix: string,
  ): EnSeedPackManifest => {
    const subset = EN_SEED_SCRIPTS.slice(0, 2);
    return {
      version,
      generatedAt: "2026-12-19T00:00:00.000Z",
      totalSegments: subset.length,
      segments: subset.map((s, idx) => ({
        id: s.id,
        order: idx + 1,
        tier: s.tier,
        title: s.title,
        topic: s.topic,
        durationSec: s.estimatedDurationSec,
        sentenceCount: s.sentences.length,
        wordCount: s.sentences.reduce(
          (sum, sentence) => sum + tokenizeWords(sentence).length,
          0,
        ),
        audioPath: `en/${hashPrefix}0${idx + 1}/audio.m4a`,
        timingsPath: `en/${hashPrefix}0${idx + 1}/word_timings.json`,
        breakdownPath: `en/${hashPrefix}0${idx + 1}/breakdown.json`,
        waveformPath: `en/${hashPrefix}0${idx + 1}/waveform.json`,
      })),
      hashAlgorithm: "hmac-sha256",
    };
  };
  const manifestV1 = makeVaultManifest("1.0.0", "vault");
  const manifestV2 = makeVaultManifest("2.0.0", "v2vault");
  const v1Timings = buildAlignedTimingsForSegment(0);

  let timingsStartedResolve!: () => void;
  const timingsStarted = new Promise<void>((res) => {
    timingsStartedResolve = res;
  });
  let timingsGateResolve!: () => void;
  const timingsGate = new Promise<void>((res) => {
    timingsGateResolve = res;
  });

  const net = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (input) => {
      if (input.endsWith("word_timings.json")) {
        timingsStartedResolve();
        await timingsGate;
        return new Response(JSON.stringify(v1Timings), {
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

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestV1),
  });
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const { factory, records } = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: factory });

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    networkClient: net,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  await store.hydrate();
  expect(store.getState().manifestVersion).toBe("1.0.0");

  await store.collectVocab({
    word: "slices",
    lemma: "slices",
    clipId: seg0.id,
    gloss: "切分、拆成小块",
    context: seg0.sentences[0]!,
  });

  store.openVault();

  // 1. User triggers vault sentence playback -> pauses while fetching word_timings.json (before voicePlayer.play)
  const playPromise = store.playVocabContext("en:vocab:slices");
  await timingsStarted;
  expect(records).toHaveLength(0);
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:slices");
  expect(store.getState().playbackState).toBe("loading");

  // 2. Background manifest sync fetches v2 while vault play is still preparing -> MUST defer, NOT cancel!
  expect(await store.ensureRemoteSeedPackSynced()).toBe(true);
  expect(store.getState().vaultPlaybackEntityId).toBe("en:vocab:slices");
  expect(store.getState().playbackState).toBe("loading");
  expect(store.getState().manifestVersion).toBe("1.0.0");
  expect(
    JSON.parse(backend.data.get(EN_SEED_STORAGE_KEYS.MANIFEST)!).version,
  ).toBe("2.0.0");

  // 3. word_timings resolves -> vault playback completes cleanly with v1 aligned audio!
  timingsGateResolve();
  const playResult = await playPromise;
  expect(playResult.ok).toBe(true);
  if (playResult.ok && !playResult.stopped) {
    expect(playResult.source).toBe("aligned");
    expect(playResult.src).toBe("https://koe-cdn.eruoo.dev/en/vault01/audio.m4a");
  }
  expect(records).toHaveLength(1);
  expect(records[0]!.disposed).toBe(false);
  expect(store.getState().playbackState).toBe("playing");

  // 4. Stopping vault playback (or leaving vault) safely consumes deferred v2 catalog
  store.stopVaultPlayback();
  expect(store.getState().manifestVersion).toBe("2.0.0");
  expect(store.getState().segments[0]!.audioUrl).toBe(
    "https://koe-cdn.eruoo.dev/en/v2vault01/audio.m4a",
  );

  store.dispose();
  voicePlayer.dispose();
});
