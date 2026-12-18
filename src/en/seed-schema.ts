export type EnSegmentTier = 1 | 2 | 3;

export type EnLinkingCategory =
  | "consonant-vowel"
  | "elision"
  | "assimilation"
  | "flap-t"
  | "weak-form"
  | "reduction";

export interface EnSegmentMeta {
  readonly id: string;
  readonly order: number;
  readonly tier: EnSegmentTier;
  readonly title: string;
  readonly topic: string;
  readonly durationSec: number;
  readonly sentenceCount: number;
  readonly wordCount: number;
  readonly audioPath: string;
  readonly slowAudioPath?: string;
  readonly timingsPath?: string;
  readonly breakdownPath?: string;
  readonly waveformPath?: string;
}

export interface EnWordTiming {
  readonly index: number;
  readonly word: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly sentenceIndex: number;
}

export interface EnWordTimingsFile {
  readonly segmentId: string;
  readonly alignedOnFormat: "m4a";
  readonly audioDurationMs: number;
  readonly words: readonly EnWordTiming[];
  readonly aligner?: string;
  readonly generatedAt?: string;
}

export interface EnVocabNote {
  readonly word: string;
  readonly ipa: string;
  readonly pos: string;
  readonly meaningZh: string;
  readonly contextChunk: string;
}

export interface EnLinkingCue {
  readonly phrase: string;
  readonly pronunciationHint: string;
  readonly noteZh: string;
  readonly category?: EnLinkingCategory;
}

export interface EnKeywordCheck {
  readonly questionZh: string;
  readonly options: readonly [string, string, string];
  readonly correctIndex: 0 | 1 | 2;
}

export interface EnBreakdownFile {
  readonly segmentId: string;
  readonly sentences: readonly string[];
  readonly vocabNotes: readonly EnVocabNote[];
  readonly linkingCues: readonly EnLinkingCue[];
  readonly keywordCheck: EnKeywordCheck;
}

/** Precomputed static normalized amplitude bars (24-48 values in [0, 1], zero client FFT). */
export type EnWaveformBars = readonly number[];

export interface EnWaveformFile {
  readonly segmentId: string;
  readonly barCount: number;
  readonly bars: EnWaveformBars;
  readonly audioDurationMs?: number;
}

export interface EnSeedPackManifest {
  readonly version: string;
  readonly generatedAt: string;
  readonly totalSegments: number;
  readonly segments: readonly EnSegmentMeta[];
  readonly hashAlgorithm?: "hmac-sha256";
}

export interface EnSeedSegment {
  readonly id: string;
  readonly order: number;
  readonly tier: EnSegmentTier;
  readonly title: string;
  readonly topic: string;
  readonly estimatedDurationSec: number;
  readonly sentences: readonly string[];
  readonly vocabNotes: readonly EnVocabNote[];
  readonly linkingCues: readonly EnLinkingCue[];
  readonly keywordCheck: EnKeywordCheck;
}

export const EN_SEED_PACK_SCHEMA_VERSION = "1.0.0" as const;
export const MIN_SEGMENT_SENTENCES = 2 as const;
export const MAX_SEGMENT_SENTENCES = 4 as const;
export const MIN_SEGMENT_WORDS = 50 as const;
export const MAX_SEGMENT_WORDS = 100 as const;
export const MIN_SEGMENT_DURATION_SEC = 10 as const;
export const MAX_SEGMENT_DURATION_SEC = 90 as const;
export const MIN_WAVEFORM_BARS = 24 as const;
export const MAX_WAVEFORM_BARS = 48 as const;

export type EnValidationErrorCode =
  | "INVALID_OBJECT"
  | "INVALID_OPTIONS"
  | "INVALID_OPTIONAL_FIELD"
  | "INVALID_SEGMENT_ID"
  | "SEGMENT_ID_MISMATCH"
  | "INVALID_SEGMENT_ORDER"
  | "INVALID_SEGMENT_TIER"
  | "INVALID_TITLE"
  | "INVALID_TOPIC"
  | "INVALID_DURATION"
  | "INVALID_SENTENCES"
  | "INVALID_SENTENCE_COUNT"
  | "INVALID_WORD_COUNT"
  | "INVALID_VOCAB_NOTES"
  | "VOCAB_WORD_NOT_IN_TEXT"
  | "VOCAB_CONTEXT_NOT_IN_TEXT"
  | "DUPLICATE_VOCAB_WORD"
  | "INVALID_LINKING_CUES"
  | "LINKING_CUE_NOT_IN_TEXT"
  | "INVALID_KEYWORD_CHECK"
  | "INVALID_KEYWORD_CHECK_OPTIONS"
  | "INVALID_KEYWORD_CHECK_INDEX"
  | "INVALID_ALIGNED_FORMAT"
  | "INVALID_AUDIO_DURATION"
  | "INVALID_WORDS_ARRAY"
  | "WORD_COUNT_MISMATCH"
  | "WORD_TEXT_MISMATCH"
  | "INVALID_WORD_INDEX"
  | "INVALID_WORD_TEXT"
  | "INVALID_TIMESTAMP"
  | "INVERTED_WORD_RANGE"
  | "TIMESTAMP_EXCEEDS_DURATION"
  | "NON_MONOTONIC_TIMING"
  | "INVALID_SENTENCE_INDEX"
  | "SENTENCE_INDEX_MISMATCH"
  | "NON_MONOTONIC_SENTENCE_INDEX"
  | "SENTENCE_INDEX_OUT_OF_RANGE"
  | "UNCOVERED_SENTENCE_INDEX"
  | "INVALID_WAVEFORM_BARS"
  | "INVALID_WAVEFORM_VALUE"
  | "INVALID_WAVEFORM_BAR_COUNT"
  | "INVALID_ASSET_PATH"
  | "INVALID_MANIFEST_VERSION"
  | "INVALID_GENERATED_AT"
  | "MANIFEST_TOTAL_MISMATCH"
  | "DUPLICATE_SEGMENT_ID"
  | "DUPLICATE_SEGMENT_ORDER"
  | "NON_CONTIGUOUS_SEGMENT_ORDER"
  | "DUPLICATE_ASSET_PATH";

export interface EnValidationError {
  readonly code: EnValidationErrorCode;
  readonly path: string;
  readonly message: string;
}

export type EnValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly EnValidationError[] };

export interface ValidateWordTimingsOptions {
  readonly expectedWordCount?: number;
  readonly sentences?: readonly string[];
  readonly expectedSegmentId?: string;
  readonly expectedSentenceCount?: number;
}

const SEGMENT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WORD_TOKEN_PATTERN = /[A-Za-z0-9]+(?:[.'’-][A-Za-z0-9]+)*/g;
const VALID_TIERS = new Set<number>([1, 2, 3]);
const VALID_LINKING_CATEGORIES = new Set<string>([
  "consonant-vowel",
  "elision",
  "assimilation",
  "flap-t",
  "weak-form",
  "reduction",
]);

function describeUnknown(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "string":
      return JSON.stringify(value);
    case "number":
    case "boolean":
      return `${value}`;
    case "bigint":
      return `${value}n`;
    case "symbol":
      return "[symbol]";
    case "function":
      return "[function]";
    case "object":
      return Array.isArray(value) ? "[array]" : "[object]";
    default:
      return "[unknown]";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidRelativeAssetPath(value: unknown): value is string {
  if (!isNonEmptyString(value)) {
    return false;
  }
  if (
    value.startsWith("/") ||
    value.includes("..") ||
    value.includes("\\") ||
    value.includes("://")
  ) {
    return false;
  }
  return !/\s/.test(value);
}

/**
 * Splits English prose into canonical word tokens, preserving contractions
 * (`don't`), hyphenated compounds (`real-time`), and technical dotted tokens
 * (`Node.js`, `0.85x`) while stripping surrounding punctuation.
 */
export function tokenizeWords(text: string): string[] {
  const matches = text.match(WORD_TOKEN_PATTERN);
  return matches ? Array.from(matches) : [];
}

/**
 * Normalizes a token for case-insensitive lexical matching (unifies curly
 * apostrophes and lowercases ASCII/Unicode letters).
 */
export function normalizeWordToken(token: string): string {
  return token.replaceAll("’", "'").toLowerCase();
}

export function countSegmentWords(sentences: readonly string[]): number {
  let total = 0;
  for (const sentence of sentences) {
    total += tokenizeWords(sentence).length;
  }
  return total;
}

/**
 * Checks whether a single word or multi-word chunk occurs as a contiguous
 * token subsequence within `text` (case-insensitive, punctuation-tolerant).
 */
export function containsPhraseInText(text: string, phrase: string): boolean {
  const phraseTokens = tokenizeWords(phrase).map(normalizeWordToken);
  if (phraseTokens.length === 0) {
    return false;
  }
  const textTokens = tokenizeWords(text).map(normalizeWordToken);
  if (phraseTokens.length > textTokens.length) {
    return false;
  }

  for (let i = 0; i <= textTokens.length - phraseTokens.length; i += 1) {
    let matched = true;
    for (let j = 0; j < phraseTokens.length; j += 1) {
      if (textTokens[i + j] !== phraseTokens[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return true;
    }
  }
  return false;
}

function validateBreakdownBody(
  obj: Record<string, unknown>,
  errors: EnValidationError[],
): string {
  let fullText = "";

  if (!Array.isArray(obj.sentences)) {
    errors.push({
      code: "INVALID_SENTENCES",
      path: "sentences",
      message: `sentences must be an array, got ${describeUnknown(obj.sentences)}`,
    });
  } else {
    if (
      obj.sentences.length < MIN_SEGMENT_SENTENCES ||
      obj.sentences.length > MAX_SEGMENT_SENTENCES
    ) {
      errors.push({
        code: "INVALID_SENTENCE_COUNT",
        path: "sentences",
        message: `sentences length must be between ${MIN_SEGMENT_SENTENCES} and ${MAX_SEGMENT_SENTENCES}, got ${obj.sentences.length}`,
      });
    }

    const validSentences: string[] = [];
    for (let i = 0; i < obj.sentences.length; i += 1) {
      const sentence = obj.sentences[i];
      if (!isNonEmptyString(sentence)) {
        errors.push({
          code: "INVALID_SENTENCES",
          path: `sentences[${i}]`,
          message: "sentence must be a non-empty string",
        });
      } else {
        validSentences.push(sentence);
      }
    }

    fullText = validSentences.join(" ");
    const wordCount = countSegmentWords(validSentences);
    if (wordCount < MIN_SEGMENT_WORDS || wordCount > MAX_SEGMENT_WORDS) {
      errors.push({
        code: "INVALID_WORD_COUNT",
        path: "sentences",
        message: `word count must be between ${MIN_SEGMENT_WORDS} and ${MAX_SEGMENT_WORDS}, got ${wordCount}`,
      });
    }
  }

  if (!Array.isArray(obj.vocabNotes) || obj.vocabNotes.length === 0) {
    errors.push({
      code: "INVALID_VOCAB_NOTES",
      path: "vocabNotes",
      message: "vocabNotes must be a non-empty array",
    });
  } else {
    const seenWords = new Set<string>();
    for (let i = 0; i < obj.vocabNotes.length; i += 1) {
      const note = obj.vocabNotes[i];
      const basePath = `vocabNotes[${i}]`;
      if (!isRecord(note)) {
        errors.push({
          code: "INVALID_VOCAB_NOTES",
          path: basePath,
          message: `vocab note must be an object, got ${describeUnknown(note)}`,
        });
        continue;
      }
      if (!isNonEmptyString(note.word)) {
        errors.push({
          code: "INVALID_VOCAB_NOTES",
          path: `${basePath}.word`,
          message: "vocab word must be a non-empty string",
        });
      } else {
        const key = tokenizeWords(note.word).map(normalizeWordToken).join(" ");
        if (key.length > 0 && seenWords.has(key)) {
          errors.push({
            code: "DUPLICATE_VOCAB_WORD",
            path: `${basePath}.word`,
            message: `duplicate vocab word ${JSON.stringify(note.word)}`,
          });
        } else if (key.length > 0) {
          seenWords.add(key);
        }
        if (fullText.length > 0 && !containsPhraseInText(fullText, note.word)) {
          errors.push({
            code: "VOCAB_WORD_NOT_IN_TEXT",
            path: `${basePath}.word`,
            message: `vocab word ${JSON.stringify(note.word)} does not appear in segment sentences`,
          });
        }
      }
      if (!isNonEmptyString(note.ipa)) {
        errors.push({
          code: "INVALID_VOCAB_NOTES",
          path: `${basePath}.ipa`,
          message: "vocab ipa must be a non-empty string",
        });
      }
      if (!isNonEmptyString(note.pos)) {
        errors.push({
          code: "INVALID_VOCAB_NOTES",
          path: `${basePath}.pos`,
          message: "vocab pos must be a non-empty string",
        });
      }
      if (!isNonEmptyString(note.meaningZh)) {
        errors.push({
          code: "INVALID_VOCAB_NOTES",
          path: `${basePath}.meaningZh`,
          message: "vocab meaningZh must be a non-empty string",
        });
      }
      if (!isNonEmptyString(note.contextChunk)) {
        errors.push({
          code: "INVALID_VOCAB_NOTES",
          path: `${basePath}.contextChunk`,
          message: "vocab contextChunk must be a non-empty string",
        });
      } else if (
        fullText.length > 0 &&
        !containsPhraseInText(fullText, note.contextChunk)
      ) {
        errors.push({
          code: "VOCAB_CONTEXT_NOT_IN_TEXT",
          path: `${basePath}.contextChunk`,
          message: `vocab contextChunk ${JSON.stringify(note.contextChunk)} does not appear in segment sentences`,
        });
      }
    }
  }

  if (!Array.isArray(obj.linkingCues) || obj.linkingCues.length === 0) {
    errors.push({
      code: "INVALID_LINKING_CUES",
      path: "linkingCues",
      message: "linkingCues must be a non-empty array",
    });
  } else {
    for (let i = 0; i < obj.linkingCues.length; i += 1) {
      const cue = obj.linkingCues[i];
      const basePath = `linkingCues[${i}]`;
      if (!isRecord(cue)) {
        errors.push({
          code: "INVALID_LINKING_CUES",
          path: basePath,
          message: `linking cue must be an object, got ${describeUnknown(cue)}`,
        });
        continue;
      }
      if (!isNonEmptyString(cue.phrase)) {
        errors.push({
          code: "INVALID_LINKING_CUES",
          path: `${basePath}.phrase`,
          message: "linking cue phrase must be a non-empty string",
        });
      } else if (
        fullText.length > 0 &&
        !containsPhraseInText(fullText, cue.phrase)
      ) {
        errors.push({
          code: "LINKING_CUE_NOT_IN_TEXT",
          path: `${basePath}.phrase`,
          message: `linking cue phrase ${JSON.stringify(cue.phrase)} does not appear in segment sentences`,
        });
      }
      if (!isNonEmptyString(cue.pronunciationHint)) {
        errors.push({
          code: "INVALID_LINKING_CUES",
          path: `${basePath}.pronunciationHint`,
          message: "linking cue pronunciationHint must be a non-empty string",
        });
      }
      if (!isNonEmptyString(cue.noteZh)) {
        errors.push({
          code: "INVALID_LINKING_CUES",
          path: `${basePath}.noteZh`,
          message: "linking cue noteZh must be a non-empty string",
        });
      }
      if (
        cue.category !== undefined &&
        (typeof cue.category !== "string" ||
          !VALID_LINKING_CATEGORIES.has(cue.category))
      ) {
        errors.push({
          code: "INVALID_LINKING_CUES",
          path: `${basePath}.category`,
          message: `invalid linking cue category ${describeUnknown(cue.category)}`,
        });
      }
    }
  }

  if (!isRecord(obj.keywordCheck)) {
    errors.push({
      code: "INVALID_KEYWORD_CHECK",
      path: "keywordCheck",
      message: `keywordCheck must be an object, got ${describeUnknown(obj.keywordCheck)}`,
    });
  } else {
    const kc = obj.keywordCheck;
    if (!isNonEmptyString(kc.questionZh)) {
      errors.push({
        code: "INVALID_KEYWORD_CHECK",
        path: "keywordCheck.questionZh",
        message: "keywordCheck.questionZh must be a non-empty string",
      });
    }
    if (!Array.isArray(kc.options) || kc.options.length !== 3) {
      errors.push({
        code: "INVALID_KEYWORD_CHECK_OPTIONS",
        path: "keywordCheck.options",
        message: "keywordCheck.options must contain exactly 3 choices",
      });
    } else {
      const normalizedOptions = new Set<string>();
      for (let i = 0; i < 3; i += 1) {
        const option = kc.options[i];
        if (!isNonEmptyString(option)) {
          errors.push({
            code: "INVALID_KEYWORD_CHECK_OPTIONS",
            path: `keywordCheck.options[${i}]`,
            message: "each keywordCheck option must be a non-empty string",
          });
        } else {
          const norm = option.trim().toLowerCase();
          if (normalizedOptions.has(norm)) {
            errors.push({
              code: "INVALID_KEYWORD_CHECK_OPTIONS",
              path: `keywordCheck.options[${i}]`,
              message: `duplicate keywordCheck option ${JSON.stringify(option)}`,
            });
          } else {
            normalizedOptions.add(norm);
          }
        }
      }
    }

    if (
      typeof kc.correctIndex !== "number" ||
      !Number.isInteger(kc.correctIndex) ||
      kc.correctIndex < 0 ||
      kc.correctIndex > 2
    ) {
      errors.push({
        code: "INVALID_KEYWORD_CHECK_INDEX",
        path: "keywordCheck.correctIndex",
        message: `keywordCheck.correctIndex must be 0, 1, or 2, got ${describeUnknown(kc.correctIndex)}`,
      });
    }
  }

  return fullText;
}

export function validateSeedSegment(
  input: unknown,
): EnValidationResult<EnSeedSegment> {
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: `seed segment must be an object, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];

  if (!isNonEmptyString(input.id) || !SEGMENT_ID_PATTERN.test(input.id)) {
    errors.push({
      code: "INVALID_SEGMENT_ID",
      path: "id",
      message: `id must match ${SEGMENT_ID_PATTERN.source}, got ${describeUnknown(input.id)}`,
    });
  }
  if (!isPositiveSafeInt(input.order)) {
    errors.push({
      code: "INVALID_SEGMENT_ORDER",
      path: "order",
      message: `order must be a positive integer, got ${describeUnknown(input.order)}`,
    });
  }
  if (typeof input.tier !== "number" || !VALID_TIERS.has(input.tier)) {
    errors.push({
      code: "INVALID_SEGMENT_TIER",
      path: "tier",
      message: `tier must be 1, 2, or 3, got ${describeUnknown(input.tier)}`,
    });
  }
  if (!isNonEmptyString(input.title)) {
    errors.push({
      code: "INVALID_TITLE",
      path: "title",
      message: "title must be a non-empty string",
    });
  }
  if (!isNonEmptyString(input.topic)) {
    errors.push({
      code: "INVALID_TOPIC",
      path: "topic",
      message: "topic must be a non-empty string",
    });
  }
  if (
    !isFiniteNumber(input.estimatedDurationSec) ||
    input.estimatedDurationSec < MIN_SEGMENT_DURATION_SEC ||
    input.estimatedDurationSec > MAX_SEGMENT_DURATION_SEC
  ) {
    errors.push({
      code: "INVALID_DURATION",
      path: "estimatedDurationSec",
      message: `estimatedDurationSec must be between ${MIN_SEGMENT_DURATION_SEC} and ${MAX_SEGMENT_DURATION_SEC}, got ${describeUnknown(input.estimatedDurationSec)}`,
    });
  }

  validateBreakdownBody(input, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as unknown as EnSeedSegment };
}

export function validateBreakdownFile(
  input: unknown,
  expectedSegmentId?: string,
): EnValidationResult<EnBreakdownFile> {
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: `breakdown file must be an object, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];

  if (
    !isNonEmptyString(input.segmentId) ||
    !SEGMENT_ID_PATTERN.test(input.segmentId)
  ) {
    errors.push({
      code: "INVALID_SEGMENT_ID",
      path: "segmentId",
      message: `segmentId must match ${SEGMENT_ID_PATTERN.source}, got ${describeUnknown(input.segmentId)}`,
    });
  } else if (
    expectedSegmentId !== undefined &&
    input.segmentId !== expectedSegmentId
  ) {
    errors.push({
      code: "SEGMENT_ID_MISMATCH",
      path: "segmentId",
      message: `expected segmentId ${JSON.stringify(expectedSegmentId)}, got ${JSON.stringify(input.segmentId)}`,
    });
  }

  validateBreakdownBody(input, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as unknown as EnBreakdownFile };
}

export function validateWordTimings(
  input: unknown,
  options: ValidateWordTimingsOptions = {},
): EnValidationResult<EnWordTimingsFile> {
  const optionErrors: EnValidationError[] = [];
  if (!isRecord(options)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OPTIONS",
          path: "options",
          message: `options must be an object, got ${describeUnknown(options)}`,
        },
      ],
    };
  }

  let validatedExpectedSegmentId: string | undefined;
  if (options.expectedSegmentId !== undefined) {
    if (!isNonEmptyString(options.expectedSegmentId)) {
      optionErrors.push({
        code: "INVALID_OPTIONS",
        path: "options.expectedSegmentId",
        message: `options.expectedSegmentId must be a non-empty string, got ${describeUnknown(options.expectedSegmentId)}`,
      });
    } else {
      validatedExpectedSegmentId = options.expectedSegmentId;
    }
  }

  let validatedExpectedWordCount: number | undefined;
  if (options.expectedWordCount !== undefined) {
    if (!isPositiveSafeInt(options.expectedWordCount)) {
      optionErrors.push({
        code: "INVALID_OPTIONS",
        path: "options.expectedWordCount",
        message: `options.expectedWordCount must be a positive safe integer, got ${describeUnknown(options.expectedWordCount)}`,
      });
    } else {
      validatedExpectedWordCount = options.expectedWordCount;
    }
  }

  let validatedExpectedSentenceCount: number | undefined;
  if (options.expectedSentenceCount !== undefined) {
    if (!isPositiveSafeInt(options.expectedSentenceCount)) {
      optionErrors.push({
        code: "INVALID_OPTIONS",
        path: "options.expectedSentenceCount",
        message: `options.expectedSentenceCount must be a positive safe integer, got ${describeUnknown(options.expectedSentenceCount)}`,
      });
    } else {
      validatedExpectedSentenceCount = options.expectedSentenceCount;
    }
  }

  let canonicalTokens:
    | ReadonlyArray<{
        readonly word: string;
        readonly norm: string;
        readonly sentenceIndex: number;
      }>
    | undefined;
  let validatedSentencesCount: number | undefined;

  if (options.sentences !== undefined) {
    if (!Array.isArray(options.sentences) || options.sentences.length === 0) {
      optionErrors.push({
        code: "INVALID_OPTIONS",
        path: "options.sentences",
        message: `options.sentences must be a non-empty array of strings, got ${describeUnknown(options.sentences)}`,
      });
    } else {
      const tokens: Array<{
        readonly word: string;
        readonly norm: string;
        readonly sentenceIndex: number;
      }> = [];
      for (let s = 0; s < options.sentences.length; s += 1) {
        const rawSentence = options.sentences[s];
        if (!isNonEmptyString(rawSentence)) {
          optionErrors.push({
            code: "INVALID_OPTIONS",
            path: `options.sentences[${s}]`,
            message: `options.sentences[${s}] must be a non-empty string, got ${describeUnknown(rawSentence)}`,
          });
          continue;
        }
        const sentenceTokens = tokenizeWords(rawSentence);
        if (sentenceTokens.length === 0) {
          optionErrors.push({
            code: "INVALID_OPTIONS",
            path: `options.sentences[${s}]`,
            message: `options.sentences[${s}] contains no word tokens`,
          });
          continue;
        }
        for (const tok of sentenceTokens) {
          tokens.push({
            word: tok,
            norm: normalizeWordToken(tok),
            sentenceIndex: s,
          });
        }
      }
      canonicalTokens = tokens;
      validatedSentencesCount = options.sentences.length;

      if (
        validatedExpectedWordCount !== undefined &&
        validatedExpectedWordCount !== canonicalTokens.length
      ) {
        optionErrors.push({
          code: "INVALID_OPTIONS",
          path: "options.expectedWordCount",
          message: `options.expectedWordCount (${validatedExpectedWordCount}) conflicts with options.sentences word count (${canonicalTokens.length})`,
        });
      }
      if (
        validatedExpectedSentenceCount !== undefined &&
        validatedExpectedSentenceCount !== validatedSentencesCount
      ) {
        optionErrors.push({
          code: "INVALID_OPTIONS",
          path: "options.expectedSentenceCount",
          message: `options.expectedSentenceCount (${validatedExpectedSentenceCount}) conflicts with options.sentences length (${validatedSentencesCount})`,
        });
      }
    }
  }

  if (optionErrors.length > 0) {
    return { ok: false, errors: optionErrors };
  }

  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: `word timings file must be an object, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];

  if (
    !isNonEmptyString(input.segmentId) ||
    !SEGMENT_ID_PATTERN.test(input.segmentId)
  ) {
    errors.push({
      code: "INVALID_SEGMENT_ID",
      path: "segmentId",
      message: `segmentId must match ${SEGMENT_ID_PATTERN.source}, got ${describeUnknown(input.segmentId)}`,
    });
  } else if (
    validatedExpectedSegmentId !== undefined &&
    input.segmentId !== validatedExpectedSegmentId
  ) {
    errors.push({
      code: "SEGMENT_ID_MISMATCH",
      path: "segmentId",
      message: `expected segmentId ${JSON.stringify(validatedExpectedSegmentId)}, got ${JSON.stringify(input.segmentId)}`,
    });
  }

  if (input.alignedOnFormat !== "m4a") {
    errors.push({
      code: "INVALID_ALIGNED_FORMAT",
      path: "alignedOnFormat",
      message: `alignedOnFormat must be "m4a" (align after AAC transcode to avoid encoder delay drift), got ${describeUnknown(input.alignedOnFormat)}`,
    });
  }

  if (input.aligner !== undefined && !isNonEmptyString(input.aligner)) {
    errors.push({
      code: "INVALID_OPTIONAL_FIELD",
      path: "aligner",
      message: `aligner must be a non-empty string when provided, got ${describeUnknown(input.aligner)}`,
    });
  }

  if (input.generatedAt !== undefined && !isNonEmptyString(input.generatedAt)) {
    errors.push({
      code: "INVALID_OPTIONAL_FIELD",
      path: "generatedAt",
      message: `generatedAt must be a non-empty string when provided, got ${describeUnknown(input.generatedAt)}`,
    });
  }

  const validDuration =
    isFiniteNumber(input.audioDurationMs) && input.audioDurationMs > 0;
  if (!validDuration) {
    errors.push({
      code: "INVALID_AUDIO_DURATION",
      path: "audioDurationMs",
      message: `audioDurationMs must be a positive finite number, got ${describeUnknown(input.audioDurationMs)}`,
    });
  }
  const audioDurationMs = validDuration ? (input.audioDurationMs as number) : 0;

  if (!Array.isArray(input.words) || input.words.length === 0) {
    errors.push({
      code: "INVALID_WORDS_ARRAY",
      path: "words",
      message: "words must be a non-empty array",
    });
    return { ok: false, errors };
  }

  const expectedWordCount =
    canonicalTokens !== undefined
      ? canonicalTokens.length
      : validatedExpectedWordCount;

  if (
    expectedWordCount !== undefined &&
    input.words.length !== expectedWordCount
  ) {
    errors.push({
      code: "WORD_COUNT_MISMATCH",
      path: "words",
      message: `expected ${expectedWordCount} aligned words, got ${input.words.length}`,
    });
  }

  const expectedSentenceCount =
    validatedSentencesCount ?? validatedExpectedSentenceCount;
  const coveredSentences = new Set<number>();

  let prevStartMs: number | null = null;
  let prevEndMs: number | null = null;
  let prevSentenceIndex: number | null = null;

  for (let i = 0; i < input.words.length; i += 1) {
    const raw = input.words[i];
    const basePath = `words[${i}]`;
    if (!isRecord(raw)) {
      errors.push({
        code: "INVALID_WORDS_ARRAY",
        path: basePath,
        message: `word timing entry must be an object, got ${describeUnknown(raw)}`,
      });
      continue;
    }

    if (raw.index !== i) {
      errors.push({
        code: "INVALID_WORD_INDEX",
        path: `${basePath}.index`,
        message: `expected contiguous index ${i}, got ${describeUnknown(raw.index)}`,
      });
    }

    if (!isNonEmptyString(raw.word)) {
      errors.push({
        code: "INVALID_WORD_TEXT",
        path: `${basePath}.word`,
        message: "word must be a non-empty string",
      });
    } else if (canonicalTokens !== undefined && i < canonicalTokens.length) {
      const expectedTok = canonicalTokens[i]!;
      const actualSubtokens = tokenizeWords(raw.word);
      if (
        actualSubtokens.length !== 1 ||
        normalizeWordToken(actualSubtokens[0]!) !== expectedTok.norm
      ) {
        errors.push({
          code: "WORD_TEXT_MISMATCH",
          path: `${basePath}.word`,
          message: `expected canonical word ${JSON.stringify(expectedTok.word)}, got ${JSON.stringify(raw.word)}`,
        });
      }
    }

    const startValid = isFiniteNumber(raw.startMs) && raw.startMs >= 0;
    const endValid = isFiniteNumber(raw.endMs) && raw.endMs >= 0;

    if (!startValid) {
      errors.push({
        code: "INVALID_TIMESTAMP",
        path: `${basePath}.startMs`,
        message: `startMs must be a non-negative finite number, got ${describeUnknown(raw.startMs)}`,
      });
    }
    if (!endValid) {
      errors.push({
        code: "INVALID_TIMESTAMP",
        path: `${basePath}.endMs`,
        message: `endMs must be a non-negative finite number, got ${describeUnknown(raw.endMs)}`,
      });
    }

    if (startValid && endValid) {
      const startMs = raw.startMs as number;
      const endMs = raw.endMs as number;

      if (startMs > endMs) {
        errors.push({
          code: "INVERTED_WORD_RANGE",
          path: basePath,
          message: `startMs (${startMs}) must be <= endMs (${endMs})`,
        });
      }

      if (validDuration && (startMs > audioDurationMs || endMs > audioDurationMs)) {
        errors.push({
          code: "TIMESTAMP_EXCEEDS_DURATION",
          path: basePath,
          message: `timing [${startMs}, ${endMs}] exceeds audioDurationMs (${audioDurationMs})`,
        });
      }

      if (prevStartMs !== null && prevEndMs !== null) {
        if (startMs < prevStartMs || startMs < prevEndMs) {
          errors.push({
            code: "NON_MONOTONIC_TIMING",
            path: `${basePath}.startMs`,
            message: `word ${i} startMs (${startMs}) goes backward before previous word [${prevStartMs}, ${prevEndMs}]`,
          });
        }
      }

      prevStartMs = startMs;
      prevEndMs = endMs;
    }

    if (!isNonNegativeSafeInt(raw.sentenceIndex)) {
      errors.push({
        code: "INVALID_SENTENCE_INDEX",
        path: `${basePath}.sentenceIndex`,
        message: `sentenceIndex must be a non-negative integer, got ${describeUnknown(raw.sentenceIndex)}`,
      });
    } else {
      if (
        prevSentenceIndex !== null &&
        raw.sentenceIndex < prevSentenceIndex
      ) {
        errors.push({
          code: "NON_MONOTONIC_SENTENCE_INDEX",
          path: `${basePath}.sentenceIndex`,
          message: `sentenceIndex (${raw.sentenceIndex}) decreased from previous (${prevSentenceIndex})`,
        });
      }
      if (
        expectedSentenceCount !== undefined &&
        raw.sentenceIndex >= expectedSentenceCount
      ) {
        errors.push({
          code: "SENTENCE_INDEX_OUT_OF_RANGE",
          path: `${basePath}.sentenceIndex`,
          message: `sentenceIndex (${raw.sentenceIndex}) out of range [0, ${expectedSentenceCount - 1}]`,
        });
      }
      if (
        canonicalTokens !== undefined &&
        i < canonicalTokens.length &&
        raw.sentenceIndex !== canonicalTokens[i]!.sentenceIndex
      ) {
        errors.push({
          code: "SENTENCE_INDEX_MISMATCH",
          path: `${basePath}.sentenceIndex`,
          message: `expected sentenceIndex ${canonicalTokens[i]!.sentenceIndex} for word ${JSON.stringify(canonicalTokens[i]!.word)}, got ${raw.sentenceIndex}`,
        });
      }
      coveredSentences.add(raw.sentenceIndex);
      prevSentenceIndex = raw.sentenceIndex;
    }
  }

  if (expectedSentenceCount !== undefined) {
    if (expectedSentenceCount > input.words.length) {
      errors.push({
        code: "UNCOVERED_SENTENCE_INDEX",
        path: "words",
        message: `expected ${expectedSentenceCount} sentences, but only ${input.words.length} words were provided`,
      });
    } else {
      for (let s = 0; s < expectedSentenceCount; s += 1) {
        if (!coveredSentences.has(s)) {
          errors.push({
            code: "UNCOVERED_SENTENCE_INDEX",
            path: "words",
            message: `sentenceIndex ${s} has no aligned words`,
          });
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as unknown as EnWordTimingsFile };
}

export function validateWaveformBars(
  input: unknown,
): EnValidationResult<EnWaveformBars> {
  if (!Array.isArray(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_WAVEFORM_BARS",
          path: "$",
          message: `waveform bars must be an array, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];
  if (input.length < MIN_WAVEFORM_BARS || input.length > MAX_WAVEFORM_BARS) {
    errors.push({
      code: "INVALID_WAVEFORM_BAR_COUNT",
      path: "$",
      message: `waveform bar count must be between ${MIN_WAVEFORM_BARS} and ${MAX_WAVEFORM_BARS}, got ${input.length}`,
    });
  }

  for (let i = 0; i < input.length; i += 1) {
    const val = input[i];
    if (!isFiniteNumber(val) || val < 0 || val > 1) {
      errors.push({
        code: "INVALID_WAVEFORM_VALUE",
        path: `[${i}]`,
        message: `waveform amplitude must be a finite number in [0, 1], got ${describeUnknown(val)}`,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as EnWaveformBars };
}

export function validateWaveformFile(
  input: unknown,
  expectedSegmentId?: string,
): EnValidationResult<EnWaveformFile> {
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: `waveform file must be an object, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];
  if (
    !isNonEmptyString(input.segmentId) ||
    !SEGMENT_ID_PATTERN.test(input.segmentId)
  ) {
    errors.push({
      code: "INVALID_SEGMENT_ID",
      path: "segmentId",
      message: `segmentId must match ${SEGMENT_ID_PATTERN.source}, got ${describeUnknown(input.segmentId)}`,
    });
  } else if (
    expectedSegmentId !== undefined &&
    input.segmentId !== expectedSegmentId
  ) {
    errors.push({
      code: "SEGMENT_ID_MISMATCH",
      path: "segmentId",
      message: `expected segmentId ${JSON.stringify(expectedSegmentId)}, got ${JSON.stringify(input.segmentId)}`,
    });
  }

  const barsResult = validateWaveformBars(input.bars);
  if (!barsResult.ok) {
    for (const err of barsResult.errors) {
      errors.push({
        code: err.code,
        path: err.path === "$" ? "bars" : `bars${err.path}`,
        message: err.message,
      });
    }
  } else if (input.barCount !== barsResult.value.length) {
    errors.push({
      code: "INVALID_WAVEFORM_BAR_COUNT",
      path: "barCount",
      message: `barCount (${describeUnknown(input.barCount)}) does not match bars.length (${barsResult.value.length})`,
    });
  }

  if (
    input.audioDurationMs !== undefined &&
    (!isFiniteNumber(input.audioDurationMs) || input.audioDurationMs <= 0)
  ) {
    errors.push({
      code: "INVALID_AUDIO_DURATION",
      path: "audioDurationMs",
      message: `audioDurationMs must be positive when provided, got ${describeUnknown(input.audioDurationMs)}`,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as unknown as EnWaveformFile };
}

export function validateSegmentMeta(
  input: unknown,
): EnValidationResult<EnSegmentMeta> {
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: `segment metadata must be an object, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];

  if (!isNonEmptyString(input.id) || !SEGMENT_ID_PATTERN.test(input.id)) {
    errors.push({
      code: "INVALID_SEGMENT_ID",
      path: "id",
      message: `id must match ${SEGMENT_ID_PATTERN.source}, got ${describeUnknown(input.id)}`,
    });
  }
  if (!isPositiveSafeInt(input.order)) {
    errors.push({
      code: "INVALID_SEGMENT_ORDER",
      path: "order",
      message: `order must be a positive integer, got ${describeUnknown(input.order)}`,
    });
  }
  if (typeof input.tier !== "number" || !VALID_TIERS.has(input.tier)) {
    errors.push({
      code: "INVALID_SEGMENT_TIER",
      path: "tier",
      message: `tier must be 1, 2, or 3, got ${describeUnknown(input.tier)}`,
    });
  }
  if (!isNonEmptyString(input.title)) {
    errors.push({
      code: "INVALID_TITLE",
      path: "title",
      message: "title must be a non-empty string",
    });
  }
  if (!isNonEmptyString(input.topic)) {
    errors.push({
      code: "INVALID_TOPIC",
      path: "topic",
      message: "topic must be a non-empty string",
    });
  }
  if (!isFiniteNumber(input.durationSec) || input.durationSec <= 0) {
    errors.push({
      code: "INVALID_DURATION",
      path: "durationSec",
      message: `durationSec must be a positive finite number, got ${describeUnknown(input.durationSec)}`,
    });
  }
  if (
    !isPositiveSafeInt(input.sentenceCount) ||
    input.sentenceCount < MIN_SEGMENT_SENTENCES ||
    input.sentenceCount > MAX_SEGMENT_SENTENCES
  ) {
    errors.push({
      code: "INVALID_SENTENCE_COUNT",
      path: "sentenceCount",
      message: `sentenceCount must be between ${MIN_SEGMENT_SENTENCES} and ${MAX_SEGMENT_SENTENCES}, got ${describeUnknown(input.sentenceCount)}`,
    });
  }
  if (
    !isPositiveSafeInt(input.wordCount) ||
    input.wordCount < MIN_SEGMENT_WORDS ||
    input.wordCount > MAX_SEGMENT_WORDS
  ) {
    errors.push({
      code: "INVALID_WORD_COUNT",
      path: "wordCount",
      message: `wordCount must be between ${MIN_SEGMENT_WORDS} and ${MAX_SEGMENT_WORDS}, got ${describeUnknown(input.wordCount)}`,
    });
  }
  if (
    !isValidRelativeAssetPath(input.audioPath) ||
    !input.audioPath.endsWith(".m4a")
  ) {
    errors.push({
      code: "INVALID_ASSET_PATH",
      path: "audioPath",
      message: `audioPath must be a safe relative .m4a path, got ${describeUnknown(input.audioPath)}`,
    });
  }
  if (
    input.slowAudioPath !== undefined &&
    (!isValidRelativeAssetPath(input.slowAudioPath) ||
      !input.slowAudioPath.endsWith(".m4a"))
  ) {
    errors.push({
      code: "INVALID_ASSET_PATH",
      path: "slowAudioPath",
      message: `slowAudioPath must be a safe relative .m4a path when provided, got ${describeUnknown(input.slowAudioPath)}`,
    });
  }
  for (const optionalKey of [
    "timingsPath",
    "breakdownPath",
    "waveformPath",
  ] as const) {
    const val = input[optionalKey];
    if (
      val !== undefined &&
      (!isValidRelativeAssetPath(val) || !val.endsWith(".json"))
    ) {
      errors.push({
        code: "INVALID_ASSET_PATH",
        path: optionalKey,
        message: `${optionalKey} must be a safe relative .json path when provided, got ${describeUnknown(val)}`,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as unknown as EnSegmentMeta };
}

export function validateSeedPackManifest(
  input: unknown,
): EnValidationResult<EnSeedPackManifest> {
  if (!isRecord(input)) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: `manifest must be an object, got ${describeUnknown(input)}`,
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];

  if (!isNonEmptyString(input.version)) {
    errors.push({
      code: "INVALID_MANIFEST_VERSION",
      path: "version",
      message: "manifest version must be a non-empty string",
    });
  }
  if (!isNonEmptyString(input.generatedAt)) {
    errors.push({
      code: "INVALID_GENERATED_AT",
      path: "generatedAt",
      message: "manifest generatedAt must be a non-empty string",
    });
  }
  if (
    input.hashAlgorithm !== undefined &&
    input.hashAlgorithm !== "hmac-sha256"
  ) {
    errors.push({
      code: "INVALID_OPTIONAL_FIELD",
      path: "hashAlgorithm",
      message: `manifest hashAlgorithm must be "hmac-sha256" when provided, got ${describeUnknown(input.hashAlgorithm)}`,
    });
  }
  if (!Array.isArray(input.segments) || input.segments.length === 0) {
    errors.push({
      code: "INVALID_OBJECT",
      path: "segments",
      message: "manifest segments must be a non-empty array",
    });
    return { ok: false, errors };
  }
  if (input.totalSegments !== input.segments.length) {
    errors.push({
      code: "MANIFEST_TOTAL_MISMATCH",
      path: "totalSegments",
      message: `totalSegments (${describeUnknown(input.totalSegments)}) does not match segments.length (${input.segments.length})`,
    });
  }

  const seenIds = new Set<string>();
  const seenOrders = new Set<number>();
  const seenAudioPaths = new Set<string>();

  for (let i = 0; i < input.segments.length; i += 1) {
    const raw = input.segments[i];
    const metaResult = validateSegmentMeta(raw);
    if (!metaResult.ok) {
      for (const err of metaResult.errors) {
        errors.push({
          code: err.code,
          path: `segments[${i}].${err.path}`,
          message: err.message,
        });
      }
      continue;
    }

    const seg = metaResult.value;
    if (seenIds.has(seg.id)) {
      errors.push({
        code: "DUPLICATE_SEGMENT_ID",
        path: `segments[${i}].id`,
        message: `duplicate segment id ${JSON.stringify(seg.id)}`,
      });
    } else {
      seenIds.add(seg.id);
    }
    if (seenOrders.has(seg.order)) {
      errors.push({
        code: "DUPLICATE_SEGMENT_ORDER",
        path: `segments[${i}].order`,
        message: `duplicate segment order ${seg.order}`,
      });
    } else {
      seenOrders.add(seg.order);
    }
    if (seenAudioPaths.has(seg.audioPath)) {
      errors.push({
        code: "DUPLICATE_ASSET_PATH",
        path: `segments[${i}].audioPath`,
        message: `duplicate audioPath ${JSON.stringify(seg.audioPath)}`,
      });
    } else {
      seenAudioPaths.add(seg.audioPath);
    }
  }

  for (let expectedOrder = 1; expectedOrder <= input.segments.length; expectedOrder += 1) {
    if (!seenOrders.has(expectedOrder)) {
      errors.push({
        code: "NON_CONTIGUOUS_SEGMENT_ORDER",
        path: "segments",
        message: `missing contiguous segment order ${expectedOrder}`,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as unknown as EnSeedPackManifest };
}

export function validateSeedScriptsCollection(
  input: unknown,
): EnValidationResult<readonly EnSeedSegment[]> {
  if (!Array.isArray(input) || input.length === 0) {
    return {
      ok: false,
      errors: [
        {
          code: "INVALID_OBJECT",
          path: "$",
          message: "seed scripts collection must be a non-empty array",
        },
      ],
    };
  }

  const errors: EnValidationError[] = [];
  const seenIds = new Set<string>();
  const seenOrders = new Set<number>();

  for (let i = 0; i < input.length; i += 1) {
    const segResult = validateSeedSegment(input[i]);
    if (!segResult.ok) {
      for (const err of segResult.errors) {
        errors.push({
          code: err.code,
          path: `segments[${i}].${err.path}`,
          message: err.message,
        });
      }
      continue;
    }

    const seg = segResult.value;
    if (seenIds.has(seg.id)) {
      errors.push({
        code: "DUPLICATE_SEGMENT_ID",
        path: `segments[${i}].id`,
        message: `duplicate segment id ${JSON.stringify(seg.id)}`,
      });
    } else {
      seenIds.add(seg.id);
    }

    if (seenOrders.has(seg.order)) {
      errors.push({
        code: "DUPLICATE_SEGMENT_ORDER",
        path: `segments[${i}].order`,
        message: `duplicate segment order ${seg.order}`,
      });
    } else {
      seenOrders.add(seg.order);
    }
  }

  for (let expectedOrder = 1; expectedOrder <= input.length; expectedOrder += 1) {
    if (!seenOrders.has(expectedOrder)) {
      errors.push({
        code: "NON_CONTIGUOUS_SEGMENT_ORDER",
        path: "$",
        message: `missing contiguous segment order ${expectedOrder}`,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: input as readonly EnSeedSegment[] };
}

export function toBreakdownFile(segment: EnSeedSegment): EnBreakdownFile {
  return {
    segmentId: segment.id,
    sentences: segment.sentences,
    vocabNotes: segment.vocabNotes,
    linkingCues: segment.linkingCues,
    keywordCheck: segment.keywordCheck,
  };
}
