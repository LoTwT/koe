/**
 * Strict CORS policy for `koe-api`.
 *
 * - Always permits `https://koe.eruoo.dev` by default.
 * - Additional explicit origins (such as local dev servers) can be configured via
 *   `ALLOWED_ORIGINS` and/or `DEV_ALLOWED_ORIGINS` (comma-separated).
 * - Wildcards (`*`) and `null` origins are never accepted.
 * - Requests without an `Origin` header (native macOS/Android apps, server probes)
 *   pass without `Access-Control-Allow-Origin`, while still sending `Vary: Origin`.
 */

import type { WorkerEnv } from "./env.ts";

export const DEFAULT_ALLOWED_ORIGIN = "https://koe.eruoo.dev";
export const CORS_ALLOWED_METHODS = "GET, POST, OPTIONS";
export const CORS_ALLOWED_HEADERS = "Authorization, Content-Type";
export const CORS_MAX_AGE_SECONDS = "86400";

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "*" || trimmed.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    // Require bare origin without path, query, or fragment.
    if (
      (parsed.pathname !== "/" && parsed.pathname !== "") ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseOriginList(raw: string | undefined): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return [];
  }
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const normalized = normalizeOrigin(part);
    if (normalized !== null) {
      origins.push(normalized);
    }
  }
  return origins;
}

export function resolveAllowedOrigins(
  env: Pick<WorkerEnv, "ALLOWED_ORIGINS" | "DEV_ALLOWED_ORIGINS">,
): ReadonlySet<string> {
  const configured = parseOriginList(env.ALLOWED_ORIGINS);
  const devConfigured = parseOriginList(env.DEV_ALLOWED_ORIGINS);
  const allowed = new Set<string>(
    configured.length > 0 ? configured : [DEFAULT_ALLOWED_ORIGIN],
  );
  for (const origin of devConfigured) {
    allowed.add(origin);
  }
  return allowed;
}

export type CorsEvaluation =
  | { readonly allowed: true; readonly origin: string | null }
  | { readonly allowed: false; readonly origin: string };

export function evaluateCorsOrigin(
  request: Request,
  env: Pick<WorkerEnv, "ALLOWED_ORIGINS" | "DEV_ALLOWED_ORIGINS">,
): CorsEvaluation {
  const rawOrigin = request.headers.get("Origin");
  if (rawOrigin === null) {
    return { allowed: true, origin: null };
  }
  const normalized = normalizeOrigin(rawOrigin);
  if (normalized === null) {
    return { allowed: false, origin: rawOrigin };
  }
  const allowedOrigins = resolveAllowedOrigins(env);
  if (!allowedOrigins.has(normalized)) {
    return { allowed: false, origin: rawOrigin };
  }
  return { allowed: true, origin: normalized };
}

export function buildCorsHeaders(allowedOrigin: string | null): Headers {
  const headers = new Headers();
  headers.set("Vary", "Origin");
  if (allowedOrigin !== null) {
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
    headers.set("Access-Control-Allow-Methods", CORS_ALLOWED_METHODS);
    headers.set("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS);
    headers.set("Access-Control-Max-Age", CORS_MAX_AGE_SECONDS);
  }
  return headers;
}
