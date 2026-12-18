#!/usr/bin/env node
/**
 * Independent verifier for generated JA `.m4a` audio assets.
 *
 * Enforces the koe L1 audio contract:
 * - Valid AAC-in-M4A audio stream decodable by ffprobe
 * - 44.1 kHz sample rate (44100 Hz)
 * - Mono (1 channel)
 * - Strict duration < 5.0 seconds (> 0s)
 * - Optional `--require-manifest` check ensuring all 46 seion + 60 beginner word files exist
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JA_BEGINNER_WORDS,
  JA_SEION_KANA,
  assertValidJaManifest,
} from "../../src/ja/kana-manifest.ts";

export const EXPECTED_CODEC = "aac";
export const EXPECTED_FORMAT_TOKENS = ["mp4", "m4a", "mov"];
export const EXPECTED_MAJOR_BRANDS = ["m4a", "mp42", "isom", "iso2", "mp41"];
export const EXPECTED_SAMPLE_RATE = 44100;
export const EXPECTED_CHANNELS = 1;
export const MAX_DURATION_SECONDS = 5.0;

export function probeAudioFile(filePath, options = {}) {
  const ffprobeBin = options.ffprobeBin ?? "ffprobe";
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    throw new Error(`Audio file does not exist: ${absPath}`);
  }
  const st = statSync(absPath);
  if (!st.isFile() || st.size <= 0) {
    throw new Error(`Audio file is empty or not a regular file: ${absPath}`);
  }

  let stdout;
  try {
    stdout = execFileSync(
      ffprobeBin,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration,format_name:format_tags=major_brand:stream=codec_name,codec_type,sample_rate,channels",
        "-of",
        "json",
        absPath,
      ],
      { encoding: "utf8" },
    );
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error
        ? String(error.stderr ?? "").trim()
        : "";
    throw new Error(
      `ffprobe failed for ${absPath}: ${stderr || (error instanceof Error ? error.message : String(error))}`,
    );
  }

  const parsed = JSON.parse(stdout);
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const audioStream = streams.find((s) => s && s.codec_type === "audio");
  if (!audioStream) {
    throw new Error(`No audio stream found in ${absPath}`);
  }

  const durationSec = Number(parsed.format?.duration);
  const sampleRate = Number(audioStream.sample_rate);
  const channels = Number(audioStream.channels);

  return {
    filePath: absPath,
    fileSizeBytes: st.size,
    formatName: String(parsed.format?.format_name ?? ""),
    majorBrand: String(parsed.format?.tags?.major_brand ?? "").trim(),
    codecName: String(audioStream.codec_name ?? ""),
    sampleRate,
    channels,
    durationSec,
  };
}

export function validateAudioProbe(probe, constraints = {}) {
  const expectedCodec = constraints.expectedCodec ?? EXPECTED_CODEC;
  const expectedFormatTokens =
    constraints.expectedFormatTokens ?? EXPECTED_FORMAT_TOKENS;
  const expectedMajorBrands = (
    constraints.expectedMajorBrands ?? EXPECTED_MAJOR_BRANDS
  ).map((brand) => String(brand).trim().toLowerCase());
  const expectedSampleRate =
    constraints.expectedSampleRate ?? EXPECTED_SAMPLE_RATE;
  const expectedChannels = constraints.expectedChannels ?? EXPECTED_CHANNELS;
  const maxDurationSec = constraints.maxDurationSec ?? MAX_DURATION_SECONDS;

  const errors = [];
  if (probe.fileSizeBytes <= 0) {
    errors.push("file is empty");
  }
  const formatTokens = String(probe.formatName ?? "")
    .toLowerCase()
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  const hasExpectedContainer = formatTokens.some((token) =>
    expectedFormatTokens.includes(token),
  );
  if (!hasExpectedContainer) {
    errors.push(
      `expected M4A/MP4 container (${expectedFormatTokens.join("/")}), got "${probe.formatName}"`,
    );
  }
  const normalizedMajorBrand = String(probe.majorBrand ?? "")
    .trim()
    .toLowerCase();
  if (
    !normalizedMajorBrand ||
    !expectedMajorBrands.includes(normalizedMajorBrand)
  ) {
    errors.push(
      `expected M4A/MP4 major_brand (${expectedMajorBrands.join("/")}), got "${probe.majorBrand ?? ""}"`,
    );
  }
  if (probe.codecName !== expectedCodec) {
    errors.push(
      `expected codec "${expectedCodec}", got "${probe.codecName}"`,
    );
  }
  if (probe.sampleRate !== expectedSampleRate) {
    errors.push(
      `expected sample_rate ${expectedSampleRate}, got ${probe.sampleRate}`,
    );
  }
  if (probe.channels !== expectedChannels) {
    errors.push(
      `expected channels ${expectedChannels}, got ${probe.channels}`,
    );
  }
  if (!Number.isFinite(probe.durationSec) || probe.durationSec <= 0) {
    errors.push(`invalid duration ${probe.durationSec}`);
  } else if (probe.durationSec >= maxDurationSec) {
    errors.push(
      `duration ${probe.durationSec.toFixed(3)}s exceeds hard limit (< ${maxDurationSec.toFixed(1)}s)`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    probe,
  };
}

export function verifyAudioFile(filePath, options = {}) {
  try {
    const probe = probeAudioFile(filePath, options);
    return validateAudioProbe(probe, options);
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      probe: null,
    };
  }
}

function collectM4aFilesRecursive(dirPath, out = []) {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectM4aFilesRecursive(full, out);
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".m4a") {
      out.push(full);
    }
  }
  return out;
}

export function getExpectedManifestAssetPaths() {
  assertValidJaManifest();
  return [
    ...JA_SEION_KANA.map((k) => k.audioAssetPath),
    ...JA_BEGINNER_WORDS.map((w) => w.audioAssetPath),
  ];
}

export function verifyAudioDirectory(dirPath, options = {}) {
  const absDir = resolve(dirPath);
  const requireManifest = options.requireManifest ?? false;
  const allowEmpty = options.allowEmpty ?? false;

  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    return {
      ok: false,
      dir: absDir,
      checkedCount: 0,
      passedCount: 0,
      failedCount: 0,
      missingPaths: [],
      results: [],
      errors: [`Directory does not exist: ${absDir}`],
    };
  }

  let targetFiles;
  const missingPaths = [];
  if (requireManifest) {
    const expectedRelPaths = getExpectedManifestAssetPaths();
    targetFiles = [];
    for (const relPath of expectedRelPaths) {
      const full = join(absDir, relPath);
      if (!existsSync(full)) {
        missingPaths.push(relPath);
      } else {
        targetFiles.push(full);
      }
    }
  } else {
    targetFiles = collectM4aFilesRecursive(absDir);
  }

  const topErrors = [];
  if (!requireManifest && targetFiles.length === 0 && !allowEmpty) {
    topErrors.push(`No .m4a files found in ${absDir}`);
  }

  const results = [];
  let passedCount = 0;
  let failedCount = 0;

  for (const file of targetFiles) {
    const rel = relative(absDir, file);
    const check = verifyAudioFile(file, options);
    results.push({
      path: rel,
      ok: check.ok,
      errors: check.errors,
      probe: check.probe,
    });
    if (check.ok) {
      passedCount += 1;
    } else {
      failedCount += 1;
    }
  }

  const ok =
    topErrors.length === 0 &&
    missingPaths.length === 0 &&
    failedCount === 0;

  return {
    ok,
    dir: absDir,
    checkedCount: results.length,
    passedCount,
    failedCount,
    missingPaths,
    results,
    errors: topErrors,
  };
}

export function parseVerifyArgs(argv) {
  const args = {
    dir: null,
    files: [],
    requireManifest: false,
    allowEmpty: false,
    json: false,
    maxDurationSec: MAX_DURATION_SECONDS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dir") {
      args.dir = argv[++i] ?? null;
    } else if (token === "--file") {
      const f = argv[++i];
      if (!f) throw new Error("--file requires a path");
      args.files.push(f);
    } else if (token === "--require-manifest") {
      args.requireManifest = true;
    } else if (token === "--allow-empty") {
      args.allowEmpty = true;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--max-duration") {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--max-duration must be a positive number");
      }
      args.maxDurationSec = parsed;
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  if (!args.help) {
    if (args.files.length > 0 && args.requireManifest) {
      throw new Error(
        "--require-manifest cannot be combined with --file; pass --dir <path> --require-manifest instead",
      );
    }
    if (args.files.length > 0 && args.dir) {
      throw new Error("Cannot combine --file with --dir; choose one mode");
    }
    if (args.requireManifest && !args.dir) {
      throw new Error("--require-manifest requires --dir <path>");
    }
  }

  return args;
}

function runCli(argv) {
  const args = parseVerifyArgs(argv);
  if (args.help) {
    console.log(
      [
        "Usage: node scripts/audio-ja/verify-assets.mjs [options]",
        "",
        "Options:",
        "  --dir <path>          Directory containing .m4a assets",
        "  --file <path>         Verify a single .m4a file (repeatable; incompatible with --dir / --require-manifest)",
        "  --require-manifest    Require all 46 seion + 60 beginner word .m4a files (must be used with --dir)",
        "  --allow-empty         Do not fail when directory scan finds 0 .m4a files",
        "  --max-duration <sec>  Max duration limit in seconds (default: 5.0)",
        "  --json                Output machine-readable JSON",
      ].join("\n"),
    );
    return 0;
  }

  if (args.files.length > 0) {
    const results = args.files.map((file) => {
      const check = verifyAudioFile(file, {
        maxDurationSec: args.maxDurationSec,
      });
      return {
        path: file,
        ok: check.ok,
        errors: check.errors,
        probe: check.probe,
      };
    });
    const failed = results.filter((r) => !r.ok);
    const report = {
      ok: failed.length === 0,
      checkedCount: results.length,
      passedCount: results.length - failed.length,
      failedCount: failed.length,
      results,
    };
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const item of results) {
        if (item.ok && item.probe) {
          console.log(
            `OK   ${item.path} (${item.probe.codecName}, ${item.probe.sampleRate}Hz, ${item.probe.channels}ch, ${item.probe.durationSec.toFixed(3)}s)`,
          );
        } else {
          console.error(`FAIL ${item.path}: ${item.errors.join("; ")}`);
        }
      }
    }
    return report.ok ? 0 : 1;
  }

  if (!args.dir) {
    throw new Error("Specify --dir <path> or --file <path>");
  }

  const report = verifyAudioDirectory(args.dir, {
    requireManifest: args.requireManifest,
    allowEmpty: args.allowEmpty,
    maxDurationSec: args.maxDurationSec,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const err of report.errors) {
      console.error(`ERROR ${err}`);
    }
    for (const missing of report.missingPaths) {
      console.error(`MISSING ${missing}`);
    }
    for (const item of report.results) {
      if (item.ok && item.probe) {
        console.log(
          `OK   ${item.path} (${item.probe.codecName}, ${item.probe.sampleRate}Hz, ${item.probe.channels}ch, ${item.probe.durationSec.toFixed(3)}s)`,
        );
      } else {
        console.error(`FAIL ${item.path}: ${item.errors.join("; ")}`);
      }
    }
    console.log(
      `Summary: ${report.passedCount}/${report.checkedCount} passed, ${report.failedCount} failed, ${report.missingPaths.length} missing`,
    );
  }

  return report.ok ? 0 : 1;
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
