import { isValidUlid } from "./ulid.ts";

export const SYNC_SCHEMA_VERSION = 1 as const;
export const MAX_SYNC_BATCH_SIZE = 50 as const;

/**
 * Upper bound for event timestamps (`9000-01-01T00:00:00.000Z`).
 * Strictly within 48-bit ULID time (`ULID_MAX_TIME`) and leaves >999 years of
 * headroom for FSRS `maximum_interval` (36,500 days = 100 years) while staying
 * within standard 4-digit-year ISO 8601 and JS `Date` bounds.
 */
export const MAX_EVENT_TIMESTAMP_MS = Date.UTC(9000, 0, 1, 0, 0, 0, 0);

export type Channel = "ja" | "en";
export type EntityType = "ja_kana" | "en_vocab";

export type JaKanaStatus = "new" | "learning" | "lit";
export type EnReviewRating = "again" | "hard" | "good" | "easy";
export type EnFsrsStateCode = 0 | 1 | 2 | 3;

export interface JaKanaListenPayload {
  readonly source?: "chart" | "drill";
}

export interface JaKanaQuizPayload {
  readonly correct: boolean;
  readonly hint_used?: boolean;
}

export interface EnVocabCollectPayload {
  readonly word: string;
  readonly lemma?: string;
  readonly clip_id?: string;
  readonly gloss?: string;
  readonly context?: string;
}

export interface EnVocabReviewPayload {
  readonly rating: EnReviewRating;
}

export interface EnVocabArchivePayload {
  readonly archived: boolean;
}

export interface BaseReviewEvent<
  TChannel extends Channel,
  TEntityType extends EntityType,
  TKind extends string,
  TPayload,
> {
  readonly event_id: string;
  readonly device_id: string;
  readonly schema_version: typeof SYNC_SCHEMA_VERSION;
  readonly channel: TChannel;
  readonly entity_type: TEntityType;
  readonly entity_id: string;
  readonly kind: TKind;
  readonly payload: TPayload;
  readonly occurred_at: number;
}

export type JaKanaListenEvent = BaseReviewEvent<
  "ja",
  "ja_kana",
  "ja_kana_listen",
  JaKanaListenPayload
>;

export type JaKanaQuizEvent = BaseReviewEvent<
  "ja",
  "ja_kana",
  "ja_kana_quiz",
  JaKanaQuizPayload
>;

export type JaKanaEvent = JaKanaListenEvent | JaKanaQuizEvent;

export type EnVocabCollectEvent = BaseReviewEvent<
  "en",
  "en_vocab",
  "en_vocab_collect",
  EnVocabCollectPayload
>;

export type EnVocabReviewEvent = BaseReviewEvent<
  "en",
  "en_vocab",
  "en_vocab_review",
  EnVocabReviewPayload
>;

export type EnVocabArchiveEvent = BaseReviewEvent<
  "en",
  "en_vocab",
  "en_vocab_archive",
  EnVocabArchivePayload
>;

export type EnVocabEvent =
  | EnVocabCollectEvent
  | EnVocabReviewEvent
  | EnVocabArchiveEvent;

export type ReviewEvent = JaKanaEvent | EnVocabEvent;

export interface JaKanaState {
  readonly status: JaKanaStatus;
  readonly box: number;
  readonly seen_count: number;
  readonly correct_count: number;
  readonly wrong_count: number;
  readonly streak: number;
  readonly last_reviewed_at: number | null;
  readonly next_due_at: number | null;
}

export interface EnFsrsCardState {
  readonly due: string;
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsed_days: number;
  readonly scheduled_days: number;
  readonly learning_steps: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: EnFsrsStateCode;
  readonly last_review: string | null;
}

export interface EnVocabState {
  readonly word: string;
  readonly lemma: string | null;
  readonly clip_id: string | null;
  readonly gloss: string | null;
  readonly context: string | null;
  readonly collected_at: number;
  readonly archived: boolean;
  readonly card: EnFsrsCardState;
  readonly last_rating: EnReviewRating | null;
  readonly last_reviewed_at: number | null;
}

export interface JaKanaSnapshot {
  readonly channel: "ja";
  readonly entity_type: "ja_kana";
  readonly entity_id: string;
  readonly last_seq: number;
  readonly updated_at: number;
  readonly state: JaKanaState;
}

export interface EnVocabSnapshot {
  readonly channel: "en";
  readonly entity_type: "en_vocab";
  readonly entity_id: string;
  readonly last_seq: number;
  readonly updated_at: number;
  readonly state: EnVocabState;
}

export type EntitySnapshot = JaKanaSnapshot | EnVocabSnapshot;

export interface SyncRequest {
  readonly device_id: string;
  readonly cursor: number;
  readonly events: readonly ReviewEvent[];
}

export interface SyncResponse {
  readonly accepted_event_ids: readonly string[];
  readonly snapshots: readonly EntitySnapshot[];
  readonly cursor: number;
  readonly server_seq: number;
}

export type SyncValidationErrorCode =
  | "INVALID_BODY"
  | "INVALID_DEVICE_ID"
  | "INVALID_CURSOR"
  | "INVALID_EVENTS"
  | "BATCH_TOO_LARGE"
  | "INVALID_EVENT"
  | "CONFLICTING_EVENT_ID";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: SyncValidationErrorCode;
      readonly message: string;
    };

const VALID_EN_RATINGS = new Set<string>(["again", "hard", "good", "easy"]);

/**
 * Formats an untrusted value for error messages without invoking `toString`/`valueOf`,
 * so objects like `{ toString: 1 }` or `Object.create(null)` never throw `TypeError`.
 */
function describeUnknownValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
      return `${value}`;
    case "bigint":
      return `${value}n`;
    case "symbol":
      return "[symbol]";
    case "function":
      return "[function]";
    case "object":
      return Array.isArray(value) ? "[array]" : "[object]";
    default:
      return "[unknown]";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

export function isValidEventTimestamp(value: unknown): value is number {
  return isNonNegativeSafeInt(value) && value <= MAX_EVENT_TIMESTAMP_MS;
}

export function assertValidEventTimestamp(
  value: number,
  label: string = "occurred_at",
): void {
  if (!isValidEventTimestamp(value)) {
    throw new RangeError(
      `${label} must be an integer between 0 and ${MAX_EVENT_TIMESTAMP_MS}, got ${describeUnknownValue(value)}`,
    );
  }
}

export function assertValidLastSeq(
  value: unknown,
  label: string = "last_seq",
): number {
  if (!isNonNegativeSafeInt(value)) {
    throw new RangeError(
      `${label} must be a non-negative safe integer, got ${describeUnknownValue(value)}`,
    );
  }
  return value;
}

function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!canonicalEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }

  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.hasOwn(recB, key) || !canonicalEqual(recA[key], recB[key])) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether two review events carry identical semantic content (independent of
 * property insertion order or explicit `undefined` optional fields).
 */
export function areReviewEventsEqual(a: ReviewEvent, b: ReviewEvent): boolean {
  return canonicalEqual(a, b);
}

/**
 * Deterministic total ordering for review events: `(occurred_at ASC, event_id ASC)`.
 * Uses code-unit comparison instead of locale-sensitive collation.
 */
export function compareReviewEvents(
  a: Pick<ReviewEvent, "occurred_at" | "event_id">,
  b: Pick<ReviewEvent, "occurred_at" | "event_id">,
): number {
  if (a.occurred_at !== b.occurred_at) {
    return a.occurred_at - b.occurred_at;
  }
  if (a.event_id < b.event_id) {
    return -1;
  }
  if (a.event_id > b.event_id) {
    return 1;
  }
  return 0;
}

/**
 * Returns a new array deduplicated by `event_id` and sorted by `(occurred_at ASC, event_id ASC)`.
 * Identical duplicates are collapsed idempotently; conflicting payloads sharing an `event_id`
 * throw an error regardless of input ordering.
 */
export function normalizeReviewEvents<
  T extends Pick<ReviewEvent, "occurred_at" | "event_id">,
>(events: readonly T[]): T[] {
  const seen = new Map<string, T>();
  const unique: T[] = [];
  for (const event of events) {
    const existing = seen.get(event.event_id);
    if (existing !== undefined) {
      if (!canonicalEqual(existing, event)) {
        throw new Error(
          `Conflicting duplicate event_id "${event.event_id}" with differing content`,
        );
      }
      continue;
    }
    seen.set(event.event_id, event);
    unique.push(event);
  }
  unique.sort(compareReviewEvents);
  return unique;
}

/**
 * Monotonic snapshot high-water mark guard (`excluded.last_seq > current.last_seq`).
 */
export function shouldApplySnapshot(
  currentLastSeq: number | null | undefined,
  incomingLastSeq: number,
): boolean {
  if (!isNonNegativeSafeInt(incomingLastSeq)) {
    return false;
  }
  if (currentLastSeq === null || currentLastSeq === undefined) {
    return true;
  }
  return incomingLastSeq > currentLastSeq;
}

/**
 * Monotonic cursor advancement. Gaps in `server_seq` are valid and expected;
 * callers must never assume `next === prev + 1`.
 */
export function advanceSyncCursor(
  currentCursor: number,
  incomingSeq: number,
): number {
  if (!isNonNegativeSafeInt(currentCursor) || !isNonNegativeSafeInt(incomingSeq)) {
    throw new RangeError(
      `Sync cursor values must be non-negative safe integers, got current=${describeUnknownValue(currentCursor)}, incoming=${describeUnknownValue(incomingSeq)}`,
    );
  }
  return incomingSeq > currentCursor ? incomingSeq : currentCursor;
}

export function validateReviewEvent(
  input: unknown,
): ValidationResult<ReviewEvent> {
  if (!isRecord(input)) {
    return { ok: false, code: "INVALID_EVENT", message: "Event must be an object" };
  }
  if (!isValidUlid(input.event_id)) {
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: "event_id must be a valid 26-char Crockford Base32 ULID",
    };
  }
  if (!isNonEmptyString(input.device_id)) {
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: "device_id must be a non-empty string",
    };
  }
  if (input.schema_version !== SYNC_SCHEMA_VERSION) {
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: `Unsupported schema_version: ${describeUnknownValue(input.schema_version)}`,
    };
  }
  if (!isNonEmptyString(input.entity_id)) {
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: "entity_id must be a non-empty string",
    };
  }
  if (!isValidEventTimestamp(input.occurred_at)) {
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: `occurred_at must be an integer between 0 and ${MAX_EVENT_TIMESTAMP_MS}`,
    };
  }
  if (!isRecord(input.payload)) {
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: "payload must be an object",
    };
  }

  const { channel, entity_type, kind, payload } = input;

  if (channel === "ja" && entity_type === "ja_kana") {
    if (kind === "ja_kana_listen") {
      if (
        payload.source !== undefined &&
        payload.source !== "chart" &&
        payload.source !== "drill"
      ) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "ja_kana_listen payload.source must be 'chart' or 'drill'",
        };
      }
      return { ok: true, value: input as unknown as JaKanaListenEvent };
    }
    if (kind === "ja_kana_quiz") {
      if (typeof payload.correct !== "boolean") {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "ja_kana_quiz payload.correct must be a boolean",
        };
      }
      if (
        payload.hint_used !== undefined &&
        typeof payload.hint_used !== "boolean"
      ) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "ja_kana_quiz payload.hint_used must be a boolean",
        };
      }
      return { ok: true, value: input as unknown as JaKanaQuizEvent };
    }
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: `Unsupported ja_kana event kind: ${describeUnknownValue(kind)}`,
    };
  }

  if (channel === "en" && entity_type === "en_vocab") {
    if (kind === "en_vocab_collect") {
      if (!isNonEmptyString(payload.word)) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "en_vocab_collect payload.word must be a non-empty string",
        };
      }
      if (
        !isOptionalString(payload.lemma) ||
        !isOptionalString(payload.clip_id) ||
        !isOptionalString(payload.gloss) ||
        !isOptionalString(payload.context)
      ) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "en_vocab_collect optional metadata fields must be strings",
        };
      }
      return { ok: true, value: input as unknown as EnVocabCollectEvent };
    }
    if (kind === "en_vocab_review") {
      if (typeof payload.rating !== "string" || !VALID_EN_RATINGS.has(payload.rating)) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "en_vocab_review payload.rating must be again|hard|good|easy",
        };
      }
      return { ok: true, value: input as unknown as EnVocabReviewEvent };
    }
    if (kind === "en_vocab_archive") {
      if (typeof payload.archived !== "boolean") {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: "en_vocab_archive payload.archived must be a boolean",
        };
      }
      return { ok: true, value: input as unknown as EnVocabArchiveEvent };
    }
    return {
      ok: false,
      code: "INVALID_EVENT",
      message: `Unsupported en_vocab event kind: ${describeUnknownValue(kind)}`,
    };
  }

  return {
    ok: false,
    code: "INVALID_EVENT",
    message: `Invalid channel/entity_type pair: ${describeUnknownValue(channel)}/${describeUnknownValue(entity_type)}`,
  };
}

export function validateSyncRequest(
  input: unknown,
): ValidationResult<SyncRequest> {
  if (!isRecord(input)) {
    return {
      ok: false,
      code: "INVALID_BODY",
      message: "SyncRequest must be an object",
    };
  }
  if (!isNonEmptyString(input.device_id)) {
    return {
      ok: false,
      code: "INVALID_DEVICE_ID",
      message: "SyncRequest.device_id must be a non-empty string",
    };
  }
  if (!isNonNegativeSafeInt(input.cursor)) {
    return {
      ok: false,
      code: "INVALID_CURSOR",
      message: "SyncRequest.cursor must be a non-negative integer",
    };
  }
  if (!Array.isArray(input.events)) {
    return {
      ok: false,
      code: "INVALID_EVENTS",
      message: "SyncRequest.events must be an array",
    };
  }
  if (input.events.length > MAX_SYNC_BATCH_SIZE) {
    return {
      ok: false,
      code: "BATCH_TOO_LARGE",
      message: `SyncRequest.events exceeds max batch size of ${MAX_SYNC_BATCH_SIZE} (got ${input.events.length})`,
    };
  }

  const validatedEvents: ReviewEvent[] = [];
  const seenById = new Map<string, ReviewEvent>();

  for (let i = 0; i < input.events.length; i += 1) {
    const result = validateReviewEvent(input.events[i]);
    if (!result.ok) {
      return {
        ok: false,
        code: "INVALID_EVENT",
        message: `events[${i}]: ${result.message}`,
      };
    }
    const existing = seenById.get(result.value.event_id);
    if (existing !== undefined && !areReviewEventsEqual(existing, result.value)) {
      return {
        ok: false,
        code: "CONFLICTING_EVENT_ID",
        message: `events[${i}]: conflicting duplicate event_id "${result.value.event_id}"`,
      };
    }
    seenById.set(result.value.event_id, result.value);
    validatedEvents.push(result.value);
  }

  return {
    ok: true,
    value: {
      device_id: input.device_id,
      cursor: input.cursor,
      events: validatedEvents,
    },
  };
}
