/**
 * Shared constants, path safety validators, nsh.json reader, and deterministic
 * artifact digest utilities for koe's three-platform release scripts.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const KOE_APP_ID = "dev.eruoo.koe";
export const ANDROID_TARGET_ABI = "arm64-v8a";
export const VALID_TARGETS = Object.freeze(["macos", "android", "web"]);
export const ALL_TARGET = "all";
export const MANAGED_RELEASE_MARKER_FILE = ".koe-release-build.json";
export const MANAGED_RELEASE_MARKER_OWNER = "koe-build-release";
export const RELEASE_MANIFEST_FILE = "release-manifest.json";

export const TARGET_ARTIFACT_REL_PATHS = Object.freeze({
  macos: "macos/koe.app",
  android: "android/koe.apk",
  web: "web/koe",
});

/**
 * Expand a `--target` value (`macos | android | web | all`) into an ordered list of targets.
 *
 * @param {string} rawTarget
 * @returns {string[]}
 */
export function resolveTargets(rawTarget) {
  if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
    throw new Error(
      `Invalid --target value: expected one of ${[...VALID_TARGETS, ALL_TARGET].join(", ")}`,
    );
  }
  const normalized = rawTarget.trim().toLowerCase();
  if (normalized.startsWith("-")) {
    throw new Error(
      `Invalid --target value "${rawTarget}": value must not start with '-'`,
    );
  }
  if (normalized === ALL_TARGET) {
    return [...VALID_TARGETS];
  }
  if (VALID_TARGETS.includes(normalized)) {
    return [normalized];
  }
  throw new Error(
    `Unknown --target "${rawTarget}": expected one of ${[...VALID_TARGETS, ALL_TARGET].join(", ")}`,
  );
}

/**
 * Read and validate `nsh.json` at the repository root.
 *
 * @param {string} [repoRoot]
 */
export function readNshConfig(repoRoot = REPO_ROOT) {
  const configPath = path.join(path.resolve(repoRoot), "nsh.json");
  if (!fs.existsSync(configPath)) {
    throw new Error(`Missing nsh.json at ${configPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid nsh.json object at ${configPath}`);
  }
  if (typeof parsed.name !== "string" || !parsed.name.trim()) {
    throw new Error(`nsh.json missing non-empty "name"`);
  }
  if (typeof parsed.id !== "string" || !parsed.id.trim()) {
    throw new Error(`nsh.json missing non-empty "id"`);
  }
  if (typeof parsed.version !== "string" || !parsed.version.trim()) {
    throw new Error(`nsh.json missing non-empty "version"`);
  }
  if (
    typeof parsed.build !== "number" ||
    !Number.isSafeInteger(parsed.build) ||
    parsed.build < 1
  ) {
    throw new Error(`nsh.json missing positive integer "build"`);
  }
  const androidTargetSdk = parsed.android?.targetSdk;
  if (
    typeof androidTargetSdk !== "number" ||
    !Number.isSafeInteger(androidTargetSdk) ||
    androidTargetSdk < 1
  ) {
    throw new Error(`nsh.json missing positive integer "android.targetSdk"`);
  }
  return {
    name: parsed.name.trim(),
    id: parsed.id.trim(),
    version: parsed.version.trim(),
    build: parsed.build,
    androidTargetSdk,
  };
}

export function resolveCanonicalPath(targetPath) {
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

export function isSameOrAncestorPath(candidate, descendant) {
  const rel = path.relative(candidate, descendant);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Strictly validate `--out` (rejecting empty values, flag-like values such as
 * `--out=--help`, `/`, `.`, `..`, user home directory, or repository root/ancestors).
 *
 * @param {string} rawValue
 * @param {string} [repoRoot]
 * @returns {{ outDir: string }}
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
      `Refusing dangerous output directory "${trimmed}": specify a dedicated release directory (e.g. dist/release or /tmp/koe-release)`,
    );
  }

  const resolvedRepo = resolveCanonicalPath(repoRoot);
  const resolvedOut = resolveCanonicalPath(trimmed);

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

  for (const target of VALID_TARGETS) {
    const targetSubdir = path.join(resolvedOut, target);
    if (isSameOrAncestorPath(targetSubdir, resolvedRepo)) {
      throw new Error(
        `Refusing output directory "${trimmed}": target directory (${targetSubdir}) overlaps repository root`,
      );
    }
  }

  return {
    outDir: path.resolve(trimmed),
  };
}

export function lstatRegularFile(filePath, fsOps = fs) {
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
  return { ok: true, stat };
}

/**
 * Determine whether an existing directory (either `<out>` or `<out>/<target>`)
 * is safe to write/replace: must not be a symlink or non-directory, and if
 * non-empty must contain a genuine non-symlink `.koe-release-build.json` marker
 * belonging to `dev.eruoo.koe` and the expected scope (`"root"` or target name).
 *
 * @param {string} dirPath
 * @param {"root" | "macos" | "android" | "web"} expectedScope
 * @param {typeof fs} [fsOps]
 * @returns {{ safe: boolean; reason?: string }}
 */
export function checkTargetReleaseDirSafety(
  dirPath,
  expectedScope,
  fsOps = fs,
) {
  let stat;
  try {
    stat = fsOps.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { safe: true };
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    return {
      safe: false,
      reason: `Refusing to overwrite symlink at target release directory: ${dirPath}`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      safe: false,
      reason: `Refusing to overwrite non-directory at target release directory: ${dirPath}`,
    };
  }

  const entries = fsOps.readdirSync(dirPath);
  if (entries.length === 0) {
    return { safe: true };
  }

  const markerPath = path.join(dirPath, MANAGED_RELEASE_MARKER_FILE);
  const markerCheck = lstatRegularFile(markerPath, fsOps);
  if (!markerCheck.ok) {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (${MANAGED_RELEASE_MARKER_FILE} is ${markerCheck.reason}): ${dirPath}`,
    };
  }

  let marker;
  try {
    marker = JSON.parse(fsOps.readFileSync(markerPath, "utf8"));
  } catch {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (invalid ${MANAGED_RELEASE_MARKER_FILE}): ${dirPath}`,
    };
  }

  if (
    !marker ||
    typeof marker !== "object" ||
    Array.isArray(marker) ||
    marker.managedBy !== MANAGED_RELEASE_MARKER_OWNER ||
    marker.appId !== KOE_APP_ID ||
    marker.scope !== expectedScope
  ) {
    return {
      safe: false,
      reason: `Refusing to overwrite unmanaged directory (${MANAGED_RELEASE_MARKER_FILE} mismatch for scope "${expectedScope}"): ${dirPath}`,
    };
  }

  return { safe: true };
}

export function createManagedMarkerContent({ scope, appId, version, build }) {
  return `${JSON.stringify(
    {
      managedBy: MANAGED_RELEASE_MARKER_OWNER,
      appId,
      scope,
      version,
      build,
      schemaVersion: 1,
    },
    null,
    2,
  )}\n`;
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return {
    sizeBytes: buf.length,
    sha256: hash.digest("hex"),
  };
}

/**
 * Compute deterministic size and SHA-256 digest for a file or directory artifact.
 * - For files: direct file byte SHA-256 (matching `shasum -a 256`).
 * - For directories: lexicographically sorted tree hash covering relative paths,
 *   file executable bits, file sizes, file SHA-256 hashes, symlink targets, and
 *   subdirectory entries without following symlinks.
 *
 * @param {string} artifactPath
 * @returns {{ kind: "file" | "directory"; sizeBytes: number; fileCount: number; sha256: string }}
 */
export function computeArtifactDigest(artifactPath) {
  const stat = fs.lstatSync(artifactPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Artifact path must not be a symlink: ${artifactPath}`);
  }
  if (stat.isFile()) {
    const { sizeBytes, sha256 } = computeFileSha256(artifactPath);
    return {
      kind: "file",
      sizeBytes,
      fileCount: 1,
      sha256,
    };
  }
  if (!stat.isDirectory()) {
    throw new Error(
      `Artifact path must be a regular file or directory: ${artifactPath}`,
    );
  }

  const treeHash = crypto.createHash("sha256");
  let totalBytes = 0;
  let fileCount = 0;

  function walk(dir, relPrefix) {
    const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const full = path.join(dir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const entryStat = fs.lstatSync(full);
      if (entryStat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(full);
        treeHash.update(`L\0${relPosix}\0${linkTarget}\n`);
      } else if (entryStat.isDirectory()) {
        treeHash.update(`D\0${relPosix}\n`);
        walk(full, relPosix);
      } else if (entryStat.isFile()) {
        const { sizeBytes, sha256 } = computeFileSha256(full);
        const execFlag = (entryStat.mode & 0o111) !== 0 ? "x" : "-";
        treeHash.update(`F\0${relPosix}\0${execFlag}\0${sizeBytes}\0${sha256}\n`);
        totalBytes += sizeBytes;
        fileCount += 1;
      } else {
        throw new Error(`Unsupported filesystem entry inside artifact: ${full}`);
      }
    }
  }

  walk(artifactPath, "");
  return {
    kind: "directory",
    sizeBytes: totalBytes,
    fileCount,
    sha256: treeHash.digest("hex"),
  };
}

export function resolveNshBinary() {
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

export function buildRuntimeEnv() {
  const localBinDir = path.join(os.homedir(), ".local", "bin");
  const currentPath = process.env.PATH ?? "";
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  const nextPath = parts.includes(localBinDir)
    ? currentPath
    : [localBinDir, ...parts].join(path.delimiter);
  return { ...process.env, PATH: nextPath };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(2)} KiB`;
  }
  return `${bytes} B`;
}
