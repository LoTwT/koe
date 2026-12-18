/**
 * Pure WebCrypto helpers for R2 anti-enumeration content-hashed asset paths.
 * Uses `HMAC-SHA256(salt, id + ":" + version)` so public R2 objects under
 * `https://koe-cdn.eruoo.dev` cannot be enumerated without knowing `salt`.
 */

const textEncoder = new TextEncoder();

export const DEFAULT_R2_CDN_ORIGIN = "https://koe-cdn.eruoo.dev";
export const R2_HMAC_HEX_LENGTH = 64;

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function assertNonEmptyString(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  return value;
}

function normalizeVersion(version: string | number): string {
  if (typeof version === "number") {
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new RangeError("version number must be a non-negative safe integer");
    }
    return String(version);
  }
  return assertNonEmptyString(version, "version");
}

function normalizePathSegmentList(prefix: string): string {
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  if (trimmed.length === 0) {
    return "";
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("\\")) {
      throw new RangeError(`Invalid R2 path prefix: ${JSON.stringify(prefix)}`);
    }
  }
  return segments.join("/");
}

function normalizeFilename(filename: string): string {
  const trimmed = assertNonEmptyString(filename, "filename").trim();
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new RangeError(`Invalid R2 asset filename: ${JSON.stringify(filename)}`);
  }
  return trimmed;
}

/**
 * Computes deterministic `HMAC-SHA256(salt, id + ":" + version)` as 64 lowercase hex chars.
 */
export async function computeR2ContentHash(
  salt: string,
  id: string,
  version: string | number,
): Promise<string> {
  assertNonEmptyString(salt, "salt");
  assertNonEmptyString(id, "id");
  const versionStr = normalizeVersion(version);

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = textEncoder.encode(`${id}:${versionStr}`);
  const signature = await crypto.subtle.sign("HMAC", key, message);
  return bytesToHex(new Uint8Array(signature));
}

export interface BuildR2AssetPathOptions {
  readonly salt: string;
  readonly id: string;
  readonly version: string | number;
  readonly prefix?: string;
  readonly filename?: string;
  readonly hashLength?: number;
}

/**
 * Builds a deterministic, salt-isolated R2 object key:
 * `[prefix/]<HMAC-SHA256(salt, id + ":" + version)>[/filename]`
 */
export async function buildR2AssetPath(
  options: BuildR2AssetPathOptions,
): Promise<string> {
  const fullHash = await computeR2ContentHash(
    options.salt,
    options.id,
    options.version,
  );

  let hash = fullHash;
  if (options.hashLength !== undefined) {
    if (
      !Number.isInteger(options.hashLength) ||
      options.hashLength < 16 ||
      options.hashLength > R2_HMAC_HEX_LENGTH
    ) {
      throw new RangeError(
        `hashLength must be an integer between 16 and ${R2_HMAC_HEX_LENGTH}`,
      );
    }
    hash = fullHash.slice(0, options.hashLength);
  }

  const parts: string[] = [];
  if (options.prefix !== undefined && options.prefix.length > 0) {
    const cleanPrefix = normalizePathSegmentList(options.prefix);
    if (cleanPrefix.length > 0) {
      parts.push(cleanPrefix);
    }
  }
  parts.push(hash);
  if (options.filename !== undefined) {
    parts.push(normalizeFilename(options.filename));
  }
  return parts.join("/");
}

/**
 * Builds the full public read-only HTTPS URL for an R2 object key under `koe-cdn.eruoo.dev`.
 */
export function buildR2CdnUrl(
  objectKey: string,
  cdnOrigin: string = DEFAULT_R2_CDN_ORIGIN,
): string {
  const base = assertNonEmptyString(cdnOrigin, "cdnOrigin").replace(/\/+$/, "");
  const cleanKey = normalizePathSegmentList(assertNonEmptyString(objectKey, "objectKey"));
  return `${base}/${cleanKey}`;
}
