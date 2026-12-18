import {
  createMonotonicUlidFactory,
  type UlidFactoryOptions,
} from "../core/ulid.ts";
import {
  SYNC_SCHEMA_VERSION,
  type EnVocabArchivePayload,
  type EnVocabCollectPayload,
  type EnVocabReviewPayload,
  type JaKanaListenPayload,
  type JaKanaQuizPayload,
  type ReviewEvent,
} from "../core/sync-types.ts";
import type { KoeStorage, StorageQuotaError } from "./storage.ts";

export const DEVICE_ID_PREFIX = "dev_";

export type EventIdFactory = (nowMs?: number) => string;

export function createEventIdFactory(
  options: UlidFactoryOptions = {},
): EventIdFactory {
  return createMonotonicUlidFactory(options);
}

export interface DeviceIdResult {
  readonly deviceId: string;
  readonly persisted: boolean;
  readonly quotaError?: StorageQuotaError;
}

const inflightDeviceIdByStorage = new WeakMap<
  KoeStorage,
  Promise<DeviceIdResult>
>();

/**
 * Loads the persisted device ID from `meta`, or generates a ULID-backed ID
 * (`dev_<ULID>`) and persists it back to `meta` without overwriting existing fields.
 *
 * Concurrent callers sharing the same `KoeStorage` instance share one serialized
 * initialization promise so the first cold-start race never produces two IDs.
 */
export function getOrCreateDeviceId(
  storage: KoeStorage,
  options: UlidFactoryOptions = {},
): Promise<DeviceIdResult> {
  const existingPromise = inflightDeviceIdByStorage.get(storage);
  if (existingPromise !== undefined) {
    return existingPromise;
  }

  const initPromise = storage
    .withMetaLock(async (): Promise<DeviceIdResult> => {
      const meta = await storage.readMeta();
      if (
        typeof meta.device_id === "string" &&
        meta.device_id.trim().length > 0
      ) {
        return { deviceId: meta.device_id, persisted: true };
      }

      const nextId = createEventIdFactory(options);
      const deviceId = `${DEVICE_ID_PREFIX}${nextId()}`;
      const write = await storage.writeMeta({
        ...meta,
        device_id: deviceId,
      });

      if (!write.ok) {
        return {
          deviceId,
          persisted: false,
          quotaError: write.error,
        };
      }

      return { deviceId, persisted: true };
    })
    .finally(() => {
      if (inflightDeviceIdByStorage.get(storage) === initPromise) {
        inflightDeviceIdByStorage.delete(storage);
      }
    });

  inflightDeviceIdByStorage.set(storage, initPromise);
  return initPromise;
}

export type ReviewEventInput =
  | {
      readonly channel: "ja";
      readonly entity_type: "ja_kana";
      readonly entity_id: string;
      readonly kind: "ja_kana_listen";
      readonly payload: JaKanaListenPayload;
      readonly occurred_at?: number;
    }
  | {
      readonly channel: "ja";
      readonly entity_type: "ja_kana";
      readonly entity_id: string;
      readonly kind: "ja_kana_quiz";
      readonly payload: JaKanaQuizPayload;
      readonly occurred_at?: number;
    }
  | {
      readonly channel: "en";
      readonly entity_type: "en_vocab";
      readonly entity_id: string;
      readonly kind: "en_vocab_collect";
      readonly payload: EnVocabCollectPayload;
      readonly occurred_at?: number;
    }
  | {
      readonly channel: "en";
      readonly entity_type: "en_vocab";
      readonly entity_id: string;
      readonly kind: "en_vocab_review";
      readonly payload: EnVocabReviewPayload;
      readonly occurred_at?: number;
    }
  | {
      readonly channel: "en";
      readonly entity_type: "en_vocab";
      readonly entity_id: string;
      readonly kind: "en_vocab_archive";
      readonly payload: EnVocabArchivePayload;
      readonly occurred_at?: number;
    };

export interface ReviewEventFactoryOptions extends UlidFactoryOptions {
  readonly deviceId: string;
}

export function createReviewEventFactory(
  options: ReviewEventFactoryOptions,
): (input: ReviewEventInput) => ReviewEvent {
  const nowFn = options.now ?? (() => Date.now());
  const nextId = createEventIdFactory({
    now: nowFn,
    randomBytes: options.randomBytes,
  });

  return (input: ReviewEventInput): ReviewEvent => {
    const occurredAt = input.occurred_at ?? nowFn();
    return {
      event_id: nextId(occurredAt),
      device_id: options.deviceId,
      schema_version: SYNC_SCHEMA_VERSION,
      channel: input.channel,
      entity_type: input.entity_type,
      entity_id: input.entity_id,
      kind: input.kind,
      payload: input.payload,
      occurred_at: occurredAt,
    } as ReviewEvent;
  };
}
