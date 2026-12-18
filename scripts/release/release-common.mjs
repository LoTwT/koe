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
 * Check that a manifest/artifact path is a strict canonical relative POSIX path:
 * - non-empty string with no surrounding whitespace, NUL bytes, or backslashes
 * - no leading/trailing '/' and no repeated '//'
 * - no '.' or '..' segments
 *
 * @param {unknown} rawPath
 * @returns {boolean}
 */
export function isCanonicalRelativePosixPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return false;
  }
  if (rawPath.trim() !== rawPath) {
    return false;
  }
  if (
    rawPath.includes("\0") ||
    rawPath.includes("\\") ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    rawPath.includes("//")
  ) {
    return false;
  }
  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
}

/**
 * Walk a canonical relative POSIX path under `rootDir` segment-by-segment using
 * `lstatSync` (never following symlinks), rejecting any symlink on the root,
 * any intermediate directory, or the final target, and verifying `realpathSync`
 * stays strictly inside `realpathSync(rootDir)`.
 *
 * @param {string} rootDir
 * @param {string} relPosixPath
 * @param {typeof fs} [fsOps]
 * @returns {{
 *   ok: true;
 *   fullPath: string;
 *   realPath: string;
 *   realRoot: string;
 *   stat: fs.Stats;
 * } | {
 *   ok: false;
 *   code: string;
 *   reason: string;
 * }}
 */
export function resolveContainedNoSymlinkPath(
  rootDir,
  relPosixPath,
  fsOps = fs,
) {
  if (!isCanonicalRelativePosixPath(relPosixPath)) {
    return {
      ok: false,
      code: "INVALID_PATH",
      reason: `Path must be a canonical relative POSIX path (got ${JSON.stringify(relPosixPath)})`,
    };
  }

  const resolvedRoot = path.resolve(rootDir);
  let rootStat;
  try {
    rootStat = fsOps.lstatSync(resolvedRoot);
  } catch (err) {
    return {
      ok: false,
      code: err?.code === "ENOENT" ? "ROOT_MISSING" : "ROOT_ERROR",
      reason: `Release root directory unavailable (${resolvedRoot}): ${err?.message ?? err}`,
    };
  }
  if (rootStat.isSymbolicLink()) {
    return {
      ok: false,
      code: "ROOT_SYMLINK",
      reason: `Release root directory must not be a symlink: ${resolvedRoot}`,
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      code: "ROOT_NOT_DIR",
      reason: `Release root path is not a directory: ${resolvedRoot}`,
    };
  }

  let realRoot;
  try {
    realRoot = fsOps.realpathSync(resolvedRoot);
  } catch (err) {
    return {
      ok: false,
      code: "ROOT_REALPATH_ERROR",
      reason: `Failed to resolve realpath of release root ${resolvedRoot}: ${err?.message ?? err}`,
    };
  }

  const segments = relPosixPath.split("/");
  let cursor = resolvedRoot;
  let finalStat = null;

  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    const isLast = i === segments.length - 1;
    let segStat;
    try {
      segStat = fsOps.lstatSync(cursor);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return {
          ok: false,
          code: "MISSING",
          reason: `Path does not exist: ${relPosixPath}`,
        };
      }
      return {
        ok: false,
        code: "STAT_ERROR",
        reason: `Failed to inspect ${relPosixPath}: ${err?.message ?? err}`,
      };
    }

    if (segStat.isSymbolicLink()) {
      const partialRel = segments.slice(0, i + 1).join("/");
      return {
        ok: false,
        code: isLast ? "TARGET_SYMLINK" : "INTERMEDIATE_SYMLINK",
        reason: `Path component "${partialRel}" must not be a symlink`,
      };
    }

    if (!isLast && !segStat.isDirectory()) {
      const partialRel = segments.slice(0, i + 1).join("/");
      return {
        ok: false,
        code: "INTERMEDIATE_NOT_DIR",
        reason: `Intermediate path component "${partialRel}" is not a directory`,
      };
    }

    if (isLast) {
      finalStat = segStat;
    }
  }

  let realTarget;
  try {
    realTarget = fsOps.realpathSync(cursor);
  } catch (err) {
    return {
      ok: false,
      code: "TARGET_REALPATH_ERROR",
      reason: `Failed to resolve realpath of ${relPosixPath}: ${err?.message ?? err}`,
    };
  }

  if (!isSameOrAncestorPath(realRoot, realTarget) || realTarget === realRoot) {
    return {
      ok: false,
      code: "ESCAPES_ROOT",
      reason: `Resolved path for "${relPosixPath}" escapes release root (${realRoot})`,
    };
  }

  return {
    ok: true,
    fullPath: cursor,
    realPath: realTarget,
    realRoot,
    stat: finalStat,
  };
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

export function computeFileSha256(filePath, fsOps = fs) {
  const hash = crypto.createHash("sha256");
  const buf = fsOps.readFileSync(filePath);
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
 *   file executable bits, file sizes, file SHA-256 hashes, internal symlink targets,
 *   and subdirectory entries without following symlinks.
 * - Rejects any symlink at `artifactPath` itself, any symlink escaping the
 *   artifact root (or optional `options.rootDir`), and any path escaping `rootDir`.
 *
 * @param {string} artifactPath
 * @param {{ rootDir?: string; fsOps?: typeof fs }} [options]
 * @returns {{ kind: "file" | "directory"; sizeBytes: number; fileCount: number; sha256: string }}
 */
export function computeArtifactDigest(artifactPath, options = {}) {
  const fsOps = options.fsOps ?? fs;
  const resolvedArtifact = path.resolve(artifactPath);
  const stat = fsOps.lstatSync(resolvedArtifact);
  if (stat.isSymbolicLink()) {
    throw new Error(`Artifact path must not be a symlink: ${artifactPath}`);
  }

  let realBoundaryRoot = null;
  if (options.rootDir) {
    const resolvedRoot = path.resolve(options.rootDir);
    const rootStat = fsOps.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(
        `Artifact root directory must be a non-symlink directory: ${options.rootDir}`,
      );
    }
    realBoundaryRoot = fsOps.realpathSync(resolvedRoot);
    const relFromRoot = path.relative(resolvedRoot, resolvedArtifact);
    if (
      relFromRoot === "" ||
      relFromRoot.startsWith("..") ||
      path.isAbsolute(relFromRoot)
    ) {
      throw new Error(
        `Artifact path escapes root directory: ${artifactPath}`,
      );
    }
    const relPosix = relFromRoot.split(path.sep).join("/");
    const containment = resolveContainedNoSymlinkPath(
      resolvedRoot,
      relPosix,
      fsOps,
    );
    if (!containment.ok) {
      throw new Error(containment.reason);
    }
  }

  if (stat.isFile()) {
    const { sizeBytes, sha256 } = computeFileSha256(resolvedArtifact, fsOps);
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

  const realArtifactRoot = fsOps.realpathSync(resolvedArtifact);
  const treeHash = crypto.createHash("sha256");
  let totalBytes = 0;
  let fileCount = 0;

  function assertInternalSymlinkContained(linkFullPath, linkTarget, relPosix) {
    if (path.isAbsolute(linkTarget)) {
      throw new Error(
        `Symlink inside artifact must not use absolute target (${relPosix} -> ${linkTarget})`,
      );
    }
    const lexicalDest = path.resolve(path.dirname(linkFullPath), linkTarget);
    if (!isSameOrAncestorPath(realArtifactRoot, lexicalDest)) {
      throw new Error(
        `Symlink inside artifact escapes artifact root (${relPosix} -> ${linkTarget})`,
      );
    }
    if (realBoundaryRoot && !isSameOrAncestorPath(realBoundaryRoot, lexicalDest)) {
      throw new Error(
        `Symlink inside artifact escapes release root (${relPosix} -> ${linkTarget})`,
      );
    }
    try {
      const realDest = fsOps.realpathSync(linkFullPath);
      if (!isSameOrAncestorPath(realArtifactRoot, realDest)) {
        throw new Error(
          `Symlink inside artifact resolves outside artifact root (${relPosix} -> ${linkTarget})`,
        );
      }
      if (realBoundaryRoot && !isSameOrAncestorPath(realBoundaryRoot, realDest)) {
        throw new Error(
          `Symlink inside artifact resolves outside release root (${relPosix} -> ${linkTarget})`,
        );
      }
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        throw err;
      }
    }
  }

  function walk(dir, relPrefix) {
    const names = fsOps
      .readdirSync(dir)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const full = path.join(dir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const entryStat = fsOps.lstatSync(full);
      if (entryStat.isSymbolicLink()) {
        const linkTarget = fsOps.readlinkSync(full);
        assertInternalSymlinkContained(full, linkTarget, relPosix);
        treeHash.update(`L\0${relPosix}\0${linkTarget}\n`);
      } else if (entryStat.isDirectory()) {
        treeHash.update(`D\0${relPosix}\n`);
        walk(full, relPosix);
      } else if (entryStat.isFile()) {
        const { sizeBytes, sha256 } = computeFileSha256(full, fsOps);
        const execFlag = (entryStat.mode & 0o111) !== 0 ? "x" : "-";
        treeHash.update(`F\0${relPosix}\0${execFlag}\0${sizeBytes}\0${sha256}\n`);
        totalBytes += sizeBytes;
        fileCount += 1;
      } else {
        throw new Error(`Unsupported filesystem entry inside artifact: ${full}`);
      }
    }
  }

  walk(realArtifactRoot, "");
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
