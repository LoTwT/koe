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
