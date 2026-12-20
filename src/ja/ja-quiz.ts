import { createInitialJaKanaState } from "../core/ja-leitner.ts";
import type { JaKanaState } from "../core/sync-types.ts";
import {
  JA_BEGINNER_WORDS,
  JA_KANA_GROUPS,
  JA_SEION_KANA,
  buildJaKanaGrid,
  getUnlockedWords,
  type JaBeginnerWord,
  type JaKanaEntry,
  type JaKanaGroup,
} from "./kana-manifest.ts";

export const JA_QUIZ_ROUND_SIZE = 5 as const;
export const JA_QUIZ_OPTION_COUNT = 4 as const;
export const JA_TOTAL_ROW_COUNT = JA_KANA_GROUPS.length;

export type JaKanaColumn = "a" | "i" | "u" | "e" | "o";

export const JA_KANA_COLUMNS: readonly JaKanaColumn[] = [
  "a",
  "i",
  "u",
  "e",
  "o",
] as const;

export const JA_COLUMN_LABELS: Readonly<Record<JaKanaColumn, string>> = {
  a: "a 段",
  i: "i 段",
  u: "u 段",
  e: "e 段",
  o: "o 段",
};

export type JaPreferredQuizMode = "row" | "random";
export type JaQuizMode = "row" | "col" | "random";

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

const JA_KANA_BY_GROUP_MAP: ReadonlyMap<JaKanaGroup, readonly JaKanaEntry[]> =
  (() => {
    const grouped = new Map<JaKanaGroup, JaKanaEntry[]>();
    for (const group of JA_KANA_GROUPS) {
      grouped.set(group, []);
    }
    for (const entry of JA_SEION_KANA) {
      grouped.get(entry.group)?.push(entry);
    }
    return grouped;
  })();

const JA_KANA_BY_COLUMN_MAP: ReadonlyMap<
  JaKanaColumn,
  readonly JaKanaEntry[]
> = (() => {
  const grid = buildJaKanaGrid();
  const grouped = new Map<JaKanaColumn, JaKanaEntry[]>();
  JA_KANA_COLUMNS.forEach((col, colIndex) => {
    const entries: JaKanaEntry[] = [];
    for (const row of grid) {
      const cell = row[colIndex];
      if (
        cell &&
        cell.kind === "kana" &&
        cell.entry.id !== "ja:kana:n" &&
        cell.entry.romaji !== "n"
      ) {
        entries.push(cell.entry);
      }
    }
    grouped.set(col, entries);
  });
  return grouped;
})();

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
  readonly mode: JaQuizMode;
  readonly rowGroup: JaKanaGroup | null;
  readonly column: JaKanaColumn | null;
  readonly answeredCount: number;
  readonly wrongCountInRound: number;
  readonly missedKanaCount: number;
  readonly missedEntityIds: readonly string[];
  readonly perfectRound: boolean;
  readonly rowNewlyCleared: boolean;
  readonly nextRowGroup: JaKanaGroup | null;
  readonly allRowsClearedAfter: boolean;
  readonly targets: readonly JaKanaEntry[];
  readonly newlyLitKana: readonly JaKanaEntry[];
  readonly newlyUnlockedWords: readonly JaBeginnerWord[];
  readonly totalUnlockedWords: readonly JaBeginnerWord[];
  readonly litCountAfter: number;
}

export interface JaQuizSessionState {
  readonly roundId: number;
  readonly mode: JaQuizMode;
  readonly rowGroup: JaKanaGroup | null;
  readonly column: JaKanaColumn | null;
  readonly phase: "question" | "complete";
  readonly targets: readonly JaKanaEntry[];
  readonly focusGroupLabel: string;
  readonly questions: readonly JaQuizQuestion[];
  readonly currentIndex: number;
  readonly currentAnswer: JaQuizAnswerRecord | null;
  readonly retriedEntityIds: readonly string[];
  readonly answeredCount: number;
  readonly wrongCountInRound: number;
  readonly litIdsBefore: readonly string[];
  readonly unlockedWordIdsBefore: readonly string[];
  readonly summary: JaQuizRoundSummary | null;
}

export interface CreateQuizRoundOptions {
  readonly roundId?: number;
  readonly mode?: JaQuizMode;
  readonly rowGroup?: JaKanaGroup | null;
  readonly column?: JaKanaColumn | null;
  readonly clearedRows?:
    | ReadonlySet<JaKanaGroup>
    | readonly JaKanaGroup[];
  readonly count?: number;
  readonly rng?: () => number;
  readonly targets?: readonly JaKanaEntry[];
}

export interface BuildColumnQuizRoundOptions {
  readonly roundId?: number;
  readonly rng?: () => number;
  readonly targets?: readonly JaKanaEntry[];
}

export interface AdvanceQuizSessionOptions {
  readonly clearedRowsBefore?:
    | ReadonlySet<JaKanaGroup>
    | readonly JaKanaGroup[];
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

function clampUnitRandom(raw: number): number {
  return Number.isFinite(raw) ? Math.min(0.999999999, Math.max(0, raw)) : 0;
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(clampUnitRandom(rng()) * (i + 1));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

/**
 * Type guard verifying a string is one of the 10 canonical gojuon row groups.
 */
export function isJaKanaGroup(value: unknown): value is JaKanaGroup {
  return (
    typeof value === "string" &&
    (JA_KANA_GROUPS as readonly string[]).includes(value)
  );
}

/**
 * Type guard verifying a string is one of the 5 canonical gojuon vowel columns.
 */
export function isJaKanaColumn(value: unknown): value is JaKanaColumn {
  return (
    typeof value === "string" &&
    (JA_KANA_COLUMNS as readonly string[]).includes(value)
  );
}

/**
 * Returns the 0-based grid column index (`0..4`) for the given vowel column.
 */
export function getJaColumnIndex(col: JaKanaColumn): number {
  return JA_KANA_COLUMNS.indexOf(col);
}

/**
 * Returns all seion kana belonging to the specified vowel column (`a/i/u/e/o`),
 * extracted from `buildJaKanaGrid()`.
 * Strictly excludes the independent moraic nasal `ん` (`ja:kana:n`) from `u` column:
 * final counts are `a`: 10, `i`: 8, `u`: 9, `e`: 8, `o`: 10.
 */
export function getJaColumnKana(col: JaKanaColumn): JaKanaEntry[] {
  return [...(JA_KANA_BY_COLUMN_MAP.get(col) ?? [])];
}

/**
 * Returns all seion kana belonging to the specified row in canonical column order
 * (3 entries for `ya` and `wa`, 5 entries for all other rows).
 */
export function getKanaEntriesForGroup(group: JaKanaGroup): JaKanaEntry[] {
  return [...(JA_KANA_BY_GROUP_MAP.get(group) ?? [])];
}

/**
 * Returns true if every kana in the given row has reached `"lit"` status.
 */
export function isGroupAllLit(
  group: JaKanaGroup,
  stateById: ReadonlyMap<string, JaKanaState>,
): boolean {
  const entries = JA_KANA_BY_GROUP_MAP.get(group);
  if (!entries || entries.length === 0) {
    return false;
  }
  for (const entry of entries) {
    if (stateById.get(entry.id)?.status !== "lit") {
      return false;
    }
  }
  return true;
}

/**
 * Derives the set of rows whose constituent kana are all `"lit"` in `stateById`.
 * Intended strictly for one-time legacy/cross-device baseline hydration when no
 * persisted `ja:row_progress` record exists yet — never for active quiz clear checks.
 */
export function deriveClearedRowsFromState(
  stateById: ReadonlyMap<string, JaKanaState>,
): Set<JaKanaGroup> {
  const cleared = new Set<JaKanaGroup>();
  for (const group of JA_KANA_GROUPS) {
    if (isGroupAllLit(group, stateById)) {
      cleared.add(group);
    }
  }
  return cleared;
}

/**
 * Derives cleared rows from a list/set of lit entity IDs.
 */
export function deriveClearedRowsFromLitIds(
  litIds: Iterable<string>,
): Set<JaKanaGroup> {
  const litSet = new Set(litIds);
  const cleared = new Set<JaKanaGroup>();
  for (const group of JA_KANA_GROUPS) {
    const entries = JA_KANA_BY_GROUP_MAP.get(group) ?? [];
    if (entries.length > 0 && entries.every((entry) => litSet.has(entry.id))) {
      cleared.add(group);
    }
  }
  return cleared;
}

/**
 * Normalizes any iterable of cleared row groups into a canonical Set.
 */
export function normalizeClearedRows(
  rows?: ReadonlySet<JaKanaGroup> | readonly JaKanaGroup[] | null,
): Set<JaKanaGroup> {
  const result = new Set<JaKanaGroup>();
  if (!rows) {
    return result;
  }
  for (const group of rows) {
    if (isJaKanaGroup(group)) {
      result.add(group);
    }
  }
  return result;
}

/**
 * Returns true when all 10 gojuon rows have been cleared.
 */
export function isAllRowsCleared(
  clearedRows: ReadonlySet<JaKanaGroup>,
): boolean {
  for (const group of JA_KANA_GROUPS) {
    if (!clearedRows.has(group)) {
      return false;
    }
  }
  return true;
}

/**
 * Returns the first uncleared row in canonical gojuon order (`a` -> `wa`),
 * or `null` once all 10 rows are cleared.
 */
export function getFirstUnclearedRow(
  clearedRows: ReadonlySet<JaKanaGroup>,
): JaKanaGroup | null {
  for (const group of JA_KANA_GROUPS) {
    if (!clearedRows.has(group)) {
      return group;
    }
  }
  return null;
}

/**
 * Selects all kana in `rowGroup` (5 or 3 entries) shuffled by `rng`.
 */
export function selectRowQuizTargets(
  rowGroup: JaKanaGroup,
  rng: () => number = Math.random,
): JaKanaEntry[] {
  return shuffleWithRng(getKanaEntriesForGroup(rowGroup), rng);
}

/**
 * Randomly selects `count` unique kana across all 46 seion for unlocked random drill.
 * Lightly prioritizes lower-box and less-recently-reviewed kana while guaranteeing
 * multi-row diversity so a round never collapses into a single row.
 */
export function selectRandomQuizTargets(
  stateById: ReadonlyMap<string, JaKanaState>,
  count: number = JA_QUIZ_ROUND_SIZE,
  rng: () => number = Math.random,
): JaKanaEntry[] {
  const safeCount = Math.max(1, Math.min(count, JA_SEION_KANA.length));

  // Rank kana by recency (oldest / never reviewed first) to compute a gentle weight.
  const recencyOrder = JA_SEION_KANA.map((entry, manifestIndex) => ({
    id: entry.id,
    manifestIndex,
    lastReviewedAt: getKanaState(stateById, entry.id).last_reviewed_at ?? -1,
  })).sort((a, b) => {
    if (a.lastReviewedAt !== b.lastReviewedAt) {
      return a.lastReviewedAt - b.lastReviewedAt;
    }
    return a.manifestIndex - b.manifestIndex;
  });

  const recencyRankById = new Map<string, number>();
  recencyOrder.forEach((item, rank) => {
    recencyRankById.set(item.id, rank);
  });

  const maxRank = Math.max(1, JA_SEION_KANA.length - 1);
  const remaining = JA_SEION_KANA.map((entry) => {
    const state = getKanaState(stateById, entry.id);
    const rank = recencyRankById.get(entry.id) ?? maxRank;
    const recencyWeight = 1 + (1 - rank / maxRank) * 0.8;
    const boxWeight = 1 + Math.max(0, 4 - state.box) * 0.35;
    return {
      entry,
      baseWeight: recencyWeight * boxWeight,
    };
  });

  const minDistinctGroups = Math.min(
    safeCount,
    JA_KANA_GROUPS.length,
    safeCount >= 3 ? 3 : safeCount,
  );
  const selected: JaKanaEntry[] = [];
  const selectedGroups = new Set<JaKanaGroup>();

  while (selected.length < safeCount && remaining.length > 0) {
    const picksLeft = safeCount - selected.length;
    const groupsNeeded = minDistinctGroups - selectedGroups.size;
    const mustPickNewGroup = groupsNeeded >= picksLeft;

    let candidateIndices: number[] = [];
    if (mustPickNewGroup) {
      for (let i = 0; i < remaining.length; i += 1) {
        if (!selectedGroups.has(remaining[i].entry.group)) {
          candidateIndices.push(i);
        }
      }
    }
    if (candidateIndices.length === 0) {
      candidateIndices = remaining.map((_, idx) => idx);
    }

    let totalWeight = 0;
    const weights: number[] = [];
    for (const idx of candidateIndices) {
      const candidate = remaining[idx];
      const diversityFactor = selectedGroups.has(candidate.entry.group)
        ? 0.25
        : 1;
      const w = candidate.baseWeight * diversityFactor;
      weights.push(w);
      totalWeight += w;
    }

    let threshold = clampUnitRandom(rng()) * totalWeight;
    let chosenSlot = candidateIndices.length - 1;
    for (let i = 0; i < weights.length; i += 1) {
      threshold -= weights[i];
      if (threshold < 0) {
        chosenSlot = i;
        break;
      }
    }

    const chosenRemainingIdx = candidateIndices[chosenSlot];
    const [picked] = remaining.splice(chosenRemainingIdx, 1);
    selected.push(picked.entry);
    selectedGroups.add(picked.entry.group);
  }

  return selected;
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
 * Builds 4 unique hiragana options for a vowel-column drill:
 * prioritizes 2 same-column distractors + 1 cross-column distractor.
 */
export function buildColumnQuizOptions(
  target: JaKanaEntry,
  columnKana: readonly JaKanaEntry[],
  rng: () => number = Math.random,
): JaKanaEntry[] {
  const sameColIds = new Set(columnKana.map((entry) => entry.id));
  const sameCol = columnKana.filter((entry) => entry.id !== target.id);
  const crossCol = JA_SEION_KANA.filter(
    (entry) => entry.id !== target.id && !sameColIds.has(entry.id),
  );

  const shuffledSame = shuffleWithRng(sameCol, rng);
  const shuffledCross = shuffleWithRng(crossCol, rng);

  const distractors: JaKanaEntry[] = [];
  for (const item of shuffledSame) {
    if (distractors.length >= 2) {
      break;
    }
    distractors.push(item);
  }
  for (const item of shuffledCross) {
    if (distractors.length >= JA_QUIZ_OPTION_COUNT - 1) {
      break;
    }
    distractors.push(item);
  }
  for (const item of shuffledSame) {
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
 * Creates a full vowel-column drill round containing all 8-10 kana of `column`
 * (allowing > 5 questions per round). Strictly excludes `ん` from `u` column.
 */
export function buildJaColumnQuizRound(
  column: JaKanaColumn,
  kanaStates: ReadonlyMap<string, JaKanaState>,
  options: BuildColumnQuizRoundOptions = {},
): JaQuizSessionState {
  const roundId = options.roundId ?? 1;
  const rng = options.rng ?? Math.random;
  const columnKana = getJaColumnKana(column);
  const targets =
    options.targets && options.targets.length > 0
      ? [...options.targets]
      : shuffleWithRng(columnKana, rng);

  const questions: JaQuizQuestion[] = targets.map((target, index) => ({
    id: `r${roundId}-q${index}-${target.romaji}`,
    target,
    options: buildColumnQuizOptions(target, columnKana, rng),
    isRetry: false,
  }));

  const litIdsBefore = collectLitKanaIds(kanaStates);
  const unlockedWordIdsBefore = getUnlockedWords(litIdsBefore).map(
    (word) => word.id,
  );

  return {
    roundId,
    mode: "col",
    rowGroup: null,
    column,
    phase: "question",
    targets,
    focusGroupLabel: JA_COLUMN_LABELS[column],
    questions,
    currentIndex: 0,
    currentAnswer: null,
    retriedEntityIds: [],
    answeredCount: 0,
    wrongCountInRound: 0,
    litIdsBefore,
    unlockedWordIdsBefore,
    summary: null,
  };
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
 * Creates a fresh row-drill or unlocked random 5-sound quick drill session
 * snapshotting pre-round mastery.
 */
export function createQuizRound(
  stateById: ReadonlyMap<string, JaKanaState>,
  options: CreateQuizRoundOptions = {},
): JaQuizSessionState {
  const roundId = options.roundId ?? 1;
  const rng = options.rng ?? Math.random;
  const mode: JaQuizMode = options.mode ?? "row";

  if (mode === "col") {
    return buildJaColumnQuizRound(options.column ?? "a", stateById, {
      roundId,
      rng,
      targets: options.targets,
    });
  }

  let rowGroup: JaKanaGroup | null = null;
  let targets: JaKanaEntry[];

  if (options.targets && options.targets.length > 0) {
    targets = [...options.targets];
    rowGroup =
      mode === "row"
        ? (options.rowGroup ?? options.targets[0].group)
        : null;
  } else if (mode === "random") {
    rowGroup = null;
    targets = selectRandomQuizTargets(
      stateById,
      options.count ?? JA_QUIZ_ROUND_SIZE,
      rng,
    );
  } else {
    const clearedSet =
      options.clearedRows !== undefined
        ? normalizeClearedRows(options.clearedRows)
        : deriveClearedRowsFromState(stateById);
    rowGroup =
      options.rowGroup ?? getFirstUnclearedRow(clearedSet) ?? JA_KANA_GROUPS[0];
    targets = selectRowQuizTargets(rowGroup, rng);
  }

  const focusGroupLabel =
    mode === "random"
      ? "全表随机"
      : rowGroup !== null
        ? JA_GROUP_LABELS[rowGroup]
        : describeFocusGroup(targets);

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
    mode,
    rowGroup,
    column: null,
    phase: "question",
    targets,
    focusGroupLabel,
    questions,
    currentIndex: 0,
    currentAnswer: null,
    retriedEntityIds: [],
    answeredCount: 0,
    wrongCountInRound: 0,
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

  const retryOptions =
    session.mode === "col" && session.column !== null
      ? buildColumnQuizOptions(
          question.target,
          getJaColumnKana(session.column),
          rng,
        )
      : buildQuizOptions(question.target, rng);

  const nextQuestions: readonly JaQuizQuestion[] = requeued
    ? [
        ...session.questions,
        {
          id: `r${session.roundId}-retry-${question.target.romaji}`,
          target: question.target,
          options: retryOptions,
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
      wrongCountInRound: correct
        ? session.wrongCountInRound
        : session.wrongCountInRound + 1,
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
  options: AdvanceQuizSessionOptions = {},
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

  const clearedBefore =
    options.clearedRowsBefore !== undefined
      ? normalizeClearedRows(options.clearedRowsBefore)
      : deriveClearedRowsFromLitIds(session.litIdsBefore);

  const perfectRound = session.wrongCountInRound === 0;
  const coversFullRow =
    session.rowGroup !== null &&
    getKanaEntriesForGroup(session.rowGroup).every((entry) =>
      session.targets.some((target) => target.id === entry.id),
    );

  const clearedAfter = new Set<JaKanaGroup>(clearedBefore);
  if (
    session.mode === "row" &&
    session.rowGroup !== null &&
    perfectRound &&
    coversFullRow
  ) {
    clearedAfter.add(session.rowGroup);
  }

  const rowNewlyCleared =
    session.mode === "row" &&
    session.rowGroup !== null &&
    !clearedBefore.has(session.rowGroup) &&
    clearedAfter.has(session.rowGroup);
  const allRowsClearedAfter = isAllRowsCleared(clearedAfter);
  const nextRowGroup = allRowsClearedAfter
    ? null
    : getFirstUnclearedRow(clearedAfter);

  return {
    ...session,
    phase: "complete",
    currentAnswer: null,
    summary: {
      mode: session.mode,
      rowGroup: session.rowGroup,
      column: session.column,
      answeredCount: session.answeredCount,
      wrongCountInRound: session.wrongCountInRound,
      missedKanaCount: session.retriedEntityIds.length,
      missedEntityIds: session.retriedEntityIds,
      perfectRound,
      rowNewlyCleared,
      nextRowGroup,
      allRowsClearedAfter,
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

/**
 * Returns up to `limit` beginner words containing any of the given target kana
 * for honest contextual preview on JA-3 completion when no new word was unlocked.
 */
export function getRelatedWordsForTargets(
  targets: readonly JaKanaEntry[],
  limit: number = 3,
): JaBeginnerWord[] {
  if (targets.length === 0 || limit <= 0) {
    return [];
  }
  const targetChars = new Set(targets.map((t) => t.kana));
  const matched: JaBeginnerWord[] = [];
  for (const word of JA_BEGINNER_WORDS) {
    if (word.requiredKana.some((ch) => targetChars.has(ch))) {
      matched.push(word);
      if (matched.length >= limit) {
        break;
      }
    }
  }
  return matched;
}
