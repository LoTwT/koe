import { createInitialJaKanaState } from "../core/ja-leitner.ts";
import type { JaKanaState } from "../core/sync-types.ts";
import {
  JA_BEGINNER_WORDS,
  JA_SEION_KANA,
  getUnlockedWords,
  type JaBeginnerWord,
  type JaKanaEntry,
  type JaKanaGroup,
} from "./kana-manifest.ts";

export const JA_QUIZ_ROUND_SIZE = 5 as const;
export const JA_QUIZ_OPTION_COUNT = 4 as const;

export const JA_GROUP_LABELS: Readonly<Record<JaKanaGroup, string>> = {
  a: "あ行",
  ka: "か行",
  sa: "さ行",
  ta: "た行",
  na: "な行",
  ha: "は行",
  ma: "ま行",
  ya: "や行",
  ra: "ら行",
  wa: "わ行",
};

export interface JaQuizQuestion {
  readonly id: string;
  readonly target: JaKanaEntry;
  readonly options: readonly JaKanaEntry[];
  readonly isRetry: boolean;
}

export interface JaQuizAnswerRecord {
  readonly chosenIndex: number;
  readonly chosen: JaKanaEntry;
  readonly target: JaKanaEntry;
  readonly correct: boolean;
  readonly hintUsed: boolean;
  readonly requeued: boolean;
}

export interface JaQuizRoundSummary {
  readonly answeredCount: number;
  readonly targets: readonly JaKanaEntry[];
  readonly newlyLitKana: readonly JaKanaEntry[];
  readonly newlyUnlockedWords: readonly JaBeginnerWord[];
  readonly totalUnlockedWords: readonly JaBeginnerWord[];
  readonly litCountAfter: number;
}

export interface JaQuizSessionState {
  readonly roundId: number;
  readonly phase: "question" | "complete";
  readonly targets: readonly JaKanaEntry[];
  readonly focusGroupLabel: string;
  readonly questions: readonly JaQuizQuestion[];
  readonly currentIndex: number;
  readonly currentAnswer: JaQuizAnswerRecord | null;
  readonly retriedEntityIds: readonly string[];
  readonly answeredCount: number;
  readonly litIdsBefore: readonly string[];
  readonly unlockedWordIdsBefore: readonly string[];
  readonly summary: JaQuizRoundSummary | null;
}

export interface CreateQuizRoundOptions {
  readonly roundId?: number;
  readonly count?: number;
  readonly rng?: () => number;
  readonly targets?: readonly JaKanaEntry[];
}

export interface SubmitQuizAnswerResult {
  readonly session: JaQuizSessionState;
  readonly outcome: JaQuizAnswerRecord | null;
}

function getKanaState(
  stateById: ReadonlyMap<string, JaKanaState>,
  entityId: string,
): JaKanaState {
  return stateById.get(entityId) ?? createInitialJaKanaState();
}

function statusTier(status: JaKanaState["status"]): number {
  if (status === "learning") {
    return 0;
  }
  if (status === "new") {
    return 1;
  }
  return 2;
}

/**
 * Selects target kana for a 5-sound quick drill:
 * 1. `learning` kana first (lowest box, oldest review) so active items light up quickly.
 * 2. `new` kana next in natural gojuon order (`あ行 → か行 → ...`).
 * 3. `lit` kana last (oldest review first) so full-chart mastery keeps cycling evenly.
 */
export function selectQuizTargets(
  stateById: ReadonlyMap<string, JaKanaState>,
  count: number = JA_QUIZ_ROUND_SIZE,
): JaKanaEntry[] {
  const safeCount = Math.max(1, Math.min(count, JA_SEION_KANA.length));
  const indexed = JA_SEION_KANA.map((entry, manifestIndex) => ({
    entry,
    manifestIndex,
    state: getKanaState(stateById, entry.id),
  }));

  indexed.sort((a, b) => {
    const tierDiff = statusTier(a.state.status) - statusTier(b.state.status);
    if (tierDiff !== 0) {
      return tierDiff;
    }

    if (a.state.status === "learning") {
      if (a.state.box !== b.state.box) {
        return a.state.box - b.state.box;
      }
      const aRev = a.state.last_reviewed_at ?? -1;
      const bRev = b.state.last_reviewed_at ?? -1;
      if (aRev !== bRev) {
        return aRev - bRev;
      }
      return a.manifestIndex - b.manifestIndex;
    }

    if (a.state.status === "new") {
      return a.manifestIndex - b.manifestIndex;
    }

    // Both "lit": prioritize least recently reviewed, then lower box.
    const aRev = a.state.last_reviewed_at ?? -1;
    const bRev = b.state.last_reviewed_at ?? -1;
    if (aRev !== bRev) {
      return aRev - bRev;
    }
    if (a.state.box !== b.state.box) {
      return a.state.box - b.state.box;
    }
    return a.manifestIndex - b.manifestIndex;
  });

  return indexed.slice(0, safeCount).map((item) => item.entry);
}

/**
 * Derives a calm focus row label (e.g. `あ行`) for the selected targets.
 */
export function describeFocusGroup(targets: readonly JaKanaEntry[]): string {
  if (targets.length === 0) {
    return JA_GROUP_LABELS.a;
  }
  const counts = new Map<JaKanaGroup, number>();
  let bestGroup: JaKanaGroup = targets[0].group;
  let bestCount = 0;

  for (const target of targets) {
    const next = (counts.get(target.group) ?? 0) + 1;
    counts.set(target.group, next);
    if (next > bestCount) {
      bestGroup = target.group;
      bestCount = next;
    }
  }

  return JA_GROUP_LABELS[bestGroup];
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const raw = rng();
    const clamped = Number.isFinite(raw)
      ? Math.min(0.999999999, Math.max(0, raw))
      : 0;
    const j = Math.floor(clamped * (i + 1));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

/**
 * Builds 4 unique hiragana options containing `target`.
 * Draws from nearby rows/columns first for realistic discrimination while ensuring coverage.
 */
export function buildQuizOptions(
  target: JaKanaEntry,
  rng: () => number = Math.random,
): JaKanaEntry[] {
  const sameRowOrCol: JaKanaEntry[] = [];
  const others: JaKanaEntry[] = [];

  for (const candidate of JA_SEION_KANA) {
    if (candidate.id === target.id) {
      continue;
    }
    if (candidate.row === target.row || candidate.col === target.col) {
      sameRowOrCol.push(candidate);
    } else {
      others.push(candidate);
    }
  }

  const distractors: JaKanaEntry[] = [];
  const shuffledNear = shuffleWithRng(sameRowOrCol, rng);
  const shuffledFar = shuffleWithRng(others, rng);

  // Pick up to 2 near distractors and fill remaining from the wider pool.
  for (const item of shuffledNear) {
    if (distractors.length >= 2) {
      break;
    }
    distractors.push(item);
  }
  for (const item of shuffledFar) {
    if (distractors.length >= JA_QUIZ_OPTION_COUNT - 1) {
      break;
    }
    distractors.push(item);
  }
  for (const item of shuffledNear) {
    if (distractors.length >= JA_QUIZ_OPTION_COUNT - 1) {
      break;
    }
    if (!distractors.some((d) => d.id === item.id)) {
      distractors.push(item);
    }
  }

  return shuffleWithRng([target, ...distractors], rng);
}

/**
 * Collects currently lit kana IDs from a state map.
 */
export function collectLitKanaIds(
  stateById: ReadonlyMap<string, JaKanaState>,
): string[] {
  const litIds: string[] = [];
  for (const entry of JA_SEION_KANA) {
    if (stateById.get(entry.id)?.status === "lit") {
      litIds.push(entry.id);
    }
  }
  return litIds;
}

/**
 * Creates a fresh 5-sound quick drill session snapshotting pre-round mastery.
 */
export function createQuizRound(
  stateById: ReadonlyMap<string, JaKanaState>,
  options: CreateQuizRoundOptions = {},
): JaQuizSessionState {
  const roundId = options.roundId ?? 1;
  const rng = options.rng ?? Math.random;
  const targets =
    options.targets && options.targets.length > 0
      ? [...options.targets]
      : selectQuizTargets(stateById, options.count ?? JA_QUIZ_ROUND_SIZE);

  const questions: JaQuizQuestion[] = targets.map((target, index) => ({
    id: `r${roundId}-q${index}-${target.romaji}`,
    target,
    options: buildQuizOptions(target, rng),
    isRetry: false,
  }));

  const litIdsBefore = collectLitKanaIds(stateById);
  const unlockedWordIdsBefore = getUnlockedWords(litIdsBefore).map(
    (word) => word.id,
  );

  return {
    roundId,
    phase: "question",
    targets,
    focusGroupLabel: describeFocusGroup(targets),
    questions,
    currentIndex: 0,
    currentAnswer: null,
    retriedEntityIds: [],
    answeredCount: 0,
    litIdsBefore,
    unlockedWordIdsBefore,
    summary: null,
  };
}

/**
 * Evaluates a user's choice for the current question.
 *
 * Q5 Scheme A invariant: wrong answers are never punished with score deductions;
 * instead, the missed kana is gently appended once to the end of the current round
 * (at most 1 retry per kana to prevent infinite loops).
 */
export function submitQuizAnswer(
  session: JaQuizSessionState,
  optionIndex: number,
  hintUsed: boolean,
  rng: () => number = Math.random,
): SubmitQuizAnswerResult {
  if (session.phase !== "question" || session.currentAnswer !== null) {
    return { session, outcome: null };
  }

  const question = session.questions[session.currentIndex];
  if (
    !question ||
    !Number.isInteger(optionIndex) ||
    optionIndex < 0 ||
    optionIndex >= question.options.length
  ) {
    return { session, outcome: null };
  }

  const chosen = question.options[optionIndex];
  const correct = chosen.id === question.target.id;
  const alreadyRetried = session.retriedEntityIds.includes(question.target.id);
  const requeued = !correct && !question.isRetry && !alreadyRetried;

  const nextQuestions: readonly JaQuizQuestion[] = requeued
    ? [
        ...session.questions,
        {
          id: `r${session.roundId}-retry-${question.target.romaji}`,
          target: question.target,
          options: buildQuizOptions(question.target, rng),
          isRetry: true,
        },
      ]
    : session.questions;

  const nextRetried = requeued
    ? [...session.retriedEntityIds, question.target.id]
    : session.retriedEntityIds;

  const outcome: JaQuizAnswerRecord = {
    chosenIndex: optionIndex,
    chosen,
    target: question.target,
    correct,
    hintUsed,
    requeued,
  };

  return {
    session: {
      ...session,
      questions: nextQuestions,
      currentAnswer: outcome,
      retriedEntityIds: nextRetried,
      answeredCount: session.answeredCount + 1,
    },
    outcome,
  };
}

/**
 * Advances to the next question or transitions to JA-3 positive round completion.
 */
export function advanceQuizSession(
  session: JaQuizSessionState,
  currentStateById: ReadonlyMap<string, JaKanaState>,
): JaQuizSessionState {
  if (session.phase !== "question" || session.currentAnswer === null) {
    return session;
  }

  if (session.currentIndex + 1 < session.questions.length) {
    return {
      ...session,
      currentIndex: session.currentIndex + 1,
      currentAnswer: null,
    };
  }

  const litBeforeSet = new Set(session.litIdsBefore);
  const unlockedBeforeSet = new Set(session.unlockedWordIdsBefore);

  const litIdsAfter = collectLitKanaIds(currentStateById);
  const litAfterSet = new Set(litIdsAfter);

  const newlyLitKana = session.targets.filter(
    (entry) => !litBeforeSet.has(entry.id) && litAfterSet.has(entry.id),
  );

  const totalUnlockedWords = getUnlockedWords(litIdsAfter);
  const newlyUnlockedWords = totalUnlockedWords.filter(
    (word) => !unlockedBeforeSet.has(word.id),
  );

  return {
    ...session,
    phase: "complete",
    currentAnswer: null,
    summary: {
      answeredCount: session.answeredCount,
      targets: session.targets,
      newlyLitKana,
      newlyUnlockedWords,
      totalUnlockedWords,
      litCountAfter: litIdsAfter.length,
    },
  };
}

/**
 * Returns up to `limit` beginner words containing the given hiragana character
 * for calm contextual reinforcement on the feedback card.
 */
export function getRelatedWordsForKana(
  kanaChar: string,
  limit: number = 2,
): JaBeginnerWord[] {
  const matched: JaBeginnerWord[] = [];
  for (const word of JA_BEGINNER_WORDS) {
    if (word.requiredKana.includes(kanaChar)) {
      matched.push(word);
      if (matched.length >= limit) {
        break;
      }
    }
  }
  return matched;
}
