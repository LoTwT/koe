import { replayEnVocabEvents } from "./en-fsrs.ts";
import { replayJaKanaEvents } from "./ja-leitner.ts";
import {
  normalizeReviewEvents,
  type EnVocabEvent,
  type EntitySnapshot,
  type JaKanaEvent,
  type ReviewEvent,
} from "./sync-types.ts";

export interface ReplayEntityOptions {
  readonly lastSeq?: number;
}

/**
 * Deterministically replays all events belonging to a single entity in
 * `(occurred_at ASC, event_id ASC)` order and returns its latest `EntitySnapshot`.
 */
export function replayEntityEvents(
  events: readonly ReviewEvent[],
  options: ReplayEntityOptions = {},
): EntitySnapshot {
  if (events.length === 0) {
    throw new Error("replayEntityEvents requires at least one event");
  }

  const ordered = normalizeReviewEvents(events);
  const first = ordered[0];
  const { channel, entity_type, entity_id } = first;

  for (let i = 1; i < ordered.length; i += 1) {
    const event = ordered[i];
    if (
      event.channel !== channel ||
      event.entity_type !== entity_type ||
      event.entity_id !== entity_id
    ) {
      throw new Error(
        `replayEntityEvents expects events for a single entity (${channel}/${entity_type}/${entity_id}), got ${event.channel}/${event.entity_type}/${event.entity_id}`,
      );
    }
  }

  const lastSeq = options.lastSeq ?? 0;

  if (channel === "ja" && entity_type === "ja_kana") {
    return replayJaKanaEvents(entity_id, ordered as JaKanaEvent[], lastSeq);
  }
  if (channel === "en" && entity_type === "en_vocab") {
    return replayEnVocabEvents(entity_id, ordered as EnVocabEvent[], lastSeq);
  }

  throw new Error(
    `Unsupported entity replay target: ${String(channel)}/${String(entity_type)}`,
  );
}

function getLastSeqForEntity(
  lastSeqByEntity:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>
    | undefined,
  entityId: string,
): number {
  if (!lastSeqByEntity) {
    return 0;
  }
  if (lastSeqByEntity instanceof Map) {
    return lastSeqByEntity.get(entityId) ?? 0;
  }
  return (lastSeqByEntity as Readonly<Record<string, number>>)[entityId] ?? 0;
}

/**
 * Groups mixed-entity events by `entity_id`, replays each entity deterministically,
 * and returns snapshots sorted by `entity_id` (code-unit ascending).
 */
export function replayEventsByEntity(
  events: readonly ReviewEvent[],
  lastSeqByEntity?:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>,
): EntitySnapshot[] {
  const groups = new Map<string, ReviewEvent[]>();
  for (const event of events) {
    const existing = groups.get(event.entity_id);
    if (existing) {
      existing.push(event);
    } else {
      groups.set(event.entity_id, [event]);
    }
  }

  const entityIds = Array.from(groups.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  return entityIds.map((entityId) =>
    replayEntityEvents(groups.get(entityId)!, {
      lastSeq: getLastSeqForEntity(lastSeqByEntity, entityId),
    }),
  );
}
