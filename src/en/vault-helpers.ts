import type {
  EnFsrsCardState,
  EnReviewRating,
  EnVocabState,
} from "../core/sync-types.ts";
import type { EnResolvedSegment } from "./seed-loader.ts";
import {
  normalizeWordToken,
  toBreakdownFile,
  tokenizeWords,
  type EnBreakdownFile,
  type EnWordTimingsFile,
} from "./seed-schema.ts";
import { buildWordTimeline } from "./word-sync.ts";

export type EnVaultFilter = "active" | "archived";

export interface EnVaultEntry {
  readonly entityId: string;
  readonly state: EnVocabState;
  readonly segmentTitle: string | null;
  readonly hasAudio: boolean;
}

export interface EnVaultSentenceSpan {
  readonly sentenceIndex: number;
  readonly text: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly source: "aligned" | "estimated";
}

export interface LocateVocabSentenceSpanInput {
  readonly vocab: EnVocabState;
  readonly segment: EnResolvedSegment;
  readonly breakdown?: EnBreakdownFile | null;
  readonly timings?: EnWordTimingsFile | null;
}

const RATING_LABELS: Readonly<Record<EnReviewRating, string>> = {
  again: "再听一遍",
  hard: "有点印象",
  good: "想起来了",
  easy: "很熟了",
};

export function formatVaultRatingLabel(rating: EnReviewRating): string {
  return RATING_LABELS[rating];
}

/**
 * Formats a gentle, zero-anxiety next-review suggestion from a `ts-fsrs` card.
 * Uses `scheduled_days` when >= 1 day, otherwise derives a calm minute/hour
 * hint from `due` relative to `referenceMs`. Never emits overdue warnings.
 */
export function formatGentleNextReviewHint(
  card: EnFsrsCardState,
  referenceMs: number,
): string {
  if (Number.isFinite(card.scheduled_days) && card.scheduled_days >= 1) {
    return `建议 ${Math.round(card.scheduled_days)} 天后再听`;
  }
  const dueMs = Date.parse(card.due);
  if (Number.isFinite(dueMs) && Number.isFinite(referenceMs)) {
    const diffMs = dueMs - referenceMs;
    if (diffMs >= 3_600_000) {
      const hours = Math.max(1, Math.round(diffMs / 3_600_000));
      return `建议 ${hours} 小时后再听`;
    }
    if (diffMs > 0) {
      const mins = Math.max(1, Math.round(diffMs / 60_000));
      return `建议 ${mins} 分钟后再听`;
    }
  }
  return "建议稍后再听";
}

export function countArchivedVocab(
  vocabStates: Readonly<Record<string, EnVocabState>>,
): number {
  let count = 0;
  for (const state of Object.values(vocabStates)) {
    if (state.archived) {
      count += 1;
    }
  }
  return count;
}

export function selectEnVaultEntries(
  vocabStates: Readonly<Record<string, EnVocabState>>,
  segments: readonly EnResolvedSegment[],
  filter: EnVaultFilter,
): EnVaultEntry[] {
  const segmentById = new Map<string, EnResolvedSegment>();
  for (const seg of segments) {
    segmentById.set(seg.id, seg);
  }

  const entries: EnVaultEntry[] = [];
  for (const [entityId, state] of Object.entries(vocabStates)) {
    const matchesFilter = filter === "active" ? !state.archived : state.archived;
    if (!matchesFilter) {
      continue;
    }
    const seg =
      state.clip_id !== null ? (segmentById.get(state.clip_id) ?? null) : null;
    entries.push({
      entityId,
      state,
      segmentTitle: seg?.title ?? null,
      hasAudio: seg !== null && seg.audioUrl !== null,
    });
  }

  entries.sort((a, b) => {
    if (a.state.collected_at !== b.state.collected_at) {
      return b.state.collected_at - a.state.collected_at;
    }
    if (a.entityId < b.entityId) {
      return -1;
    }
    if (a.entityId > b.entityId) {
      return 1;
    }
    return 0;
  });

  return entries;
}

function normalizeMatchText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ");
}

function sentenceContainsWordTokens(
  sentenceText: string,
  targetPhrase: string,
): boolean {
  const sentTokens = tokenizeWords(sentenceText)
    .map((t) => normalizeWordToken(t))
    .filter((t) => t.length > 0);
  const targetTokens = tokenizeWords(targetPhrase)
    .map((t) => normalizeWordToken(t))
    .filter((t) => t.length > 0);
  if (sentTokens.length === 0 || targetTokens.length === 0) {
    return false;
  }
  for (let i = 0; i <= sentTokens.length - targetTokens.length; i += 1) {
    let ok = true;
    for (let j = 0; j < targetTokens.length; j += 1) {
      if (sentTokens[i + j] !== targetTokens[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the playback time span `(startSec, endSec)` of the original sentence
 * containing a collected vocabulary entry, using aligned `word_timings` when
 * available and falling back to the deterministic estimated timing grid.
 */
export function locateVocabSentenceSpan(
  input: LocateVocabSentenceSpanInput,
): EnVaultSentenceSpan {
  const { vocab, segment, timings } = input;
  const breakdown =
    input.breakdown ?? (segment.script ? toBreakdownFile(segment.script) : null);
  const sentences = breakdown?.sentences ?? [];

  const timeline = buildWordTimeline({
    segmentId: segment.id,
    sentences,
    durationSec: segment.durationSec,
    timings: timings ?? null,
  });

  if (timeline.sentences.length === 0) {
    return {
      sentenceIndex: 0,
      text: vocab.context ?? "",
      startSec: 0,
      endSec: Math.max(0, segment.durationSec),
      source: timeline.source,
    };
  }

  const normalizedContext =
    vocab.context !== null && vocab.context.trim().length > 0
      ? normalizeMatchText(vocab.context)
      : null;

  if (normalizedContext !== null) {
    const exactMatch = timeline.sentences.find(
      (s) => normalizeMatchText(s.text) === normalizedContext,
    );
    if (exactMatch) {
      return {
        sentenceIndex: exactMatch.sentenceIndex,
        text: exactMatch.text,
        startSec: exactMatch.startSec,
        endSec: exactMatch.endSec,
        source: timeline.source,
      };
    }

    const partialMatch = timeline.sentences.find((s) => {
      const normSent = normalizeMatchText(s.text);
      return (
        normSent.includes(normalizedContext) ||
        normalizedContext.includes(normSent)
      );
    });
    if (partialMatch) {
      return {
        sentenceIndex: partialMatch.sentenceIndex,
        text: partialMatch.text,
        startSec: partialMatch.startSec,
        endSec: partialMatch.endSec,
        source: timeline.source,
      };
    }
  }

  const wordMatch = timeline.sentences.find(
    (s) =>
      sentenceContainsWordTokens(s.text, vocab.word) ||
      (vocab.lemma !== null &&
        sentenceContainsWordTokens(s.text, vocab.lemma.replace(/-/g, " "))),
  );
  if (wordMatch) {
    return {
      sentenceIndex: wordMatch.sentenceIndex,
      text: wordMatch.text,
      startSec: wordMatch.startSec,
      endSec: wordMatch.endSec,
      source: timeline.source,
    };
  }

  const first = timeline.sentences[0]!;
  return {
    sentenceIndex: first.sentenceIndex,
    text: first.text,
    startSec: first.startSec,
    endSec: first.endSec,
    source: timeline.source,
  };
}
