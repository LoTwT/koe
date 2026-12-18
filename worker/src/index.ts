/**
 * Cloudflare Worker entrypoint for `koe-api` (`https://koe-api.eruoo.dev`).
 *
 * Routes:
 * - `GET /health` (and `HEAD /health`): lightweight readiness probe
 * - `POST /sync`: Bearer-authenticated three-phase D1 sync endpoint
 * - `OPTIONS *`: strict CORS preflight
 */

import { SYNC_SCHEMA_VERSION } from "../../src/core/sync-types.ts";
import { verifySyncAuthorization } from "./auth.ts";
import { buildCorsHeaders, evaluateCorsOrigin } from "./cors.ts";
import type { WorkerEnv, WorkerExecutionContext } from "./env.ts";
import {
  DEFAULT_PENDING_RECOVERY_GRACE_MS,
  executeThreePhaseSync,
  validateWorkerSyncRequest,
} from "./sync.ts";

export {
  buildR2AssetPath,
  buildR2CdnUrl,
  computeR2ContentHash,
  DEFAULT_R2_CDN_ORIGIN,
  R2_HMAC_HEX_LENGTH,
  type BuildR2AssetPathOptions,
} from "./r2-path.ts";
export {
  extractBearerToken,
  timingSafeBytesEqual,
  verifySyncAuthorization,
  type AuthCheckResult,
} from "./auth.ts";
export {
  buildCorsHeaders,
  DEFAULT_ALLOWED_ORIGIN,
  evaluateCorsOrigin,
  resolveAllowedOrigins,
  type CorsEvaluation,
} from "./cors.ts";
export {
  canonicalizeReviewEvent,
  canonicalJsonStringify,
  DEFAULT_PENDING_RECOVERY_GRACE_MS,
  executeThreePhaseSync,
  validateWorkerSyncRequest,
  type ExecuteSyncOptions,
  type SyncExecutionResult,
} from "./sync.ts";
export type {
  D1Database,
  D1Meta,
  D1PreparedStatement,
  D1Result,
  R2BucketLike,
  R2ObjectLike,
  WorkerEnv,
  WorkerExecutionContext,
} from "./env.ts";

export interface HandleFetchOptions {
  readonly now?: () => number;
  readonly pendingRecoveryGraceMs?: number;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsOrigin: string | null,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = buildCorsHeaders(corsOrigin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  corsOrigin: string | null,
  details?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    {
      error: {
        code,
        message,
        ...(details ?? {}),
      },
    },
    status,
    corsOrigin,
    extraHeaders,
  );
}

export async function handleFetch(
  request: Request,
  env: WorkerEnv,
  _ctx?: WorkerExecutionContext,
  options?: HandleFetchOptions,
): Promise<Response> {
  const nowFn = options?.now ?? (() => Date.now());
  const cors = evaluateCorsOrigin(request, env);
  if (!cors.allowed) {
    return errorResponse(
      403,
      "CORS_ORIGIN_DENIED",
      "Origin is not allowed",
      null,
    );
  }

  if (request.method === "OPTIONS") {
    const headers = buildCorsHeaders(cors.origin);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(null, { status: 204, headers });
  }

  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === "/health") {
    if (request.method === "HEAD") {
      const headers = buildCorsHeaders(cors.origin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(null, { status: 200, headers });
    }
    if (request.method !== "GET") {
      return errorResponse(
        405,
        "METHOD_NOT_ALLOWED",
        "Use GET or HEAD for /health",
        cors.origin,
        undefined,
        { Allow: "GET, HEAD, OPTIONS" },
      );
    }
    return jsonResponse(
      {
        ok: true,
        service: "koe-api",
        schema_version: SYNC_SCHEMA_VERSION,
        timestamp: nowFn(),
      },
      200,
      cors.origin,
    );
  }

  if (pathname === "/sync") {
    if (request.method !== "POST") {
      return errorResponse(
        405,
        "METHOD_NOT_ALLOWED",
        "Use POST for /sync",
        cors.origin,
        undefined,
        { Allow: "POST, OPTIONS" },
      );
    }

    const auth = await verifySyncAuthorization(request, env);
    if (!auth.ok) {
      return errorResponse(
        auth.status,
        auth.code,
        auth.message,
        cors.origin,
        undefined,
        auth.status === 401
          ? { "WWW-Authenticate": 'Bearer realm="koe-sync"' }
          : undefined,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return errorResponse(
        400,
        "INVALID_JSON",
        "Request body must be valid JSON",
        cors.origin,
      );
    }

    const validated = validateWorkerSyncRequest(rawBody);
    if (!validated.ok) {
      return errorResponse(
        400,
        validated.code,
        validated.message,
        cors.origin,
      );
    }

    try {
      const result = await executeThreePhaseSync(env.DB, validated.value, {
        nowMs: nowFn(),
        pendingRecoveryGraceMs:
          options?.pendingRecoveryGraceMs ?? DEFAULT_PENDING_RECOVERY_GRACE_MS,
      });
      if (!result.ok) {
        const details: Record<string, unknown> = {};
        if (result.event_id !== undefined) {
          details.event_id = result.event_id;
        }
        if (result.entity_id !== undefined) {
          details.entity_id = result.entity_id;
        }
        return errorResponse(
          result.status,
          result.code,
          result.message,
          cors.origin,
          details,
        );
      }
      return jsonResponse(result.response, 200, cors.origin);
    } catch {
      return errorResponse(
        500,
        "INTERNAL_ERROR",
        "Internal sync error",
        cors.origin,
      );
    }
  }

  return errorResponse(
    404,
    "NOT_FOUND",
    `Route not found: ${pathname}`,
    cors.origin,
  );
}

const worker = {
  fetch: handleFetch,
};

export default worker;
