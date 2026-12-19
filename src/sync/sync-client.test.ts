import { expect, test } from "nsh/test";
import {
  applyJaKanaEvent,
  createInitialJaKanaState,
} from "../core/ja-leitner.ts";
import {
  MAX_SYNC_BATCH_SIZE,
  type JaKanaSnapshot,
  type SyncRequest,
  type SyncResponse,
} from "../core/sync-types.ts";
import {
  cardBucketKey,
  createKoeStorage,
  createNetworkClient,
  createReviewEventFactory,
  utf8ByteLength,
  type StorageBackend,
} from "../platform/index.ts";
import { createSyncClient } from "./index.ts";

function createMemoryBackend(maxBytes?: number): StorageBackend {
  const map = new Map<string, string>();
  const sizeWith = (nextKey?: string, nextVal?: string): number => {
    let total = 0;
    for (const [k, v] of map.entries()) {
      if (k === nextKey) {
        continue;
      }
      total += utf8ByteLength(k) + utf8ByteLength(v);
    }
    if (nextKey !== undefined && nextVal !== undefined) {
      total += utf8ByteLength(nextKey) + utf8ByteLength(nextVal);
    }
    return total;
  };
  return {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (maxBytes !== undefined && sizeWith(key, value) > maxBytes) {
        const err = new Error("quota exceeded") as Error & { code: string };
        err.code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };
}

function makeJaSnapshot(
  entityId: string,
  lastSeq: number,
  box: number,
): JaKanaSnapshot {
  return {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityId,
    last_seq: lastSeq,
    updated_at: 1_700_000_000_000 + lastSeq * 1000,
    state: {
      ...createInitialJaKanaState(),
      status: box >= 3 ? "lit" : "learning",
      box,
      seen_count: box,
      correct_count: box,
    },
  };
}

test("SyncClient: offline outbox enqueue, >50 multi-batch split, and exact accepted_event_ids cleanup", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  let online = false;

  const sentBatches: SyncRequest[] = [];
  let seqCounter = 100;

  const networkClient = createNetworkClient({
    isOnline: () => online,
    fetchFn: async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
      sentBatches.push(req);
      seqCounter += req.events.length + 2; // intentionally gapped server_seq
      const res: SyncResponse = {
        accepted_event_ids: req.events.map((e) => e.event_id),
        snapshots: [],
        cursor: seqCounter,
        server_seq: seqCounter,
      };
      return Response.json(res);
    },
  });

  const client = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "test-token",
    now: () => 1_700_000_123_456,
  });

  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000001",
    now: () => 1_700_000_000_000,
  });

  // Enqueue 115 events while offline -> all persisted to outbox.
  const events = Array.from({ length: 115 }, (_, idx) =>
    makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: `ja:k${idx % 10}`,
      kind: "ja_kana_listen",
      payload: { source: "chart" },
      occurred_at: 1_700_000_000_000 + idx,
    }),
  );

  const enqueued = await client.enqueueEvents(events);
  expect(enqueued.ok).toBe(true);
  expect(client.getState().pendingCount).toBe(115);

  // Attempt sync while offline -> quiet offline state, outbox preserved.
  const offlineRun = await client.syncNow();
  expect(offlineRun.ok).toBe(false);
  expect(offlineRun.status).toBe("offline");
  expect((await client.getPendingEvents())).toHaveLength(115);

  // Come back online -> must split into 50 + 50 + 15 batches!
  online = true;
  const run = await client.syncNow();
  expect(run.ok).toBe(true);
  expect(run.status).toBe("synced");
  expect(run.batchesSent).toBe(3);
  expect(run.acceptedCount).toBe(115);
  expect(run.pendingCount).toBe(0);

  expect(sentBatches.map((b) => b.events.length)).toEqual([
    MAX_SYNC_BATCH_SIZE,
    MAX_SYNC_BATCH_SIZE,
    15,
  ]);
  // Verify cursor advanced monotonically across batches.
  expect(sentBatches[0].cursor).toBe(0);
  expect(sentBatches[1].cursor).toBeGreaterThan(sentBatches[0].cursor);
  expect(sentBatches[2].cursor).toBeGreaterThan(sentBatches[1].cursor);
  expect(await client.getPendingEvents()).toHaveLength(0);
});

test("SyncClient: partial accepted_event_ids preserves unaccepted and concurrently enqueued events", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });

  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000002",
    now: () => 1_700_000_000_000,
  });

  const e1 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const e2 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:i",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const concurrentEvent = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:u",
    kind: "ja_kana_listen",
    payload: { source: "drill" },
  });

  let callCount = 0;
  let clientRef: ReturnType<typeof createSyncClient> | null = null;

  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_url, init) => {
      callCount += 1;
      const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
      if (callCount === 1) {
        // Simulate a concurrent local write arriving while batch 1 is in flight.
        await clientRef!.enqueueEvent(concurrentEvent);
        // Server accepts only e1 on first pass.
        return Response.json({
          accepted_event_ids: [e1.event_id],
          snapshots: [],
          cursor: 10,
          server_seq: 10,
        } satisfies SyncResponse);
      }
      // Second pass receives remaining [e2, concurrentEvent] and accepts both.
      return Response.json({
        accepted_event_ids: req.events.map((e) => e.event_id),
        snapshots: [],
        cursor: 25,
        server_seq: 25,
      } satisfies SyncResponse);
    },
  });

  const client = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });
  clientRef = client;

  await client.enqueueEvents([e1, e2]);
  const result = await client.syncNow();

  expect(result.ok).toBe(true);
  expect(result.batchesSent).toBe(2);
  expect(result.acceptedCount).toBe(3);
  expect(await client.getPendingEvents()).toHaveLength(0);
  expect(client.getState().cursor).toBe(25);
});

test("SyncClient: out-of-order snapshots and stale cursors never regress local watermarks", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });

  // Seed local storage with newer snapshot at last_seq = 20 (box = 4) and cursor = 20.
  const newerSnap = makeJaSnapshot("ja:a", 20, 4);
  await storage.putSnapshot(newerSnap);
  await storage.writeMeta({
    schema_version: 1,
    device_id: "dev_01J00000000000000000000003",
    sync_cursor: 20,
    last_server_seq: 20,
    last_synced_at: 1_700_000_000_000,
  });

  // Server delivers out-of-order stale snapshot for ja:a (seq 12, box 1),
  // plus duplicate out-of-order snapshots for ja:i (seq 25 then seq 18),
  // and a stale cursor (15 < 20).
  const staleSnapA = makeJaSnapshot("ja:a", 12, 1);
  const newSnapIHigh = makeJaSnapshot("ja:i", 25, 3);
  const newSnapILow = makeJaSnapshot("ja:i", 18, 1);

  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async () =>
      Response.json({
        accepted_event_ids: [],
        snapshots: [staleSnapA, newSnapIHigh, newSnapILow],
        cursor: 15,
        server_seq: 25,
      } satisfies SyncResponse),
  });

  const client = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await client.hydrate();
  const res = await client.syncNow();
  expect(res.ok).toBe(true);
  expect(res.appliedSnapshots).toBe(1);
  expect(res.skippedStaleSnapshots).toBe(2);

  // ja:a watermark MUST NOT regress from 20 -> 12.
  const persistedA = await storage.getSnapshot("ja:a");
  expect(persistedA?.last_seq).toBe(20);
  expect(persistedA?.channel === "ja" ? persistedA.state.box : -1).toBe(4);

  // ja:i takes the higher seq 25 (box 3), ignoring seq 18.
  const persistedI = await storage.getSnapshot("ja:i");
  expect(persistedI?.last_seq).toBe(25);
  expect(persistedI?.channel === "ja" ? persistedI.state.box : -1).toBe(3);

  // Cursor MUST NOT regress from 20 -> 15.
  expect(client.getState().cursor).toBe(20);
  expect((await storage.readMeta()).sync_cursor).toBe(20);
});

test("SyncClient: quota exceeded on snapshot persist preserves outbox and cursor; zero-accepted breaks loop", async () => {
  // 1) Quota exceeded during snapshot write must NOT drop outbox or advance cursor.
  const tightBackend = createMemoryBackend(520);
  const tightStorage = createKoeStorage({ backend: tightBackend });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000004",
    now: () => 1_700_000_000_000,
  });
  const ev = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });

  const quotaClient = createSyncClient({
    storage: tightStorage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        Response.json({
          accepted_event_ids: [ev.event_id],
          snapshots: [
            makeJaSnapshot("ja:a", 10, 3),
            makeJaSnapshot("ja:i", 11, 3),
            makeJaSnapshot("ja:u", 12, 3),
          ],
          cursor: 12,
          server_seq: 12,
        } satisfies SyncResponse),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await quotaClient.enqueueEvent(ev);
  const quotaRun = await quotaClient.syncNow();
  expect(quotaRun.ok).toBe(false);
  expect(quotaRun.status).toBe("error");
  expect(quotaRun.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");
  expect((await quotaClient.getPendingEvents())).toHaveLength(1);
  expect(quotaClient.getState().cursor).toBe(0);

  // 2) Zero accepted events for non-empty batch must stop cleanly instead of looping forever.
  const loopStorage = createKoeStorage({ backend: createMemoryBackend() });
  const loopClient = createSyncClient({
    storage: loopStorage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        Response.json({
          accepted_event_ids: [],
          snapshots: [],
          cursor: 0,
          server_seq: 0,
        } satisfies SyncResponse),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await loopClient.enqueueEvent(ev);
  const loopRun = await loopClient.syncNow();
  expect(loopRun.ok).toBe(false);
  expect(loopRun.batchesSent).toBe(1);
  expect(loopRun.errorCode).toBe("ZERO_ACCEPTED");
  expect((await loopClient.getPendingEvents())).toHaveLength(1);
});

test("Regression R1: concurrent outbox enqueues and interleaved sync cleanup never lose events", async () => {
  const base = createMemoryBackend();
  const delayedBackend: StorageBackend = {
    async getItem(key) {
      await new Promise((r) => setTimeout(r, 4));
      return base.getItem(key);
    },
    async setItem(key, value) {
      await new Promise((r) => setTimeout(r, 4));
      return base.setItem(key, value);
    },
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    clear: () => base.clear(),
  };

  const storage = createKoeStorage({ backend: delayedBackend });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000005",
    now: () => 1_700_000_000_000,
  });

  const evA = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const evB = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:i",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const evDuringCleanup = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:u",
    kind: "ja_kana_listen",
    payload: { source: "drill" },
  });

  let callNum = 0;
  let clientRef: ReturnType<typeof createSyncClient> | null = null;
  const serverAcceptedIds: string[] = [];

  const client = createSyncClient({
    storage,
    maxBatchSize: 2,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async (_url, init) => {
        callNum += 1;
        const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
        const batchIds = req.events.map((e) => e.event_id);
        serverAcceptedIds.push(...batchIds);
        if (callNum === 1) {
          // Enqueue right as the response returns so cleanup & enqueue contend on the outbox lock.
          setTimeout(() => {
            void clientRef!.enqueueEvent(evDuringCleanup);
          }, 0);
        }
        return Response.json({
          accepted_event_ids: batchIds,
          snapshots: [],
          cursor: callNum * 10,
          server_seq: callNum * 10,
        } satisfies SyncResponse);
      },
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });
  clientRef = client;

  // Concurrent enqueue of A and B -> both MUST be preserved.
  const [resA, resB] = await Promise.all([
    client.enqueueEvent(evA),
    client.enqueueEvent(evB),
  ]);
  expect(resA.ok).toBe(true);
  expect(resB.ok).toBe(true);

  const pendingAfterConcurrent = await client.getPendingEvents();
  expect(pendingAfterConcurrent.map((e) => e.event_id)).toEqual([
    evA.event_id,
    evB.event_id,
  ]);

  // Flush and wait for interleaved enqueue; union of accepted + remaining MUST include all 3 events.
  await client.syncNow();
  await new Promise((r) => setTimeout(r, 30));
  const remaining = await client.getPendingEvents();
  const observedUnion = new Set<string>([
    ...serverAcceptedIds,
    ...remaining.map((e) => e.event_id),
  ]);
  expect(observedUnion.size).toBe(3);
  expect(observedUnion.has(evA.event_id)).toBe(true);
  expect(observedUnion.has(evB.event_id)).toBe(true);
  expect(observedUnion.has(evDuringCleanup.event_id)).toBe(true);

  if (remaining.length > 0) {
    expect(remaining.map((e) => e.event_id)).toEqual([evDuringCleanup.event_id]);
    const secondRun = await client.syncNow();
    expect(secondRun.ok).toBe(true);
    expect(secondRun.acceptedCount).toBe(1);
  }
  expect(await client.getPendingEvents()).toHaveLength(0);
  expect(new Set(serverAcceptedIds)).toEqual(
    new Set([evA.event_id, evB.event_id, evDuringCleanup.event_id]),
  );
});

test("Regression R2: unexpected accepted_event_ids outside submitted batch fail protocol check without deleting unsent events", async () => {
  const storage = createKoeStorage({ backend: createMemoryBackend() });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000006",
    now: () => 1_700_000_000_000,
  });

  const ev1 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const ev2 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:i",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });

  const client = createSyncClient({
    storage,
    maxBatchSize: 1, // Only ev1 is submitted in batch 1.
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        Response.json({
          // Buggy server claims ev2 (not in submitted batch) was accepted!
          accepted_event_ids: [ev1.event_id, ev2.event_id],
          snapshots: [makeJaSnapshot("ja:a", 5, 3)],
          cursor: 5,
          server_seq: 5,
        } satisfies SyncResponse),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await client.enqueueEvents([ev1, ev2]);
  const run = await client.syncNow();

  expect(run.ok).toBe(false);
  expect(run.status).toBe("error");
  expect(run.errorCode).toBe("PROTOCOL_UNEXPECTED_ACCEPTED_ID");
  // Neither outbox, nor snapshots, nor cursor may be modified on protocol violation.
  expect((await client.getPendingEvents()).map((e) => e.event_id)).toEqual([
    ev1.event_id,
    ev2.event_id,
  ]);
  expect(await storage.getSnapshot("ja:a")).toBeNull();
  expect(client.getState().cursor).toBe(0);
});

test("Regression R3: malformed or incomplete snapshots fail validation before touching storage, outbox, or cursor", async () => {
  const storage = createKoeStorage({ backend: createMemoryBackend() });
  const existingSnap = makeJaSnapshot("ja:a", 2, 1);
  await storage.putSnapshot(existingSnap);
  await storage.writeMeta({
    schema_version: 1,
    device_id: "dev_01J00000000000000000000007",
    sync_cursor: 2,
    last_server_seq: 2,
    last_synced_at: 1_700_000_000_000,
  });

  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000007",
    now: () => 1_700_000_000_000,
  });
  const ev = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });

  // Malformed JA snapshot missing `state` and `entity_type`.
  const client = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        Response.json({
          accepted_event_ids: [ev.event_id],
          snapshots: [
            {
              channel: "ja",
              entity_id: "ja:a",
              last_seq: 4,
              updated_at: 1_700_000_004_000,
            },
          ],
          cursor: 4,
          server_seq: 4,
        }),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await client.hydrate();
  await client.enqueueEvent(ev);
  const run = await client.syncNow();

  expect(run.ok).toBe(false);
  expect(run.status).toBe("error");
  expect(run.errorCode).toBe("invalid_response");

  // Original snapshot, outbox, and cursor MUST remain completely intact.
  expect(await storage.getSnapshot("ja:a")).toEqual(existingSnap);
  expect((await client.getPendingEvents())).toHaveLength(1);
  expect(client.getState().cursor).toBe(2);
  expect((await storage.readMeta()).sync_cursor).toBe(2);
});

test("Regression R8: SyncClient rejects CDN sync URL, freezes config per run, and cancels in-flight sync on configure()", async () => {
  // 1) CDN host cannot be used as Sync API endpoint.
  const cdnStorage = createKoeStorage({ backend: createMemoryBackend() });
  const cdnSyncClient = createSyncClient({
    storage: cdnStorage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () => {
        throw new Error("Should not dispatch request to CDN");
      },
    }),
    apiBaseUrl: "https://koe-cdn.eruoo.dev",
    token: "secret-tok",
  });

  const cdnRun = await cdnSyncClient.syncNow();
  expect(cdnRun.ok).toBe(false);
  expect(cdnRun.errorCode).toBe("disallowed_host");

  // 2) Changing token mid-flight aborts the old request and restarts cleanly with the new token.
  const storage = createKoeStorage({ backend: createMemoryBackend() });
  const seenTokens: string[] = [];
  let firstSignalAborted = false;

  const client = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const auth = headers.Authorization ?? "";
        seenTokens.push(auth);
        if (seenTokens.length === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              firstSignalAborted = true;
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return Response.json({
          accepted_event_ids: [],
          snapshots: [],
          cursor: 77,
          server_seq: 77,
        } satisfies SyncResponse);
      },
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "old-token",
  });

  const firstRunPromise = client.syncNow();
  await new Promise((r) => setTimeout(r, 10));

  // Reconfigure token while first sync is still in flight -> must abort old request.
  client.configure({ token: "new-token" });
  const secondRunPromise = client.syncNow();

  const [firstRun, secondRun] = await Promise.all([
    firstRunPromise,
    secondRunPromise,
  ]);

  expect(firstSignalAborted).toBe(true);
  expect(firstRun.ok).toBe(false);
  expect(firstRun.errorCode).toBe("CONFIG_CHANGED");

  expect(secondRun.ok).toBe(true);
  expect(secondRun.status).toBe("synced");
  expect(secondRun.cursor).toBe(77);
  expect(seenTokens).toEqual(["Bearer old-token", "Bearer new-token"]);
});

test("Regression N1: event enqueued during meta write is detected under outbox lock and never hidden as synced/0", async () => {
  const base = createMemoryBackend();
  let metaWriteCount = 0;
  let releaseMetaWrite!: () => void;
  let metaWriteEntered!: () => void;
  const metaWriteEnteredPromise = new Promise<void>((resolve) => {
    metaWriteEntered = resolve;
  });

  const hookedBackend: StorageBackend = {
    getItem: (k) => base.getItem(k),
    async setItem(key, value) {
      if (key === "meta") {
        metaWriteCount += 1;
        // Pause the first sync cursor meta write (after device_id init).
        if (metaWriteCount === 2) {
          metaWriteEntered();
          await new Promise<void>((resolve) => {
            releaseMetaWrite = resolve;
          });
        }
      }
      return base.setItem(key, value);
    },
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    clear: () => base.clear(),
  };

  const storage = createKoeStorage({ backend: hookedBackend });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000008",
    now: () => 1_700_000_000_000,
  });
  const ev1 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });
  const evDuringMeta = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:i",
    kind: "ja_kana_listen",
    payload: { source: "drill" },
  });

  const acceptedAcrossBatches: string[] = [];
  let seq = 0;
  const client = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
        const ids = req.events.map((e) => e.event_id);
        acceptedAcrossBatches.push(...ids);
        seq += 10;
        return Response.json({
          accepted_event_ids: ids,
          snapshots: [],
          cursor: seq,
          server_seq: seq,
        } satisfies SyncResponse);
      },
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await client.enqueueEvent(ev1);
  const syncPromise = client.syncNow();

  // Wait until outbox cleanup finished and meta write is blocked mid-flight.
  await metaWriteEnteredPromise;
  expect(await client.getPendingEvents()).toHaveLength(0);

  // Enqueue a brand-new event while meta write is blocked.
  const enqResult = await client.enqueueEvent(evDuringMeta);
  expect(enqResult.ok).toBe(true);
  expect(client.getState().pendingCount).toBe(1);

  // Release meta write -> post-meta re-check under outbox lock MUST see evDuringMeta and flush batch 2!
  releaseMetaWrite();
  const run = await syncPromise;

  expect(run.ok).toBe(true);
  expect(run.status).toBe("synced");
  expect(run.batchesSent).toBe(2);
  expect(run.acceptedCount).toBe(2);
  expect(run.pendingCount).toBe(0);
  expect(acceptedAcrossBatches).toEqual([ev1.event_id, evDuringMeta.event_id]);
  expect(await client.getPendingEvents()).toHaveLength(0);
  expect(client.getState().status).toBe("synced");
  expect(client.getState().pendingCount).toBe(0);
});

test("Regression N2: configure() during post-response persistence/meta write never lets superseded sync overwrite new state", async () => {
  const base = createMemoryBackend();
  let metaWriteCount = 0;
  let releaseMetaWrite!: () => void;
  let metaWriteEntered!: () => void;
  const metaWriteEnteredPromise = new Promise<void>((resolve) => {
    metaWriteEntered = resolve;
  });

  const hookedBackend: StorageBackend = {
    getItem: (k) => base.getItem(k),
    async setItem(key, value) {
      if (key === "meta") {
        metaWriteCount += 1;
        if (metaWriteCount === 2) {
          metaWriteEntered();
          await new Promise<void>((resolve) => {
            releaseMetaWrite = resolve;
          });
        }
      }
      return base.setItem(key, value);
    },
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    clear: () => base.clear(),
  };

  const storage = createKoeStorage({ backend: hookedBackend });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000009",
    now: () => 1_700_000_000_000,
  });
  const ev = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:a",
    kind: "ja_kana_listen",
    payload: { source: "chart" },
  });

  const client = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
        return Response.json({
          accepted_event_ids: req.events.map((e) => e.event_id),
          snapshots: [],
          cursor: 10,
          server_seq: 10,
        } satisfies SyncResponse);
      },
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "active-token",
  });

  await client.enqueueEvent(ev);
  const syncPromise = client.syncNow();

  // Wait until response was received and sync is inside writeMeta.
  await metaWriteEnteredPromise;

  // Clear token while meta write is in flight -> sets configured: false, status: "idle".
  client.configure({ token: "" });
  expect(client.getState().configured).toBe(false);
  expect(client.getState().status).toBe("idle");

  // Unblock meta write -> old run MUST detect superseding config, reconcile persisted
  // metrics (pendingCount: 0, cursor: 10), and NOT flip unconfigured state to "synced".
  releaseMetaWrite();
  const run = await syncPromise;

  expect(run.ok).toBe(false);
  expect(run.errorCode).toBe("CONFIG_CHANGED");
  expect(run.pendingCount).toBe(0);
  expect(client.getState().configured).toBe(false);
  expect(client.getState().status).toBe("idle");
  expect(client.getState().pendingCount).toBe(0);
  expect(client.getState().cursor).toBe(10);

  // M1: Re-hydrating while unconfigured MUST stay in local mode ("idle"), never "synced".
  const rehydrated = await client.hydrate();
  expect(rehydrated.configured).toBe(false);
  expect(rehydrated.status).toBe("idle");
  expect(rehydrated.pendingCount).toBe(0);
  expect(rehydrated.cursor).toBe(10);
});

test("Regression L1: concurrent enqueue while readMeta() is blocked is never overwritten by hydrate() or config-cancel reconcile", async () => {
  // Part A: Configured hydrate() when meta was previously synced and an enqueue lands during readMeta().
  {
    const base = createMemoryBackend();
    await base.setItem(
      "meta",
      JSON.stringify({
        schema_version: 1,
        device_id: "dev_01J00000000000000000000010",
        sync_cursor: 15,
        last_server_seq: 15,
        last_synced_at: 1_700_000_000_000,
      }),
    );

    let metaReadEntered!: () => void;
    const metaReadEnteredPromise = new Promise<void>((resolve) => {
      metaReadEntered = resolve;
    });
    let releaseMetaRead!: () => void;
    let blockedOnce = false;

    const hookedBackend: StorageBackend = {
      async getItem(key) {
        if (key === "meta" && !blockedOnce) {
          blockedOnce = true;
          metaReadEntered();
          await new Promise<void>((resolve) => {
            releaseMetaRead = resolve;
          });
        }
        return base.getItem(key);
      },
      setItem: (k, v) => base.setItem(k, v),
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: hookedBackend });
    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({ isOnline: () => true }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "active-token",
    });

    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000010",
      now: () => 1_700_000_001_000,
    });
    const ev = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:a",
      kind: "ja_kana_listen",
      payload: { source: "chart" },
    });

    const hydratePromise = client.hydrate();
    await metaReadEnteredPromise;

    // Enqueue completes while hydrate() is still awaiting readMeta().
    const enq = await client.enqueueEvent(ev);
    expect(enq.ok).toBe(true);
    expect((await client.getPendingEvents())).toHaveLength(1);

    releaseMetaRead();
    const state = await hydratePromise;

    // hydrate() MUST read fresh outbox under withOutboxLock AFTER readMeta(),
    // preserving pendingCount === 1 and NEVER reporting "synced".
    expect(state.pendingCount).toBe(1);
    expect(state.status).toBe("idle");
    expect(state.cursor).toBe(15);
    expect(client.getState().pendingCount).toBe(1);
    expect(client.getState().status).toBe("idle");
  }

  // Part B: Config-cancel reconcile when an enqueue lands while reconcile's readMeta() is blocked.
  {
    const base = createMemoryBackend();
    let metaWriteCount = 0;
    let releaseMetaWrite!: () => void;
    let metaWriteEntered!: () => void;
    const metaWriteEnteredPromise = new Promise<void>((resolve) => {
      metaWriteEntered = resolve;
    });

    let blockNextMetaRead = false;
    let reconcileMetaReadEntered!: () => void;
    const reconcileMetaReadEnteredPromise = new Promise<void>((resolve) => {
      reconcileMetaReadEntered = resolve;
    });
    let releaseReconcileMetaRead!: () => void;

    const hookedBackend: StorageBackend = {
      async getItem(key) {
        if (key === "meta" && blockNextMetaRead) {
          blockNextMetaRead = false;
          reconcileMetaReadEntered();
          await new Promise<void>((resolve) => {
            releaseReconcileMetaRead = resolve;
          });
        }
        return base.getItem(key);
      },
      async setItem(key, value) {
        if (key === "meta") {
          metaWriteCount += 1;
          if (metaWriteCount === 2) {
            metaWriteEntered();
            await new Promise<void>((resolve) => {
              releaseMetaWrite = resolve;
            });
          }
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: hookedBackend });
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000011",
      now: () => 1_700_000_000_000,
    });
    const ev1 = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:a",
      kind: "ja_kana_listen",
      payload: { source: "chart" },
    });
    const evDuringReconcile = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:i",
      kind: "ja_kana_listen",
      payload: { source: "drill" },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
          return Response.json({
            accepted_event_ids: req.events.map((e) => e.event_id),
            snapshots: [],
            cursor: 20,
            server_seq: 20,
          } satisfies SyncResponse);
        },
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "active-token",
    });

    await client.enqueueEvent(ev1);
    const syncPromise = client.syncNow();
    await metaWriteEnteredPromise;

    // Cancel old sync via configure() and arm block on reconcile's readMeta().
    client.configure({ token: "" });
    blockNextMetaRead = true;
    releaseMetaWrite();

    // Enqueue a fresh event while reconcile is blocked inside readMeta().
    await reconcileMetaReadEnteredPromise;
    const enq = await client.enqueueEvent(evDuringReconcile);
    expect(enq.ok).toBe(true);

    releaseReconcileMetaRead();
    const run = await syncPromise;

    expect(run.ok).toBe(false);
    expect(run.errorCode).toBe("CONFIG_CHANGED");
    expect(run.pendingCount).toBe(1);
    expect(await client.getPendingEvents()).toHaveLength(1);
    expect(client.getState().pendingCount).toBe(1);
    expect(client.getState().configured).toBe(false);
    expect(client.getState().status).toBe("idle");
    expect(client.getState().cursor).toBe(20);
  }
});

test("Regression PR-5 N2: 2nd-bucket quota failure during sync rolls back 1st bucket, preserves both outbox events, and prevents double-counting across restarts", async () => {
  const candidates = ["ja:a", "ja:i", "ja:u", "ja:e", "ja:o"];
  const byBucket = new Map<string, string>();
  for (const id of candidates) {
    const key = cardBucketKey(id);
    if (!byBucket.has(key)) {
      byBucket.set(key, id);
    }
  }
  const sorted = Array.from(byBucket.entries()).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const [firstBucketKey, firstEntity] = sorted[0];
  const [secondBucketKey, secondEntity] = sorted[1];

  const base = createMemoryBackend();
  const quotaOnSecondBucket: StorageBackend = {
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

  const storage = createKoeStorage({ backend: quotaOnSecondBucket });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000012",
    now: () => 1_700_000_000_000,
  });

  const ev1 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: firstEntity,
    kind: "ja_kana_quiz",
    payload: { correct: true },
    occurred_at: 1_700_000_001_000,
  });
  const ev2 = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: secondEntity,
    kind: "ja_kana_quiz",
    payload: { correct: true },
    occurred_at: 1_700_000_002_000,
  });

  const client = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        Response.json({
          accepted_event_ids: [ev1.event_id, ev2.event_id],
          snapshots: [
            makeJaSnapshot(firstEntity, 10, 1),
            makeJaSnapshot(secondEntity, 11, 1),
          ],
          cursor: 11,
          server_seq: 11,
        } satisfies SyncResponse),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await client.enqueueEvents([ev1, ev2]);
  const run = await client.syncNow();

  expect(run.ok).toBe(false);
  expect(run.status).toBe("error");
  expect(run.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");

  const assertZeroDoubleCount = async (targetStorage: ReturnType<typeof createKoeStorage>) => {
    const view = await targetStorage.withOutboxLock(async () => ({
      snapshots: await targetStorage.getAllSnapshots(),
      outbox: await targetStorage.readOutbox(),
    }));
    // Neither bucket may retain half-committed snapshots, and both outbox events remain.
    expect(view.snapshots).toHaveLength(0);
    expect(view.outbox.map((e) => e.event_id)).toEqual([ev1.event_id, ev2.event_id]);

    // Replaying pending outbox events on top of persisted snapshots yields exact seen_count === 1 (zero double-counting).
    for (const entityId of [firstEntity, secondEntity]) {
      const persisted = view.snapshots.find((s) => s.entity_id === entityId);
      let state =
        persisted?.channel === "ja"
          ? persisted.state
          : createInitialJaKanaState();
      for (const ev of view.outbox) {
        if (ev.entity_id === entityId && ev.channel === "ja") {
          state = applyJaKanaEvent(state, ev);
        }
      }
      expect(state.seen_count).toBe(1);
      expect(state.correct_count).toBe(1);
      expect(state.box).toBe(1);
    }
  };

  expect(await base.getItem(firstBucketKey)).toBeNull();
  expect(await base.getItem(secondBucketKey)).toBeNull();
  await assertZeroDoubleCount(storage);

  // Recreate storage and client over the same backend (simulating app restart).
  const restartedStorage = createKoeStorage({ backend: base });
  const restartedClient = createSyncClient({
    storage: restartedStorage,
    networkClient: createNetworkClient({ isOnline: () => true }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });
  await restartedClient.hydrate();
  expect(restartedClient.getState().pendingCount).toBe(2);
  expect(restartedClient.getState().cursor).toBe(0);
  await assertZeroDoubleCount(restartedStorage);
});

test("Regression PR-5 N1: concurrent withOutboxLock reader never observes new snapshot paired with uncleaned outbox", async () => {
  const base = createMemoryBackend();
  const targetEntity = "ja:a";
  const targetBucketKey = cardBucketKey(targetEntity);

  let releaseSnapshotWrite!: () => void;
  let snapshotWriteEntered!: () => void;
  const snapshotWriteEnteredPromise = new Promise<void>((resolve) => {
    snapshotWriteEntered = resolve;
  });

  const hookedBackend: StorageBackend = {
    getItem: (k) => base.getItem(k),
    async setItem(key, value) {
      await base.setItem(key, value);
      if (key === targetBucketKey) {
        // Pause immediately AFTER the new snapshot bucket has been written,
        // BEFORE outbox cleanup runs -> without a unified withOutboxLock critical section,
        // a concurrent reader would observe (new snapshot, old uncleaned outbox).
        snapshotWriteEntered();
        await new Promise<void>((resolve) => {
          releaseSnapshotWrite = resolve;
        });
      }
    },
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    clear: () => base.clear(),
  };

  const storage = createKoeStorage({ backend: hookedBackend });
  const makeEvent = createReviewEventFactory({
    deviceId: "dev_01J00000000000000000000013",
    now: () => 1_700_000_000_000,
  });
  const ev = makeEvent({
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: targetEntity,
    kind: "ja_kana_quiz",
    payload: { correct: true },
  });

  const client = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        Response.json({
          accepted_event_ids: [ev.event_id],
          snapshots: [makeJaSnapshot(targetEntity, 5, 1)],
          cursor: 5,
          server_seq: 5,
        } satisfies SyncResponse),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "tok",
  });

  await client.enqueueEvent(ev);
  const syncPromise = client.syncNow();

  // Wait until snapshot bucket is written on disk while outbox still has [ev].
  await snapshotWriteEnteredPromise;
  expect(await base.getItem(targetBucketKey)).not.toBeNull();
  expect(JSON.parse((await base.getItem("outbox")) ?? "[]")).toHaveLength(1);

  // Launch a concurrent reader through storage.withOutboxLock().
  let readerSettledBeforeRelease = false;
  const readerPromise = storage.withOutboxLock(async () => {
    const snapshots = await storage.getAllSnapshots();
    const outbox = await storage.readOutbox();
    return { snapshots, outbox };
  });
  void readerPromise.then(() => {
    readerSettledBeforeRelease = true;
  });

  // Yield macrotask to confirm reader is blocked while sync holds the lock.
  await new Promise((r) => setTimeout(r, 10));
  expect(readerSettledBeforeRelease).toBe(false);

  // Unblock snapshot write so sync finishes outbox cleanup inside the same lock.
  releaseSnapshotWrite();
  const [observed, run] = await Promise.all([readerPromise, syncPromise]);

  expect(run.ok).toBe(true);
  // Reader MUST observe mutually consistent (new snapshot, cleaned empty outbox).
  expect(observed.snapshots).toHaveLength(1);
  expect(observed.snapshots[0].entity_id).toBe(targetEntity);
  expect(observed.snapshots[0].last_seq).toBe(5);
  expect(observed.outbox).toHaveLength(0);
});

test("Regression Fix R1: outbox write failure at exact quota ceiling rolls back shrinking+growing buckets regardless of response order and propagates rollback errors", async () => {
  const candidates = ["ja:a", "ja:i", "ja:u", "ja:e", "ja:o"];
  const byBucket = new Map<string, string>();
  for (const id of candidates) {
    const key = cardBucketKey(id);
    if (!byBucket.has(key)) {
      byBucket.set(key, id);
    }
  }
  const sorted = Array.from(byBucket.entries()).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const [bucketAKey, entityA] = sorted[0];
  const [bucketBKey, entityB] = sorted[1];

  // Bucket A SHRINKS on update (larger originalRaw -> smaller writtenRaw).
  // Bucket B GROWS on update (smaller originalRaw -> larger writtenRaw).
  const oldSnapA: JaKanaSnapshot = {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityA,
    last_seq: 1,
    updated_at: 1_700_000_001_000,
    state: {
      ...createInitialJaKanaState(),
      status: "learning",
      box: 2,
      seen_count: 100000,
      correct_count: 100000,
      wrong_count: 100000,
      streak: 100000,
      last_reviewed_at: 1_700_000_001_000,
      next_due_at: 1_700_000_999_999,
    },
  };
  const newSnapA: JaKanaSnapshot = {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityA,
    last_seq: 5,
    updated_at: 1_700_000_005_000,
    state: {
      ...createInitialJaKanaState(),
      status: "lit",
      box: 5,
      seen_count: 5,
      correct_count: 5,
      wrong_count: 0,
      streak: 5,
      last_reviewed_at: null,
      next_due_at: null,
    },
  };
  const oldSnapB: JaKanaSnapshot = {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityB,
    last_seq: 1,
    updated_at: 1_700_000_001_000,
    state: {
      ...createInitialJaKanaState(),
      status: "lit",
      box: 1,
      seen_count: 1,
      correct_count: 1,
      wrong_count: 0,
      streak: 1,
      last_reviewed_at: null,
      next_due_at: null,
    },
  };
  const newSnapB: JaKanaSnapshot = {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityB,
    last_seq: 5,
    updated_at: 1_700_000_005_000,
    state: {
      ...createInitialJaKanaState(),
      status: "learning",
      box: 2,
      seen_count: 10000000,
      correct_count: 10000000,
      wrong_count: 10000000,
      streak: 10000000,
      last_reviewed_at: 1_700_000_005_000,
      next_due_at: 1_700_000_999_999,
    },
  };

  // Sanity-check the size asymmetry: A strictly shrinks, B strictly grows more than A shrinks.
  const oldRawA = JSON.stringify({ [entityA]: oldSnapA });
  const newRawA = JSON.stringify({ [entityA]: newSnapA });
  const oldRawB = JSON.stringify({ [entityB]: oldSnapB });
  const newRawB = JSON.stringify({ [entityB]: newSnapB });
  expect(utf8ByteLength(newRawA)).toBeLessThan(utf8ByteLength(oldRawA));
  expect(utf8ByteLength(newRawB)).toBeGreaterThan(utf8ByteLength(oldRawB));
  expect(
    utf8ByteLength(newRawA) + utf8ByteLength(newRawB),
  ).toBeGreaterThan(utf8ByteLength(oldRawA) + utf8ByteLength(oldRawB));

  // Part A: Exact quota ceiling + reverse response order [B, A] + injected outbox write failure.
  {
    const map = new Map<string, string>();
    let quotaCapBytes: number | undefined;
    let failNextOutboxTrim = false;

    const totalBytesWith = (nextKey?: string, nextVal?: string): number => {
      let total = 0;
      for (const [k, v] of map.entries()) {
        if (k === nextKey) continue;
        total += utf8ByteLength(k) + utf8ByteLength(v);
      }
      if (nextKey !== undefined && nextVal !== undefined) {
        total += utf8ByteLength(nextKey) + utf8ByteLength(nextVal);
      }
      return total;
    };

    const cappedBackend: StorageBackend = {
      async getItem(key) {
        return map.has(key) ? map.get(key)! : null;
      },
      async setItem(key, value) {
        if (key === "outbox" && failNextOutboxTrim) {
          failNextOutboxTrim = false;
          const err = new Error("Injected outbox write quota failure") as Error & {
            code: string;
          };
          err.code = "ERR_NSH_QUOTA_EXCEEDED";
          throw err;
        }
        if (
          quotaCapBytes !== undefined &&
          totalBytesWith(key, value) > quotaCapBytes
        ) {
          const err = new Error("Quota ceiling hit") as Error & { code: string };
          err.code = "ERR_NSH_QUOTA_EXCEEDED";
          throw err;
        }
        map.set(key, value);
      },
      async removeItem(key) {
        map.delete(key);
      },
      async keys() {
        return Array.from(map.keys());
      },
      async clear() {
        map.clear();
      },
    };

    const storage = createKoeStorage({ backend: cappedBackend });
    await storage.putSnapshots([oldSnapA, oldSnapB]);
    await storage.writeMeta({
      schema_version: 1,
      device_id: "dev_01J00000000000000000000014",
      sync_cursor: 0,
      last_server_seq: 0,
      last_synced_at: null,
    });

    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000014",
      now: () => 1_700_000_005_000,
    });
    const ev = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: entityA,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [ev.event_id],
            // Intentionally return [B, A] in reverse bucket order!
            snapshots: [newSnapB, newSnapA],
            cursor: 5,
            server_seq: 5,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    await client.enqueueEvent(ev);

    // Freeze quota cap at EXACT post-snapshot-write usage (A shrunk + B grew + existing meta/outbox).
    // If rollback attempted to restore A before shrinking B back, it would exceed quotaCapBytes!
    const preSyncBytes = totalBytesWith();
    const netGrowthBytes =
      utf8ByteLength(newRawA) +
      utf8ByteLength(newRawB) -
      (utf8ByteLength(oldRawA) + utf8ByteLength(oldRawB));
    quotaCapBytes = preSyncBytes + netGrowthBytes;
    failNextOutboxTrim = true;

    const run = await client.syncNow();
    expect(run.ok).toBe(false);
    expect(run.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");
    expect(run.appliedSnapshots).toBe(0);
    expect(run.acceptedCount).toBe(0);

    // Both A and B MUST be completely restored to last_seq=1, with outbox intact and cursor=0.
    const verified = await storage.withOutboxLock(async () => ({
      a: await storage.getSnapshot(entityA),
      b: await storage.getSnapshot(entityB),
      outbox: await storage.readOutbox(),
      meta: await storage.readMeta(),
    }));
    expect(verified.a?.last_seq).toBe(1);
    expect(verified.b?.last_seq).toBe(1);
    expect(map.get(bucketAKey)).toBe(oldRawA);
    expect(map.get(bucketBKey)).toBe(oldRawB);
    expect(verified.outbox).toHaveLength(1);
    expect(verified.meta.sync_cursor).toBe(0);
  }

  // Part B: If rollback itself encounters a backend error, SyncClient MUST propagate it loudly (never silently report appliedSnapshots=0).
  {
    const base = createMemoryBackend();
    let failOutboxOnce = false;
    let failRollbackBucketA = false;

    const brokenRollbackBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === "outbox" && failOutboxOnce) {
          failOutboxOnce = false;
          failRollbackBucketA = true;
          const err = new Error("outbox write failed") as Error & { code: string };
          err.code = "ERR_NSH_QUOTA_EXCEEDED";
          throw err;
        }
        if (key === bucketAKey && failRollbackBucketA) {
          failRollbackBucketA = false;
          throw new Error("disk error during rollback");
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: brokenRollbackBackend });
    await storage.putSnapshots([oldSnapA, oldSnapB]);
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000015",
      now: () => 1_700_000_005_000,
    });
    const ev = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: entityA,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [ev.event_id],
            snapshots: [newSnapB, newSnapA],
            cursor: 5,
            server_seq: 5,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    await client.enqueueEvent(ev);
    failOutboxOnce = true;

    let propagatedErr: unknown;
    try {
      await client.syncNow();
    } catch (err) {
      propagatedErr = err;
    }
    expect(propagatedErr instanceof Error).toBe(true);
    expect((propagatedErr as Error).message).toContain("Failed to roll back snapshot bucket");
  }
});

test("Regression Fix R3: configure() while putSnapshots() is in flight rolls back buckets and leaves outbox intact; writeOutbox() defines atomic commit boundary", async () => {
  const candidates = ["ja:a", "ja:i", "ja:u", "ja:e", "ja:o"];
  const byBucket = new Map<string, string>();
  for (const id of candidates) {
    const key = cardBucketKey(id);
    if (!byBucket.has(key)) {
      byBucket.set(key, id);
    }
  }
  const sorted = Array.from(byBucket.entries()).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const [firstBucketKey, firstEntity] = sorted[0];
  const [secondBucketKey, secondEntity] = sorted[1];

  // Part A: configure({ token: "" }) arrives after 1st bucket wrote, before putSnapshots() returns.
  // Both buckets MUST be rolled back, outbox MUST remain intact, cursor MUST stay 0.
  {
    const base = createMemoryBackend();
    let secondBucketStarted!: () => void;
    const secondBucketStartedPromise = new Promise<void>((resolve) => {
      secondBucketStarted = resolve;
    });
    let releaseSecondBucket!: () => void;
    let interceptSecondOnce = true;

    const hookedBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === secondBucketKey && interceptSecondOnce) {
          interceptSecondOnce = false;
          secondBucketStarted();
          await new Promise<void>((resolve) => {
            releaseSecondBucket = resolve;
          });
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: hookedBackend });
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000016",
      now: () => 1_700_000_000_000,
    });
    const ev1 = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: firstEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });
    const ev2 = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: secondEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [ev1.event_id, ev2.event_id],
            snapshots: [
              makeJaSnapshot(firstEntity, 10, 2),
              makeJaSnapshot(secondEntity, 11, 2),
            ],
            cursor: 11,
            server_seq: 11,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "active-token",
    });

    await client.enqueueEvents([ev1, ev2]);
    const syncPromise = client.syncNow();

    // Wait until 1st bucket has been written and 2nd bucket is in flight inside putSnapshots().
    await secondBucketStartedPromise;
    expect(await base.getItem(firstBucketKey)).not.toBeNull();

    // Supersede config BEFORE putSnapshots() returns.
    client.configure({ token: "" });
    releaseSecondBucket();

    const run = await syncPromise;
    expect(run.ok).toBe(false);
    expect(run.errorCode).toBe("CONFIG_CHANGED");
    expect(run.appliedSnapshots).toBe(0);
    expect(run.acceptedCount).toBe(0);
    expect(run.pendingCount).toBe(2);

    // Both snapshots rolled back, outbox completely untouched, cursor still 0.
    expect(await base.getItem(firstBucketKey)).toBeNull();
    expect(await base.getItem(secondBucketKey)).toBeNull();
    expect(await storage.getAllSnapshots()).toHaveLength(0);
    expect((await storage.readOutbox()).map((e) => e.event_id)).toEqual([
      ev1.event_id,
      ev2.event_id,
    ]);
    expect((await storage.readMeta()).sync_cursor).toBe(0);
    expect(client.getState().configured).toBe(false);
    expect(client.getState().pendingCount).toBe(2);
  }

  // Part B: configure({ token: "" }) arrives DURING writeOutbox() (the atomic commit point).
  // Both snapshots and outbox trim stay committed together, and reconciled state matches persistence.
  {
    const base = createMemoryBackend();
    let outboxWriteStarted!: () => void;
    const outboxWriteStartedPromise = new Promise<void>((resolve) => {
      outboxWriteStarted = resolve;
    });
    let releaseOutboxWrite!: () => void;
    let interceptOutboxTrim = false;

    const hookedBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === "outbox" && interceptOutboxTrim) {
          interceptOutboxTrim = false;
          outboxWriteStarted();
          await new Promise<void>((resolve) => {
            releaseOutboxWrite = resolve;
          });
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: hookedBackend });
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000017",
      now: () => 1_700_000_000_000,
    });
    const ev = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: firstEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [ev.event_id],
            snapshots: [makeJaSnapshot(firstEntity, 10, 2)],
            cursor: 10,
            server_seq: 10,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "active-token",
    });

    await client.enqueueEvent(ev);
    interceptOutboxTrim = true;
    const syncPromise = client.syncNow();

    await outboxWriteStartedPromise;
    client.configure({ token: "" });
    releaseOutboxWrite();

    const run = await syncPromise;
    expect(run.ok).toBe(false);
    expect(run.errorCode).toBe("CONFIG_CHANGED");
    expect(run.appliedSnapshots).toBe(1);
    expect(run.acceptedCount).toBe(1);
    expect(run.pendingCount).toBe(0);

    // Persisted snapshots and trimmed outbox are mutually consistent, matching reconciled state.
    expect((await storage.getSnapshot(firstEntity))?.last_seq).toBe(10);
    expect(await storage.readOutbox()).toHaveLength(0);
    expect(client.getState().configured).toBe(false);
    expect(client.getState().status).toBe("idle");
    expect(client.getState().pendingCount).toBe(0);
  }
});

test("Regression PR-C1 F1: non-quota storage I/O errors during writeOutbox/putSnapshots/writeMeta roll back snapshots, transition to error state, and recover cleanly", async () => {
  const candidates = ["ja:a", "ja:i", "ja:u", "ja:e", "ja:o"];
  const byBucket = new Map<string, string>();
  for (const id of candidates) {
    const key = cardBucketKey(id);
    if (!byBucket.has(key)) {
      byBucket.set(key, id);
    }
  }
  const sorted = Array.from(byBucket.entries()).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const [firstBucketKey, firstEntity] = sorted[0];
  const [secondBucketKey, secondEntity] = sorted[1];

  // Part A: writeOutbox() throws a plain non-quota I/O error -> rolls back both snapshot buckets,
  // sets status="error" (never stuck in "syncing"), returns structured { ok: false, status: "error" },
  // and succeeds cleanly after storage recovers.
  {
    const base = createMemoryBackend();
    let failOutboxTrimOnce = false;

    const flakyBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === "outbox" && failOutboxTrimOnce) {
          failOutboxTrimOnce = false;
          const err = new Error("EIO: transient disk write failure") as Error & {
            code: string;
          };
          err.code = "EIO";
          throw err;
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000018",
      now: () => 1_700_000_000_000,
    });
    const ev1 = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: firstEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });
    const ev2 = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: secondEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [ev1.event_id, ev2.event_id],
            snapshots: [
              makeJaSnapshot(firstEntity, 10, 2),
              makeJaSnapshot(secondEntity, 11, 2),
            ],
            cursor: 11,
            server_seq: 11,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    await client.enqueueEvents([ev1, ev2]);
    failOutboxTrimOnce = true;

    const failedRun = await client.syncNow();
    expect(failedRun.ok).toBe(false);
    expect(failedRun.status).toBe("error");
    expect(failedRun.errorCode).toBe("EIO");
    expect(failedRun.reason).toContain("EIO: transient disk write failure");
    expect(failedRun.appliedSnapshots).toBe(0);
    expect(failedRun.acceptedCount).toBe(0);
    expect(failedRun.pendingCount).toBe(2);
    expect(failedRun.cursor).toBe(0);

    // Client MUST transition to "error" (never stay stuck in "syncing").
    expect(client.getState().status).toBe("error");
    expect(client.getState().lastErrorCode).toBe("EIO");
    expect(client.getState().lastError).toContain("EIO: transient disk write failure");
    expect(client.getState().pendingCount).toBe(2);

    // Both written snapshot buckets MUST be rolled back and outbox preserved intact.
    expect(await base.getItem(firstBucketKey)).toBeNull();
    expect(await base.getItem(secondBucketKey)).toBeNull();
    expect(await storage.getAllSnapshots()).toHaveLength(0);
    expect((await storage.readOutbox()).map((e) => e.event_id)).toEqual([
      ev1.event_id,
      ev2.event_id,
    ]);
    expect((await storage.readMeta()).sync_cursor).toBe(0);

    // Once storage recovers, retrying syncNow() succeeds completely.
    const recoveredRun = await client.syncNow();
    expect(recoveredRun.ok).toBe(true);
    expect(recoveredRun.status).toBe("synced");
    expect(recoveredRun.acceptedCount).toBe(2);
    expect(recoveredRun.appliedSnapshots).toBe(2);
    expect(recoveredRun.pendingCount).toBe(0);
    expect(recoveredRun.cursor).toBe(11);
    expect(client.getState().status).toBe("synced");
    expect(client.getState().lastError).toBeNull();
    expect(client.getState().lastErrorCode).toBeNull();
    expect((await storage.getSnapshot(firstEntity))?.last_seq).toBe(10);
    expect((await storage.getSnapshot(secondEntity))?.last_seq).toBe(11);
    expect(await storage.readOutbox()).toHaveLength(0);
  }

  // Part B: putSnapshots() 2nd bucket throws a plain I/O error -> 1st bucket rolled back, status="error", then recovers.
  {
    const base = createMemoryBackend();
    let failSecondBucketOnce = true;

    const flakyBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === secondBucketKey && failSecondBucketOnce) {
          failSecondBucketOnce = false;
          throw new Error("Simulated snapshot bucket I/O error");
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000019",
      now: () => 1_700_000_000_000,
    });
    const ev = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: firstEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [ev.event_id],
            snapshots: [
              makeJaSnapshot(firstEntity, 10, 2),
              makeJaSnapshot(secondEntity, 11, 2),
            ],
            cursor: 11,
            server_seq: 11,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    await client.enqueueEvent(ev);
    const failedRun = await client.syncNow();
    expect(failedRun.ok).toBe(false);
    expect(failedRun.status).toBe("error");
    expect(failedRun.errorCode).toBe("STORAGE_IO_ERROR");
    expect(client.getState().status).toBe("error");
    expect(await base.getItem(firstBucketKey)).toBeNull();
    expect(await storage.readOutbox()).toHaveLength(1);

    const recovered = await client.syncNow();
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe("synced");
    expect(client.getState().status).toBe("synced");
  }

  // Part C: writeMeta() throws a plain I/O error -> status="error" (not stuck in "syncing"), then recovers.
  {
    const base = createMemoryBackend();
    let metaWriteCount = 0;

    const flakyBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === "meta") {
          metaWriteCount += 1;
          // Write #1 is getOrCreateDeviceId; fail write #2 (sync cursor advance).
          if (metaWriteCount === 2) {
            throw new Error("Simulated meta write I/O error");
          }
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const makeEvent = createReviewEventFactory({
      deviceId: "dev_01J00000000000000000000020",
      now: () => 1_700_000_000_000,
    });
    const ev = makeEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: firstEntity,
      kind: "ja_kana_quiz",
      payload: { correct: true },
    });

    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as SyncRequest;
          return Response.json({
            accepted_event_ids: req.events.map((e) => e.event_id),
            snapshots: [makeJaSnapshot(firstEntity, 10, 2)],
            cursor: 10,
            server_seq: 10,
          } satisfies SyncResponse);
        },
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    await client.enqueueEvent(ev);
    const failedRun = await client.syncNow();
    expect(failedRun.ok).toBe(false);
    expect(failedRun.status).toBe("error");
    expect(failedRun.errorCode).toBe("STORAGE_IO_ERROR");
    expect(client.getState().status).toBe("error");
    expect(client.getState().lastError).toContain("Simulated meta write I/O error");

    const recovered = await client.syncNow();
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe("synced");
    expect(recovered.cursor).toBe(10);
    expect(client.getState().status).toBe("synced");
  }
});

test("Regression Fix R1 (Round 1): init storage I/O failures (readOutbox/readMeta/initial device_id writeMeta) return error state and config-change reconcile EIO still returns CONFIG_CHANGED", async () => {
  // Part A: Initial readOutbox() throws EIO -> syncNow() returns structured status="error" (never rejects or stays "idle").
  {
    const base = createMemoryBackend();
    let failReadOutboxOnce = true;
    const flakyBackend: StorageBackend = {
      async getItem(key) {
        if (key === "outbox" && failReadOutboxOnce) {
          failReadOutboxOnce = false;
          const err = new Error("EIO on initial readOutbox") as Error & { code: string };
          err.code = "EIO";
          throw err;
        }
        return base.getItem(key);
      },
      setItem: (k, v) => base.setItem(k, v),
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [],
            snapshots: [],
            cursor: 0,
            server_seq: 0,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    const failed = await client.syncNow();
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe("error");
    expect(failed.errorCode).toBe("EIO");
    expect(client.getState().status).toBe("error");
    expect(client.getState().lastErrorCode).toBe("EIO");

    const recovered = await client.syncNow();
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe("synced");
  }

  // Part B: Initial readMeta() throws EIO -> syncNow() returns structured status="error".
  {
    const base = createMemoryBackend();
    let failReadMetaOnce = true;
    const flakyBackend: StorageBackend = {
      async getItem(key) {
        if (key === "meta" && failReadMetaOnce) {
          failReadMetaOnce = false;
          const err = new Error("EIO on initial readMeta") as Error & { code: string };
          err.code = "EIO";
          throw err;
        }
        return base.getItem(key);
      },
      setItem: (k, v) => base.setItem(k, v),
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [],
            snapshots: [],
            cursor: 0,
            server_seq: 0,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    const failed = await client.syncNow();
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe("error");
    expect(failed.errorCode).toBe("EIO");
    expect(client.getState().status).toBe("error");
    expect(client.getState().lastError).toContain("EIO on initial readMeta");

    const recovered = await client.syncNow();
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe("synced");
  }

  // Part C: Initial getOrCreateDeviceId() writeMeta() throws EIO -> syncNow() returns structured status="error".
  {
    const base = createMemoryBackend();
    let failDeviceMetaWriteOnce = true;
    const flakyBackend: StorageBackend = {
      getItem: (k) => base.getItem(k),
      async setItem(key, value) {
        if (key === "meta" && failDeviceMetaWriteOnce) {
          failDeviceMetaWriteOnce = false;
          const err = new Error("EIO on initial device_id writeMeta") as Error & {
            code: string;
          };
          err.code = "EIO";
          throw err;
        }
        return base.setItem(key, value);
      },
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async () =>
          Response.json({
            accepted_event_ids: [],
            snapshots: [],
            cursor: 0,
            server_seq: 0,
          } satisfies SyncResponse),
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "tok",
    });

    const failed = await client.syncNow();
    expect(failed.ok).toBe(false);
    expect(failed.status).toBe("error");
    expect(failed.errorCode).toBe("EIO");
    expect(client.getState().status).toBe("error");
    expect(client.getState().lastError).toContain("EIO on initial device_id writeMeta");

    const recovered = await client.syncNow();
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe("synced");
  }

  // Part D: Config changes mid-sync AND subsequent reconcile reads persistently throw EIO ->
  // syncNow() MUST NOT reject; it preserves the new config state and returns CONFIG_CHANGED.
  {
    const base = createMemoryBackend();
    let failAllStorageReads = false;
    let fetchEntered!: () => void;
    const fetchEnteredPromise = new Promise<void>((resolve) => {
      fetchEntered = resolve;
    });
    let releaseFetch!: () => void;

    const flakyBackend: StorageBackend = {
      async getItem(key) {
        if (failAllStorageReads) {
          const err = new Error("Persistent EIO during reconcile") as Error & {
            code: string;
          };
          err.code = "EIO";
          throw err;
        }
        return base.getItem(key);
      },
      setItem: (k, v) => base.setItem(k, v),
      removeItem: (k) => base.removeItem(k),
      keys: () => base.keys(),
      clear: () => base.clear(),
    };

    const storage = createKoeStorage({ backend: flakyBackend });
    const client = createSyncClient({
      storage,
      networkClient: createNetworkClient({
        isOnline: () => true,
        fetchFn: async (_url, init) => {
          fetchEntered();
          await new Promise<void>((resolve) => {
            releaseFetch = resolve;
            init?.signal?.addEventListener("abort", () => resolve());
          });
          throw new Error("aborted");
        },
      }),
      apiBaseUrl: "https://koe-api.eruoo.dev",
      token: "old-token",
    });

    const syncPromise = client.syncNow();
    await fetchEnteredPromise;

    // Storage starts failing persistently, then user clears/changes sync config mid-flight.
    failAllStorageReads = true;
    client.configure({ token: "" });
    expect(client.getState().configured).toBe(false);
    expect(client.getState().status).toBe("idle");

    releaseFetch();
    const run = await syncPromise;

    expect(run.ok).toBe(false);
    expect(run.errorCode).toBe("CONFIG_CHANGED");
    expect(run.reason).toBe("config_changed");
    // Newer config state MUST be preserved (not overwritten to "error" or "syncing").
    expect(client.getState().configured).toBe(false);
    expect(client.getState().status).toBe("idle");
    expect(client.getState().lastError).toBeNull();
  }
});
