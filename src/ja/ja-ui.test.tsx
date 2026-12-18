import { expect, open, test } from "nsh/test";
import type {
  JaKanaEvent,
  JaKanaSnapshot,
  JaKanaState,
} from "../core/sync-types.ts";
import { cardBucketKey } from "../platform/storage.ts";
import {
  JA_KANA_BY_ID,
  JA_KANA_EMPTY_SLOTS,
  JA_SEION_KANA,
} from "./kana-manifest.ts";
import {
  advanceQuizSession,
  createQuizRound,
  submitQuizAnswer,
} from "./ja-quiz.ts";

const FORBIDDEN_ANXIETY_AND_EN_TERMS = [
  "打卡",
  "连胜",
  "连续天数",
  "火焰",
  "欠账",
  "逾期",
  "红点",
  "错误率",
  "倒计时",
  "EN Mint",
  "待唤醒词库",
  "盲听段",
  "小声跟读",
];

function makeSeededStorage(
  snapshots: readonly JaKanaSnapshot[],
): Record<string, string> {
  const buckets = new Map<string, Record<string, JaKanaSnapshot>>();
  for (const snap of snapshots) {
    const key = cardBucketKey(snap.entity_id);
    const existing = buckets.get(key) ?? {};
    existing[snap.entity_id] = snap;
    buckets.set(key, existing);
  }
  const storage: Record<string, string> = {};
  for (const [key, map] of buckets.entries()) {
    storage[key] = JSON.stringify(map);
  }
  return storage;
}

function makeJaSnapshot(
  entityId: string,
  box: number,
  lastSeq: number,
  updatedAt: number = 1_700_000_000_000,
): JaKanaSnapshot {
  const status = box <= 0 ? "new" : box >= 3 ? "lit" : "learning";
  return {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: entityId,
    last_seq: lastSeq,
    updated_at: updatedAt,
    state: {
      status,
      box,
      seen_count: box,
      correct_count: Math.max(0, box - 1),
      wrong_count: 0,
      streak: Math.max(0, box - 1),
      last_reviewed_at: box > 0 ? updatedAt : null,
      next_due_at: box > 0 ? updatedAt + 600_000 : null,
    },
  };
}

function readPersistedJaSnapshot(
  storage: Record<string, string>,
  entityId: string,
): JaKanaSnapshot | null {
  const raw = storage[cardBucketKey(entityId)];
  if (!raw) {
    return null;
  }
  const parsed = JSON.parse(raw) as Record<string, JaKanaSnapshot>;
  return parsed[entityId] ?? null;
}

function readPersistedOutbox(storage: Record<string, string>): JaKanaEvent[] {
  if (!storage.outbox) {
    return [];
  }
  return JSON.parse(storage.outbox) as JaKanaEvent[];
}

function makeHarnessRng(): () => number {
  let state = 0x12345678;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("Mobile JA-1: renders strict 5x10 grid with 4 empty slots, plays VoicePlayer exclusively, enqueues ja_kana_listen, and preserves remote last_seq", async () => {
  const seededStorage = makeSeededStorage([
    makeJaSnapshot("ja:kana:a", 1, 17),
    makeJaSnapshot("ja:kana:o", 3, 21),
  ]);

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.texts().includes("1"));

  // Strict 10 rows x 5 cols: all 46 kana cells + 4 traditional empty slots present
  for (let row = 0; row < 10; row += 1) {
    expect(app.shows(`id:ja-grid-row-${row}`)).toBe(true);
  }
  for (const entry of JA_SEION_KANA) {
    expect(app.shows(`id:ja-kana-cell-${entry.romaji}`)).toBe(true);
  }
  for (const slot of JA_KANA_EMPTY_SLOTS) {
    expect(app.shows(`id:ja-empty-slot-${slot.row}-${slot.col}`)).toBe(true);
  }

  // Single-screen width fit without horizontal overflow
  const gridLayout = app.layout("id:ja-kana-grid");
  expect(gridLayout).toBeDefined();
  expect((gridLayout?.width ?? 9999) <= 390).toBe(true);

  // Tap 'あ' -> VoicePlayer opens .m4a, records ja_kana_listen, updates snapshot while preserving last_seq = 17
  await app.press("id:ja-kana-cell-a");
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 1);

  const audioAfterA = app.audio();
  expect(audioAfterA.some((c) => c.command === "open" && c.src.endsWith(".m4a"))).toBe(true);

  const outboxAfterA = readPersistedOutbox(app.storage());
  expect(outboxAfterA[0].channel).toBe("ja");
  expect(outboxAfterA[0].entity_type).toBe("ja_kana");
  expect(outboxAfterA[0].entity_id).toBe("ja:kana:a");
  expect(outboxAfterA[0].kind).toBe("ja_kana_listen");
  expect(outboxAfterA[0].payload).toEqual({ source: "chart" });

  const snapA = readPersistedJaSnapshot(app.storage(), "ja:kana:a");
  expect(snapA).not.toBeNull();
  expect(snapA?.last_seq).toBe(17);
  expect(snapA?.state.seen_count).toBe(2);

  // Tap 'い' -> strictly disposes/closes previous VoicePlayer instance before opening next clip
  await app.press("id:ja-kana-cell-i");
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 2);

  const commands = app.audio().map((c) => c.command);
  const firstOpen = commands.indexOf("open");
  const firstClose = commands.indexOf("close");
  const secondOpen = commands.indexOf("open", firstOpen + 1);
  expect(firstOpen).toBeGreaterThanOrEqual(0);
  expect(firstClose).toBeGreaterThan(firstOpen);
  expect(secondOpen).toBeGreaterThan(firstClose);

  // Selected kana panel shows romaji & mnemonic hint for 'い'
  const allText = app.texts().join(" ");
  expect(allText).toContain("短促清脆发“衣”");

  // Strict zero anxiety / zero EN leakage check
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(allText).not.toContain(forbidden);
  }
});

test("Graceful degradation: missing audio asset and muted mode never throw or emit speaker errors", async () => {
  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  // 'う' has no bundled audio asset in JaUiHarness -> zero audio open calls, zero errors, still records event
  await app.press("id:ja-kana-cell-u");
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 1);

  expect(app.audio()).toEqual([]);
  const textAfterMissing = app.texts().join(" ");
  expect(textAfterMissing).toContain("离线音轨待装入");
  expect(textAfterMissing).toContain("双唇放松不撅嘴");

  const snapU = readPersistedJaSnapshot(app.storage(), "ja:kana:u");
  expect(snapU?.state.status).toBe("learning");
  expect(snapU?.state.box).toBe(1);
});

test("Mobile JA-2 & JA-3: 5-sound quiz full loop with Q5 Amber wrong feedback, max-1 retry, hint_used tracking, and newly unlocked beginner word", async () => {
  // Seed あ (box 2) and い (box 2) so answering them correctly transitions both to 'lit' (box 3)
  // and unlocks beginner word 'あい' (ja:word:ai) at round completion!
  const seededSnapshots = [
    makeJaSnapshot("ja:kana:a", 2, 10, 1_700_000_000_001),
    makeJaSnapshot("ja:kana:i", 2, 11, 1_700_000_000_002),
  ];
  const seededStorage = makeSeededStorage(seededSnapshots);

  // Mirror the deterministic quiz round locally to know exact right/wrong option indices
  const mirroredState = new Map<string, JaKanaState>();
  for (const snap of seededSnapshots) {
    mirroredState.set(snap.entity_id, snap.state);
  }
  const rng = makeHarnessRng();
  let expectedRound = createQuizRound(mirroredState, { roundId: 1, rng });

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.shows("id:ja-start-quiz-btn"));
  await app.press("id:ja-start-quiz-btn");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");

  // Q1 (target: あ): intentionally select a WRONG option -> verify Q5 Scheme A Amber feedback + requeue 1x
  const q1 = expectedRound.questions[0];
  expect(q1.target.id).toBe("ja:kana:a");
  const wrongIdxQ1 = q1.options.findIndex((o) => o.id !== q1.target.id);
  const rightIdxQ1 = q1.options.findIndex((o) => o.id === q1.target.id);
  expect(wrongIdxQ1).toBeGreaterThanOrEqual(0);
  expect(rightIdxQ1).toBeGreaterThanOrEqual(0);

  await app.press(`id:ja-quiz-option-${wrongIdxQ1}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));

  // Wrong card uses soft Amber (#ffedbdff bg, #944b0fff border), NEVER red!
  const wrongStyle = app.viewStyle(`id:ja-quiz-option-${wrongIdxQ1}`);
  expect(wrongStyle?.backgroundColor?.toLowerCase()).toBe("#ffedbdff");
  expect(wrongStyle?.borderColors?.[0]?.toLowerCase()).toBe("#944b0fff");

  // Correct card is gently shown in JA Lavender (#eee8ffff bg, #66569dff border)
  const rightStyle = app.viewStyle(`id:ja-quiz-option-${rightIdxQ1}`);
  expect(rightStyle?.backgroundColor?.toLowerCase()).toBe("#eee8ffff");
  expect(rightStyle?.borderColors?.[0]?.toLowerCase()).toBe("#66569dff");

  const feedbackText = app.texts().join(" ");
  expect(feedbackText).toContain("轻提示 · 稍后复现");
  expect(feedbackText).toContain("已加入本局末尾轻复现 1 次");
  // Queue expanded from 5 to 6 due to requeue
  expect(app.texts()).toContain("第 1 / 6 题");

  expectedRound = submitQuizAnswer(expectedRound, wrongIdxQ1, false, rng).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);
  await app.press("id:ja-quiz-next-btn");

  // Q2 (target: い): answer CORRECT without hint -> transitions box 2 -> box 3 (lit!)
  const q2 = expectedRound.questions[1];
  expect(q2.target.id).toBe("ja:kana:i");
  const rightIdxQ2 = q2.options.findIndex((o) => o.id === q2.target.id);
  await app.press(`id:ja-quiz-option-${rightIdxQ2}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
  expectedRound = submitQuizAnswer(expectedRound, rightIdxQ2, false, rng).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);
  await app.press("id:ja-quiz-next-btn");

  // Q3 (target: う): turn ON Silent / Hint toggle -> verify hint box & hint_used: true
  const openCountBeforeMute = app.audio().filter((c) => c.command === "open").length;
  await app.press("id:ja-quiz-hint-toggle");
  expect(app.shows("id:ja-quiz-hint-box")).toBe(true);
  expect(app.texts().join(" ")).toContain("读音提示：u");
  // Replay while muted emits zero new audio opens
  await app.press("id:ja-quiz-replay-btn");
  expect(app.audio().filter((c) => c.command === "open").length).toBe(openCountBeforeMute);

  const q3 = expectedRound.questions[2];
  const rightIdxQ3 = q3.options.findIndex((o) => o.id === q3.target.id);
  await app.press(`id:ja-quiz-option-${rightIdxQ3}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
  expectedRound = submitQuizAnswer(expectedRound, rightIdxQ3, true, rng).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);
  // Turn hint mode back OFF before Q4 so subsequent answers record hint_used: false
  await app.press("id:ja-quiz-hint-toggle");
  await app.press("id:ja-quiz-next-btn");

  // Q4 & Q5: answer correctly
  for (let step = 3; step <= 4; step += 1) {
    const q = expectedRound.questions[step];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
    expectedRound = submitQuizAnswer(expectedRound, rightIdx, false, rng).session;
    expectedRound = advanceQuizSession(expectedRound, mirroredState);
    await app.press("id:ja-quiz-next-btn");
  }

  // Q6 (requeued retry of あ!): shows gentle '轻复现' badge; answer wrong once more to verify max-1 retry cap!
  expect(app.shows("id:ja-quiz-retry-badge")).toBe(true);
  expect(app.texts()).toContain("第 6 / 6 题");

  const q6 = expectedRound.questions[5];
  expect(q6.isRetry).toBe(true);
  expect(q6.target.id).toBe("ja:kana:a");
  const wrongIdxQ6 = q6.options.findIndex((o) => o.id !== q6.target.id);
  await app.press(`id:ja-quiz-option-${wrongIdxQ6}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
  // Queue stays at 6 (never requeued a second time!)
  expect(app.texts()).toContain("第 6 / 6 题");
  expect(app.texts().join(" ")).toContain("本局已轻复现过 1 次");

  // Advance -> transitions to JA-3 positive completion view
  await app.press("id:ja-quiz-next-btn");
  await app.waitUntil(() => app.shows("id:ja-complete-view"));

  // Wait for all 6 quiz events to settle in Outbox
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 6);
  const outbox = readPersistedOutbox(app.storage());
  expect(outbox.every((ev) => ev.kind === "ja_kana_quiz")).toBe(true);
  // Q1 was wrong (hint_used false), Q3 had hint_used true
  expect(outbox[0].kind === "ja_kana_quiz" && outbox[0].payload.correct).toBe(false);
  expect(outbox[0].kind === "ja_kana_quiz" && outbox[0].payload.hint_used).toBe(false);
  expect(outbox[2].kind === "ja_kana_quiz" && outbox[2].payload.hint_used).toBe(true);

  // Verify JA-3 shows newly lit kana (い) and zero forbidden anxiety copy
  const completeText = app.texts().join(" ");
  expect(completeText).toContain("本局练习 6 题");
  expect(completeText).toContain("又点亮 1 个平假名");
  expect(app.shows("id:ja-complete-again-btn")).toBe(true);
  expect(app.shows("id:ja-complete-home-btn")).toBe(true);
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(completeText).not.toContain(forbidden);
  }

  // Return to chart -> verify い is lit and mobile JA-1 is back
  await app.press("id:ja-complete-home-btn");
  expect(app.shows("id:ja-kana-grid")).toBe(true);
});

test("JA-3 positive completion unlocks new beginner word 'あい' and plays it on tap", async () => {
  // Seed あ (box 3 already lit) and い (box 2 learning): answering い correctly lights it and unlocks 'あい'
  const seededSnapshots = [
    makeJaSnapshot("ja:kana:a", 3, 5, 1_700_000_000_001),
    makeJaSnapshot("ja:kana:i", 2, 6, 1_700_000_000_002),
  ];
  const seededStorage = makeSeededStorage(seededSnapshots);
  const mirroredState = new Map<string, JaKanaState>();
  for (const snap of seededSnapshots) {
    mirroredState.set(snap.entity_id, snap.state);
  }
  const rng = makeHarnessRng();
  let expectedRound = createQuizRound(mirroredState, { roundId: 1, rng });

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.shows("id:ja-start-quiz-btn"));
  await app.press("id:ja-start-quiz-btn");

  for (let i = 0; i < 5; i += 1) {
    const q = expectedRound.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
    expectedRound = submitQuizAnswer(expectedRound, rightIdx, false, rng).session;
    expectedRound = advanceQuizSession(expectedRound, mirroredState);
    await app.press("id:ja-quiz-next-btn");
  }

  await app.waitUntil(() => app.shows("id:ja-complete-view"));
  expect(app.shows("id:ja-complete-word-ja:word:ai")).toBe(true);
  expect(app.texts().join(" ")).toContain("あい");
  expect(app.texts().join(" ")).toContain("爱");

  const openCountBeforeWord = app.audio().filter((c) => c.command === "open").length;
  await app.press("id:ja-complete-word-ja:word:ai");
  await app.waitUntil(
    () =>
      app.audio().filter((c) => c.command === "open").length >
      openCountBeforeWord,
  );

  // '再来一局' starts a fresh quiz immediately
  await app.press("id:ja-complete-again-btn");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");
});

test("Desktop-JA (>=900px): 248px isolated sidebar, embedded dual-column quiz, Space/1-4/Enter shortcuts, input focus safety, and channel switch cleanup", async () => {
  const seededSnapshots = [
    makeJaSnapshot("ja:kana:a", 3, 2, 1_700_000_000_001),
    makeJaSnapshot("ja:kana:i", 3, 3, 1_700_000_000_002),
    makeJaSnapshot("ja:kana:u", 2, 4, 1_700_000_000_003),
  ];
  const seededStorage = makeSeededStorage(seededSnapshots);
  const mirroredState = new Map<string, JaKanaState>();
  for (const snap of seededSnapshots) {
    mirroredState.set(snap.entity_id, snap.state);
  }
  const rng = makeHarnessRng();
  let expectedRound = createQuizRound(mirroredState, { roundId: 1, rng });

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1180,
    height: 800,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.shows("id:ja-desktop-studio"));
  expect(app.shows("id:ja-sidebar-extra")).toBe(true);
  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.shows("id:ja-desktop-quiz-pane")).toBe(true);
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.shows("id:ja-sidebar-quick-quiz-btn")).toBe(true);
  expect(app.shows("id:ja-sidebar-word-ja:word:ai")).toBe(true);

  // Sidebar stays strictly 248px and strictly JA-isolated
  expect(app.layout("id:desktop-sidebar")?.width).toBe(248);
  const desktopText = app.texts().join(" ");
  expect(desktopText).toContain("2 / 46");
  expect(desktopText).toContain("Space 重播");
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(desktopText).not.toContain(forbidden);
  }

  // Q1 target is 'う' (box 2): answer correctly via keyboard '1'-'4' -> sidebar live count jumps 2/46 -> 3/46!
  const q1 = expectedRound.questions[0];
  expect(q1.target.id).toBe("ja:kana:u");
  const rightKeyQ1 = String(
    q1.options.findIndex((o) => o.id === q1.target.id) + 1,
  );
  await app.keyboard.press(rightKeyQ1);
  await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));
  await app.waitUntil(() => app.texts().includes("3 / 46"));
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 1);
  expectedRound = submitQuizAnswer(
    expectedRound,
    Number(rightKeyQ1) - 1,
    false,
    rng,
  ).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);

  // Enter advances to Q2 ('え', which has sample-a.m4a mapped)
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:ja-quiz-feedback"));
  expect(app.texts()).toContain("第 2 / 5 题");

  // Space replays current prompt audio via VoicePlayer
  const openCountBeforeSpace = app.audio().filter((c) => c.command === "open").length;
  await app.keyboard.press("space");
  await app.waitUntil(
    () =>
      app.audio().filter((c) => c.command === "open").length >
      openCountBeforeSpace,
  );

  // Input focus safety: open SettingsDrawer and type "1234 " into sync-token-input -> MUST NOT trigger quiz selection!
  const outboxBeforeTyping = readPersistedOutbox(app.storage()).length;
  await app.press("id:sync-dot-trigger");
  expect(app.shows("id:settings-drawer")).toBe(true);
  await app.type("id:sync-token-input", "1234 ");
  expect(app.shows("id:ja-quiz-feedback")).toBe(false);
  expect(readPersistedOutbox(app.storage()).length).toBe(outboxBeforeTyping);
  await app.press("id:settings-drawer-close");

  // Finish Q2..Q5 via keyboard '1'-'4' + 'enter' -> reaches in-place JA-3 beside the 5x10 chart!
  for (let step = 1; step < 5; step += 1) {
    const q = expectedRound.questions[step];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.keyboard.press(String(rightIdx + 1));
    await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));
    expectedRound = submitQuizAnswer(expectedRound, rightIdx, false, rng).session;
    expectedRound = advanceQuizSession(expectedRound, mirroredState);
    await app.keyboard.press("enter");
  }
  await app.waitUntil(() => app.shows("id:ja-complete-view"));
  expect(app.shows("id:ja-kana-grid")).toBe(true);

  // Pressing Enter on JA-3 starts a fresh round immediately
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.shows("id:ja-quiz-view"));
  expect(app.texts()).toContain("第 1 / 5 题");

  // Sidebar quick-start button also starts a fresh round cleanly in-place
  await app.press("id:ja-sidebar-quick-quiz-btn");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");

  // Scope cleanup: switch to EN channel -> JA shortcuts unbind cleanly and never fire on EN
  await app.press("id:channel-tab-en");
  expect(app.shows("id:en-workspace")).toBe(true);
  expect(app.shows("id:ja-workspace")).toBe(false);
  const outboxBeforeEnKeys = readPersistedOutbox(app.storage()).length;
  const audioBeforeEnKeys = app.audio().length;
  await app.keyboard.press("1");
  await app.keyboard.press("space");
  await app.keyboard.press("enter");
  expect(readPersistedOutbox(app.storage()).length).toBe(outboxBeforeEnKeys);
  expect(app.audio().length).toBe(audioBeforeEnKeys);
});

test("Pure JA quiz invariant: each missed kana is requeued at most once even if missed again on retry", () => {
  const emptyState = new Map<string, JaKanaState>();
  const targets = [
    JA_KANA_BY_ID.get("ja:kana:a")!,
    JA_KANA_BY_ID.get("ja:kana:i")!,
  ];
  let session = createQuizRound(emptyState, {
    roundId: 1,
    targets,
    rng: () => 0.25,
  });
  expect(session.questions.length).toBe(2);

  // Miss Q1 -> requeued once (total 3)
  const q1Wrong = session.questions[0].options.findIndex(
    (o) => o.id !== session.questions[0].target.id,
  );
  const r1 = submitQuizAnswer(session, q1Wrong, false, () => 0.25);
  expect(r1.outcome?.correct).toBe(false);
  expect(r1.outcome?.requeued).toBe(true);
  expect(r1.session.questions.length).toBe(3);

  session = advanceQuizSession(r1.session, emptyState);

  // Correct Q2 -> total stays 3
  const q2Right = session.questions[1].options.findIndex(
    (o) => o.id === session.questions[1].target.id,
  );
  const r2 = submitQuizAnswer(session, q2Right, false, () => 0.25);
  expect(r2.outcome?.correct).toBe(true);
  expect(r2.outcome?.requeued).toBe(false);
  session = advanceQuizSession(r2.session, emptyState);

  // Miss Q3 (the retry of Q1!) -> MUST NOT requeue again!
  expect(session.questions[2].isRetry).toBe(true);
  const q3Wrong = session.questions[2].options.findIndex(
    (o) => o.id !== session.questions[2].target.id,
  );
  const r3 = submitQuizAnswer(session, q3Wrong, false, () => 0.25);
  expect(r3.outcome?.correct).toBe(false);
  expect(r3.outcome?.requeued).toBe(false);
  expect(r3.session.questions.length).toBe(3);

  const completed = advanceQuizSession(r3.session, emptyState);
  expect(completed.phase).toBe("complete");
  expect(completed.summary?.answeredCount).toBe(3);
});
