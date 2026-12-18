import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildManifestAssetPath,
  computeAntiEnumerationHash,
  orderFilesForUpload,
  packSeedPack,
  probeM4aAudio,
  writeLocalBundle,
} from "../../scripts/audio-en/pack-r2.mjs";
import {
  buildEnVocabEntityId,
  buildWordTimeline,
  countArchivedVocab,
  createWhisperShadowingController,
  createWordSyncEngine,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  EN_WHISPER_PAUSE_MS,
  findActiveWordIndex,
  formatGentleNextReviewHint,
  locateVocabSentenceSpan,
  matchVocabNotesToWords,
  normalizeVocabLemma,
  projectEnVocabStates,
  resolveBuiltinSegments,
  selectEnVaultEntries,
  toBreakdownFile,
  tokenizeWords,
  validateWaveformFile,
  validateWordTimings,
} from "./index.ts";
import { registerEnTestCases } from "./en.spec-cases.ts";

const EN_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(EN_DIR, "../..");
const PACK_SCRIPT = join(REPO_ROOT, "scripts/audio-en/pack-r2.mjs");
const PIPELINE_SCRIPT = join(REPO_ROOT, "scripts/audio-en/pipeline.py");

test("src/en/ runtime purity: zero nsh/* or node:* imports in production modules", () => {
  const files = readdirSync(EN_DIR).filter(
    (name) =>
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".spec-cases.ts"),
  );
  assert.ok(files.length >= 3, "expected seed-schema.ts, seed-scripts.ts, and index.ts");
  for (const file of files) {
    const content = readFileSync(join(EN_DIR, file), "utf8");
    assert.doesNotMatch(
      content,
      /from\s+["'](nsh(?:\/[^"']*)?|node:[^"']+)["']/,
      `${file} must not import platform-specific nsh/* or node:* modules`,
    );
  }
});

registerEnTestCases((name, fn) => {
  test(name, fn);
});

test("pack-r2.mjs --dry-run: deterministic HMAC-SHA256 anti-enumeration paths and validation", () => {
  const salt = "test-salt-koe-en-v1";
  const version = EN_SEED_PACK_SCHEMA_VERSION;
  const run1 = execFileSync(
    process.execPath,
    [PACK_SCRIPT, "--dry-run", "--salt", salt, "--version", version],
    { encoding: "utf8" },
  );
  const run2 = execFileSync(
    process.execPath,
    [PACK_SCRIPT, "--dry-run", "--salt", salt, "--version", version],
    { encoding: "utf8" },
  );
  assert.equal(run1, run2, "--dry-run output must be byte-for-byte deterministic");

  const parsed = JSON.parse(run1);
  assert.equal(parsed.mode, "dry-run");
  assert.equal(parsed.remoteR2Touched, false);
  assert.equal(parsed.usingDryRunSalt, false);
  assert.equal(parsed.manifestValid, true);
  assert.equal(parsed.totalSegments, 36);
  assert.equal(parsed.segments.length, 36);
  assert.equal(parsed.uploadStrategy, "assets-first-then-manifest");

  const expectedManifestHash = createHmac("sha256", salt)
    .update(`manifest:${version}`)
    .digest("hex")
    .slice(0, 32);
  assert.equal(
    parsed.manifestPath,
    `en/packs/${version}/${expectedManifestHash}/manifest.json`,
    "manifest path must be salted and non-enumerable",
  );
  assert.equal(parsed.manifestPath, buildManifestAssetPath(salt, version));
  assert.notEqual(parsed.manifestPath, "manifest.json");

  const uniquePaths = new Set();
  for (const seg of parsed.segments) {
    const expectedHash = createHmac("sha256", salt)
      .update(`${seg.id}:${version}`)
      .digest("hex")
      .slice(0, 32);
    assert.equal(seg.audioPath, `en/${expectedHash}/audio.m4a`);
    assert.equal(seg.timingsPath, `en/${expectedHash}/word_timings.json`);
    assert.equal(seg.breakdownPath, `en/${expectedHash}/breakdown.json`);
    assert.equal(seg.waveformPath, `en/${expectedHash}/waveform.json`);
    assert.ok(!uniquePaths.has(seg.audioPath), `duplicate audioPath for ${seg.id}`);
    uniquePaths.add(seg.audioPath);
  }

  const hashV1 = computeAntiEnumerationHash(salt, "en-13-why-agents-forget-context", "1.0.0");
  const hashV2 = computeAntiEnumerationHash(salt, "en-13-why-agents-forget-context", "1.0.1");
  const hashOtherSalt = computeAntiEnumerationHash("different-salt", "en-13-why-agents-forget-context", "1.0.0");
  assert.notEqual(hashV1, hashV2, "version change must rotate hashed path");
  assert.notEqual(hashV1, hashOtherSalt, "salt change must rotate hashed path");
});

test("pack-r2.mjs artifact validation, upload ordering, and CLI dry-run zero-write guards", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "koe-en-pack-test-"));
  try {
    const subset = EN_SEED_SCRIPTS.slice(0, 2);
    const artifactsDir = join(tmpRoot, "artifacts");

    // Environment dependency: requires macOS ffmpeg built with Apple AudioToolbox (`aac_at`)
    // per the offline Mac audio pipeline contract in docs/design-plan.md Section 3.
    // Generate one real .m4a file with ffmpeg aac_at and reuse it cleanly for test fixtures.
    const sampleM4a = join(tmpRoot, "real-sample.m4a");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2.0",
        "-ac",
        "1",
        "-ar",
        "44100",
        "-c:a",
        "aac_at",
        "-b:a",
        "64k",
        "-movflags",
        "+faststart",
        sampleM4a,
      ],
      { encoding: "utf8" },
    );
    const probedSample = probeM4aAudio(sampleM4a);
    assert.equal(probedSample.codecName, "aac");
    assert.ok(probedSample.durationMs >= 1900 && probedSample.durationMs <= 2200);

    for (const seg of subset) {
      const segDir = join(artifactsDir, seg.id);
      mkdirSync(segDir, { recursive: true });
      writeFileSync(join(segDir, "audio.m4a"), readFileSync(sampleM4a));

      const audioDurationMs = probedSample.durationMs;
      const allTokens = [];
      for (let s = 0; s < seg.sentences.length; s += 1) {
        for (const tok of tokenizeWords(seg.sentences[s])) {
          allTokens.push({ tok, s });
        }
      }
      const words = allTokens.map(({ tok, s }, idx) => {
        const startMs = Math.floor((idx * audioDurationMs) / allTokens.length);
        const endMs = Math.floor(((idx + 1) * audioDurationMs) / allTokens.length);
        return {
          index: idx,
          word: tok,
          startMs,
          endMs: Math.max(startMs, endMs),
          sentenceIndex: s,
        };
      });

      writeFileSync(
        join(segDir, "word_timings.json"),
        JSON.stringify({
          segmentId: seg.id,
          alignedOnFormat: "m4a",
          audioDurationMs,
          words,
        }),
      );
      writeFileSync(
        join(segDir, "waveform.json"),
        JSON.stringify({
          segmentId: seg.id,
          barCount: 32,
          audioDurationMs,
          bars: Array.from({ length: 32 }, (_, i) => Number(((i % 8) / 7).toFixed(4))),
        }),
      );
      writeFileSync(
        join(segDir, "breakdown.json"),
        JSON.stringify(toBreakdownFile(seg)),
      );
    }

    const packed = packSeedPack({
      scripts: subset,
      version: "1.0.0",
      salt: "unit-test-salt",
      artifactsDir,
    });
    assert.equal(packed.verifiedArtifacts, true);
    assert.equal(packed.manifest.totalSegments, 2);

    // Verify local bundle writes manifest at salted path and orders manifest STRICTLY LAST for upload.
    const stagedDir = join(tmpRoot, "staged");
    const writtenFiles = writeLocalBundle(stagedDir, packed);
    assert.ok(writtenFiles.length === 2 * 4 + 1, "2 segments * 4 assets + 1 manifest");
    assert.equal(writtenFiles[writtenFiles.length - 1].isManifest, true);
    assert.equal(writtenFiles[writtenFiles.length - 1].key, packed.manifestPath);
    assert.ok(
      writtenFiles.slice(0, -1).every((f) => !f.isManifest),
      "all segment assets must precede the manifest",
    );
    assert.ok(!existsSync(join(stagedDir, "manifest.json")), "must not emit fixed root manifest.json");
    assert.ok(existsSync(join(stagedDir, packed.manifestPath)), "must emit manifest at salted path");

    // Verify orderFilesForUpload reorders even if manifest is placed first.
    const reordered = orderFilesForUpload([
      { key: packed.manifestPath, isManifest: true },
      { key: "en/abc/audio.m4a", isManifest: false },
    ]);
    assert.equal(reordered[0].isManifest, false);
    assert.equal(reordered[1].isManifest, true);

    // Duration mismatch between audio.m4a and waveform.json must fail.
    const wfPath = join(artifactsDir, subset[0].id, "waveform.json");
    const origWfRaw = readFileSync(wfPath, "utf8");
    const driftWf = JSON.parse(origWfRaw);
    driftWf.audioDurationMs = probedSample.durationMs + 1500;
    writeFileSync(wfPath, JSON.stringify(driftWf));
    assert.throws(
      () =>
        packSeedPack({
          scripts: subset,
          version: "1.0.0",
          salt: "unit-test-salt",
          artifactsDir,
        }),
      /DURATION_MISMATCH/,
    );
    writeFileSync(wfPath, origWfRaw);

    // Non-.m4a / corrupt audio bytes must fail ffprobe check.
    const audioPath0 = join(artifactsDir, subset[0].id, "audio.m4a");
    const origAudioBytes = readFileSync(audioPath0);
    writeFileSync(audioPath0, Buffer.from("synthetic-m4a-bytes"));
    assert.throws(
      () =>
        packSeedPack({
          scripts: subset,
          version: "1.0.0",
          salt: "unit-test-salt",
          artifactsDir,
        }),
      /INVALID_AUDIO_FORMAT/,
    );

    // Truncated mdat payload with intact +faststart moov header must fail real PCM decode verification.
    const mdatOffset = origAudioBytes.indexOf(Buffer.from("mdat"));
    assert.ok(mdatOffset > 0, "expected +faststart m4a fixture to contain mdat atom");
    const truncatedMdat = origAudioBytes.subarray(0, Math.min(origAudioBytes.length - 1, mdatOffset + 16));
    writeFileSync(audioPath0, truncatedMdat);
    assert.throws(
      () => probeM4aAudio(audioPath0),
      /INVALID_AUDIO_FORMAT/,
      "probeM4aAudio must reject truncated mdat payload behind intact moov header",
    );
    assert.throws(
      () =>
        packSeedPack({
          scripts: subset,
          version: "1.0.0",
          salt: "unit-test-salt",
          artifactsDir,
        }),
      /INVALID_AUDIO_FORMAT/,
    );
    writeFileSync(audioPath0, origAudioBytes);

    // Tamper first segment's alignedOnFormat to "wav" and confirm packSeedPack rejects it.
    const badTimingsPath = join(artifactsDir, subset[0].id, "word_timings.json");
    const tampered = JSON.parse(readFileSync(badTimingsPath, "utf8"));
    tampered.alignedOnFormat = "wav";
    writeFileSync(badTimingsPath, JSON.stringify(tampered));

    assert.throws(
      () =>
        packSeedPack({
          scripts: subset,
          version: "1.0.0",
          salt: "unit-test-salt",
          artifactsDir,
        }),
      /INVALID_ALIGNED_FORMAT/,
    );

    // CLI guard: --dry-run --export-scripts MUST fail and write ZERO files.
    const dryRunExportTarget = join(tmpRoot, "must-not-exist.json");
    const dryExportGuard = spawnSync(
      process.execPath,
      [PACK_SCRIPT, "--dry-run", "--export-scripts", dryRunExportTarget],
      { encoding: "utf8" },
    );
    assert.equal(dryExportGuard.status, 1, "--dry-run --export-scripts must fail");
    assert.equal(existsSync(dryRunExportTarget), false, "--dry-run must not write export file");

    const dryOutDirTarget = join(tmpRoot, "must-not-exist-dir");
    const dryOutGuard = spawnSync(
      process.execPath,
      [PACK_SCRIPT, "--dry-run", "--out-dir", dryOutDirTarget],
      { encoding: "utf8" },
    );
    assert.equal(dryOutGuard.status, 1, "--dry-run --out-dir must fail");
    assert.equal(existsSync(dryOutDirTarget), false, "--dry-run must not create out-dir");

    // CLI guard: missing/empty option values or another --flag masquerading as a value must fail before any side effect.
    const flagAsValueCases = [
      ["--version", "--dry-run"],
      ["--export-scripts", "--dry-run"],
      ["--out-dir", "--dry-run"],
      ["--version"],
      ["--salt", ""],
      ["--salt", "   "],
    ];
    for (const cliArgs of flagAsValueCases) {
      const res = spawnSync(process.execPath, [PACK_SCRIPT, ...cliArgs], {
        cwd: tmpRoot,
        encoding: "utf8",
      });
      assert.equal(
        res.status,
        1,
        `pack-r2.mjs ${cliArgs.join(" ")} must fail cleanly with exit 1`,
      );
    }
    assert.equal(
      existsSync(join(tmpRoot, "--dry-run")),
      false,
      "CLI parser must never create a file or directory literally named --dry-run",
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("pipeline.py: --dry-run plans transcode-then-align, rejects non-.m4a --only-align, and Python alignment output passes TS validateWordTimings", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "koe-en-py-test-"));
  try {
    const exportedScripts = join(tmpRoot, "scripts.json");
    execFileSync(
      process.execPath,
      [PACK_SCRIPT, "--export-scripts", exportedScripts],
      { encoding: "utf8" },
    );

    const fullDryRun = execFileSync(
      "python3",
      [
        PIPELINE_SCRIPT,
        "--dry-run",
        "--scripts-json",
        exportedScripts,
        "--segment",
        "en-13-why-agents-forget-context",
      ],
      { encoding: "utf8" },
    );
    const fullPlan = JSON.parse(fullDryRun);
    assert.equal(fullPlan.mode, "full-pipeline");
    assert.equal(fullPlan.dryRun, true);
    assert.equal(fullPlan.segmentCount, 1);
    const transcodeCmd = fullPlan.segments[0].transcodeCmd;
    assert.ok(transcodeCmd.includes("aac_at"), "expected -c:a aac_at in transcode cmd");
    assert.ok(transcodeCmd.includes("64k"), "expected -b:a 64k in transcode cmd");
    assert.ok(transcodeCmd.includes("+faststart"), "expected -movflags +faststart in transcode cmd");
    assert.equal(fullPlan.segments[0].alignedOnFormat, "m4a");

    const onlyAlignDryRun = execFileSync(
      "python3",
      [
        PIPELINE_SCRIPT,
        "--dry-run",
        "--only-align",
        "podcast-clip.m4a",
        "--segment-id",
        "en-podcast-01",
      ],
      { encoding: "utf8" },
    );
    const alignPlan = JSON.parse(onlyAlignDryRun);
    assert.equal(alignPlan.mode, "only-align");
    assert.equal(alignPlan.alignedOnFormat, "m4a");

    const badWav = spawnSync(
      "python3",
      [PIPELINE_SCRIPT, "--dry-run", "--only-align", "podcast-clip.wav"],
      { encoding: "utf8" },
    );
    assert.equal(badWav.status, 2, "--only-align must reject .wav input");
    assert.match(badWav.stderr, /\.m4a/);

    // Path confinement & segment-id schema validation in both --only-align and --scripts-json modes.
    for (const badId of ["../escape", "/tmp/abs", "UpperCase", ""]) {
      const badOnlyAlign = spawnSync(
        "python3",
        [
          PIPELINE_SCRIPT,
          "--dry-run",
          "--only-align",
          "podcast-clip.m4a",
          "--segment-id",
          badId,
          "--out-dir",
          join(tmpRoot, "out"),
        ],
        { encoding: "utf8" },
      );
      assert.equal(badOnlyAlign.status, 2, `--only-align must reject invalid --segment-id ${JSON.stringify(badId)}`);
    }

    const evilScriptsPath = join(tmpRoot, "evil-scripts.json");
    writeFileSync(
      evilScriptsPath,
      JSON.stringify([
        {
          ...EN_SEED_SCRIPTS[0],
          id: "../escape-dir",
        },
      ]),
    );
    const evilFull = spawnSync(
      "python3",
      [
        PIPELINE_SCRIPT,
        "--dry-run",
        "--scripts-json",
        evilScriptsPath,
        "--out-dir",
        join(tmpRoot, "out"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(evilFull.status, 2, "full pipeline must reject traversal segment id in scripts JSON");

    // Empty recognition and low-match-ratio Whisper output must fail instead of fabricating timings.
    const emptyWhisperCheck = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import importlib.util, sys
spec = importlib.util.spec_from_file_location("en_pipeline", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["en_pipeline"] = mod
spec.loader.exec_module(mod)
for label, words in [
    ("empty", []),
    ("punctuation_only", [{"word": "...", "start": 0.1, "end": 0.2}]),
    ("low_match", [{"word": "banana", "start": 0.1, "end": 0.3}, {"word": "rocket", "start": 0.4, "end": 0.6}]),
]:
    try:
        mod.align_whisper_words_to_sentences(words, ["One two three.", "Four five six."], 2000)
    except RuntimeError:
        continue
    raise AssertionError(f"expected RuntimeError for {label}")
print("ok")`,
        PIPELINE_SCRIPT,
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      emptyWhisperCheck.status,
      0,
      `empty/low-match whisper rejection failed: ${emptyWhisperCheck.stderr}`,
    );
    assert.equal(emptyWhisperCheck.stdout.trim(), "ok");

    // Cross-language contract test: Python's align_whisper_words_to_sentences output
    // must strictly satisfy TypeScript validateWordTimings even with overlapping/missing Whisper tokens.
    const seg13 = EN_SEED_SCRIPTS[12];
    const pyCheck = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("en_pipeline", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["en_pipeline"] = mod
spec.loader.exec_module(mod)
sentences = json.loads(sys.argv[2])
tokens = mod.tokenize_words(" ".join(sentences))
# Drop every 7th token and introduce slight 30ms overlaps to test gap interpolation + monotonicity
whisper_words = []
t = 0.1
for i, tok in enumerate(tokens):
    if i % 7 == 3:
        t += 0.25
        continue
    start = max(0.0, t - 0.03)
    end = t + 0.22
    whisper_words.append({"word": tok, "start": start, "end": end})
    t = end + 0.02
duration_ms = int(round((t + 0.5) * 1000))
aligned = mod.align_whisper_words_to_sentences(whisper_words, sentences, duration_ms)
print(json.dumps({
    "segmentId": sys.argv[3],
    "alignedOnFormat": "m4a",
    "audioDurationMs": duration_ms,
    "aligner": "mlx-whisper",
    "words": aligned,
}))`,
        PIPELINE_SCRIPT,
        JSON.stringify(seg13.sentences),
        seg13.id,
      ],
      { encoding: "utf8" },
    );
    const pyTimings = JSON.parse(pyCheck);
    const tsValidation = validateWordTimings(pyTimings, {
      expectedSegmentId: seg13.id,
      sentences: seg13.sentences,
    });
    assert.equal(
      tsValidation.ok,
      true,
      tsValidation.ok ? "" : `TS validation rejected Python alignment: ${JSON.stringify(tsValidation.errors)}`,
    );

    // Environment dependency: `transcode_wav_to_m4a` defaults to macOS Apple AudioToolbox (`aac_at`)
    // per the offline Mac audio pipeline contract in docs/design-plan.md Section 3.
    // Real ffmpeg transcode (WAV -> .m4a via aac_at) + ffprobe duration + waveform extraction -> TS validateWaveformFile
    const wavPath = join(tmpRoot, "tone.wav");
    const m4aPath = join(tmpRoot, "tone.m4a");
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=0.6",
        "-ac",
        "1",
        "-ar",
        "24000",
        wavPath,
      ],
      { encoding: "utf8" },
    );

    const wfCheck = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("en_pipeline", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["en_pipeline"] = mod
spec.loader.exec_module(mod)
wav = pathlib.Path(sys.argv[2])
m4a = pathlib.Path(sys.argv[3])
mod.transcode_wav_to_m4a(wav, m4a)
duration_ms = mod.probe_audio_duration_ms(m4a)
bars = mod.extract_waveform_bars(m4a, bar_count=36)
print(json.dumps({"segmentId": "en-01-what-tokens-really-cost", "barCount": len(bars), "audioDurationMs": duration_ms, "bars": bars}))`,
        PIPELINE_SCRIPT,
        wavPath,
        m4aPath,
      ],
      { encoding: "utf8" },
    );
    const wfJson = JSON.parse(wfCheck);
    assert.ok(wfJson.audioDurationMs >= 550 && wfJson.audioDurationMs <= 750, `unexpected durationMs ${wfJson.audioDurationMs}`);
    const wfValidation = validateWaveformFile(wfJson, "en-01-what-tokens-really-cost");
    assert.equal(
      wfValidation.ok,
      true,
      wfValidation.ok ? "" : `TS validation rejected extracted waveform: ${JSON.stringify(wfValidation.errors)}`,
    );

    // Verify Kokoro KPipeline caching by lang_code avoids per-segment re-initialization.
    const cacheCheck = execFileSync(
      "python3",
      [
        "-B",
        "-c",
        `import importlib.util, sys, types
spec = importlib.util.spec_from_file_location("en_pipeline", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["en_pipeline"] = mod
spec.loader.exec_module(mod)
created = []
class FakeKPipeline:
    def __init__(self, lang_code):
        self.lang_code = lang_code
        created.append(lang_code)
fake_kokoro = types.ModuleType("kokoro")
fake_kokoro.KPipeline = FakeKPipeline
sys.modules["kokoro"] = fake_kokoro
p1 = mod.get_kokoro_pipeline("a")
p2 = mod.get_kokoro_pipeline("a")
p3 = mod.get_kokoro_pipeline("b")
assert p1 is p2, "same lang_code must reuse cached KPipeline instance"
assert p1 is not p3, "different lang_code must instantiate a separate KPipeline"
assert created == ["a", "b"], f"unexpected init calls: {created}"
print("ok")`,
        PIPELINE_SCRIPT,
      ],
      { encoding: "utf8" },
    );
    assert.equal(cacheCheck.trim(), "ok");

    // Safety guard: --upload combined with --dry-run or missing prod salt must fail cleanly without touching R2
    const uploadGuard = spawnSync(
      process.execPath,
      [PACK_SCRIPT, "--upload", "--dry-run"],
      { encoding: "utf8" },
    );
    assert.equal(uploadGuard.status, 1, "--upload --dry-run must be rejected");
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("PR-8 Node purity: word-sync interpolation dedup, vocab lemma/projection, and whisper shadowing timer cleanup", () => {
  const seg = EN_SEED_SCRIPTS[0];
  const fallbackTimeline = buildWordTimeline({
    segmentId: seg.id,
    sentences: seg.sentences,
    durationSec: seg.estimatedDurationSec,
  });
  assert.equal(fallbackTimeline.source, "estimated");
  assert.equal(fallbackTimeline.sentences.length, seg.sentences.length);
  assert.ok(fallbackTimeline.words.length >= 50);
  for (let i = 1; i < fallbackTimeline.words.length; i += 1) {
    assert.ok(
      fallbackTimeline.words[i].startSec >= fallbackTimeline.words[i - 1].startSec,
      "estimated timeline must be monotonically non-decreasing",
    );
  }

  // Vocab matching covers both single words and multi-word phrases
  const seg2 = EN_SEED_SCRIPTS[1];
  const tl2 = buildWordTimeline({
    segmentId: seg2.id,
    sentences: seg2.sentences,
    durationSec: seg2.estimatedDurationSec,
  });
  const noteMap = matchVocabNotesToWords(tl2.words, seg2.vocabNotes);
  const matchedWords = new Set(Array.from(noteMap.values()).map((n) => n.word));
  assert.ok(matchedWords.has("prefix"));
  assert.ok(matchedWords.has("from scratch"));
  assert.ok(matchedWords.has("bust the cache"));
  assert.equal(normalizeVocabLemma("Bust the Cache!"), "bust-the-cache");
  assert.equal(buildEnVocabEntityId("from scratch"), "en:vocab:from-scratch");

  // WordSyncEngine: fires callback strictly on activeWordIndex transitions and cancels rAF on pause/dispose
  let wallNow = 1000;
  let nextHandle = 1;
  const scheduled = new Map();
  let cancelled = 0;
  const changes = [];

  const engine = createWordSyncEngine({
    timeline: {
      segmentId: "unit-sync",
      durationSec: 4,
      source: "aligned",
      words: [
        {
          index: 0,
          word: "alpha",
          leadingPunct: "",
          trailingPunct: "",
          display: "alpha",
          normalized: "alpha",
          startSec: 0,
          endSec: 1,
          sentenceIndex: 0,
          estimated: false,
        },
        {
          index: 1,
          word: "beta",
          leadingPunct: "",
          trailingPunct: ".",
          display: "beta.",
          normalized: "beta",
          startSec: 1,
          endSec: 2,
          sentenceIndex: 0,
          estimated: false,
        },
      ],
      sentences: [],
    },
    onActiveWordChange: (w, s) => changes.push([w, s]),
    now: () => wallNow,
    scheduleFrame: (cb) => {
      const id = nextHandle++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      if (scheduled.delete(id)) {
        cancelled += 1;
      }
    },
  });

  engine.start(0, 1.0);
  assert.deepEqual(changes, [[0, 0]]);
  assert.equal(scheduled.size, 1);

  // Tick 3 frames inside word 0 (0.2s, 0.5s, 0.9s) -> ZERO duplicate updates!
  for (const deltaMs of [200, 300, 400]) {
    wallNow += deltaMs;
    const [id, cb] = Array.from(scheduled.entries())[0];
    scheduled.delete(id);
    cb(wallNow);
  }
  assert.deepEqual(changes, [[0, 0]]);

  // Cross 1.0s boundary -> updates ONCE to word 1
  wallNow += 200; // 1.1s
  const [id1, cb1] = Array.from(scheduled.entries())[0];
  scheduled.delete(id1);
  cb1(wallNow);
  assert.deepEqual(changes, [
    [0, 0],
    [1, 0],
  ]);

  engine.pause();
  assert.equal(engine.hasScheduledFrame(), false);
  assert.equal(scheduled.size, 0);
  assert.ok(cancelled >= 1);
  engine.dispose();
  assert.equal(findActiveWordIndex(fallbackTimeline.words, 0), 0);

  // Project EN vocab from authoritative snapshots + outbox without mutating snapshots
  const projected = projectEnVocabStates(new Map(), [
    {
      event_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      device_id: "dev_node_test",
      schema_version: 1,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:boilerplate",
      kind: "en_vocab_collect",
      payload: {
        word: "boilerplate",
        lemma: "boilerplate",
        clip_id: seg.id,
        gloss: "样板文本",
        context: seg.sentences[2],
      },
      occurred_at: 1700000000000,
    },
  ]);
  assert.equal(projected.size, 1);
  assert.equal(projected.get("en:vocab:boilerplate")?.archived, false);

  // WhisperShadowingController: default 3000ms pause, skipPause, and zero leaked timers on dispose
  let timerClock = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const whisperEvents = [];
  let pauseCalls = 0;
  const ctrl = createWhisperShadowingController({
    sentences: fallbackTimeline.sentences.slice(0, 2),
    hasAudio: true,
    onPlaySentence: () => {},
    onPauseAudio: () => {
      pauseCalls += 1;
    },
    onStateChange: (s) => whisperEvents.push(`${s.phase}:${s.sentenceIndex}`),
    now: () => timerClock,
    setTimer: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { cb, at: timerClock + ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });
  assert.equal(EN_WHISPER_PAUSE_MS, 3000);
  ctrl.start(0);
  assert.equal(ctrl.getState().phase, "playing_sentence");
  ctrl.notifyMediaTime(fallbackTimeline.sentences[0].endSec);
  assert.equal(ctrl.getState().phase, "pause_countdown");
  assert.equal(ctrl.getState().pauseDurationMs, 3000);
  assert.equal(pauseCalls, 1);
  ctrl.skipPause();
  assert.equal(ctrl.getState().phase, "playing_sentence");
  assert.equal(ctrl.getState().sentenceIndex, 1);
  ctrl.dispose();
  assert.equal(ctrl.hasActiveTimers(), false);
  assert.equal(timers.size, 0);
  assert.ok(whisperEvents.length >= 3);
});

test("PR-9 pure vault helpers: sentence span resolution, gentle FSRS interval copy, and active/archived filtering work cleanly in Node", () => {
  const builtinSegments = resolveBuiltinSegments();
  const seg = builtinSegments[0];
  assert.ok(seg);

  const projected = projectEnVocabStates(new Map(), [
    {
      event_id: "01J00000000000000000000101",
      device_id: "dev-node",
      schema_version: 1,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:context",
      kind: "en_vocab_collect",
      payload: {
        word: "context",
        lemma: "context",
        clip_id: seg.id,
        context: seg.script.sentences[1],
      },
      occurred_at: 1700000001000,
    },
    {
      event_id: "01J00000000000000000000102",
      device_id: "dev-node",
      schema_version: 1,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:archived-word",
      kind: "en_vocab_collect",
      payload: {
        word: "archived-word",
        lemma: "archived-word",
        clip_id: seg.id,
        gloss: "已归档词",
        context: seg.script.sentences[0],
      },
      occurred_at: 1700000002000,
    },
    {
      event_id: "01J00000000000000000000103",
      device_id: "dev-node",
      schema_version: 1,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "en:vocab:archived-word",
      kind: "en_vocab_archive",
      payload: { archived: true },
      occurred_at: 1700000003000,
    },
  ]);

  const record = Object.fromEntries(projected.entries());
  assert.equal(countArchivedVocab(record), 1);
  const activeEntries = selectEnVaultEntries(record, builtinSegments, "active");
  const archivedEntries = selectEnVaultEntries(
    record,
    builtinSegments,
    "archived",
  );
  assert.equal(activeEntries.length, 1);
  assert.equal(activeEntries[0].entityId, "en:vocab:context");
  assert.equal(archivedEntries.length, 1);
  assert.equal(archivedEntries[0].entityId, "en:vocab:archived-word");

  const span = locateVocabSentenceSpan({
    vocab: activeEntries[0].state,
    segment: seg,
  });
  assert.equal(span.sentenceIndex, 1);
  assert.equal(span.source, "estimated");
  assert.ok(span.startSec > 0 && span.endSec > span.startSec);

  const dayHint = formatGentleNextReviewHint(
    {
      ...activeEntries[0].state.card,
      scheduled_days: 4,
      due: "2026-12-22T00:00:00.000Z",
    },
    Date.parse("2026-12-18T00:00:00.000Z"),
  );
  assert.equal(dayHint, "建议 4 天后再听");

  const minHint = formatGentleNextReviewHint(
    {
      ...activeEntries[0].state.card,
      scheduled_days: 0,
      due: "2026-12-18T00:10:00.000Z",
    },
    Date.parse("2026-12-18T00:00:00.000Z"),
  );
  assert.equal(minHint, "建议 10 分钟后再听");
});
