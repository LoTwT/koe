#!/usr/bin/env node
/**
 * Deterministic Web PWA builder for koe (Cloudflare Pages: https://koe.eruoo.dev).
 *
 * Safety invariants:
 * - Strictly validates `--out` (rejecting empty values, flag-like values such as
 *   `--out=--help`, filesystem root `/`, `.`, `..`, home directory, or any path
 *   resolving to the repository root or its ancestors).
 * - Builds and assembles everything inside an isolated temporary staging directory
 *   before touching the target output directory, so build failures never corrupt or
 *   delete existing files.
 * - Writes a managed build marker (`.koe-web-build.json`) and verifies via `lstatSync`
 *   (never following symlinks) that an existing non-empty `<outDir>/koe` directory,
 *   its `.koe-web-build.json`, and its `index.html` are all genuine regular files
 *   belonging to `dev.eruoo.koe` before allowing replacement.
 * - Publishes via a unique same-filesystem staging directory inside `<outDir>` before
 *   swapping `siteDir` with same-filesystem `renameSync`, so cross-device `EXDEV` +
 *   mid-copy failures (e.g. `ENOSPC`) leave the existing `siteDir` completely untouched.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const APP_OUTPUT_SUBDIR = "koe";
export const KOE_APP_ID = "dev.eruoo.koe";
export const MANAGED_BUILD_MARKER_FILE = ".koe-web-build.json";
export const MANAGED_BUILD_MARKER_OWNER = "koe-build-web";

const STRICT_META_CSP =
  "connect-src 'self' https://koe-api.eruoo.dev https://koe-cdn.eruoo.dev";

const IOS_PWA_META_BLOCK = [
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
  '<meta name="apple-mobile-web-app-title" content="koe">',
];

function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = abs;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  let realBase = cursor;
  try {
    realBase = fs.realpathSync(cursor);
  } catch {
    realBase = cursor;
  }

  return missingSegments.length > 0
    ? path.join(realBase, ...missingSegments)
    : realBase;
}

function isSameOrAncestorPath(candidate, descendant) {
  const rel = path.relative(candidate, descendant);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Validate a requested output directory (`--out` or `buildWeb({ outDir })`).
 * Rejects dangerous paths that could touch `/`, `.`, `..`, home, or the repo root.
 *
 * @param {string} rawValue
 * @param {string} [repoRoot]
 * @returns {{ outDir: string; siteDir: string }}
 */
export function validateOutDir(rawValue, repoRoot = REPO_ROOT) {
  if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
    throw new Error("Output directory (--out) must be a non-empty path");
  }
  const trimmed = rawValue.trim();
  if (trimmed.startsWith("-")) {
    throw new Error(
      `Invalid output directory "${trimmed}": path must not start with '-'`,
    );
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error(
      `Refusing dangerous output directory "${trimmed}": specify a dedicated build directory (e.g. dist or /tmp/koe-web)`,
    );
  }

  const resolvedRepo = resolveCanonicalPath(repoRoot);
  const resolvedOut = resolveCanonicalPath(trimmed);
  const resolvedSite = path.join(resolvedOut, APP_OUTPUT_SUBDIR);

  const parsedOut = path.parse(resolvedOut);
  if (resolvedOut === parsedOut.root) {
    throw new Error(
      `Refusing filesystem root as output directory: ${resolvedOut}`,
    );
  }

  const resolvedHome = resolveCanonicalPath(os.homedir());
  if (resolvedOut === resolvedHome) {
    throw new Error(
      `Refusing home directory as output directory: ${resolvedOut}`,
    );
  }

  if (isSameOrAncestorPath(resolvedOut, resolvedRepo)) {
    throw new Error(
      `Refusing output directory "${trimmed}" (${resolvedOut}): must not be the repository root or its ancestor`,
    );
  }

  if (isSameOrAncestorPath(resolvedSite, resolvedRepo)) {
    throw new Error(
      `Refusing output directory "${trimmed}": site directory (${resolvedSite}) overlaps repository root`,
    );
  }

  return {
    outDir: path.resolve(trimmed),
    siteDir: path.join(path.resolve(trimmed), APP_OUTPUT_SUBDIR),
  };
}

export function parseArgs(argv, repoRoot = REPO_ROOT) {
  let rawOut = null;
  let showHelp = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      showHelp = true;
    } else if (arg === "--out" || arg === "-o") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing or invalid directory value after ${arg}`);
      }
      rawOut = next;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value || value.trim().startsWith("-")) {
        throw new Error(`Missing or invalid directory value in --out=${value}`);
      }
      rawOut = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (showHelp) {
    return {
      outDir: path.join(repoRoot, "dist"),
      showHelp: true,
    };
  }

  const effectiveOut = rawOut ?? path.join(repoRoot, "dist");
  const { outDir } = validateOutDir(effectiveOut, repoRoot);
  return { outDir, showHelp: false };
}

function lstatRegularFile(filePath, fsOps = fs) {
  let stat;
  try {
    stat = fsOps.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: err?.message ?? String(err) };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, reason: "symlink" };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: "not-a-regular-file" };
  }
  return { ok: true };
}

/**
 * Determine whether an existing directory is safe to replace with a fresh koe Web build.
 * Only empty directories or previously generated koe builds whose `.koe-web-build.json`
 * marker AND `index.html` are genuine regular files (never symlinks) matching
 * `dev.eruoo.koe` are eligible.
 *
 * @param {string} siteDir
 * @param {typeof fs} [fsOps]
 * @returns {{ safe: boolean; reason?: string }}
 */
export function checkTargetSiteDirSafety(siteDir, fsOps = fs) {
  let stat;
  try {
    stat = fsOps.lstatSync(siteDir);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { safe: true };
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    return {
      safe: false,
      reason: `Refusing to overwrite symlink at target site directory: ${siteDir}`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      safe: false,
      reason: `Refusing to overwrite non-directory at target site directory: ${siteDir}`,
    };
  }

  const entries = fsOps.readdirSync(siteDir);
  if (entries.length === 0) {
    return { safe: true };
  }

  const markerPath = path.join(siteDir, MANAGED_BUILD_MARKER_FILE);
  const markerCheck = lstatRegularFile(markerPath, fsOps);
  if (!markerCheck.ok) {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (${MANAGED_BUILD_MARKER_FILE} is ${markerCheck.reason}): ${siteDir}`,
    };
  }

  let marker;
  try {
    marker = JSON.parse(fsOps.readFileSync(markerPath, "utf8"));
  } catch {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (invalid ${MANAGED_BUILD_MARKER_FILE}): ${siteDir}`,
    };
  }
  if (
    !marker ||
    typeof marker !== "object" ||
    marker.managedBy !== MANAGED_BUILD_MARKER_OWNER ||
    marker.appId !== KOE_APP_ID
  ) {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (${MANAGED_BUILD_MARKER_FILE} mismatch): ${siteDir}`,
    };
  }

  const indexPath = path.join(siteDir, "index.html");
  const indexCheck = lstatRegularFile(indexPath, fsOps);
  if (!indexCheck.ok) {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (index.html is ${indexCheck.reason}): ${siteDir}`,
    };
  }

  let html;
  try {
    html = fsOps.readFileSync(indexPath, "utf8");
  } catch {
    return {
      safe: false,
      reason: `Refusing to overwrite unreadable target directory: ${siteDir}`,
    };
  }

  const match =
    /<script\s+type=["']application\/json["']\s+id=["']nsh-app["']\s*>([\s\S]*?)<\/script>/i.exec(
      html,
    );
  if (!match) {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (index.html lacks #nsh-app): ${siteDir}`,
    };
  }

  try {
    const parsed = JSON.parse(match[1]);
    if (parsed && typeof parsed === "object" && parsed.id === KOE_APP_ID) {
      return { safe: true };
    }
  } catch {
    // Fall through to unmanaged rejection.
  }

  return {
    safe: false,
    reason: `Refusing to overwrite directory whose index.html does not belong to ${KOE_APP_ID}: ${siteDir}`,
  };
}

function replaceOrInsertHeadTag(html, regex, replacement) {
  if (regex.test(html)) {
    return html.replace(regex, replacement);
  }
  const headCloseIdx = html.indexOf("</head>");
  if (headCloseIdx === -1) {
    throw new Error("Generated index.html is missing </head>");
  }
  return `${html.slice(0, headCloseIdx)}${replacement}\n${html.slice(headCloseIdx)}`;
}

/**
 * Idempotently enhance NSH's generated `index.html` with iOS PWA metadata,
 * Paper/Ink theme colors, normalized `./manifest.webmanifest` link, and
 * HTTPS-only `<meta http-equiv="Content-Security-Policy">`.
 *
 * @param {string} rawHtml
 * @returns {string}
 */
export function enhanceIndexHtml(rawHtml) {
  let html = String(rawHtml);

  // 1. Ensure viewport includes viewport-fit=cover.
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+name=["']viewport["'][^>]*>/i,
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  );

  // 2. Tighten NSH's meta CSP to HTTPS-only (removing http://, ws://, wss://, :*).
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/i,
    `<meta http-equiv="Content-Security-Policy" content="${STRICT_META_CSP}">`,
  );

  // 3. Replace light & dark theme-color with Paper (#F8F8F7) & Ink (#131318).
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+name=["']theme-color["'][^>]*prefers-color-scheme:\s*light[^>]*>/i,
    '<meta name="theme-color" content="#F8F8F7" media="(prefers-color-scheme: light)">',
  );
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+name=["']theme-color["'][^>]*prefers-color-scheme:\s*dark[^>]*>/i,
    '<meta name="theme-color" content="#131318" media="(prefers-color-scheme: dark)">',
  );

  // 4. Normalize manifest link to explicit `./manifest.webmanifest`.
  html = replaceOrInsertHeadTag(
    html,
    /<link\s+rel=["']manifest["'][^>]*>/i,
    '<link rel="manifest" href="./manifest.webmanifest">',
  );

  // 5. Idempotently ensure iOS Add-to-Home-Screen meta tags exist.
  for (const tag of IOS_PWA_META_BLOCK) {
    const nameMatch = /name="([^"]+)"/.exec(tag);
    if (!nameMatch) continue;
    const escapedName = nameMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    html = replaceOrInsertHeadTag(
      html,
      new RegExp(`<meta\\s+name=["']${escapedName}["'][^>]*>`, "i"),
      tag,
    );
  }

  return html;
}

function resolveNshBinary() {
  const envBin = process.env.NSH_BIN;
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }
  const localBin = path.join(os.homedir(), ".local", "bin", "nsh");
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return "nsh";
}

function buildRuntimeEnv() {
  const localBinDir = path.join(os.homedir(), ".local", "bin");
  const currentPath = process.env.PATH ?? "";
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  const nextPath = parts.includes(localBinDir)
    ? currentPath
    : [localBinDir, ...parts].join(path.delimiter);
  return { ...process.env, PATH: nextPath };
}

function syncCompressedVariants(filePath, contentBuffer) {
  const gzPath = `${filePath}.gz`;
  const brPath = `${filePath}.br`;
  if (fs.existsSync(gzPath)) {
    fs.writeFileSync(gzPath, gzipSync(contentBuffer, { level: 9 }));
  }
  if (fs.existsSync(brPath)) {
    fs.writeFileSync(brPath, brotliCompressSync(contentBuffer));
  }
}

function readDirIdentity(targetPath, fsOps = fs) {
  let stat;
  try {
    stat = fsOps.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { exists: false, dev: null, ino: null };
    }
    throw err;
  }
  return {
    exists: true,
    dev: stat.dev,
    ino: stat.ino,
  };
}

/**
 * Safely publish a completed `stagedSiteDir` into `siteDir` (inside `outDir`).
 *
 * Always prepares a complete sibling directory (`readyDir`) on the target
 * filesystem BEFORE touching `siteDir`. Re-verifies target safety and directory
 * identity (`dev`/`ino`) after `readyDir` is complete, and verifies `backupDir`
 * is a managed directory before deleting it.
 *
 * @param {{ stagedSiteDir: string; outDir: string; siteDir: string; fsOps?: typeof fs }} params
 */
export function publishStagedSite({
  stagedSiteDir,
  outDir,
  siteDir,
  fsOps = fs,
}) {
  const safety = checkTargetSiteDirSafety(siteDir, fsOps);
  if (!safety.safe) {
    throw new Error(safety.reason);
  }
  const initialIdentity = readDirIdentity(siteDir, fsOps);

  fsOps.mkdirSync(outDir, { recursive: true });

  const nonce = crypto.randomBytes(6).toString("hex");
  const readyDir = path.join(outDir, `.koe-web-ready-${nonce}`);
  const backupDir = path.join(outDir, `.koe-web-backup-${nonce}`);

  const cleanupReady = () => {
    try {
      fsOps.rmSync(readyDir, { recursive: true, force: true });
    } catch {
      // Preserve primary error.
    }
  };

  // Phase 1: materialize the full new site inside `outDir` (target filesystem)
  // without touching `siteDir` yet.
  try {
    try {
      fsOps.renameSync(stagedSiteDir, readyDir);
    } catch (err) {
      if (err && err.code === "EXDEV") {
        fsOps.cpSync(stagedSiteDir, readyDir, {
          recursive: true,
          force: false,
          errorOnExist: true,
        });
        fsOps.rmSync(stagedSiteDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  } catch (prepErr) {
    cleanupReady();
    throw prepErr;
  }

  // Re-verify target directory safety and identity immediately before swap so
  // any unmanaged directory created or swapped in during Phase 1 is never touched.
  const preSwapSafety = checkTargetSiteDirSafety(siteDir, fsOps);
  if (!preSwapSafety.safe) {
    cleanupReady();
    throw new Error(preSwapSafety.reason);
  }
  const preSwapIdentity = readDirIdentity(siteDir, fsOps);
  if (!initialIdentity.exists && preSwapIdentity.exists) {
    cleanupReady();
    throw new Error(
      `Refusing to overwrite target site directory that appeared during publish preparation: ${siteDir}`,
    );
  }
  if (
    initialIdentity.exists &&
    preSwapIdentity.exists &&
    (initialIdentity.dev !== preSwapIdentity.dev ||
      initialIdentity.ino !== preSwapIdentity.ino)
  ) {
    cleanupReady();
    throw new Error(
      `Refusing to overwrite target site directory whose identity changed during publish preparation: ${siteDir}`,
    );
  }

  // Phase 2: same-filesystem atomic swap (`siteDir -> backupDir`, `readyDir -> siteDir`).
  const hadExisting = preSwapIdentity.exists;
  if (hadExisting) {
    try {
      fsOps.renameSync(siteDir, backupDir);
    } catch (backupErr) {
      cleanupReady();
      throw backupErr;
    }
  }

  try {
    fsOps.renameSync(readyDir, siteDir);
  } catch (swapErr) {
    if (
      hadExisting &&
      fsOps.existsSync(backupDir) &&
      !fsOps.existsSync(siteDir)
    ) {
      try {
        fsOps.renameSync(backupDir, siteDir);
      } catch {
        // Preserve original swap error.
      }
    }
    cleanupReady();
    throw swapErr;
  }

  // Re-verify backupDir is a verified managed (or empty) directory before deleting it.
  if (hadExisting && fsOps.existsSync(backupDir)) {
    const backupSafety = checkTargetSiteDirSafety(backupDir, fsOps);
    if (!backupSafety.safe) {
      throw new Error(
        `Preserved unverified backup directory ${backupDir}: ${backupSafety.reason}`,
      );
    }
    fsOps.rmSync(backupDir, { recursive: true, force: true });
  }
}

/**
 * Run `nsh package --target web` inside an isolated temp staging directory and
 * safely publish the assembled Cloudflare Pages site into `<outDir>/koe/`.
 *
 * @param {{ outDir?: string; repoRoot?: string; quiet?: boolean }} [options]
 */
export function buildWeb(options = {}) {
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : REPO_ROOT;
  const requestedOut =
    options.outDir !== undefined
      ? options.outDir
      : path.join(repoRoot, "dist");

  const { outDir, siteDir } = validateOutDir(requestedOut, repoRoot);

  // Fast-fail before invoking nsh if target siteDir is an unmanaged directory.
  const preCheck = checkTargetSiteDirSafety(siteDir);
  if (!preCheck.safe) {
    throw new Error(preCheck.reason);
  }

  const webDir = path.join(repoRoot, "web");
  const headersSrc = path.join(webDir, "_headers");
  const manifestSrc = path.join(webDir, "manifest.webmanifest");
  const mediaSessionSrc = path.join(webDir, "media-session.js");

  for (const requiredSrc of [headersSrc, manifestSrc, mediaSessionSrc]) {
    if (!fs.existsSync(requiredSrc)) {
      throw new Error(`Missing required source asset: ${requiredSrc}`);
    }
  }

  // Validate manifest JSON before packaging.
  const manifestText = fs.readFileSync(manifestSrc, "utf8");
  JSON.parse(manifestText);

  // Build in an isolated temporary directory so failures never touch target outDir/siteDir.
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "koe-web-stage-"));
  const stagedSiteDir = path.join(stagingRoot, APP_OUTPUT_SUBDIR);

  try {
    const nshBin = resolveNshBinary();
    const result = spawnSync(
      nshBin,
      ["package", "--target", "web", "--out", stagingRoot],
      {
        cwd: repoRoot,
        env: buildRuntimeEnv(),
        encoding: "utf8",
        stdio: options.quiet ? "pipe" : "inherit",
      },
    );

    if (result.error) {
      throw new Error(`Failed to execute ${nshBin}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const stderr =
        typeof result.stderr === "string" ? result.stderr.trim() : "";
      throw new Error(
        `nsh package --target web failed with exit code ${result.status}${stderr ? `\n${stderr}` : ""}`,
      );
    }

    const stagedIndexPath = path.join(stagedSiteDir, "index.html");
    if (!fs.existsSync(stagedIndexPath)) {
      throw new Error(
        `Expected NSH web entrypoint not found: ${stagedIndexPath}`,
      );
    }

    const rawHtml = fs.readFileSync(stagedIndexPath, "utf8");
    const appJsonMatch =
      /<script\s+type=["']application\/json["']\s+id=["']nsh-app["']\s*>([\s\S]*?)<\/script>/i.exec(
        rawHtml,
      );
    if (!appJsonMatch) {
      throw new Error("Generated index.html is missing #nsh-app JSON payload");
    }
    const appConfig = JSON.parse(appJsonMatch[1]);
    if (
      !appConfig ||
      typeof appConfig !== "object" ||
      typeof appConfig.host !== "string" ||
      !appConfig.host.trim()
    ) {
      throw new Error(
        'Generated #nsh-app payload has no "host" module; check nsh.json web.host',
      );
    }
    const stagedHostPath = path.resolve(stagedSiteDir, appConfig.host);
    if (!fs.existsSync(stagedHostPath)) {
      throw new Error(
        `Referenced NSH web.host bundle is missing: ${appConfig.host}`,
      );
    }

    // Enhance staged index.html and keep precompressed .gz/.br files in sync.
    const enhancedHtml = enhanceIndexHtml(rawHtml);
    fs.writeFileSync(stagedIndexPath, enhancedHtml, "utf8");
    syncCompressedVariants(stagedIndexPath, Buffer.from(enhancedHtml, "utf8"));

    // Assemble manifest.webmanifest, Cloudflare Pages _headers, and managed build marker.
    fs.writeFileSync(
      path.join(stagedSiteDir, "manifest.webmanifest"),
      manifestText,
      "utf8",
    );
    fs.copyFileSync(headersSrc, path.join(stagedSiteDir, "_headers"));
    fs.writeFileSync(
      path.join(stagedSiteDir, MANAGED_BUILD_MARKER_FILE),
      `${JSON.stringify(
        {
          managedBy: MANAGED_BUILD_MARKER_OWNER,
          appId: KOE_APP_ID,
          version: 1,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    publishStagedSite({ stagedSiteDir, outDir, siteDir });

    return {
      outDir,
      siteDir,
      hostModule: appConfig.host,
    };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function main() {
  try {
    const { outDir, showHelp } = parseArgs(process.argv.slice(2));
    if (showHelp) {
      console.log(
        "Usage: node scripts/web/build-web.mjs [--out <dir>]\n\nDefaults to --out dist (emitting dist/koe/).",
      );
      return;
    }
    const built = buildWeb({ outDir });
    console.log(
      `✓ Built koe Web PWA in ${built.siteDir} (host: ${built.hostModule})`,
    );
  } catch (err) {
    console.error(`build-web failed: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  main();
}
