import type {
  AudioBuffering,
  AudioErrorInfo,
  AudioLoad,
  AudioPlayerOptions,
  AudioPlayerState,
  AudioProgress,
} from "nsh";
import { expect, open, test } from "nsh/test";
import { createInitialJaKanaState } from "../core/ja-leitner.ts";
import type { EntitySnapshot, JaKanaSnapshot } from "../core/sync-types.ts";
import { isValidUlid } from "../core/ulid.ts";
import {
  assertAllowedUrl,
  assertSyncApiUrl,
  cardBucketKey,
  classifyStorageBudget,
  createKoeStorage,
  createNetworkClient,
  createReviewEventFactory,
  createVoicePlayer,
  getOrCreateDeviceId,
  hashEntityBucket,
  NetworkError,
  STORAGE_BUDGET_BYTES,
  STORAGE_HARD_LIMIT_BYTES,
  STORAGE_WARNING_BYTES,
  utf8ByteLength,
  validateSyncApiUrl,
  type AudioPlayerLike,
  type StorageBackend,
  type StorageQuotaError,
} from "./index.ts";

function createMemoryBackend(maxBytes?: number): StorageBackend & {
  readonly map: Map<string, string>;
} {
  const map = new Map<string, string>();

  const totalBytes = (nextKey?: string, nextVal?: string): number => {
    let bytes = 0;
    for (const [k, v] of map.entries()) {
      if (k === nextKey) {
        continue;
      }
      bytes += utf8ByteLength(k) + utf8ByteLength(v);
    }
    if (nextKey !== undefined && nextVal !== undefined) {
      bytes += utf8ByteLength(nextKey) + utf8ByteLength(nextVal);
    }
    return bytes;
  };

  return {
    map,
    async getItem(key: string): Promise<string | null> {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (maxBytes !== undefined && totalBytes(key, value) > maxBytes) {
        const err = new Error("Storage quota exceeded") as Error & {
          code: string;
        };
        err.code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      map.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      map.delete(key);
    },
    async keys(): Promise<string[]> {
      return Array.from(map.keys());
    },
    async clear(): Promise<void> {
      map.clear();
    },
  };
}

function makeJaSnapshot(entityId: string, lastSeq: number): JaKanaSnapshot {
  return {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityId,
    last_seq: lastSeq,
    updated_at: 1_700_000_000_000 + lastSeq,
    state: {
      ...createInitialJaKanaState(),
      status: lastSeq >= 3 ? "lit" : "learning",
      box: Math.min(5, lastSeq),
    },
  };
}

test("Storage: bucketed cards:00..ff read/write, UTF-8 byte estimation, and budget levels", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });

  const bucketA = hashEntityBucket("ja:a");
  expect(bucketA).toMatch(/^[0-9a-f]{2}$/);
  expect(cardBucketKey("ja:a")).toBe(`cards:${bucketA}`);

  const snaps: EntitySnapshot[] = [
    makeJaSnapshot("ja:a", 3),
    makeJaSnapshot("ja:i", 2),
    makeJaSnapshot("ja:u", 4),
  ];

  const batchResult = await storage.putSnapshots(snaps);
  expect(batchResult.ok).toBe(true);
  if (batchResult.ok) {
    expect(batchResult.writtenEntityIds).toHaveLength(3);
  }

  expect(await storage.getSnapshot("ja:a")).toEqual(snaps[0]);
  expect(await storage.getSnapshot("ja:missing")).toBeNull();
  expect((await storage.getAllSnapshots()).map((s) => s.entity_id)).toEqual([
    "ja:a",
    "ja:i",
    "ja:u",
  ]);
  expect(await storage.getSnapshotsByChannel("ja")).toHaveLength(3);
  expect(await storage.getSnapshotsByChannel("en")).toHaveLength(0);

  const usage = await storage.estimateUsage();
  expect(usage.totalBytes).toBeGreaterThan(0);
  expect(usage.breakdown.cardsBytes).toBe(usage.totalBytes);
  expect(usage.level).toBe("ok");

  expect(classifyStorageBudget(STORAGE_BUDGET_BYTES - 1)).toBe("ok");
  expect(classifyStorageBudget(STORAGE_BUDGET_BYTES)).toBe("budget_exceeded");
  expect(classifyStorageBudget(STORAGE_WARNING_BYTES)).toBe("warning");
  expect(classifyStorageBudget(STORAGE_HARD_LIMIT_BYTES)).toBe("critical");

  // Deleting the last item in a bucket removes the empty bucket key.
  await storage.deleteSnapshot("ja:a");
  expect(await storage.getSnapshot("ja:a")).toBeNull();
});

test("Storage: catches ERR_NSH_QUOTA_EXCEEDED structurally and preserves existing data", async () => {
  const backend = createMemoryBackend(500);
  const quotaEvents: StorageQuotaError[] = [];
  const storage = createKoeStorage({
    backend,
    onQuotaExceeded: (err) => quotaEvents.push(err),
  });

  const initialSnap = makeJaSnapshot("ja:a", 3);
  const firstWrite = await storage.putSnapshot(initialSnap);
  expect(firstWrite.ok).toBe(true);

  // Oversized write exceeds 500B limit -> must fail structurally without losing existing snapshot.
  const oversized = await storage.setRawSafe("outbox", "x".repeat(1000));
  expect(oversized.ok).toBe(false);
  if (!oversized.ok) {
    expect(oversized.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
    expect(oversized.previousPreserved).toBe(true);
    expect(oversized.error.key).toBe("outbox");
  }

  expect(quotaEvents).toHaveLength(1);
  expect(storage.lastQuotaError?.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
  // Existing data remained intact.
  expect(await storage.getSnapshot("ja:a")).toEqual(initialSnap);
});

test("Storage: putSnapshots rolls back earlier buckets atomically on 2nd-bucket quota failure (new and existing buckets)", async () => {
  // Pick two entities guaranteed to hash into distinct sorted cards:xx buckets.
  const candidates = ["ja:a", "ja:i", "ja:u", "ja:e", "ja:o"];
  const distinctByBucket = new Map<string, string>();
  for (const id of candidates) {
    const bucketKey = cardBucketKey(id);
    if (!distinctByBucket.has(bucketKey)) {
      distinctByBucket.set(bucketKey, id);
    }
  }
  const sortedEntries = Array.from(distinctByBucket.entries()).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  expect(sortedEntries.length).toBeGreaterThanOrEqual(2);
  const [firstBucketKey, firstId] = sortedEntries[0];
  const [secondBucketKey, secondId] = sortedEntries[1];

  // Case 1: 1st bucket is brand-new, 2nd bucket hits ERR_NSH_QUOTA_EXCEEDED -> 1st bucket must be removed.
  {
    const base = createMemoryBackend();
    const failSecondBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === secondBucketKey) {
          const err = new Error("quota exceeded on 2nd bucket") as Error & {
            code: string;
          };
          err.code = "ERR_NSH_QUOTA_EXCEEDED";
          throw err;
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };
    const storage = createKoeStorage({ backend: failSecondBackend });
    const res = await storage.putSnapshots([
      makeJaSnapshot(firstId, 5),
      makeJaSnapshot(secondId, 6),
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
      expect(res.previousPreserved).toBe(true);
      expect(res.writtenEntityIds).toEqual([]);
      expect(res.failedEntityIds).toEqual([firstId, secondId]);
    }
    expect(await base.getItem(firstBucketKey)).toBeNull();
    expect(await base.getItem(secondBucketKey)).toBeNull();
    expect(await storage.getSnapshot(firstId)).toBeNull();
    expect(await storage.getSnapshot(secondId)).toBeNull();
  }

  // Case 2: 1st bucket already exists, 2nd bucket hits ERR_NSH_QUOTA_EXCEEDED -> 1st bucket restored verbatim.
  {
    const base = createMemoryBackend();
    const originalFirst = makeJaSnapshot(firstId, 1);
    const seedStorage = createKoeStorage({ backend: base });
    const seeded = await seedStorage.putSnapshot(originalFirst);
    expect(seeded.ok).toBe(true);
    const originalFirstRaw = await base.getItem(firstBucketKey);
    expect(originalFirstRaw).not.toBeNull();

    const failSecondBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === secondBucketKey) {
          const err = new Error("quota exceeded on 2nd bucket") as Error & {
            code: string;
          };
          err.code = "ERR_NSH_QUOTA_EXCEEDED";
          throw err;
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };
    const storage = createKoeStorage({ backend: failSecondBackend });
    const res = await storage.putSnapshots([
      makeJaSnapshot(firstId, 9),
      makeJaSnapshot(secondId, 10),
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("ERR_NSH_QUOTA_EXCEEDED");
      expect(res.writtenEntityIds).toEqual([]);
      expect(res.failedEntityIds).toEqual([firstId, secondId]);
    }
    expect(await base.getItem(firstBucketKey)).toBe(originalFirstRaw);
    expect(await storage.getSnapshot(firstId)).toEqual(originalFirst);
    expect(await storage.getSnapshot(secondId)).toBeNull();
  }
});

test("Regression R2: withCardsLock serializes putSnapshot against putSnapshots rollback so concurrent successful writes are never clobbered", async () => {
  const candidates = ["ja:a", "ja:i", "ja:u", "ja:e", "ja:o"];
  const distinctByBucket = new Map<string, string>();
  for (const id of candidates) {
    const bucketKey = cardBucketKey(id);
    if (!distinctByBucket.has(bucketKey)) {
      distinctByBucket.set(bucketKey, id);
    }
  }
  const sortedEntries = Array.from(distinctByBucket.entries()).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const [_firstBucketKey, firstId] = sortedEntries[0];
  const [secondBucketKey, secondId] = sortedEntries[1];

  const base = createMemoryBackend();
  const seedStorage = createKoeStorage({ backend: base });
  await seedStorage.putSnapshot(makeJaSnapshot(firstId, 1));

  let secondBucketEntered!: () => void;
  const secondBucketEnteredPromise = new Promise<void>((resolve) => {
    secondBucketEntered = resolve;
  });
  let failSecondBucket!: () => void;

  const hookedBackend: StorageBackend = {
    getItem: (k) => base.getItem(k),
    async setItem(key, value) {
      if (key === secondBucketKey) {
        secondBucketEntered();
        await new Promise<void>((resolve) => {
          failSecondBucket = resolve;
        });
        throw new Error("Simulated non-quota backend failure on 2nd bucket");
      }
      return base.setItem(key, value);
    },
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    clear: () => base.clear(),
  };

  const storage = createKoeStorage({ backend: hookedBackend });

  // Start batch writing A=2 and B=2; pause on B before throwing.
  const batchPromise = storage.putSnapshots([
    makeJaSnapshot(firstId, 2),
    makeJaSnapshot(secondId, 2),
  ]);
  await secondBucketEnteredPromise;

  // Concurrently write A=9 while batch is paused on 2nd bucket -> MUST wait for withCardsLock.
  let concurrentFinishedBeforeBatch = false;
  const concurrentWritePromise = storage
    .putSnapshot(makeJaSnapshot(firstId, 9))
    .then((res) => {
      concurrentFinishedBeforeBatch = true;
      return res;
    });

  await new Promise((r) => setTimeout(r, 10));
  expect(concurrentFinishedBeforeBatch).toBe(false);

  // Let 2nd bucket fail -> batch rolls back A to 1, releases lock, then A=9 executes cleanly.
  failSecondBucket();
  let batchErr: unknown;
  try {
    await batchPromise;
  } catch (err) {
    batchErr = err;
  }
  expect(batchErr instanceof Error).toBe(true);

  const concurrentRes = await concurrentWritePromise;
  expect(concurrentRes.ok).toBe(true);
  expect((await storage.getSnapshot(firstId))?.last_seq).toBe(9);
  expect(await storage.getSnapshot(secondId)).toBeNull();
});

interface FakeAudioTrace {
  readonly op: string;
  readonly src: string;
  readonly value?: number;
}

class FakeAudioPlayer implements AudioPlayerLike {
  readonly src: string;
  private readonly trace: FakeAudioTrace[];
  private rateVal: number;
  private volumeVal: number;
  private loopVal: boolean;
  private currentTimeVal = 0;
  private durationVal = 12.5;
  private stateVal: AudioPlayerState = "idle";
  private disposed = false;

  private readonly loadListeners = new Set<(load: AudioLoad) => void>();
  private readonly progressListeners = new Set<
    (progress: AudioProgress) => void
  >();
  private readonly bufferListeners = new Set<
    (buffer: AudioBuffering) => void
  >();
  private readonly endListeners = new Set<() => void>();
  private readonly errorListeners = new Set<(error: AudioErrorInfo) => void>();

  constructor(
    src: string,
    options: AudioPlayerOptions | null | undefined,
    trace: FakeAudioTrace[],
  ) {
    this.src = src;
    this.trace = trace;
    this.rateVal = options?.rate ?? 1.0;
    this.volumeVal = options?.volume ?? 1.0;
    this.loopVal = options?.loop ?? false;
    this.trace.push({ op: "open", src, value: this.rateVal });
  }

  on(event: "load", listener: (load: AudioLoad) => void): () => void;
  on(
    event: "progress",
    listener: (progress: AudioProgress) => void,
  ): () => void;
  on(event: "buffer", listener: (buffer: AudioBuffering) => void): () => void;
  on(event: "end", listener: () => void): () => void;
  on(event: "error", listener: (error: AudioErrorInfo) => void): () => void;
  on(event: string, listener: (...args: any[]) => void): () => void {
    if (event === "load") {
      this.loadListeners.add(listener);
      return () => this.loadListeners.delete(listener);
    }
    if (event === "progress") {
      this.progressListeners.add(listener);
      return () => this.progressListeners.delete(listener);
    }
    if (event === "buffer") {
      this.bufferListeners.add(listener);
      return () => this.bufferListeners.delete(listener);
    }
    if (event === "end") {
      this.endListeners.add(listener);
      return () => this.endListeners.delete(listener);
    }
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  async play(): Promise<void> {
    if (this.disposed) {
      throw new Error("Player disposed");
    }
    this.stateVal = "playing";
    this.trace.push({ op: "play", src: this.src });
    for (const fn of this.loadListeners) {
      fn({ duration: this.durationVal });
    }
  }

  preload(): void {
    this.trace.push({ op: "preload", src: this.src });
  }

  pause(): void {
    if (this.disposed) {
      throw new Error("Player disposed");
    }
    this.stateVal = "paused";
    this.trace.push({ op: "pause", src: this.src });
  }

  seek(seconds: number): void {
    if (this.disposed) {
      throw new Error("Player disposed");
    }
    this.currentTimeVal = seconds;
    this.trace.push({ op: "seek", src: this.src, value: seconds });
    for (const fn of this.progressListeners) {
      fn({ currentTime: seconds, duration: this.durationVal });
    }
  }

  emitProgress(currentTime: number): void {
    this.currentTimeVal = currentTime;
    for (const fn of this.progressListeners) {
      fn({ currentTime, duration: this.durationVal });
    }
  }

  emitEnd(): void {
    this.stateVal = "ended";
    for (const fn of this.endListeners) {
      fn();
    }
  }

  get volume(): number {
    return this.volumeVal;
  }
  set volume(v: number) {
    this.volumeVal = v;
    this.trace.push({ op: "volume", src: this.src, value: v });
  }

  get rate(): number {
    return this.rateVal;
  }
  set rate(r: number) {
    this.rateVal = r;
    this.trace.push({ op: "rate", src: this.src, value: r });
  }

  get loop(): boolean {
    return this.loopVal;
  }
  set loop(l: boolean) {
    this.loopVal = l;
  }

  get currentTime(): number {
    return this.currentTimeVal;
  }

  get duration(): number {
    return this.durationVal;
  }

  get state(): AudioPlayerState {
    return this.stateVal;
  }

  dispose(): void {
    if (this.disposed) {
      throw new Error("Double dispose");
    }
    this.disposed = true;
    this.trace.push({ op: "dispose", src: this.src });
  }
}

test("VoicePlayer: mutual-exclusion dispose() on source switch, plus rate/seek/progress trace", async () => {
  const trace: FakeAudioTrace[] = [];
  const created: FakeAudioPlayer[] = [];
  const player = createVoicePlayer({
    createPlayer: (src, opts) => {
      const inst = new FakeAudioPlayer(src, opts, trace);
      created.push(inst);
      return inst;
    },
  });

  const progressLog: Array<{ src: string | null; t: number }> = [];
  const unsub = player.onProgress((e) => {
    progressLog.push({ src: e.src, t: e.currentTime });
  });

  await player.play("asset:/audio/ja/a.m4a");
  player.setRate(0.85);
  player.seek(1.25);
  created[0].emitProgress(2.5);

  // Switch to another source -> previous instance must be paused & disposed BEFORE new open.
  await player.play("https://koe-cdn.eruoo.dev/en/clip-01.m4a", {
    startAt: 3.0,
  });

  // Stale progress from disposed player 0 must be ignored.
  created[0].emitProgress(9.9);

  expect(player.src).toBe("https://koe-cdn.eruoo.dev/en/clip-01.m4a");
  expect(player.rate).toBe(1.0);
  expect(player.currentTime).toBe(3.0);

  const disposeIdx = trace.findIndex(
    (entry) => entry.op === "dispose" && entry.src === "asset:/audio/ja/a.m4a",
  );
  const secondOpenIdx = trace.findIndex(
    (entry) =>
      entry.op === "open" &&
      entry.src === "https://koe-cdn.eruoo.dev/en/clip-01.m4a",
  );
  expect(disposeIdx).toBeGreaterThan(-1);
  expect(secondOpenIdx).toBeGreaterThan(disposeIdx);

  expect(trace).toContainEqual({
    op: "rate",
    src: "asset:/audio/ja/a.m4a",
    value: 0.85,
  });
  expect(trace).toContainEqual({
    op: "seek",
    src: "asset:/audio/ja/a.m4a",
    value: 1.25,
  });
  expect(trace).toContainEqual({
    op: "seek",
    src: "https://koe-cdn.eruoo.dev/en/clip-01.m4a",
    value: 3.0,
  });
  expect(progressLog.some((p) => p.t === 9.9)).toBe(false);

  // Range guards for invalid rate and seek.
  expect(() => player.setRate(0.25)).toThrow(RangeError);
  expect(() => player.seek(-1)).toThrow(RangeError);

  player.stop();
  expect(player.src).toBeNull();
  expect(player.state).toBe("idle");
  expect(
    trace.filter(
      (entry) =>
        entry.op === "dispose" &&
        entry.src === "https://koe-cdn.eruoo.dev/en/clip-01.m4a",
    ),
  ).toHaveLength(1);

  unsub();
  player.dispose();
});

test("Regression PR-7 R4.2: VoicePlayer resets default rate when switching sources without explicit rate, while preserving same-source rate", async () => {
  const trace: FakeAudioTrace[] = [];
  const created: FakeAudioPlayer[] = [];
  const voicePlayer = createVoicePlayer({
    createPlayer: (src, opts) => {
      const inst = new FakeAudioPlayer(src, opts, trace);
      created.push(inst);
      return inst;
    },
  });

  const enSrc = "https://koe-cdn.eruoo.dev/en/clip-01.m4a";
  const jaSrc = "asset:/ja/a.m4a";

  // 1) EN playing at 0.85x -> JA directly takes over without `rate` -> resets to 1.0x.
  await voicePlayer.play(enSrc, { rate: 0.85 });
  expect(voicePlayer.getSnapshot().rate).toBe(0.85);
  expect(created[0].rate).toBe(0.85);

  await voicePlayer.play(jaSrc);
  expect(voicePlayer.getSnapshot().rate).toBe(1.0);
  expect(voicePlayer.rate).toBe(1.0);
  expect(created[1].rate).toBe(1.0);

  // 2) EN playing at 0.85x -> stop() -> JA plays without `rate` -> also resets to 1.0x.
  await voicePlayer.play(enSrc, { rate: 0.85 });
  expect(voicePlayer.getSnapshot().rate).toBe(0.85);
  voicePlayer.stop();

  await voicePlayer.play(jaSrc);
  expect(voicePlayer.getSnapshot().rate).toBe(1.0);
  expect(created[3].rate).toBe(1.0);

  // 3) Same source paused at 0.85x -> resumed without `rate` preserves 0.85x; explicit { rate: 0.9 } overrides.
  await voicePlayer.play(enSrc, { rate: 0.85 });
  const enPlayer = created[4];
  voicePlayer.pause();
  expect(voicePlayer.state).toBe("paused");

  await voicePlayer.play(enSrc);
  expect(voicePlayer.getSnapshot().rate).toBe(0.85);
  expect(enPlayer.rate).toBe(0.85);

  await voicePlayer.play(enSrc, { rate: 0.9 });
  expect(voicePlayer.getSnapshot().rate).toBe(0.9);
  expect(enPlayer.rate).toBe(0.9);

  voicePlayer.dispose();
});

test("Regression R4: synchronous createPlayer() or init throw disposes old player, resets consistent idle/error state, and emits onError once", async () => {
  const trace: FakeAudioTrace[] = [];
  const created: FakeAudioPlayer[] = [];
  let failOnSrc: string | null = null;
  let throwOnSeekSrc: string | null = null;

  const voicePlayer = createVoicePlayer({
    createPlayer: (src, opts) => {
      if (src === failOnSrc) {
        const err = new Error("Audio device init failed") as Error & {
          code: string;
        };
        err.code = "init-failed";
        throw err;
      }
      const inst = new FakeAudioPlayer(src, opts, trace);
      if (src === throwOnSeekSrc) {
        inst.seek = () => {
          const err = new Error("Initial seek failed") as Error & {
            code: string;
          };
          err.code = "seek-failed";
          throw err;
        };
      }
      created.push(inst);
      return inst;
    },
  });

  const enSrc = "https://koe-cdn.eruoo.dev/en/clip-01.m4a";
  const jaSrc = "asset:/ja/a.m4a";
  const jaSeekFailSrc = "asset:/ja/i.m4a";

  const emittedErrors: Array<{ code: string; message: string; src: string | null }> = [];
  const snapshots: Array<ReturnType<typeof voicePlayer.getSnapshot>> = [];
  voicePlayer.onError((err, src) => {
    emittedErrors.push({ code: err.code, message: err.message, src });
  });
  voicePlayer.onStateChange((snap) => {
    snapshots.push(snap);
  });

  // 1) EN playing at 0.85x -> switch to JA while createPlayer() throws synchronously.
  await voicePlayer.play(enSrc, { rate: 0.85 });
  expect(voicePlayer.getSnapshot().state).toBe("playing");
  expect(voicePlayer.getSnapshot().rate).toBe(0.85);

  failOnSrc = jaSrc;
  let caughtCreateErr: unknown;
  try {
    await voicePlayer.play(jaSrc);
  } catch (err) {
    caughtCreateErr = err;
  }
  expect(caughtCreateErr instanceof Error).toBe(true);

  // Old EN player MUST be disposed, and snapshot MUST be clean idle with recorded error.
  expect(
    trace.filter((t) => t.op === "dispose" && t.src === enSrc),
  ).toHaveLength(1);
  const snapAfterCreateFail = voicePlayer.getSnapshot();
  expect(snapAfterCreateFail.src).toBeNull();
  expect(snapAfterCreateFail.state).toBe("idle");
  expect(snapAfterCreateFail.currentTime).toBe(0);
  expect(Number.isNaN(snapAfterCreateFail.duration)).toBe(true);
  expect(snapAfterCreateFail.rate).toBe(1.0);
  expect(snapAfterCreateFail.buffering).toBe(false);
  expect(snapAfterCreateFail.lastError).toEqual({
    code: "init-failed",
    message: "Audio device init failed",
  });
  expect(snapshots[snapshots.length - 1]).toEqual(snapAfterCreateFail);
  expect(emittedErrors).toEqual([
    { code: "init-failed", message: "Audio device init failed", src: jaSrc },
  ]);

  // 2) If createPlayer() succeeds but initial seek() throws synchronously, new instance is disposed cleanly and onError fires once.
  failOnSrc = null;
  throwOnSeekSrc = jaSeekFailSrc;
  let caughtSeekErr: unknown;
  try {
    await voicePlayer.play(jaSeekFailSrc, { rate: 1.25, startAt: 1.5 });
  } catch (err) {
    caughtSeekErr = err;
  }
  expect(caughtSeekErr instanceof Error).toBe(true);
  expect(
    trace.filter((t) => t.op === "dispose" && t.src === jaSeekFailSrc),
  ).toHaveLength(1);
  const snapAfterSeekFail = voicePlayer.getSnapshot();
  expect(snapAfterSeekFail.src).toBeNull();
  expect(snapAfterSeekFail.state).toBe("idle");
  expect(snapAfterSeekFail.rate).toBe(1.0);
  expect(snapAfterSeekFail.lastError).toEqual({
    code: "seek-failed",
    message: "Initial seek failed",
  });
  expect(emittedErrors).toHaveLength(2);
  expect(emittedErrors[1]).toEqual({
    code: "seek-failed",
    message: "Initial seek failed",
    src: jaSeekFailSrc,
  });

  voicePlayer.dispose();
});

test("Regression Fix R4.1: dual error+throw during initial seek resets full init state so retry uses defaultRate (1.0 and custom)", async () => {
  const runCase = async (defaultRate?: number) => {
    const expectedDefaultRate = defaultRate ?? 1.0;
    let createCount = 0;
    const openedRates: number[] = [];
    const disposedFlags: boolean[] = [];

    const voicePlayer = createVoicePlayer({
      ...(defaultRate !== undefined ? { defaultRate } : {}),
      createPlayer: (_src, opts) => {
        const idx = createCount++;
        openedRates.push(opts?.rate ?? 1.0);
        disposedFlags.push(false);
        const errorListeners = new Set<(err: AudioErrorInfo) => void>();
        return {
          on(event: string, listener: (...args: any[]) => void) {
            if (event === "error") {
              errorListeners.add(listener);
              return () => {
                errorListeners.delete(listener);
              };
            }
            return () => {};
          },
          async play() {},
          preload() {},
          pause() {},
          seek(_seconds: number) {
            if (idx === 0) {
              // Emit synchronous error event FIRST, then throw (dual error path during init).
              for (const fn of errorListeners) {
                fn({ code: "seek-error", message: "Seek failed during init" });
              }
              const err = new Error("Seek threw during init") as Error & {
                code: string;
              };
              err.code = "seek-error";
              throw err;
            }
          },
          volume: opts?.volume ?? 1,
          rate: opts?.rate ?? 1,
          loop: opts?.loop ?? false,
          currentTime: 0,
          duration: 10,
          state: "idle",
          dispose() {
            disposedFlags[idx] = true;
          },
        };
      },
    });

    const emittedErrors: Array<{ code: string; message: string; src: string | null }> = [];
    voicePlayer.onError((err, src) => {
      emittedErrors.push({ code: err.code, message: err.message, src });
    });

    const enSrc = "https://koe-cdn.eruoo.dev/en/clip-01.m4a";
    let caught: unknown;
    try {
      await voicePlayer.play(enSrc, { rate: 0.85, startAt: 2 });
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof Error).toBe(true);
    expect(disposedFlags[0]).toBe(true);
    expect(emittedErrors).toEqual([
      { code: "seek-error", message: "Seek failed during init", src: enSrc },
    ]);

    // Full init reset: src=null, state=idle, currentTime=0, duration=NaN, rate=defaultRate.
    const snapAfterFail = voicePlayer.getSnapshot();
    expect(snapAfterFail.src).toBeNull();
    expect(snapAfterFail.state).toBe("idle");
    expect(snapAfterFail.currentTime).toBe(0);
    expect(Number.isNaN(snapAfterFail.duration)).toBe(true);
    expect(snapAfterFail.buffering).toBe(false);
    expect(snapAfterFail.rate).toBe(expectedDefaultRate);
    expect(snapAfterFail.lastError).toEqual({
      code: "seek-error",
      message: "Seek failed during init",
    });

    // Retry without explicit rate MUST use defaultRate (never polluted 0.85).
    await voicePlayer.play(enSrc);
    expect(openedRates).toEqual([0.85, expectedDefaultRate]);
    expect(voicePlayer.getSnapshot().src).toBe(enSrc);
    expect(voicePlayer.getSnapshot().state).toBe("playing");
    expect(voicePlayer.getSnapshot().rate).toBe(expectedDefaultRate);
    expect(emittedErrors).toHaveLength(1);

    voicePlayer.dispose();
  };

  await runCase(undefined);
  await runCase(1.15);
});

test("Regression Fix R4.2: mid-registration listener throw unsubscribes prior listeners, disposes player, emits onError once, and allows clean recovery", async () => {
  const loadListeners = new Set<(load: AudioLoad) => void>();
  let firstDisposed = false;
  let createCount = 0;

  const voicePlayer = createVoicePlayer({
    createPlayer: (_src, opts) => {
      const idx = createCount++;
      if (idx === 0) {
        return {
          on(event: string, listener: (...args: any[]) => void) {
            if (event === "load") {
              loadListeners.add(listener);
              return () => {
                loadListeners.delete(listener);
              };
            }
            if (event === "progress") {
              const err = new Error("Failed to register progress listener") as Error & {
                code: string;
              };
              err.code = "listener-failed";
              throw err;
            }
            return () => {};
          },
          async play() {},
          preload() {},
          pause() {},
          seek() {},
          volume: opts?.volume ?? 1,
          rate: opts?.rate ?? 1,
          loop: opts?.loop ?? false,
          currentTime: 0,
          duration: 5,
          state: "idle",
          dispose() {
            firstDisposed = true;
          },
        };
      }
      return new FakeAudioPlayer(_src, opts, []);
    },
  });

  const emittedErrors: Array<{ code: string; message: string; src: string | null }> = [];
  voicePlayer.onError((err, src) => {
    emittedErrors.push({ code: err.code, message: err.message, src });
  });

  const src = "asset:/ja/a.m4a";
  let caught: unknown;
  try {
    await voicePlayer.play(src, { rate: 0.85 });
  } catch (err) {
    caught = err;
  }

  expect(caught instanceof Error).toBe(true);
  expect(firstDisposed).toBe(true);
  expect(loadListeners.size).toBe(0);
  expect(emittedErrors).toEqual([
    {
      code: "listener-failed",
      message: "Failed to register progress listener",
      src,
    },
  ]);
  expect(voicePlayer.getSnapshot().src).toBeNull();
  expect(voicePlayer.getSnapshot().state).toBe("idle");
  expect(voicePlayer.getSnapshot().rate).toBe(1.0);

  // Subsequent play recovers cleanly on a fresh player at default rate 1.0.
  await voicePlayer.play(src);
  expect(voicePlayer.getSnapshot().src).toBe(src);
  expect(voicePlayer.getSnapshot().state).toBe("playing");
  expect(voicePlayer.getSnapshot().rate).toBe(1.0);
  expect(emittedErrors).toHaveLength(1);

  voicePlayer.dispose();
});

test("Regression Fix R4.3: synchronous error callback inside player.on('error', cb) unsubscribes returned handle, skips initial seek on disposed player, and emits onError once", async () => {
  const runCase = async (configuredDefaultRate: number | undefined) => {
    const expectedDefaultRate = configuredDefaultRate ?? 1.0;
    let createCount = 0;
    let firstDisposed = false;
    let firstSeekCount = 0;
    let firstPlayCount = 0;
    const activeSubscriptions = new Map<string, Set<(...args: any[]) => void>>();
    const openedRates: number[] = [];

    const countRemainingSubs = (): number => {
      let total = 0;
      for (const set of activeSubscriptions.values()) {
        total += set.size;
      }
      return total;
    };

    const voicePlayer = createVoicePlayer({
      ...(configuredDefaultRate !== undefined
        ? { defaultRate: configuredDefaultRate }
        : {}),
      createPlayer: (src, opts) => {
        openedRates.push(opts?.rate ?? 1.0);
        const idx = createCount++;
        if (idx === 0) {
          return {
            on(event: string, listener: (...args: any[]) => void) {
              let set = activeSubscriptions.get(event);
              if (!set) {
                set = new Set();
                activeSubscriptions.set(event, set);
              }
              set.add(listener);
              const unsub = () => {
                set!.delete(listener);
              };
              if (event === "error") {
                // Synchronously invoke error callback BEFORE returning `unsub`.
                listener({
                  code: "sync-init-error",
                  message: "Immediate native init error inside on('error')",
                });
              }
              return unsub;
            },
            async play() {
              firstPlayCount += 1;
            },
            preload() {},
            pause() {},
            seek() {
              firstSeekCount += 1;
            },
            volume: opts?.volume ?? 1,
            rate: opts?.rate ?? 1,
            loop: opts?.loop ?? false,
            currentTime: 0,
            duration: 5,
            state: "idle",
            dispose() {
              firstDisposed = true;
            },
          };
        }
        return new FakeAudioPlayer(src, opts, []);
      },
    });

    const emittedErrors: Array<{
      code: string;
      message: string;
      src: string | null;
    }> = [];
    voicePlayer.onError((err, src) => {
      emittedErrors.push({ code: err.code, message: err.message, src });
    });

    const enSrc = "https://koe-cdn.eruoo.dev/en/clip-r43.m4a";
    await voicePlayer.play(enSrc, { rate: 0.85, startAt: 2.5 });

    // Disposed synchronously; initial seek() and play() MUST NOT run; zero residual subscriptions; onError once.
    expect(firstDisposed).toBe(true);
    expect(firstSeekCount).toBe(0);
    expect(firstPlayCount).toBe(0);
    expect(countRemainingSubs()).toBe(0);
    expect(emittedErrors).toEqual([
      {
        code: "sync-init-error",
        message: "Immediate native init error inside on('error')",
        src: enSrc,
      },
    ]);

    const snap = voicePlayer.getSnapshot();
    expect(snap.src).toBeNull();
    expect(snap.state).toBe("idle");
    expect(snap.currentTime).toBe(0);
    expect(snap.rate).toBe(expectedDefaultRate);
    expect(snap.lastError).toEqual({
      code: "sync-init-error",
      message: "Immediate native init error inside on('error')",
    });

    // Retry without explicit rate recovers cleanly at expectedDefaultRate.
    await voicePlayer.play(enSrc);
    expect(openedRates).toEqual([0.85, expectedDefaultRate]);
    expect(voicePlayer.getSnapshot().src).toBe(enSrc);
    expect(voicePlayer.getSnapshot().state).toBe("playing");
    expect(voicePlayer.getSnapshot().rate).toBe(expectedDefaultRate);
    expect(emittedErrors).toHaveLength(1);

    voicePlayer.dispose();
  };

  await runCase(undefined);
  await runCase(1.15);
});

test("VoicePlayer: real NSH AudioPlayer trace verifies close-before-open, rate/seek, and endAudio", async () => {
  const app = await open("./audio.harness.tsx");

  await app.press("id:voice-play-ja");
  await app.press("id:voice-rate-slow");
  await app.press("id:voice-seek");
  await app.press("id:voice-play-en");

  // Natural end event transitions VoicePlayer state to "ended".
  await app.endAudio();
  expect(app.texts()).toContain("ended:https://koe-cdn.eruoo.dev/en/clip-01.m4a");

  await app.press("id:voice-stop");
  expect(app.texts()).toContain("idle:none");

  const trace = app.audio();
  const closeJaIdx = trace.findIndex(
    (c) => c.command === "close" && c.src === "asset:/audio/ja/a.m4a",
  );
  const openEnIdx = trace.findIndex(
    (c) =>
      c.command === "open" &&
      c.src === "https://koe-cdn.eruoo.dev/en/clip-01.m4a",
  );
  expect(closeJaIdx).toBeGreaterThan(-1);
  expect(openEnIdx).toBeGreaterThan(closeJaIdx);

  expect(
    trace.some(
      (c) =>
        c.command === "set" &&
        c.src === "asset:/audio/ja/a.m4a" &&
        c.rate === 0.85,
    ),
  ).toBe(true);
  expect(
    trace.some(
      (c) =>
        c.command === "seek" &&
        c.src === "asset:/audio/ja/a.m4a" &&
        c.position === 2.5,
    ),
  ).toBe(true);
  expect(
    trace.some(
      (c) =>
        c.command === "seek" &&
        c.src === "https://koe-cdn.eruoo.dev/en/clip-01.m4a" &&
        c.position === 1.5,
    ),
  ).toBe(true);
  expect(
    trace.some(
      (c) =>
        c.command === "close" &&
        c.src === "https://koe-cdn.eruoo.dev/en/clip-01.m4a",
    ),
  ).toBe(true);
});

test("Regression R5: pause() invalidates in-flight async play() and reuse branch handles play rejection", async () => {
  let resolveFirstPlay!: () => void;
  let rejectReusePlay!: (err: Error) => void;
  let playCallCount = 0;
  let pauseCalls = 0;

  const asyncPlayer: AudioPlayerLike = {
    on: () => () => {},
    play() {
      playCallCount += 1;
      if (playCallCount === 1) {
        return new Promise<void>((resolve) => {
          resolveFirstPlay = resolve;
        });
      }
      return new Promise<void>((_resolve, reject) => {
        rejectReusePlay = reject;
      });
    },
    preload() {},
    pause() {
      pauseCalls += 1;
    },
    seek() {},
    volume: 1,
    rate: 1,
    loop: false,
    currentTime: 0,
    duration: 10,
    state: "idle",
    dispose() {},
  };

  const player = createVoicePlayer({
    createPlayer: () => asyncPlayer,
  });

  // 1) Start play(), immediately pause() before play() settles -> state MUST stay "paused".
  const pendingPlay = player.play("asset:/audio/ja/a.m4a");
  expect(player.state).toBe("loading");
  player.pause();
  expect(player.state).toBe("paused");
  const pausesBeforeSettle = pauseCalls;

  resolveFirstPlay();
  await pendingPlay;

  expect(player.state).toBe("paused");
  expect(pauseCalls).toBeGreaterThan(pausesBeforeSettle);

  // 2) Same-source reuse play() rejection must be caught cleanly and emitted via onError.
  const errors: Array<{ code: string; src: string | null }> = [];
  player.onError((err, src) => {
    errors.push({ code: err.code, src });
  });

  const reusePromise = player.play("asset:/audio/ja/a.m4a");
  const playErr = new Error("Not allowed") as Error & { code: string };
  playErr.code = "not-allowed";
  rejectReusePlay(playErr);

  let caught: unknown;
  try {
    await reusePromise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBe(playErr);
  expect(player.state).toBe("idle");
  expect(errors).toEqual([
    { code: "not-allowed", src: "asset:/audio/ja/a.m4a" },
  ]);
  player.dispose();
});

test("Regression N3: dual error+reject fires onError once, disposes failed player, and ignores delayed error after retry", async () => {
  interface ControlledPlayer {
    readonly instance: AudioPlayerLike;
    readonly id: number;
    disposed: boolean;
    fireError(info: AudioErrorInfo): void;
  }

  const instances: ControlledPlayer[] = [];

  const createControlledPlayer = (
    id: number,
    shouldFailWithDualError: boolean,
  ): ControlledPlayer => {
    const errorListeners = new Set<(err: AudioErrorInfo) => void>();
    const ctrl: ControlledPlayer = {
      id,
      disposed: false,
      fireError(info: AudioErrorInfo) {
        for (const fn of errorListeners) {
          fn(info);
        }
      },
      instance: {
        on(event: string, listener: (...args: any[]) => void) {
          if (event === "error") {
            errorListeners.add(listener);
            // Intentionally keep listener reference in test only when checking late callback immunity
            // by simulating a native callback already queued before unsub ran.
            return () => {
              // No-op here only to prove generation/opSeq guard stops already-queued callbacks.
            };
          }
          return () => {};
        },
        async play() {
          if (shouldFailWithDualError) {
            const info: AudioErrorInfo = {
              code: "decode",
              message: "Corrupted stream",
            };
            // Simulate NSH dispatching `error` event AND rejecting `play()` for the same failure.
            ctrl.fireError(info);
            const err = new Error(info.message) as Error & { code: string };
            err.code = info.code;
            throw err;
          }
        },
        preload() {},
        pause() {},
        seek() {},
        volume: 1,
        rate: 1,
        loop: false,
        currentTime: 0,
        duration: 5,
        state: "idle",
        dispose() {
          ctrl.disposed = true;
        },
      },
    };
    instances.push(ctrl);
    return ctrl;
  };

  let nextId = 0;
  const player = createVoicePlayer({
    createPlayer: () => {
      nextId += 1;
      return createControlledPlayer(nextId, nextId === 1).instance;
    },
  });

  const emittedErrors: Array<{ code: string; src: string | null }> = [];
  player.onError((err, src) => {
    emittedErrors.push({ code: err.code, src });
  });

  // 1) First play fails via BOTH `error` event and `play()` rejection -> onError MUST fire only ONCE.
  let rejected = false;
  try {
    await player.play("asset:/audio/ja/a.m4a");
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
  expect(emittedErrors).toHaveLength(1);
  expect(emittedErrors[0]).toEqual({
    code: "decode",
    src: "asset:/audio/ja/a.m4a",
  });
  expect(instances[0].disposed).toBe(true);
  expect(player.state).toBe("idle");

  // 2) Same-source retry MUST create a brand-new instance (#2) and enter "playing".
  await player.play("asset:/audio/ja/a.m4a");
  expect(instances).toHaveLength(2);
  expect(player.state).toBe("playing");

  // 3) Delayed `error` callback arriving from failed instance #1 MUST NOT regress state or emit again.
  instances[0].fireError({ code: "decode", message: "Delayed native error" });
  expect(player.state).toBe("playing");
  expect(emittedErrors).toHaveLength(1);

  player.dispose();
});

test("Regression M2: overlapping same-source play() isolates and disposes pending instance so delayed error/reject never affects active playback", async () => {
  interface DeferredPlayer {
    readonly instance: AudioPlayerLike;
    disposed: boolean;
    resolvePlay: () => void;
    rejectPlay: (err: Error) => void;
    fireError: (info: AudioErrorInfo) => void;
  }

  const created: DeferredPlayer[] = [];

  const makeDeferredPlayer = (): DeferredPlayer => {
    const errorListeners = new Set<(err: AudioErrorInfo) => void>();
    let resolvePlay!: () => void;
    let rejectPlay!: (err: Error) => void;
    const ctrl: DeferredPlayer = {
      disposed: false,
      resolvePlay: () => resolvePlay(),
      rejectPlay: (err) => rejectPlay(err),
      fireError: (info) => {
        for (const fn of errorListeners) {
          fn(info);
        }
      },
      instance: {
        on(event: string, listener: (...args: any[]) => void) {
          if (event === "error") {
            errorListeners.add(listener);
            // Keep listener registered in test to simulate a native error already queued before unsub.
            return () => {};
          }
          return () => {};
        },
        play() {
          return new Promise<void>((resolve, reject) => {
            resolvePlay = resolve;
            rejectPlay = reject;
          });
        },
        preload() {},
        pause() {},
        seek() {},
        volume: 1,
        rate: 1,
        loop: false,
        currentTime: 0,
        duration: 5,
        state: "idle",
        dispose() {
          ctrl.disposed = true;
        },
      },
    };
    created.push(ctrl);
    return ctrl;
  };

  const player = createVoicePlayer({
    createPlayer: () => makeDeferredPlayer().instance,
  });

  const emittedErrors: AudioErrorInfo[] = [];
  player.onError((err) => emittedErrors.push(err));

  // 1) First play("a") stays pending on instance #1.
  const firstPlay = player.play("asset:/audio/ja/a.m4a");
  expect(created).toHaveLength(1);
  expect(player.state).toBe("loading");

  // 2) Overlapping same-source play("a") MUST NOT reuse instance #1:
  //    it must dispose instance #1 and open a brand-new instance #2.
  const secondPlay = player.play("asset:/audio/ja/a.m4a");
  expect(created).toHaveLength(2);
  expect(created[0].disposed).toBe(true);
  expect(created[1].disposed).toBe(false);

  // Instance #2 succeeds -> enters "playing".
  created[1].resolvePlay();
  await secondPlay;
  expect(player.state).toBe("playing");

  // 3) Delayed native `error` AND delayed `play()` rejection arrive from superseded instance #1.
  created[0].fireError({ code: "network", message: "Late error from #1" });
  const lateErr = new Error("Late reject from #1") as Error & { code: string };
  lateErr.code = "network";
  created[0].rejectPlay(lateErr);
  await firstPlay; // Superseded first play settles cleanly without throwing.

  // Instance #2 MUST stay alive and playing with zero emitted errors!
  expect(created[1].disposed).toBe(false);
  expect(player.state).toBe("playing");
  expect(emittedErrors).toHaveLength(0);

  player.dispose();
});

test("Network: host allowlist, Bearer token injection, and structured error classification", async () => {
  expect(assertAllowedUrl("https://koe-api.eruoo.dev/sync")).toBe(
    "https://koe-api.eruoo.dev/sync",
  );
  expect(assertAllowedUrl("https://koe-cdn.eruoo.dev/clips/01.json")).toBe(
    "https://koe-cdn.eruoo.dev/clips/01.json",
  );
  expect(() => assertAllowedUrl("http://koe-api.eruoo.dev/sync")).toThrow(
    NetworkError,
  );
  expect(() => assertAllowedUrl("https://evil.example.com/sync")).toThrow(
    NetworkError,
  );

  let seenAuth: string | undefined;
  const client = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth = headers.Authorization;
      return Response.json({ ok: true }, { status: 200 });
    },
  });

  const okRes = await client.requestJson<{ ok: boolean }>({
    url: client.resolveApiUrl("/sync"),
    method: "POST",
    token: "secret-token-123",
    body: { hello: "world" },
  });
  expect(okRes.ok).toBe(true);
  expect(seenAuth).toBe("Bearer secret-token-123");

  // 401 -> unauthorized (non-retryable)
  const authClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () => new Response("denied", { status: 401 }),
  });
  let authErr: unknown;
  try {
    await authClient.requestJson({ url: "https://koe-api.eruoo.dev/sync" });
  } catch (err) {
    authErr = err;
  }
  expect(authErr instanceof NetworkError).toBe(true);
  expect((authErr as NetworkError).kind).toBe("unauthorized");
  expect((authErr as NetworkError).retryable).toBe(false);

  // Offline check -> offline (retryable)
  const offlineClient = createNetworkClient({
    isOnline: () => false,
    fetchFn: async () => Response.json({}),
  });
  let offlineErr: unknown;
  try {
    await offlineClient.requestJson({ url: "https://koe-api.eruoo.dev/sync" });
  } catch (err) {
    offlineErr = err;
  }
  expect(offlineErr instanceof NetworkError).toBe(true);
  expect((offlineErr as NetworkError).kind).toBe("offline");
  expect((offlineErr as NetworkError).retryable).toBe(true);

  // Timeout check -> timeout (retryable)
  const timeoutClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      }),
  });
  let timeoutErr: unknown;
  try {
    await timeoutClient.requestJson({
      url: "https://koe-api.eruoo.dev/sync",
      timeoutMs: 15,
    });
  } catch (err) {
    timeoutErr = err;
  }
  expect(timeoutErr instanceof NetworkError).toBe(true);
  expect((timeoutErr as NetworkError).kind).toBe("timeout");
  expect((timeoutErr as NetworkError).retryable).toBe(true);
});

test("Regression R6 & R8: opt-in local dev origins, Sync API vs CDN separation, and CDN credential block", async () => {
  // R6: Local dev HTTP origins are disabled by default.
  expect(() => assertAllowedUrl("http://127.0.0.1:8787/sync")).toThrow(
    NetworkError,
  );
  expect(() => assertAllowedUrl("http://localhost:8787/sync")).toThrow(
    NetworkError,
  );
  expect(validateSyncApiUrl("http://127.0.0.1:8787").ok).toBe(false);

  // R6: Explicitly enabling allowLocalDevOrigins permits localhost/127.0.0.1 with explicit port only.
  expect(
    assertSyncApiUrl("http://127.0.0.1:8787/sync", {
      allowLocalDevOrigins: true,
    }),
  ).toBe("http://127.0.0.1:8787/sync");
  expect(
    assertSyncApiUrl("http://localhost:8787/sync", {
      allowLocalDevOrigins: true,
    }),
  ).toBe("http://localhost:8787/sync");
  expect(
    validateSyncApiUrl("http://127.0.0.1/sync", { allowLocalDevOrigins: true })
      .ok,
  ).toBe(false);
  expect(
    validateSyncApiUrl("http://example.com:8787/sync", {
      allowLocalDevOrigins: true,
    }).ok,
  ).toBe(false);

  // R8: Public read-only CDN cannot be configured as Sync API and must NEVER receive Bearer credentials.
  expect(validateSyncApiUrl("https://koe-cdn.eruoo.dev").ok).toBe(false);

  let fetchInvocations = 0;
  let lastCdnHeaders: Record<string, string> | undefined;
  const client = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_url, init) => {
      fetchInvocations += 1;
      lastCdnHeaders = (init?.headers ?? {}) as Record<string, string>;
      return Response.json({ clips: [] });
    },
  });

  expect(() =>
    client.resolveApiUrl("/sync", "https://koe-cdn.eruoo.dev"),
  ).toThrow(NetworkError);

  let cdnTokenErr: unknown;
  try {
    await client.requestJson({
      url: "https://koe-cdn.eruoo.dev/seed-pack.json",
      token: "must-never-leak",
    });
  } catch (err) {
    cdnTokenErr = err;
  }
  expect(cdnTokenErr instanceof NetworkError).toBe(true);
  expect((cdnTokenErr as NetworkError).kind).toBe("disallowed_credentials");

  let cdnHeaderErr: unknown;
  try {
    await client.requestJson({
      url: "https://koe-cdn.eruoo.dev/seed-pack.json",
      headers: { authorization: "Bearer raw-leak" },
    });
  } catch (err) {
    cdnHeaderErr = err;
  }
  expect(cdnHeaderErr instanceof NetworkError).toBe(true);
  expect((cdnHeaderErr as NetworkError).kind).toBe("disallowed_credentials");
  expect(fetchInvocations).toBe(0);

  // Public unauthenticated CDN read works cleanly without Authorization header.
  const pack = await client.requestJson<{ clips: unknown[] }>({
    url: client.resolveCdnUrl("/seed-pack.json"),
  });
  expect(pack.clips).toEqual([]);
  expect(fetchInvocations).toBe(1);
  expect(lastCdnHeaders?.Authorization).toBeUndefined();
});

test("Regression R7: request timeout and external abort cover stalled response body reads", async () => {
  // 1) Headers resolve immediately, but response.json() hangs -> must hit timeout.
  const stalledBodyClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }) as unknown as Response,
  });

  let bodyTimeoutErr: unknown;
  try {
    await stalledBodyClient.requestJson({
      url: "https://koe-api.eruoo.dev/sync",
      timeoutMs: 20,
    });
  } catch (err) {
    bodyTimeoutErr = err;
  }
  expect(bodyTimeoutErr instanceof NetworkError).toBe(true);
  expect((bodyTimeoutErr as NetworkError).kind).toBe("timeout");
  expect((bodyTimeoutErr as NetworkError).retryable).toBe(true);

  // 2) External AbortController aborts while response.json() is pending -> must classify as aborted.
  const abortController = new AbortController();
  const abortBodyClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }) as unknown as Response,
  });

  setTimeout(() => abortController.abort(), 10);
  let bodyAbortErr: unknown;
  try {
    await abortBodyClient.requestJson({
      url: "https://koe-api.eruoo.dev/sync",
      timeoutMs: 5000,
      signal: abortController.signal,
    });
  } catch (err) {
    bodyAbortErr = err;
  }
  expect(bodyAbortErr instanceof NetworkError).toBe(true);
  expect((bodyAbortErr as NetworkError).kind).toBe("aborted");
  expect((bodyAbortErr as NetworkError).retryable).toBe(false);
});

test("ID factory: persists stable device_id in meta and emits monotonic ULID review events", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });

  const first = await getOrCreateDeviceId(storage);
  expect(first.persisted).toBe(true);
  expect(first.deviceId.startsWith("dev_")).toBe(true);
  expect(isValidUlid(first.deviceId.slice(4))).toBe(true);

  const second = await getOrCreateDeviceId(storage);
  expect(second.deviceId).toBe(first.deviceId);

  const createEvent = createReviewEventFactory({
    deviceId: first.deviceId,
    now: () => 1_700_000_000_000,
  });

  const e1 = createEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const e2 = createEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_quiz",
    payload: { correct: true },
  });

  expect(isValidUlid(e1.event_id)).toBe(true);
  expect(isValidUlid(e2.event_id)).toBe(true);
  expect(e1.event_id < e2.event_id).toBe(true);
  expect(e1.device_id).toBe(first.deviceId);
});

test("Regression R4: concurrent cold-start getOrCreateDeviceId returns one identical persisted ID", async () => {
  const base = createMemoryBackend();
  const delayedBackend: StorageBackend = {
    async getItem(key) {
      await new Promise((r) => setTimeout(r, 5));
      return base.getItem(key);
    },
    async setItem(key, value) {
      await new Promise((r) => setTimeout(r, 5));
      return base.setItem(key, value);
    },
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    clear: () => base.clear(),
  };

  const storage = createKoeStorage({ backend: delayedBackend });
  const [r1, r2, r3] = await Promise.all([
    getOrCreateDeviceId(storage),
    getOrCreateDeviceId(storage),
    getOrCreateDeviceId(storage),
  ]);

  expect(r1.persisted).toBe(true);
  expect(r2.persisted).toBe(true);
  expect(r3.persisted).toBe(true);
  expect(r2.deviceId).toBe(r1.deviceId);
  expect(r3.deviceId).toBe(r1.deviceId);
  expect((await storage.readMeta()).device_id).toBe(r1.deviceId);
});
