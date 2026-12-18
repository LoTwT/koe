#!/usr/bin/env node
/**
 * Offline VOICEVOX + ffmpeg audio generator for koe JA L1 assets
 * (46 seion hiragana + 60 beginner real words).
 *
 * Pipeline per item:
 * - 46 seion kana: MUST call VOICEVOX `/accent_phrases?is_kana=true` (OpenJTalk AquesTalk-style
 *   katakana + accent mark) -> build AudioQuery -> `/synthesis` (prevents particle misreading of は/へ/を).
 * - 60 beginner words: `/audio_query` (or `/accent_phrases?is_kana=true` if `voicevoxKana` override is set)
 *   -> `/synthesis`.
 * - Transcode WAV -> 44.1 kHz mono `.m4a` via `ffmpeg` (`silenceremove` + `loudnorm`, `-c:a aac_at -b:a 64k`).
 * - Hard-verify every output with `ffprobe` (< 5.0s, 44100 Hz, mono, AAC); fail immediately on violation.
 * - Record required `VOICEVOX:<speakerName>` attribution in `<out-dir>/ja/attribution.json`.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JA_BEGINNER_WORDS,
  JA_SEION_KANA,
  assertValidJaManifest,
} from "../../src/ja/kana-manifest.ts";
import {
  EXPECTED_CHANNELS,
  EXPECTED_SAMPLE_RATE,
  MAX_DURATION_SECONDS,
  probeAudioFile,
  validateAudioProbe,
} from "./verify-assets.mjs";

export const DEFAULT_VOICEVOX_URL = "http://127.0.0.1:50021";
export const DEFAULT_SPEAKER_ID = 2;
export const DEFAULT_OUT_DIR = "assets";

/**
 * Built-in default attribution labels for well-known VOICEVOX style IDs.
 * When running live against VOICEVOX, `/speakers` is also queried to resolve
 * the authoritative speaker + style name automatically.
 */
export const KNOWN_VOICEVOX_SPEAKERS = Object.freeze({
  0: "四国めたん（あまあま）",
  2: "四国めたん（ノーマル）",
  3: "ずんだもん（ノーマル）",
  8: "春日部つむぎ（ノーマル）",
  10: "雨晴はう（ノーマル）",
  14: "冥鳴ひまり（ノーマル）",
});

/**
 * Conservative silence trimming + EBU R128 loudness normalization filter chain
 * tailored for short Japanese single-mora and beginner-word clips.
 */
export const FFMPEG_AUDIO_FILTER =
  "silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB:detection=peak," +
  "areverse," +
  "silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB:detection=peak," +
  "areverse," +
  "loudnorm=I=-16:TP=-1.5:LRA=11";

export function formatAttributionCredit(speakerName) {
  return `VOICEVOX:${speakerName}`;
}

export function resolveDefaultSpeakerName(speakerId, explicitName) {
  if (explicitName && explicitName.trim().length > 0) {
    return explicitName.trim();
  }
  return KNOWN_VOICEVOX_SPEAKERS[speakerId] ?? `speaker-${speakerId}`;
}

export function normalizeBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid --voicevox-url: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `--voicevox-url must use http:// or https://, got ${parsed.protocol}`,
    );
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function buildFfmpegTranscodeArgs(inputWavPath, outputM4aPath) {
  return [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    inputWavPath,
    "-af",
    FFMPEG_AUDIO_FILTER,
    "-ar",
    String(EXPECTED_SAMPLE_RATE),
    "-ac",
    String(EXPECTED_CHANNELS),
    "-c:a",
    "aac_at",
    "-b:a",
    "64k",
    "-movflags",
    "+faststart",
    outputM4aPath,
  ];
}

export function buildAudioQueryFromAccentPhrases(accentPhrases, options = {}) {
  return {
    accent_phrases: accentPhrases,
    speedScale: options.speedScale ?? 1.0,
    pitchScale: options.pitchScale ?? 0.0,
    intonationScale: options.intonationScale ?? 1.0,
    volumeScale: options.volumeScale ?? 1.0,
    prePhonemeLength: options.prePhonemeLength ?? 0.08,
    postPhonemeLength: options.postPhonemeLength ?? 0.08,
    outputSamplingRate: options.outputSamplingRate ?? 24000,
    outputStereo: false,
  };
}

export function buildSynthesisPlan(options = {}) {
  assertValidJaManifest();

  const baseUrl = normalizeBaseUrl(
    options.voicevoxUrl ?? DEFAULT_VOICEVOX_URL,
  );
  const speaker = options.speaker ?? DEFAULT_SPEAKER_ID;
  if (!Number.isInteger(speaker) || speaker < 0) {
    throw new Error(`--speaker must be a non-negative integer, got ${speaker}`);
  }

  const speakerName = resolveDefaultSpeakerName(speaker, options.speakerName);
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const only = options.only ?? "all";
  if (only !== "all" && only !== "kana" && only !== "words") {
    throw new Error(`--only must be all | kana | words, got ${only}`);
  }

  const items = [];

  if (only === "all" || only === "kana") {
    for (const entry of JA_SEION_KANA) {
      const outputPath = join(outDir, entry.audioAssetPath);
      const accentQuery = new URLSearchParams({
        text: entry.voicevoxKana,
        speaker: String(speaker),
        is_kana: "true",
      });
      const synthQuery = new URLSearchParams({ speaker: String(speaker) });
      items.push({
        kind: "kana",
        id: entry.id,
        kana: entry.kana,
        romaji: entry.romaji,
        mode: "accent_phrases_kana",
        isKana: true,
        requestText: entry.voicevoxKana,
        queryUrl: `${baseUrl}/accent_phrases?${accentQuery.toString()}`,
        synthesisUrl: `${baseUrl}/synthesis?${synthQuery.toString()}`,
        audioAssetPath: entry.audioAssetPath,
        outputPath,
        ffmpegArgs: buildFfmpegTranscodeArgs("<tmp.wav>", outputPath),
        maxDurationSec: MAX_DURATION_SECONDS,
      });
    }
  }

  if (only === "all" || only === "words") {
    for (const word of JA_BEGINNER_WORDS) {
      const outputPath = join(outDir, word.audioAssetPath);
      const useKanaMode = typeof word.voicevoxKana === "string";
      const requestText = useKanaMode ? word.voicevoxKana : word.kana;
      const queryParams = new URLSearchParams({
        text: requestText,
        speaker: String(speaker),
        ...(useKanaMode ? { is_kana: "true" } : {}),
      });
      const synthQuery = new URLSearchParams({ speaker: String(speaker) });
      items.push({
        kind: "word",
        id: word.id,
        kana: word.kana,
        romaji: word.romaji,
        mode: useKanaMode ? "accent_phrases_kana" : "audio_query",
        isKana: useKanaMode,
        requestText,
        queryUrl: useKanaMode
          ? `${baseUrl}/accent_phrases?${queryParams.toString()}`
          : `${baseUrl}/audio_query?${queryParams.toString()}`,
        synthesisUrl: `${baseUrl}/synthesis?${synthQuery.toString()}`,
        audioAssetPath: word.audioAssetPath,
        outputPath,
        ffmpegArgs: buildFfmpegTranscodeArgs("<tmp.wav>", outputPath),
        maxDurationSec: MAX_DURATION_SECONDS,
      });
    }
  }

  const limitedItems =
    typeof options.limit === "number" && options.limit > 0
      ? items.slice(0, options.limit)
      : items;

  // Guard against duplicate output paths before doing any I/O.
  const seenOutputs = new Set();
  for (const item of limitedItems) {
    if (seenOutputs.has(item.outputPath)) {
      throw new Error(`Duplicate output path in synthesis plan: ${item.outputPath}`);
    }
    seenOutputs.add(item.outputPath);
  }

  return {
    voicevoxUrl: baseUrl,
    speaker,
    speakerName,
    attribution: formatAttributionCredit(speakerName),
    outDir,
    attributionPath: join(outDir, "ja", "attribution.json"),
    only,
    kanaCount: limitedItems.filter((i) => i.kind === "kana").length,
    wordCount: limitedItems.filter((i) => i.kind === "word").length,
    totalCount: limitedItems.length,
    items: limitedItems,
  };
}

export async function lookupLiveSpeakerName(
  baseUrl,
  speakerId,
  fetchImpl = fetch,
) {
  try {
    const res = await fetchImpl(`${baseUrl}/speakers`);
    if (!res.ok) {
      return null;
    }
    const speakers = await res.json();
    if (!Array.isArray(speakers)) {
      return null;
    }
    for (const sp of speakers) {
      const styles = Array.isArray(sp?.styles) ? sp.styles : [];
      for (const style of styles) {
        if (style?.id === speakerId) {
          return style.name ? `${sp.name}（${style.name}）` : String(sp.name);
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function transcodeWavToM4a(wavPath, outputM4aPath, options = {}) {
  const ffmpegBin = options.ffmpegBin ?? "ffmpeg";
  mkdirSync(dirname(outputM4aPath), { recursive: true });
  const args = buildFfmpegTranscodeArgs(wavPath, outputM4aPath);
  execFileSync(ffmpegBin, args, { stdio: "pipe" });
}

export async function synthesizePlanItem(item, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ffmpegBin = options.ffmpegBin ?? "ffmpeg";
  const ffprobeBin = options.ffprobeBin ?? "ffprobe";

  const queryRes = await fetchImpl(item.queryUrl, { method: "POST" });
  if (!queryRes.ok) {
    const body = await queryRes.text();
    throw new Error(
      `VOICEVOX query failed for ${item.id} (${queryRes.status}): ${body}`,
    );
  }
  const queryJson = await queryRes.json();
  const audioQuery =
    item.mode === "accent_phrases_kana"
      ? buildAudioQueryFromAccentPhrases(queryJson)
      : {
          ...queryJson,
          outputStereo: false,
        };

  const synthRes = await fetchImpl(item.synthesisUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(audioQuery),
  });
  if (!synthRes.ok) {
    const body = await synthRes.text();
    throw new Error(
      `VOICEVOX /synthesis failed for ${item.id} (${synthRes.status}): ${body}`,
    );
  }
  const wavBuffer = Buffer.from(await synthRes.arrayBuffer());
  if (wavBuffer.length === 0) {
    throw new Error(`VOICEVOX returned empty WAV for ${item.id}`);
  }

  const workDir = mkdtempSync(join(tmpdir(), "koe-ja-audio-"));
  const wavPath = join(workDir, `${item.romaji}.wav`);
  try {
    writeFileSync(wavPath, wavBuffer);
    transcodeWavToM4a(wavPath, item.outputPath, { ffmpegBin });
    const probe = probeAudioFile(item.outputPath, { ffprobeBin });
    const check = validateAudioProbe(probe, {
      maxDurationSec: item.maxDurationSec,
    });
    if (!check.ok) {
      rmSync(item.outputPath, { force: true });
      throw new Error(
        `Generated audio failed validation for ${item.id} (${item.outputPath}): ${check.errors.join("; ")}`,
      );
    }
    return probe;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function parseGenerateArgs(argv) {
  const args = {
    dryRun: false,
    voicevoxUrl: DEFAULT_VOICEVOX_URL,
    speaker: DEFAULT_SPEAKER_ID,
    speakerName: undefined,
    outDir: DEFAULT_OUT_DIR,
    only: "all",
    limit: undefined,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--voicevox-url") {
      const val = argv[++i];
      if (!val) throw new Error("--voicevox-url requires a value");
      args.voicevoxUrl = val;
    } else if (token === "--speaker") {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--speaker must be a non-negative integer, got "${raw}"`);
      }
      args.speaker = parsed;
    } else if (token === "--speaker-name") {
      const val = argv[++i];
      if (!val) throw new Error("--speaker-name requires a value");
      args.speakerName = val;
    } else if (token === "--out-dir") {
      const val = argv[++i];
      if (!val) throw new Error("--out-dir requires a path");
      args.outDir = val;
    } else if (token === "--only") {
      const val = argv[++i];
      if (val !== "all" && val !== "kana" && val !== "words") {
        throw new Error(`--only must be all | kana | words, got "${val}"`);
      }
      args.only = val;
    } else if (token === "--limit") {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`--limit must be a positive integer, got "${raw}"`);
      }
      args.limit = parsed;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return args;
}

export async function runGenerate(argv) {
  const args = parseGenerateArgs(argv);
  if (args.help) {
    console.log(
      [
        "Usage: node scripts/audio-ja/generate.mjs [options]",
        "",
        "Options:",
        "  --dry-run                  Validate manifest, output paths, and VOICEVOX requests without network/ffmpeg",
        `  --voicevox-url <url>       VOICEVOX Engine URL (default: ${DEFAULT_VOICEVOX_URL})`,
        `  --speaker <id>             VOICEVOX speaker/style ID (default: ${DEFAULT_SPEAKER_ID})`,
        "  --speaker-name <name>      Explicit speaker name for VOICEVOX:<name> attribution",
        `  --out-dir <dir>            Output root directory (default: ${DEFAULT_OUT_DIR})`,
        "  --only <all|kana|words>    Generate subset (default: all)",
        "  --limit <n>                Optional cap on number of items to process",
        "  --json                     Print machine-readable JSON output",
      ].join("\n"),
    );
    return 0;
  }

  const plan = buildSynthesisPlan(args);

  if (args.dryRun) {
    if (args.json) {
      console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
    } else {
      console.log(
        `[dry-run] Validated manifest: ${plan.kanaCount} kana (is_kana=true) + ${plan.wordCount} words = ${plan.totalCount} items`,
      );
      console.log(`[dry-run] VOICEVOX URL: ${plan.voicevoxUrl}`);
      console.log(
        `[dry-run] Speaker: #${plan.speaker} -> ${plan.attribution}`,
      );
      console.log(`[dry-run] Output root: ${plan.outDir}`);
      console.log(`[dry-run] Sample kana request: ${plan.items[0]?.queryUrl}`);
      const firstWord = plan.items.find((i) => i.kind === "word");
      if (firstWord) {
        console.log(`[dry-run] Sample word request: ${firstWord.queryUrl}`);
      }
    }
    return 0;
  }

  // Live synthesis mode
  const liveSpeakerName =
    args.speakerName ??
    (await lookupLiveSpeakerName(plan.voicevoxUrl, plan.speaker)) ??
    plan.speakerName;
  const attribution = formatAttributionCredit(liveSpeakerName);

  const generated = [];
  for (const item of plan.items) {
    const probe = await synthesizePlanItem(item);
    generated.push({
      id: item.id,
      kind: item.kind,
      audioAssetPath: item.audioAssetPath,
      durationSec: probe.durationSec,
      sampleRate: probe.sampleRate,
      channels: probe.channels,
      fileSizeBytes: probe.fileSizeBytes,
    });
    if (!args.json) {
      console.log(
        `OK ${item.audioAssetPath} (${probe.durationSec.toFixed(3)}s, ${probe.fileSizeBytes}B)`,
      );
    }
  }

  mkdirSync(dirname(plan.attributionPath), { recursive: true });
  const attributionDoc = {
    generator: "scripts/audio-ja/generate.mjs",
    voicevoxUrl: plan.voicevoxUrl,
    speakerId: plan.speaker,
    speakerName: liveSpeakerName,
    credit: attribution,
    generatedAt: new Date().toISOString(),
    itemCount: generated.length,
    encoding: {
      codec: "aac_at",
      bitrate: "64k",
      sampleRate: EXPECTED_SAMPLE_RATE,
      channels: EXPECTED_CHANNELS,
      maxDurationSec: MAX_DURATION_SECONDS,
      filter: FFMPEG_AUDIO_FILTER,
    },
  };
  writeFileSync(
    plan.attributionPath,
    `${JSON.stringify(attributionDoc, null, 2)}\n`,
    "utf8",
  );

  if (args.json) {
    console.log(
      JSON.stringify({ dryRun: false, attribution: attributionDoc, generated }, null, 2),
    );
  } else {
    console.log(
      `Done: ${generated.length} clips generated. Attribution written to ${plan.attributionPath} (${attribution})`,
    );
  }

  return 0;
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runGenerate(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
