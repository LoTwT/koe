import {
  advanceSyncCursor,
  applyJaKanaEvent,
  createInitialJaKanaState,
  createMonotonicUlidFactory,
  decodeUlidTime,
  generateUlid,
  isValidUlid,
  MAX_SYNC_BATCH_SIZE,
  nextUlid,
  replayEntityEvents,
  replayEventsByEntity,
  shouldApplySnapshot,
  SYNC_SCHEMA_VERSION,
  validateSyncRequest,
  type EnVocabEvent,
  type JaKanaEvent,
  type ReviewEvent,
} from "./index.ts";

function fail(message: string): never {
  throw new Error(message);
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    fail(message);
  }
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (!Object.is(actual, expected)) {
    fail(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, label: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    fail(`${label}:\n  expected: ${expectedJson}\n  actual:   ${actualJson}`);
  }
}

function assertThrows(fn: () => void, expectedSubstring: string, label: string): void {
  try {
    fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert(
      msg.includes(expectedSubstring),
      `${label}: expected error containing "${expectedSubstring}", got "${msg}"`,
    );
    return;
  }
  fail(`${label}: expected function to throw "${expectedSubstring}"`);
}

function fixedBytes(fill: number): () => Uint8Array {
  return () => new Uint8Array(10).fill(fill);
}

const T0 = Date.UTC(2026, 11, 18, 8, 0, 0, 0);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function buildDeterministicFixtureEvents(): {
  jaEvents: JaKanaEvent[];
  enEvents: EnVocabEvent[];
  mixedShuffledWithDuplicates: ReviewEvent[];
} {
  const ulid = createMonotonicUlidFactory({
    randomBytes: () =>
      new Uint8Array([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x20]),
  });

  const jaEvents: JaKanaEvent[] = [
    {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:a",
      kind: "ja_kana_listen",
      payload: { source: "chart" },
      occurred_at: T0,
    },
    {
      event_id: ulid(T0 + 1000),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:a",
      kind: "ja_kana_quiz",
      payload: { correct: true, hint_used: true },
      occurred_at: T0 + 1000,
    },
    {
      event_id: ulid(T0 + 2000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:a",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 2000,
    },
    {
      event_id: ulid(T0 + 3000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:a",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 3000,
    },
  ];

  const enEvents: EnVocabEvent[] = [
    {
      event_id: ulid(T0),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_collect",
      payload: {
        word: "amortize",
        lemma: "amortize",
        clip_id: "clip-001",
        gloss: "分摊（开销/成本）",
        context: "We amortize the cost across batches.",
      },
      occurred_at: T0,
    },
    {
      event_id: ulid(T0 + HOUR_MS),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_review",
      payload: { rating: "good" },
      occurred_at: T0 + HOUR_MS,
    },
    {
      event_id: ulid(T0 + DAY_MS),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_review",
      payload: { rating: "good" },
      occurred_at: T0 + DAY_MS,
    },
    {
      event_id: ulid(T0 + 4 * DAY_MS),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_review",
      payload: { rating: "hard" },
      occurred_at: T0 + 4 * DAY_MS,
    },
    {
      event_id: ulid(T0 + 9 * DAY_MS),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_review",
      payload: { rating: "again" },
      occurred_at: T0 + 9 * DAY_MS,
    },
    {
      event_id: ulid(T0 + 9 * DAY_MS + 10 * 60_000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_review",
      payload: { rating: "easy" },
      occurred_at: T0 + 9 * DAY_MS + 10 * 60_000,
    },
    {
      event_id: ulid(T0 + 10 * DAY_MS),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:amortize",
      kind: "en_vocab_collect",
      payload: {
        word: "amortize",
        gloss: "平摊（更新释义）",
      },
      occurred_at: T0 + 10 * DAY_MS,
    },
  ];

  const mixedShuffledWithDuplicates: ReviewEvent[] = [
    enEvents[5],
    jaEvents[3],
    enEvents[1],
    jaEvents[0],
    enEvents[6],
    jaEvents[2],
    enEvents[0],
    enEvents[3],
    jaEvents[1],
    enEvents[4],
    enEvents[2],
    // Idempotent duplicate deliveries:
    enEvents[1],
    jaEvents[3],
  ];

  return { jaEvents, enEvents, mixedShuffledWithDuplicates };
}

/**
 * Locked golden snapshots computed from `buildDeterministicFixtureEvents()`
 * so both QuickJS (`nsh test`) and Node (`node --test`) assert bit-for-bit identical output.
 */
export const GOLDEN_REPLAY_SNAPSHOTS = [
  {
    channel: "en",
    entity_type: "en_vocab",
    entity_id: "en:vocab:amortize",
    last_seq: 19,
    updated_at: 1798444800000,
    state: {
      word: "amortize",
      lemma: "amortize",
      clip_id: "clip-001",
      gloss: "平摊（更新释义）",
      context: "We amortize the cost across batches.",
      collected_at: 1797580800000,
      archived: false,
      card: {
        due: "2026-12-30T08:10:00.000Z",
        stability: 2.7138484,
        difficulty: 7.66250103,
        elapsed_days: 0,
        scheduled_days: 3,
        learning_steps: 0,
        reps: 5,
        lapses: 1,
        state: 2,
        last_review: "2026-12-27T08:10:00.000Z",
      },
      last_rating: "easy",
      last_reviewed_at: 1798359000000,
    },
  },
  {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: "ja:kana:a",
    last_seq: 12,
    updated_at: 1797580803000,
    state: {
      status: "lit",
      box: 3,
      seen_count: 4,
      correct_count: 3,
      wrong_count: 0,
      streak: 3,
      last_reviewed_at: 1797580803000,
      next_due_at: 1797840003000,
    },
  },
] as const;

export function registerCoreTestCases(
  register: (name: string, fn: () => void) => void,
): void {
  register("ULID: Crockford Base32 encoding, timestamp decode, and runtime crypto", () => {
    const id = generateUlid(T0, fixedBytes(0x00));
    assertEqual(id.length, 26, "ULID length");
    assert(isValidUlid(id), "deterministic ULID must be valid");
    assertEqual(decodeUlidTime(id), T0, "decoded timestamp");

    const runtimeId = nextUlid();
    assert(isValidUlid(runtimeId), "crypto.getRandomValues ULID must be valid");
    assert(!isValidUlid("01ARZ3NDEKTSV4RRFFQ69G5FAI"), "invalid char I must fail");
    assert(!isValidUlid("80000000000000000000000000"), "overflow first char must fail");
  });

  register("ULID: strict same-ms monotonicity, clock-rollback stability, and overflow guard", () => {
    const factory = createMonotonicUlidFactory({
      randomBytes: fixedBytes(0x00),
    });
    const a = factory(T0);
    const b = factory(T0);
    const c = factory(T0 - 5000); // clock rollback keeps lastTime and increments random
    const d = factory(T0 + 1);

    assert(a < b, `expected ${a} < ${b}`);
    assert(b < c, `expected ${b} < ${c}`);
    assert(c < d, `expected ${c} < ${d}`);
    assertEqual(decodeUlidTime(c), T0, "rollback ULID keeps monotonic timestamp");
    assertEqual(decodeUlidTime(d), T0 + 1, "advanced ULID uses new timestamp");

    const overflowFactory = createMonotonicUlidFactory({
      randomBytes: fixedBytes(0xff),
    });
    overflowFactory(T0);
    assertThrows(
      () => overflowFactory(T0),
      "overflow",
      "80-bit same-ms overflow",
    );
  });

  register("Sync contract: batch size <= 50 validation, invalid event rejection, and gapped cursor/watermark", () => {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x11) });
    const makeEvents = (count: number): ReviewEvent[] =>
      Array.from({ length: count }, (_, idx) => ({
        event_id: ulid(T0 + idx),
        device_id: "mac-1",
        schema_version: SYNC_SCHEMA_VERSION,
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:kana:a",
        kind: "ja_kana_quiz",
        payload: { correct: true },
        occurred_at: T0 + idx,
      }));

    const okBatch = validateSyncRequest({
      device_id: "mac-1",
      cursor: 0,
      events: makeEvents(MAX_SYNC_BATCH_SIZE),
    });
    assertEqual(okBatch.ok, true, "50-event batch must pass");

    const oversized = validateSyncRequest({
      device_id: "mac-1",
      cursor: 0,
      events: makeEvents(MAX_SYNC_BATCH_SIZE + 1),
    });
    assertEqual(oversized.ok, false, "51-event batch must fail");
    if (!oversized.ok) {
      assertEqual(oversized.code, "BATCH_TOO_LARGE", "oversized error code");
    }

    const badEvent = validateSyncRequest({
      device_id: "mac-1",
      cursor: 0,
      events: [
        {
          ...makeEvents(1)[0],
          event_id: "not-a-ulid",
        },
      ],
    });
    assertEqual(badEvent.ok, false, "invalid ULID event must fail");
    if (!badEvent.ok) {
      assertEqual(badEvent.code, "INVALID_EVENT", "invalid event error code");
    }

    // Watermark guard (`excluded.last_seq > current.last_seq`)
    assertEqual(shouldApplySnapshot(null, 0), true, "initial snapshot applies");
    assertEqual(shouldApplySnapshot(10, 10), false, "equal seq must not overwrite");
    assertEqual(shouldApplySnapshot(10, 9), false, "older seq must not overwrite");
    assertEqual(shouldApplySnapshot(10, 15), true, "newer seq with gap applies");

    // Monotonic cursor allows gaps (e.g. 0 -> 5 -> 12) and ignores stale values
    const c1 = advanceSyncCursor(0, 5);
    const c2 = advanceSyncCursor(c1, 12);
    const c3 = advanceSyncCursor(c2, 8);
    assertEqual(c1, 5, "cursor jumps across gap");
    assertEqual(c2, 12, "cursor advances across gap");
    assertEqual(c3, 12, "cursor never moves backward");
  });

  register("JA Leitner: new -> learning -> lit transitions, soft step-back on wrong, and same-ms tie-break", () => {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x22) });
    let state = createInitialJaKanaState();
    assertEqual(state.status, "new", "initial status");
    assertEqual(state.box, 0, "initial box");

    // 1st correct -> learning (box 1)
    state = applyJaKanaEvent(state, {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:ka",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0,
    });
    assertEqual(state.status, "learning", "box 1 status");
    assertEqual(state.box, 1, "box 1");

    // Hinted correct keeps box 1 without regression
    state = applyJaKanaEvent(state, {
      event_id: ulid(T0 + 100),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:ka",
      kind: "ja_kana_quiz",
      payload: { correct: true, hint_used: true },
      occurred_at: T0 + 100,
    });
    assertEqual(state.box, 1, "hinted correct keeps box 1");

    // Two unhinted corrects -> box 2 -> box 3 (lit)
    state = applyJaKanaEvent(state, {
      event_id: ulid(T0 + 200),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:ka",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 200,
    });
    assertEqual(state.status, "learning", "box 2 still learning");
    state = applyJaKanaEvent(state, {
      event_id: ulid(T0 + 300),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:ka",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 300,
    });
    assertEqual(state.status, "lit", "box 3 becomes lit");
    assertEqual(state.box, 3, "box 3");

    // Wrong answer softens by 1 box (3 -> 2), never drops back to "new"
    state = applyJaKanaEvent(state, {
      event_id: ulid(T0 + 400),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:ka",
      kind: "ja_kana_quiz",
      payload: { correct: false },
      occurred_at: T0 + 400,
    });
    assertEqual(state.status, "learning", "wrong answer from box 3 returns to learning");
    assertEqual(state.box, 2, "soft step-back to box 2");
    assertEqual(state.streak, 0, "streak resets on wrong");

    // Same-millisecond tie-break: ordered strictly by event_id ASC regardless of input order
    const idEarly = ulid(T0 + 500);
    const idLate = ulid(T0 + 500);
    assert(idEarly < idLate, "tie-break test IDs must be ordered");
    const eEarly: JaKanaEvent = {
      event_id: idEarly,
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:sa",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 500,
    };
    const eLate: JaKanaEvent = {
      event_id: idLate,
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:kana:sa",
      kind: "ja_kana_quiz",
      payload: { correct: false },
      occurred_at: T0 + 500,
    };
    const forward = replayEntityEvents([eEarly, eLate]);
    const reversed = replayEntityEvents([eLate, eEarly]);
    assertDeepEqual(reversed, forward, "same-ms tie-break must be input-order independent");
    assertEqual(forward.channel, "ja", "replayed snapshot channel");
    if (forward.channel === "ja") {
      assertEqual(forward.state.streak, 0, "later event_id (wrong) wins last");
    }
  });

  register("Unified replay + ts-fsrs@5.3.1: shuffled/duplicate replay matches golden cross-runtime snapshots", () => {
    const { jaEvents, enEvents, mixedShuffledWithDuplicates } =
      buildDeterministicFixtureEvents();

    const canonicalEn = replayEntityEvents(enEvents, { lastSeq: 19 });
    const canonicalJa = replayEntityEvents(jaEvents, { lastSeq: 12 });
    const replayedBatch = replayEventsByEntity(mixedShuffledWithDuplicates, {
      "en:vocab:amortize": 19,
      "ja:kana:a": 12,
    });

    assertDeepEqual(
      replayedBatch,
      [canonicalEn, canonicalJa],
      "shuffled/duplicated batch replay must equal canonical per-entity replay",
    );
    assertDeepEqual(
      replayedBatch,
      GOLDEN_REPLAY_SNAPSHOTS,
      "cross-runtime golden snapshot parity (QuickJS == Node == Worker)",
    );
  });
}
