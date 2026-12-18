#!/usr/bin/env node
/**
 * Deterministic R2 anti-enumeration path generator, manifest bundler, and artifact validator
 * for koe English seed packs.
 *
 * Security & safety defaults:
 *  - Anti-enumeration path prefix: HMAC-SHA256(salt, `${id}:${version}`).slice(0, 32)
 *  - Defaults to --dry-run (zero remote R2 calls, zero local writes).
 *  - Never touches remote Cloudflare R2 unless --upload is explicitly passed together with
 *    a real non-default salt, verified --artifacts-dir, and explicit --bucket.
 */

import { createHmac } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  countSegmentWords,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  toBreakdownFile,
  validateBreakdownFile,
  validateSeedPackManifest,
  validateSeedScriptsCollection,
  validateWaveformFile,
  validateWordTimings,
} from "../../src/en/index.ts";

export const DEFAULT_DRY_RUN_SALT = "koe-en-seed-dry-run-salt-not-for-production";
export const DEFAULT_DRY_RUN_TIMESTAMP = "2026-01-01T00:00:00.000Z";
export const HMAC_HEX_PREFIX_LENGTH = 32;
export const MAX_DURATION_DRIFT_MS = 250;

const SAFE_VERSION_PATTERN = /^[A-Za-z0-9._-]+$/;
const M4A_FORMAT_TOKENS = ["mp4", "m4a", "mov", "isom"];

/**
 * Computes a deterministic anti-enumeration hex prefix via HMAC-SHA256(salt, `${id}:${version}`).
 */
export function computeAntiEnumerationHash(salt, id, version) {
  if (typeof salt !== "string" || salt.trim().length === 0) {
    throw new Error("salt must be a non-empty string");
  }
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new Error("segment id must be a non-empty string");
  }
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new Error("version must be a non-empty string");
  }
  return createHmac("sha256", salt)
    .update(`${id}:${version}`)
    .digest("hex")
    .slice(0, HMAC_HEX_PREFIX_LENGTH);
}

export function buildSegmentAssetPaths(salt, id, version, options = {}) {
  const hash = computeAntiEnumerationHash(salt, id, version);
  const prefix = `en/${hash}`;
  const paths = {
    hash,
    prefix,
    audioPath: `${prefix}/audio.m4a`,
    timingsPath: `${prefix}/word_timings.json`,
    breakdownPath: `${prefix}/breakdown.json`,
    waveformPath: `${prefix}/waveform.json`,
  };
  if (options.includeSlowAudio) {
    paths.slowAudioPath = `${prefix}/audio-slow.m4a`;
  }
  return paths;
}

/**
 * Generates a salted anti-enumeration R2 key for the pack manifest itself:
 *   en/packs/<version>/<HMAC-SHA256(salt, "manifest:" + version).slice(0, 32)>/manifest.json
 */
export function buildManifestAssetPath(salt, version) {
  if (
    typeof version !== "string" ||
    !SAFE_VERSION_PATTERN.test(version) ||
    version.includes("..")
  ) {
    throw new Error(`Invalid pack version for manifest path: ${JSON.stringify(version)}`);
  }
  const hash = computeAntiEnumerationHash(salt, "manifest", version);
  return `en/packs/${version}/${hash}/manifest.json`;
}

/**
 * Probes an .m4a file with ffprobe to verify it is a decodable MP4/M4A container
 * carrying an AAC audio stream with a valid positive duration.
 */
export function probeM4aAudio(audioFilePath) {
  let stdout;
  try {
    stdout = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        audioFilePath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    const stderr = typeof err?.stderr === "string" ? err.stderr.trim() : "";
    throw new Error(
      `INVALID_AUDIO_FORMAT: ffprobe failed to decode ${audioFilePath}: ${stderr || err.message}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`INVALID_AUDIO_FORMAT: unreadable ffprobe JSON for ${audioFilePath}: ${err.message}`);
  }

  const formatName = String(parsed?.format?.format_name ?? "").toLowerCase();
  const formatTokens = formatName.split(",").map((s) => s.trim());
  const validContainer = formatTokens.some((tok) => M4A_FORMAT_TOKENS.includes(tok));
  if (!validContainer) {
    throw new Error(
      `INVALID_AUDIO_FORMAT: expected MP4/M4A container for ${audioFilePath}, got format_name=${JSON.stringify(formatName)}`,
    );
  }

  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const aacStream = streams.find(
    (s) => s?.codec_type === "audio" && String(s?.codec_name ?? "").toLowerCase() === "aac",
  );
  if (!aacStream) {
    const codecs = streams.map((s) => `${s?.codec_type}:${s?.codec_name}`).join(", ");
    throw new Error(
      `INVALID_AUDIO_FORMAT: expected AAC audio stream in ${audioFilePath}, found [${codecs}]`,
    );
  }

  const rawDuration = parsed?.format?.duration ?? aacStream.duration;
  const durationSec = Number(rawDuration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(
      `INVALID_AUDIO_FORMAT: invalid probed duration (${JSON.stringify(rawDuration)}) for ${audioFilePath}`,
    );
  }

  const durationMs = Math.max(1, Math.round(durationSec * 1000));

  // Verify actual full PCM decodability (catches truncated mdat payloads behind intact +faststart moov headers).
  const decodeSampleRate = 16000;
  const decodeProc = spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-xerror",
      "-i",
      audioFilePath,
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      String(decodeSampleRate),
      "pipe:1",
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );

  if (decodeProc.error) {
    throw new Error(
      `INVALID_AUDIO_FORMAT: ffmpeg failed to execute decode check for ${audioFilePath}: ${decodeProc.error.message}`,
    );
  }
  const decodeStderr = Buffer.isBuffer(decodeProc.stderr)
    ? decodeProc.stderr.toString("utf8").trim()
    : String(decodeProc.stderr ?? "").trim();
  if (decodeProc.status !== 0 || decodeStderr.length > 0) {
    throw new Error(
      `INVALID_AUDIO_FORMAT: ffmpeg decode failed for ${audioFilePath} (exit ${decodeProc.status}): ${decodeStderr || "decode error"}`,
    );
  }

  const pcmBytes = Buffer.isBuffer(decodeProc.stdout) ? decodeProc.stdout.length : 0;
  const decodedSamples = Math.floor(pcmBytes / 2);
  const decodedDurationMs = Math.round((decodedSamples / decodeSampleRate) * 1000);
  if (decodedDurationMs <= 0) {
    throw new Error(
      `INVALID_AUDIO_FORMAT: ffmpeg decoded zero audio samples from ${audioFilePath}`,
    );
  }
  if (Math.abs(decodedDurationMs - durationMs) > MAX_DURATION_DRIFT_MS) {
    throw new Error(
      `INVALID_AUDIO_FORMAT: decoded PCM duration (${decodedDurationMs}ms) diverges from container duration (${durationMs}ms) by > ${MAX_DURATION_DRIFT_MS}ms for ${audioFilePath}`,
    );
  }

  return {
    formatName,
    codecName: "aac",
    durationSec,
    durationMs,
    decodedDurationMs,
  };
}

/**
 * Ensures all segment asset objects are uploaded strictly BEFORE the manifest object,
 * so partial upload failures never expose a manifest referencing missing assets.
 */
export function orderFilesForUpload(files) {
  const assets = [];
  const manifests = [];
  for (const item of files) {
    if (item.isManifest) {
      manifests.push(item);
    } else {
      assets.push(item);
    }
  }
  if (manifests.length > 1) {
    throw new Error(`Expected at most 1 manifest in upload queue, got ${manifests.length}`);
  }
  return [...assets, ...manifests];
}

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`Missing required ${label} at ${filePath}: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
}

/**
 * Validates seed scripts (and optional generated audio/timings/waveform artifacts) and
 * constructs a schema-validated EnSeedPackManifest with deterministic anti-enumeration paths.
 */
export function packSeedPack({
  scripts = EN_SEED_SCRIPTS,
  version = EN_SEED_PACK_SCHEMA_VERSION,
  salt,
  generatedAt = DEFAULT_DRY_RUN_TIMESTAMP,
  artifactsDir = null,
}) {
  const scriptsResult = validateSeedScriptsCollection(scripts);
  if (!scriptsResult.ok) {
    const details = scriptsResult.errors
      .slice(0, 10)
      .map((e) => `${e.path} [${e.code}]: ${e.message}`)
      .join("\n");
    throw new Error(`Seed script validation failed:\n${details}`);
  }

  const orderedScripts = [...scriptsResult.value].sort((a, b) => a.order - b.order);
  const segmentsMeta = [];
  const breakdownsById = new Map();
  const pathsById = new Map();
  const artifactFilesById = new Map();

  for (const segment of orderedScripts) {
    let durationSec = segment.estimatedDurationSec;
    let breakdown = toBreakdownFile(segment);
    let hasSlowAudio = false;
    let localFiles = null;

    if (artifactsDir) {
      const segDir = join(artifactsDir, segment.id);
      const audioFile = join(segDir, "audio.m4a");
      const slowAudioFile = join(segDir, "audio-slow.m4a");
      const timingsFile = join(segDir, "word_timings.json");
      const waveformFile = join(segDir, "waveform.json");
      const breakdownFile = join(segDir, "breakdown.json");

      if (!existsSync(audioFile) || statSync(audioFile).size === 0) {
        throw new Error(`Missing or empty audio.m4a for ${segment.id} at ${audioFile}`);
      }
      const probedAudio = probeM4aAudio(audioFile);

      hasSlowAudio = existsSync(slowAudioFile) && statSync(slowAudioFile).size > 0;
      if (hasSlowAudio) {
        probeM4aAudio(slowAudioFile);
      }

      const timingsJson = readJsonFile(timingsFile, `${segment.id}/word_timings.json`);
      const timingsResult = validateWordTimings(timingsJson, {
        expectedSegmentId: segment.id,
        sentences: segment.sentences,
      });
      if (!timingsResult.ok) {
        const details = timingsResult.errors
          .map((e) => `${e.path} [${e.code}]: ${e.message}`)
          .join("; ");
        throw new Error(`word_timings.json validation failed for ${segment.id}: ${details}`);
      }

      const timingsDurationMs = timingsResult.value.audioDurationMs;
      if (Math.abs(probedAudio.durationMs - timingsDurationMs) > MAX_DURATION_DRIFT_MS) {
        throw new Error(
          `DURATION_MISMATCH for ${segment.id}: audio.m4a (${probedAudio.durationMs}ms) vs word_timings.json (${timingsDurationMs}ms) exceeds ${MAX_DURATION_DRIFT_MS}ms`,
        );
      }

      durationSec = Math.max(
        0.01,
        Math.round((probedAudio.durationMs / 1000) * 100) / 100,
      );

      const waveformJson = readJsonFile(waveformFile, `${segment.id}/waveform.json`);
      const waveformResult = validateWaveformFile(waveformJson, segment.id);
      if (!waveformResult.ok) {
        const details = waveformResult.errors
          .map((e) => `${e.path} [${e.code}]: ${e.message}`)
          .join("; ");
        throw new Error(`waveform.json validation failed for ${segment.id}: ${details}`);
      }

      const waveformDurationMs = waveformResult.value.audioDurationMs;
      if (waveformDurationMs === undefined) {
        throw new Error(
          `DURATION_MISMATCH for ${segment.id}: waveform.json must include audioDurationMs when packing verified artifacts`,
        );
      }
      if (
        Math.abs(probedAudio.durationMs - waveformDurationMs) > MAX_DURATION_DRIFT_MS ||
        Math.abs(timingsDurationMs - waveformDurationMs) > MAX_DURATION_DRIFT_MS
      ) {
        throw new Error(
          `DURATION_MISMATCH for ${segment.id}: audio.m4a (${probedAudio.durationMs}ms), word_timings.json (${timingsDurationMs}ms), waveform.json (${waveformDurationMs}ms) diverge by > ${MAX_DURATION_DRIFT_MS}ms`,
        );
      }

      if (existsSync(breakdownFile)) {
        const loadedBreakdown = readJsonFile(breakdownFile, `${segment.id}/breakdown.json`);
        const loadedResult = validateBreakdownFile(loadedBreakdown, segment.id);
        if (!loadedResult.ok) {
          const details = loadedResult.errors
            .map((e) => `${e.path} [${e.code}]: ${e.message}`)
            .join("; ");
          throw new Error(`breakdown.json validation failed for ${segment.id}: ${details}`);
        }
        if (
          JSON.stringify(loadedResult.value.sentences) !==
          JSON.stringify(segment.sentences)
        ) {
          throw new Error(
            `breakdown.json sentences diverged from canonical seed script for ${segment.id}`,
          );
        }
        breakdown = loadedResult.value;
      }

      localFiles = {
        audioFile,
        slowAudioFile: hasSlowAudio ? slowAudioFile : null,
        timingsFile,
        waveformFile,
      };
    }

    const breakdownResult = validateBreakdownFile(breakdown, segment.id);
    if (!breakdownResult.ok) {
      const details = breakdownResult.errors
        .map((e) => `${e.path} [${e.code}]: ${e.message}`)
        .join("; ");
      throw new Error(`Generated breakdown validation failed for ${segment.id}: ${details}`);
    }

    const assetPaths = buildSegmentAssetPaths(salt, segment.id, version, {
      includeSlowAudio: hasSlowAudio,
    });

    const meta = {
      id: segment.id,
      order: segment.order,
      tier: segment.tier,
      title: segment.title,
      topic: segment.topic,
      durationSec,
      sentenceCount: segment.sentences.length,
      wordCount: countSegmentWords(segment.sentences),
      audioPath: assetPaths.audioPath,
      ...(assetPaths.slowAudioPath ? { slowAudioPath: assetPaths.slowAudioPath } : {}),
      timingsPath: assetPaths.timingsPath,
      breakdownPath: assetPaths.breakdownPath,
      waveformPath: assetPaths.waveformPath,
    };

    segmentsMeta.push(meta);
    breakdownsById.set(segment.id, breakdownResult.value);
    pathsById.set(segment.id, assetPaths);
    if (localFiles) {
      artifactFilesById.set(segment.id, localFiles);
    }
  }

  const manifest = {
    version,
    generatedAt,
    totalSegments: segmentsMeta.length,
    hashAlgorithm: "hmac-sha256",
    segments: segmentsMeta,
  };

  const manifestResult = validateSeedPackManifest(manifest);
  if (!manifestResult.ok) {
    const details = manifestResult.errors
      .map((e) => `${e.path} [${e.code}]: ${e.message}`)
      .join("\n");
    throw new Error(`Manifest validation failed:\n${details}`);
  }

  const manifestPath = buildManifestAssetPath(salt, version);

  return {
    manifest: manifestResult.value,
    manifestPath,
    breakdownsById,
    pathsById,
    artifactFilesById,
    verifiedArtifacts: Boolean(artifactsDir),
  };
}

export function writeLocalBundle(outDir, packed) {
  const root = resolve(outDir);
  mkdirSync(root, { recursive: true });
  const writtenFiles = [];

  for (const segment of packed.manifest.segments) {
    const assetPaths = packed.pathsById.get(segment.id);
    const breakdownTarget = join(root, assetPaths.breakdownPath);
    mkdirSync(dirname(breakdownTarget), { recursive: true });
    writeFileSync(
      breakdownTarget,
      `${JSON.stringify(packed.breakdownsById.get(segment.id), null, 2)}\n`,
      "utf8",
    );
    writtenFiles.push({
      key: assetPaths.breakdownPath,
      filePath: breakdownTarget,
      contentType: "application/json",
      isManifest: false,
    });

    const localFiles = packed.artifactFilesById.get(segment.id);
    if (localFiles) {
      const audioTarget = join(root, assetPaths.audioPath);
      copyFileSync(localFiles.audioFile, audioTarget);
      writtenFiles.push({
        key: assetPaths.audioPath,
        filePath: audioTarget,
        contentType: "audio/mp4",
        isManifest: false,
      });

      if (localFiles.slowAudioFile && assetPaths.slowAudioPath) {
        const slowTarget = join(root, assetPaths.slowAudioPath);
        copyFileSync(localFiles.slowAudioFile, slowTarget);
        writtenFiles.push({
          key: assetPaths.slowAudioPath,
          filePath: slowTarget,
          contentType: "audio/mp4",
          isManifest: false,
        });
      }

      const timingsTarget = join(root, assetPaths.timingsPath);
      copyFileSync(localFiles.timingsFile, timingsTarget);
      writtenFiles.push({
        key: assetPaths.timingsPath,
        filePath: timingsTarget,
        contentType: "application/json",
        isManifest: false,
      });

      const waveformTarget = join(root, assetPaths.waveformPath);
      copyFileSync(localFiles.waveformFile, waveformTarget);
      writtenFiles.push({
        key: assetPaths.waveformPath,
        filePath: waveformTarget,
        contentType: "application/json",
        isManifest: false,
      });
    }
  }

  // Publish manifest strictly LAST so every referenced segment asset exists first.
  const manifestTarget = join(root, packed.manifestPath);
  mkdirSync(dirname(manifestTarget), { recursive: true });
  writeFileSync(manifestTarget, `${JSON.stringify(packed.manifest, null, 2)}\n`, "utf8");
  writtenFiles.push({
    key: packed.manifestPath,
    filePath: manifestTarget,
    contentType: "application/json",
    isManifest: true,
  });

  return orderFilesForUpload(writtenFiles);
}

function uploadToR2(bucket, files) {
  const ordered = orderFilesForUpload(files);
  for (const item of ordered) {
    const cacheControl = item.isManifest
      ? "public, max-age=60, must-revalidate"
      : "public, max-age=31536000, immutable";
    const proc = spawnSync(
      "wrangler",
      [
        "r2",
        "object",
        "put",
        `${bucket}/${item.key}`,
        "--file",
        item.filePath,
        "--content-type",
        item.contentType,
        "--cache-control",
        cacheControl,
        "--remote",
      ],
      { stdio: "inherit" },
    );
    if (proc.status !== 0) {
      throw new Error(`wrangler r2 upload failed for ${item.key} (exit ${proc.status})`);
    }
  }
}

function nextArgValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for CLI option ${flag}`);
  }
  const value = argv[index + 1];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Empty value for CLI option ${flag}`);
  }
  if (value.startsWith("--") || value === "-h") {
    throw new Error(
      `Missing value for CLI option ${flag} (unexpected flag ${JSON.stringify(value)})`,
    );
  }
  return value;
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    upload: false,
    version: EN_SEED_PACK_SCHEMA_VERSION,
    salt: process.env.KOE_R2_HASH_SALT ?? "",
    bucket: process.env.KOE_R2_BUCKET ?? "",
    artifactsDir: null,
    outDir: null,
    exportScripts: null,
    generatedAt: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--upload":
        opts.upload = true;
        break;
      case "--version":
        opts.version = nextArgValue(argv, i++, arg);
        break;
      case "--salt":
        opts.salt = nextArgValue(argv, i++, arg);
        break;
      case "--bucket":
        opts.bucket = nextArgValue(argv, i++, arg);
        break;
      case "--artifacts-dir":
        opts.artifactsDir = nextArgValue(argv, i++, arg);
        break;
      case "--out-dir":
        opts.outDir = nextArgValue(argv, i++, arg);
        break;
      case "--export-scripts":
        opts.exportScripts = nextArgValue(argv, i++, arg);
        break;
      case "--generated-at":
        opts.generatedAt = nextArgValue(argv, i++, arg);
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/audio-en/pack-r2.mjs [options]

Options:
  --dry-run                Validate all 36 scripts, generate deterministic HMAC-SHA256 R2 paths,
                           and print manifest summary without writing files or touching R2 (default).
  --version <ver>          Seed pack version included in HMAC(salt, id + ":" + version) (default: ${EN_SEED_PACK_SCHEMA_VERSION}).
  --salt <secret>          HMAC salt (or KOE_R2_HASH_SALT env). Required for --out-dir / --upload.
  --artifacts-dir <dir>    Validate local generated audio.m4a, word_timings.json, waveform.json artifacts.
  --out-dir <dir>          Write packed manifest.json and hashed asset tree to a local directory.
  --export-scripts <file>  Export EN_SEED_SCRIPTS JSON for scripts/audio-en/pipeline.py.
  --generated-at <iso>     Override manifest generatedAt ISO timestamp.
  --upload                 Explicit opt-in R2 upload (requires --artifacts-dir, --out-dir, --salt, --bucket).
  -h, --help               Show this help message.
`);
}

function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  if (opts.dryRun && opts.upload) {
    throw new Error("--upload cannot be combined with --dry-run");
  }
  if (opts.dryRun && opts.exportScripts) {
    throw new Error("--dry-run cannot be combined with --export-scripts (dry-run guarantees zero file writes)");
  }
  if (opts.dryRun && opts.outDir) {
    throw new Error("--dry-run cannot be combined with --out-dir (dry-run guarantees zero file writes)");
  }
  if (opts.exportScripts && (opts.outDir || opts.upload || opts.artifactsDir)) {
    throw new Error("--export-scripts cannot be combined with --out-dir, --artifacts-dir, or --upload");
  }

  if (opts.exportScripts) {
    const scriptsCheck = validateSeedScriptsCollection(EN_SEED_SCRIPTS);
    if (!scriptsCheck.ok) {
      throw new Error("Cannot export scripts: seed validation failed");
    }
    const target = resolve(opts.exportScripts);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(scriptsCheck.value, null, 2)}\n`, "utf8");
    console.log(`exported ${scriptsCheck.value.length} seed scripts -> ${target}`);
    return 0;
  }

  const effectiveDryRun = opts.dryRun || (!opts.outDir && !opts.upload);

  if (effectiveDryRun) {
    const usingDryRunSalt = opts.salt.trim().length === 0;
    const salt = usingDryRunSalt ? DEFAULT_DRY_RUN_SALT : opts.salt;
    const generatedAt = opts.generatedAt || DEFAULT_DRY_RUN_TIMESTAMP;
    const packed = packSeedPack({
      scripts: EN_SEED_SCRIPTS,
      version: opts.version,
      salt,
      generatedAt,
      artifactsDir: opts.artifactsDir ? resolve(opts.artifactsDir) : null,
    });

    const report = {
      mode: "dry-run",
      remoteR2Touched: false,
      usingDryRunSalt,
      hashAlgorithm: "hmac-sha256",
      hashFormula: 'HMAC-SHA256(salt, id + ":" + version)',
      version: packed.manifest.version,
      generatedAt: packed.manifest.generatedAt,
      manifestPath: packed.manifestPath,
      uploadStrategy: "assets-first-then-manifest",
      totalSegments: packed.manifest.totalSegments,
      verifiedArtifacts: packed.verifiedArtifacts,
      manifestValid: true,
      segments: packed.manifest.segments.map((seg) => ({
        order: seg.order,
        id: seg.id,
        tier: seg.tier,
        wordCount: seg.wordCount,
        sentenceCount: seg.sentenceCount,
        audioPath: seg.audioPath,
        timingsPath: seg.timingsPath,
        breakdownPath: seg.breakdownPath,
        waveformPath: seg.waveformPath,
      })),
    };
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }

  if (opts.salt.trim().length === 0 || opts.salt === DEFAULT_DRY_RUN_SALT) {
    throw new Error(
      "A non-empty production --salt (or KOE_R2_HASH_SALT) is required when writing --out-dir or using --upload",
    );
  }

  if (opts.upload) {
    if (!opts.artifactsDir) {
      throw new Error("--upload requires --artifacts-dir with verified .m4a/timings/waveform artifacts");
    }
    if (!opts.outDir) {
      throw new Error("--upload requires --out-dir to stage the verified bundle before upload");
    }
    if (opts.bucket.trim().length === 0) {
      throw new Error("--upload requires --bucket (or KOE_R2_BUCKET)");
    }
  }

  const generatedAt = opts.generatedAt || new Date().toISOString();
  const packed = packSeedPack({
    scripts: EN_SEED_SCRIPTS,
    version: opts.version,
    salt: opts.salt,
    generatedAt,
    artifactsDir: opts.artifactsDir ? resolve(opts.artifactsDir) : null,
  });

  const writtenFiles = writeLocalBundle(opts.outDir, packed);
  console.log(
    `packed ${packed.manifest.totalSegments} segments (${writtenFiles.length} files) -> ${resolve(opts.outDir)}`,
  );

  if (opts.upload) {
    uploadToR2(opts.bucket, writtenFiles);
    console.log(`uploaded ${writtenFiles.length} files to R2 bucket ${opts.bucket}`);
  }

  return 0;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`pack-r2 error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
