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
  isCanonicalRelativePosixPath,
  lstatRegularFile,
  readNshConfig,
  resolveContainedNoSymlinkPath,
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

const SEMVER_BUILD_METADATA_RE = /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/;

function parseVersionTuple(dirName) {
  const plusIdx = dirName.indexOf("+");
  let coreAndPre = dirName;
  if (plusIdx !== -1) {
    const buildMetadata = dirName.slice(plusIdx + 1);
    if (!SEMVER_BUILD_METADATA_RE.test(buildMetadata)) {
      return null;
    }
    coreAndPre = dirName.slice(0, plusIdx);
  }
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(
    coreAndPre,
  );
  if (!match) {
    return null;
  }
  const prerelease = match[4] ?? null;
  if (prerelease !== null && prerelease.split(".").some((part) => part.length === 0)) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease,
  };
}

function comparePrereleaseAsc(preA, preB) {
  if (preA === preB) {
    return 0;
  }
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const idA = partsA[i];
    const idB = partsB[i];
    if (idA === idB) continue;
    const isNumA = /^\d+$/.test(idA);
    const isNumB = /^\d+$/.test(idB);
    if (isNumA && isNumB) {
      const numA = BigInt(idA);
      const numB = BigInt(idB);
      if (numA !== numB) {
        return numA < numB ? -1 : 1;
      }
      continue;
    }
    if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }
  return 0;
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
    if (va.prerelease !== null && vb.prerelease !== null) {
      const preCmp = comparePrereleaseAsc(va.prerelease, vb.prerelease);
      if (preCmp !== 0) {
        return -preCmp;
      }
    }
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
 * Pre-flight artifact containment + full tree safety scan + deterministic digest.
 * Always runs BEFORE invoking any platform tool (`plutil`, `codesign`, `aapt2`)
 * or `verifyWebDir()`, so an escaping symlink inside an artifact can never be
 * read by external tools or verifiers.
 *
 * @param {string} releaseDir
 * @param {"macos" | "android" | "web"} target
 * @param {"file" | "directory"} expectedKind
 * @param {Map<string, ReturnType<typeof computeArtifactDigest>> | undefined} digestCache
 */
function inspectAndDigestTargetArtifact(
  releaseDir,
  target,
  expectedKind,
  digestCache,
) {
  const relPath = TARGET_ARTIFACT_REL_PATHS[target];
  const contained = resolveContainedNoSymlinkPath(releaseDir, relPath);
  if (!contained.ok) {
    return {
      ok: false,
      error: `[${target}] Missing or invalid artifact path (${contained.code}): ${contained.reason}`,
    };
  }
  if (expectedKind === "directory" && !contained.stat.isDirectory()) {
    return {
      ok: false,
      error: `[${target}] Expected real directory for ${contained.fullPath}`,
    };
  }
  if (expectedKind === "file" && !contained.stat.isFile()) {
    return {
      ok: false,
      error: `[${target}] Expected regular file for ${contained.fullPath}`,
    };
  }

  let digest = digestCache?.get(relPath) ?? null;
  if (digest === null) {
    try {
      digest = computeArtifactDigest(contained.fullPath, {
        rootDir: releaseDir,
      });
    } catch (err) {
      return {
        ok: false,
        error: `[${target}] Artifact tree safety/digest check failed for ${contained.fullPath}: ${err?.message ?? err}`,
      };
    }
    digestCache?.set(relPath, digest);
  }

  return {
    ok: true,
    fullPath: contained.fullPath,
    stat: contained.stat,
    digest,
  };
}

/**
 * Verify macOS `.app` bundle structure, `Info.plist`, executable binary, and `codesign`.
 *
 * @param {string} releaseDir
 * @param {{
 *   nshConfig: ReturnType<typeof readNshConfig>;
 *   execCmd?: typeof defaultExecCmd;
 *   digestCache?: Map<string, ReturnType<typeof computeArtifactDigest>>;
 * }} options
 */
export function verifyMacosRelease(releaseDir, options) {
  const { nshConfig, execCmd = defaultExecCmd, digestCache } = options;
  const errors = [];
  const inspected = inspectAndDigestTargetArtifact(
    releaseDir,
    "macos",
    "directory",
    digestCache,
  );
  if (!inspected.ok) {
    return {
      ok: false,
      errors: [inspected.error],
      summary: null,
    };
  }

  const appPath = inspected.fullPath;
  const { sizeBytes, fileCount } = inspected.digest;
  const contentsCheck = resolveContainedNoSymlinkPath(appPath, "Contents");
  if (!contentsCheck.ok || !contentsCheck.stat.isDirectory()) {
    errors.push(
      `[macos] Missing or invalid Contents/ directory in ${appPath}${contentsCheck.ok ? "" : ` (${contentsCheck.reason})`}`,
    );
  }
  const macosDirCheck = resolveContainedNoSymlinkPath(
    appPath,
    "Contents/MacOS",
  );
  if (!macosDirCheck.ok || !macosDirCheck.stat.isDirectory()) {
    errors.push(
      `[macos] Missing or invalid Contents/MacOS/ directory in ${appPath}${macosDirCheck.ok ? "" : ` (${macosDirCheck.reason})`}`,
    );
  }

  const plistPathCheck = resolveContainedNoSymlinkPath(
    appPath,
    "Contents/Info.plist",
  );
  let plist = null;
  let executablePath = null;

  if (!plistPathCheck.ok || !plistPathCheck.stat.isFile()) {
    errors.push(
      `[macos] Missing or invalid Contents/Info.plist (${plistPathCheck.ok ? "not-a-regular-file" : plistPathCheck.reason}): ${path.join(appPath, "Contents", "Info.plist")}`,
    );
  } else {
    const infoPlistPath = plistPathCheck.fullPath;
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
        const parsed = JSON.parse(plutilRes.stdout);
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed)
        ) {
          errors.push(
            `[macos] Info.plist root must be a JSON object, got ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed}`,
          );
        } else {
          plist = parsed;
        }
      } catch (err) {
        errors.push(
          `[macos] plutil produced invalid JSON: ${err?.message ?? err}`,
        );
      }
    }
  }

  if (plist !== null) {
    if (typeof plist.CFBundleIdentifier !== "string") {
      errors.push(
        `[macos] CFBundleIdentifier must be a string, got ${JSON.stringify(plist.CFBundleIdentifier)}`,
      );
    } else if (plist.CFBundleIdentifier !== nshConfig.id) {
      errors.push(
        `[macos] CFBundleIdentifier mismatch: expected "${nshConfig.id}", got ${JSON.stringify(plist.CFBundleIdentifier)}`,
      );
    }

    if (typeof plist.CFBundleShortVersionString !== "string") {
      errors.push(
        `[macos] CFBundleShortVersionString must be a string, got ${JSON.stringify(plist.CFBundleShortVersionString)}`,
      );
    } else if (plist.CFBundleShortVersionString !== nshConfig.version) {
      errors.push(
        `[macos] CFBundleShortVersionString mismatch: expected "${nshConfig.version}", got ${JSON.stringify(plist.CFBundleShortVersionString)}`,
      );
    }

    if (typeof plist.CFBundleVersion !== "string") {
      errors.push(
        `[macos] CFBundleVersion must be a string, got ${JSON.stringify(plist.CFBundleVersion)}`,
      );
    } else if (plist.CFBundleVersion !== String(nshConfig.build)) {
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
      const execPathCheck = resolveContainedNoSymlinkPath(
        appPath,
        `Contents/MacOS/${execName}`,
      );
      if (!execPathCheck.ok || !execPathCheck.stat.isFile()) {
        errors.push(
          `[macos] CFBundleExecutable binary is ${execPathCheck.ok ? "not-a-regular-file" : execPathCheck.reason}: ${path.join(appPath, "Contents", "MacOS", execName)}`,
        );
      } else {
        executablePath = execPathCheck.fullPath;
        if (execPathCheck.stat.size === 0) {
          errors.push(
            `[macos] CFBundleExecutable binary is empty (0 bytes): ${executablePath}`,
          );
        }
        if ((execPathCheck.stat.mode & 0o111) === 0) {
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

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      appPath,
      sizeBytes,
      fileCount,
      bundleId: typeof plist?.CFBundleIdentifier === "string" ? plist.CFBundleIdentifier : null,
      version: typeof plist?.CFBundleShortVersionString === "string" ? plist.CFBundleShortVersionString : null,
      build: typeof plist?.CFBundleVersion === "string" ? plist.CFBundleVersion : null,
      executable: typeof plist?.CFBundleExecutable === "string" ? plist.CFBundleExecutable : null,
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
 *   digestCache?: Map<string, ReturnType<typeof computeArtifactDigest>>;
 * }} options
 */
export function verifyAndroidRelease(releaseDir, options) {
  const {
    nshConfig,
    execCmd = defaultExecCmd,
    env = process.env,
    aapt2Bin,
    digestCache,
  } = options;
  const errors = [];
  const inspected = inspectAndDigestTargetArtifact(
    releaseDir,
    "android",
    "file",
    digestCache,
  );
  if (!inspected.ok) {
    return {
      ok: false,
      errors: [inspected.error],
      summary: null,
    };
  }
  const apkPath = inspected.fullPath;
  if (inspected.digest.sizeBytes <= 0) {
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
      sizeBytes: inspected.digest.sizeBytes,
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
 * Verify Web PWA output by delegating to `scripts/web/verify-web.mjs`
 * ONLY after verifying full path containment and symlink safety across the entire tree.
 *
 * @param {string} releaseDir
 * @param {{
 *   digestCache?: Map<string, ReturnType<typeof computeArtifactDigest>>;
 *   verifyWebDirFn?: typeof verifyWebDir;
 * }} [options]
 */
export function verifyWebRelease(releaseDir, options = {}) {
  const { digestCache, verifyWebDirFn = verifyWebDir } = options;
  const inspected = inspectAndDigestTargetArtifact(
    releaseDir,
    "web",
    "directory",
    digestCache,
  );
  if (!inspected.ok) {
    return {
      ok: false,
      errors: [inspected.error],
      summary: null,
    };
  }

  const siteDir = inspected.fullPath;
  const { sizeBytes, fileCount } = inspected.digest;
  const webRes = verifyWebDirFn(siteDir);
  const errors = webRes.errors.map((e) => `[web] ${e}`);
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
  const { targets, nshConfig, digestCache } = options;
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

  const manifestTargetsSet = new Set();
  if (!Array.isArray(manifest.targets) || manifest.targets.length === 0) {
    errors.push(
      `[manifest] "targets" must be a non-empty array of valid targets (${VALID_TARGETS.join(", ")})`,
    );
  } else {
    for (let i = 0; i < manifest.targets.length; i += 1) {
      const t = manifest.targets[i];
      if (typeof t !== "string" || !VALID_TARGETS.includes(t)) {
        errors.push(
          `[manifest] targets[${i}] is invalid: ${JSON.stringify(t)} (allowed: ${VALID_TARGETS.join(", ")})`,
        );
      } else if (manifestTargetsSet.has(t)) {
        errors.push(`[manifest] duplicate target "${t}" in targets array`);
      } else {
        manifestTargetsSet.add(t);
      }
    }
  }

  if (
    !manifest.artifacts ||
    typeof manifest.artifacts !== "object" ||
    Array.isArray(manifest.artifacts)
  ) {
    errors.push(`[manifest] missing valid "artifacts" object`);
    return { present: true, ok: false, errors, manifest };
  }

  const artifactKeys = Object.keys(manifest.artifacts);
  for (const key of artifactKeys) {
    if (!VALID_TARGETS.includes(key)) {
      errors.push(
        `[manifest] unknown target key "${key}" in artifacts (allowed: ${VALID_TARGETS.join(", ")})`,
      );
    }
    if (!manifestTargetsSet.has(key)) {
      errors.push(
        `[manifest] artifacts key "${key}" is missing from manifest.targets`,
      );
    }
  }
  for (const t of manifestTargetsSet) {
    if (!Object.hasOwn(manifest.artifacts, t)) {
      errors.push(
        `[manifest] target "${t}" listed in manifest.targets is missing from manifest.artifacts`,
      );
    }
  }

  for (const target of targets) {
    if (!manifestTargetsSet.has(target)) {
      errors.push(
        `[manifest] requested target "${target}" is missing from manifest.targets`,
      );
    }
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
    if (!isCanonicalRelativePosixPath(entry.path)) {
      errors.push(
        `[manifest] artifacts.${targetKey}.path must be a canonical relative POSIX path (got ${JSON.stringify(entry.path)})`,
      );
      continue;
    }

    if (
      Object.hasOwn(TARGET_ARTIFACT_REL_PATHS, targetKey) &&
      entry.path !== TARGET_ARTIFACT_REL_PATHS[targetKey]
    ) {
      errors.push(
        `[manifest] artifacts.${targetKey}.path mismatch: expected "${TARGET_ARTIFACT_REL_PATHS[targetKey]}", got "${entry.path}"`,
      );
    }

    const contained = resolveContainedNoSymlinkPath(
      resolvedReleaseDir,
      entry.path,
    );
    if (!contained.ok) {
      errors.push(
        `[manifest] declared artifact for "${targetKey}" failed path safety check (${contained.code}): ${contained.reason}`,
      );
      continue;
    }

    let digest = digestCache?.get(entry.path) ?? null;
    if (digest === null) {
      try {
        digest = computeArtifactDigest(contained.fullPath, {
          rootDir: resolvedReleaseDir,
        });
      } catch (err) {
        errors.push(
          `[manifest] failed to digest artifact "${targetKey}" (${entry.path}): ${err?.message ?? err}`,
        );
        continue;
      }
      digestCache?.set(entry.path, digest);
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

  const digestCache = new Map();

  for (const target of targets) {
    if (target === "macos") {
      const res = verifyMacosRelease(resolvedDir, {
        nshConfig,
        execCmd: options.execCmd,
        digestCache,
      });
      errors.push(...res.errors);
      summary.macos = res.summary;
    } else if (target === "android") {
      const res = verifyAndroidRelease(resolvedDir, {
        nshConfig,
        execCmd: options.execCmd,
        env: options.env,
        aapt2Bin: options.aapt2Bin,
        digestCache,
      });
      errors.push(...res.errors);
      summary.android = res.summary;
    } else if (target === "web") {
      const res = verifyWebRelease(resolvedDir, {
        digestCache,
        verifyWebDirFn: options.verifyWebDirFn,
      });
      errors.push(...res.errors);
      summary.web = res.summary;
    }
  }

  const manifestRes = verifyReleaseManifest(resolvedDir, {
    targets,
    nshConfig,
    digestCache,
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
