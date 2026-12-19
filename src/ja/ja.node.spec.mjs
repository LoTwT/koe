import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  JA_BEGINNER_WORDS,
  JA_BEGINNER_WORD_COUNT,
  JA_EMPTY_SLOT_COUNT,
  JA_GRID_COLS,
  JA_GRID_ROWS,
  JA_KANA_EMPTY_SLOTS,
  JA_SEION_COUNT,
  JA_SEION_KANA,
  buildJaKanaGrid,
  getUnlockedWords,
  validateJaManifest,
} from "./kana-manifest.ts";
import {
  buildSynthesisPlan,
  synthesizePlanItem,
} from "../../scripts/audio-ja/generate.mjs";
import {
  parseVerifyArgs,
  validateAudioProbe,
  verifyAudioDirectory,
  verifyAudioFile,
} from "../../scripts/audio-ja/verify-assets.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const GENERATE_SCRIPT = join(REPO_ROOT, "scripts/audio-ja/generate.mjs");
const VERIFY_SCRIPT = join(REPO_ROOT, "scripts/audio-ja/verify-assets.mjs");

function makeTempM4a(
  outPath,
  { durationSec, sampleRate = 44100, channels = 1 } = {},
) {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=${sampleRate}:duration=${durationSec}`,
      "-ar",
      String(sampleRate),
      "-ac",
      String(channels),
      "-c:a",
      "aac_at",
      "-b:a",
      "64k",
      "-movflags",
      "+faststart",
      outPath,
    ],
    { stdio: "pipe" },
  );
}

function makeTempWavBuffer(durationSec) {
  const dir = mkdtempSync(join(tmpdir(), "koe-ja-wav-"));
  const wavPath = join(dir, "clip.wav");
  try {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=523.25:sample_rate=24000:duration=${durationSec}`,
        "-ac",
        "1",
        wavPath,
      ],
      { stdio: "pipe" },
    );
    return readFileSync(wavPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("src/ja/kana-manifest.ts purity: zero nsh/*, node:*, or .m4a imports", () => {
  const content = readFileSync(join(HERE, "kana-manifest.ts"), "utf8");
  assert.doesNotMatch(
    content,
    /from\s+["'](nsh(?:\/[^"']*)?|node:[^"']+)["']/,
    "kana-manifest.ts must stay runtime-agnostic",
  );
  assert.doesNotMatch(
    content,
    /\b(?:import|from)\s+["'][^"']*\.m4a["']/,
    "kana-manifest.ts must not statically import binary .m4a assets",
  );
});

test("JA manifest completeness in Node: 46 seion + 4 empty = 50 grid cells & 60 beginner words", () => {
  const validation = validateJaManifest();
  assert.equal(validation.ok, true, validation.errors.join("\n"));
  assert.equal(JA_SEION_KANA.length, JA_SEION_COUNT);
  assert.equal(JA_KANA_EMPTY_SLOTS.length, JA_EMPTY_SLOT_COUNT);
  assert.equal(JA_BEGINNER_WORDS.length, JA_BEGINNER_WORD_COUNT);

  const grid = buildJaKanaGrid();
  assert.equal(grid.length, JA_GRID_ROWS);
  for (const row of grid) {
    assert.equal(row.length, JA_GRID_COLS);
  }

  // R1 regression: row-by-row 10x5 coordinates (`を` at col 4 [o], `ん` at col 2)
  const gridKana = grid.map((row) =>
    row.map((cell) => (cell.kind === "kana" ? cell.entry.kana : null)),
  );
  assert.deepEqual(gridKana[7], ["や", null, "ゆ", null, "よ"]);
  assert.deepEqual(gridKana[9], ["わ", null, "ん", null, "を"]);

  // Unlock accuracy checks
  assert.deepEqual(getUnlockedWords([]), []);
  assert.deepEqual(
    getUnlockedWords(new Set(["あ", "い"])).map((w) => w.kana),
    ["あい"],
  );
  assert.deepEqual(
    getUnlockedWords(new Set(["す", "し", "き"])).map((w) => w.kana),
    ["すし", "すき"],
  );
  assert.equal(
    getUnlockedWords(new Set(JA_SEION_KANA.map((k) => k.id))).length,
    60,
  );
});

test("scripts/audio-ja/generate.mjs --dry-run validates 106-item VOICEVOX plan without network", () => {
  const stdout = execFileSync(
    process.execPath,
    [
      GENERATE_SCRIPT,
      "--dry-run",
      "--voicevox-url",
      "http://127.0.0.1:50021",
      "--speaker",
      "3",
      "--json",
    ],
    { encoding: "utf8" },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.dryRun, true);
  assert.equal(report.kanaCount, 46);
  assert.equal(report.wordCount, 60);
  assert.equal(report.totalCount, 106);
  assert.equal(report.speaker, 3);
  assert.equal(report.attribution, "VOICEVOX:ずんだもん（ノーマル）");

  // Every single one of the 46 seion kana MUST force /accent_phrases?is_kana=true + /synthesis
  const kanaItems = report.items.filter((i) => i.kind === "kana");
  assert.equal(kanaItems.length, 46);
  for (const item of kanaItems) {
    assert.equal(item.mode, "accent_phrases_kana");
    assert.equal(item.isKana, true);
    assert.match(item.queryUrl, /\/accent_phrases\?.*is_kana=true/);
    assert.match(item.synthesisUrl, /\/synthesis\?speaker=3$/);
    assert.ok(item.outputPath.endsWith(".m4a"));
    assert.ok(item.ffmpegArgs.includes("aac_at"));
    assert.ok(item.ffmpegArgs.includes("64k"));
    assert.ok(item.ffmpegArgs.includes("44100"));
    const filterArg = item.ffmpegArgs[item.ffmpegArgs.indexOf("-af") + 1];
    assert.match(filterArg, /loudnorm/);
    assert.match(filterArg, /silenceremove/);
  }
});

test("scripts/audio-ja/verify-assets.mjs accepts <5s 44.1kHz mono .m4a and rejects >5s / bad format", () => {
  const workDir = mkdtempSync(join(tmpdir(), "koe-ja-verify-"));
  try {
    const validFile = join(workDir, "valid-short.m4a");
    const tooLongFile = join(workDir, "too-long.m4a");
    const stereoFile = join(workDir, "stereo.m4a");

    makeTempM4a(validFile, { durationSec: 0.8, sampleRate: 44100, channels: 1 });
    makeTempM4a(tooLongFile, { durationSec: 5.4, sampleRate: 44100, channels: 1 });
    makeTempM4a(stereoFile, { durationSec: 0.6, sampleRate: 44100, channels: 2 });

    // 1. Valid short mono 44.1kHz .m4a passes via API & CLI
    const validRes = verifyAudioFile(validFile);
    assert.equal(validRes.ok, true, validRes.errors.join("; "));
    assert.equal(validRes.probe?.sampleRate, 44100);
    assert.equal(validRes.probe?.channels, 1);
    assert.ok((validRes.probe?.durationSec ?? 99) < 5.0);

    const cliOk = execFileSync(
      process.execPath,
      [VERIFY_SCRIPT, "--file", validFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(cliOk).ok, true);

    // 2. >5s clip is rejected by both API and CLI (non-zero exit)
    const longRes = verifyAudioFile(tooLongFile);
    assert.equal(longRes.ok, false);
    assert.ok(
      longRes.errors.some((e) => e.includes("exceeds hard limit")),
      `expected duration limit error, got: ${longRes.errors.join("; ")}`,
    );

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [VERIFY_SCRIPT, "--file", tooLongFile, "--json"],
          { stdio: "pipe" },
        ),
      /Command failed/,
    );

    // 3. Stereo clip is rejected (must be mono 1ch)
    const stereoRes = verifyAudioFile(stereoFile);
    assert.equal(stereoRes.ok, false);
    assert.ok(stereoRes.errors.some((e) => e.includes("expected channels 1")));

    // 4. Non-M4A/MP4 container disguised with .m4a extension (raw ADTS AAC stream with valid codec/rate/channels/duration) is rejected
    const adtsDisguisedFile = join(workDir, "adts-disguised.m4a");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100:duration=0.6",
        "-ar",
        "44100",
        "-ac",
        "1",
        "-c:a",
        "aac_at",
        "-b:a",
        "64k",
        "-f",
        "adts",
        adtsDisguisedFile,
      ],
      { stdio: "pipe" },
    );
    const adtsRes = verifyAudioFile(adtsDisguisedFile);
    assert.equal(adtsRes.ok, false);
    assert.equal(adtsRes.probe?.codecName, "aac");
    assert.ok(
      adtsRes.errors.some((e) => e.includes("expected M4A/MP4 container")),
      `expected container format error, got: ${adtsRes.errors.join("; ")}`,
    );

    // 5. QuickTime MOV container disguised with .m4a extension (major_brand="qt") is rejected
    const movDisguisedFile = join(workDir, "mov-disguised.m4a");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100:duration=0.6",
        "-ar",
        "44100",
        "-ac",
        "1",
        "-c:a",
        "aac_at",
        "-b:a",
        "64k",
        "-f",
        "mov",
        movDisguisedFile,
      ],
      { stdio: "pipe" },
    );
    const movRes = verifyAudioFile(movDisguisedFile);
    assert.equal(movRes.ok, false);
    assert.equal(movRes.probe?.codecName, "aac");
    assert.equal(movRes.probe?.majorBrand.toLowerCase(), "qt");
    assert.ok(
      movRes.errors.some((e) => e.includes("major_brand")),
      `expected major_brand rejection for MOV container, got: ${movRes.errors.join("; ")}`,
    );
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [VERIFY_SCRIPT, "--file", movDisguisedFile, "--json"],
          { stdio: "pipe" },
        ),
      /Command failed/,
    );

    // Missing/empty major_brand is also rejected even when format_name contains mp4/m4a
    const missingBrandRes = validateAudioProbe({
      filePath: validFile,
      fileSizeBytes: 1024,
      formatName: "mov,mp4,m4a,3gp,3g2,mj2",
      majorBrand: "",
      codecName: "aac",
      sampleRate: 44100,
      channels: 1,
      durationSec: 0.8,
    });
    assert.equal(missingBrandRes.ok, false);
    assert.ok(missingBrandRes.errors.some((e) => e.includes("major_brand")));

    // 6. Directory scan reports failures accurately and --require-manifest catches missing files
    const dirRes = verifyAudioDirectory(workDir);
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.checkedCount, 5);
    assert.equal(dirRes.passedCount, 1);
    assert.equal(dirRes.failedCount, 4);

    const manifestRes = verifyAudioDirectory(workDir, {
      requireManifest: true,
    });
    assert.equal(manifestRes.ok, false);
    assert.equal(manifestRes.missingPaths.length, 106);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("R3 regression: verify-assets.mjs rejects --file combined with --require-manifest or --dir", () => {
  assert.throws(
    () =>
      parseVerifyArgs([
        "--file",
        "src/ja/__fixtures__/sample-a.m4a",
        "--require-manifest",
      ]),
    /--require-manifest cannot be combined with --file/,
  );

  assert.throws(
    () =>
      parseVerifyArgs([
        "--file",
        "src/ja/__fixtures__/sample-a.m4a",
        "--dir",
        "assets",
      ]),
    /Cannot combine --file with --dir/,
  );

  assert.throws(
    () => parseVerifyArgs(["--require-manifest"]),
    /--require-manifest requires --dir/,
  );

  let cliError = null;
  try {
    execFileSync(
      process.execPath,
      [
        VERIFY_SCRIPT,
        "--file",
        join(REPO_ROOT, "src/ja/__fixtures__/sample-a.m4a"),
        "--require-manifest",
      ],
      { encoding: "utf8", stdio: "pipe" },
    );
  } catch (err) {
    cliError = err;
  }
  assert.ok(cliError, "CLI must fail when --file is combined with --require-manifest");
  assert.notEqual(cliError.status, 0);
  assert.match(
    String(cliError.stderr),
    /--require-manifest cannot be combined with --file/,
  );
});

test("scripts/audio-ja/generate.mjs synthesizePlanItem enforces loudnorm/silenceremove and <5s ffprobe guard", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "koe-ja-synth-"));
  try {
    const plan = buildSynthesisPlan({
      outDir: workDir,
      only: "kana",
      limit: 2,
    });
    const [kanaA, kanaI] = plan.items;

    const shortWav = makeTempWavBuffer(0.6);
    const longWav = makeTempWavBuffer(5.6);

    const makeMockFetch = (wavBuf) => async (url) => {
      if (String(url).includes("/accent_phrases")) {
        assert.match(String(url), /is_kana=true/);
        return new Response(
          JSON.stringify([{ moras: [], accent: 1, pause_mora: null }]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).includes("/synthesis")) {
        return new Response(wavBuf, {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // Short WAV succeeds and produces verified 44.1kHz mono .m4a < 5.0s
    const probe = await synthesizePlanItem(kanaA, {
      fetchImpl: makeMockFetch(shortWav),
    });
    assert.equal(probe.codecName, "aac");
    assert.equal(probe.sampleRate, 44100);
    assert.equal(probe.channels, 1);
    assert.ok(probe.durationSec > 0 && probe.durationSec < 5.0);
    assert.equal(existsSync(kanaA.outputPath), true);

    // >5s WAV fails hard validation and deletes the offending output file
    await assert.rejects(
      () => synthesizePlanItem(kanaI, { fetchImpl: makeMockFetch(longWav) }),
      /exceeds hard limit/,
    );
    assert.equal(existsSync(kanaI.outputPath), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
