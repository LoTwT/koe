import { expect, test } from "nsh/test";
import { createInitialJaKanaState } from "../core/ja-leitner.ts";
import {
  MAX_SYNC_BATCH_SIZE,
  type JaKanaSnapshot,
  type SyncRequest,
  type SyncResponse,
} from "../core/sync-types.ts";
import {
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
