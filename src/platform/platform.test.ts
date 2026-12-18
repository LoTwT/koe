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
  expect(player.rate).toBe(0.85);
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
