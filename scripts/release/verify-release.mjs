#!/usr/bin/env node
/**
 * Deterministic verifier for koe's three-platform release bundle.
 *
 * Validates:
 * - macOS (`<dir>/macos/koe.app`): bundle structure, `plutil -convert json -o -`
 *   parsed `Contents/Info.plist` (`CFBundleIdentifier === "dev.eruoo.koe"`,
 *   `CFBundleShortVersionString` & `CFBundleVersion` matching `nsh.json`,
 *   executable `CFBundleExecutable` binary), and `codesign --verify --deep --strict`.
 * - Android (`<dir>/android/koe.apk`): non-empty regular `.apk`, auto-discovered
 *   Android SDK `build-tools/<ver>/aapt2` (with `AAPT2_BIN` override), `aapt2 dump badging`
 *   verifying `package: name='dev.eruoo.koe'`, `versionName`/`versionCode`,
 *   `targetSdkVersion:'36'`, and exact `native-code: 'arm64-v8a'` only.
 * - Web (`<dir>/web/koe`): full delegation to `scripts/web/verify-web.mjs`
 *   (41 hashed assets, `_headers`, CSP, `manifest.webmanifest`, MediaSession, ESM graph).
 * - Manifest (`<dir>/release-manifest.json`, when present): validates metadata,
 *   relative path safety, artifact existence, exact byte size, and SHA-256 checksums.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { verifyWebDir } from "../web/verify-web.mjs";
import {
  ALL_TARGET,
  ANDROID_TARGET_ABI,
  KOE_APP_ID,
  RELEASE_MANIFEST_FILE,
  REPO_ROOT,
  TARGET_ARTIFACT_REL_PATHS,
  VALID_TARGETS,
  computeArtifactDigest,
  formatBytes,
  lstatRegularFile,
  readNshConfig,
  resolveTargets,
} from "./release-common.mjs";

const __filename = fileURLToPath(import.meta.url);

export function parseArgs(argv, repoRoot = REPO_ROOT) {
  let rawTarget = ALL_TARGET;
  let positionalDir = null;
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
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else if (positionalDir === null) {
      positionalDir = arg;
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`);
    }
  }

  if (showHelp) {
    return {
      target: ALL_TARGET,
      targets: [...VALID_TARGETS],
      releaseDir: path.join(repoRoot, "dist", "release"),
      showHelp: true,
    };
  }

  const targets = resolveTargets(rawTarget);
  const releaseDir = positionalDir
    ? path.resolve(positionalDir)
    : path.join(repoRoot, "dist", "release");

  return {
    target: rawTarget.trim().toLowerCase(),
    targets,
    releaseDir,
    showHelp: false,
  };
}

function defaultExecCmd(command, args) {
  const res = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    error: res.error ?? null,
  };
}

function parseVersionTuple(dirName) {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-(.+))?$/.exec(dirName);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] ?? null,
  };
}

export function compareBuildToolsVersionsDesc(a, b) {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  if (va && vb) {
    if (va.major !== vb.major) return vb.major - va.major;
    if (va.minor !== vb.minor) return vb.minor - va.minor;
    if (va.patch !== vb.patch) return vb.patch - va.patch;
    if (va.prerelease === null && vb.prerelease !== null) return -1;
    if (va.prerelease !== null && vb.prerelease === null) return 1;
    return a < b ? 1 : a > b ? -1 : 0;
  }
  if (va) return -1;
  if (vb) return 1;
  return a < b ? 1 : a > b ? -1 : 0;
}

function isExecutableFile(filePath, fsOps = fs) {
  try {
    const stat = fsOps.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fsOps.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate Android SDK `aapt2` binary.
 * Resolution order:
 * 1. `AAPT2_BIN` environment override (if set, must exist and be executable)
 * 2. Latest `build-tools/<ver>/aapt2` under `$ANDROID_HOME`, `$ANDROID_SDK_ROOT`,
 *    `~/Library/Android/sdk`, or `~/Android/Sdk`
 * 3. `aapt2` on `$PATH`
 *
 * @param {{ env?: NodeJS.ProcessEnv; fsOps?: typeof fs; homedir?: string }} [options]
 */
export function findAapt2Binary(options = {}) {
  const env = options.env ?? process.env;
  const fsOps = options.fsOps ?? fs;
  const homedir = options.homedir ?? os.homedir();

  if (typeof env.AAPT2_BIN === "string" && env.AAPT2_BIN.trim().length > 0) {
    const explicit = path.resolve(env.AAPT2_BIN.trim());
    if (isExecutableFile(explicit, fsOps)) {
      return { bin: explicit, error: null };
    }
    return {
      bin: null,
      error: `AAPT2_BIN is set to "${env.AAPT2_BIN}" but is not an executable file`,
    };
  }

  const sdkCandidates = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    path.join(homedir, "Library", "Android", "sdk"),
    path.join(homedir, "Android", "Sdk"),
  ]
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .map((v) => path.resolve(v.trim()));

  const uniqueSdkRoots = [...new Set(sdkCandidates)];
  for (const sdkRoot of uniqueSdkRoots) {
    const buildToolsDir = path.join(sdkRoot, "build-tools");
    let entries;
    try {
      entries = fsOps.readdirSync(buildToolsDir);
    } catch {
      continue;
    }
    const sorted = [...entries].sort(compareBuildToolsVersionsDesc);
    for (const ver of sorted) {
      const candidate = path.join(buildToolsDir, ver, "aapt2");
      if (isExecutableFile(candidate, fsOps)) {
        return { bin: candidate, error: null };
      }
    }
  }

  const pathDirs = (env.PATH ?? "")
    .split(path.delimiter)
    .filter((d) => d.length > 0);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "aapt2");
    if (isExecutableFile(candidate, fsOps)) {
      return { bin: candidate, error: null };
    }
  }

  return {
    bin: null,
    error: `Unable to locate Android aapt2 binary (checked AAPT2_BIN, ${uniqueSdkRoots.join(", ")}, and PATH)`,
  };
}

/**
 * Parse key fields from `aapt2 dump badging <apk>` output.
 *
 * @param {string} output
 */
export function parseAapt2Badging(output) {
  const text = String(output ?? "").replace(/\r\n/g, "\n");
  const pkgLineMatch = /^package:\s*(.+)$/m.exec(text);
  let packageName = null;
  let versionCode = null;
  let versionName = null;

  if (pkgLineMatch) {
    const line = pkgLineMatch[1];
    packageName = /\bname='([^']*)'/.exec(line)?.[1] ?? null;
    versionCode = /\bversionCode='([^']*)'/.exec(line)?.[1] ?? null;
    versionName = /\bversionName='([^']*)'/.exec(line)?.[1] ?? null;
  }

  const sdkVersion =
    /^(?:minSdkVersion|sdkVersion):'([^']*)'$/m.exec(text)?.[1] ?? null;
  const targetSdkVersion =
    /^targetSdkVersion:'([^']*)'$/m.exec(text)?.[1] ?? null;

  const nativeCodes = [];
  const nativeCodeLineRegex = /^native-code:\s*(.+)$/gm;
  let match;
  while ((match = nativeCodeLineRegex.exec(text)) !== null) {
    const tokens = match[1].matchAll(/'([^']+)'/g);
    for (const tok of tokens) {
      if (!nativeCodes.includes(tok[1])) {
        nativeCodes.push(tok[1]);
      }
    }
  }

  return {
    packageName,
    versionCode,
    versionName,
    sdkVersion,
    targetSdkVersion,
    nativeCodes,
  };
}

/**
 * Verify macOS `.app` bundle structure, `Info.plist`, executable binary, and `codesign`.
 *
 * @param {string} releaseDir
 * @param {{ nshConfig: ReturnType<typeof readNshConfig>; execCmd?: typeof defaultExecCmd }} options
 */
export function verifyMacosRelease(releaseDir, options) {
  const { nshConfig, execCmd = defaultExecCmd } = options;
  const errors = [];
  const appPath = path.join(releaseDir, TARGET_ARTIFACT_REL_PATHS.macos);

  let appStat;
  try {
    appStat = fs.lstatSync(appPath);
  } catch {
    return {
      ok: false,
      errors: [`[macos] Missing macOS app bundle: ${appPath}`],
      summary: null,
    };
  }

  if (appStat.isSymbolicLink() || !appStat.isDirectory()) {
    return {
      ok: false,
      errors: [`[macos] Expected real directory for ${appPath}`],
      summary: null,
    };
  }

  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const infoPlistPath = path.join(contentsDir, "Info.plist");

  if (!fs.existsSync(contentsDir) || !fs.lstatSync(contentsDir).isDirectory()) {
    errors.push(`[macos] Missing Contents/ directory in ${appPath}`);
  }
  if (!fs.existsSync(macosDir) || !fs.lstatSync(macosDir).isDirectory()) {
    errors.push(`[macos] Missing Contents/MacOS/ directory in ${appPath}`);
  }

  const plistCheck = lstatRegularFile(infoPlistPath);
  let plist = null;
  let executablePath = null;

  if (!plistCheck.ok) {
    errors.push(
      `[macos] Missing or invalid Contents/Info.plist (${plistCheck.reason}): ${infoPlistPath}`,
    );
  } else {
    const plutilRes = execCmd("plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      infoPlistPath,
    ]);
    if (plutilRes.error) {
      errors.push(
        `[macos] Failed to invoke plutil: ${plutilRes.error.message}`,
      );
    } else if (plutilRes.status !== 0) {
      errors.push(
        `[macos] plutil failed to parse Info.plist (exit ${plutilRes.status}): ${plutilRes.stderr.trim()}`,
      );
    } else {
      try {
        plist = JSON.parse(plutilRes.stdout);
      } catch (err) {
        errors.push(
          `[macos] plutil produced invalid JSON: ${err?.message ?? err}`,
        );
      }
    }
  }

  if (plist && typeof plist === "object") {
    if (plist.CFBundleIdentifier !== nshConfig.id) {
      errors.push(
        `[macos] CFBundleIdentifier mismatch: expected "${nshConfig.id}", got ${JSON.stringify(plist.CFBundleIdentifier)}`,
      );
    }
    if (plist.CFBundleShortVersionString !== nshConfig.version) {
      errors.push(
        `[macos] CFBundleShortVersionString mismatch: expected "${nshConfig.version}", got ${JSON.stringify(plist.CFBundleShortVersionString)}`,
      );
    }
    if (String(plist.CFBundleVersion ?? "") !== String(nshConfig.build)) {
      errors.push(
        `[macos] CFBundleVersion mismatch: expected "${nshConfig.build}", got ${JSON.stringify(plist.CFBundleVersion)}`,
      );
    }

    const execName = plist.CFBundleExecutable;
    if (
      typeof execName !== "string" ||
      execName.trim().length === 0 ||
      execName.includes("/") ||
      execName.includes("\\") ||
      execName === "." ||
      execName === ".."
    ) {
      errors.push(
        `[macos] Invalid CFBundleExecutable value: ${JSON.stringify(execName)}`,
      );
    } else {
      executablePath = path.join(macosDir, execName);
      const execCheck = lstatRegularFile(executablePath);
      if (!execCheck.ok) {
        errors.push(
          `[macos] CFBundleExecutable binary is ${execCheck.reason}: ${executablePath}`,
        );
      } else {
        if (execCheck.stat.size === 0) {
          errors.push(
            `[macos] CFBundleExecutable binary is empty (0 bytes): ${executablePath}`,
          );
        }
        if ((execCheck.stat.mode & 0o111) === 0) {
          errors.push(
            `[macos] CFBundleExecutable binary is not executable: ${executablePath}`,
          );
        }
      }
    }
  }

  let codesignOk = false;
  const codesignRes = execCmd("codesign", [
    "--verify",
    "--deep",
    "--strict",
    appPath,
  ]);
  if (codesignRes.error) {
    errors.push(
      `[macos] Failed to invoke codesign: ${codesignRes.error.message}`,
    );
  } else if (codesignRes.status !== 0) {
    errors.push(
      `[macos] codesign --verify --deep --strict failed (exit ${codesignRes.status}): ${codesignRes.stderr.trim() || codesignRes.stdout.trim()}`,
    );
  } else {
    codesignOk = true;
  }

  let sizeBytes = 0;
  let fileCount = 0;
  try {
    const digest = computeArtifactDigest(appPath);
    sizeBytes = digest.sizeBytes;
    fileCount = digest.fileCount;
  } catch (err) {
    errors.push(
      `[macos] Failed to traverse app bundle ${appPath}: ${err?.message ?? err}`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      appPath,
      sizeBytes,
      fileCount,
      bundleId: plist?.CFBundleIdentifier ?? null,
      version: plist?.CFBundleShortVersionString ?? null,
      build: plist?.CFBundleVersion ?? null,
      executable: plist?.CFBundleExecutable ?? null,
      codesignOk,
    },
  };
}

/**
 * Verify Android `.apk` via `aapt2 dump badging`.
 *
 * @param {string} releaseDir
 * @param {{
 *   nshConfig: ReturnType<typeof readNshConfig>;
 *   execCmd?: typeof defaultExecCmd;
 *   env?: NodeJS.ProcessEnv;
 *   aapt2Bin?: string;
 * }} options
 */
export function verifyAndroidRelease(releaseDir, options) {
  const {
    nshConfig,
    execCmd = defaultExecCmd,
    env = process.env,
    aapt2Bin,
  } = options;
  const errors = [];
  const apkPath = path.join(releaseDir, TARGET_ARTIFACT_REL_PATHS.android);

  const apkCheck = lstatRegularFile(apkPath);
  if (!apkCheck.ok) {
    return {
      ok: false,
      errors: [
        `[android] Missing or invalid APK (${apkCheck.reason}): ${apkPath}`,
      ],
      summary: null,
    };
  }
  if (apkCheck.stat.size <= 0) {
    return {
      ok: false,
      errors: [`[android] APK file is empty (0 bytes): ${apkPath}`],
      summary: null,
    };
  }

  let resolvedAapt2 = aapt2Bin ?? null;
  if (!resolvedAapt2) {
    const found = findAapt2Binary({ env });
    if (!found.bin) {
      return {
        ok: false,
        errors: [`[android] ${found.error}`],
        summary: null,
      };
    }
    resolvedAapt2 = found.bin;
  }

  const aaptRes = execCmd(resolvedAapt2, ["dump", "badging", apkPath]);
  if (aaptRes.error) {
    return {
      ok: false,
      errors: [
        `[android] Failed to invoke aapt2 (${resolvedAapt2}): ${aaptRes.error.message}`,
      ],
      summary: null,
    };
  }
  if (aaptRes.status !== 0) {
    return {
      ok: false,
      errors: [
        `[android] aapt2 dump badging failed (exit ${aaptRes.status}): ${aaptRes.stderr.trim() || aaptRes.stdout.trim()}`,
      ],
      summary: null,
    };
  }

  const badging = parseAapt2Badging(aaptRes.stdout);
  if (badging.packageName !== nshConfig.id) {
    errors.push(
      `[android] APK package name mismatch: expected "${nshConfig.id}", got ${JSON.stringify(badging.packageName)}`,
    );
  }
  if (badging.versionName !== nshConfig.version) {
    errors.push(
      `[android] APK versionName mismatch: expected "${nshConfig.version}", got ${JSON.stringify(badging.versionName)}`,
    );
  }
  if (badging.versionCode !== String(nshConfig.build)) {
    errors.push(
      `[android] APK versionCode mismatch: expected "${nshConfig.build}", got ${JSON.stringify(badging.versionCode)}`,
    );
  }
  if (badging.targetSdkVersion !== String(nshConfig.androidTargetSdk)) {
    errors.push(
      `[android] APK targetSdkVersion mismatch: expected "${nshConfig.androidTargetSdk}", got ${JSON.stringify(badging.targetSdkVersion)}`,
    );
  }
  if (badging.nativeCodes.length === 0) {
    errors.push(
      `[android] APK is missing native-code declaration (expected ['${ANDROID_TARGET_ABI}'])`,
    );
  } else {
    const unexpectedAbis = badging.nativeCodes.filter(
      (abi) => abi !== ANDROID_TARGET_ABI,
    );
    if (!badging.nativeCodes.includes(ANDROID_TARGET_ABI)) {
      errors.push(
        `[android] APK missing required ABI "${ANDROID_TARGET_ABI}" (found: ${badging.nativeCodes.join(", ")})`,
      );
    }
    if (unexpectedAbis.length > 0) {
      errors.push(
        `[android] APK contains unexpected ABI(s): ${unexpectedAbis.join(", ")} (only "${ANDROID_TARGET_ABI}" allowed)`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      apkPath,
      sizeBytes: apkCheck.stat.size,
      aapt2Bin: resolvedAapt2,
      packageName: badging.packageName,
      versionName: badging.versionName,
      versionCode: badging.versionCode,
      sdkVersion: badging.sdkVersion,
      targetSdkVersion: badging.targetSdkVersion,
      nativeCodes: badging.nativeCodes,
    },
  };
}

/**
 * Verify Web PWA output by delegating to `scripts/web/verify-web.mjs`.
 *
 * @param {string} releaseDir
 */
export function verifyWebRelease(releaseDir) {
  const siteDir = path.join(releaseDir, TARGET_ARTIFACT_REL_PATHS.web);
  try {
    const stat = fs.lstatSync(siteDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        ok: false,
        errors: [`[web] Expected real directory for ${siteDir}`],
        summary: null,
      };
    }
  } catch {
    return {
      ok: false,
      errors: [`[web] Missing Web PWA directory: ${siteDir}`],
      summary: null,
    };
  }

  const webRes = verifyWebDir(siteDir);
  const errors = webRes.errors.map((e) => `[web] ${e}`);
  let sizeBytes = 0;
  let fileCount = 0;
  try {
    const digest = computeArtifactDigest(siteDir);
    sizeBytes = digest.sizeBytes;
    fileCount = digest.fileCount;
  } catch (err) {
    errors.push(
      `[web] Failed to traverse Web PWA directory ${siteDir}: ${err?.message ?? err}`,
    );
  }
  return {
    ok: errors.length === 0,
    errors,
    summary: {
      siteDir,
      sizeBytes,
      fileCount,
      hashedAssetCount: webRes.summary?.hashedAssetCount ?? 0,
      reachableModuleCount: webRes.summary?.reachableModuleCount ?? 0,
      hostModule: webRes.summary?.hostModule ?? null,
    },
  };
}

/**
 * Verify `<dir>/release-manifest.json` if present: checks metadata, relative
 * path safety, artifact existence, exact byte sizes, and SHA-256 digests.
 *
 * @param {string} releaseDir
 * @param {{ targets: string[]; nshConfig: ReturnType<typeof readNshConfig> }} options
 */
export function verifyReleaseManifest(releaseDir, options) {
  const { targets, nshConfig } = options;
  const manifestPath = path.join(releaseDir, RELEASE_MANIFEST_FILE);

  const fileCheck = lstatRegularFile(manifestPath);
  if (!fileCheck.ok) {
    if (fileCheck.reason === "missing") {
      return { present: false, ok: true, errors: [], manifest: null };
    }
    return {
      present: true,
      ok: false,
      errors: [
        `[manifest] ${RELEASE_MANIFEST_FILE} is ${fileCheck.reason}: ${manifestPath}`,
      ],
      manifest: null,
    };
  }

  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return {
      present: true,
      ok: false,
      errors: [
        `[manifest] Invalid JSON in ${RELEASE_MANIFEST_FILE}: ${err?.message ?? err}`,
      ],
      manifest: null,
    };
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return {
      present: true,
      ok: false,
      errors: [`[manifest] ${RELEASE_MANIFEST_FILE} root must be a JSON object`],
      manifest: null,
    };
  }

  if (manifest.appId !== nshConfig.id) {
    errors.push(
      `[manifest] appId mismatch: expected "${nshConfig.id}", got ${JSON.stringify(manifest.appId)}`,
    );
  }
  if (manifest.version !== nshConfig.version) {
    errors.push(
      `[manifest] version mismatch: expected "${nshConfig.version}", got ${JSON.stringify(manifest.version)}`,
    );
  }
  if (manifest.build !== nshConfig.build) {
    errors.push(
      `[manifest] build mismatch: expected ${nshConfig.build}, got ${JSON.stringify(manifest.build)}`,
    );
  }

  if (
    !manifest.artifacts ||
    typeof manifest.artifacts !== "object" ||
    Array.isArray(manifest.artifacts)
  ) {
    errors.push(`[manifest] missing valid "artifacts" object`);
    return { present: true, ok: false, errors, manifest };
  }

  for (const target of targets) {
    if (!Object.hasOwn(manifest.artifacts, target)) {
      errors.push(
        `[manifest] missing artifact declaration for requested target "${target}"`,
      );
    }
  }

  const resolvedReleaseDir = path.resolve(releaseDir);

  for (const [targetKey, entry] of Object.entries(manifest.artifacts)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`[manifest] artifacts.${targetKey} must be a JSON object`);
      continue;
    }
    if (typeof entry.path !== "string" || entry.path.trim().length === 0) {
      errors.push(
        `[manifest] artifacts.${targetKey}.path must be a non-empty relative path`,
      );
      continue;
    }
    if (path.isAbsolute(entry.path)) {
      errors.push(
        `[manifest] artifacts.${targetKey}.path must be relative (got "${entry.path}")`,
      );
      continue;
    }

    const fullPath = path.resolve(resolvedReleaseDir, entry.path);
    const relFromRoot = path.relative(resolvedReleaseDir, fullPath);
    if (
      relFromRoot === "" ||
      relFromRoot.startsWith("..") ||
      path.isAbsolute(relFromRoot)
    ) {
      errors.push(
        `[manifest] artifacts.${targetKey}.path escapes release directory: "${entry.path}"`,
      );
      continue;
    }

    const normalizedPosix = relFromRoot.split(path.sep).join("/");
    if (
      Object.hasOwn(TARGET_ARTIFACT_REL_PATHS, targetKey) &&
      normalizedPosix !== TARGET_ARTIFACT_REL_PATHS[targetKey]
    ) {
      errors.push(
        `[manifest] artifacts.${targetKey}.path mismatch: expected "${TARGET_ARTIFACT_REL_PATHS[targetKey]}", got "${entry.path}"`,
      );
    }

    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      errors.push(
        `[manifest] declared artifact for "${targetKey}" does not exist: ${entry.path}`,
      );
      continue;
    }
    if (stat.isSymbolicLink()) {
      errors.push(
        `[manifest] declared artifact for "${targetKey}" must not be a symlink: ${entry.path}`,
      );
      continue;
    }

    let digest;
    try {
      digest = computeArtifactDigest(fullPath);
    } catch (err) {
      errors.push(
        `[manifest] failed to digest artifact "${targetKey}" (${entry.path}): ${err?.message ?? err}`,
      );
      continue;
    }

    if (entry.kind !== undefined && entry.kind !== digest.kind) {
      errors.push(
        `[manifest] artifacts.${targetKey}.kind mismatch: expected "${entry.kind}", actual "${digest.kind}"`,
      );
    }
    if (
      typeof entry.sizeBytes !== "number" ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes !== digest.sizeBytes
    ) {
      errors.push(
        `[manifest] artifacts.${targetKey}.sizeBytes mismatch: manifest=${JSON.stringify(entry.sizeBytes)}, actual=${digest.sizeBytes}`,
      );
    }
    if (
      entry.fileCount !== undefined &&
      entry.fileCount !== digest.fileCount
    ) {
      errors.push(
        `[manifest] artifacts.${targetKey}.fileCount mismatch: manifest=${JSON.stringify(entry.fileCount)}, actual=${digest.fileCount}`,
      );
    }
    if (
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      errors.push(
        `[manifest] artifacts.${targetKey}.sha256 must be a 64-char lowercase hex digest`,
      );
    } else if (entry.sha256 !== digest.sha256) {
      errors.push(
        `[manifest] artifacts.${targetKey}.sha256 mismatch: manifest=${entry.sha256}, actual=${digest.sha256}`,
      );
    }
  }

  return {
    present: true,
    ok: errors.length === 0,
    errors,
    manifest,
  };
}

/**
 * Run complete deterministic verification of a built koe release directory.
 *
 * @param {string} releaseDir
 * @param {{
 *   target?: string;
 *   repoRoot?: string;
 *   nshConfig?: ReturnType<typeof readNshConfig>;
 *   execCmd?: typeof defaultExecCmd;
 *   env?: NodeJS.ProcessEnv;
 *   aapt2Bin?: string;
 * }} [options]
 */
export function verifyRelease(releaseDir, options = {}) {
  const resolvedDir = path.resolve(releaseDir);
  const targets = resolveTargets(options.target ?? ALL_TARGET);
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : REPO_ROOT;
  const nshConfig = options.nshConfig ?? readNshConfig(repoRoot);
  const errors = [];

  if (nshConfig.id !== KOE_APP_ID) {
    errors.push(
      `[config] Expected nsh.json id "${KOE_APP_ID}", got "${nshConfig.id}"`,
    );
  }

  let rootStat;
  try {
    rootStat = fs.lstatSync(resolvedDir);
  } catch {
    return {
      ok: false,
      errors: [`Release directory does not exist: ${resolvedDir}`],
      summary: null,
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      ok: false,
      errors: [`Release path must be a real directory: ${resolvedDir}`],
      summary: null,
    };
  }

  const summary = {
    releaseDir: resolvedDir,
    targets,
    macos: null,
    android: null,
    web: null,
    manifestVerified: false,
  };

  for (const target of targets) {
    if (target === "macos") {
      const res = verifyMacosRelease(resolvedDir, {
        nshConfig,
        execCmd: options.execCmd,
      });
      errors.push(...res.errors);
      summary.macos = res.summary;
    } else if (target === "android") {
      const res = verifyAndroidRelease(resolvedDir, {
        nshConfig,
        execCmd: options.execCmd,
        env: options.env,
        aapt2Bin: options.aapt2Bin,
      });
      errors.push(...res.errors);
      summary.android = res.summary;
    } else if (target === "web") {
      const res = verifyWebRelease(resolvedDir);
      errors.push(...res.errors);
      summary.web = res.summary;
    }
  }

  const manifestRes = verifyReleaseManifest(resolvedDir, {
    targets,
    nshConfig,
  });
  errors.push(...manifestRes.errors);
  summary.manifestVerified = manifestRes.present && manifestRes.ok;

  return {
    ok: errors.length === 0,
    errors,
    summary,
  };
}

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`verify-release failed: ${err?.message ?? err}`);
    process.exitCode = 1;
    return;
  }

  if (parsed.showHelp) {
    console.log(
      "Usage: node scripts/release/verify-release.mjs [--target macos|android|web|all] [dir]\n\nDefaults to --target all dist/release.",
    );
    return;
  }

  const result = verifyRelease(parsed.releaseDir, { target: parsed.target });
  if (!result.ok) {
    console.error(
      `✗ Release verification failed for ${parsed.releaseDir} (${result.errors.length} error${result.errors.length === 1 ? "" : "s"}):`,
    );
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `✓ Verified koe release (${result.summary.targets.join(", ")}) in ${result.summary.releaseDir}`,
  );
  if (result.summary.macos) {
    const m = result.summary.macos;
    console.log(
      `  - macOS: ${formatBytes(m.sizeBytes)} (${m.sizeBytes} B, ${m.fileCount} files), id=${m.bundleId}, version=${m.version} (${m.build}), exec=${m.executable}, codesign=OK`,
    );
  }
  if (result.summary.android) {
    const a = result.summary.android;
    console.log(
      `  - Android: ${formatBytes(a.sizeBytes)} (${a.sizeBytes} B), package=${a.packageName}, version=${a.versionName} (${a.versionCode}), targetSdk=${a.targetSdkVersion}, abi=${a.nativeCodes.join(",")}`,
    );
  }
  if (result.summary.web) {
    const w = result.summary.web;
    console.log(
      `  - Web: ${formatBytes(w.sizeBytes)} (${w.sizeBytes} B, ${w.fileCount} files), ${w.hashedAssetCount} hashed assets, ${w.reachableModuleCount} reachable JS modules, host=${w.hostModule}`,
    );
  }
  if (result.summary.manifestVerified) {
    console.log(`  - Manifest: ${RELEASE_MANIFEST_FILE} checksums verified`);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  main();
}
