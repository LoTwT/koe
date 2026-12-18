import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Rating,
  type Card,
  type Grade,
} from "ts-fsrs";
import {
  assertValidEventTimestamp,
  assertValidLastSeq,
  normalizeReviewEvents,
  type EnFsrsCardState,
  type EnFsrsStateCode,
  type EnReviewRating,
  type EnVocabEvent,
  type EnVocabSnapshot,
  type EnVocabState,
} from "./sync-types.ts";

/**
 * Deterministic FSRS parameters shared across QuickJS, Node, and Cloudflare Worker.
 * `enable_fuzz: false` guarantees bit-identical scheduling across all runtimes.
 */
export const KOE_FSRS_PARAMETERS = generatorParameters({
  enable_fuzz: false,
});

const scheduler = fsrs(KOE_FSRS_PARAMETERS);

const RATING_TO_GRADE: Readonly<Record<EnReviewRating, Grade>> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
};

export function toFsrsGrade(rating: EnReviewRating): Grade {
  return RATING_TO_GRADE[rating];
}

export function serializeFsrsCard(card: Card): EnFsrsCardState {
  return {
    due: card.due.toISOString(),
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsed_days,
    scheduled_days: card.scheduled_days,
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state as EnFsrsStateCode,
    last_review: card.last_review ? card.last_review.toISOString() : null,
  };
}

export function deserializeFsrsCard(state: EnFsrsCardState): Card {
  return {
    due: new Date(state.due),
    stability: state.stability,
    difficulty: state.difficulty,
    elapsed_days: state.elapsed_days,
    scheduled_days: state.scheduled_days,
    learning_steps: state.learning_steps,
    reps: state.reps,
    lapses: state.lapses,
    state: state.state,
    ...(state.last_review !== null
      ? { last_review: new Date(state.last_review) }
      : {}),
  };
}

export interface CreateEnVocabInput {
  readonly word: string;
  readonly collected_at: number;
  readonly lemma?: string | null;
  readonly clip_id?: string | null;
  readonly gloss?: string | null;
  readonly context?: string | null;
}

export function createInitialEnVocabState(
  input: CreateEnVocabInput,
): EnVocabState {
  assertValidEventTimestamp(input.collected_at, "collected_at");
  const emptyCard = createEmptyCard(new Date(input.collected_at));
  return {
    word: input.word,
    lemma: input.lemma ?? null,
    clip_id: input.clip_id ?? null,
    gloss: input.gloss ?? null,
    context: input.context ?? null,
    collected_at: input.collected_at,
    archived: false,
    card: serializeFsrsCard(emptyCard),
    last_rating: null,
    last_reviewed_at: null,
  };
}

export function reviewEnVocabState(
  current: EnVocabState,
  rating: EnReviewRating,
  reviewedAtMs: number,
): EnVocabState {
  assertValidEventTimestamp(reviewedAtMs, "reviewedAtMs");
  const card = deserializeFsrsCard(current.card);
  const record = scheduler.next(card, new Date(reviewedAtMs), toFsrsGrade(rating));
  return {
    ...current,
    card: serializeFsrsCard(record.card),
    last_rating: rating,
    last_reviewed_at: reviewedAtMs,
  };
}

export function applyEnVocabEvent(
  current: EnVocabState | null,
  event: EnVocabEvent,
): EnVocabState {
  assertValidEventTimestamp(event.occurred_at, "event.occurred_at");
  if (event.kind === "en_vocab_collect") {
    if (current === null) {
      return createInitialEnVocabState({
        word: event.payload.word,
        collected_at: event.occurred_at,
        lemma: event.payload.lemma,
        clip_id: event.payload.clip_id,
        gloss: event.payload.gloss,
        context: event.payload.context,
      });
    }

    // Re-collecting an existing word preserves FSRS card progress and un-archives it.
    return {
      ...current,
      word: event.payload.word,
      lemma: event.payload.lemma ?? current.lemma,
      clip_id: event.payload.clip_id ?? current.clip_id,
      gloss: event.payload.gloss ?? current.gloss,
      context: event.payload.context ?? current.context,
      archived: false,
    };
  }

  if (event.kind === "en_vocab_review") {
    const base =
      current ??
      createInitialEnVocabState({
        word: event.entity_id,
        collected_at: event.occurred_at,
      });
    return reviewEnVocabState(base, event.payload.rating, event.occurred_at);
  }

  // event.kind === "en_vocab_archive"
  const base =
    current ??
    createInitialEnVocabState({
      word: event.entity_id,
      collected_at: event.occurred_at,
    });
  return {
    ...base,
    archived: event.payload.archived,
  };
}

export function replayEnVocabEvents(
  entityId: string,
  events: readonly EnVocabEvent[],
  lastSeq: number = 0,
): EnVocabSnapshot {
  const validLastSeq = assertValidLastSeq(lastSeq, "lastSeq");
  if (events.length === 0) {
    throw new Error(
      `replayEnVocabEvents requires at least one event for entity "${entityId}"`,
    );
  }

  for (const event of events) {
    if (event.channel !== "en" || event.entity_type !== "en_vocab") {
      throw new Error(
        `replayEnVocabEvents received incompatible event ${event.event_id} (${event.channel}/${event.entity_type})`,
      );
    }
    if (event.entity_id !== entityId) {
      throw new Error(
        `replayEnVocabEvents expected entity_id "${entityId}", got "${event.entity_id}"`,
      );
    }
  }

  const ordered = normalizeReviewEvents(events);
  let state: EnVocabState | null = null;
  let updatedAt = 0;

  for (const event of ordered) {
    state = applyEnVocabEvent(state, event);
    if (event.occurred_at > updatedAt) {
      updatedAt = event.occurred_at;
    }
  }

  // `ordered` is guaranteed non-empty because `events.length > 0`.
  return {
    channel: "en",
    entity_type: "en_vocab",
    entity_id: entityId,
    last_seq: validLastSeq,
    updated_at: updatedAt,
    state: state!,
  };
}
