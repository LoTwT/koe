import {
  assertValidEventTimestamp,
  assertValidLastSeq,
  normalizeReviewEvents,
  type JaKanaEvent,
  type JaKanaSnapshot,
  type JaKanaState,
  type JaKanaStatus,
} from "./sync-types.ts";

export const JA_LEITNER_MIN_BOX = 0;
export const JA_LEITNER_LIT_BOX = 3;
export const JA_LEITNER_MAX_BOX = 5;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * Deterministic Leitner review intervals in milliseconds indexed by box (0..5).
 * Box 0: new (unseen)
 * Box 1..2: learning (10m, 1d)
 * Box 3..5: lit (3d, 7d, 21d)
 */
export const JA_LEITNER_INTERVALS_MS: readonly number[] = [
  0,
  10 * MINUTE_MS,
  1 * DAY_MS,
  3 * DAY_MS,
  7 * DAY_MS,
  21 * DAY_MS,
];

export function deriveJaKanaStatus(box: number): JaKanaStatus {
  if (box <= JA_LEITNER_MIN_BOX) {
    return "new";
  }
  if (box >= JA_LEITNER_LIT_BOX) {
    return "lit";
  }
  return "learning";
}

export function createInitialJaKanaState(): JaKanaState {
  return {
    status: "new",
    box: 0,
    seen_count: 0,
    correct_count: 0,
    wrong_count: 0,
    streak: 0,
    last_reviewed_at: null,
    next_due_at: null,
  };
}

export function applyJaKanaEvent(
  current: JaKanaState,
  event: JaKanaEvent,
): JaKanaState {
  assertValidEventTimestamp(event.occurred_at, "event.occurred_at");
  if (event.kind === "ja_kana_listen") {
    const nextBox = current.box === 0 ? 1 : current.box;
    const nextDue =
      current.box === 0 ? event.occurred_at : current.next_due_at;
    return {
      status: deriveJaKanaStatus(nextBox),
      box: nextBox,
      seen_count: current.seen_count + 1,
      correct_count: current.correct_count,
      wrong_count: current.wrong_count,
      streak: current.streak,
      last_reviewed_at: event.occurred_at,
      next_due_at: nextDue,
    };
  }

  // event.kind === "ja_kana_quiz"
  const { correct, hint_used } = event.payload;
  let nextBox = current.box;
  let nextCorrect = current.correct_count;
  let nextWrong = current.wrong_count;
  let nextStreak = current.streak;

  if (correct) {
    nextCorrect += 1;
    nextStreak += 1;
    if (hint_used) {
      // Gentle progress for silent/hinted completion: moves new -> learning, preserves box thereafter.
      nextBox = current.box === 0 ? 1 : current.box;
    } else {
      nextBox = Math.min(JA_LEITNER_MAX_BOX, current.box + 1);
    }
  } else {
    nextWrong += 1;
    nextStreak = 0;
    // Soft step-back: drops one box without wiping progress back to "new".
    nextBox = Math.max(1, current.box - 1);
  }

  return {
    status: deriveJaKanaStatus(nextBox),
    box: nextBox,
    seen_count: current.seen_count + 1,
    correct_count: nextCorrect,
    wrong_count: nextWrong,
    streak: nextStreak,
    last_reviewed_at: event.occurred_at,
    next_due_at: event.occurred_at + JA_LEITNER_INTERVALS_MS[nextBox],
  };
}

export function replayJaKanaEvents(
  entityId: string,
  events: readonly JaKanaEvent[],
  lastSeq: number = 0,
): JaKanaSnapshot {
  const validLastSeq = assertValidLastSeq(lastSeq, "lastSeq");
  for (const event of events) {
    if (event.channel !== "ja" || event.entity_type !== "ja_kana") {
      throw new Error(
        `replayJaKanaEvents received incompatible event ${event.event_id} (${event.channel}/${event.entity_type})`,
      );
    }
    if (event.entity_id !== entityId) {
      throw new Error(
        `replayJaKanaEvents expected entity_id "${entityId}", got "${event.entity_id}"`,
      );
    }
  }

  const ordered = normalizeReviewEvents(events);
  let state = createInitialJaKanaState();
  let updatedAt = 0;

  for (const event of ordered) {
    state = applyJaKanaEvent(state, event);
    if (event.occurred_at > updatedAt) {
      updatedAt = event.occurred_at;
    }
  }

  return {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityId,
    last_seq: validLastSeq,
    updated_at: updatedAt,
    state,
  };
}
