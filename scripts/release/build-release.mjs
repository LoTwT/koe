#!/usr/bin/env node
/**
 * Deterministic three-platform release builder for koe (macOS .app, Android arm64-v8a .apk, Web PWA).
 *
 * Safety invariants:
 * - Strictly validates `--target` (`macos | android | web | all`) and `--out`
 *   (rejecting empty values, flag-like values such as `--out=--help`, `/`, `.`, `..`,
 *   home directory, or any path resolving to the repository root or its ancestors).
 * - Fast-fails via `lstatSync` (never following symlinks) if `<out>` or any target
 *   subdirectory `<out>/<target>` is a symlink, non-directory, or non-empty unmanaged
 *   directory lacking a valid `.koe-release-build.json` marker for `dev.eruoo.koe`.
 * - Builds and stages all requested targets inside an isolated temporary staging
 *   directory before touching `<out>`, then materializes into same-filesystem sibling
 *   staging directories and performs pre-swap re-verification + atomic `renameSync`
 *   replacement with automatic rollback on failure.
 * - Emits `<out>/release-manifest.json` recording `appId`, `version`, `build`,
 *   artifact relative paths, byte sizes, and SHA-256 digests.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildWeb } from "../web/build-web.mjs";
import {
  ALL_TARGET,
  ANDROID_TARGET_ABI,
  KOE_APP_ID,
  MANAGED_RELEASE_MARKER_FILE,
  RELEASE_MANIFEST_FILE,
  REPO_ROOT,
  TARGET_ARTIFACT_REL_PATHS,
  VALID_TARGETS,
  buildRuntimeEnv,
  checkTargetReleaseDirSafety,
  computeArtifactDigest,
  createManagedMarkerContent,
  formatBytes,
  isCanonicalRelativePosixPath,
  lstatRegularFile,
  readNshConfig,
  resolveContainedNoSymlinkPath,
  resolveNshBinary,
  resolveTargets,
  validateOutDir,
} from "./release-common.mjs";

const __filename = fileURLToPath(import.meta.url);

export {
  ALL_TARGET,
  ANDROID_TARGET_ABI,
  KOE_APP_ID,
  MANAGED_RELEASE_MARKER_FILE,
  RELEASE_MANIFEST_FILE,
  REPO_ROOT,
  TARGET_ARTIFACT_REL_PATHS,
  VALID_TARGETS,
  checkTargetReleaseDirSafety,
  computeArtifactDigest,
  resolveTargets,
  validateOutDir,
};

/**
 * Parse CLI arguments for `build-release.mjs`.
 *
 * @param {string[]} argv
 * @param {string} [repoRoot]
 */
export function parseArgs(argv, repoRoot = REPO_ROOT) {
  let rawTarget = ALL_TARGET;
  let rawOut = null;
  let showHelp = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      showHelp = true;
    } else if (arg === "--target" || arg === "-t") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing or invalid target value after ${arg}`);
      }
      rawTarget = next;
      i += 1;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!value || value.trim().startsWith("-")) {
        throw new Error(`Missing or invalid target value in --target=${value}`);
      }
      rawTarget = value;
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
      target: ALL_TARGET,
      targets: [...VALID_TARGETS],
      outDir: path.join(repoRoot, "dist", "release"),
      showHelp: true,
    };
  }

  const targets = resolveTargets(rawTarget);
  const effectiveOut = rawOut ?? path.join(repoRoot, "dist", "release");
  const { outDir } = validateOutDir(effectiveOut, repoRoot);

  return {
    target: rawTarget.trim().toLowerCase(),
    targets,
    outDir,
    showHelp: false,
  };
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
 * Safely publish a completed staged target directory into `<outDir>/<target>`.
 *
 * Materializes a full sibling directory (`readyDir`) on the target filesystem
 * BEFORE touching `targetDir`, re-verifies managed safety and (`dev`, `ino`)
 * identity immediately before swap, performs same-filesystem `renameSync` swap,
 * and rolls back automatically if the swap fails.
 *
 * @param {{
 *   stagedTargetDir: string;
 *   outDir: string;
 *   targetDir: string;
 *   target: "macos" | "android" | "web";
 *   fsOps?: typeof fs;
 * }} params
 */
export function publishStagedTargetDir({
  stagedTargetDir,
  outDir,
  targetDir,
  target,
  fsOps = fs,
}) {
  const safety = checkTargetReleaseDirSafety(targetDir, target, fsOps);
  if (!safety.safe) {
    throw new Error(safety.reason);
  }
  const initialIdentity = readDirIdentity(targetDir, fsOps);

  fsOps.mkdirSync(outDir, { recursive: true });

  const nonce = crypto.randomBytes(6).toString("hex");
  const readyDir = path.join(outDir, `.koe-release-ready-${target}-${nonce}`);
  const backupDir = path.join(outDir, `.koe-release-backup-${target}-${nonce}`);

  const cleanupReady = () => {
    try {
      fsOps.rmSync(readyDir, { recursive: true, force: true });
    } catch {
      // Preserve primary error.
    }
  };

  // Phase 1: materialize the full new target directory inside `outDir` (target filesystem)
  // without touching `targetDir` yet.
  try {
    try {
      fsOps.renameSync(stagedTargetDir, readyDir);
    } catch (err) {
      if (err && err.code === "EXDEV") {
        fsOps.cpSync(stagedTargetDir, readyDir, {
          recursive: true,
          force: false,
          errorOnExist: true,
          verbatimSymlinks: true,
        });
        fsOps.rmSync(stagedTargetDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  } catch (prepErr) {
    cleanupReady();
    throw prepErr;
  }

  // Re-verify target directory safety and identity immediately before swap.
  const preSwapSafety = checkTargetReleaseDirSafety(targetDir, target, fsOps);
  if (!preSwapSafety.safe) {
    cleanupReady();
    throw new Error(preSwapSafety.reason);
  }
  const preSwapIdentity = readDirIdentity(targetDir, fsOps);
  if (!initialIdentity.exists && preSwapIdentity.exists) {
    cleanupReady();
    throw new Error(
      `Refusing to overwrite target release directory that appeared during publish preparation: ${targetDir}`,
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
      `Refusing to overwrite target release directory whose identity changed during publish preparation: ${targetDir}`,
    );
  }

  // Phase 2: same-filesystem atomic swap (`targetDir -> backupDir`, `readyDir -> targetDir`).
  const hadExisting = preSwapIdentity.exists;
  if (hadExisting) {
    try {
      fsOps.renameSync(targetDir, backupDir);
    } catch (backupErr) {
      cleanupReady();
      throw backupErr;
    }
  }

  try {
    fsOps.renameSync(readyDir, targetDir);
  } catch (swapErr) {
    if (
      hadExisting &&
      fsOps.existsSync(backupDir) &&
      !fsOps.existsSync(targetDir)
    ) {
      try {
        fsOps.renameSync(backupDir, targetDir);
      } catch {
        // Preserve original swap error.
      }
    }
    cleanupReady();
    throw swapErr;
  }

  // Re-verify backupDir is a verified managed (or empty) directory before deleting it.
  if (hadExisting && fsOps.existsSync(backupDir)) {
    const backupSafety = checkTargetReleaseDirSafety(backupDir, target, fsOps);
    if (!backupSafety.safe) {
      throw new Error(
        `Preserved unverified backup directory ${backupDir}: ${backupSafety.reason}`,
      );
    }
    fsOps.rmSync(backupDir, { recursive: true, force: true });
  }
}

function defaultRunNsh(args, { cwd, quiet }) {
  const nshBin = resolveNshBinary();
  const result = spawnSync(nshBin, args, {
    cwd,
    env: buildRuntimeEnv(),
    encoding: "utf8",
    stdio: quiet ? "pipe" : "inherit",
  });
  if (result.error) {
    throw new Error(`Failed to execute ${nshBin}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr =
      typeof result.stderr === "string" ? result.stderr.trim() : "";
    throw new Error(
      `nsh ${args.join(" ")} failed with exit code ${result.status}${stderr ? `\n${stderr}` : ""}`,
    );
  }
}

function locateProducedAppBundle(rawDir, expectedName) {
  const entries = fs.readdirSync(rawDir, { withFileTypes: true });
  const appDirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
    .map((entry) => entry.name);

  const exactName = `${expectedName}.app`;
  if (appDirs.includes(exactName)) {
    return path.join(rawDir, exactName);
  }
  if (appDirs.length === 1) {
    return path.join(rawDir, appDirs[0]);
  }
  throw new Error(
    `Expected macOS .app bundle "${exactName}" in ${rawDir}, found: ${appDirs.join(", ") || "(none)"}`,
  );
}

function locateProducedApkFile(rawDir, expectedName) {
  const entries = fs.readdirSync(rawDir, { withFileTypes: true });
  const apkFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".apk"))
    .map((entry) => entry.name);

  const exactName = `${expectedName}.apk`;
  if (apkFiles.includes(exactName)) {
    return path.join(rawDir, exactName);
  }
  if (apkFiles.length === 1) {
    return path.join(rawDir, apkFiles[0]);
  }
  throw new Error(
    `Expected single Android .apk in ${rawDir}, found: ${apkFiles.join(", ") || "(none)"}`,
  );
}

function stageMacosTarget({ stageRoot, nshConfig, repoRoot, runNsh, quiet }) {
  const rawDir = path.join(stageRoot, "raw-macos");
  const publishDir = path.join(stageRoot, "publish-macos");
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(publishDir, { recursive: true });

  runNsh(["package", "--target", "macos", "--sign", "-", "--out", rawDir], {
    cwd: repoRoot,
    quiet,
  });

  const producedApp = locateProducedAppBundle(rawDir, nshConfig.name);
  const destApp = path.join(publishDir, `${nshConfig.name}.app`);
  fs.renameSync(producedApp, destApp);
  fs.writeFileSync(
    path.join(publishDir, MANAGED_RELEASE_MARKER_FILE),
    createManagedMarkerContent({
      scope: "macos",
      appId: nshConfig.id,
      version: nshConfig.version,
      build: nshConfig.build,
    }),
    "utf8",
  );
  return publishDir;
}

function stageAndroidTarget({ stageRoot, nshConfig, repoRoot, runNsh, quiet }) {
  const rawDir = path.join(stageRoot, "raw-android");
  const publishDir = path.join(stageRoot, "publish-android");
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(publishDir, { recursive: true });

  runNsh(
    [
      "package",
      "--target",
      "android",
      "--abi",
      ANDROID_TARGET_ABI,
      "--out",
      rawDir,
    ],
    {
      cwd: repoRoot,
      quiet,
    },
  );

  const producedApk = locateProducedApkFile(rawDir, nshConfig.name);
  const destApk = path.join(publishDir, `${nshConfig.name}.apk`);
  fs.renameSync(producedApk, destApk);
  fs.writeFileSync(
    path.join(publishDir, MANAGED_RELEASE_MARKER_FILE),
    createManagedMarkerContent({
      scope: "android",
      appId: nshConfig.id,
      version: nshConfig.version,
      build: nshConfig.build,
    }),
    "utf8",
  );
  return publishDir;
}

function stageWebTarget({ stageRoot, nshConfig, repoRoot, buildWebFn, quiet }) {
  const rawDir = path.join(stageRoot, "raw-web");
  const publishDir = path.join(stageRoot, "publish-web");
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(publishDir, { recursive: true });

  const built = buildWebFn({
    outDir: rawDir,
    repoRoot,
    quiet,
  });
  const producedSite = built?.siteDir ?? path.join(rawDir, nshConfig.name);
  if (!fs.existsSync(path.join(producedSite, "index.html"))) {
    throw new Error(
      `Expected Web PWA output with index.html in ${producedSite}`,
    );
  }

  const destSite = path.join(publishDir, nshConfig.name);
  fs.renameSync(producedSite, destSite);
  fs.writeFileSync(
    path.join(publishDir, MANAGED_RELEASE_MARKER_FILE),
    createManagedMarkerContent({
      scope: "web",
      appId: nshConfig.id,
      version: nshConfig.version,
      build: nshConfig.build,
    }),
    "utf8",
  );
  return publishDir;
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/**
 * Capture and strictly validate the initial `release-manifest.json` baseline
 * before staging or committing any target.
 *
 * Invariants:
 * - If `release-manifest.json` exists, its JSON structure, `targets` array,
 *   1-to-1 `targets <-> artifacts` parity, and canonical artifact paths are
 *   ALWAYS validated before any early return.
 * - For incremental builds (`unbuiltKeys.length > 0`), metadata (`appId`,
 *   `version`, `build`) and every untouched target's directory safety, symlink
 *   containment, byte size, and SHA-256 digest are verified against disk.
 * - Returns an immutable baseline `{ existed, rawBytes, manifestHash, preservedArtifacts }`
 *   that `publishReleaseTransaction` re-checks before commit so mid-build deletion
 *   or tampering of `release-manifest.json` or untouched targets is always rejected.
 */
function captureInitialManifestBaseline({
  outDir,
  rebuiltTargets,
  nshConfig,
  fsOps = fs,
}) {
  const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
  const check = lstatRegularFile(manifestPath, fsOps);
  if (!check.ok) {
    if (check.reason === "missing") {
      return {
        existed: false,
        rawBytes: null,
        manifestHash: null,
        preservedArtifacts: {},
      };
    }
    throw new Error(
      `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} is ${check.reason}: ${manifestPath}`,
    );
  }

  const rawBytes = fsOps.readFileSync(manifestPath);
  const manifestHash = sha256Hex(rawBytes);

  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (err) {
    throw new Error(
      `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} is invalid JSON (${err?.message ?? err})`,
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !parsed.artifacts ||
    typeof parsed.artifacts !== "object" ||
    Array.isArray(parsed.artifacts)
  ) {
    throw new Error(
      `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} has invalid structure`,
    );
  }

  // Always enforce strict `targets <-> artifacts` 1-to-1 parity before any early return.
  if (!Array.isArray(parsed.targets) || parsed.targets.length === 0) {
    throw new Error(
      `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} has invalid "targets" array`,
    );
  }
  const declaredTargetsSet = new Set();
  for (const t of parsed.targets) {
    if (
      typeof t !== "string" ||
      !VALID_TARGETS.includes(t) ||
      declaredTargetsSet.has(t)
    ) {
      throw new Error(
        `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} contains invalid or duplicate target ${JSON.stringify(t)}`,
      );
    }
    declaredTargetsSet.add(t);
  }

  const existingKeys = Object.keys(parsed.artifacts);
  for (const k of existingKeys) {
    if (!VALID_TARGETS.includes(k) || !declaredTargetsSet.has(k)) {
      throw new Error(
        `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} artifacts key "${k}" does not match targets`,
      );
    }
    const entry = parsed.artifacts[k];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(
        `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} has invalid artifacts.${k} entry`,
      );
    }
    if (
      !isCanonicalRelativePosixPath(entry.path) ||
      entry.path !== TARGET_ARTIFACT_REL_PATHS[k]
    ) {
      throw new Error(
        `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} has invalid path for artifacts.${k}: ${JSON.stringify(entry.path)}`,
      );
    }
  }
  for (const t of declaredTargetsSet) {
    if (!Object.hasOwn(parsed.artifacts, t)) {
      throw new Error(
        `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} target "${t}" is missing from artifacts`,
      );
    }
  }

  const rebuiltSet = new Set(rebuiltTargets);
  const unbuiltKeys = existingKeys.filter((k) => !rebuiltSet.has(k));

  if (unbuiltKeys.length === 0) {
    return {
      existed: true,
      rawBytes,
      manifestHash,
      preservedArtifacts: {},
    };
  }

  // Incremental build with preserved targets: strictly verify manifest metadata,
  // symlink containment, and exact byte/SHA-256 parity for every untouched target.
  if (
    parsed.appId !== nshConfig.id ||
    parsed.version !== nshConfig.version ||
    parsed.build !== nshConfig.build
  ) {
    throw new Error(
      `Refusing incremental release: existing ${RELEASE_MANIFEST_FILE} metadata (${parsed.appId} ${parsed.version}/${parsed.build}) does not match current nsh.json (${nshConfig.id} ${nshConfig.version}/${nshConfig.build}); rebuild with --target all`,
    );
  }

  const preservedArtifacts = {};
  for (const target of unbuiltKeys) {
    const entry = parsed.artifacts[target];
    const subdirSafety = checkTargetReleaseDirSafety(
      path.join(outDir, target),
      target,
      fsOps,
    );
    if (!subdirSafety.safe) {
      throw new Error(
        `Refusing incremental release: untouched target "${target}" failed directory safety check: ${subdirSafety.reason}`,
      );
    }

    const contained = resolveContainedNoSymlinkPath(outDir, entry.path, fsOps);
    if (!contained.ok) {
      throw new Error(
        `Refusing incremental release: untouched target "${target}" failed path containment check (${contained.code}): ${contained.reason}`,
      );
    }

    let actual;
    try {
      actual = computeArtifactDigest(contained.fullPath, {
        rootDir: outDir,
        fsOps,
      });
    } catch (err) {
      throw new Error(
        `Refusing incremental release: failed to digest untouched target "${target}": ${err?.message ?? err}`,
      );
    }

    if (
      entry.kind !== actual.kind ||
      entry.sizeBytes !== actual.sizeBytes ||
      (entry.fileCount !== undefined && entry.fileCount !== actual.fileCount) ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      entry.sha256 !== actual.sha256
    ) {
      throw new Error(
        `Refusing incremental release: untouched target "${target}" (${entry.path}) no longer matches ${RELEASE_MANIFEST_FILE} (expected size=${entry.sizeBytes} sha256=${entry.sha256}, actual size=${actual.sizeBytes} sha256=${actual.sha256})`,
      );
    }

    preservedArtifacts[target] = {
      path: entry.path,
      kind: entry.kind,
      sizeBytes: entry.sizeBytes,
      fileCount: entry.fileCount ?? actual.fileCount,
      sha256: entry.sha256,
    };
  }

  return {
    existed: true,
    rawBytes,
    manifestHash,
    preservedArtifacts,
  };
}

/**
 * Re-verify the live `outDir` manifest and every preserved target against the
 * pinned `baseline` captured before staging/preparation.
 */
function verifyAgainstManifestBaseline({ outDir, baseline, fsOps = fs }) {
  const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
  const check = lstatRegularFile(manifestPath, fsOps);

  if (!baseline.existed) {
    if (check.reason !== "missing") {
      throw new Error(
        `Refusing release publish: ${RELEASE_MANIFEST_FILE} appeared unexpectedly during publish preparation`,
      );
    }
    return {};
  }

  if (!check.ok) {
    throw new Error(
      `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} disappeared or became invalid (${check.reason}) during publish preparation`,
    );
  }

  const currentBytes = fsOps.readFileSync(manifestPath);
  const currentHash = sha256Hex(currentBytes);
  if (
    currentHash !== baseline.manifestHash ||
    !currentBytes.equals(baseline.rawBytes)
  ) {
    throw new Error(
      `Refusing release publish: existing ${RELEASE_MANIFEST_FILE} was modified during publish preparation`,
    );
  }

  for (const [target, expectedEntry] of Object.entries(
    baseline.preservedArtifacts,
  )) {
    const subdirSafety = checkTargetReleaseDirSafety(
      path.join(outDir, target),
      target,
      fsOps,
    );
    if (!subdirSafety.safe) {
      throw new Error(
        `Refusing release publish: preserved target "${target}" failed directory safety check during commit preparation: ${subdirSafety.reason}`,
      );
    }

    const contained = resolveContainedNoSymlinkPath(
      outDir,
      expectedEntry.path,
      fsOps,
    );
    if (!contained.ok) {
      throw new Error(
        `Refusing release publish: preserved target "${target}" failed path containment check (${contained.code}): ${contained.reason}`,
      );
    }

    let actual;
    try {
      actual = computeArtifactDigest(contained.fullPath, {
        rootDir: outDir,
        fsOps,
      });
    } catch (err) {
      throw new Error(
        `Refusing release publish: failed to digest preserved target "${target}": ${err?.message ?? err}`,
      );
    }

    if (
      expectedEntry.kind !== actual.kind ||
      expectedEntry.sizeBytes !== actual.sizeBytes ||
      expectedEntry.fileCount !== actual.fileCount ||
      expectedEntry.sha256 !== actual.sha256
    ) {
      throw new Error(
        `Refusing release publish: preserved target "${target}" (${expectedEntry.path}) changed during publish preparation (expected sha256=${expectedEntry.sha256}, actual sha256=${actual.sha256})`,
      );
    }
  }

  return baseline.preservedArtifacts;
}

/**
 * Two-phase transactional multi-target publisher.
 *
 * Phase 1 (Prepare):
 * - Validates root dir, all target dirs, and untouched targets in existing manifest.
 * - Materializes all `readyDir` siblings on the target filesystem without touching
 *   any live target directory, root marker, or `release-manifest.json`.
 * - Re-verifies target safety, (`dev`, `ino`) identity, and untouched targets.
 *
 * Phase 2 (Commit + Reverse Rollback):
 * - Swaps all targets while retaining all target backups, root marker backup, and
 *   manifest backup until every target, root marker, and manifest has been committed.
 * - On any error at any step, unwinds all committed steps in strict reverse order,
 *   restoring original targets, root marker, and manifest before cleaning up temp dirs.
 * - Deletes backups only after the entire transaction succeeds.
 */
export function publishReleaseTransaction({
  outDir,
  targets,
  stagedByTarget,
  nshConfig,
  initialManifestBaseline,
  fsOps = fs,
}) {
  const rootSafety = checkTargetReleaseDirSafety(outDir, "root", fsOps);
  if (!rootSafety.safe) {
    throw new Error(rootSafety.reason);
  }
  const initialOutDirIdentity = readDirIdentity(outDir, fsOps);
  const outDirExistedInitially = initialOutDirIdentity.exists;
  const outDirWasNonEmptyInitially =
    outDirExistedInitially && fsOps.readdirSync(outDir).length > 0;

  // Use caller-pinned baseline (captured before staging) when provided, and
  // verify it right away before mutating `<outDir>` with any staging entries.
  const manifestBaseline =
    initialManifestBaseline ??
    captureInitialManifestBaseline({
      outDir,
      rebuiltTargets: targets,
      nshConfig,
      fsOps,
    });
  if (initialManifestBaseline) {
    verifyAgainstManifestBaseline({
      outDir,
      baseline: manifestBaseline,
      fsOps,
    });
  }

  const rootMarkerPath = path.join(outDir, MANAGED_RELEASE_MARKER_FILE);
  const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
  const initialRootMarkerCheck = lstatRegularFile(rootMarkerPath, fsOps);
  if (!initialRootMarkerCheck.ok && initialRootMarkerCheck.reason !== "missing") {
    throw new Error(
      `Refusing release publish: ${MANAGED_RELEASE_MARKER_FILE} is ${initialRootMarkerCheck.reason}`,
    );
  }
  const initialManifestCheck = lstatRegularFile(manifestPath, fsOps);
  if (!initialManifestCheck.ok && initialManifestCheck.reason !== "missing") {
    throw new Error(
      `Refusing release publish: ${RELEASE_MANIFEST_FILE} is ${initialManifestCheck.reason}`,
    );
  }

  const txNonce = crypto.randomBytes(6).toString("hex");
  const targetPlans = targets.map((target) => {
    const targetDir = path.join(outDir, target);
    const safety = checkTargetReleaseDirSafety(targetDir, target, fsOps);
    if (!safety.safe) {
      throw new Error(safety.reason);
    }
    return {
      target,
      targetDir,
      stagedTargetDir: stagedByTarget.get(target),
      initialIdentity: readDirIdentity(targetDir, fsOps),
      readyDir: path.join(outDir, `.koe-release-ready-${target}-${txNonce}`),
      backupDir: path.join(outDir, `.koe-release-backup-${target}-${txNonce}`),
      hadExisting: false,
      digest: null,
    };
  });

  fsOps.mkdirSync(outDir, { recursive: true });

  const cleanupReadyArtifacts = (tempFiles = []) => {
    for (const plan of targetPlans) {
      try {
        fsOps.rmSync(plan.readyDir, { recursive: true, force: true });
      } catch {
        // Preserve primary error.
      }
    }
    for (const filePath of tempFiles) {
      try {
        fsOps.rmSync(filePath, { force: true });
      } catch {
        // Preserve primary error.
      }
    }
    if (!outDirExistedInitially) {
      try {
        if (fsOps.readdirSync(outDir).length === 0) {
          fsOps.rmdirSync(outDir);
        }
      } catch {
        // Best-effort empty dir cleanup.
      }
    }
  };

  // Phase 1: materialize all `readyDir`s on the target filesystem and compute new digests.
  try {
    for (const plan of targetPlans) {
      try {
        fsOps.renameSync(plan.stagedTargetDir, plan.readyDir);
      } catch (err) {
        if (err && err.code === "EXDEV") {
          fsOps.cpSync(plan.stagedTargetDir, plan.readyDir, {
            recursive: true,
            force: false,
            errorOnExist: true,
            verbatimSymlinks: true,
          });
          fsOps.rmSync(plan.stagedTargetDir, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
      const relPosix = TARGET_ARTIFACT_REL_PATHS[plan.target];
      const artifactLeaf = relPosix.slice(`${plan.target}/`.length);
      plan.digest = computeArtifactDigest(
        path.join(plan.readyDir, artifactLeaf),
        { rootDir: plan.readyDir, fsOps },
      );
    }
  } catch (prepErr) {
    cleanupReadyArtifacts();
    throw prepErr;
  }

  // Pre-commit re-verification: confirm root safety, target identities, and
  // untouched manifest targets did not change during Phase 1 preparation.
  let preservedArtifacts;
  let hadRootMarker = false;
  let hadManifest = false;
  try {
    const preCommitOutStat = fsOps.lstatSync(outDir);
    if (preCommitOutStat.isSymbolicLink() || !preCommitOutStat.isDirectory()) {
      throw new Error(
        `Refusing to publish into non-directory or symlink release root: ${outDir}`,
      );
    }
    if (outDirExistedInitially) {
      if (
        preCommitOutStat.dev !== initialOutDirIdentity.dev ||
        preCommitOutStat.ino !== initialOutDirIdentity.ino
      ) {
        throw new Error(
          `Refusing release publish: release root directory identity changed during preparation: ${outDir}`,
        );
      }
    }
    if (outDirWasNonEmptyInitially) {
      const preCommitRootSafety = checkTargetReleaseDirSafety(
        outDir,
        "root",
        fsOps,
      );
      if (!preCommitRootSafety.safe) {
        throw new Error(preCommitRootSafety.reason);
      }
    } else {
      const expectedReadyNames = new Set(
        targetPlans.map((plan) => path.basename(plan.readyDir)),
      );
      const unexpectedEntries = fsOps
        .readdirSync(outDir)
        .filter((name) => !expectedReadyNames.has(name));
      if (unexpectedEntries.length > 0) {
        throw new Error(
          `Refusing release publish: unexpected entries appeared in new release directory (${unexpectedEntries.join(", ")})`,
        );
      }
    }

    preservedArtifacts = verifyAgainstManifestBaseline({
      outDir,
      baseline: manifestBaseline,
      fsOps,
    });

    for (const plan of targetPlans) {
      const preSwapSafety = checkTargetReleaseDirSafety(
        plan.targetDir,
        plan.target,
        fsOps,
      );
      if (!preSwapSafety.safe) {
        throw new Error(preSwapSafety.reason);
      }
      const preSwapIdentity = readDirIdentity(plan.targetDir, fsOps);
      if (!plan.initialIdentity.exists && preSwapIdentity.exists) {
        throw new Error(
          `Refusing to overwrite target release directory that appeared during publish preparation: ${plan.targetDir}`,
        );
      }
      if (
        plan.initialIdentity.exists &&
        preSwapIdentity.exists &&
        (plan.initialIdentity.dev !== preSwapIdentity.dev ||
          plan.initialIdentity.ino !== preSwapIdentity.ino)
      ) {
        throw new Error(
          `Refusing to overwrite target release directory whose identity changed during publish preparation: ${plan.targetDir}`,
        );
      }
      plan.hadExisting = preSwapIdentity.exists;
    }

    const preMarkerCheck = lstatRegularFile(rootMarkerPath, fsOps);
    if (!preMarkerCheck.ok && preMarkerCheck.reason !== "missing") {
      throw new Error(
        `Refusing release publish: ${MANAGED_RELEASE_MARKER_FILE} is ${preMarkerCheck.reason}`,
      );
    }
    hadRootMarker = preMarkerCheck.ok;

    const preManifestCheck = lstatRegularFile(manifestPath, fsOps);
    if (!preManifestCheck.ok && preManifestCheck.reason !== "missing") {
      throw new Error(
        `Refusing release publish: ${RELEASE_MANIFEST_FILE} is ${preManifestCheck.reason}`,
      );
    }
    hadManifest = preManifestCheck.ok;
  } catch (verifyErr) {
    cleanupReadyArtifacts();
    throw verifyErr;
  }

  // Assemble deterministic manifest from newly staged digests + verified preserved entries.
  const newDigestByTarget = new Map(
    targetPlans.map((plan) => [plan.target, plan.digest]),
  );
  const artifacts = {};
  for (const target of VALID_TARGETS) {
    const relPath = TARGET_ARTIFACT_REL_PATHS[target];
    if (newDigestByTarget.has(target)) {
      const digest = newDigestByTarget.get(target);
      artifacts[target] = {
        path: relPath,
        kind: digest.kind,
        sizeBytes: digest.sizeBytes,
        fileCount: digest.fileCount,
        sha256: digest.sha256,
      };
    } else if (Object.hasOwn(preservedArtifacts, target)) {
      artifacts[target] = preservedArtifacts[target];
    }
  }

  const manifest = {
    schemaVersion: 1,
    name: nshConfig.name,
    appId: nshConfig.id,
    version: nshConfig.version,
    build: nshConfig.build,
    builtAt: new Date().toISOString(),
    targets: Object.keys(artifacts),
    artifacts,
  };

  const rootMarkerContent = createManagedMarkerContent({
    scope: "root",
    appId: nshConfig.id,
    version: nshConfig.version,
    build: nshConfig.build,
  });
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;

  const rootMarkerTmp = path.join(
    outDir,
    `.${MANAGED_RELEASE_MARKER_FILE}.tmp-${txNonce}`,
  );
  const rootMarkerBackup = path.join(
    outDir,
    `.${MANAGED_RELEASE_MARKER_FILE}.bak-${txNonce}`,
  );
  const manifestTmp = path.join(
    outDir,
    `.${RELEASE_MANIFEST_FILE}.tmp-${txNonce}`,
  );
  const manifestBackup = path.join(
    outDir,
    `.${RELEASE_MANIFEST_FILE}.bak-${txNonce}`,
  );

  // Phase 2: commit all targets, root marker, and manifest while preserving every backup.
  const journal = [];
  const tempFiles = [rootMarkerTmp, manifestTmp];

  try {
    for (const plan of targetPlans) {
      if (plan.hadExisting) {
        fsOps.renameSync(plan.targetDir, plan.backupDir);
        journal.push({
          kind: "target-backed-up",
          target: plan.target,
          targetDir: plan.targetDir,
          backupDir: plan.backupDir,
        });
      }
      fsOps.renameSync(plan.readyDir, plan.targetDir);
      journal.push({
        kind: "target-swapped",
        target: plan.target,
        targetDir: plan.targetDir,
        readyDir: plan.readyDir,
      });
    }

    fsOps.writeFileSync(rootMarkerTmp, rootMarkerContent, "utf8");
    if (hadRootMarker) {
      fsOps.renameSync(rootMarkerPath, rootMarkerBackup);
      journal.push({
        kind: "file-backed-up",
        targetPath: rootMarkerPath,
        backupPath: rootMarkerBackup,
      });
    }
    fsOps.renameSync(rootMarkerTmp, rootMarkerPath);
    journal.push({
      kind: "file-swapped",
      targetPath: rootMarkerPath,
      tmpPath: rootMarkerTmp,
    });

    fsOps.writeFileSync(manifestTmp, manifestContent, "utf8");
    if (hadManifest) {
      fsOps.renameSync(manifestPath, manifestBackup);
      journal.push({
        kind: "file-backed-up",
        targetPath: manifestPath,
        backupPath: manifestBackup,
      });
    }
    fsOps.renameSync(manifestTmp, manifestPath);
    journal.push({
      kind: "file-swapped",
      targetPath: manifestPath,
      tmpPath: manifestTmp,
    });
  } catch (commitErr) {
    // Reverse rollback of every committed target and root file.
    for (let i = journal.length - 1; i >= 0; i -= 1) {
      const entry = journal[i];
      try {
        if (entry.kind === "file-swapped") {
          try {
            fsOps.renameSync(entry.targetPath, entry.tmpPath);
          } catch {
            fsOps.rmSync(entry.targetPath, { force: true });
          }
        } else if (entry.kind === "file-backed-up") {
          fsOps.renameSync(entry.backupPath, entry.targetPath);
        } else if (entry.kind === "target-swapped") {
          fsOps.renameSync(entry.targetDir, entry.readyDir);
        } else if (entry.kind === "target-backed-up") {
          fsOps.renameSync(entry.backupDir, entry.targetDir);
        }
      } catch {
        // Continue best-effort unwinding of remaining entries while preserving primary error.
      }
    }
    cleanupReadyArtifacts(tempFiles);
    throw commitErr;
  }

  // Transaction fully committed: verify and remove backups.
  for (const plan of targetPlans) {
    if (plan.hadExisting && fsOps.existsSync(plan.backupDir)) {
      const backupSafety = checkTargetReleaseDirSafety(
        plan.backupDir,
        plan.target,
        fsOps,
      );
      if (!backupSafety.safe) {
        throw new Error(
          `Preserved unverified backup directory ${plan.backupDir}: ${backupSafety.reason}`,
        );
      }
      fsOps.rmSync(plan.backupDir, { recursive: true, force: true });
    }
  }
  if (hadRootMarker && fsOps.existsSync(rootMarkerBackup)) {
    fsOps.rmSync(rootMarkerBackup, { force: true });
  }
  if (hadManifest && fsOps.existsSync(manifestBackup)) {
    fsOps.rmSync(manifestBackup, { force: true });
  }

  return {
    manifestPath,
    manifest,
  };
}

/**
 * Build one or all release targets (`macos`, `android`, `web`) into `outDir`
 * with full staging, two-phase transactional swap, managed markers, and `release-manifest.json`.
 *
 * @param {{
 *   target?: string;
 *   outDir?: string;
 *   repoRoot?: string;
 *   quiet?: boolean;
 *   runNsh?: (args: string[], opts: { cwd: string; quiet: boolean }) => void;
 *   buildWebFn?: typeof buildWeb;
 *   fsOps?: typeof fs;
 * }} [options]
 */
export function buildRelease(options = {}) {
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : REPO_ROOT;
  const targets = resolveTargets(options.target ?? ALL_TARGET);
  const requestedOut =
    options.outDir !== undefined
      ? options.outDir
      : path.join(repoRoot, "dist", "release");

  const { outDir } = validateOutDir(requestedOut, repoRoot);
  const nshConfig = readNshConfig(repoRoot);
  if (nshConfig.id !== KOE_APP_ID) {
    throw new Error(
      `Unexpected nsh.json id "${nshConfig.id}"; expected "${KOE_APP_ID}"`,
    );
  }

  const fsOps = options.fsOps ?? fs;

  // Fast-fail before invoking any packager if `<outDir>`, any `<outDir>/<target>`,
  // or any untouched target in an existing manifest is unsafe or tampered.
  const rootSafety = checkTargetReleaseDirSafety(outDir, "root", fsOps);
  if (!rootSafety.safe) {
    throw new Error(rootSafety.reason);
  }
  for (const target of targets) {
    const targetSafety = checkTargetReleaseDirSafety(
      path.join(outDir, target),
      target,
      fsOps,
    );
    if (!targetSafety.safe) {
      throw new Error(targetSafety.reason);
    }
  }
  const initialManifestBaseline = captureInitialManifestBaseline({
    outDir,
    rebuiltTargets: targets,
    nshConfig,
    fsOps,
  });

  const runNsh = options.runNsh ?? defaultRunNsh;
  const buildWebFn = options.buildWebFn ?? buildWeb;
  const quiet = Boolean(options.quiet);

  // Stage all requested targets inside an isolated temp root so partial failures
  // never modify `<outDir>`.
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "koe-release-stage-"));
  try {
    const stagedByTarget = new Map();
    for (const target of targets) {
      if (target === "macos") {
        stagedByTarget.set(
          target,
          stageMacosTarget({ stageRoot, nshConfig, repoRoot, runNsh, quiet }),
        );
      } else if (target === "android") {
        stagedByTarget.set(
          target,
          stageAndroidTarget({ stageRoot, nshConfig, repoRoot, runNsh, quiet }),
        );
      } else if (target === "web") {
        stagedByTarget.set(
          target,
          stageWebTarget({ stageRoot, nshConfig, repoRoot, buildWebFn, quiet }),
        );
      }
    }

    const { manifestPath, manifest } = publishReleaseTransaction({
      outDir,
      targets,
      stagedByTarget,
      nshConfig,
      initialManifestBaseline,
      fsOps,
    });

    return {
      outDir,
      targets,
      manifestPath,
      manifest,
    };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function main() {
  try {
    const { target, outDir, showHelp } = parseArgs(process.argv.slice(2));
    if (showHelp) {
      console.log(
        "Usage: node scripts/release/build-release.mjs [--target macos|android|web|all] [--out <dir>]\n\nDefaults to --target all --out dist/release.",
      );
      return;
    }
    const built = buildRelease({ target, outDir });
    console.log(
      `✓ Built koe release (${built.targets.join(", ")}) in ${built.outDir}`,
    );
    for (const t of built.targets) {
      const info = built.manifest.artifacts[t];
      console.log(
        `  - ${t}: ${info.path} (${formatBytes(info.sizeBytes)}, ${info.sizeBytes} B, sha256:${info.sha256.slice(0, 16)}...)`,
      );
    }
  } catch (err) {
    console.error(`build-release failed: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  main();
}
