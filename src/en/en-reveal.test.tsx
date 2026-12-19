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
  type EnVocabSnapshot,
  type ReviewEvent,
  type SyncResponse,
} from "../core/sync-types.ts";
import { replayEnVocabEvents } from "../core/en-fsrs.ts";
import {
  createKoeStorage,
  createNetworkClient,
  createVoicePlayer,
  type AudioPlayerLike,
  type StorageBackend,
} from "../platform/index.ts";
import { createSyncClient } from "../sync/index.ts";
import {
  bindWordSyncToVoicePlayer,
  buildEnVocabEntityId,
  buildWordTimeline,
  createCachedAssetEnvelope,
  createEnSeedLoader,
  createEnStore,
  createWhisperShadowingController,
  createWordSyncEngine,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  EN_SEED_STORAGE_KEYS,
  EN_WHISPER_PAUSE_MS,
  findActiveWordIndex,
  matchVocabNotesToWords,
  normalizeVocabLemma,
  projectEnVocabStates,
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
}

function createMemoryBackend(
  initial: Record<string, string> = {},
): MemoryStorageBackend {
  const data = new Map<string, string>(Object.entries(initial));
  const failQuotaOnKeys = new Set<string>();
  const cardsWriteKeys: string[] = [];

  return {
    data,
    failQuotaOnKeys,
    cardsWriteKeys,
    async getItem(key: string): Promise<string | null> {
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
      return Array.from(data.keys());
    },
    async clear(): Promise<void> {
      data.clear();
    },
  };
}

interface MockAudioPlayerRecord {
  readonly src: string;
  readonly seekHistory: number[];
  readonly rateHistory: number[];
  playCalls: number;
  pauseCalls: number;
  disposed: boolean;
  emitProgress(currentTime: number, duration?: number): void;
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
        state = "idle";
        for (const fn of errorListeners) {
          fn({ code: "ERR_SIMULATED", message });
        }
      },
    };
    records.push(record);

    return {
      on: ((event: string, listener: unknown) => {
        if (event === "progress") {
          const fn = listener as (e: AudioProgress) => void;
          progressListeners.add(fn);
          return () => {
            progressListeners.delete(fn);
          };
        }
        if (event === "end") {
          const fn = listener as () => void;
          endListeners.add(fn);
          return () => {
            endListeners.delete(fn);
          };
        }
        if (event === "error") {
          const fn = listener as (e: AudioErrorInfo) => void;
          errorListeners.add(fn);
          return () => {
            errorListeners.delete(fn);
          };
        }
        return () => {};
      }) as AudioPlayerLike["on"],
      async play() {
        record.playCalls += 1;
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
        state = "idle";
        progressListeners.clear();
        endListeners.clear();
        errorListeners.clear();
      },
    };
  };
  return { records, factory };
}

function buildAlignedTimingsForSegment(
  segment = EN_SEED_SCRIPTS[0],
): EnWordTimingsFile {
  const tokens: Array<{ word: string; sentenceIndex: number }> = [];
  for (let s = 0; s < segment.sentences.length; s += 1) {
    for (const tok of tokenizeWords(segment.sentences[s]!)) {
      tokens.push({ word: tok, sentenceIndex: s });
    }
  }
  const totalMs = segment.estimatedDurationSec * 1000;
  return {
    segmentId: segment.id,
    alignedOnFormat: "m4a",
    audioDurationMs: totalMs,
    words: tokens.map((item, idx) => {
      const startMs = Math.floor((idx * totalMs) / tokens.length);
      const endMs = Math.floor(((idx + 1) * totalMs) / tokens.length);
      return {
        index: idx,
        word: item.word,
        startMs,
        endMs: Math.max(startMs, endMs),
        sentenceIndex: item.sentenceIndex,
      };
    }),
  };
}

function buildSingleSegmentManifest(
  segment = EN_SEED_SCRIPTS[0],
): EnSeedPackManifest {
  return {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: 1,
    segments: [
      {
        id: segment.id,
        order: 1,
        tier: segment.tier,
        title: segment.title,
        topic: segment.topic,
        durationSec: segment.estimatedDurationSec,
        sentenceCount: segment.sentences.length,
        wordCount: segment.sentences.reduce(
          (sum, s) => sum + tokenizeWords(s).length,
          0,
        ),
        audioPath: "en/seg01/audio.m4a",
        timingsPath: "en/seg01/word_timings.json",
        breakdownPath: "en/seg01/breakdown.json",
        waveformPath: "en/seg01/waveform.json",
      },
    ],
    hashAlgorithm: "hmac-sha256",
  };
}

test("WordSyncEngine: progress anchor + rAF interpolation fires ONLY on word-index change, supports 0.85x, and cleans up rAF on pause/dispose", () => {
  const seg = EN_SEED_SCRIPTS[0];
  const timings = buildAlignedTimingsForSegment(seg);
  const timeline = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
    timings,
  });
  expect(timeline.source).toBe("aligned");
  expect(timeline.words.length).toBe(timings.words.length);

  let wallMs = 5000;
  let nextFrameId = 1;
  const frames = new Map<number, (ts: number) => void>();
  let cancelCount = 0;
  const emitted: Array<{ wordIndex: number; sentenceIndex: number }> = [];

  const engine = createWordSyncEngine({
    timeline,
    onActiveWordChange: (wordIndex, sentenceIndex) => {
      emitted.push({ wordIndex, sentenceIndex });
    },
    now: () => wallMs,
    scheduleFrame: (cb) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      if (frames.delete(id)) {
        cancelCount += 1;
      }
    },
  });

  const runNextFrame = (advanceMs: number) => {
    wallMs += advanceMs;
    const entry = frames.entries().next();
    if (!entry.done) {
      const [id, cb] = entry.value;
      frames.delete(id);
      cb(wallMs);
    }
  };

  // Start at 0s (word 0): notifies once
  engine.start(0, 1.0);
  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.wordIndex).toBe(0);
  expect(frames.size).toBe(1);

  // Tick 5 frames inside word 0 (every 30ms -> 150ms < word 1 startSec ~465ms) -> ZERO extra notifications!
  const word1StartMs = timeline.words[1]!.startSec * 1000;
  const safeStep = Math.max(10, Math.floor(word1StartMs / 8));
  for (let i = 0; i < 5; i += 1) {
    runNextFrame(safeStep);
  }
  expect(emitted).toHaveLength(1);

  // Advance across word 1 start boundary -> emits word 1 ONCE
  runNextFrame(word1StartMs);
  expect(emitted.length).toBeGreaterThanOrEqual(2);
  expect(emitted[emitted.length - 1]?.wordIndex).toBeGreaterThanOrEqual(1);

  // Switch rate to 0.85x mid-playback without backward jump
  const beforeRateTime = engine.getInterpolatedTimeSec();
  engine.setRate(0.85);
  expect(
    Math.abs(engine.getInterpolatedTimeSec() - beforeRateTime),
  ).toBeLessThan(0.01);

  // Sync anchor from 4Hz AudioPlayer progress to word 10
  const targetWord = timeline.words[10]!;
  engine.syncAnchor(targetWord.startSec + 0.01, 0.85);
  expect(engine.getActiveWordIndex()).toBe(10);
  expect(emitted[emitted.length - 1]?.wordIndex).toBe(10);

  // Pause cancels pending rAF immediately with zero leaks
  engine.pause();
  expect(engine.isRunning()).toBe(false);
  expect(engine.hasScheduledFrame()).toBe(false);
  expect(frames.size).toBe(0);
  expect(cancelCount).toBeGreaterThanOrEqual(1);

  // Bind to VoicePlayer: ignores JA audio completely, reacts to EN audio, cleans up on dispose
  const mockAudio = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: mockAudio.factory });
  const unbind = bindWordSyncToVoicePlayer(engine, voicePlayer, {
    isActiveSource: (src) => src === "https://koe-cdn.eruoo.dev/en/seg01/audio.m4a",
  });

  // JA audio progress must NOT move EN word index
  void voicePlayer.play("asset:/ja/a.m4a");
  mockAudio.records[0]?.emitProgress(5.0, 10.0);
  expect(engine.getActiveWordIndex()).toBe(10);

  // Dispose cleans up listeners & rAF cleanly
  unbind();
  expect(engine.hasScheduledFrame()).toBe(false);
  expect(findActiveWordIndex(timeline.words, targetWord.startSec)).toBe(10);
});

test("EnStore reveal playback & vocab collection: point-word seek, Outbox-only write (zero putSnapshot), atomic sync/relaunch projection, and quota honesty", async () => {
  const seg = EN_SEED_SCRIPTS[0];
  const manifest = buildSingleSegmentManifest(seg);
  const timings = buildAlignedTimingsForSegment(seg);

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
    [timingsCacheKey(seg.id)]: JSON.stringify(
      createCachedAssetEnvelope(timings, {
        assetPath: "en/seg01/word_timings.json",
        manifestVersion: EN_SEED_PACK_SCHEMA_VERSION,
      }),
    ),
  });
  const storage = createKoeStorage({ backend });
  const mockAudio = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: mockAudio.factory });

  let lastSubmittedEvents: ReviewEvent[] = [];
  const networkClient = createNetworkClient({
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        events: ReviewEvent[];
      };
      lastSubmittedEvents = body.events;
      const snapshots: EnVocabSnapshot[] = body.events.map((ev, idx) =>
        replayEnVocabEvents(ev.entity_id, [ev as never], 10 + idx),
      );
      const response: SyncResponse = {
        accepted_event_ids: body.events.map((e) => e.event_id),
        snapshots,
        cursor: 10 + body.events.length,
        server_seq: 10 + body.events.length,
      };
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const syncClient = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "en-reveal-test-token",
  });
  await syncClient.hydrate();

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    now: () => 1_735_000_000_000,
  });
  await store.hydrate();

  // Complete Step 1 -> enter Step 2 reveal
  store.selectSegment(seg.id, { enterBlind: true });
  await store.setSelfRating("partial");
  await store.selectKeywordChoice(0);
  expect(await store.enterRevealStep()).toBe(true);

  // Wait for cached timings to resolve into state
  await new Promise((r) => setTimeout(r, 15));
  expect(store.getState().activeWordTimings?.segmentId).toBe(seg.id);

  // Click word #8 while paused/idle at 0.85x -> plays from exact word.startSec at 0.85x
  store.setPlaybackRate(0.85);
  const targetWordSec = Number((timings.words[8]!.startMs / 1000).toFixed(3));
  await store.seekTo(targetWordSec, { autoPlay: true });
  expect(mockAudio.records).toHaveLength(1);
  expect(mockAudio.records[0]?.seekHistory).toContain(targetWordSec);
  expect(mockAudio.records[0]?.rateHistory[0]).toBe(0.85);

  // Click word #14 while playing -> seeks directly without recreating player
  const secondWordSec = Number((timings.words[14]!.startMs / 1000).toFixed(3));
  await store.seekTo(secondWordSec, { autoPlay: true });
  expect(mockAudio.records).toHaveLength(1);
  expect(mockAudio.records[0]?.seekHistory).toContain(secondWordSec);

  // Collect "boilerplate" -> enqueues valid EnVocabCollectEvent, NEVER calls putSnapshot!
  const collectRes = await store.collectVocab({
    word: "boilerplate",
    lemma: "boilerplate",
    clipId: seg.id,
    gloss: "样板文本、重复套话",
    context: seg.sentences[2],
  });
  expect(collectRes.ok).toBe(true);
  if (collectRes.ok) {
    expect(collectRes.entityId).toBe("en:vocab:boilerplate");
    expect(collectRes.alreadyCollected).toBe(false);
    expect(collectRes.event).toBeDefined();
    const validation = validateReviewEvent(collectRes.event);
    expect(validation.ok).toBe(true);
  }
  expect(backend.cardsWriteKeys).toHaveLength(0);
  expect(store.isVocabCollected("boilerplate")).toBe(true);
  expect(store.getState().vocabCount).toBe(1);

  // Duplicate collect is idempotent and does NOT enqueue a second event
  const dupRes = await store.collectVocab({
    word: "Boilerplate",
    clipId: seg.id,
    gloss: "样板文本、重复套话",
    context: seg.sentences[2],
  });
  expect(dupRes.ok).toBe(true);
  if (dupRes.ok) {
    expect(dupRes.alreadyCollected).toBe(true);
  }
  const outboxBeforeSync = await storage.readOutbox();
  expect(outboxBeforeSync).toHaveLength(1);

  // Cold restart BEFORE sync: new EnStore hydrate() projects outbox accurately
  const storeColdUnsynced = createEnStore({
    storage,
    voicePlayer,
    syncClient,
  });
  await storeColdUnsynced.hydrate();
  expect(storeColdUnsynced.isVocabCollected("en:vocab:boilerplate")).toBe(true);
  expect(storeColdUnsynced.getState().vocabCount).toBe(1);
  storeColdUnsynced.dispose();

  // Trigger real SyncClient.syncNow(): moves event to authoritative cards:xx snapshot and clears outbox
  const syncRes = await syncClient.syncNow();
  expect(syncRes.ok).toBe(true);
  expect(lastSubmittedEvents).toHaveLength(1);
  expect(await storage.readOutbox()).toHaveLength(0);
  expect(backend.cardsWriteKeys.length).toBeGreaterThan(0);

  await store.refreshVocabCount();
  expect(store.isVocabCollected("en:vocab:boilerplate")).toBe(true);
  expect(store.getState().vocabCount).toBe(1);

  // Quota failure on outbox: MUST report error and NEVER claim "collected"
  backend.failQuotaOnKeys.add("outbox");
  const quotaRes = await store.collectVocab({
    word: "inflate",
    clipId: seg.id,
    gloss: "使膨胀、推高",
    context: seg.sentences[1],
  });
  expect(quotaRes.ok).toBe(false);
  if (!quotaRes.ok) {
    expect(quotaRes.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
  }
  expect(store.isVocabCollected("inflate")).toBe(false);
  expect(store.getState().vocabCount).toBe(1);
  expect(store.getState().vocabNotice).toContain("ERR_NSH_QUOTA_EXCEEDED");

  // Clean up: disposing EN store stops EN audio and restores 1.0x rate without touching JA
  store.dispose();
  expect(voicePlayer.state).toBe("idle");
  expect(voicePlayer.rate).toBe(1.0);
});

test("WhisperShadowingController: plays sentence -> 3s silent pause -> skip/pause/resume/complete, and cancels all timers on stop/dispose", () => {
  const seg = EN_SEED_SCRIPTS[0];
  const timeline = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
  });

  let nowMs = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; at: number }>();
  const playedSentences: number[] = [];
  let pauseAudioCalls = 0;

  const ctrl = createWhisperShadowingController({
    sentences: timeline.sentences,
    hasAudio: true,
    pauseDurationMs: EN_WHISPER_PAUSE_MS,
    tickIntervalMs: 500,
    onPlaySentence: (s) => {
      playedSentences.push(s.sentenceIndex);
    },
    onPauseAudio: () => {
      pauseAudioCalls += 1;
    },
    onStateChange: () => {},
    now: () => nowMs,
    setTimer: (cb, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { cb, at: nowMs + delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  const advanceClock = (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      let nextEntry: [number, { cb: () => void; at: number }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].at <= target) {
          if (!nextEntry || entry[1].at < nextEntry[1].at) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) {
        break;
      }
      timers.delete(nextEntry[0]);
      nowMs = nextEntry[1].at;
      nextEntry[1].cb();
    }
    nowMs = target;
  };

  // Sentence 0 starts playing
  ctrl.start(0);
  expect(ctrl.getState().phase).toBe("playing_sentence");
  expect(ctrl.getState().sentenceIndex).toBe(0);
  expect(playedSentences).toEqual([0]);

  // Sentence 0 finishes audio -> automatically pauses & enters 3000ms silent pause
  ctrl.notifyMediaTime(timeline.sentences[0]!.endSec);
  expect(pauseAudioCalls).toBe(1);
  expect(ctrl.getState().phase).toBe("pause_countdown");
  expect(ctrl.getState().pauseDurationMs).toBe(3000);

  // After 1500ms -> ~50% progress
  advanceClock(1500);
  expect(ctrl.getState().phase).toBe("pause_countdown");
  expect(ctrl.getState().pauseProgress).toBeGreaterThanOrEqual(0.45);
  expect(ctrl.getState().pauseProgress).toBeLessThanOrEqual(0.55);

  // Pause mid-countdown -> cancels timers; resume continues remaining 1500ms -> advances to sentence 1
  ctrl.pause();
  expect(ctrl.getState().phase).toBe("paused");
  expect(ctrl.hasActiveTimers()).toBe(false);
  expect(timers.size).toBe(0);

  ctrl.resume();
  expect(ctrl.getState().phase).toBe("pause_countdown");
  advanceClock(1600);
  expect(ctrl.getState().phase).toBe("playing_sentence");
  expect(ctrl.getState().sentenceIndex).toBe(1);
  expect(playedSentences).toEqual([0, 1]);

  // Sentence 1 ends -> skip pause jumps immediately to sentence 2
  ctrl.notifyMediaTime(timeline.sentences[1]!.endSec);
  expect(ctrl.getState().phase).toBe("pause_countdown");
  ctrl.skipPause();
  expect(ctrl.getState().phase).toBe("playing_sentence");
  expect(ctrl.getState().sentenceIndex).toBe(2);

  // Sentence 2 audio ends -> 3000ms countdown completes -> phase === "completed"
  ctrl.notifyAudioEnded();
  expect(ctrl.getState().phase).toBe("pause_countdown");
  advanceClock(3100);
  expect(ctrl.getState().phase).toBe("completed");
  expect(ctrl.getState().active).toBe(false);
  expect(ctrl.hasActiveTimers()).toBe(false);
  expect(timers.size).toBe(0);

  // Start again and dispose immediately -> zero leaked timers
  ctrl.start(0);
  expect(ctrl.hasActiveTimers()).toBe(true);
  ctrl.dispose();
  expect(ctrl.hasActiveTimers()).toBe(false);
  expect(timers.size).toBe(0);
});

test("UI EN-3 & Desktop-EN: point-word seek, gloss + vocab collect (zero putSnapshot + quota honesty), whisper +3s cycle, and Desktop Q3 + Space/R/S/W shortcut guards", async () => {
  const seg0 = EN_SEED_SCRIPTS[0];
  const app = await open("./__fixtures__/EnRevealInteractiveHarness.tsx", {
    width: 1120,
    height: 820,
    colorScheme: "light",
  });

  await app.waitFor("id:en-home-view");
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");

  // Desktop-EN Step 1 dual-column studio renders while STRICTLY preserving Q3 no-spoiler boundary
  expect(app.shows("id:en-blind-desktop-studio")).toBe(true);
  expect(app.shows("id:en-blind-desktop-left")).toBe(true);
  expect(app.shows("id:en-blind-desktop-right")).toBe(true);
  const desktopBlindText = app.texts().join(" ");
  for (const sentence of seg0.sentences) {
    expect(desktopBlindText).not.toContain(sentence);
  }
  for (const note of seg0.vocabNotes) {
    expect(desktopBlindText).not.toContain(note.meaningZh);
    expect(desktopBlindText).not.toContain(note.ipa);
    expect(desktopBlindText).not.toContain(note.contextChunk);
  }
  for (const cue of seg0.linkingCues) {
    expect(desktopBlindText).not.toContain(cue.pronunciationHint);
    expect(desktopBlindText).not.toContain(cue.noteZh);
  }

  // Desktop shortcut 'S' toggles 1.0x -> 0.85x in Step 1; 'W' is a no-op in Step 1
  expect(app.texts()).toContain("1.0x");
  await app.keyboard.press("s");
  await app.waitUntil(() => app.texts().includes("0.85x"));
  await app.keyboard.press("w");
  expect(app.shows("id:en-whisper-bar")).toBe(false);

  // Opening settings drawer (both unfocused AND while editing a text input) blocks desktop 'S'/'W' shortcuts
  await app.press("id:sync-dot-trigger");
  expect(app.shows("id:settings-drawer")).toBe(true);
  await app.keyboard.press("s");
  expect(app.texts()).toContain("0.85x");
  await app.type("id:sync-token-input", "swr");
  expect(app.texts()).toContain("0.85x");
  expect(app.shows("id:en-whisper-bar")).toBe(false);
  await app.press("id:settings-drawer-close");

  // Complete Step 1 -> enter Step 2/3 Desktop-EN dual-column reveal workbench
  await app.press("id:en-rating-partial");
  await app.waitFor("id:en-keyword-check");
  await app.press("id:en-keyword-opt-0");
  await app.press("id:en-enter-reveal-btn");

  await app.waitFor("id:en-reveal-view");
  expect(app.shows("id:en-reveal-desktop-studio")).toBe(true);
  expect(app.shows("id:en-reveal-desktop-left")).toBe(true);
  expect(app.shows("id:en-reveal-desktop-right")).toBe(true);
  expect(app.shows("id:en-linking-cues-card")).toBe(true);

  // Verify zero anxiety terms & zero JA leakage
  const revealAllText = app.texts().join(" ");
  expect(revealAllText).toContain("可能连读参考提示");
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(revealAllText).not.toContain(forbidden);
  }
  for (const jaTerm of FORBIDDEN_JA_TERMS) {
    expect(revealAllText).not.toContain(jaTerm);
  }

  // Toggle Chinese reference takeaway
  await app.press("id:en-reveal-zh-toggle");
  await app.waitFor("id:en-reveal-zh-panel");
  expect(app.texts().join(" ")).toContain("中文参考要点");

  // Click a word in transcript -> seeks audio cleanly and opens contextual gloss card
  await app.waitFor("id:en-word-6");
  await app.press("id:en-word-6");
  await app.waitFor("id:en-vocab-detail");
  await app.waitUntil(() => {
    const probe = app.texts().find((t) => t.startsWith("seek:")) ?? "";
    return !probe.startsWith("seek:-1.00") && probe.includes("cardsWrites:0");
  });

  // Select curated vocab chip "boilerplate" (#2) and collect -> writes ONLY outbox, ZERO cardsWrites!
  await app.press("id:en-vocab-chip-2");
  await app.waitUntil(() => app.texts().includes("boilerplate"));
  await app.press("id:en-vocab-collect-btn");
  await app.waitUntil(() => app.texts().includes("已在词库 ✓"));

  const probeAfterCollect =
    app.texts().find((t) => t.startsWith("seek:")) ?? "";
  expect(probeAfterCollect).toContain("cardsWrites:0");
  expect(probeAfterCollect).toContain("outboxLen:1");
  expect(app.texts().join(" ")).toContain("待唤醒词库 1 词");

  // Simulate outbox quota failure -> collecting another vocab chip shows honest error and NEVER claims "已在词库"
  await app.press("id:harness-toggle-outbox-quota");
  await app.press("id:en-vocab-chip-0");
  await app.waitUntil(() => app.texts().includes("slices"));
  await app.press("id:en-vocab-collect-btn");
  await app.waitFor("id:en-vocab-error-notice");
  expect(app.texts().join(" ")).toContain("ERR_NSH_QUOTA_EXCEEDED");
  expect(app.texts()).not.toContain("已在词库 ✓");
  await app.press("id:harness-toggle-outbox-quota");

  // Desktop 'W' shortcut toggles bottom-bar whisper shadowing (+3s)
  await app.keyboard.press("w");
  await app.waitFor("id:en-whisper-stop-btn");
  // Trigger sentence 0 end -> enters silent pause progress bar with skip button
  await app.press("id:harness-emit-sentence0-end");
  await app.waitFor("id:en-whisper-skip-btn");
  // Skip pause -> advances to sentence 2
  await app.press("id:en-whisper-skip-btn");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("第 2 / 3 句")),
  );

  // Manual word click immediately stops whisper shadowing loop cleanly
  await app.press("id:en-word-0");
  await app.waitUntil(() => !app.shows("id:en-whisper-stop-btn"));

  // R5: Non-curated word ("Most") shows honest no-curated-gloss copy and omits payload.gloss in outbox
  expect(app.texts().join(" ")).toContain(
    "暂无精选释义（收藏时将保留原句语境）",
  );
  expect(app.texts().join(" ")).toContain("点任意单词精准跳播复听");
  await app.press("id:en-vocab-collect-btn");
  await app.waitUntil(() => app.texts().includes("已在词库 ✓"));
  const outboxText =
    app.texts().find((t) => t.startsWith("outbox:")) ?? "outbox:[]";
  const parsedOutbox = JSON.parse(outboxText.slice("outbox:".length)) as Array<{
    entity_id: string;
    payload: Record<string, unknown>;
  }>;
  const mostEvent = parsedOutbox.find((e) => e.entity_id === "en:vocab:most");
  expect(mostEvent).toBeDefined();
  expect(mostEvent?.payload.word).toBe("Most");
  expect(mostEvent?.payload.gloss).toBeUndefined();
  expect(Object.hasOwn(mostEvent?.payload ?? {}, "gloss")).toBe(false);
  expect(typeof mostEvent?.payload.context).toBe("string");

  // R2 + R5 UI regression: mid-playback audio error while non-curated word "Most" is selected
  // immediately enters silent fallback AND displays honest curated-only gloss copy (no "逐词查看释义")
  await app.keyboard.press("w");
  await app.waitFor("id:en-whisper-stop-btn");
  expect(app.texts().join(" ")).toContain("播放原声中");
  await app.press("id:harness-emit-audio-error");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("静音默读节奏中")),
  );
  const errorScreenText = app.texts().join(" ");
  expect(errorScreenText).toContain("暂无精选释义（收藏时将保留原句语境）");
  expect(errorScreenText).toContain(
    "音频暂时无法播放，仍可查看精选释义、收藏原句词或使用静音小声跟读。",
  );
  expect(errorScreenText).not.toContain("逐词查看释义");
  expect(errorScreenText).not.toContain("点词查看语境释义");
  await app.press("id:en-whisper-stop-btn");
  await app.waitUntil(() => !app.shows("id:en-whisper-stop-btn"));

  // Desktop 'S' shortcut toggles rate back 0.85x -> 1.0x, 'R' rewinds, 'Space' toggles playback
  await app.keyboard.press("s");
  await app.waitUntil(() => app.texts().includes("1.0x"));
  await app.keyboard.press("r");
  await app.keyboard.press("space");

  // Disabling whisperPauseEnabled in settings stops and hides whisper start trigger
  await app.press("id:harness-disable-whisper");
  await app.waitFor("id:en-whisper-disabled-note");
  await app.keyboard.press("w");
  expect(app.shows("id:en-whisper-stop-btn")).toBe(false);

  // Resize below 900px -> transitions to mobile layout and unbinds desktop shortcuts
  await app.setViewport(390, 844);
  await app.waitFor("id:en-reveal-mobile-scroll");
  expect(app.shows("id:en-reveal-desktop-studio")).toBe(false);
  await app.keyboard.press("s");
  expect(app.texts()).toContain("1.0x");
});

test("Regression R1: whisper shadowing waits for pending play(), recalculates safety timer on 1.0x -> 0.85x without truncation, and resumes at paused 4.25s", async () => {
  const tenSecSentence = {
    sentenceIndex: 0,
    text: "Ten second test sentence for virtual clock verification.",
    startSec: 0,
    endSec: 10,
    wordStartIndex: 0,
    wordEndIndex: 7,
    words: [],
  };
  const secondSentence = {
    sentenceIndex: 1,
    text: "Second sentence.",
    startSec: 10,
    endSec: 14,
    wordStartIndex: 8,
    wordEndIndex: 9,
    words: [],
  };

  const makeVirtualClock = () => {
    let nowMs = 0;
    let nextId = 1;
    const timers = new Map<number, { cb: () => void; at: number }>();
    return {
      now: () => nowMs,
      timers,
      setTimer: (cb: () => void, delayMs: number) => {
        const id = nextId++;
        timers.set(id, { cb, at: nowMs + delayMs });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        timers.delete(handle as unknown as number);
      },
      advance: (ms: number) => {
        const target = nowMs + ms;
        while (true) {
          let nextEntry: [number, { cb: () => void; at: number }] | null = null;
          for (const entry of timers.entries()) {
            if (entry[1].at <= target) {
              if (!nextEntry || entry[1].at < nextEntry[1].at) {
                nextEntry = entry;
              }
            }
          }
          if (!nextEntry) {
            break;
          }
          timers.delete(nextEntry[0]);
          nowMs = nextEntry[1].at;
          nextEntry[1].cb();
        }
        nowMs = target;
      },
    };
  };

  // --- Part 1: Pending play() past 10.4s MUST NOT arm safety timer or enter pause_countdown; stopping before resolve must not arm zombie timer ---
  const clock1 = makeVirtualClock();
  let resolvePendingPlay!: () => void;
  const pendingPlayPromise = new Promise<void>((resolve) => {
    resolvePendingPlay = resolve;
  });
  const ctrl1 = createWhisperShadowingController({
    sentences: [tenSecSentence, secondSentence],
    hasAudio: true,
    pauseDurationMs: 3000,
    onPlaySentence: () => pendingPlayPromise,
    onPauseAudio: () => {},
    onStateChange: () => {},
    now: clock1.now,
    setTimer: clock1.setTimer,
    clearTimer: clock1.clearTimer,
  });
  ctrl1.start(0);
  expect(ctrl1.getState().phase).toBe("playing_sentence");
  expect(ctrl1.hasActiveTimers()).toBe(false);
  clock1.advance(10_400);
  expect(ctrl1.getState().phase).toBe("playing_sentence");
  expect(ctrl1.hasActiveTimers()).toBe(false);

  // Stop while play() is still pending -> late resolve MUST NOT arm any timer
  ctrl1.stop();
  resolvePendingPlay();
  await Promise.resolve();
  expect(ctrl1.getState().phase).toBe("idle");
  expect(ctrl1.hasActiveTimers()).toBe(false);
  expect(clock1.timers.size).toBe(0);
  ctrl1.dispose();

  // --- Part 2: Mid-sentence switch 1.0x -> 0.85x MUST NOT truncate at 10.4s (media only at 8.84s) ---
  const clock2 = makeVirtualClock();
  let currentRate = 1.0;
  const ctrl2 = createWhisperShadowingController({
    sentences: [tenSecSentence, secondSentence],
    hasAudio: true,
    pauseDurationMs: 3000,
    getPlaybackRate: () => currentRate,
    onPlaySentence: () => ({ ok: true }),
    onPauseAudio: () => {},
    onStateChange: () => {},
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
  });
  ctrl2.start(0);
  expect(ctrl2.hasActiveTimers()).toBe(true);
  // Immediately switch to 0.85x -> 10s media takes ~11.765s wall time (at 10.4s media is only at 8.84s)
  currentRate = 0.85;
  ctrl2.setPlaybackRate(0.85);
  clock2.advance(10_400);
  expect(ctrl2.getState().phase).toBe("playing_sentence");
  expect(ctrl2.getState().sentenceIndex).toBe(0);
  // Report real media progress at 8.84s -> still playing_sentence
  ctrl2.notifyMediaTime(8.84);
  expect(ctrl2.getState().phase).toBe("playing_sentence");
  // Report real media reaching end (10.0s) -> NOW transitions to pause_countdown
  ctrl2.notifyMediaTime(10.0);
  expect(ctrl2.getState().phase).toBe("pause_countdown");
  ctrl2.dispose();

  // --- Part 3: Pause at 4.25s and resume MUST resume from 4.25s (NOT restart at 0s) ---
  const clock3 = makeVirtualClock();
  const playStarts: Array<{ sentenceIndex: number; startSec: number }> = [];
  const ctrl3 = createWhisperShadowingController({
    sentences: [tenSecSentence, secondSentence],
    hasAudio: true,
    pauseDurationMs: 3000,
    onPlaySentence: (sentence, startSec) => {
      playStarts.push({ sentenceIndex: sentence.sentenceIndex, startSec });
      return { ok: true };
    },
    onPauseAudio: () => {},
    onStateChange: () => {},
    now: clock3.now,
    setTimer: clock3.setTimer,
    clearTimer: clock3.clearTimer,
  });
  ctrl3.start(0);
  expect(playStarts).toEqual([{ sentenceIndex: 0, startSec: 0 }]);

  clock3.advance(4_250);
  ctrl3.notifyMediaTime(4.25);
  ctrl3.pause();
  expect(ctrl3.getState().phase).toBe("paused");
  expect(ctrl3.getState().pausedFromPhase).toBe("playing_sentence");
  expect(ctrl3.getState().pausedMediaTimeSec).toBe(4.25);
  expect(ctrl3.hasActiveTimers()).toBe(false);

  ctrl3.resume();
  expect(ctrl3.getState().phase).toBe("playing_sentence");
  expect(playStarts).toEqual([
    { sentenceIndex: 0, startSec: 0 },
    { sentenceIndex: 0, startSec: 4.25 },
  ]);
  ctrl3.dispose();
});

test("Regression R2: VoicePlayer error and rejected playOwnedFrom reliably reach WordSync + WhisperShadowing (silent fallback) even when EnStore error listener runs first", async () => {
  const seg = EN_SEED_SCRIPTS[0];
  const manifest = buildSingleSegmentManifest(seg);
  const timings = buildAlignedTimingsForSegment(seg);
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
    [timingsCacheKey(seg.id)]: JSON.stringify(
      createCachedAssetEnvelope(timings, {
        assetPath: "en/seg01/word_timings.json",
        manifestVersion: EN_SEED_PACK_SCHEMA_VERSION,
      }),
    ),
  });
  const storage = createKoeStorage({ backend });
  const mockAudio = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: mockAudio.factory });
  const store = createEnStore({ storage, voicePlayer });
  await store.hydrate();

  store.selectSegment(seg.id, { enterBlind: true });
  await store.setSelfRating("partial");
  await store.selectKeywordChoice(0);
  expect(await store.enterRevealStep()).toBe(true);

  const timeline = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
    timings,
  });

  // Part 1: Mid-playback VoicePlayer error (EnStore registered voicePlayer.onError FIRST)
  let wordSyncErrorCalls = 0;
  let storeErrorCalls = 0;
  const engine = createWordSyncEngine({
    timeline,
    onActiveWordChange: () => {},
  });
  const whisper = createWhisperShadowingController({
    sentences: timeline.sentences,
    hasAudio: true,
    pauseDurationMs: 3000,
    silentSentenceDurationMs: 500,
    onPlaySentence: (_s, startSec) => store.playSegmentFrom(startSec),
    onPauseAudio: () => store.pausePlayback(),
    onStateChange: () => {},
  });
  const unbindSync = bindWordSyncToVoicePlayer(engine, voicePlayer, {
    isActiveSource: (src) => store.isOwnedAudioSource(src),
    onPlaybackError: () => {
      wordSyncErrorCalls += 1;
      whisper.notifyAudioError();
    },
  });
  const unsubStoreErr = store.onPlaybackError(() => {
    storeErrorCalls += 1;
    whisper.notifyAudioError();
  });

  whisper.start(0);
  await new Promise((r) => setTimeout(r, 10));
  expect(whisper.getState().phase).toBe("playing_sentence");
  expect(whisper.getState().silentFallback).toBe(false);

  // Inject real player error event -> MUST reach both WordSync (1 call) and Store (1 call) and switch whisper to silentFallback
  mockAudio.records[0]!.emitError("Simulated mid-stream decoder error");
  expect(wordSyncErrorCalls).toBe(1);
  expect(storeErrorCalls).toBe(1);
  expect(whisper.getState().phase).toBe("playing_sentence");
  expect(whisper.getState().silentFallback).toBe(true);

  whisper.dispose();
  unsubStoreErr();
  unbindSync();
  store.dispose();

  // Part 2: Rejected play() promise returns { ok: false } from playSegmentFrom() and immediately enters silent fallback
  const rejectPlayer = createVoicePlayer({
    createPlayer: (): AudioPlayerLike => ({
      on: (() => () => {}) as AudioPlayerLike["on"],
      async play() {
        throw new Error("Simulated play rejection");
      },
      preload() {},
      pause() {},
      seek() {},
      volume: 1,
      rate: 1,
      loop: false,
      currentTime: 0,
      duration: 27,
      state: "idle",
      dispose() {},
    }),
  });
  const store2 = createEnStore({ storage, voicePlayer: rejectPlayer });
  await store2.hydrate();
  store2.selectSegment(seg.id, { enterBlind: true });
  await store2.setSelfRating("partial");
  await store2.selectKeywordChoice(0);
  expect(await store2.enterRevealStep()).toBe(true);

  const playRes = await store2.playSegmentFrom(0);
  expect(playRes.ok).toBe(false);

  const whisper2 = createWhisperShadowingController({
    sentences: timeline.sentences,
    hasAudio: true,
    pauseDurationMs: 3000,
    silentSentenceDurationMs: 500,
    onPlaySentence: (_s, startSec) => store2.playSegmentFrom(startSec),
    onPauseAudio: () => store2.pausePlayback(),
    onStateChange: () => {},
  });
  whisper2.start(0);
  await new Promise((r) => setTimeout(r, 15));
  expect(whisper2.getState().phase).toBe("playing_sentence");
  expect(whisper2.getState().silentFallback).toBe(true);

  whisper2.dispose();
  store2.dispose();
});

test("Regression R3: delayed hydrate() blocked on loadCatalog() never rolls back concurrent collectVocab() projection", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const mockAudio = createMockAudioFactory();
  const voicePlayer = createVoicePlayer({ createPlayer: mockAudio.factory });
  const syncClient = createSyncClient({ storage });
  await syncClient.hydrate();

  const realLoader = createEnSeedLoader({ storage });
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });

  const delayedLoader = Object.assign(Object.create(realLoader), {
    async loadCatalog() {
      await catalogGate;
      return realLoader.loadCatalog();
    },
  });

  const store = createEnStore({
    storage,
    voicePlayer,
    syncClient,
    seedLoader: delayedLoader,
  });

  // Start hydrate(): vocab read finishes immediately with empty (0), while loadCatalog() stays blocked
  const hydratePromise = store.hydrate();
  await new Promise((r) => setTimeout(r, 15));

  // Concurrently collect "alpha" twice while hydrate() is still awaiting loadCatalog()
  const [res1, res2] = await Promise.all([
    store.collectVocab({
      word: "alpha",
      clipId: EN_SEED_SCRIPTS[0].id,
      context: EN_SEED_SCRIPTS[0].sentences[0],
    }),
    store.collectVocab({
      word: "alpha",
      clipId: EN_SEED_SCRIPTS[0].id,
      context: EN_SEED_SCRIPTS[0].sentences[0],
    }),
  ]);
  expect(res1.ok).toBe(true);
  expect(res2.ok).toBe(true);
  expect(store.getState().vocabCount).toBe(1);
  expect(store.isVocabCollected("alpha")).toBe(true);
  expect(await storage.readOutbox()).toHaveLength(1);

  // Release delayed loadCatalog() -> hydrate() completes, vocabCount MUST stay 1 (NOT roll back to 0!)
  releaseCatalog();
  await hydratePromise;

  expect(store.getState().hydrated).toBe(true);
  expect(store.getState().vocabCount).toBe(1);
  expect(store.isVocabCollected("alpha")).toBe(true);

  // Subsequent collect of "alpha" MUST stay idempotent (no duplicate outbox entry)
  const res3 = await store.collectVocab({
    word: "alpha",
    clipId: EN_SEED_SCRIPTS[0].id,
    context: EN_SEED_SCRIPTS[0].sentences[0],
  });
  expect(res3.ok).toBe(true);
  if (res3.ok) {
    expect(res3.alreadyCollected).toBe(true);
  }
  expect(await storage.readOutbox()).toHaveLength(1);
  store.dispose();
});

test("Regression R4: replacing ONLY timingsPath within same manifest version invalidates stale timings & in-flight loads and reloads new timings", async () => {
  const seg = EN_SEED_SCRIPTS[0];
  const baseTimingsA = buildAlignedTimingsForSegment(seg);
  const timingsB: EnWordTimingsFile = {
    ...baseTimingsA,
    aligner: "mlx-whisper-realigned-b",
    words: baseTimingsA.words.map((w, idx) => ({
      ...w,
      startMs: idx === 0 ? 120 : w.startMs,
      endMs: idx === 0 ? Math.max(200, w.endMs) : w.endMs,
    })),
  };

  const manifestA: EnSeedPackManifest = {
    ...buildSingleSegmentManifest(seg),
    segments: [
      {
        ...buildSingleSegmentManifest(seg).segments[0]!,
        timingsPath: "en/seg01/timings-a.json",
      },
    ],
  };
  const manifestB: EnSeedPackManifest = {
    ...manifestA,
    segments: [
      {
        ...manifestA.segments[0]!,
        timingsPath: "en/seg01/timings-b.json",
      },
    ],
  };

  let releaseFetchA!: () => void;
  const fetchAGate = new Promise<void>((resolve) => {
    releaseFetchA = resolve;
  });

  const networkClient = createNetworkClient({
    fetchFn: async (url) => {
      if (String(url).includes("timings-a.json")) {
        await fetchAGate;
        return new Response(JSON.stringify(baseTimingsA), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).includes("timings-b.json")) {
        return new Response(JSON.stringify(timingsB), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifestA),
  });
  const storage = createKoeStorage({ backend });
  const voicePlayer = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const store = createEnStore({ storage, voicePlayer, networkClient });
  await store.hydrate();

  // Enter reveal_ready -> starts in-flight fetch for timings-a.json
  store.selectSegment(seg.id, { enterBlind: true });
  await store.setSelfRating("understood");
  await store.selectKeywordChoice(0);
  expect(await store.enterRevealStep()).toBe(true);
  expect(store.getState().loadingRevealAssets).toBe(true);

  // Swap ONLY timingsPath in persisted manifest (same version 1.0.0, same segmentId, breakdownPath, audioUrl) and re-hydrate
  backend.data.set(EN_SEED_STORAGE_KEYS.MANIFEST, JSON.stringify(manifestB));
  await store.hydrate();

  // New timings-b.json should load cleanly while staying in reveal_ready
  await new Promise((r) => setTimeout(r, 25));
  expect(store.getState().stage).toBe("reveal_ready");
  expect(store.getState().loadingRevealAssets).toBe(false);
  expect(store.getState().activeWordTimings?.aligner).toBe(
    "mlx-whisper-realigned-b",
  );
  expect(store.getState().activeWordTimings?.words[0]?.startMs).toBe(120);

  // Release stale timings-a.json response -> MUST be ignored and NEVER overwrite timings-b or toggle loadingRevealAssets
  releaseFetchA();
  await new Promise((r) => setTimeout(r, 20));
  expect(store.getState().loadingRevealAssets).toBe(false);
  expect(store.getState().activeWordTimings?.aligner).toBe(
    "mlx-whisper-realigned-b",
  );
  expect(store.getState().activeWordTimings?.words[0]?.startMs).toBe(120);

  store.dispose();
});

test("Regression Fix R1 (Round 2): starting whisper shadowing while normal replay is still loading never arms safety timer before real playback starts", async () => {
  const seg = EN_SEED_SCRIPTS[0];
  const manifest = buildSingleSegmentManifest(seg);
  const timings = buildAlignedTimingsForSegment(seg);
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
    [timingsCacheKey(seg.id)]: JSON.stringify(
      createCachedAssetEnvelope(timings, {
        assetPath: "en/seg01/word_timings.json",
        manifestVersion: EN_SEED_PACK_SCHEMA_VERSION,
      }),
    ),
  });
  const storage = createKoeStorage({ backend });

  const pendingResolvers: Array<() => void> = [];
  const voicePlayer = createVoicePlayer({
    createPlayer: (): AudioPlayerLike => {
      let currentTime = 0;
      let rate = 1.0;
      let volume = 1.0;
      let loop = false;
      let state: AudioPlayerState = "idle";
      return {
        on: (() => () => {}) as AudioPlayerLike["on"],
        play() {
          state = "loading";
          return new Promise<void>((resolve) => {
            pendingResolvers.push(() => {
              state = "playing";
              resolve();
            });
          });
        },
        preload() {},
        pause() {
          state = "paused";
        },
        seek(sec: number) {
          currentTime = sec;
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
          return seg.estimatedDurationSec;
        },
        get state() {
          return state;
        },
        dispose() {
          state = "idle";
        },
      };
    },
  });

  const store = createEnStore({ storage, voicePlayer });
  await store.hydrate();
  store.selectSegment(seg.id, { enterBlind: true });
  await store.setSelfRating("partial");
  await store.selectKeywordChoice(0);
  expect(await store.enterRevealStep()).toBe(true);

  const timeline = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
    timings,
  });

  let nowMs = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { cb: () => void; at: number }>();
  const advanceClock = (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      let nextEntry: [number, { cb: () => void; at: number }] | null = null;
      for (const entry of timers.entries()) {
        if (entry[1].at <= target) {
          if (!nextEntry || entry[1].at < nextEntry[1].at) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) {
        break;
      }
      timers.delete(nextEntry[0]);
      nowMs = nextEntry[1].at;
      nextEntry[1].cb();
    }
    nowMs = target;
  };

  // 1. Start normal reveal playback -> player stays in "loading" (pending play())
  const normalReplayPromise = store.togglePlayPause();
  expect(voicePlayer.state).toBe("loading");
  expect(pendingResolvers).toHaveLength(1);

  // 2. Press W to start whisper shadowing while player is still "loading"
  const whisper = createWhisperShadowingController({
    sentences: timeline.sentences,
    hasAudio: true,
    pauseDurationMs: 3000,
    getPlaybackRate: () => store.getState().playbackRate,
    onPlaySentence: (_sentence, startSec) => store.playSegmentFrom(startSec),
    onPauseAudio: () => store.pausePlayback(),
    onStateChange: () => {},
    now: () => nowMs,
    setTimer: (cb, delayMs) => {
      const id = nextTimerId++;
      timers.set(id, { cb, at: nowMs + delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  whisper.start(0);
  await Promise.resolve();
  expect(pendingResolvers).toHaveLength(2);
  expect(voicePlayer.state).toBe("loading");
  expect(whisper.getState().phase).toBe("playing_sentence");
  expect(whisper.hasActiveTimers()).toBe(false);

  // Advance virtual clock 15 seconds while play() is still pending -> MUST NOT enter pause_countdown!
  advanceClock(15_000);
  expect(whisper.getState().phase).toBe("playing_sentence");
  expect(whisper.hasActiveTimers()).toBe(false);

  // 3. Resolve the active whisper play() -> NOW audio really plays & safety timer arms
  pendingResolvers[1]!();
  await new Promise((r) => setTimeout(r, 0));
  expect(voicePlayer.state).toBe("playing");
  expect(whisper.hasActiveTimers()).toBe(true);

  // Media reaches sentence 0 end -> enters pause_countdown cleanly
  whisper.notifyMediaTime(timeline.sentences[0]!.endSec);
  expect(whisper.getState().phase).toBe("pause_countdown");

  // Clean up pending initial promise and dispose
  pendingResolvers[0]!();
  await normalReplayPromise;
  whisper.dispose();
  store.dispose();
});

test("Regression Fix R3 (Round 2): cold-start Store 2 deduplicates against persisted outbox during blocked loadCatalog() and never writes duplicate event", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const voicePlayer = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const syncClient1 = createSyncClient({ storage });
  await syncClient1.hydrate();

  // Store 1 collects "alpha" into outbox and unmounts/disposes
  const store1 = createEnStore({
    storage,
    voicePlayer,
    syncClient: syncClient1,
  });
  await store1.hydrate();
  const firstCollect = await store1.collectVocab({
    word: "alpha",
    clipId: EN_SEED_SCRIPTS[0].id,
    context: EN_SEED_SCRIPTS[0].sentences[0],
  });
  expect(firstCollect.ok).toBe(true);
  expect(await storage.readOutbox()).toHaveLength(1);
  store1.dispose();

  // Store 2 cold-starts with loadCatalog() blocked inside hydrate()
  const syncClient2 = createSyncClient({ storage });
  await syncClient2.hydrate();
  const realLoader = createEnSeedLoader({ storage });
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>((resolve) => {
    releaseCatalog = resolve;
  });
  const delayedLoader = Object.assign(Object.create(realLoader), {
    async loadCatalog() {
      await catalogGate;
      return realLoader.loadCatalog();
    },
  });

  const store2 = createEnStore({
    storage,
    voicePlayer,
    syncClient: syncClient2,
    seedLoader: delayedLoader,
  });

  const hydrate2Promise = store2.hydrate();
  // Collect "alpha" again while loadCatalog() is still blocked -> MUST deduplicate via persisted storage!
  const dupCollect = await store2.collectVocab({
    word: "alpha",
    clipId: EN_SEED_SCRIPTS[0].id,
    context: EN_SEED_SCRIPTS[0].sentences[0],
  });
  expect(dupCollect.ok).toBe(true);
  if (dupCollect.ok) {
    expect(dupCollect.alreadyCollected).toBe(true);
  }
  expect(store2.getState().vocabCount).toBe(1);
  expect(store2.isVocabCollected("alpha")).toBe(true);
  expect(await storage.readOutbox()).toHaveLength(1);

  // Release blocked loadCatalog() -> outbox STILL has strictly 1 event and vocabCount stays 1
  releaseCatalog();
  await hydrate2Promise;
  expect(store2.getState().hydrated).toBe(true);
  expect(store2.getState().vocabCount).toBe(1);
  expect(store2.isVocabCollected("alpha")).toBe(true);
  expect(await storage.readOutbox()).toHaveLength(1);

  store2.dispose();
});

test("Regression Fix R6 (Round 3): transient StorageBackend.getItem('outbox') error during collectVocab returns structured failure, sets vocabNotice, preserves alpha, and recovers cleanly on retry", async () => {
  const baseBackend = createMemoryBackend();
  let failNextOutboxRead = false;
  const flakyBackend: StorageBackend = {
    async getItem(key: string): Promise<string | null> {
      if (failNextOutboxRead && key === "outbox") {
        failNextOutboxRead = false;
        const err = new Error("Simulated transient outbox read failure");
        (err as Error & { code: string }).code = "ERR_TRANSIENT_IO";
        throw err;
      }
      return baseBackend.getItem(key);
    },
    setItem: (k, v) => baseBackend.setItem(k, v),
    removeItem: (k) => baseBackend.removeItem(k),
    keys: () => baseBackend.keys(),
    clear: () => baseBackend.clear(),
  };

  const storage = createKoeStorage({ backend: flakyBackend });
  const voicePlayer = createVoicePlayer({
    createPlayer: createMockAudioFactory().factory,
  });
  const syncClient = createSyncClient({ storage });
  await syncClient.hydrate();

  const store = createEnStore({ storage, voicePlayer, syncClient });
  await store.hydrate();

  // 1. Collect "alpha" cleanly
  const alphaRes = await store.collectVocab({
    word: "alpha",
    clipId: EN_SEED_SCRIPTS[0].id,
    context: EN_SEED_SCRIPTS[0].sentences[0],
  });
  expect(alphaRes.ok).toBe(true);
  expect(store.getState().vocabCount).toBe(1);
  expect(store.isVocabCollected("alpha")).toBe(true);
  expect(await storage.readOutbox()).toHaveLength(1);
  // Drain the syncClient subscription's background refreshVocabCount() before injecting the fault
  // so the transient getItem("outbox") error deterministically fires inside collectVocab("beta").
  await store.flushPendingVocabWrites();

  // 2. Inject one transient getItem("outbox") failure -> collectVocab("beta") MUST NOT reject,
  // MUST return structured failure, set vocabNotice, preserve alpha, and leave outbox unchanged
  failNextOutboxRead = true;
  const betaFailRes = await store.collectVocab({
    word: "beta",
    clipId: EN_SEED_SCRIPTS[0].id,
    context: EN_SEED_SCRIPTS[0].sentences[1],
  });
  expect(failNextOutboxRead).toBe(false);
  expect(betaFailRes.ok).toBe(false);
  if (!betaFailRes.ok) {
    expect(betaFailRes.code).toBe("ERR_TRANSIENT_IO");
    expect(betaFailRes.entityId).toBe("en:vocab:beta");
  }
  expect(store.getState().vocabNotice).toContain("ERR_TRANSIENT_IO");
  expect(store.getState().collectingEntityId).toBeNull();
  expect(store.getState().vocabCount).toBe(1);
  expect(store.isVocabCollected("alpha")).toBe(true);
  expect(store.isVocabCollected("beta")).toBe(false);
  expect(await storage.readOutbox()).toHaveLength(1);

  // 3. Storage recovered -> retrying collectVocab("beta") MUST succeed without deadlocking vocabWriteQueueTail
  const betaRetryRes = await store.collectVocab({
    word: "beta",
    clipId: EN_SEED_SCRIPTS[0].id,
    context: EN_SEED_SCRIPTS[0].sentences[1],
  });
  expect(betaRetryRes.ok).toBe(true);
  expect(store.getState().vocabNotice).toBeNull();
  expect(store.getState().vocabCount).toBe(2);
  expect(store.isVocabCollected("alpha")).toBe(true);
  expect(store.isVocabCollected("beta")).toBe(true);
  expect(await storage.readOutbox()).toHaveLength(2);

  store.dispose();
});

test("Pure unit check: normalizeVocabLemma, buildEnVocabEntityId, matchVocabNotesToWords, and projectEnVocabStates handle edge cases", () => {
  expect(normalizeVocabLemma("  From Scratch!! ")).toBe("from-scratch");
  expect(buildEnVocabEntityId("Prompt's Cache")).toBe("en:vocab:prompts-cache");

  const seg = EN_SEED_SCRIPTS[1];
  const tl = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
  });
  const map = matchVocabNotesToWords(tl.words, seg.vocabNotes);
  const coveredNotes = new Set(Array.from(map.values()).map((n) => n.word));
  expect(coveredNotes.has("prefix")).toBe(true);
  expect(coveredNotes.has("from scratch")).toBe(true);
  expect(coveredNotes.has("bust the cache")).toBe(true);

  const projected = projectEnVocabStates(new Map(), []);
  expect(projected.size).toBe(0);
});

test("PR-8 F1 regression: synchronous seek() throw when reusing playing VoicePlayer stops EN audio, emits onPlaybackError, switches whisper shadowing to silent fallback, and returns { ok: false }", async () => {
  const seg = EN_SEED_SCRIPTS[0];
  const manifest = buildSingleSegmentManifest(seg);
  const timings = buildAlignedTimingsForSegment(seg);
  const backend = createMemoryBackend({
    [EN_SEED_STORAGE_KEYS.MANIFEST]: JSON.stringify(manifest),
    [timingsCacheKey(seg.id)]: JSON.stringify(
      createCachedAssetEnvelope(timings, {
        assetPath: "en/seg01/word_timings.json",
        manifestVersion: EN_SEED_PACK_SCHEMA_VERSION,
      }),
    ),
  });
  const storage = createKoeStorage({ backend });

  let throwOnNextSeek = false;
  let disposedCount = 0;
  const voicePlayer = createVoicePlayer({
    createPlayer: (): AudioPlayerLike => {
      let currentTime = 0;
      let rate = 1.0;
      let volume = 1.0;
      let loop = false;
      let state: AudioPlayerState = "idle";
      return {
        on: (() => () => {}) as AudioPlayerLike["on"],
        async play() {
          state = "playing";
        },
        preload() {},
        pause() {
          state = "paused";
        },
        seek(sec: number) {
          if (throwOnNextSeek) {
            throwOnNextSeek = false;
            throw new Error("Simulated native seek failure");
          }
          currentTime = sec;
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
          return seg.estimatedDurationSec;
        },
        get state() {
          return state;
        },
        dispose() {
          disposedCount += 1;
          state = "idle";
        },
      };
    },
  });

  const store = createEnStore({ storage, voicePlayer });
  await store.hydrate();
  store.selectSegment(seg.id, { enterBlind: true });
  await store.setSelfRating("partial");
  await store.selectKeywordChoice(0);
  expect(await store.enterRevealStep()).toBe(true);

  const timeline = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
    timings,
  });

  const playbackErrors: Array<{ src: string | null; stage: string }> = [];
  const whisper = createWhisperShadowingController({
    sentences: timeline.sentences,
    hasAudio: true,
    pauseDurationMs: 3000,
    silentSentenceDurationMs: 500,
    onPlaySentence: (_sentence, startSec) => store.playSegmentFrom(startSec),
    onPauseAudio: () => store.pausePlayback(),
    onStateChange: () => {},
  });
  const unsubErr = store.onPlaybackError((ev) => {
    playbackErrors.push(ev);
    whisper.notifyAudioError();
  });

  // 1. Start playing so VoicePlayer is genuinely in "playing" state and EN owns it.
  whisper.start(0);
  await new Promise((r) => setTimeout(r, 10));
  expect(voicePlayer.state).toBe("playing");
  expect(whisper.getState().phase).toBe("playing_sentence");
  expect(whisper.getState().silentFallback).toBe(false);

  // 2. Arm synchronous seek() throw on the reused playing player, then seek via playSegmentFrom().
  throwOnNextSeek = true;
  const targetSec = timeline.sentences[1]?.startSec ?? 4.5;
  const seekRes = await store.playSegmentFrom(targetSec);

  expect(seekRes.ok).toBe(false);
  expect(seekRes.currentTimeSec).toBe(Number(targetSec.toFixed(3)));
  expect(voicePlayer.state).toBe("idle");
  expect(voicePlayer.src).toBeNull();
  expect(disposedCount).toBe(1);
  expect(playbackErrors).toHaveLength(1);
  expect(playbackErrors[0]?.stage).toBe("reveal_ready");
  expect(whisper.getState().silentFallback).toBe(true);
  expect(store.getState().playbackState).toBe("idle");
  expect(store.getState().audioNotice).toContain("音频暂时无法播放");

  unsubErr();
  whisper.dispose();
  store.dispose();
});
