import { mount, signal, View } from "nsh";
import { expect, open, test } from "nsh/test";
import type {
  JaKanaEvent,
  JaKanaSnapshot,
  JaKanaState,
  SyncResponse,
} from "../core/sync-types.ts";
import {
  createKoeStorage,
  createNetworkClient,
  createVoicePlayer,
  cardBucketKey,
  StorageQuotaError,
  type StorageBackend,
} from "../platform/index.ts";
import { createSyncClient } from "../sync/index.ts";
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
import { createJaStore } from "./ja-store.ts";
import { JaSidebarExtra, JaWorkspace } from "./JaWorkspace.tsx";
import type { ChannelSlotContext } from "../shell/ChannelWorkspaces.tsx";
import { resolveTheme } from "../theme/index.ts";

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

function createMemoryBackend(options: {
  readonly failOnKey?: (key: string) => boolean;
  readonly setDelayMs?: number;
} = {}): StorageBackend {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key: string, value: string) {
      if (options.setDelayMs && options.setDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.setDelayMs));
      }
      if (options.failOnKey?.(key)) {
        throw new StorageQuotaError(key, value.length);
      }
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };
}

test("Mobile JA-1: renders strict 5x10 grid with 4 empty slots, plays VoicePlayer exclusively, enqueues ja_kana_listen, and keeps authoritative last_seq untouched", async () => {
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

  // Tap 'あ' -> VoicePlayer opens .m4a, records ja_kana_listen, and leaves authoritative cards:xx untouched
  await app.press("id:ja-kana-cell-a");
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 1);

  const audioAfterA = app.audio();
  expect(
    audioAfterA.some((c) => c.command === "open" && c.src.endsWith(".m4a")),
  ).toBe(true);

  const outboxAfterA = readPersistedOutbox(app.storage());
  expect(outboxAfterA[0].channel).toBe("ja");
  expect(outboxAfterA[0].entity_type).toBe("ja_kana");
  expect(outboxAfterA[0].entity_id).toBe("ja:kana:a");
  expect(outboxAfterA[0].kind).toBe("ja_kana_listen");
  expect(outboxAfterA[0].payload).toEqual({ source: "chart" });

  // Authoritative snapshot in cards:xx is never mutated by local optimistic writes (R1/R2)
  const snapA = readPersistedJaSnapshot(app.storage(), "ja:kana:a");
  expect(snapA).not.toBeNull();
  expect(snapA?.last_seq).toBe(17);
  expect(snapA?.state.seen_count).toBe(1);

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

  // Selected kana panel shows romaji & mnemonic hint for 'い' and projects status '听辨中'
  const allText = app.texts().join(" ");
  expect(allText).toContain("短促清脆发“衣”");
  expect(allText).toContain("听辨中");

  // Strict zero anxiety / zero EN leakage check
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(allText).not.toContain(forbidden);
  }
});

test("R6 regression: 360x640 and 375x667 viewports render all 10 kana rows unclipped in one screen", async () => {
  for (const [width, height] of [
    [360, 640],
    [375, 667],
  ] as const) {
    const app = await open("./__fixtures__/JaUiHarness.tsx", {
      width,
      height,
      colorScheme: "light",
    });

    await app.waitUntil(() => app.shows("id:ja-grid-row-9"));
    const row9 = app.layout("id:ja-grid-row-9");
    expect(row9).toBeDefined();
    expect(row9?.clipped).toBe(false);
    expect((row9?.y ?? 9999) + (row9?.height ?? 0)).toBeLessThanOrEqual(height);

    // Even with the longest mnemonic hint ('ん', 43 chars) selected, row 9 remains unclipped
    await app.press("id:ja-kana-cell-n");
    const row9AfterLongHint = app.layout("id:ja-grid-row-9");
    expect(row9AfterLongHint?.clipped).toBe(false);
    expect(
      (row9AfterLongHint?.y ?? 9999) + (row9AfterLongHint?.height ?? 0),
    ).toBeLessThanOrEqual(height);

    for (const slot of JA_KANA_EMPTY_SLOTS) {
      expect(app.shows(`id:ja-empty-slot-${slot.row}-${slot.col}`)).toBe(true);
    }
  }
});

test("R5 regression: missing audio asset stops prior playing clip and resizing desktop->mobile resets playback status", async () => {
  // 1. Mobile: play 'あ' (has asset), then tap 'う' (missing asset) -> MUST close 'あ' and show missing-asset status
  const mobile = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  // Cold missing asset still emits zero audio commands
  await mobile.press("id:ja-kana-cell-u");
  await mobile.waitUntil(() => readPersistedOutbox(mobile.storage()).length === 1);
  expect(mobile.audio()).toEqual([]);
  expect(mobile.texts().join(" ")).toContain("离线音轨待装入");
  expect(mobile.texts().join(" ")).toContain("听辨中");

  // Play 'あ' -> open emitted, status shows playing
  await mobile.press("id:ja-kana-cell-a");
  await mobile.waitUntil(() =>
    mobile.audio().some((c) => c.command === "open"),
  );
  expect(mobile.audio().filter((c) => c.command === "close").length).toBe(0);
  expect(mobile.texts().join(" ")).toContain("清音播音中");

  // Tap 'う' (missing asset) -> MUST stop/close 'あ' immediately without opening a new clip
  const openCountBeforeMissing = mobile
    .audio()
    .filter((c) => c.command === "open").length;
  await mobile.press("id:ja-kana-cell-u");
  await mobile.waitUntil(
    () => mobile.audio().filter((c) => c.command === "close").length === 1,
  );
  expect(mobile.audio().filter((c) => c.command === "open").length).toBe(
    openCountBeforeMissing,
  );
  expect(mobile.texts().join(" ")).not.toContain("清音播音中");
  expect(mobile.texts().join(" ")).toContain("离线音轨待装入");

  // 2. Desktop: Space plays quiz prompt ('あ'), then shrink to 899px -> stops audio and chart does NOT show '清音播音中'
  const desktop = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1180,
    height: 800,
    colorScheme: "light",
  });

  await desktop.waitUntil(() => desktop.shows("id:ja-desktop-studio"));
  await desktop.keyboard.press("space");
  await desktop.waitUntil(() =>
    desktop.audio().some((c) => c.command === "open"),
  );
  expect(desktop.texts().join(" ")).toContain("清音播音中");

  await desktop.setViewport(899, 800);
  await desktop.waitUntil(() => desktop.shows("id:mobile-top-bar"));
  expect(desktop.audio().filter((c) => c.command === "close").length).toBeGreaterThanOrEqual(1);
  expect(desktop.texts().join(" ")).not.toContain("清音播音中");
  expect(desktop.texts().join(" ")).toContain("点格试听 · 清音图鉴");
});

test("Mobile JA-2 & JA-3 + R7: 5-sound quiz full loop with Q5 Amber wrong feedback, max-1 retry pill accuracy, hint_used tracking, and positive completion", async () => {
  const seededSnapshots = [
    makeJaSnapshot("ja:kana:a", 2, 10, 1_700_000_000_001),
    makeJaSnapshot("ja:kana:i", 2, 11, 1_700_000_000_002),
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
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");

  // Q1 (target: あ): intentionally select WRONG option -> Q5 Scheme A Amber feedback + requeue 1x
  const q1 = expectedRound.questions[0];
  expect(q1.target.id).toBe("ja:kana:a");
  const wrongIdxQ1 = q1.options.findIndex((o) => o.id !== q1.target.id);
  const rightIdxQ1 = q1.options.findIndex((o) => o.id === q1.target.id);

  await app.press(`id:ja-quiz-option-${wrongIdxQ1}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));

  const wrongStyle = app.viewStyle(`id:ja-quiz-option-${wrongIdxQ1}`);
  expect(wrongStyle?.backgroundColor?.toLowerCase()).toBe("#ffedbdff");
  expect(wrongStyle?.borderColors?.[0]?.toLowerCase()).toBe("#944b0fff");

  const rightStyle = app.viewStyle(`id:ja-quiz-option-${rightIdxQ1}`);
  expect(rightStyle?.backgroundColor?.toLowerCase()).toBe("#eee8ffff");
  expect(rightStyle?.borderColors?.[0]?.toLowerCase()).toBe("#66569dff");

  const feedbackText = app.texts().join(" ");
  expect(feedbackText).toContain("轻提示 · 稍后复现");
  expect(feedbackText).toContain("已加入本局末尾轻复现 1 次");
  expect(app.texts()).toContain("第 1 / 6 题");

  expectedRound = submitQuizAnswer(expectedRound, wrongIdxQ1, false, rng).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);
  await app.press("id:ja-quiz-next-btn");

  // Q2 (target: い): answer CORRECT -> transitions box 2 -> box 3 (lit!)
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
  await app.press("id:ja-quiz-replay-btn");
  expect(app.audio().filter((c) => c.command === "open").length).toBe(
    openCountBeforeMute,
  );

  const q3 = expectedRound.questions[2];
  const rightIdxQ3 = q3.options.findIndex((o) => o.id === q3.target.id);
  await app.press(`id:ja-quiz-option-${rightIdxQ3}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
  expectedRound = submitQuizAnswer(expectedRound, rightIdxQ3, true, rng).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);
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

  // Q6 (requeued retry of あ!): miss again -> verify max-1 retry cap AND R7 pill says '轻提示 · 已复现' (NOT '稍后复现')
  expect(app.shows("id:ja-quiz-retry-badge")).toBe(true);
  expect(app.texts()).toContain("第 6 / 6 题");

  const q6 = expectedRound.questions[5];
  expect(q6.isRetry).toBe(true);
  expect(q6.target.id).toBe("ja:kana:a");
  const wrongIdxQ6 = q6.options.findIndex((o) => o.id !== q6.target.id);
  await app.press(`id:ja-quiz-option-${wrongIdxQ6}`);
  await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));

  const retryText = app.texts().join(" ");
  expect(app.texts()).toContain("第 6 / 6 题");
  expect(retryText).toContain("轻提示 · 已复现");
  expect(retryText).not.toContain("轻提示 · 稍后复现");
  expect(retryText).toContain("本局已轻复现过 1 次");

  // Advance -> transitions to JA-3 positive completion view
  await app.press("id:ja-quiz-next-btn");
  await app.waitUntil(() => app.shows("id:ja-complete-view"));

  const outbox = readPersistedOutbox(app.storage());
  expect(outbox.length).toBe(6);
  expect(outbox.every((ev) => ev.kind === "ja_kana_quiz")).toBe(true);
  expect(outbox[0].kind === "ja_kana_quiz" && outbox[0].payload.correct).toBe(false);
  expect(outbox[0].kind === "ja_kana_quiz" && outbox[0].payload.hint_used).toBe(false);
  expect(outbox[2].kind === "ja_kana_quiz" && outbox[2].payload.hint_used).toBe(true);

  const completeText = app.texts().join(" ");
  expect(completeText).toContain("本局练习 6 题");
  expect(completeText).toContain("又点亮 1 个平假名");
  expect(app.shows("id:ja-complete-again-btn")).toBe(true);
  expect(app.shows("id:ja-complete-home-btn")).toBe(true);
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(completeText).not.toContain(forbidden);
  }

  await app.press("id:ja-complete-home-btn");
  expect(app.shows("id:ja-kana-grid")).toBe(true);
});

test("JA-3 positive completion unlocks new beginner word 'あい' and plays it on tap", async () => {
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

  await app.press("id:ja-complete-again-btn");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");
});

test("Desktop-JA (>=900px) + R4: 248px isolated sidebar, embedded quiz, Space/1-4/Enter shortcuts, drawer-open blocking (unfocused & editing), close restore, and EN switch cleanup", async () => {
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
    width: 900,
    height: 800,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.shows("id:ja-desktop-studio"));
  expect(app.shows("id:ja-sidebar-extra")).toBe(true);
  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.shows("id:ja-desktop-quiz-pane")).toBe(true);
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.layout("id:desktop-sidebar")?.width).toBe(248);

  const desktopText = app.texts().join(" ");
  expect(desktopText).toContain("2 / 46");
  expect(desktopText).toContain("Space 重播");
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(desktopText).not.toContain(forbidden);
  }

  // R4 Scenario 1: Open SettingsDrawer WITHOUT focusing any input -> pressing 1/Space/Enter MUST NOT submit background quiz!
  await app.press("id:sync-dot-trigger");
  expect(app.shows("id:settings-drawer")).toBe(true);
  await app.keyboard.press("1");
  await app.keyboard.press("space");
  await app.keyboard.press("enter");
  expect(app.shows("id:ja-quiz-feedback")).toBe(false);
  expect(readPersistedOutbox(app.storage()).length).toBe(0);

  // R4 Scenario 2: While editing an input inside SettingsDrawer -> typing "1234 " MUST NOT submit background quiz!
  await app.type("id:sync-token-input", "1234 ");
  expect(app.shows("id:ja-quiz-feedback")).toBe(false);
  expect(readPersistedOutbox(app.storage()).length).toBe(0);

  // R4 Scenario 3: Close SettingsDrawer -> desktop shortcuts immediately recover!
  await app.press("id:settings-drawer-close");
  expect(app.shows("id:settings-drawer")).toBe(false);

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

  // Enter advances to Q2 ('え', mapped to sample-a.m4a)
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

  // Complete Q2..Q5 via keyboard -> in-place JA-3 beside the 5x10 chart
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

  // Pressing Enter on JA-3 starts a fresh round
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.shows("id:ja-quiz-view"));
  expect(app.texts()).toContain("第 1 / 5 题");

  // Sidebar quick-start button also starts a fresh round cleanly in-place
  await app.press("id:ja-sidebar-quick-quiz-btn");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");

  // Scope cleanup: switch to EN channel -> JA shortcuts unbind cleanly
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

test("R1 regression: concurrent mid-sync listen survives batch-2 failure and never regresses remote last_seq watermark", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  let batchCall = 0;
  let resolveBatch1!: () => void;
  let batch1Started!: () => void;
  const batch1StartedPromise = new Promise<void>((res) => {
    batch1Started = res;
  });

  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_input, init) => {
      batchCall += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        events: JaKanaEvent[];
      };

      if (batchCall === 1) {
        batch1Started();
        await new Promise<void>((res) => {
          resolveBatch1 = res;
        });
        const acceptedId = body.events[0].event_id;
        const response: SyncResponse = {
          accepted_event_ids: [acceptedId],
          snapshots: [makeJaSnapshot("ja:kana:a", 1, 8, body.events[0].occurred_at)],
          cursor: 8,
          server_seq: 8,
        };
        return new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // Batch 2 fails -> event 2 remains in outbox!
      return new Response(JSON.stringify({ error: "temporary_failure" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const syncClient = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "r1-test-token",
  });
  await syncClient.hydrate();

  let clock = 1_700_000_000_000;
  const voicePlayer = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer,
    now: () => {
      clock += 10;
      return clock;
    },
  });
  await store.hydrate();

  // Event 1: listen 'あ'
  const first = await store.selectAndPlayKana("ja:kana:a", "chart");
  expect(first.eventResult.ok).toBe(true);
  expect(store.getKanaState("ja:kana:a").seen_count).toBe(1);

  // Start sync (batch 1 in-flight for event 1)
  const syncPromise = syncClient.syncNow();
  await batch1StartedPromise;

  // Mid-sync: add Event 2 for the same kana 'あ'
  const second = await store.selectAndPlayKana("ja:kana:a", "chart");
  expect(second.eventResult.ok).toBe(true);
  expect(store.getKanaState("ja:kana:a").seen_count).toBe(2);

  // Release batch 1 (confirms event 1 with last_seq=8), batch 2 fails
  resolveBatch1();
  const syncResult = await syncPromise;
  expect(syncResult.ok).toBe(false);
  expect(syncResult.acceptedCount).toBe(1);
  expect(syncResult.pendingCount).toBe(1);

  await store.flushPendingWrites();

  // Live store MUST retain seen_count === 2 (authoritative snap 1 + pending outbox event 2)
  expect(store.getKanaState("ja:kana:a").seen_count).toBe(2);

  // Persisted authoritative snapshot watermark MUST remain last_seq === 8 (never regressed to 0)
  const persistedSnap = await storage.getSnapshot("ja:kana:a");
  expect(persistedSnap?.last_seq).toBe(8);

  // Subsequent local write MUST also never overwrite persisted last_seq = 8
  await store.selectAndPlayKana("ja:kana:a", "chart");
  expect(store.getKanaState("ja:kana:a").seen_count).toBe(3);
  expect((await storage.getSnapshot("ja:kana:a"))?.last_seq).toBe(8);

  // Fresh JaStore hydrate() from the same storage restores exact projected state (seen_count === 3)
  const relaunched = createJaStore({
    storage,
    syncClient,
    voicePlayer,
  });
  await relaunched.hydrate();
  expect(relaunched.getKanaState("ja:kana:a").seen_count).toBe(3);

  store.dispose();
  relaunched.dispose();
  voicePlayer.dispose();
});

test("R2 regression: cards:xx quota failure preserves outbox progress across relaunch, while outbox enqueue failure never fakes progress", async () => {
  // Part A: cards:* writes always hit quota, outbox succeeds -> JaStore never writes cards:* so progress persists and rehydrates!
  const cardQuotaBackend = createMemoryBackend({
    failOnKey: (key) => key.startsWith("cards:"),
  });
  const cardQuotaStorage = createKoeStorage({ backend: cardQuotaBackend });
  const cardQuotaSync = createSyncClient({ storage: cardQuotaStorage });
  const vp1 = createVoicePlayer();

  const storeA = createJaStore({
    storage: cardQuotaStorage,
    syncClient: cardQuotaSync,
    voicePlayer: vp1,
  });
  await storeA.hydrate();

  const resA = await storeA.selectAndPlayKana("ja:kana:a", "chart");
  expect(resA.eventResult.ok).toBe(true);
  expect(storeA.storageNotice()).toBeNull();
  expect(storeA.getKanaState("ja:kana:a").status).toBe("learning");
  expect(storeA.getKanaState("ja:kana:a").seen_count).toBe(1);

  const storeARelaunched = createJaStore({
    storage: cardQuotaStorage,
    syncClient: cardQuotaSync,
    voicePlayer: vp1,
  });
  await storeARelaunched.hydrate();
  expect(storeARelaunched.getKanaState("ja:kana:a").status).toBe("learning");
  expect(storeARelaunched.getKanaState("ja:kana:a").seen_count).toBe(1);

  storeA.dispose();
  storeARelaunched.dispose();
  vp1.dispose();

  // Part B: outbox enqueue fails with ERR_NSH_QUOTA_EXCEEDED -> MUST NOT advance state and MUST surface storageNotice!
  const outboxQuotaBackend = createMemoryBackend({
    failOnKey: (key) => key === "outbox",
  });
  const outboxQuotaStorage = createKoeStorage({ backend: outboxQuotaBackend });
  const outboxQuotaSync = createSyncClient({ storage: outboxQuotaStorage });
  const vp2 = createVoicePlayer();

  const storeB = createJaStore({
    storage: outboxQuotaStorage,
    syncClient: outboxQuotaSync,
    voicePlayer: vp2,
  });
  await storeB.hydrate();

  const resB = await storeB.selectAndPlayKana("ja:kana:a", "chart");
  expect(resB.eventResult.ok).toBe(false);
  expect(resB.eventResult.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");
  expect(storeB.getKanaState("ja:kana:a").status).toBe("new");
  expect(storeB.getKanaState("ja:kana:a").seen_count).toBe(0);
  expect(storeB.storageNotice()).not.toBeNull();
  expect(storeB.storageNotice() ?? "").toContain("ERR_NSH_QUOTA_EXCEEDED");

  storeB.dispose();
  vp2.dispose();
});

test("R3 regression: fast advanceQuiz() awaits pending enqueue and never claims fake JA-3 lit/unlock on quota failure", async () => {
  let failOutbox = false;
  const backend = createMemoryBackend({
    failOnKey: (key) => failOutbox && key === "outbox",
    setDelayMs: 25,
  });
  const storage = createKoeStorage({ backend });
  // Seed authoritative snapshot: 'あ' at box 2 (learning), 'い' at box 3 (lit)
  await storage.putSnapshots([
    makeJaSnapshot("ja:kana:a", 2, 10),
    makeJaSnapshot("ja:kana:i", 3, 11),
  ]);

  const syncClient = createSyncClient({ storage });
  const voicePlayer = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer,
    rng: () => 0.25,
  });
  await store.hydrate();

  expect(store.litCount()).toBe(1);
  const round = store.startQuizRound({
    targets: [JA_KANA_BY_ID.get("ja:kana:a")!],
    autoPlay: false,
  });
  const rightIdx = round.questions[0].options.findIndex(
    (o) => o.id === "ja:kana:a",
  );

  // Arm delayed outbox quota failure, then trigger answerQuizOption + immediate advanceQuiz race!
  failOutbox = true;
  const answerPromise = store.answerQuizOption(rightIdx);
  const advancePromise = store.advanceQuiz({ autoPlay: false });
  const [answerRes] = await Promise.all([answerPromise, advancePromise]);

  expect(answerRes?.ok).toBe(false);
  expect(answerRes?.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");

  // True persisted state remains box 2 (learning), NOT lit!
  expect(store.getKanaState("ja:kana:a").box).toBe(2);
  expect(store.getKanaState("ja:kana:a").status).toBe("learning");
  expect(store.litCount()).toBe(1);

  // JA-3 summary MUST NOT claim 'あ' was newly lit or 'あい' was unlocked!
  const completed = store.quizSession();
  expect(completed?.phase).toBe("complete");
  expect(completed?.summary?.litCountAfter).toBe(1);
  expect(completed?.summary?.newlyLitKana).toEqual([]);
  expect(completed?.summary?.newlyUnlockedWords).toEqual([]);
  expect(store.storageNotice()).not.toBeNull();
  expect(store.storageNotice() ?? "").toContain("ERR_NSH_QUOTA_EXCEEDED");

  store.dispose();
  voicePlayer.dispose();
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

test("N1 regression: hydrate() during in-flight SyncClient snapshot commit blocks on withOutboxLock and never double-counts", async () => {
  const map = new Map<string, string>();
  let pauseCardsWrite = false;
  let cardsWriteEntered!: () => void;
  const cardsWriteEnteredPromise = new Promise<void>((res) => {
    cardsWriteEntered = res;
  });
  let releaseCardsWrite!: () => void;

  const backend: StorageBackend = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (pauseCardsWrite && key.startsWith("cards:")) {
        cardsWriteEntered();
        await new Promise<void>((res) => {
          releaseCardsWrite = res;
        });
      }
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        events: JaKanaEvent[];
      };
      const ev = body.events[0];
      const response: SyncResponse = {
        accepted_event_ids: [ev.event_id],
        snapshots: [makeJaSnapshot("ja:kana:a", 1, 5, ev.occurred_at)],
        cursor: 5,
        server_seq: 5,
      };
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const syncClient = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "n1-token",
  });
  await syncClient.hydrate();

  const vp = createVoicePlayer();
  const writerStore = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
  });
  await writerStore.hydrate();
  const listenRes = await writerStore.selectAndPlayKana("ja:kana:a", "chart");
  expect(listenRes.eventResult.ok).toBe(true);
  expect(writerStore.getKanaState("ja:kana:a").seen_count).toBe(1);

  // Pause SyncClient right inside cards:xx write (within withOutboxLock -> withCardsLock)
  pauseCardsWrite = true;
  const syncPromise = syncClient.syncNow();
  await cardsWriteEnteredPromise;

  // Call hydrate() on a reader store while SyncClient is mid-commit
  const readerStore = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
  });
  let hydrateResolved = false;
  const hydratePromise = readerStore.hydrate().then(() => {
    hydrateResolved = true;
  });

  // Give microtasks a chance to settle: hydrate MUST stay blocked behind withOutboxLock
  await Promise.resolve();
  await Promise.resolve();
  expect(hydrateResolved).toBe(false);

  // Release cards write -> SyncClient commits (snapshots, outbox) atomically, then hydrate completes
  releaseCardsWrite();
  const syncRes = await syncPromise;
  expect(syncRes.ok).toBe(true);
  await hydratePromise;
  expect(hydrateResolved).toBe(true);

  // Atomic read MUST see seen_count === 1 (NEVER double-counted as 2)
  expect(readerStore.getKanaState("ja:kana:a").seen_count).toBe(1);
  expect((await storage.getSnapshot("ja:kana:a"))?.last_seq).toBe(5);

  writerStore.dispose();
  readerStore.dispose();
  vp.dispose();
});

test("N2 regression: multi-bucket sync quota failure on 2nd card bucket rolls back cleanly with [1, 1] projection (never [2, 1])", async () => {
  expect(cardBucketKey("ja:kana:a")).not.toBe(cardBucketKey("ja:kana:i"));

  const map = new Map<string, string>();
  let cardWriteAttempts = 0;
  let armSecondBucketQuota = false;

  const backend: StorageBackend = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (armSecondBucketQuota && key.startsWith("cards:")) {
        cardWriteAttempts += 1;
        if (cardWriteAttempts === 2) {
          throw new StorageQuotaError(key, value.length);
        }
      }
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const networkClient = createNetworkClient({
    isOnline: () => true,
    fetchFn: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        events: JaKanaEvent[];
      };
      const evA = body.events.find((e) => e.entity_id === "ja:kana:a")!;
      const evI = body.events.find((e) => e.entity_id === "ja:kana:i")!;
      const response: SyncResponse = {
        accepted_event_ids: [evA.event_id, evI.event_id],
        snapshots: [
          makeJaSnapshot("ja:kana:a", 1, 10, evA.occurred_at),
          makeJaSnapshot("ja:kana:i", 1, 11, evI.occurred_at),
        ],
        cursor: 11,
        server_seq: 11,
      };
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const syncClient = createSyncClient({
    storage,
    networkClient,
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "n2-token",
  });
  await syncClient.hydrate();

  const vp = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
  });
  await store.hydrate();

  await store.selectAndPlayKana("ja:kana:a", "chart");
  await store.selectAndPlayKana("ja:kana:i", "chart");
  expect([
    store.getKanaState("ja:kana:a").seen_count,
    store.getKanaState("ja:kana:i").seen_count,
  ]).toEqual([1, 1]);

  // 1st card bucket write succeeds, 2nd card bucket write fails with ERR_NSH_QUOTA_EXCEEDED
  armSecondBucketQuota = true;
  const syncRes = await syncClient.syncNow();
  expect(syncRes.ok).toBe(false);
  expect(syncRes.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");

  await store.flushPendingWrites();

  // Both buckets rolled back; current store projects [1, 1] (NEVER [2, 1])
  expect(await storage.getSnapshot("ja:kana:a")).toBeNull();
  expect(await storage.getSnapshot("ja:kana:i")).toBeNull();
  expect((await storage.readOutbox()).length).toBe(2);
  expect([
    store.getKanaState("ja:kana:a").seen_count,
    store.getKanaState("ja:kana:i").seen_count,
  ]).toEqual([1, 1]);

  // Fresh relaunched store also projects [1, 1]
  const relaunched = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
  });
  await relaunched.hydrate();
  expect([
    relaunched.getKanaState("ja:kana:a").seen_count,
    relaunched.getKanaState("ja:kana:i").seen_count,
  ]).toEqual([1, 1]);

  store.dispose();
  relaunched.dispose();
  vp.dispose();
});

test("N3 regression: returnToChart() during delayed final-question settlement prevents stale jump back to complete view", async () => {
  const map = new Map<string, string>();
  let holdOutboxWrite = false;
  let outboxWriteStarted!: () => void;
  const outboxWriteStartedPromise = new Promise<void>((res) => {
    outboxWriteStarted = res;
  });
  let releaseOutboxWrite!: () => void;

  const backend: StorageBackend = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (holdOutboxWrite && key === "outbox") {
        outboxWriteStarted();
        await new Promise<void>((res) => {
          releaseOutboxWrite = res;
        });
      }
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const vp = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: () => 0.25,
  });
  await store.hydrate();

  const round = store.startQuizRound({
    targets: [JA_KANA_BY_ID.get("ja:kana:a")!],
    navigate: true,
    autoPlay: false,
  });
  expect(store.mobileView()).toBe("quiz");

  const rightIdx = round.questions[0].options.findIndex(
    (o) => o.id === "ja:kana:a",
  );

  // Hold outbox write, answer final question, immediately trigger advanceQuiz()
  holdOutboxWrite = true;
  const answerPromise = store.answerQuizOption(rightIdx);
  const advancePromise = store.advanceQuiz({ autoPlay: false });
  await outboxWriteStartedPromise;

  // User navigates back to chart while settlement is still awaiting outbox write
  store.returnToChart();
  expect(store.mobileView()).toBe("chart");

  // Release delayed write -> persistence finishes, but stale settlement MUST NOT jump mobileView to "complete"
  releaseOutboxWrite();
  const [answerRes] = await Promise.all([answerPromise, advancePromise]);

  expect(answerRes?.ok).toBe(true);
  expect(store.mobileView()).toBe("chart");
  expect((await storage.readOutbox()).length).toBe(1);
  expect(store.getKanaState("ja:kana:a").seen_count).toBe(1);

  store.dispose();
  vp.dispose();
});

test("N4 regression: delayed failure on Q1 never pollutes Q2 feedback badge and Q2 success never erases Q1 round failure notice", async () => {
  const map = new Map<string, string>();
  let outboxAttempts = 0;
  let q1WriteStarted!: () => void;
  const q1WriteStartedPromise = new Promise<void>((res) => {
    q1WriteStarted = res;
  });
  let releaseQ1Failure!: () => void;

  const backend: StorageBackend = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (key === "outbox") {
        outboxAttempts += 1;
        if (outboxAttempts === 1) {
          q1WriteStarted();
          await new Promise<void>((res) => {
            releaseQ1Failure = res;
          });
          throw new StorageQuotaError(key, value.length);
        }
      }
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const vp = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: () => 0.25,
  });
  await store.hydrate();

  const round = store.startQuizRound({
    targets: [
      JA_KANA_BY_ID.get("ja:kana:a")!,
      JA_KANA_BY_ID.get("ja:kana:i")!,
    ],
    navigate: true,
    autoPlay: false,
  });
  const q1 = round.questions[0];
  const q2 = round.questions[1];
  const rightIdxQ1 = q1.options.findIndex((o) => o.id === q1.target.id);
  const rightIdxQ2 = q2.options.findIndex((o) => o.id === q2.target.id);

  // Answer Q1 (write #1 starts and pauses before failing)
  const p1 = store.answerQuizOption(rightIdxQ1);
  await q1WriteStartedPromise;

  // Immediately advance to Q2 and answer Q2 (write #2 queued right after write #1 and will succeed!)
  await store.advanceQuiz({ autoPlay: false });
  expect(store.quizSession()?.currentIndex).toBe(1);
  const p2 = store.answerQuizOption(rightIdxQ2);

  // Release Q1's delayed failure; then Q2's write runs and succeeds
  releaseQ1Failure();
  const [res1, res2] = await Promise.all([p1, p2]);

  expect(res1?.ok).toBe(false);
  expect(res1?.errorCode).toBe("ERR_NSH_QUOTA_EXCEEDED");
  expect(res2?.ok).toBe(true);

  // Q2 feedback MUST NOT be polluted by Q1's delayed failure
  expect(store.isQuizAnswerSaveFailed(round.roundId, q1.id)).toBe(true);
  expect(store.isQuizAnswerSaveFailed(round.roundId, q2.id)).toBe(false);
  expect(store.currentAnswerSaveFailed()).toBe(false);

  // Round-level failure notice MUST survive Q2's successful save
  expect(store.roundSaveFailureCount()).toBe(1);
  expect(store.storageNotice()).not.toBeNull();
  expect(store.storageNotice() ?? "").toContain("本局有 1 条答题记录未能保存");
  expect(store.storageNotice() ?? "").toContain("ERR_NSH_QUOTA_EXCEEDED");

  // Completing the round preserves the round failure notice on JA-3; starting a new round resets it
  await store.advanceQuiz({ autoPlay: false });
  expect(store.quizSession()?.phase).toBe("complete");
  expect(store.storageNotice() ?? "").toContain("本局有 1 条答题记录未能保存");

  store.startQuizRound({ autoPlay: false });
  expect(store.roundSaveFailureCount()).toBe(0);
  expect(store.storageNotice()).toBeNull();

  store.dispose();
  vp.dispose();
});

test("PR-5 F1 regression: desktop JaWorkspace + JaSidebarExtra simultaneous mount deduplicates initial hydration to 1 persistence read while preserving reloadFromStorage and sync refresh", async () => {
  const seeded = makeSeededStorage([
    makeJaSnapshot("ja:kana:a", 3, 10),
    makeJaSnapshot("ja:kana:i", 1, 11),
  ]);
  const map = new Map<string, string>(Object.entries(seeded));
  let keysReadCount = 0;
  let outboxReadCount = 0;

  const countingBackend: StorageBackend = {
    async getItem(key) {
      if (key === "outbox") {
        outboxReadCount += 1;
      }
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      keysReadCount += 1;
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };

  const storage = createKoeStorage({ backend: countingBackend });
  const syncClient = createSyncClient({
    storage,
    networkClient: createNetworkClient({
      isOnline: () => true,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            accepted_event_ids: [],
            snapshots: [makeJaSnapshot("ja:kana:u", 3, 12)],
            cursor: 12,
            server_seq: 12,
          } satisfies SyncResponse),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    }),
    apiBaseUrl: "https://koe-api.eruoo.dev",
    token: "f1-token",
  });
  await syncClient.hydrate();

  // Reset counters right before mounting desktop JA components.
  keysReadCount = 0;
  outboxReadCount = 0;

  const vp = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });

  const theme = signal(resolveTheme("light", "ja"));
  const isDesktop = signal(true);
  const ctx: ChannelSlotContext = {
    channel: "ja",
    theme,
    storage,
    syncClient,
    voicePlayer: vp,
    isDesktop,
  };

  // Mount BOTH JaWorkspace and JaSidebarExtra simultaneously on desktop.
  const unmount = mount(() => (
    <View style={{ flex: 1 }}>
      <JaWorkspace store={store} ctx={ctx} />
      <JaSidebarExtra store={store} ctx={ctx} />
    </View>
  ));

  await store.ensureHydrated();
  await store.flushPendingWrites();

  // Both components called ensureHydrated(), yet initial persisted read ran strictly ONCE.
  expect(store.hydrated()).toBe(true);
  expect(store.litCount()).toBe(1);
  expect(keysReadCount).toBe(1);
  expect(outboxReadCount).toBe(1);

  // Repeated ensureHydrated() after initial load MUST NOT re-read storage.
  await Promise.all([store.ensureHydrated(), store.ensureHydrated()]);
  expect(keysReadCount).toBe(1);
  expect(outboxReadCount).toBe(1);

  // Explicit reloadFromStorage() still performs a fresh read.
  await store.reloadFromStorage();
  expect(keysReadCount).toBe(2);
  expect(outboxReadCount).toBe(2);

  // Sync completion subscriber callback still triggers a storage reload and updates litCount.
  const syncRes = await syncClient.syncNow();
  expect(syncRes.ok).toBe(true);
  await store.flushPendingWrites();
  expect(store.litCount()).toBe(2);
  expect(keysReadCount).toBeGreaterThanOrEqual(3);

  unmount();
  store.dispose();
  vp.dispose();
});
