/**
 * Deterministic Crockford Base32 ULID generator with per-millisecond monotonicity.
 * Zero platform-specific imports: relies only on standard `crypto.getRandomValues`
 * (or an injected random source for deterministic testing).
 */

export const ULID_ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ULID_LENGTH = 26;
export const ULID_TIME_LENGTH = 10;
export const ULID_RANDOM_LENGTH = 16;
export const ULID_MAX_TIME = 0xffff_ffff_ffff; // 2^48 - 1

const ENCODING_LEN = 32;
const RANDOM_BYTE_LENGTH = 10; // 80 bits

const DECODE_LOOKUP: Readonly<Record<string, number>> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < ULID_ENCODING.length; i += 1) {
    map[ULID_ENCODING[i]] = i;
  }
  return map;
})();

export type UlidRandomBytes = (length: number) => Uint8Array;

export interface UlidFactoryOptions {
  now?: () => number;
  randomBytes?: UlidRandomBytes;
}

export function defaultRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new Error("crypto.getRandomValues is unavailable in this runtime");
  }
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function assertValidTime(timeMs: number): void {
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs > ULID_MAX_TIME) {
    const repr = typeof timeMs === "number" ? `${timeMs}` : `[${typeof timeMs}]`;
    throw new RangeError(
      `ULID timestamp must be an integer between 0 and ${ULID_MAX_TIME}, got ${repr}`,
    );
  }
}

function encodeTime(timeMs: number): string {
  assertValidTime(timeMs);
  let remaining = timeMs;
  const chars = new Array<string>(ULID_TIME_LENGTH);
  for (let i = ULID_TIME_LENGTH - 1; i >= 0; i -= 1) {
    const mod = remaining % ENCODING_LEN;
    chars[i] = ULID_ENCODING[mod];
    remaining = (remaining - mod) / ENCODING_LEN;
  }
  return chars.join("");
}

/**
 * Encodes 10 random bytes (80 bits) into 16 Crockford Base32 characters (16 * 5 = 80 bits).
 */
function encodeRandomBytes(bytes: Uint8Array): string {
  if (bytes.length !== RANDOM_BYTE_LENGTH) {
    throw new RangeError(
      `ULID random source must return ${RANDOM_BYTE_LENGTH} bytes, got ${bytes.length}`,
    );
  }

  // Process 5 bytes (40 bits) -> 8 base32 chars, twice.
  const chars = new Array<string>(ULID_RANDOM_LENGTH);
  for (let block = 0; block < 2; block += 1) {
    const bOffset = block * 5;
    const cOffset = block * 8;
    const b0 = bytes[bOffset];
    const b1 = bytes[bOffset + 1];
    const b2 = bytes[bOffset + 2];
    const b3 = bytes[bOffset + 3];
    const b4 = bytes[bOffset + 4];

    chars[cOffset] = ULID_ENCODING[b0 >>> 3];
    chars[cOffset + 1] = ULID_ENCODING[((b0 & 0x07) << 2) | (b1 >>> 6)];
    chars[cOffset + 2] = ULID_ENCODING[(b1 >>> 1) & 0x1f];
    chars[cOffset + 3] = ULID_ENCODING[((b1 & 0x01) << 4) | (b2 >>> 4)];
    chars[cOffset + 4] = ULID_ENCODING[((b2 & 0x0f) << 1) | (b3 >>> 7)];
    chars[cOffset + 5] = ULID_ENCODING[(b3 >>> 2) & 0x1f];
    chars[cOffset + 6] = ULID_ENCODING[((b3 & 0x03) << 3) | (b4 >>> 5)];
    chars[cOffset + 7] = ULID_ENCODING[b4 & 0x1f];
  }

  return chars.join("");
}

function incrementRandomBytes(bytes: Uint8Array): Uint8Array {
  const next = new Uint8Array(bytes);
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i] < 0xff) {
      next[i] += 1;
      return next;
    }
    next[i] = 0;
  }
  throw new RangeError("ULID random payload overflow within the same millisecond");
}

export function isValidUlid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== ULID_LENGTH) {
    return false;
  }
  // First char must be 0..7 to keep the 48-bit timestamp within 2^48 - 1.
  const firstVal = DECODE_LOOKUP[value[0]];
  if (firstVal === undefined || firstVal > 7) {
    return false;
  }
  for (let i = 1; i < ULID_LENGTH; i += 1) {
    if (DECODE_LOOKUP[value[i]] === undefined) {
      return false;
    }
  }
  return true;
}

export function decodeUlidTime(ulid: string): number {
  if (!isValidUlid(ulid)) {
    throw new Error(`Invalid ULID: ${ulid}`);
  }
  let time = 0;
  for (let i = 0; i < ULID_TIME_LENGTH; i += 1) {
    time = time * ENCODING_LEN + DECODE_LOOKUP[ulid[i]];
  }
  return time;
}

export function generateUlid(
  nowMs: number = Date.now(),
  randomBytes: UlidRandomBytes = defaultRandomBytes,
): string {
  const timePart = encodeTime(nowMs);
  const rand = randomBytes(RANDOM_BYTE_LENGTH);
  return timePart + encodeRandomBytes(rand);
}

export function createMonotonicUlidFactory(
  options: UlidFactoryOptions = {},
): (nowMs?: number) => string {
  const nowFn = options.now ?? (() => Date.now());
  const randomFn = options.randomBytes ?? defaultRandomBytes;

  let lastTime = -1;
  let lastRandom: Uint8Array | null = null;

  return (explicitNowMs?: number): string => {
    const candidateTime = explicitNowMs ?? nowFn();
    assertValidTime(candidateTime);

    if (lastRandom !== null && candidateTime <= lastTime) {
      lastRandom = incrementRandomBytes(lastRandom);
      return encodeTime(lastTime) + encodeRandomBytes(lastRandom);
    }

    const fresh = randomFn(RANDOM_BYTE_LENGTH);
    if (fresh.length !== RANDOM_BYTE_LENGTH) {
      throw new RangeError(
        `ULID random source must return ${RANDOM_BYTE_LENGTH} bytes, got ${fresh.length}`,
      );
    }
    lastTime = candidateTime;
    lastRandom = new Uint8Array(fresh);
    return encodeTime(lastTime) + encodeRandomBytes(lastRandom);
  };
}

const defaultFactory = createMonotonicUlidFactory();

export function nextUlid(nowMs?: number): string {
  return defaultFactory(nowMs);
}
