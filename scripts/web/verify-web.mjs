#!/usr/bin/env node
/**
 * Deterministic verifier for koe's built Web PWA directory (`dist/koe/`).
 *
 * Validates:
 * 1. Core NSH web outputs + MediaSession `web.host` module + `_headers` + `manifest.webmanifest`.
 * 2. `index.html` local-only references, iOS PWA meta tags, Paper/Ink theme-colors,
 *    mandatory HTTPS-only meta CSP, `<link rel="manifest" href="...">`, `<script type="module"
 *    src="nsh-start.*.js">`, non-null `#nsh-app` object, MediaSession host wiring, zero
 *    executable inline scripts / event handlers, `.gz`/`.br` parity, and full static
 *    ESM dependency graph integrity (nsh-start / app / nsh -> facades and browser runtime modules).
 * 3. `_headers` syntax matching Cloudflare Pages / Wrangler rules (max 1 `*` wildcard per rule,
 *    no `*` + `:splat` collision, unique `:param` names), strict CSP (core directives + override
 *    directive protection, zero `'unsafe-eval'` / `*`), security headers (`nosniff`,
 *    `Referrer-Policy`, `frame-ancestors 'none'`), token-level `Cache-Control` checks (no
 *    conflicting `no-store`/`no-cache` on `immutable`, no `immutable` or long `max-age` on
 *    entrypoints), and full coverage of all actual hashed assets.
 * 4. `manifest.webmanifest` JSON schema, `new URL(..., "https://koe.eruoo.dev/")` same-origin
 *    `start_url`/`scope` validation, and strict `icons` object/file validation.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  JA_BEGINNER_WORDS,
  JA_SEION_KANA,
} from "../../src/ja/kana-manifest.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

export const KOE_WEB_ORIGIN = "https://koe.eruoo.dev";

const ALLOWED_CONNECT_ORIGINS = [
  "https://koe-api.eruoo.dev",
  "https://koe-cdn.eruoo.dev",
];
const ALLOWED_MEDIA_ORIGINS = ["https://koe-cdn.eruoo.dev"];

const REQUIRED_UNHASHED_ENTRY_PATHS = [
  "/",
  "/index.html",
  "/about.html",
  "/manifest.webmanifest",
];

const NEVER_IMMUTABLE_PATHS = [
  "/",
  "/index.html",
  "/about.html",
  "/manifest.webmanifest",
  "/media-session.js",
  "/facades/nsh.js",
  "/assets/assets/ja/kana/a.m4a",
  "/assets/assets/ja/words/ai.m4a",
];

const SAMPLE_HASHED_ASSET_PATHS = [
  "/app.0123456789.js",
  "/host.0123456789.js",
  "/nsh.0123456789.js",
  "/nsh.0123456789.wasm",
  "/nsh-start.0123456789.js",
  "/nsh-prefetch.0123456789.js",
  "/nsh-page.0123456789.css",
  "/nsh-math.0123456789.bin",
  "/nsh-syntaxes.0123456789.bin",
  "/browser.0123456789/runtime.js",
  "/facades/nsh.0123456789.js",
  "/facades/nsh-rt.0123456789.js",
  "/assets/assets/ja/kana/a.0123456789.m4a",
  "/assets/assets/ja/words/ai.0123456789.m4a",
];

const REQUIRED_JA_ASSET_ENTRIES = Object.freeze(
  [...JA_SEION_KANA, ...JA_BEGINNER_WORDS].map((entry) => {
    const match = /^ja\/(kana|words)\/([a-z0-9_-]+)\.m4a$/i.exec(
      entry.audioAssetPath,
    );
    if (!match) {
      throw new Error(
        `Unexpected JA manifest audioAssetPath: "${entry.audioAssetPath}"`,
      );
    }
    const [, group, stem] = match;
    return Object.freeze({
      assetKey: `assets/${entry.audioAssetPath}`,
      group,
      stem,
      hashedUrlPattern: new RegExp(
        `^/assets/assets/ja/${group}/${stem}\\.[0-9a-f]{8,16}\\.m4a$`,
        "i",
      ),
    });
  }),
);

export const REQUIRED_JA_ASSET_KEYS = Object.freeze(
  REQUIRED_JA_ASSET_ENTRIES.map((entry) => entry.assetKey),
);

// Core required CSP directives and their exact allowed token sets.
const REQUIRED_CSP_DIRECTIVES = new Map([
  ["default-src", ["'self'"]],
  ["script-src", ["'self'", "'wasm-unsafe-eval'"]],
  ["connect-src", ["'self'", ...ALLOWED_CONNECT_ORIGINS]],
  ["media-src", ["'self'", ...ALLOWED_MEDIA_ORIGINS, "blob:", "data:"]],
  ["img-src", ["'self'", "blob:", "data:"]],
  ["style-src", ["'self'", "'unsafe-inline'"]],
  ["object-src", ["'none'"]],
  ["base-uri", ["'self'"]],
  ["frame-ancestors", ["'none'"]],
]);

// Optional tightening-only CSP directives if ever added; any other directive
// (e.g. script-src-elem https://example.org) is rejected.
const OPTIONAL_CSP_ALLOWED_TOKENS = new Map([
  ["form-action", new Set(["'none'", "'self'"])],
  ["upgrade-insecure-requests", new Set([])],
]);

const ESCAPE_REGEX_CHARACTERS = /[-/\\^$*+?.()|[\]{}]/g;
const PLACEHOLDER_REGEX = /:([A-Za-z]\w*)/g;

function escapeRegex(str) {
  return str.replace(ESCAPE_REGEX_CHARACTERS, "\\$&");
}

function isExternalUrl(value) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(String(value ?? "").trim());
}

/**
 * Compile a Cloudflare Pages `_headers` path pattern using Wrangler's exact
 * `generateRuleRegExp` semantics (single `*` splat -> `(?<splat>.*)`, named
 * `:param` placeholders -> `(?<param>[^/]+)`).
 *
 * Returns `{ regExp, error }`.
 *
 * @param {string} pattern
 */
export function compilePagesPattern(pattern) {
  const wildcardMatches = pattern.match(/\*/g) ?? [];
  if (wildcardMatches.length > 1) {
    return {
      regExp: null,
      error: `Only one wildcard (*) is allowed per rule (found ${wildcardMatches.length} in "${pattern}")`,
    };
  }
  if (wildcardMatches.length > 0 && /:splat(?!\w)/.test(pattern)) {
    return {
      regExp: null,
      error: `Cannot combine wildcard '*' with ':splat' placeholder in "${pattern}"`,
    };
  }

  const seenPlaceholders = new Set();
  for (const match of pattern.matchAll(PLACEHOLDER_REGEX)) {
    const name = match[1];
    if (seenPlaceholders.has(name)) {
      return {
        regExp: null,
        error: `Duplicate placeholder ":${name}" in rule "${pattern}"`,
      };
    }
    seenPlaceholders.add(name);
  }

  let rule = pattern.split("*").map(escapeRegex).join("(?<splat>.*)");
  for (const match of [...rule.matchAll(PLACEHOLDER_REGEX)]) {
    rule = rule.split(match[0]).join(`(?<${match[1]}>[^/]+)`);
  }

  try {
    return { regExp: new RegExp(`^${rule}$`), error: null };
  } catch (err) {
    return {
      regExp: null,
      error: `Invalid Cloudflare Pages path pattern "${pattern}": ${err?.message ?? err}`,
    };
  }
}

/**
 * Match a Cloudflare Pages `_headers` path pattern against a normalized request path.
 * Invalid patterns (such as multiple `*` wildcards) never match, matching Cloudflare Pages.
 *
 * @param {string} pattern
 * @param {string} requestPath
 */
export function matchesPagesPattern(pattern, requestPath) {
  const { regExp } = compilePagesPattern(pattern);
  if (!regExp) {
    return false;
  }
  return regExp.test(requestPath);
}

/**
 * Parse a Cloudflare Pages `_headers` file into structured rules + syntax errors.
 * Mirrors Cloudflare Pages / Wrangler rule-skipping for invalid patterns.
 *
 * @param {string} text
 */
export function parseHeadersFile(text) {
  const rules = [];
  const errors = [];
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  let currentRule = null;
  let skipUntilNextPath = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const raw = lines[idx];
    const trimmed = raw.trim();

    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const isIndented = /^[ \t]/.test(raw);
    if (!isIndented) {
      skipUntilNextPath = false;
      if (!trimmed.startsWith("/")) {
        errors.push(
          `_headers:${lineNum}: path rule must start with '/' (got "${trimmed}")`,
        );
        currentRule = null;
        skipUntilNextPath = true;
        continue;
      }
      if (/\s/.test(trimmed)) {
        errors.push(
          `_headers:${lineNum}: path rule must not contain whitespace (got "${trimmed}")`,
        );
        currentRule = null;
        skipUntilNextPath = true;
        continue;
      }
      const compiled = compilePagesPattern(trimmed);
      if (compiled.error) {
        errors.push(`_headers:${lineNum}: ${compiled.error}`);
        currentRule = null;
        skipUntilNextPath = true;
        continue;
      }
      currentRule = {
        path: trimmed,
        regExp: compiled.regExp,
        line: lineNum,
        headers: new Map(),
      };
      rules.push(currentRule);
      continue;
    }

    if (skipUntilNextPath) {
      continue;
    }

    if (!currentRule) {
      errors.push(
        `_headers:${lineNum}: header line appears before any path rule`,
      );
      continue;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      errors.push(
        `_headers:${lineNum}: malformed header line (expected "Name: value")`,
      );
      continue;
    }

    const headerName = trimmed.slice(0, colonIdx).trim();
    const headerValue = trimmed.slice(colonIdx + 1).trim();
    if (!headerName || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(headerName)) {
      errors.push(`_headers:${lineNum}: invalid header name "${headerName}"`);
      continue;
    }
    if (!headerValue) {
      errors.push(`_headers:${lineNum}: empty value for header "${headerName}"`);
      continue;
    }

    const key = headerName.toLowerCase();
    const list = currentRule.headers.get(key) ?? [];
    list.push(headerValue);
    currentRule.headers.set(key, list);
  }

  for (const rule of rules) {
    if (rule.headers.size === 0) {
      errors.push(`_headers:${rule.line}: path rule "${rule.path}" has no headers`);
    }
  }

  return { rules, errors };
}

/**
 * Parse a Content-Security-Policy header string into a Map<directive, tokens[]>
 * and detect duplicate directives.
 *
 * @param {string} cspValue
 */
export function parseCsp(cspValue) {
  const directives = new Map();
  const duplicates = [];
  const segments = String(cspValue)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    const values = tokens.slice(1);
    if (directives.has(name)) {
      duplicates.push(name);
    } else {
      directives.set(name, values);
    }
  }

  return { directives, duplicates };
}

/**
 * Parse a Cache-Control header value into directive tokens.
 *
 * @param {string} value
 */
export function parseCacheControl(value) {
  const directives = new Map();
  const errors = [];
  const rawTokens = String(value).split(",");

  for (const raw of rawTokens) {
    const token = raw.trim();
    if (!token) {
      errors.push(`Empty Cache-Control token in "${value}"`);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx === -1) {
      const name = token.toLowerCase();
      if (!/^[a-z0-9-]+$/.test(name)) {
        errors.push(`Invalid Cache-Control directive "${token}"`);
        continue;
      }
      if (directives.has(name)) {
        errors.push(`Duplicate Cache-Control directive "${name}"`);
        continue;
      }
      directives.set(name, null);
    } else {
      const name = token.slice(0, eqIdx).trim().toLowerCase();
      const val = token.slice(eqIdx + 1).trim();
      if (!/^[a-z0-9-]+$/.test(name) || !val) {
        errors.push(`Invalid Cache-Control directive "${token}"`);
        continue;
      }
      if (directives.has(name)) {
        errors.push(`Duplicate Cache-Control directive "${name}"`);
        continue;
      }
      directives.set(name, val);
    }
  }

  return { directives, errors };
}

function getEffectiveHeaderValues(rules, requestPath, headerNameLower) {
  const values = [];
  for (const rule of rules) {
    if (rule.regExp ? rule.regExp.test(requestPath) : matchesPagesPattern(rule.path, requestPath)) {
      const list = rule.headers.get(headerNameLower);
      if (list) {
        values.push(...list);
      }
    }
  }
  return values;
}

function validateRevalidatingCacheControl(value) {
  const { directives, errors } = parseCacheControl(value);
  if (errors.length > 0) {
    return { ok: false, reason: errors.join("; ") };
  }
  if (directives.has("immutable")) {
    return { ok: false, reason: "must not include immutable" };
  }
  for (const ageKey of ["max-age", "s-maxage", "stale-while-revalidate"]) {
    if (directives.has(ageKey)) {
      const rawAge = directives.get(ageKey);
      if (!/^\d+$/.test(String(rawAge)) || Number(rawAge) > 0) {
        return { ok: false, reason: `${ageKey} must be 0 on revalidating entrypoints` };
      }
    }
  }
  const hasNoCache = directives.has("no-cache");
  const hasZeroMaxAgeAndRevalidate =
    directives.get("max-age") === "0" && directives.has("must-revalidate");
  if (!hasNoCache && !hasZeroMaxAgeAndRevalidate) {
    return {
      ok: false,
      reason: "must include no-cache or both max-age=0 and must-revalidate",
    };
  }
  return { ok: true };
}

function validateImmutableCacheControl(value) {
  const { directives, errors } = parseCacheControl(value);
  if (errors.length > 0) {
    return { ok: false, reason: errors.join("; ") };
  }
  if (!directives.has("immutable")) {
    return { ok: false, reason: "missing immutable directive" };
  }
  for (const forbidden of [
    "no-store",
    "no-cache",
    "must-revalidate",
    "proxy-revalidate",
    "private",
  ]) {
    if (directives.has(forbidden)) {
      return {
        ok: false,
        reason: `immutable cache rule must not mix conflicting "${forbidden}" directive`,
      };
    }
  }
  const rawMaxAge = directives.get("max-age");
  if (!rawMaxAge || !/^\d+$/.test(rawMaxAge) || Number(rawMaxAge) < 31536000) {
    return {
      ok: false,
      reason: `immutable cache rule requires max-age >= 31536000 (got ${JSON.stringify(rawMaxAge)})`,
    };
  }
  return { ok: true };
}

function checkDirectiveExactSet(
  directives,
  name,
  requiredTokens,
  allowedExtraTokens,
  errors,
) {
  const tokens = directives.get(name);
  if (!tokens || tokens.length === 0) {
    errors.push(`CSP is missing required directive "${name}"`);
    return;
  }
  const allowedSet = new Set([...requiredTokens, ...allowedExtraTokens]);
  for (const req of requiredTokens) {
    if (!tokens.includes(req)) {
      errors.push(`CSP directive "${name}" must include ${req}`);
    }
  }
  for (const token of tokens) {
    if (!allowedSet.has(token)) {
      errors.push(`CSP directive "${name}" contains unauthorized token "${token}"`);
    }
  }
}

/**
 * Validate Cloudflare Pages `_headers` content against koe's CSP and caching invariants.
 *
 * @param {string} text
 * @param {{ actualHashedPaths?: string[]; actualUnhashedPaths?: string[] }} [options]
 */
export function validateHeaders(text, options = {}) {
  const { rules, errors } = parseHeadersFile(text);

  const globalRule = rules.find((r) => r.path === "/*");
  if (!globalRule) {
    errors.push('_headers is missing global "/*" security headers rule');
  } else {
    const nosniff = globalRule.headers.get("x-content-type-options") ?? [];
    if (!nosniff.some((v) => v.toLowerCase() === "nosniff")) {
      errors.push('_headers "/*" must set X-Content-Type-Options: nosniff');
    }

    const referrer = globalRule.headers.get("referrer-policy") ?? [];
    if (
      !referrer.some(
        (v) => v.toLowerCase() === "strict-origin-when-cross-origin",
      )
    ) {
      errors.push(
        '_headers "/*" must set Referrer-Policy: strict-origin-when-cross-origin',
      );
    }

    if (globalRule.headers.has("cache-control")) {
      errors.push(
        '_headers "/*" must not set Cache-Control directly (scope Cache-Control per route to prevent duplicate/immutable entry headers)',
      );
    }

    const cspValues = globalRule.headers.get("content-security-policy") ?? [];
    if (cspValues.length !== 1) {
      errors.push(
        `_headers "/*" must define exactly one Content-Security-Policy header (found ${cspValues.length})`,
      );
    } else {
      const { directives, duplicates } = parseCsp(cspValues[0]);
      for (const dup of duplicates) {
        errors.push(`CSP contains duplicate directive "${dup}"`);
      }

      for (const [dirName, tokens] of directives.entries()) {
        for (const token of tokens) {
          if (token.toLowerCase() === "'unsafe-eval'") {
            errors.push(`CSP directive "${dirName}" forbids 'unsafe-eval'`);
          }
          if (token === "*" || token.includes("*")) {
            errors.push(`CSP directive "${dirName}" forbids wildcard "${token}"`);
          }
        }
      }

      for (const [dirName, requiredTokens] of REQUIRED_CSP_DIRECTIVES.entries()) {
        checkDirectiveExactSet(directives, dirName, requiredTokens, [], errors);
      }

      // Reject any unexpected or policy-relaxing override directive (such as
      // script-src-elem, script-src-attr, style-src-elem, worker-src, etc.).
      for (const [dirName, tokens] of directives.entries()) {
        if (REQUIRED_CSP_DIRECTIVES.has(dirName)) {
          continue;
        }
        if (!OPTIONAL_CSP_ALLOWED_TOKENS.has(dirName)) {
          errors.push(
            `CSP contains disallowed/override directive "${dirName}" (${tokens.join(" ")})`,
          );
          continue;
        }
        const allowed = OPTIONAL_CSP_ALLOWED_TOKENS.get(dirName);
        for (const token of tokens) {
          if (!allowed.has(token)) {
            errors.push(
              `CSP directive "${dirName}" contains unauthorized token "${token}"`,
            );
          }
        }
      }
    }
  }

  // Ensure HTML & manifest entrypoints always revalidate and are never immutable.
  const entryPathsToCheck = [
    ...new Set([
      ...REQUIRED_UNHASHED_ENTRY_PATHS,
      ...(options.actualUnhashedPaths ?? []),
    ]),
  ];
  for (const entryPath of entryPathsToCheck) {
    const ccValues = getEffectiveHeaderValues(rules, entryPath, "cache-control");
    if (ccValues.length === 0) {
      errors.push(`_headers sets no Cache-Control for entrypoint "${entryPath}"`);
      continue;
    }
    if (ccValues.length > 1) {
      errors.push(
        `_headers defines duplicate Cache-Control headers for entrypoint "${entryPath}" (${ccValues.length} matching rules)`,
      );
    }
    for (const cc of ccValues) {
      const res = validateRevalidatingCacheControl(cc);
      if (!res.ok) {
        errors.push(
          `_headers Cache-Control for entrypoint "${entryPath}" is invalid (${res.reason}): ${cc}`,
        );
      }
    }
  }

  // Guard explicitly against broad rules marking unhashed files immutable.
  for (const unhashedPath of NEVER_IMMUTABLE_PATHS) {
    const ccValues = getEffectiveHeaderValues(
      rules,
      unhashedPath,
      "cache-control",
    );
    if (ccValues.some((v) => parseCacheControl(v).directives.has("immutable"))) {
      errors.push(
        `_headers marks unhashed path "${unhashedPath}" as immutable (${ccValues.join(" | ")})`,
      );
    }
  }

  // Ensure hashed assets receive strict immutable long-lived Cache-Control without conflicts.
  const hashedPathsToCheck = [
    ...new Set([
      ...SAMPLE_HASHED_ASSET_PATHS,
      ...(options.actualHashedPaths ?? []),
    ]),
  ];
  for (const assetPath of hashedPathsToCheck) {
    const ccValues = getEffectiveHeaderValues(rules, assetPath, "cache-control");
    if (ccValues.length === 0) {
      errors.push(
        `_headers sets no immutable Cache-Control for hashed asset "${assetPath}"`,
      );
      continue;
    }
    for (const cc of ccValues) {
      const res = validateImmutableCacheControl(cc);
      if (!res.ok) {
        errors.push(
          `_headers Cache-Control for hashed asset "${assetPath}" is invalid (${res.reason}): ${cc}`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    rules,
  };
}

function validateSameOriginManifestUrl(rawValue, fieldName, errors) {
  if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
    errors.push(`manifest.webmanifest "${fieldName}" must be a non-empty string`);
    return null;
  }
  const trimmed = rawValue.trim();
  if (/^\/\//.test(trimmed)) {
    errors.push(
      `manifest.webmanifest "${fieldName}" must not be protocol-relative: ${trimmed}`,
    );
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed, `${KOE_WEB_ORIGIN}/`);
  } catch {
    errors.push(
      `manifest.webmanifest "${fieldName}" is not a valid URL: ${JSON.stringify(rawValue)}`,
    );
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.origin !== KOE_WEB_ORIGIN) {
    errors.push(
      `manifest.webmanifest "${fieldName}" must resolve to same-origin ${KOE_WEB_ORIGIN} (got ${parsed.href})`,
    );
    return null;
  }
  return parsed;
}

/**
 * Validate `manifest.webmanifest` JSON contents (and icon file existence when `siteDir` is provided).
 *
 * @param {string} text
 * @param {{ siteDir?: string }} [options]
 */
export function validateManifest(text, options = {}) {
  const errors = [];
  let manifest = null;

  try {
    manifest = JSON.parse(String(text));
  } catch (err) {
    errors.push(`manifest.webmanifest is invalid JSON: ${err?.message ?? err}`);
    return { ok: false, errors, manifest: null };
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    errors.push("manifest.webmanifest root must be a JSON object");
    return { ok: false, errors, manifest: null };
  }

  if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
    errors.push('manifest.webmanifest missing non-empty "name"');
  }
  if (
    typeof manifest.short_name !== "string" ||
    manifest.short_name.trim().length === 0
  ) {
    errors.push('manifest.webmanifest missing non-empty "short_name"');
  }
  if (manifest.display !== "standalone") {
    errors.push(
      `manifest.webmanifest "display" must be "standalone" (got ${JSON.stringify(manifest.display)})`,
    );
  }

  validateSameOriginManifestUrl(manifest.start_url, "start_url", errors);
  if (manifest.scope !== undefined) {
    validateSameOriginManifestUrl(manifest.scope, "scope", errors);
  }

  if (
    typeof manifest.theme_color !== "string" ||
    !/^#[0-9a-f]{6}$/i.test(manifest.theme_color)
  ) {
    errors.push(
      `manifest.webmanifest "theme_color" must be a #RRGGBB color (got ${JSON.stringify(manifest.theme_color)})`,
    );
  }
  if (
    typeof manifest.background_color !== "string" ||
    !/^#[0-9a-f]{6}$/i.test(manifest.background_color)
  ) {
    errors.push(
      `manifest.webmanifest "background_color" must be a #RRGGBB color (got ${JSON.stringify(manifest.background_color)})`,
    );
  }

  if (manifest.icons !== undefined) {
    if (!Array.isArray(manifest.icons)) {
      errors.push('manifest.webmanifest "icons" must be an array');
    } else {
      for (let i = 0; i < manifest.icons.length; i += 1) {
        const icon = manifest.icons[i];
        if (!icon || typeof icon !== "object" || Array.isArray(icon)) {
          errors.push(`manifest.webmanifest icons[${i}] must be a non-null object`);
          continue;
        }
        const parsedSrc = validateSameOriginManifestUrl(
          icon.src,
          `icons[${i}].src`,
          errors,
        );
        if (
          typeof icon.sizes !== "string" ||
          !/^(?:any|\d+x\d+(?:\s+\d+x\d+)*)$/i.test(icon.sizes.trim())
        ) {
          errors.push(
            `manifest.webmanifest icons[${i}].sizes must be "any" or "<W>x<H>" (got ${JSON.stringify(icon.sizes)})`,
          );
        }
        if (
          typeof icon.type !== "string" ||
          !/^image\/[a-z0-9.+-]+$/i.test(icon.type.trim())
        ) {
          errors.push(
            `manifest.webmanifest icons[${i}].type must be a valid image/* MIME type (got ${JSON.stringify(icon.type)})`,
          );
        }
        if (parsedSrc && options.siteDir) {
          const relPath = decodeURIComponent(parsedSrc.pathname).replace(/^\/+/, "");
          const fullIconPath = path.resolve(options.siteDir, relPath);
          const normSite = path.resolve(options.siteDir);
          if (
            !fullIconPath.startsWith(`${normSite}${path.sep}`) ||
            !fs.existsSync(fullIconPath)
          ) {
            errors.push(
              `manifest.webmanifest icons[${i}].src target file does not exist: ${icon.src}`,
            );
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    manifest,
  };
}

function isAsciiSpace(ch) {
  return (
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"
  );
}

/**
 * Lightweight lexical HTML scanner that properly distinguishes HTML comments
 * (`<!-- ... -->`), raw-text `<script>` / `<style>` bodies, and real start tags
 * with quoted/unquoted attributes.
 *
 * Ensures commented-out `<meta>`, `<link>`, or `<script>` tags are never
 * mistaken for active document elements.
 *
 * @param {string} rawHtml
 */
export function scanHtmlDocument(rawHtml) {
  const html = String(rawHtml).replace(/^\uFEFF/, "");
  const len = html.length;
  let i = 0;
  let hasDoctype = false;
  let sawFirstToken = false;

  const elements = [];
  const scripts = [];

  function findRawEndTag(startIdx, closeTagName) {
    const lowerClose = `</${closeTagName}`;
    let pos = startIdx;
    while (pos < len) {
      const idx = html.indexOf("<", pos);
      if (idx === -1) {
        return { bodyEnd: len, nextIdx: len, closed: false };
      }
      if (
        html.slice(idx, idx + lowerClose.length).toLowerCase() === lowerClose
      ) {
        let after = idx + lowerClose.length;
        const boundary = html[after];
        if (
          boundary === ">" ||
          boundary === "/" ||
          (boundary !== undefined && isAsciiSpace(boundary))
        ) {
          while (after < len && html[after] !== ">") {
            after += 1;
          }
          return {
            bodyEnd: idx,
            nextIdx: after < len ? after + 1 : len,
            closed: after < len,
          };
        }
      }
      pos = idx + 1;
    }
    return { bodyEnd: len, nextIdx: len, closed: false };
  }

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    if (!sawFirstToken) {
      const leading = html.slice(i, lt).trim();
      if (leading.length > 0) {
        sawFirstToken = true;
      }
    }
    i = lt;

    // HTML comment: <!-- ... -->
    if (html.startsWith("<!--", i)) {
      const endComment = html.indexOf("-->", i + 4);
      if (endComment === -1) {
        i = len;
        break;
      }
      i = endComment + 3;
      continue;
    }

    // Doctype / declaration / CDATA / bogus comment: <! ... >
    if (html[i + 1] === "!") {
      const gt = html.indexOf(">", i + 2);
      const declEnd = gt === -1 ? len : gt + 1;
      const decl = html.slice(i, declEnd);
      if (!sawFirstToken) {
        sawFirstToken = true;
        if (/^<!doctype\s+html(?:\s[^>]*)?>$/i.test(decl.trim())) {
          hasDoctype = true;
        }
      }
      i = declEnd;
      continue;
    }

    // Processing instruction: <? ... >
    if (html[i + 1] === "?") {
      const gt = html.indexOf(">", i + 2);
      i = gt === -1 ? len : gt + 1;
      sawFirstToken = true;
      continue;
    }

    // Closing tag: </ ... >
    if (html[i + 1] === "/") {
      const gt = html.indexOf(">", i + 2);
      i = gt === -1 ? len : gt + 1;
      sawFirstToken = true;
      continue;
    }

    // Start tag: <tagName ... >
    const firstChar = html[i + 1];
    if (!firstChar || !/[A-Za-z]/.test(firstChar)) {
      i += 1;
      continue;
    }

    sawFirstToken = true;
    let cursor = i + 1;
    while (cursor < len && /[A-Za-z0-9:_-]/.test(html[cursor])) {
      cursor += 1;
    }
    const tagName = html.slice(i + 1, cursor).toLowerCase();
    const attrs = new Map();

    // Parse attributes up to closing `>`
    while (cursor < len) {
      while (cursor < len && isAsciiSpace(html[cursor])) {
        cursor += 1;
      }
      if (cursor >= len) {
        break;
      }
      if (html[cursor] === ">") {
        cursor += 1;
        break;
      }
      if (html[cursor] === "/" && html[cursor + 1] === ">") {
        cursor += 2;
        break;
      }
      if (html[cursor] === "/") {
        cursor += 1;
        continue;
      }

      const nameStart = cursor;
      while (
        cursor < len &&
        !isAsciiSpace(html[cursor]) &&
        html[cursor] !== "=" &&
        html[cursor] !== ">" &&
        html[cursor] !== "/"
      ) {
        cursor += 1;
      }
      const attrName = html.slice(nameStart, cursor).toLowerCase();
      if (!attrName) {
        cursor += 1;
        continue;
      }

      while (cursor < len && isAsciiSpace(html[cursor])) {
        cursor += 1;
      }

      let attrValue = "";
      if (html[cursor] === "=") {
        cursor += 1;
        while (cursor < len && isAsciiSpace(html[cursor])) {
          cursor += 1;
        }
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          cursor += 1;
          const valStart = cursor;
          const closeQuote = html.indexOf(quote, cursor);
          if (closeQuote === -1) {
            attrValue = html.slice(valStart);
            cursor = len;
          } else {
            attrValue = html.slice(valStart, closeQuote);
            cursor = closeQuote + 1;
          }
        } else {
          const valStart = cursor;
          while (
            cursor < len &&
            !isAsciiSpace(html[cursor]) &&
            html[cursor] !== ">"
          ) {
            cursor += 1;
          }
          attrValue = html.slice(valStart, cursor);
        }
      }

      if (!attrs.has(attrName)) {
        attrs.set(attrName, attrValue);
      }
    }

    elements.push({ tagName, attrs });
    i = cursor;

    if (tagName === "script" || tagName === "style") {
      const rawEnd = findRawEndTag(i, tagName);
      if (tagName === "script") {
        scripts.push({
          attrs,
          body: html.slice(i, rawEnd.bodyEnd),
          closed: rawEnd.closed,
        });
      }
      i = rawEnd.nextIdx;
    }
  }

  return { hasDoctype, elements, scripts };
}

function resolveLocalAsset(siteDir, refPath, label, errors) {
  if (typeof refPath !== "string" || refPath.trim().length === 0) {
    errors.push(`index.html ${label} reference is empty`);
    return null;
  }
  const trimmed = refPath.trim();
  if (isExternalUrl(trimmed)) {
    errors.push(`index.html ${label} must not reference external URL: ${trimmed}`);
    return null;
  }
  const cleanRef = trimmed.split(/[?#]/)[0];
  const normalizedSite = path.resolve(siteDir);
  let realSiteDir;
  try {
    realSiteDir = fs.realpathSync(normalizedSite);
  } catch (err) {
    errors.push(
      `index.html ${label} failed to resolve site directory: ${err?.message ?? err}`,
    );
    return null;
  }
  const fullPath = path.resolve(normalizedSite, cleanRef.replace(/^\/+/, ""));
  const checked = inspectContainedModuleFile(
    normalizedSite,
    realSiteDir,
    fullPath,
  );
  if (!checked.ok) {
    if (checked.reason === "outside_lexical") {
      errors.push(`index.html ${label} escapes site directory: ${trimmed}`);
    } else if (checked.reason === "symlink_escape") {
      errors.push(
        `index.html ${label} references symlink escaping site directory: ${trimmed}`,
      );
    } else if (checked.reason === "directory_symlink") {
      errors.push(
        `index.html ${label} traverses disallowed directory symlink: ${trimmed}`,
      );
    } else if (checked.reason === "broken_symlink") {
      errors.push(`index.html ${label} references broken symlink: ${trimmed}`);
    } else {
      errors.push(`index.html ${label} target does not exist: ${trimmed}`);
    }
    return null;
  }
  return fullPath;
}

/**
 * Extract relative ESM import/export specifiers from a JavaScript module file.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function extractRelativeModuleSpecifiers(source) {
  const specifiers = new Set();
  const text = String(source);

  // 1. Static `import ... from "./..."` and `export ... from "./..."`
  for (const match of text.matchAll(
    /\bfrom\s*(["'])(\.\.?\/[^"'\r\n]+)\1/g,
  )) {
    specifiers.add(match[2]);
  }

  // 2. Side-effect static `import "./..."`
  for (const match of text.matchAll(
    /(?:^|[;{}\r\n])\s*import\s*(["'])(\.\.?\/[^"'\r\n]+)\1/g,
  )) {
    specifiers.add(match[2]);
  }

  // 3. Dynamic `import("./...")`, `import('./...')`, or static ``import(`./...`)``
  //    Ordinary single/double-quoted literals allow `$` (e.g. `./missing$1.js`);
  //    template literals allow `$` except `${` interpolation expressions.
  for (const match of text.matchAll(
    /(?<![.\w$])import\s*\(\s*(["'])(\.\.?\/(?:(?!\1)[^\r\n])+)\1\s*\)/g,
  )) {
    specifiers.add(match[2]);
  }
  for (const match of text.matchAll(
    /(?<![.\w$])import\s*\(\s*`(\.\.?\/(?:(?!\$\{)[^`\r\n])+)`\s*\)/g,
  )) {
    specifiers.add(match[1]);
  }

  // 4. Static relative URLs anchored to `import.meta.url`:
  //    `new URL("./...", import.meta.url)`, `new URL('../...', import.meta.url)`,
  //    or static ``new URL(`./...`, import.meta.url)`` (allowing `$`, excluding `${`).
  for (const match of text.matchAll(
    /\bnew\s+URL\s*\(\s*(["'])(\.\.?\/(?:(?!\1)[^\r\n])+)\1\s*,\s*import\.meta\.url\s*,?\s*\)/g,
  )) {
    specifiers.add(match[2]);
  }
  for (const match of text.matchAll(
    /\bnew\s+URL\s*\(\s*`(\.\.?\/(?:(?!\$\{)[^`\r\n])+)`\s*,\s*import\.meta\.url\s*,?\s*\)/g,
  )) {
    specifiers.add(match[1]);
  }

  return [...specifiers];
}

function isPathInsideDir(dirPath, candidatePath) {
  return (
    candidatePath === dirPath ||
    candidatePath.startsWith(`${dirPath}${path.sep}`)
  );
}

function toSiteRelativePosix(normalizedSite, absPath) {
  return path.relative(normalizedSite, absPath).split(path.sep).join("/");
}

/**
 * Verify that `candidatePath` and every intermediate directory inside `normalizedSite`
 * resolve strictly within `realSiteDir` (rejecting escaping symlinks, directory
 * symlinks / symlink cycles, and broken links).
 *
 * @param {string} normalizedSite
 * @param {string} realSiteDir
 * @param {string} candidatePath
 */
function inspectContainedModuleFile(normalizedSite, realSiteDir, candidatePath) {
  if (!isPathInsideDir(normalizedSite, candidatePath)) {
    return { ok: false, reason: "outside_lexical" };
  }

  // Check every intermediate directory segment inside siteDir first so escaping
  // or cyclic directory symlinks (e.g. `loop -> ..` or `sub -> outside`) are
  // always rejected even before checking the leaf file.
  const relSegments = path
    .relative(normalizedSite, candidatePath)
    .split(path.sep)
    .filter(Boolean);
  let cursor = normalizedSite;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    cursor = path.join(cursor, relSegments[i]);
    let segLstat;
    try {
      segLstat = fs.lstatSync(cursor);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { ok: false, reason: "missing" };
      }
      return {
        ok: false,
        reason: "unreadable",
        detail: err?.message ?? String(err),
      };
    }
    if (segLstat.isSymbolicLink()) {
      let realSeg;
      try {
        realSeg = fs.realpathSync(cursor);
      } catch {
        return { ok: false, reason: "broken_symlink" };
      }
      if (!isPathInsideDir(realSiteDir, realSeg)) {
        return { ok: false, reason: "symlink_escape" };
      }
      // Disallow in-site directory symlinks to prevent alias cycles like `loop -> ..`.
      return { ok: false, reason: "directory_symlink" };
    }
    if (!segLstat.isDirectory()) {
      return { ok: false, reason: "missing" };
    }
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidatePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "unreadable", detail: err?.message ?? String(err) };
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(candidatePath);
  } catch {
    return {
      ok: false,
      reason: lstat.isSymbolicLink() ? "broken_symlink" : "missing",
    };
  }
  if (!isPathInsideDir(realSiteDir, realTarget)) {
    return { ok: false, reason: "symlink_escape" };
  }

  let targetStat;
  try {
    targetStat = fs.statSync(realTarget);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!targetStat.isFile()) {
    return { ok: false, reason: "not_a_file" };
  }

  return { ok: true, realTarget };
}

/**
 * Traverse all relative ESM imports reachable from the given entry JS files and
 * verify every referenced module exists inside `siteDir` without escaping via symlinks.
 * Deduplicates by normalized site-relative module URL path so symlinked file aliases
 * at distinct URLs (e.g. `a/mod.js` and `b/mod.js -> ../a/mod.js`) each validate
 * relative dependencies against their own module URL directory.
 *
 * @param {string} siteDir
 * @param {string[]} entryFilePaths
 * @param {string[]} errors
 */
export function verifyModuleDependencyGraph(siteDir, entryFilePaths, errors) {
  const normalizedSite = path.resolve(siteDir);
  let realSiteDir;
  try {
    realSiteDir = fs.realpathSync(normalizedSite);
  } catch (err) {
    errors.push(
      `Unable to resolve site directory "${normalizedSite}": ${err?.message ?? err}`,
    );
    return new Set();
  }

  const visited = new Set();
  const queue = [];
  const resolvedRelativePaths = new Set();

  for (const entryPath of entryFilePaths) {
    if (!entryPath) continue;
    const abs = path.resolve(entryPath);
    const checked = inspectContainedModuleFile(normalizedSite, realSiteDir, abs);
    if (!checked.ok) {
      if (checked.reason === "symlink_escape" || checked.reason === "outside_lexical") {
        errors.push(`Entry module escapes site directory: "${entryPath}"`);
      } else if (checked.reason === "directory_symlink") {
        errors.push(
          `Entry module traverses disallowed directory symlink: "${entryPath}"`,
        );
      } else if (checked.reason === "broken_symlink") {
        errors.push(`Entry module is a broken symlink: "${entryPath}"`);
      } else {
        errors.push(
          `Missing or invalid entry module (${checked.reason}): "${entryPath}"`,
        );
      }
      continue;
    }
    const entryRel = toSiteRelativePosix(normalizedSite, abs);
    if (!visited.has(entryRel)) {
      visited.add(entryRel);
      queue.push(abs);
    }
  }

  while (queue.length > 0) {
    const currentFile = queue.shift();
    const relFromSite = toSiteRelativePosix(normalizedSite, currentFile);
    resolvedRelativePaths.add(relFromSite);

    let code;
    try {
      code = fs.readFileSync(currentFile, "utf8");
    } catch (err) {
      errors.push(`Unable to read module ${relFromSite}: ${err?.message ?? err}`);
      continue;
    }

    const specifiers = extractRelativeModuleSpecifiers(code);
    for (const spec of specifiers) {
      const cleanSpec = spec.split(/[?#]/)[0];
      const targetPath = path.resolve(path.dirname(currentFile), cleanSpec);
      const checked = inspectContainedModuleFile(
        normalizedSite,
        realSiteDir,
        targetPath,
      );
      if (!checked.ok) {
        if (checked.reason === "outside_lexical") {
          errors.push(
            `Module "${relFromSite}" imports path outside site directory: "${spec}"`,
          );
        } else if (checked.reason === "symlink_escape") {
          errors.push(
            `Module "${relFromSite}" references symlink escaping site directory: "${spec}"`,
          );
        } else if (checked.reason === "directory_symlink") {
          errors.push(
            `Module "${relFromSite}" traverses disallowed directory symlink: "${spec}"`,
          );
        } else if (checked.reason === "broken_symlink") {
          errors.push(
            `Module "${relFromSite}" references broken symlink: "${spec}"`,
          );
        } else {
          errors.push(
            `Missing runtime dependency imported by "${relFromSite}": "${spec}"`,
          );
        }
        continue;
      }
      const targetRel = toSiteRelativePosix(normalizedSite, targetPath);
      resolvedRelativePaths.add(targetRel);
      if (
        (targetPath.endsWith(".js") || targetPath.endsWith(".mjs")) &&
        !visited.has(targetRel)
      ) {
        visited.add(targetRel);
        queue.push(targetPath);
      }
    }
  }

  return resolvedRelativePaths;
}

/**
 * Validate `index.html` for iOS PWA metadata, mandatory meta CSP, local-only assets,
 * `nsh-start` module bootstrap, `#nsh-app` payload, MediaSession `web.host` wiring,
 * and reachable ESM dependency graph integrity.
 *
 * @param {string} html
 * @param {string} siteDir
 */
export function validateIndexHtml(html, siteDir) {
  const errors = [];
  let appConfig = null;
  const entryModulePaths = [];
  const scanned = scanHtmlDocument(html);

  if (!scanned.hasDoctype) {
    errors.push("index.html must start with <!doctype html>");
  }

  // Reject inline event handlers (`onclick=`, `onload=`, etc.) and `javascript:` URLs
  // on any real parsed HTML element (ignoring HTML comments and JSON script bodies).
  const urlAttrNames = new Set([
    "href",
    "src",
    "action",
    "formaction",
    "xlink:href",
    "data",
    "poster",
  ]);
  for (const el of scanned.elements) {
    for (const [attrName, attrVal] of el.attrs.entries()) {
      if (/^on[a-z]+$/.test(attrName)) {
        errors.push(
          `index.html <${el.tagName}> must not contain inline event handler "${attrName}" (violates CSP)`,
        );
      }
      if (
        urlAttrNames.has(attrName) &&
        /^\s*javascript:/i.test(attrVal)
      ) {
        errors.push(
          `index.html <${el.tagName} ${attrName}> must not contain "javascript:" URL`,
        );
      }
    }
  }

  // Inspect all real (non-commented) <meta> tags.
  const metas = scanned.elements
    .filter((el) => el.tagName === "meta")
    .map((el) => el.attrs);

  const findMetaByName = (name) =>
    metas.filter((m) => (m.get("name") ?? "").toLowerCase() === name);

  const viewportMeta = findMetaByName("viewport")[0];
  if (
    !viewportMeta ||
    !/viewport-fit\s*=\s*cover/i.test(viewportMeta.get("content") ?? "")
  ) {
    errors.push("index.html viewport meta must include viewport-fit=cover");
  }

  const iosCapable = findMetaByName("apple-mobile-web-app-capable")[0];
  if (!iosCapable || (iosCapable.get("content") ?? "").toLowerCase() !== "yes") {
    errors.push(
      'index.html must include <meta name="apple-mobile-web-app-capable" content="yes">',
    );
  }

  const iosStatusBar = findMetaByName("apple-mobile-web-app-status-bar-style")[0];
  if (!iosStatusBar || !(iosStatusBar.get("content") ?? "").trim()) {
    errors.push(
      'index.html must include <meta name="apple-mobile-web-app-status-bar-style">',
    );
  }

  const iosTitle = findMetaByName("apple-mobile-web-app-title")[0];
  if (!iosTitle || (iosTitle.get("content") ?? "").trim() !== "koe") {
    errors.push(
      'index.html must include <meta name="apple-mobile-web-app-title" content="koe">',
    );
  }

  const themeColors = findMetaByName("theme-color");
  const hasPaperLight = themeColors.some(
    (m) =>
      (m.get("content") ?? "").toUpperCase() === "#F8F8F7" &&
      /prefers-color-scheme:\s*light/i.test(m.get("media") ?? ""),
  );
  const hasInkDark = themeColors.some(
    (m) =>
      (m.get("content") ?? "").toUpperCase() === "#131318" &&
      /prefers-color-scheme:\s*dark/i.test(m.get("media") ?? ""),
  );
  if (!hasPaperLight) {
    errors.push(
      'index.html must include Paper light theme-color (#F8F8F7) for prefers-color-scheme: light',
    );
  }
  if (!hasInkDark) {
    errors.push(
      'index.html must include Ink dark theme-color (#131318) for prefers-color-scheme: dark',
    );
  }

  // Require HTTPS-only <meta http-equiv="Content-Security-Policy"> matching allowed origins.
  const metaCsp = metas.find(
    (m) =>
      (m.get("http-equiv") ?? "").toLowerCase() === "content-security-policy",
  );
  if (!metaCsp || !(metaCsp.get("content") ?? "").trim()) {
    errors.push(
      'index.html must include <meta http-equiv="Content-Security-Policy"> restricting connect-src to HTTPS origins',
    );
  } else {
    const cspText = metaCsp.get("content") ?? "";
    if (
      /(?:http:\/\/|ws:\/\/|wss:\/\/|\*|'unsafe-eval'|'unsafe-inline')/i.test(
        cspText,
      )
    ) {
      errors.push(
        `index.html <meta http-equiv="Content-Security-Policy"> contains disallowed token/scheme: ${cspText}`,
      );
    }
    const { directives: metaDirectives, duplicates } = parseCsp(cspText);
    for (const dup of duplicates) {
      errors.push(`index.html meta CSP contains duplicate directive "${dup}"`);
    }
    checkDirectiveExactSet(
      metaDirectives,
      "connect-src",
      ["'self'", ...ALLOWED_CONNECT_ORIGINS],
      [],
      errors,
    );
    for (const dirName of metaDirectives.keys()) {
      if (dirName !== "connect-src") {
        errors.push(
          `index.html meta CSP contains unexpected directive "${dirName}"`,
        );
      }
    }
  }

  // Inspect all real (non-commented) <link> tags; require a manifest link with valid href.
  let hasValidManifestLink = false;
  for (const el of scanned.elements) {
    if (el.tagName !== "link") continue;
    const attrs = el.attrs;
    const rel = (attrs.get("rel") ?? "").toLowerCase();
    const hasHrefAttr = attrs.has("href");
    const href = attrs.get("href");

    if (rel === "manifest") {
      if (!hasHrefAttr || !(href ?? "").trim()) {
        errors.push(
          'index.html <link rel="manifest"> is missing a non-empty href attribute',
        );
      } else {
        const resolved = resolveLocalAsset(
          siteDir,
          href,
          '<link rel="manifest">',
          errors,
        );
        if (resolved) {
          const expectedManifest = path.resolve(siteDir, "manifest.webmanifest");
          if (resolved !== expectedManifest) {
            errors.push(
              `index.html <link rel="manifest"> must point to manifest.webmanifest (got ${href})`,
            );
          } else {
            hasValidManifestLink = true;
          }
        }
      }
      continue;
    }

    if (hasHrefAttr) {
      resolveLocalAsset(siteDir, href, `<link rel="${rel}">`, errors);
    }
  }
  if (!hasValidManifestLink) {
    errors.push(
      'index.html must include a valid <link rel="manifest" href="./manifest.webmanifest">',
    );
  }

  // Inspect all real (non-commented) <script> tags: forbid executable inline scripts
  // and verify nsh-start module + #nsh-app + #nsh-fetch.
  let hasNshApp = false;
  let hasNshFetch = false;
  let hasStartModuleScript = false;

  for (const script of scanned.scripts) {
    const { attrs, body, closed } = script;
    const hasSrc = attrs.has("src");
    const src = attrs.get("src");
    const type = (attrs.get("type") ?? "").toLowerCase();
    const id = attrs.get("id") ?? "";

    if (!closed) {
      errors.push("index.html contains an unclosed <script> tag");
    }

    if (hasSrc) {
      const resolved = resolveLocalAsset(siteDir, src, "<script src>", errors);
      if (body.trim().length > 0) {
        errors.push(
          `index.html <script src="${src}"> must not also contain inline body`,
        );
      }
      if (resolved) {
        if (type === "module") {
          entryModulePaths.push(resolved);
          if (/^nsh-start\.[0-9a-f]{8,16}\.js$/i.test(path.basename(resolved))) {
            hasStartModuleScript = true;
          }
        }
      }
      continue;
    }

    if (type !== "application/json") {
      errors.push(
        `index.html contains executable inline <script${type ? ` type="${type}"` : ""}> which violates strict script-src CSP`,
      );
      continue;
    }

    if (id === "nsh-app") {
      hasNshApp = true;
      try {
        appConfig = JSON.parse(body);
      } catch (err) {
        errors.push(`index.html #nsh-app JSON is invalid: ${err?.message ?? err}`);
      }
    } else if (id === "nsh-fetch") {
      hasNshFetch = true;
      try {
        const list = JSON.parse(body);
        if (!Array.isArray(list) || list.length === 0) {
          errors.push("index.html #nsh-fetch must be a non-empty JSON array");
        } else {
          for (const item of list) {
            resolveLocalAsset(siteDir, item, "#nsh-fetch entry", errors);
          }
        }
      } catch (err) {
        errors.push(`index.html #nsh-fetch JSON is invalid: ${err?.message ?? err}`);
      }
    }
  }

  if (!hasStartModuleScript) {
    errors.push(
      'index.html is missing <script type="module" src="nsh-start.<hash>.js"> bootstrap script',
    );
  }
  if (!hasNshApp) {
    errors.push(
      'index.html is missing <script type="application/json" id="nsh-app">',
    );
  }
  if (!hasNshFetch) {
    errors.push(
      'index.html is missing <script type="application/json" id="nsh-fetch">',
    );
  }

  if (
    hasNshApp &&
    (!appConfig || typeof appConfig !== "object" || Array.isArray(appConfig))
  ) {
    errors.push("index.html #nsh-app JSON must be a non-null object");
    appConfig = null;
  }

  const requiredJaAssetUrlPaths = [];
  if (appConfig) {
    for (const key of ["wasm", "code", "runtime", "host"]) {
      if (typeof appConfig[key] !== "string" || !appConfig[key].trim()) {
        errors.push(
          `index.html #nsh-app is missing required "${key}" asset reference`,
        );
      } else {
        const resolved = resolveLocalAsset(
          siteDir,
          appConfig[key],
          `#nsh-app.${key}`,
          errors,
        );
        if (resolved && key !== "wasm") {
          entryModulePaths.push(resolved);
        }
        if (key === "host" && resolved) {
          const hostSource = fs.readFileSync(resolved, "utf8");
          if (
            !/\bexport\s+(?:async\s+)?function\s+createHost\b/.test(hostSource)
          ) {
            errors.push(
              `MediaSession host module (${appConfig.host}) does not export createHost()`,
            );
          }
          if (!/mediaSession/.test(hostSource)) {
            errors.push(
              `MediaSession host module (${appConfig.host}) does not wire navigator.mediaSession`,
            );
          }
        }
      }
    }
    if (
      !appConfig.assets ||
      typeof appConfig.assets !== "object" ||
      Array.isArray(appConfig.assets)
    ) {
      errors.push(
        `index.html #nsh-app.assets must be a non-null plain object mapping all ${REQUIRED_JA_ASSET_ENTRIES.length} required JA audio assets`,
      );
    } else {
      const normalizedSite = path.resolve(siteDir);
      const resolvedAssets = new Map();
      for (const [assetKey, assetPath] of Object.entries(appConfig.assets)) {
        const resolved = resolveLocalAsset(
          siteDir,
          assetPath,
          `#nsh-app.assets.${assetKey}`,
          errors,
        );
        if (resolved) {
          resolvedAssets.set(assetKey, {
            raw: String(assetPath).trim(),
            resolved,
          });
        }
      }

      for (const req of REQUIRED_JA_ASSET_ENTRIES) {
        if (!Object.prototype.hasOwnProperty.call(appConfig.assets, req.assetKey)) {
          errors.push(
            `index.html #nsh-app.assets is missing required JA audio mapping "${req.assetKey}"`,
          );
          continue;
        }
        const entry = resolvedAssets.get(req.assetKey);
        if (!entry) {
          continue;
        }
        if (/[?#]/.test(entry.raw)) {
          errors.push(
            `index.html #nsh-app.assets.${req.assetKey} must not include query or hash fragments: ${entry.raw}`,
          );
          continue;
        }
        let lstat;
        try {
          lstat = fs.lstatSync(entry.resolved);
        } catch (err) {
          errors.push(
            `index.html #nsh-app.assets.${req.assetKey} could not stat target: ${err?.message ?? err}`,
          );
          continue;
        }
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          errors.push(
            `index.html #nsh-app.assets.${req.assetKey} must target a regular file (not a symlink): ${entry.raw}`,
          );
          continue;
        }
        if (lstat.size <= 0) {
          errors.push(
            `index.html #nsh-app.assets.${req.assetKey} target file must be non-empty: ${entry.raw}`,
          );
          continue;
        }
        const urlPath = `/${toSiteRelativePosix(normalizedSite, entry.resolved)}`;
        if (!req.hashedUrlPattern.test(urlPath)) {
          errors.push(
            `index.html #nsh-app.assets.${req.assetKey} must map to a hashed JA .m4a path under /assets/assets/ja/${req.group}/ (got "${urlPath}")`,
          );
          continue;
        }
        requiredJaAssetUrlPaths.push(urlPath);
      }
    }
    if (appConfig.data && typeof appConfig.data === "object") {
      for (const [dataKey, dataPath] of Object.entries(appConfig.data)) {
        resolveLocalAsset(siteDir, dataPath, `#nsh-app.data.${dataKey}`, errors);
      }
    }
    if (appConfig.chunks && typeof appConfig.chunks === "object") {
      for (const [chunkKey, chunkPath] of Object.entries(appConfig.chunks)) {
        const resolved = resolveLocalAsset(
          siteDir,
          chunkPath,
          `#nsh-app.chunks.${chunkKey}`,
          errors,
        );
        if (resolved) entryModulePaths.push(resolved);
      }
    }
    if (appConfig.sides && typeof appConfig.sides === "object") {
      for (const [sideKey, sideInfo] of Object.entries(appConfig.sides)) {
        if (sideInfo && typeof sideInfo.url === "string") {
          const resolved = resolveLocalAsset(
            siteDir,
            sideInfo.url,
            `#nsh-app.sides.${sideKey}`,
            errors,
          );
          if (resolved) entryModulePaths.push(resolved);
        }
      }
    }
  }

  // Verify the actual ESM runtime dependency graph reachable from entry modules.
  const reachableModules = verifyModuleDependencyGraph(
    siteDir,
    entryModulePaths,
    errors,
  );
  if (appConfig) {
    const hasFacade = [...reachableModules].some((p) =>
      /^facades\/[^/]+\.[0-9a-f]{8,16}\.js$/i.test(p),
    );
    const hasBrowserRuntime = [...reachableModules].some((p) =>
      /^browser\.[0-9a-f]{8,16}\/runtime\.js$/i.test(p),
    );
    if (!hasFacade) {
      errors.push(
        "Runtime module graph resolved no facades/*.<hash>.js modules from app bundle",
      );
    }
    if (!hasBrowserRuntime) {
      errors.push(
        "Runtime module graph resolved no browser.<hash>/runtime.js module from nsh runtime",
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    appConfig,
    reachableModules: [...reachableModules],
    requiredJaAssetUrlPaths,
  };
}

function collectActualSiteAssetPaths(siteDir) {
  const actualHashedPaths = [];
  const actualUnhashedPaths = [];

  function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (
        entry.name === "_headers" ||
        entry.name.endsWith(".br") ||
        entry.name.endsWith(".gz")
      ) {
        continue;
      }
      const urlPath = `/${rel}`;
      if (entry.name === "index.html" || entry.name === "manifest.webmanifest") {
        actualUnhashedPaths.push(urlPath);
      } else if (
        /\.[0-9a-f]{8,16}\.(?:js|wasm|css|bin|m4a)$/i.test(entry.name) ||
        /^\/browser\.[0-9a-f]{8,16}\//i.test(urlPath)
      ) {
        actualHashedPaths.push(urlPath);
      }
    }
  }

  walk(siteDir, "");
  return { actualHashedPaths, actualUnhashedPaths };
}

/**
 * Run complete deterministic verification of a built koe Web PWA output directory.
 *
 * @param {string} siteDir
 */
export function verifyWebDir(siteDir) {
  const resolvedDir = path.resolve(siteDir);
  const errors = [];

  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return {
      ok: false,
      errors: [`Web output directory does not exist: ${resolvedDir}`],
      summary: null,
    };
  }

  const indexPath = path.join(resolvedDir, "index.html");
  const headersPath = path.join(resolvedDir, "_headers");
  const manifestPath = path.join(resolvedDir, "manifest.webmanifest");

  for (const [label, filePath] of [
    ["index.html", indexPath],
    ["_headers", headersPath],
    ["manifest.webmanifest", manifestPath],
  ]) {
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing required core file: ${label}`);
    }
  }

  const topEntries = fs.readdirSync(resolvedDir);
  const requiredHashedPatterns = [
    ["app.<hash>.js", /^app\.[0-9a-f]{8,16}\.js$/i],
    ["host.<hash>.js (MediaSession web.host)", /^host\.[0-9a-f]{8,16}\.js$/i],
    ["nsh.<hash>.js", /^nsh\.[0-9a-f]{8,16}\.js$/i],
    ["nsh.<hash>.wasm", /^nsh\.[0-9a-f]{8,16}\.wasm$/i],
    ["nsh-start.<hash>.js", /^nsh-start\.[0-9a-f]{8,16}\.js$/i],
    ["nsh-prefetch.<hash>.js", /^nsh-prefetch\.[0-9a-f]{8,16}\.js$/i],
    ["nsh-page.<hash>.css", /^nsh-page\.[0-9a-f]{8,16}\.css$/i],
  ];
  for (const [label, regex] of requiredHashedPatterns) {
    if (!topEntries.some((name) => regex.test(name))) {
      errors.push(`Missing required NSH hashed artifact: ${label}`);
    }
  }

  let appConfig = null;
  let reachableModuleCount = 0;
  let requiredJaAssetUrlPaths = [];
  if (fs.existsSync(indexPath)) {
    const htmlBuf = fs.readFileSync(indexPath);
    const htmlText = htmlBuf.toString("utf8");
    const htmlResult = validateIndexHtml(htmlText, resolvedDir);
    errors.push(...htmlResult.errors);
    appConfig = htmlResult.appConfig;
    reachableModuleCount = htmlResult.reachableModules.length;
    requiredJaAssetUrlPaths = htmlResult.requiredJaAssetUrlPaths;

    // Require precompressed index.html.gz and index.html.br to exist and stay byte-identical.
    const gzPath = `${indexPath}.gz`;
    if (!fs.existsSync(gzPath) || !fs.statSync(gzPath).isFile()) {
      errors.push("Missing required precompressed variant: index.html.gz");
    } else {
      try {
        const unzipped = gunzipSync(fs.readFileSync(gzPath));
        if (!unzipped.equals(htmlBuf)) {
          errors.push("index.html.gz is out of sync with index.html");
        }
      } catch (err) {
        errors.push(
          `index.html.gz could not be decompressed: ${err?.message ?? err}`,
        );
      }
    }
    const brPath = `${indexPath}.br`;
    if (!fs.existsSync(brPath) || !fs.statSync(brPath).isFile()) {
      errors.push("Missing required precompressed variant: index.html.br");
    } else {
      try {
        const unbrotli = brotliDecompressSync(fs.readFileSync(brPath));
        if (!unbrotli.equals(htmlBuf)) {
          errors.push("index.html.br is out of sync with index.html");
        }
      } catch (err) {
        errors.push(
          `index.html.br could not be decompressed: ${err?.message ?? err}`,
        );
      }
    }
  }

  const { actualHashedPaths, actualUnhashedPaths } =
    collectActualSiteAssetPaths(resolvedDir);
  const allHashedPaths = [
    ...new Set([...actualHashedPaths, ...requiredJaAssetUrlPaths]),
  ];

  if (fs.existsSync(headersPath)) {
    const headersText = fs.readFileSync(headersPath, "utf8");
    const headersResult = validateHeaders(headersText, {
      actualHashedPaths: allHashedPaths,
      actualUnhashedPaths,
    });
    errors.push(...headersResult.errors);
  }

  if (fs.existsSync(manifestPath)) {
    const manifestText = fs.readFileSync(manifestPath, "utf8");
    const manifestResult = validateManifest(manifestText, {
      siteDir: resolvedDir,
    });
    errors.push(...manifestResult.errors);
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      siteDir: resolvedDir,
      hashedAssetCount: actualHashedPaths.length,
      reachableModuleCount,
      hostModule: appConfig?.host ?? null,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(
      "Usage: node scripts/web/verify-web.mjs [dir]\n\nDefaults to dist/koe.",
    );
    return;
  }
  const targetDir = args[0]
    ? path.resolve(args[0])
    : path.join(REPO_ROOT, "dist", "koe");
  const result = verifyWebDir(targetDir);

  if (!result.ok) {
    console.error(
      `✗ Web PWA verification failed for ${targetDir} (${result.errors.length} error${result.errors.length === 1 ? "" : "s"}):`,
    );
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `✓ Verified koe Web PWA in ${result.summary.siteDir} (${result.summary.hashedAssetCount} hashed assets, ${result.summary.reachableModuleCount} reachable JS modules, host: ${result.summary.hostModule})`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  main();
}
