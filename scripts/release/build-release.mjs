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
  lstatRegularFile,
  readNshConfig,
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

function writeFileAtomic(filePath, content, fsOps = fs) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${base}.tmp-${nonce}`);
  try {
    fsOps.writeFileSync(tmpPath, content, "utf8");
    fsOps.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fsOps.rmSync(tmpPath, { force: true });
    } catch {
      // Preserve primary error.
    }
    throw err;
  }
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

function readExistingManifestArtifacts(outDir, nshConfig) {
  const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
  const check = lstatRegularFile(manifestPath);
  if (!check.ok) {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.appId !== nshConfig.id ||
      parsed.version !== nshConfig.version ||
      parsed.build !== nshConfig.build ||
      !parsed.artifacts ||
      typeof parsed.artifacts !== "object"
    ) {
      return {};
    }
    return parsed.artifacts;
  } catch {
    return {};
  }
}

/**
 * Build one or all release targets (`macos`, `android`, `web`) into `outDir`
 * with full staging, atomic swap, managed markers, and `release-manifest.json`.
 *
 * @param {{
 *   target?: string;
 *   outDir?: string;
 *   repoRoot?: string;
 *   quiet?: boolean;
 *   runNsh?: (args: string[], opts: { cwd: string; quiet: boolean }) => void;
 *   buildWebFn?: typeof buildWeb;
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

  // Fast-fail before invoking any packager if `<outDir>` or any `<outDir>/<target>` is unsafe.
  const rootSafety = checkTargetReleaseDirSafety(outDir, "root");
  if (!rootSafety.safe) {
    throw new Error(rootSafety.reason);
  }
  for (const target of targets) {
    const targetSafety = checkTargetReleaseDirSafety(
      path.join(outDir, target),
      target,
    );
    if (!targetSafety.safe) {
      throw new Error(targetSafety.reason);
    }
  }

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

    // Re-check `<outDir>` safety right before creating/writing root marker.
    const prePublishRootSafety = checkTargetReleaseDirSafety(outDir, "root");
    if (!prePublishRootSafety.safe) {
      throw new Error(prePublishRootSafety.reason);
    }

    fs.mkdirSync(outDir, { recursive: true });
    writeFileAtomic(
      path.join(outDir, MANAGED_RELEASE_MARKER_FILE),
      createManagedMarkerContent({
        scope: "root",
        appId: nshConfig.id,
        version: nshConfig.version,
        build: nshConfig.build,
      }),
    );

    // Publish each target via same-filesystem atomic swap.
    for (const target of targets) {
      publishStagedTargetDir({
        stagedTargetDir: stagedByTarget.get(target),
        outDir,
        targetDir: path.join(outDir, target),
        target,
      });
    }

    // Preserve previously built targets that still exist on disk if this was a single-target run.
    const priorArtifacts = readExistingManifestArtifacts(outDir, nshConfig);
    const artifacts = {};

    for (const target of VALID_TARGETS) {
      const relPath = TARGET_ARTIFACT_REL_PATHS[target];
      const fullPath = path.join(outDir, relPath);
      if (targets.includes(target)) {
        const digest = computeArtifactDigest(fullPath);
        artifacts[target] = {
          path: relPath,
          kind: digest.kind,
          sizeBytes: digest.sizeBytes,
          fileCount: digest.fileCount,
          sha256: digest.sha256,
        };
      } else if (priorArtifacts[target] && fs.existsSync(fullPath)) {
        const digest = computeArtifactDigest(fullPath);
        artifacts[target] = {
          path: relPath,
          kind: digest.kind,
          sizeBytes: digest.sizeBytes,
          fileCount: digest.fileCount,
          sha256: digest.sha256,
        };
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

    const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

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
