#!/usr/bin/env node
/**
 * Deterministic verifier for koe's built Web PWA directory (`dist/koe/`).
 *
 * Validates:
 * 1. Core NSH web outputs + MediaSession `web.host` module + `_headers` + `manifest.webmanifest`.
 * 2. `index.html` local-only references, iOS PWA meta tags, Paper/Ink theme-colors,
 *    manifest link, MediaSession host wiring, CSP compatibility (zero inline executable
 *    scripts, zero external URLs, zero inline event handlers), and `.gz`/`.br` parity.
 * 3. `_headers` syntax, strict CSP (WASM allowed without `'unsafe-eval'` or `*`,
 *    exact allowed origins), security headers (`nosniff`, `Referrer-Policy`,
 *    `frame-ancestors 'none'`), no-cache/must-revalidate on HTML & manifest,
 *    and `immutable` strictly scoped to content-hashed assets (never entrypoints).
 * 4. `manifest.webmanifest` JSON schema & standalone PWA fields.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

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
];

function isExternalUrl(value) {
  return /^(?:https?:|wss?:|\/\/|data:|javascript:)/i.test(
    String(value ?? "").trim(),
  );
}

/**
 * Match a Cloudflare Pages `_headers` path pattern against a normalized request path.
 * Supports `*` splats and `:placeholder` segments.
 *
 * @param {string} pattern
 * @param {string} requestPath
 */
export function matchesPagesPattern(pattern, requestPath) {
  let regexStr = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      regexStr += ".*";
    } else if (ch === ":") {
      let j = i + 1;
      while (j < pattern.length && /[A-Za-z0-9_]/.test(pattern[j])) {
        j += 1;
      }
      if (j > i + 1) {
        regexStr += "[^/]+";
        i = j - 1;
      } else {
        regexStr += ":";
      }
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(requestPath);
}

/**
 * Parse a Cloudflare Pages `_headers` file into structured rules + syntax errors.
 *
 * @param {string} text
 */
export function parseHeadersFile(text) {
  const rules = [];
  const errors = [];
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  let currentRule = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const raw = lines[idx];
    const trimmed = raw.trim();

    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const isIndented = /^[ \t]/.test(raw);
    if (!isIndented) {
      if (!trimmed.startsWith("/")) {
        errors.push(
          `_headers:${lineNum}: path rule must start with '/' (got "${trimmed}")`,
        );
        currentRule = null;
        continue;
      }
      if (/\s/.test(trimmed)) {
        errors.push(
          `_headers:${lineNum}: path rule must not contain whitespace (got "${trimmed}")`,
        );
        currentRule = null;
        continue;
      }
      currentRule = {
        path: trimmed,
        line: lineNum,
        headers: new Map(),
      };
      rules.push(currentRule);
      continue;
    }

    if (!currentRule) {
      errors.push(`_headers:${lineNum}: header line appears before any path rule`);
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
 * Parse a Content-Security-Policy header string into a Map<directive, tokens[]>.
 *
 * @param {string} cspValue
 */
export function parseCsp(cspValue) {
  const directives = new Map();
  const segments = String(cspValue)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    const values = tokens.slice(1);
    if (!directives.has(name)) {
      directives.set(name, values);
    }
  }

  return directives;
}

function getEffectiveHeaderValues(rules, requestPath, headerNameLower) {
  const values = [];
  for (const rule of rules) {
    if (matchesPagesPattern(rule.path, requestPath)) {
      const list = rule.headers.get(headerNameLower);
      if (list) {
        values.push(...list);
      }
    }
  }
  return values;
}

function isRevalidatingCacheControl(value) {
  const lower = String(value).toLowerCase();
  if (lower.includes("immutable")) {
    return false;
  }
  if (lower.includes("no-cache")) {
    return true;
  }
  return /\bmax-age=0\b/.test(lower) && /\bmust-revalidate\b/.test(lower);
}

function isImmutableCacheControl(value) {
  const lower = String(value).toLowerCase();
  if (!/\bimmutable\b/.test(lower)) {
    return false;
  }
  const maxAgeMatch = /\bmax-age=(\d+)\b/.exec(lower);
  if (!maxAgeMatch) {
    return false;
  }
  return Number(maxAgeMatch[1]) >= 31536000;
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
      const cspRaw = cspValues[0];
      const directives = parseCsp(cspRaw);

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

      checkDirectiveExactSet(directives, "default-src", ["'self'"], [], errors);
      checkDirectiveExactSet(
        directives,
        "script-src",
        ["'self'", "'wasm-unsafe-eval'"],
        [],
        errors,
      );
      checkDirectiveExactSet(
        directives,
        "connect-src",
        ["'self'", ...ALLOWED_CONNECT_ORIGINS],
        [],
        errors,
      );
      checkDirectiveExactSet(
        directives,
        "media-src",
        ["'self'", ...ALLOWED_MEDIA_ORIGINS, "blob:", "data:"],
        [],
        errors,
      );
      checkDirectiveExactSet(
        directives,
        "img-src",
        ["'self'", "blob:", "data:"],
        [],
        errors,
      );
      checkDirectiveExactSet(
        directives,
        "style-src",
        ["'self'", "'unsafe-inline'"],
        [],
        errors,
      );
      checkDirectiveExactSet(directives, "object-src", ["'none'"], [], errors);
      checkDirectiveExactSet(directives, "base-uri", ["'self'"], [], errors);
      checkDirectiveExactSet(
        directives,
        "frame-ancestors",
        ["'none'"],
        [],
        errors,
      );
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
    if (ccValues.some((v) => /\bimmutable\b/i.test(v))) {
      errors.push(
        `_headers must never mark unhashed entrypoint "${entryPath}" as immutable`,
      );
    }
    if (!ccValues.every(isRevalidatingCacheControl)) {
      errors.push(
        `_headers Cache-Control for "${entryPath}" must require revalidation (no-cache or max-age=0, must-revalidate), got: ${ccValues.join(" | ")}`,
      );
    }
  }

  // Guard explicitly against broad rules (e.g. `/*.js` or `/*`) marking unhashed files immutable.
  for (const unhashedPath of NEVER_IMMUTABLE_PATHS) {
    const ccValues = getEffectiveHeaderValues(
      rules,
      unhashedPath,
      "cache-control",
    );
    if (ccValues.some((v) => /\bimmutable\b/i.test(v))) {
      errors.push(
        `_headers marks unhashed path "${unhashedPath}" as immutable (${ccValues.join(" | ")})`,
      );
    }
  }

  // Ensure hashed assets receive immutable long-lived Cache-Control without conflicts.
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
    if (!ccValues.every(isImmutableCacheControl)) {
      errors.push(
        `_headers Cache-Control for hashed asset "${assetPath}" must be long-lived immutable (>= 1y), got: ${ccValues.join(" | ")}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    rules,
  };
}

/**
 * Validate `manifest.webmanifest` JSON contents.
 *
 * @param {string} text
 */
export function validateManifest(text) {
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
  if (
    typeof manifest.start_url !== "string" ||
    manifest.start_url.trim().length === 0 ||
    isExternalUrl(manifest.start_url)
  ) {
    errors.push(
      `manifest.webmanifest "start_url" must be a local path (got ${JSON.stringify(manifest.start_url)})`,
    );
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
      for (const icon of manifest.icons) {
        if (icon && typeof icon.src === "string" && isExternalUrl(icon.src)) {
          errors.push(
            `manifest.webmanifest icon must not reference external URL: ${icon.src}`,
          );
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

function parseAttributes(tagOpen) {
  const attrs = new Map();
  const attrRegex =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip the tag name itself
  const spaceIdx = tagOpen.search(/\s/);
  if (spaceIdx === -1) return attrs;
  const body = tagOpen.slice(spaceIdx);
  let match;
  while ((match = attrRegex.exec(body)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(name, value);
  }
  return attrs;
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
  const fullPath = path.resolve(siteDir, cleanRef.replace(/^\/+/, ""));
  const normalizedSite = path.resolve(siteDir);
  if (
    fullPath !== normalizedSite &&
    !fullPath.startsWith(`${normalizedSite}${path.sep}`)
  ) {
    errors.push(`index.html ${label} escapes site directory: ${trimmed}`);
    return null;
  }
  if (!fs.existsSync(fullPath)) {
    errors.push(`index.html ${label} target does not exist: ${trimmed}`);
    return null;
  }
  return fullPath;
}

/**
 * Validate `index.html` for iOS PWA metadata, local-only assets, CSP compliance,
 * and MediaSession `web.host` wiring.
 *
 * @param {string} html
 * @param {string} siteDir
 */
export function validateIndexHtml(html, siteDir) {
  const errors = [];
  let appConfig = null;
  const content = String(html);

  if (!/^\s*<!doctype\s+html>/i.test(content)) {
    errors.push("index.html must start with <!doctype html>");
  }

  // Reject inline event handlers (`onclick=`, `onload=`, etc.) and `javascript:` URLs
  // outside JSON data blocks (`<script type="application/json">`).
  const htmlWithoutJsonScripts = content.replace(
    /<script\b[^>]*type=["']application\/json["'][^>]*>[\s\S]*?<\/script>/gi,
    "",
  );
  if (/\s+on[a-z]+\s*=/i.test(htmlWithoutJsonScripts)) {
    errors.push("index.html must not contain inline event handlers (violates CSP)");
  }
  if (/\bjavascript:/i.test(htmlWithoutJsonScripts)) {
    errors.push('index.html must not contain "javascript:" URLs');
  }

  // Inspect all <meta> tags.
  const metas = [];
  for (const match of content.matchAll(/<meta\b[^>]*>/gi)) {
    metas.push(parseAttributes(match[0]));
  }

  const findMetaByName = (name) =>
    metas.filter((m) => (m.get("name") ?? "").toLowerCase() === name);

  const viewportMeta = findMetaByName("viewport")[0];
  if (!viewportMeta || !/viewport-fit\s*=\s*cover/i.test(viewportMeta.get("content") ?? "")) {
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

  // Check optional meta CSP does not loosen protocols or contain forbidden tokens.
  const metaCsp = metas.find(
    (m) => (m.get("http-equiv") ?? "").toLowerCase() === "content-security-policy",
  );
  if (metaCsp) {
    const cspText = metaCsp.get("content") ?? "";
    if (/(?:http:\/\/|ws:\/\/|wss:\/\/|\*|'unsafe-eval'|'unsafe-inline')/i.test(cspText)) {
      errors.push(
        `index.html <meta http-equiv="Content-Security-Policy"> contains disallowed token/scheme: ${cspText}`,
      );
    }
    const metaDirectives = parseCsp(cspText);
    if (metaDirectives.has("connect-src")) {
      checkDirectiveExactSet(
        metaDirectives,
        "connect-src",
        ["'self'", ...ALLOWED_CONNECT_ORIGINS],
        [],
        errors,
      );
    }
  }

  // Inspect all <link> tags.
  let hasManifestLink = false;
  for (const match of content.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const rel = (attrs.get("rel") ?? "").toLowerCase();
    const href = attrs.get("href");
    if (rel === "manifest") {
      hasManifestLink = true;
    }
    if (href !== undefined) {
      resolveLocalAsset(siteDir, href, `<link rel="${rel}">`, errors);
    }
  }
  if (!hasManifestLink) {
    errors.push('index.html must include <link rel="manifest" href="./manifest.webmanifest">');
  }

  // Inspect all <script> tags: forbid executable inline scripts under strict CSP.
  let hasNshApp = false;
  let hasNshFetch = false;
  for (const match of content.matchAll(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
  )) {
    const openTag = `<script${match[1]}>`;
    const body = match[2];
    const attrs = parseAttributes(openTag);
    const src = attrs.get("src");
    const type = (attrs.get("type") ?? "").toLowerCase();
    const id = attrs.get("id") ?? "";

    if (src !== undefined) {
      resolveLocalAsset(siteDir, src, "<script src>", errors);
      if (body.trim().length > 0) {
        errors.push(`index.html <script src="${src}"> must not also contain inline body`);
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
        if (!Array.isArray(list)) {
          errors.push("index.html #nsh-fetch must be a JSON array");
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

  if (!hasNshApp) {
    errors.push('index.html is missing <script type="application/json" id="nsh-app">');
  }
  if (!hasNshFetch) {
    errors.push('index.html is missing <script type="application/json" id="nsh-fetch">');
  }

  if (appConfig && typeof appConfig === "object") {
    for (const key of ["wasm", "code", "runtime", "host"]) {
      if (typeof appConfig[key] !== "string" || !appConfig[key].trim()) {
        errors.push(`index.html #nsh-app is missing required "${key}" asset reference`);
      } else {
        const resolved = resolveLocalAsset(
          siteDir,
          appConfig[key],
          `#nsh-app.${key}`,
          errors,
        );
        if (key === "host" && resolved) {
          const hostSource = fs.readFileSync(resolved, "utf8");
          if (!/\bexport\s+(?:async\s+)?function\s+createHost\b/.test(hostSource)) {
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
    if (appConfig.data && typeof appConfig.data === "object") {
      for (const [dataKey, dataPath] of Object.entries(appConfig.data)) {
        resolveLocalAsset(siteDir, dataPath, `#nsh-app.data.${dataKey}`, errors);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    appConfig,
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
        /\.[0-9a-f]{8,16}\.(?:js|wasm|css|bin)$/i.test(entry.name) ||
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
  if (fs.existsSync(indexPath)) {
    const htmlBuf = fs.readFileSync(indexPath);
    const htmlText = htmlBuf.toString("utf8");
    const htmlResult = validateIndexHtml(htmlText, resolvedDir);
    errors.push(...htmlResult.errors);
    appConfig = htmlResult.appConfig;

    // Ensure precompressed index.html.gz / index.html.br stay byte-identical.
    const gzPath = `${indexPath}.gz`;
    if (fs.existsSync(gzPath)) {
      try {
        const unzipped = gunzipSync(fs.readFileSync(gzPath));
        if (!unzipped.equals(htmlBuf)) {
          errors.push("index.html.gz is out of sync with index.html");
        }
      } catch (err) {
        errors.push(`index.html.gz could not be decompressed: ${err?.message ?? err}`);
      }
    }
    const brPath = `${indexPath}.br`;
    if (fs.existsSync(brPath)) {
      try {
        const unbrotli = brotliDecompressSync(fs.readFileSync(brPath));
        if (!unbrotli.equals(htmlBuf)) {
          errors.push("index.html.br is out of sync with index.html");
        }
      } catch (err) {
        errors.push(`index.html.br could not be decompressed: ${err?.message ?? err}`);
      }
    }
  }

  const { actualHashedPaths, actualUnhashedPaths } =
    collectActualSiteAssetPaths(resolvedDir);

  if (fs.existsSync(headersPath)) {
    const headersText = fs.readFileSync(headersPath, "utf8");
    const headersResult = validateHeaders(headersText, {
      actualHashedPaths,
      actualUnhashedPaths,
    });
    errors.push(...headersResult.errors);
  }

  if (fs.existsSync(manifestPath)) {
    const manifestText = fs.readFileSync(manifestPath, "utf8");
    const manifestResult = validateManifest(manifestText);
    errors.push(...manifestResult.errors);
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      siteDir: resolvedDir,
      hashedAssetCount: actualHashedPaths.length,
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
    `✓ Verified koe Web PWA in ${result.summary.siteDir} (${result.summary.hashedAssetCount} hashed assets, host: ${result.summary.hostModule})`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  main();
}
