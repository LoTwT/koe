import { network } from "nsh";

export const DEFAULT_API_BASE_URL = "https://koe-api.eruoo.dev";
export const DEFAULT_CDN_BASE_URL = "https://koe-cdn.eruoo.dev";

export const ALLOWED_SYNC_API_HOSTS = ["koe-api.eruoo.dev"] as const;
export const ALLOWED_CDN_HOSTS = ["koe-cdn.eruoo.dev"] as const;
export const ALLOWED_NETWORK_HOSTS = [
  "koe-api.eruoo.dev",
  "koe-cdn.eruoo.dev",
] as const;

const ALLOWED_SYNC_API_HOST_SET = new Set<string>(ALLOWED_SYNC_API_HOSTS);
const ALLOWED_CDN_HOST_SET = new Set<string>(ALLOWED_CDN_HOSTS);
const ALLOWED_HOST_SET = new Set<string>(ALLOWED_NETWORK_HOSTS);
const LOCAL_DEV_HOST_SET = new Set<string>(["127.0.0.1", "localhost"]);

export const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;

export type UrlTargetKind = "any" | "sync_api" | "cdn";

export interface UrlValidationOptions {
  /**
   * Explicitly opt in to `http://127.0.0.1:<port>` and `http://localhost:<port>`
   * for local development/testing. Disabled (`false`) by default.
   */
  readonly allowLocalDevOrigins?: boolean;
  /**
   * Restrict host validation to a specific role (`sync_api` vs public read-only `cdn`).
   */
  readonly target?: UrlTargetKind;
}

export type NetworkErrorKind =
  | "disallowed_host"
  | "disallowed_credentials"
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
  readonly allowLocalDevOrigins?: boolean;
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
  readonly target?: UrlTargetKind;
}

export interface UrlValidationResult {
  readonly ok: true;
  readonly normalizedUrl: string;
  readonly host: string;
  readonly isLocalDev: boolean;
  readonly isPublicCdn: boolean;
}

export interface UrlValidationFailure {
  readonly ok: false;
  readonly reason: string;
}

function isValidExplicitPort(portStr: string): boolean {
  if (!/^\d+$/.test(portStr)) {
    return false;
  }
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function validateAllowedUrl(
  rawUrl: string,
  options: UrlValidationOptions = {},
): UrlValidationResult | UrlValidationFailure {
  const allowLocalDevOrigins = options.allowLocalDevOrigins === true;
  const target: UrlTargetKind = options.target ?? "any";

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Malformed URL: ${rawUrl}` };
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      reason: "Embedded URL credentials are not permitted",
    };
  }

  const host = parsed.hostname.toLowerCase();

  if (parsed.protocol === "http:") {
    if (!allowLocalDevOrigins) {
      return {
        ok: false,
        reason: `Only HTTPS is permitted for koe network requests (got ${parsed.protocol})`,
      };
    }
    if (!LOCAL_DEV_HOST_SET.has(host)) {
      return {
        ok: false,
        reason: `HTTP local dev origin only permits 127.0.0.1 or localhost (got "${host}")`,
      };
    }
    if (!isValidExplicitPort(parsed.port)) {
      return {
        ok: false,
        reason: `Local dev origin http://${host} must specify an explicit port (1-65535)`,
      };
    }
    return {
      ok: true,
      normalizedUrl: parsed.toString(),
      host,
      isLocalDev: true,
      isPublicCdn: false,
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Only HTTPS is permitted for koe network requests (got ${parsed.protocol})`,
    };
  }

  if (parsed.port !== "") {
    return {
      ok: false,
      reason: `Explicit port "${parsed.port}" is not permitted on allowed host "${host}"`,
    };
  }

  if (target === "sync_api") {
    if (!ALLOWED_SYNC_API_HOST_SET.has(host)) {
      return {
        ok: false,
        reason: `Sync API host "${host}" is not allowed; permitted hosts: ${ALLOWED_SYNC_API_HOSTS.join(", ")}`,
      };
    }
  } else if (target === "cdn") {
    if (!ALLOWED_CDN_HOST_SET.has(host)) {
      return {
        ok: false,
        reason: `CDN host "${host}" is not allowed; permitted hosts: ${ALLOWED_CDN_HOSTS.join(", ")}`,
      };
    }
  } else if (!ALLOWED_HOST_SET.has(host)) {
    return {
      ok: false,
      reason: `Host "${host}" is not allowed; permitted hosts: ${ALLOWED_NETWORK_HOSTS.join(", ")}`,
    };
  }

  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    host,
    isLocalDev: false,
    isPublicCdn: ALLOWED_CDN_HOST_SET.has(host),
  };
}

export function validateSyncApiUrl(
  rawUrl: string,
  options: Pick<UrlValidationOptions, "allowLocalDevOrigins"> = {},
): UrlValidationResult | UrlValidationFailure {
  return validateAllowedUrl(rawUrl, {
    allowLocalDevOrigins: options.allowLocalDevOrigins,
    target: "sync_api",
  });
}

export function assertAllowedUrl(
  rawUrl: string,
  options: UrlValidationOptions = {},
): string {
  const result = validateAllowedUrl(rawUrl, options);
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

export function assertSyncApiUrl(
  rawUrl: string,
  options: Pick<UrlValidationOptions, "allowLocalDevOrigins"> = {},
): string {
  return assertAllowedUrl(rawUrl, {
    allowLocalDevOrigins: options.allowLocalDevOrigins,
    target: "sync_api",
  });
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

function hasAuthorizationHeader(
  headers: Record<string, string> | undefined,
): boolean {
  if (!headers) {
    return false;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "authorization" && headers[key].trim().length > 0) {
      return true;
    }
  }
  return false;
}

export class KoeNetworkClient {
  private readonly apiBaseUrl: string;
  private readonly cdnBaseUrl: string;
  readonly allowLocalDevOrigins: boolean;
  private readonly fetchFn: FetchLike;
  private readonly checkOnline: () => boolean;
  private readonly defaultTimeoutMs: number;

  constructor(options: NetworkClientOptions = {}) {
    this.apiBaseUrl = options.apiBaseUrl ?? DEFAULT_API_BASE_URL;
    this.cdnBaseUrl = options.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL;
    this.allowLocalDevOrigins = options.allowLocalDevOrigins === true;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.checkOnline = options.isOnline ?? defaultIsOnline;
    this.defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  resolveApiUrl(path: string, overrideBaseUrl?: string): string {
    const candidate = joinEndpointUrl(overrideBaseUrl ?? this.apiBaseUrl, path);
    return assertSyncApiUrl(candidate, {
      allowLocalDevOrigins: this.allowLocalDevOrigins,
    });
  }

  resolveCdnUrl(path: string, overrideBaseUrl?: string): string {
    const candidate = joinEndpointUrl(overrideBaseUrl ?? this.cdnBaseUrl, path);
    return assertAllowedUrl(candidate, {
      allowLocalDevOrigins: this.allowLocalDevOrigins,
      target: "cdn",
    });
  }

  isOnline(): boolean {
    return this.checkOnline();
  }

  async requestJson<T>(options: JsonRequestOptions): Promise<T> {
    const validated = validateAllowedUrl(options.url, {
      allowLocalDevOrigins: this.allowLocalDevOrigins,
      target: options.target ?? "any",
    });
    if (!validated.ok) {
      throw new NetworkError({
        kind: "disallowed_host",
        message: validated.reason,
        url: options.url,
        retryable: false,
      });
    }

    const url = validated.normalizedUrl;
    const trimmedToken = options.token?.trim() ?? "";

    // Public read-only CDN origins must NEVER receive Authorization / Bearer credentials.
    if (
      validated.isPublicCdn &&
      (trimmedToken.length > 0 || hasAuthorizationHeader(options.headers))
    ) {
      throw new NetworkError({
        kind: "disallowed_credentials",
        message: `Refusing to attach Authorization credentials to public CDN host "${validated.host}"`,
        url,
        retryable: false,
      });
    }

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

    if (options.signal?.aborted) {
      throw new NetworkError({
        kind: "aborted",
        message: "Request aborted before dispatch",
        url,
        retryable: false,
        cause: options.signal.reason,
      });
    }

    const controller = new AbortController();
    let timedOut = false;
    let rejectOnAbort!: (error: Error) => void;
    const abortRacePromise = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    // Suppress potential unhandled-rejection warnings if abort occurs after settling.
    abortRacePromise.catch(() => {});

    const fireAbort = (reason?: unknown) => {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
      const err = new Error(
        timedOut
          ? `Request timed out after ${timeoutMs}ms`
          : "Request was aborted",
      );
      err.name = "AbortError";
      rejectOnAbort(err);
    };

    const onExternalAbort = () => {
      fireAbort(options.signal?.reason);
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timeoutId = setTimeout(() => {
      timedOut = true;
      fireAbort();
    }, timeoutMs);

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(options.headers ?? {}),
    };

    if (trimmedToken.length > 0) {
      headers.Authorization = `Bearer ${trimmedToken}`;
    }

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    let response: Response | null = null;
    let phase: "fetch" | "body" = "fetch";

    try {
      // Single timeout & abort lifecycle spanning dispatch, status check, and body read.
      const fetchPromise = this.fetchFn(url, {
        method: options.method ?? "GET",
        headers,
        body: serializedBody,
        signal: controller.signal,
      });
      // Prevent late unhandled rejections if abortRacePromise settles first.
      fetchPromise.catch(() => {});
      response = await Promise.race([fetchPromise, abortRacePromise]);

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

      phase = "body";
      const jsonPromise = response.json();
      jsonPromise.catch(() => {});
      return (await Promise.race([jsonPromise, abortRacePromise])) as T;
    } catch (err) {
      if (err instanceof NetworkError) {
        throw err;
      }
      if (timedOut) {
        if (response?.body) {
          void response.body.cancel().catch(() => {});
        }
        throw new NetworkError({
          kind: "timeout",
          message: `Request timed out after ${timeoutMs}ms`,
          url,
          retryable: true,
          cause: err,
        });
      }
      if (options.signal?.aborted || isAbortLike(err)) {
        if (response?.body) {
          void response.body.cancel().catch(() => {});
        }
        throw new NetworkError({
          kind: "aborted",
          message: "Request was aborted",
          url,
          retryable: false,
          cause: err,
        });
      }
      if (phase === "body") {
        throw new NetworkError({
          kind: "invalid_response",
          message: "Failed to parse JSON response body",
          url,
          status: response?.status,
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
  }
}

export function createNetworkClient(
  options: NetworkClientOptions = {},
): KoeNetworkClient {
  return new KoeNetworkClient(options);
}
