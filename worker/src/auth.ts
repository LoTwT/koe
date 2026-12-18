/**
 * Constant-time Bearer token verification with dual-token rotation support
 * (`SYNC_TOKEN_PRIMARY` + optional `SYNC_TOKEN_SECONDARY`).
 *
 * Hashes both incoming and configured tokens with SHA-256 to a fixed 32-byte
 * digest before comparison so token length is never leaked, then compares
 * using `crypto.subtle.timingSafeEqual` (Cloudflare Workers native) with a
 * constant-time bitwise fallback for standard WebCrypto runtimes (e.g. Node).
 */

import type { WorkerEnv } from "./env.ts";

const textEncoder = new TextEncoder();

interface SubtleCryptoWithTimingSafeEqual extends SubtleCrypto {
  timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
}

export type AuthCheckResult =
  | { readonly ok: true; readonly slot: "primary" | "secondary" }
  | {
      readonly ok: false;
      readonly status: 401 | 503;
      readonly code: "UNAUTHORIZED" | "AUTH_NOT_CONFIGURED";
      readonly message: string;
    };

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(value));
  return new Uint8Array(digest);
}

export function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  const subtle = crypto.subtle as SubtleCryptoWithTimingSafeEqual;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function extractBearerToken(authorizationHeader: string | null): string | null {
  if (authorizationHeader === null) {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const match = /^Bearer[ \t]+(\S+)$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  return match[1];
}

export async function verifySyncAuthorization(
  request: Request,
  env: Pick<WorkerEnv, "SYNC_TOKEN_PRIMARY" | "SYNC_TOKEN_SECONDARY">,
): Promise<AuthCheckResult> {
  const candidates: Array<{ slot: "primary" | "secondary"; token: string }> = [];
  if (typeof env.SYNC_TOKEN_PRIMARY === "string" && env.SYNC_TOKEN_PRIMARY.length > 0) {
    candidates.push({ slot: "primary", token: env.SYNC_TOKEN_PRIMARY });
  }
  if (typeof env.SYNC_TOKEN_SECONDARY === "string" && env.SYNC_TOKEN_SECONDARY.length > 0) {
    candidates.push({ slot: "secondary", token: env.SYNC_TOKEN_SECONDARY });
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      status: 503,
      code: "AUTH_NOT_CONFIGURED",
      message: "Sync authentication tokens are not configured",
    };
  }

  const incomingToken = extractBearerToken(request.headers.get("Authorization"));
  if (incomingToken === null) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Missing or malformed Bearer Authorization header",
    };
  }

  const incomingDigest = await sha256Bytes(incomingToken);
  let matchedSlot: "primary" | "secondary" | null = null;

  // Evaluate every configured slot without early exit to avoid leaking slot index.
  for (const candidate of candidates) {
    const candidateDigest = await sha256Bytes(candidate.token);
    const isMatch = timingSafeBytesEqual(incomingDigest, candidateDigest);
    if (isMatch && matchedSlot === null) {
      matchedSlot = candidate.slot;
    }
  }

  if (matchedSlot === null) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid sync Bearer token",
    };
  }

  return { ok: true, slot: matchedSlot };
}
