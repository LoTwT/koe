import { network } from "nsh";

export const DEFAULT_API_BASE_URL = "https://koe-api.eruoo.dev";
export const DEFAULT_CDN_BASE_URL = "https://koe-cdn.eruoo.dev";

export const ALLOWED_NETWORK_HOSTS = [
  "koe-api.eruoo.dev",
  "koe-cdn.eruoo.dev",
] as const;

const ALLOWED_HOST_SET = new Set<string>(ALLOWED_NETWORK_HOSTS);

export const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;

export type NetworkErrorKind =
  | "disallowed_host"
  | "offline"
  | "timeout"
  | "aborted"
  | "unauthorized"
  | "client_error"
  | "server_error"
  | "invalid_response"
  | "network_error";

export interface NetworkErrorOptions {
  readonly kind: NetworkErrorKind;
  readonly message: string;
  readonly url: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly cause?: unknown;
}

export class NetworkError extends Error {
  readonly kind: NetworkErrorKind;
  readonly url: string;
  readonly status: number | undefined;
  readonly retryable: boolean;
  override readonly cause: unknown;

  constructor(options: NetworkErrorOptions) {
    super(options.message);
    this.name = "NetworkError";
    this.kind = options.kind;
    this.url = options.url;
    this.status = options.status;
    this.retryable = options.retryable;
    this.cause = options.cause;
  }
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface NetworkClientOptions {
  readonly apiBaseUrl?: string;
  readonly cdnBaseUrl?: string;
  readonly fetchFn?: FetchLike;
  readonly isOnline?: () => boolean;
  readonly defaultTimeoutMs?: number;
}

export interface JsonRequestOptions {
  readonly url: string;
  readonly method?: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
  readonly token?: string | null;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface UrlValidationResult {
  readonly ok: true;
  readonly normalizedUrl: string;
  readonly host: string;
}

export interface UrlValidationFailure {
  readonly ok: false;
  readonly reason: string;
}

export function validateAllowedUrl(
  rawUrl: string,
): UrlValidationResult | UrlValidationFailure {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Malformed URL: ${rawUrl}` };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Only HTTPS is permitted for koe network requests (got ${parsed.protocol})`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOST_SET.has(host)) {
    return {
      ok: false,
      reason: `Host "${host}" is not allowed; permitted hosts: ${ALLOWED_NETWORK_HOSTS.join(", ")}`,
    };
  }

  if (parsed.port !== "") {
    return {
      ok: false,
      reason: `Explicit port "${parsed.port}" is not permitted on allowed host "${host}"`,
    };
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    host,
  };
}

export function assertAllowedUrl(rawUrl: string): string {
  const result = validateAllowedUrl(rawUrl);
  if (!result.ok) {
    throw new NetworkError({
      kind: "disallowed_host",
      message: result.reason,
      url: rawUrl,
      retryable: false,
    });
  }
  return result.normalizedUrl;
}

export function joinEndpointUrl(baseUrl: string, path: string): string {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function defaultIsOnline(): boolean {
  try {
    return network().online;
  } catch {
    return true;
  }
}

function isAbortLike(err: unknown): boolean {
  if (typeof err === "object" && err !== null) {
    const rec = err as { name?: unknown; code?: unknown };
    return (
      rec.name === "AbortError" ||
      rec.code === "ABORT_ERR" ||
      rec.code === "ETIMEDOUT"
    );
  }
  return false;
}

function isOfflineLikeMessage(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  const lower = msg.toLowerCase();
  return (
    lower.includes("offline") ||
    lower.includes("network is unreachable") ||
    lower.includes("no internet")
  );
}

export class KoeNetworkClient {
  private readonly apiBaseUrl: string;
  private readonly cdnBaseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly checkOnline: () => boolean;
  private readonly defaultTimeoutMs: number;

  constructor(options: NetworkClientOptions = {}) {
    this.apiBaseUrl = options.apiBaseUrl ?? DEFAULT_API_BASE_URL;
    this.cdnBaseUrl = options.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.checkOnline = options.isOnline ?? defaultIsOnline;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  resolveApiUrl(path: string, overrideBaseUrl?: string): string {
    const candidate = joinEndpointUrl(overrideBaseUrl ?? this.apiBaseUrl, path);
    return assertAllowedUrl(candidate);
  }

  resolveCdnUrl(path: string, overrideBaseUrl?: string): string {
    const candidate = joinEndpointUrl(overrideBaseUrl ?? this.cdnBaseUrl, path);
    return assertAllowedUrl(candidate);
  }

  isOnline(): boolean {
    return this.checkOnline();
  }

  async requestJson<T>(options: JsonRequestOptions): Promise<T> {
    const url = assertAllowedUrl(options.url);

    if (!this.checkOnline()) {
      throw new NetworkError({
        kind: "offline",
        message: "Device is offline",
        url,
        retryable: true,
      });
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(
        `Request timeoutMs must be a positive finite number, got ${timeoutMs}`,
      );
    }

    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(options.signal?.reason);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        throw new NetworkError({
          kind: "aborted",
          message: "Request aborted before dispatch",
          url,
          retryable: false,
          cause: options.signal.reason,
        });
      }
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(options.headers ?? {}),
    };

    const trimmedToken = options.token?.trim() ?? "";
    if (trimmedToken.length > 0) {
      headers.Authorization = `Bearer ${trimmedToken}`;
    }

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: options.method ?? "GET",
        headers,
        body: serializedBody,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new NetworkError({
          kind: "timeout",
          message: `Request timed out after ${timeoutMs}ms`,
          url,
          retryable: true,
          cause: err,
        });
      }
      if (options.signal?.aborted || isAbortLike(err)) {
        throw new NetworkError({
          kind: "aborted",
          message: "Request was aborted",
          url,
          retryable: false,
          cause: err,
        });
      }
      if (!this.checkOnline() || isOfflineLikeMessage(err)) {
        throw new NetworkError({
          kind: "offline",
          message: "Network unavailable",
          url,
          retryable: true,
          cause: err,
        });
      }
      throw new NetworkError({
        kind: "network_error",
        message: err instanceof Error ? err.message : "Network request failed",
        url,
        retryable: true,
        cause: err,
      });
    } finally {
      clearTimeout(timeoutId);
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
    }

    if (!response.ok) {
      const status = response.status;
      if (status === 401 || status === 403) {
        throw new NetworkError({
          kind: "unauthorized",
          message: `Authorization rejected with HTTP ${status}`,
          url,
          status,
          retryable: false,
        });
      }
      if (status >= 500) {
        throw new NetworkError({
          kind: "server_error",
          message: `Server error HTTP ${status}`,
          url,
          status,
          retryable: true,
        });
      }
      throw new NetworkError({
        kind: "client_error",
        message: `Client error HTTP ${status}`,
        url,
        status,
        retryable: status === 408 || status === 429,
      });
    }

    try {
      return (await response.json()) as T;
    } catch (err) {
      throw new NetworkError({
        kind: "invalid_response",
        message: "Failed to parse JSON response body",
        url,
        status: response.status,
        retryable: false,
        cause: err,
      });
    }
  }
}

export function createNetworkClient(
  options: NetworkClientOptions = {},
): KoeNetworkClient {
  return new KoeNetworkClient(options);
}
