import {
  countSegmentWords,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  MAX_SEGMENT_SENTENCES,
  MAX_SEGMENT_WORDS,
  MAX_WAVEFORM_BARS,
  MIN_SEGMENT_SENTENCES,
  MIN_SEGMENT_WORDS,
  MIN_WAVEFORM_BARS,
  toBreakdownFile,
  tokenizeWords,
  validateBreakdownFile,
  validateSeedPackManifest,
  validateSeedScriptsCollection,
  validateSeedSegment,
  validateWaveformBars,
  validateWaveformFile,
  validateWordTimings,
  type EnSeedSegment,
  type EnWordTiming,
  type EnWordTimingsFile,
} from "./index.ts";

function fail(message: string): never {
  throw new Error(message);
}

function assert(condition: unknown, message: string): void {
  if (!condition) {
    fail(message);
  }
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (!Object.is(actual, expected)) {
    fail(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function buildValidTimingsForSegment(segment: EnSeedSegment): EnWordTimingsFile {
  const words: EnWordTiming[] = [];
  let cursorMs = 120;
  let index = 0;

  for (let sIdx = 0; sIdx < segment.sentences.length; sIdx += 1) {
    const tokens = tokenizeWords(segment.sentences[sIdx]!);
    for (const token of tokens) {
      const startMs = cursorMs;
      const endMs = startMs + 280;
      words.push({
        index,
        word: token,
        startMs,
        endMs,
        sentenceIndex: sIdx,
      });
      cursorMs = endMs + 40;
      index += 1;
    }
    cursorMs += 200;
  }

  return {
    segmentId: segment.id,
    alignedOnFormat: "m4a",
    audioDurationMs: cursorMs + 150,
    aligner: "mlx-whisper",
    words,
  };
}

export function registerEnTestCases(
  register: (name: string, fn: () => void) => void,
): void {
  register(
    "EN seed scripts: all 36 segments pass validateSeedSegment and collection checks",
    () => {
      assertEqual(EN_SEED_SCRIPTS.length, 36, "total seed script count");

      const tierCounts = new Map<number, number>([
        [1, 0],
        [2, 0],
        [3, 0],
      ]);

      for (const segment of EN_SEED_SCRIPTS) {
        const res = validateSeedSegment(segment);
        if (!res.ok) {
          fail(
            `segment ${segment.id} failed validation: ${JSON.stringify(res.errors)}`,
          );
        }
        assert(
          segment.sentences.length >= MIN_SEGMENT_SENTENCES &&
            segment.sentences.length <= MAX_SEGMENT_SENTENCES,
          `${segment.id} sentence count in [2, 4]`,
        );
        const words = countSegmentWords(segment.sentences);
        assert(
          words >= MIN_SEGMENT_WORDS && words <= MAX_SEGMENT_WORDS,
          `${segment.id} word count (${words}) in [${MIN_SEGMENT_WORDS}, ${MAX_SEGMENT_WORDS}]`,
        );

        const breakdownRes = validateBreakdownFile(
          toBreakdownFile(segment),
          segment.id,
        );
        assert(
          breakdownRes.ok,
          `breakdown projection for ${segment.id} must validate`,
        );
        tierCounts.set(segment.tier, (tierCounts.get(segment.tier) ?? 0) + 1);
      }

      assertEqual(tierCounts.get(1), 12, "Tier 1 segment count");
      assertEqual(tierCounts.get(2), 12, "Tier 2 segment count");
      assertEqual(tierCounts.get(3), 12, "Tier 3 segment count");

      const collectionRes = validateSeedScriptsCollection(EN_SEED_SCRIPTS);
      assert(
        collectionRes.ok,
        collectionRes.ok
          ? ""
          : `collection validation failed: ${JSON.stringify(collectionRes.errors)}`,
      );

      const seg13 = EN_SEED_SCRIPTS.find((s) => s.order === 13);
      assert(seg13 !== undefined, "segment #13 must exist");
      assertEqual(seg13!.title, "Why Agents Forget Context", "segment #13 title");
      assertEqual(seg13!.tier, 2, "segment #13 tier");
    },
  );

  register(
    "validateSeedSegment: rejects bad sentence count, word count, keywordCheck, missing vocab/linking cues, and non-coercible objects",
    () => {
      const base = EN_SEED_SCRIPTS[12]!;

      const tooFewSentences = validateSeedSegment({
        ...base,
        sentences: [base.sentences[0]!],
      });
      assert(!tooFewSentences.ok, "1 sentence must fail");
      assert(
        !tooFewSentences.ok &&
          tooFewSentences.errors.some((e) => e.code === "INVALID_SENTENCE_COUNT"),
        "expected INVALID_SENTENCE_COUNT",
      );

      const tooManySentences = validateSeedSegment({
        ...base,
        sentences: [
          ...base.sentences,
          "Extra sentence four with plenty of clear words.",
          "Extra sentence five pushes past maximum.",
        ],
      });
      assert(
        !tooManySentences.ok &&
          tooManySentences.errors.some((e) => e.code === "INVALID_SENTENCE_COUNT"),
        "5 sentences must fail with INVALID_SENTENCE_COUNT",
      );

      const tooFewWords = validateSeedSegment({
        ...base,
        sentences: ["Short sentence one.", "Short sentence two."],
      });
      assert(
        !tooFewWords.ok &&
          tooFewWords.errors.some((e) => e.code === "INVALID_WORD_COUNT"),
        "too few words must fail with INVALID_WORD_COUNT",
      );

      // Exact word-count boundaries: 49 fails, 50 passes, 100 passes, 101 fails.
      const makeWordCountSegment = (totalWords: number) => {
        const half = Math.floor(totalWords / 2);
        const rest = totalWords - half;
        const s1 = ["Alpha", ...Array.from({ length: half - 1 }, () => "word")].join(" ") + ".";
        const s2 = ["Beta", ...Array.from({ length: rest - 1 }, () => "term")].join(" ") + ".";
        return {
          id: "en-99-boundary-test",
          order: 99,
          tier: 1 as const,
          title: "Boundary Test",
          topic: "Testing",
          estimatedDurationSec: 25,
          sentences: [s1, s2],
          vocabNotes: [
            {
              word: "Alpha",
              ipa: "/ˈæl.fə/",
              pos: "n.",
              meaningZh: "测试词",
              contextChunk: "Alpha word",
            },
          ],
          linkingCues: [
            {
              phrase: "Beta term",
              pronunciationHint: "/ˈbeɪ.tə tɜːrm/",
              noteZh: "测试连读提示。",
            },
          ],
          keywordCheck: {
            questionZh: "边界测试题？",
            options: ["选项 A", "选项 B", "选项 C"] as const,
            correctIndex: 0 as const,
          },
        };
      };

      const words49 = validateSeedSegment(makeWordCountSegment(49));
      assert(
        !words49.ok && words49.errors.some((e) => e.code === "INVALID_WORD_COUNT"),
        "49 words must fail MIN_SEGMENT_WORDS=50",
      );
      assert(
        validateSeedSegment(makeWordCountSegment(50)).ok,
        "50 words must pass MIN_SEGMENT_WORDS=50",
      );
      assert(
        validateSeedSegment(makeWordCountSegment(100)).ok,
        "100 words must pass MAX_SEGMENT_WORDS=100",
      );
      const words101 = validateSeedSegment(makeWordCountSegment(101));
      assert(
        !words101.ok && words101.errors.some((e) => e.code === "INVALID_WORD_COUNT"),
        "101 words must fail MAX_SEGMENT_WORDS=100",
      );

      const badIndex = validateSeedSegment({
        ...base,
        keywordCheck: { ...base.keywordCheck, correctIndex: 3 },
      });
      assert(
        !badIndex.ok &&
          badIndex.errors.some((e) => e.code === "INVALID_KEYWORD_CHECK_INDEX"),
        "correctIndex=3 must fail",
      );

      const duplicateOptions = validateSeedSegment({
        ...base,
        keywordCheck: {
          questionZh: "测试题",
          options: ["重复项", "重复项", "其他项"],
          correctIndex: 0,
        },
      });
      assert(
        !duplicateOptions.ok &&
          duplicateOptions.errors.some(
            (e) => e.code === "INVALID_KEYWORD_CHECK_OPTIONS",
          ),
        "duplicate options must fail",
      );

      const missingVocabWord = validateSeedSegment({
        ...base,
        vocabNotes: [
          ...base.vocabNotes,
          {
            word: "nonexistentword",
            ipa: "/nɒn/",
            pos: "n.",
            meaningZh: "不存在的词",
            contextChunk: base.vocabNotes[0]!.contextChunk,
          },
        ],
      });
      assert(
        !missingVocabWord.ok &&
          missingVocabWord.errors.some((e) => e.code === "VOCAB_WORD_NOT_IN_TEXT"),
        "vocab word absent from sentences must fail",
      );

      const missingLinkingCue = validateSeedSegment({
        ...base,
        linkingCues: [
          {
            phrase: "ghost phrase absent here",
            pronunciationHint: "/ɡoʊst/",
            noteZh: "不存在的连读短语",
          },
        ],
      });
      assert(
        !missingLinkingCue.ok &&
          missingLinkingCue.errors.some((e) => e.code === "LINKING_CUE_NOT_IN_TEXT"),
        "linking cue absent from sentences must fail",
      );

      const dupCollection = validateSeedScriptsCollection([
        EN_SEED_SCRIPTS[0]!,
        EN_SEED_SCRIPTS[0]!,
      ]);
      assert(
        !dupCollection.ok &&
          dupCollection.errors.some((e) => e.code === "DUPLICATE_SEGMENT_ID") &&
          dupCollection.errors.some((e) => e.code === "DUPLICATE_SEGMENT_ORDER"),
        "duplicate id and order must fail collection validation",
      );

      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.id = { toString: 1 };
      const hostileRes = validateSeedSegment(nullProto);
      assert(!hostileRes.ok, "hostile non-coercible object must return error without throwing");
    },
  );

  register(
    "validateWordTimings: accepts valid .m4a timings and rejects non-.m4a, backward, inverted, out-of-bounds, and word-count mismatches",
    () => {
      const seg = EN_SEED_SCRIPTS[12]!;
      const valid = buildValidTimingsForSegment(seg);

      const okRes = validateWordTimings(valid, {
        expectedSegmentId: seg.id,
        sentences: seg.sentences,
      });
      assert(
        okRes.ok,
        okRes.ok ? "" : `expected valid timings, got ${JSON.stringify(okRes.errors)}`,
      );

      const wavFormat = validateWordTimings(
        { ...valid, alignedOnFormat: "wav" },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !wavFormat.ok &&
          wavFormat.errors.some((e) => e.code === "INVALID_ALIGNED_FORMAT"),
        "alignedOnFormat='wav' must be rejected",
      );

      const backwardWords = valid.words.map((w, i) =>
        i === 5
          ? { ...w, startMs: valid.words[4]!.endMs - 10, endMs: w.endMs }
          : w,
      );
      const backwardRes = validateWordTimings(
        { ...valid, words: backwardWords },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !backwardRes.ok &&
          backwardRes.errors.some((e) => e.code === "NON_MONOTONIC_TIMING"),
        "backward/overlapping adjacent word timing must be rejected",
      );

      const invertedWords = valid.words.map((w, i) =>
        i === 2 ? { ...w, startMs: w.endMs + 20, endMs: w.endMs } : w,
      );
      const invertedRes = validateWordTimings(
        { ...valid, words: invertedWords },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !invertedRes.ok &&
          invertedRes.errors.some((e) => e.code === "INVERTED_WORD_RANGE"),
        "startMs > endMs must be rejected",
      );

      const lastIndex = valid.words.length - 1;
      const exceedingWords = valid.words.map((w, i) =>
        i === lastIndex ? { ...w, endMs: valid.audioDurationMs + 1 } : w,
      );
      const exceedingRes = validateWordTimings(
        { ...valid, words: exceedingWords },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !exceedingRes.ok &&
          exceedingRes.errors.some((e) => e.code === "TIMESTAMP_EXCEEDS_DURATION"),
        "endMs > audioDurationMs must be rejected",
      );

      const nanWords = valid.words.map((w, i) =>
        i === 0 ? { ...w, startMs: Number.NaN } : w,
      );
      const nanRes = validateWordTimings(
        { ...valid, words: nanWords },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !nanRes.ok &&
          nanRes.errors.some((e) => e.code === "INVALID_TIMESTAMP"),
        "NaN timestamp must be rejected",
      );

      const countMismatch = validateWordTimings(
        { ...valid, words: valid.words.slice(0, -1) },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !countMismatch.ok &&
          countMismatch.errors.some((e) => e.code === "WORD_COUNT_MISMATCH"),
        "missing word must fail with WORD_COUNT_MISMATCH",
      );

      const badSentenceIndex = valid.words.map((w, i) =>
        i === lastIndex ? { ...w, sentenceIndex: seg.sentences.length } : w,
      );
      const badSentRes = validateWordTimings(
        { ...valid, words: badSentenceIndex },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !badSentRes.ok &&
          badSentRes.errors.some((e) => e.code === "SENTENCE_INDEX_OUT_OF_RANGE"),
        "sentenceIndex >= sentences.length must be rejected",
      );

      // Reference-sentence canonical word and sentence-boundary checks.
      const wrongWordsSameCount = validateWordTimings(
        {
          segmentId: "en-01-mini",
          alignedOnFormat: "m4a",
          audioDurationMs: 1000,
          words: [
            { index: 0, word: "bad", startMs: 0, endMs: 200, sentenceIndex: 0 },
            { index: 1, word: "bad", startMs: 250, endMs: 450, sentenceIndex: 1 },
            { index: 2, word: "bad", startMs: 500, endMs: 800, sentenceIndex: 1 },
          ],
        },
        { sentences: ["One two", "three"] },
      );
      assert(
        !wrongWordsSameCount.ok &&
          wrongWordsSameCount.errors.some((e) => e.code === "WORD_TEXT_MISMATCH") &&
          wrongWordsSameCount.errors.some((e) => e.code === "SENTENCE_INDEX_MISMATCH"),
        "wrong word text and wrong sentence boundary must fail even when total word count matches",
      );

      // Explicit expectedWordCount / expectedSentenceCount conflicting with options.sentences must fail.
      const truncatedTimings = {
        segmentId: "en-01-mini",
        alignedOnFormat: "m4a" as const,
        audioDurationMs: 1000,
        words: [
          { index: 0, word: "one", startMs: 0, endMs: 300, sentenceIndex: 0 },
          { index: 1, word: "two", startMs: 350, endMs: 700, sentenceIndex: 1 },
        ],
      };
      const conflictingWordCountOpt = validateWordTimings(truncatedTimings, {
        sentences: ["one", "two three"],
        expectedWordCount: 2,
      });
      assert(
        !conflictingWordCountOpt.ok &&
          conflictingWordCountOpt.errors.some((e) => e.code === "INVALID_OPTIONS"),
        "conflicting expectedWordCount with options.sentences must fail with INVALID_OPTIONS",
      );

      const conflictingSentenceCountOpt = validateWordTimings(
        {
          segmentId: "en-01-mini",
          alignedOnFormat: "m4a",
          audioDurationMs: 1000,
          words: [
            { index: 0, word: "one", startMs: 0, endMs: 250, sentenceIndex: 0 },
            { index: 1, word: "two", startMs: 300, endMs: 550, sentenceIndex: 1 },
            { index: 2, word: "three", startMs: 600, endMs: 900, sentenceIndex: 1 },
          ],
        },
        {
          sentences: ["one", "two three"],
          expectedSentenceCount: 3,
        },
      );
      assert(
        !conflictingSentenceCountOpt.ok &&
          conflictingSentenceCountOpt.errors.some((e) => e.code === "INVALID_OPTIONS"),
        "conflicting expectedSentenceCount with options.sentences must fail with INVALID_OPTIONS",
      );

      const missingTailWord = validateWordTimings(truncatedTimings, {
        sentences: ["one", "two three"],
      });
      assert(
        !missingTailWord.ok &&
          missingTailWord.errors.some((e) => e.code === "WORD_COUNT_MISMATCH"),
        "truncated timings missing trailing word from options.sentences must fail",
      );

      // Malformed options defense (must return structured errors, never throw or hang).
      const malformedSentencesOpt = validateWordTimings(valid, {
        sentences: [null as unknown as string],
      });
      assert(
        !malformedSentencesOpt.ok &&
          malformedSentencesOpt.errors.some((e) => e.code === "INVALID_OPTIONS"),
        "options.sentences=[null] must return INVALID_OPTIONS without throwing",
      );

      const infiniteSentenceCountOpt = validateWordTimings(valid, {
        expectedSentenceCount: Number.POSITIVE_INFINITY,
      });
      assert(
        !infiniteSentenceCountOpt.ok &&
          infiniteSentenceCountOpt.errors.some((e) => e.code === "INVALID_OPTIONS"),
        "non-finite expectedSentenceCount must return INVALID_OPTIONS without hanging",
      );

      const hugeSentenceCountOpt = validateWordTimings(valid, {
        expectedSentenceCount: Number.MAX_SAFE_INTEGER,
      });
      assert(
        !hugeSentenceCountOpt.ok &&
          hugeSentenceCountOpt.errors.some((e) => e.code === "UNCOVERED_SENTENCE_INDEX"),
        "huge expectedSentenceCount must short-circuit cleanly with UNCOVERED_SENTENCE_INDEX",
      );

      const nullOptionsRes = validateWordTimings(
        valid,
        null as unknown as Record<string, never>,
      );
      assert(
        !nullOptionsRes.ok &&
          nullOptionsRes.errors.some((e) => e.code === "INVALID_OPTIONS"),
        "null options must return INVALID_OPTIONS",
      );

      // Optional fields runtime type checks.
      const badOptionalTimings = validateWordTimings(
        { ...valid, aligner: 123, generatedAt: "" },
        { expectedSegmentId: seg.id, sentences: seg.sentences },
      );
      assert(
        !badOptionalTimings.ok &&
          badOptionalTimings.errors.filter((e) => e.code === "INVALID_OPTIONAL_FIELD")
            .length === 2,
        "invalid aligner and generatedAt must fail with INVALID_OPTIONAL_FIELD",
      );
    },
  );

  register(
    "validateWaveformBars & validateSeedPackManifest: enforce bar bounds [24..48], [0..1] amplitude, and safe manifest paths",
    () => {
      const validBars = Array.from({ length: 36 }, (_, i) =>
        Math.round(((i % 10) / 9) * 1000) / 1000,
      );
      assert(validateWaveformBars(validBars).ok, "36 normalized bars must pass");

      const tooFewBars = validateWaveformBars(
        Array.from({ length: MIN_WAVEFORM_BARS - 1 }, () => 0.5),
      );
      assert(
        !tooFewBars.ok &&
          tooFewBars.errors.some((e) => e.code === "INVALID_WAVEFORM_BAR_COUNT"),
        "23 bars must fail",
      );

      const tooManyBars = validateWaveformBars(
        Array.from({ length: MAX_WAVEFORM_BARS + 1 }, () => 0.5),
      );
      assert(
        !tooManyBars.ok &&
          tooManyBars.errors.some((e) => e.code === "INVALID_WAVEFORM_BAR_COUNT"),
        "49 bars must fail",
      );

      const outOfRangeBars = [...validBars];
      outOfRangeBars[3] = 1.05;
      const outOfRangeRes = validateWaveformBars(outOfRangeBars);
      assert(
        !outOfRangeRes.ok &&
          outOfRangeRes.errors.some((e) => e.code === "INVALID_WAVEFORM_VALUE"),
        "bar > 1 must fail",
      );

      const wfFileOk = validateWaveformFile(
        {
          segmentId: EN_SEED_SCRIPTS[0]!.id,
          barCount: 36,
          audioDurationMs: 27000,
          bars: validBars,
        },
        EN_SEED_SCRIPTS[0]!.id,
      );
      assert(wfFileOk.ok, "valid waveform file must pass");

      const seg0 = EN_SEED_SCRIPTS[0]!;
      const validManifest = {
        version: EN_SEED_PACK_SCHEMA_VERSION,
        generatedAt: "2026-12-18T00:00:00.000Z",
        totalSegments: 1,
        hashAlgorithm: "hmac-sha256" as const,
        segments: [
          {
            id: seg0.id,
            order: 1,
            tier: seg0.tier,
            title: seg0.title,
            topic: seg0.topic,
            durationSec: seg0.estimatedDurationSec,
            sentenceCount: seg0.sentences.length,
            wordCount: countSegmentWords(seg0.sentences),
            audioPath: "en/abcdef0123456789abcdef0123456789/audio.m4a",
            slowAudioPath: "en/abcdef0123456789abcdef0123456789/audio-slow.m4a",
            timingsPath: "en/abcdef0123456789abcdef0123456789/word_timings.json",
            breakdownPath: "en/abcdef0123456789abcdef0123456789/breakdown.json",
            waveformPath: "en/abcdef0123456789abcdef0123456789/waveform.json",
          },
        ],
      };
      assert(
        validateSeedPackManifest(validManifest).ok,
        "valid manifest with optional slowAudioPath must pass",
      );

      const badPathManifest = {
        ...validManifest,
        segments: [
          {
            ...validManifest.segments[0]!,
            audioPath: "../escape/audio.wav",
          },
        ],
      };
      const badPathRes = validateSeedPackManifest(badPathManifest);
      assert(
        !badPathRes.ok &&
          badPathRes.errors.some((e) => e.code === "INVALID_ASSET_PATH"),
        "traversal / non-.m4a audioPath must fail",
      );

      const badHashAlgoManifest = validateSeedPackManifest({
        ...validManifest,
        hashAlgorithm: 42,
      });
      assert(
        !badHashAlgoManifest.ok &&
          badHashAlgoManifest.errors.some((e) => e.code === "INVALID_OPTIONAL_FIELD"),
        "manifest hashAlgorithm=42 must fail with INVALID_OPTIONAL_FIELD",
      );
    },
  );
}
