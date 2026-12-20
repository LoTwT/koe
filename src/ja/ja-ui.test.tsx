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
  JA_KANA_GROUPS,
  JA_SEION_KANA,
  type JaKanaGroup,
} from "./kana-manifest.ts";
import {
  JA_KANA_COLUMNS,
  advanceQuizSession,
  buildJaColumnQuizRound,
  createQuizRound,
  getJaColumnKana,
  selectRandomQuizTargets,
  submitQuizAnswer,
} from "./ja-quiz.ts";
import {
  JA_ROW_PROGRESS_STORAGE_KEY,
  createJaStore,
} from "./ja-store.ts";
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

  // Selected kana panel shows romaji & mnemonic hint for 'い' and projects status '熟悉中'
  const allText = app.texts().join(" ");
  expect(allText).toContain("短促清脆发“衣”");
  expect(allText).toContain("熟悉中");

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
  expect(mobile.texts().join(" ")).toContain("熟悉中");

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

  // 2. Desktop: Space replays selected kana ('あ') on chart, then shrink to 899px -> stops audio and chart does NOT show '清音播音中'
  const desktop = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1180,
    height: 800,
    colorScheme: "light",
  });

  await desktop.waitUntil(() => desktop.shows("id:ja-desktop-stage"));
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

  // Q1 (target in あ行): intentionally select WRONG option -> Q5 Scheme A Amber feedback + requeue 1x
  const q1 = expectedRound.questions[0];
  expect(q1.target.group).toBe("a");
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

  // Q2..Q5: turn ON Silent / Hint toggle on a non-seeded kana so hint_used: true is verified
  // while the non-missed box-2 seeded kana answers cleanly without hint and lights up (box 2 -> 3).
  const seededIds = new Set(seededSnapshots.map((snap) => snap.entity_id));
  const hintStep = expectedRound.questions.findIndex(
    (q, idx) => idx >= 1 && idx <= 4 && !seededIds.has(q.target.id),
  );
  expect(hintStep).toBeGreaterThanOrEqual(1);

  for (let step = 1; step <= 4; step += 1) {
    const q = expectedRound.questions[step];
    expect(q.target.group).toBe("a");
    const useHint = step === hintStep;
    if (useHint) {
      const openCountBeforeMute = app
        .audio()
        .filter((c) => c.command === "open").length;
      await app.press("id:ja-quiz-hint-toggle");
      expect(app.shows("id:ja-quiz-hint-box")).toBe(true);
      expect(app.texts().join(" ")).toContain(`读音提示：${q.target.romaji}`);
      await app.press("id:ja-quiz-replay-btn");
      expect(app.audio().filter((c) => c.command === "open").length).toBe(
        openCountBeforeMute,
      );
    }

    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitUntil(() => app.shows("id:ja-quiz-next-btn"));
    expectedRound = submitQuizAnswer(expectedRound, rightIdx, useHint, rng).session;
    expectedRound = advanceQuizSession(expectedRound, mirroredState);
    if (useHint) {
      await app.press("id:ja-quiz-hint-toggle");
    }
    await app.press("id:ja-quiz-next-btn");
  }

  // Q6 (requeued retry of q1.target!): miss again -> verify max-1 retry cap AND R7 pill says '轻提示 · 已复现' (NOT '稍后复现')
  expect(app.shows("id:ja-quiz-retry-badge")).toBe(true);
  expect(app.texts()).toContain("第 6 / 6 题");

  const q6 = expectedRound.questions[5];
  expect(q6.isRetry).toBe(true);
  expect(q6.target.id).toBe(q1.target.id);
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
  expect(
    outbox[hintStep].kind === "ja_kana_quiz" && outbox[hintStep].payload.hint_used,
  ).toBe(true);

  const expectedNewlyLit = seededSnapshots.filter(
    (snap) => snap.entity_id !== q1.target.id,
  ).length;
  const completeText = app.texts().join(" ");
  expect(completeText).toContain("本局练习 6 题");
  expect(completeText).toContain(`又点亮 ${expectedNewlyLit} 个平假名`);
  expect(completeText).toContain("本行需全部答对才能解锁下一行");
  expect(completeText).toContain("再练あ行");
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

test("Desktop-JA (>=900px) + R4: 248px isolated sidebar, single main stage, view-isolated Space/1-4/Enter shortcuts, drawer-open blocking, close restore, and EN switch cleanup", async () => {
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
    width: 1120,
    height: 800,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.shows("id:ja-desktop-stage"));
  expect(app.shows("id:ja-sidebar-extra")).toBe(true);
  expect(app.shows("id:ja-sidebar-quick-quiz-btn")).toBe(false);
  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.shows("id:ja-quiz-view")).toBe(false);
  expect(app.shows("id:ja-topbar-hint")).toBe(true);
  expect(app.layout("id:desktop-sidebar")?.width).toBe(248);

  const desktopText = app.texts().join(" ");
  expect(desktopText).toContain("2 / 46");
  expect(desktopText).toContain("Space 重播当前假名");
  expect(desktopText).toContain("练习あ行");
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(desktopText).not.toContain(forbidden);
  }

  // Chart-mode shortcut isolation: 1-4 and Enter do NOT start or submit quiz; Space replays selected kana
  await app.keyboard.press("1");
  await app.keyboard.press("enter");
  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.shows("id:ja-quiz-view")).toBe(false);
  expect(readPersistedOutbox(app.storage()).length).toBe(0);

  await app.keyboard.press("space");
  await app.waitUntil(() => app.audio().some((c) => c.command === "open"));

  // Enter spoiler-free quiz via single primary CTA
  await app.press("id:ja-primary-drill-btn");
  await app.waitUntil(() => app.shows("id:ja-quiz-view"));
  expect(app.shows("id:ja-kana-grid")).toBe(false);
  expect(app.shows("id:ja-spoiler-free-chip")).toBe(true);

  // R4 Scenario 1: Open SettingsDrawer WITHOUT focusing any input -> pressing 1/Space/Enter MUST NOT submit background quiz!
  await app.press("id:settings-open-button");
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
  expect(q1.target.group).toBe("a");
  const rightKeyQ1 = String(
    q1.options.findIndex((o) => o.id === q1.target.id) + 1,
  );
  await app.keyboard.press(rightKeyQ1);
  await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));
  await app.waitUntil(() => readPersistedOutbox(app.storage()).length === 1);
  expectedRound = submitQuizAnswer(
    expectedRound,
    Number(rightKeyQ1) - 1,
    false,
    rng,
  ).session;
  expectedRound = advanceQuizSession(expectedRound, mirroredState);

  // Enter advances to Q2
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:ja-quiz-feedback"));
  expect(app.texts()).toContain("第 2 / 5 题");

  // Complete Q2..Q5 via keyboard (and press Space on an asset-backed question to verify replay)
  let verifiedSpaceReplay = false;
  for (let step = 1; step < 5; step += 1) {
    const q = expectedRound.questions[step];
    if (!verifiedSpaceReplay && q.target.id !== "ja:kana:u") {
      const openCountBeforeSpace = app
        .audio()
        .filter((c) => c.command === "open").length;
      await app.keyboard.press("space");
      await app.waitUntil(
        () =>
          app.audio().filter((c) => c.command === "open").length >
          openCountBeforeSpace,
      );
      verifiedSpaceReplay = true;
    }
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.keyboard.press(String(rightIdx + 1));
    await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));
    expectedRound = submitQuizAnswer(expectedRound, rightIdx, false, rng).session;
    expectedRound = advanceQuizSession(expectedRound, mirroredState);
    await app.keyboard.press("enter");
  }
  expect(verifiedSpaceReplay).toBe(true);
  await app.waitUntil(() => app.shows("id:ja-complete-view"));
  await app.waitUntil(() => app.texts().includes("3 / 46"));
  expect(app.shows("id:ja-kana-grid")).toBe(false);
  expect(app.texts().join(" ")).toContain("あ行 全对过关");
  expect(app.texts().join(" ")).toContain("练习か行");

  // Pressing Enter on JA-3 advances to the next row (か行)
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.shows("id:ja-quiz-view"));
  expect(app.texts()).toContain("第 1 / 5 题");
  expect(app.texts().join(" ")).toContain("按行练习 · か行");

  // Return to chart via desktop shortcut footer button
  await app.press("id:ja-quiz-back-btn");
  await app.waitUntil(() => app.shows("id:ja-kana-grid"));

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

test("PR-C5 row drill: missed a-row stays on a-row until perfect clear, then advances to ka-row", async () => {
  const emptyState = new Map<string, JaKanaState>();
  const rng = makeHarnessRng();
  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  await app.waitUntil(() => app.shows("id:ja-start-quiz-btn"));
  expect(app.shows("id:ja-mode-random")).toBe(false);
  expect(app.texts().join(" ")).toContain("あ行 · 0/10 行已过关");

  // Round 1: あ行 with 1 miss -> must NOT clear あ行
  let round1 = createQuizRound(emptyState, {
    roundId: 1,
    mode: "row",
    rowGroup: "a",
    rng,
  });
  await app.press("id:ja-start-quiz-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts().join(" ")).toContain("按行练习 · あ行");

  // Miss Q1 -> requeued as Q6
  const wrongQ1 = round1.questions[0].options.findIndex(
    (o) => o.id !== round1.questions[0].target.id,
  );
  await app.press(`id:ja-quiz-option-${wrongQ1}`);
  await app.waitFor("id:ja-quiz-next-btn");
  round1 = submitQuizAnswer(round1, wrongQ1, false, rng).session;
  round1 = advanceQuizSession(round1, emptyState);
  await app.press("id:ja-quiz-next-btn");

  // Answer Q2..Q6 (including retry) correctly -> still NOT perfect because wrongCountInRound === 1
  for (let i = 1; i < round1.questions.length; i += 1) {
    const q = round1.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitFor("id:ja-quiz-next-btn");
    round1 = submitQuizAnswer(round1, rightIdx, false, rng).session;
    round1 = advanceQuizSession(round1, emptyState);
    await app.press("id:ja-quiz-next-btn");
  }

  await app.waitFor("id:ja-complete-view");
  const r1Complete = app.texts().join(" ");
  expect(r1Complete).toContain("本行需全部答对才能解锁下一行");
  expect(r1Complete).toContain("再练あ行");
  expect(r1Complete).not.toContain("あ行 全对过关");
  const rawAfterMiss = app.storage()[JA_ROW_PROGRESS_STORAGE_KEY];
  if (rawAfterMiss !== undefined) {
    expect(JSON.parse(rawAfterMiss).clearedRows).toEqual([]);
  }

  // Round 2: pressing 再练あ行 stays on あ行; answering all 5 right clears あ行!
  let round2 = createQuizRound(emptyState, {
    roundId: 2,
    mode: "row",
    rowGroup: "a",
    rng,
  });
  await app.press("id:ja-complete-again-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts().join(" ")).toContain("按行练习 · あ行");

  for (let i = 0; i < 5; i += 1) {
    const q = round2.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitFor("id:ja-quiz-next-btn");
    round2 = submitQuizAnswer(round2, rightIdx, false, rng).session;
    round2 = advanceQuizSession(round2, emptyState);
    await app.press("id:ja-quiz-next-btn");
  }

  await app.waitFor("id:ja-complete-view");
  const r2Complete = app.texts().join(" ");
  expect(r2Complete).toContain("あ行 全对过关");
  expect(r2Complete).toContain("练习か行");
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(r2Complete).not.toContain(forbidden);
  }

  await app.waitUntil(
    () => app.storage()[JA_ROW_PROGRESS_STORAGE_KEY] !== undefined,
  );
  expect(
    JSON.parse(app.storage()[JA_ROW_PROGRESS_STORAGE_KEY]).clearedRows,
  ).toEqual(["a"]);

  // Round 3: pressing 练习か行 advances cleanly to か行
  await app.press("id:ja-complete-again-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts().join(" ")).toContain("按行练习 · か行");
  expect(app.texts()).toContain("第 1 / 5 题");
});

test("PR-C5 3-sound rows (ya/wa) and random mode lock -> unlock after 10/10 -> free random/row switching & multi-row draw", async () => {
  const emptyState = new Map<string, JaKanaState>();

  // 1. Pure checks: ya & wa produce strictly 3 questions; selectRandomQuizTargets spans multiple rows even on degenerate RNG
  const yaRound = createQuizRound(emptyState, {
    mode: "row",
    rowGroup: "ya",
    rng: makeHarnessRng(),
  });
  expect(yaRound.questions.length).toBe(3);
  expect(new Set(yaRound.targets.map((t) => t.kana))).toEqual(
    new Set(["や", "ゆ", "よ"]),
  );

  const waRound = createQuizRound(emptyState, {
    mode: "row",
    rowGroup: "wa",
    rng: makeHarnessRng(),
  });
  expect(waRound.questions.length).toBe(3);
  expect(new Set(waRound.targets.map((t) => t.kana))).toEqual(
    new Set(["わ", "ん", "を"]),
  );

  const randomFromZero = selectRandomQuizTargets(emptyState, 5, () => 0);
  expect(randomFromZero.length).toBe(5);
  expect(new Set(randomFromZero.map((k) => k.id)).size).toBe(5);
  expect(new Set(randomFromZero.map((k) => k.group)).size).toBeGreaterThanOrEqual(
    3,
  );

  const randomFromRng = selectRandomQuizTargets(
    emptyState,
    5,
    makeHarnessRng(),
  );
  expect(randomFromRng.length).toBe(5);
  expect(new Set(randomFromRng.map((k) => k.id)).size).toBe(5);
  expect(new Set(randomFromRng.map((k) => k.group)).size).toBeGreaterThanOrEqual(
    3,
  );

  // 2. Store lock check before all 10 rows cleared: random requests safely fall back to "row"
  const lockBackend = createMemoryBackend();
  const lockStorage = createKoeStorage({ backend: lockBackend });
  const lockSync = createSyncClient({ storage: lockStorage });
  const lockVp = createVoicePlayer();
  const lockStore = createJaStore({
    storage: lockStorage,
    syncClient: lockSync,
    voicePlayer: lockVp,
    rng: makeHarnessRng(),
  });
  await lockStore.hydrate();
  expect(lockStore.allRowsCleared()).toBe(false);
  expect(lockStore.setQuizMode("random")).toBe(false);
  expect(lockStore.quizMode()).toBe("row");
  const fallbackRound = lockStore.startQuizRound({
    mode: "random",
    autoPlay: false,
  });
  expect(fallbackRound.mode).toBe("row");
  expect(fallbackRound.rowGroup).toBe("a");
  lockStore.dispose();
  lockVp.dispose();

  // 3. UI E2E: pre-seed 9/10 rows cleared (a..ra), clear final 3-sound わ行 -> unlocks random mode -> switch random <-> row
  const firstNineRows: readonly JaKanaGroup[] = JA_KANA_GROUPS.slice(0, 9);
  const seededStorage: Record<string, string> = {
    [JA_ROW_PROGRESS_STORAGE_KEY]: JSON.stringify({
      schemaVersion: 1,
      clearedRows: firstNineRows,
      preferredMode: "row",
    }),
  };

  const rng = makeHarnessRng();
  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.texts().join(" ").includes("わ行 · 9/10 行已过关"));
  // Random mode toggle MUST stay locked/hidden while only 9/10 rows are cleared
  expect(app.shows("id:ja-mode-random")).toBe(false);

  // Start final 3-sound わ行 round
  let finalRow = createQuizRound(emptyState, {
    roundId: 1,
    mode: "row",
    rowGroup: "wa",
    clearedRows: firstNineRows,
    rng,
  });
  await app.press("id:ja-start-quiz-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts()).toContain("第 1 / 3 题");
  expect(app.texts().join(" ")).toContain("按行练习 · わ行");

  for (let i = 0; i < 3; i += 1) {
    const q = finalRow.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitFor("id:ja-quiz-next-btn");
    finalRow = submitQuizAnswer(finalRow, rightIdx, false, rng).session;
    finalRow = advanceQuizSession(finalRow, emptyState, {
      clearedRowsBefore: firstNineRows,
    });
    await app.press("id:ja-quiz-next-btn");
  }

  await app.waitFor("id:ja-complete-view");
  const unlockText = app.texts().join(" ");
  expect(unlockText).toContain("全部 10 行清音已过关");
  expect(unlockText).toContain("开始随机练习");
  expect(app.shows("id:ja-mode-random")).toBe(true);
  expect(app.shows("id:ja-mode-row")).toBe(true);

  // Enter random 5-sound mode via primary CTA
  let randomRound = createQuizRound(emptyState, {
    roundId: 2,
    mode: "random",
    clearedRows: JA_KANA_GROUPS,
    rng,
  });
  expect(randomRound.mode).toBe("random");
  expect(randomRound.rowGroup).toBeNull();
  expect(new Set(randomRound.targets.map((t) => t.group)).size).toBeGreaterThanOrEqual(
    3,
  );

  await app.press("id:ja-complete-again-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts()).toContain("第 1 / 5 题");
  expect(app.texts().join(" ")).toContain("全表随机练习");

  for (let i = 0; i < 5; i += 1) {
    const q = randomRound.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitFor("id:ja-quiz-next-btn");
    randomRound = submitQuizAnswer(randomRound, rightIdx, false, rng).session;
    randomRound = advanceQuizSession(randomRound, emptyState, {
      clearedRowsBefore: JA_KANA_GROUPS,
    });
    await app.press("id:ja-quiz-next-btn");
  }

  await app.waitFor("id:ja-complete-view");
  const randomCompleteText = app.texts().join(" ");
  expect(randomCompleteText).toContain("随机练习 · 全部听准");
  expect(randomCompleteText).toContain("再来一轮随机");

  // Switch from random to 按行复习, pick さ行, then switch back to 随机练习
  await app.press("id:ja-mode-row");
  await app.waitFor("id:ja-row-selector");
  expect(app.shows("id:ja-row-pick-sa")).toBe(true);
  await app.press("id:ja-row-pick-sa");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("定向复习 さ行"),
  );
  await app.press("id:ja-mode-random");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("全表随机练习"),
  );

  const finalScreenText = app.texts().join(" ");
  for (const forbidden of FORBIDDEN_ANXIETY_AND_EN_TERMS) {
    expect(finalScreenText).not.toContain(forbidden);
  }
});

test("PR-C5 persistence: cold-start all-lit baseline, clearedRows restart survival, corrupt JSON recovery, and quota/IO failure safety", async () => {
  // 1a. Cold-start legacy/cross-device baseline: when ja:row_progress is missing and no local quiz
  // activity occurred, authoritative all-lit snapshots (か行) hydrate as initial cleared baseline.
  const legacyBackend = createMemoryBackend();
  const legacyStorage = createKoeStorage({ backend: legacyBackend });
  const legacySync = createSyncClient({ storage: legacyStorage });
  const vp = createVoicePlayer();

  const kaKana = JA_SEION_KANA.filter((entry) => entry.group === "ka");
  await legacyStorage.putSnapshots(
    kaKana.map((entry, idx) => makeJaSnapshot(entry.id, 3, 20 + idx)),
  );
  const legacyStore = createJaStore({
    storage: legacyStorage,
    syncClient: legacySync,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await legacyStore.hydrate();
  expect(legacyStore.isRowCleared("ka")).toBe(true);
  expect(legacyStore.clearedRowCount()).toBe(1);
  expect(legacyStore.nextUnclearedRow()).toBe("a");
  legacyStore.dispose();

  // 1b. Perfect row clear persists across relaunch, and once ja:row_progress exists,
  // external lit snapshots do not silently bypass row-clear tracking.
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });

  const store1 = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await store1.hydrate();

  const r1 = store1.startQuizRound({ mode: "row", rowGroup: "ya", autoPlay: false });
  expect(r1.questions.length).toBe(3);
  for (let i = 0; i < 3; i += 1) {
    const q = store1.quizSession()!.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await store1.answerQuizOption(rightIdx);
    await store1.advanceQuiz({ autoPlay: false });
  }
  expect(store1.isRowCleared("ya")).toBe(true);
  expect(store1.clearedRowCount()).toBe(1);

  // Relaunch a brand-new JaStore on the same storage
  const store2 = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await store2.hydrate();
  expect(store2.isRowCleared("ya")).toBe(true);
  expect(store2.clearedRowCount()).toBe(1);
  expect(store2.nextUnclearedRow()).toBe("a");

  store1.dispose();
  store2.dispose();

  // 2. Corrupt JSON in ja:row_progress degrades safely to empty without crashing
  await backend.setItem(JA_ROW_PROGRESS_STORAGE_KEY, "{not-valid-json");
  const corruptStore = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await corruptStore.hydrate();
  expect(corruptStore.hydrated()).toBe(true);
  expect(corruptStore.clearedRowCount()).toBe(0);
  corruptStore.dispose();

  // 3. Quota error AND non-quota I/O error on ja:row_progress never crash hydrate/advance/setQuizMode
  let throwIoOnRead = true;
  let failWriteMode: "quota" | "io" = "quota";
  const hostileMap = new Map<string, string>();
  const hostileBackend: StorageBackend = {
    async getItem(key) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY && throwIoOnRead) {
        throw new Error("EIO: simulated read error");
      }
      return hostileMap.has(key) ? hostileMap.get(key)! : null;
    },
    async setItem(key, value) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY) {
        if (failWriteMode === "quota") {
          throw new StorageQuotaError(key, value.length);
        }
        throw new Error("EIO: simulated write error");
      }
      hostileMap.set(key, value);
    },
    async removeItem(key) {
      hostileMap.delete(key);
    },
    async keys() {
      return Array.from(hostileMap.keys());
    },
    async clear() {
      hostileMap.clear();
    },
  };
  const hostileStorage = createKoeStorage({ backend: hostileBackend });
  const hostileSync = createSyncClient({ storage: hostileStorage });
  const hostileStore = createJaStore({
    storage: hostileStorage,
    syncClient: hostileSync,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });

  await hostileStore.hydrate();
  expect(hostileStore.hydrated()).toBe(true);
  throwIoOnRead = false;

  // Clear や行 under quota failure on ja:row_progress -> completes cleanly without crashing
  hostileStore.startQuizRound({ mode: "row", rowGroup: "ya", autoPlay: false });
  for (let i = 0; i < 3; i += 1) {
    const q = hostileStore.quizSession()!.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await hostileStore.answerQuizOption(rightIdx);
    await hostileStore.advanceQuiz({ autoPlay: false });
  }
  expect(hostileStore.quizSession()?.phase).toBe("complete");
  expect(hostileStore.isRowCleared("ya")).toBe(true);

  // Clear わ行 under non-quota EIO write failure -> also completes cleanly without crashing
  failWriteMode = "io";
  hostileStore.startQuizRound({ mode: "row", rowGroup: "wa", autoPlay: false });
  for (let i = 0; i < 3; i += 1) {
    const q = hostileStore.quizSession()!.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await hostileStore.answerQuizOption(rightIdx);
    await hostileStore.advanceQuiz({ autoPlay: false });
  }
  expect(hostileStore.quizSession()?.phase).toBe("complete");
  expect(hostileStore.isRowCleared("wa")).toBe(true);

  hostileStore.dispose();
  vp.dispose();
});

test("PR-C5 R1 regression: 3 consecutive missed a-row rounds light up all 5 kana yet never clear a-row or advance to ka-row", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const vp = createVoicePlayer();

  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await store.hydrate();
  expect(store.hintMode()).toBe(false);

  // Astra's exact R1 repro: 3 consecutive a-row rounds, each missing exactly 1 kana
  // (round 1 miss あ, round 2 miss い, round 3 miss あ) while getting all other items + retries right.
  const missedTargetsByRound = ["ja:kana:a", "ja:kana:i", "ja:kana:a"] as const;
  for (const missId of missedTargetsByRound) {
    const round = store.startQuizRound({ autoPlay: false });
    expect(round.mode).toBe("row");
    expect(round.rowGroup).toBe("a");

    let missedOnce = false;
    while (store.quizSession()?.phase === "question") {
      const session = store.quizSession()!;
      const q = session.questions[session.currentIndex];
      const shouldMiss = !missedOnce && !q.isRetry && q.target.id === missId;
      const optionIdx = shouldMiss
        ? q.options.findIndex((o) => o.id !== q.target.id)
        : q.options.findIndex((o) => o.id === q.target.id);
      if (shouldMiss) {
        missedOnce = true;
      }
      await store.answerQuizOption(optionIdx);
      await store.advanceQuiz({ autoPlay: false });
    }

    expect(missedOnce).toBe(true);
    const completed = store.quizSession();
    expect(completed?.phase).toBe("complete");
    expect(completed?.summary?.wrongCountInRound).toBe(1);
    expect(completed?.summary?.perfectRound).toBe(false);
    expect(completed?.summary?.rowNewlyCleared).toBe(false);
    expect(store.isRowCleared("a")).toBe(false);
  }

  // Even when all 5 kana in あ行 have accumulated Leitner box >= 3 ("lit"),
  // あ行 MUST NOT be cleared because no round finished with wrongCountInRound === 0!
  const aRowKana = JA_SEION_KANA.filter((k) => k.group === "a");
  // Confirm at least 3+ kana (and after 1 more missed round on い, all 5) are lit without clearing a-row:
  const round4 = store.startQuizRound({ autoPlay: false });
  expect(round4.rowGroup).toBe("a");
  let missedR4 = false;
  while (store.quizSession()?.phase === "question") {
    const session = store.quizSession()!;
    const q = session.questions[session.currentIndex];
    const shouldMiss = !missedR4 && !q.isRetry && q.target.id === "ja:kana:u";
    const idx = shouldMiss
      ? q.options.findIndex((o) => o.id !== q.target.id)
      : q.options.findIndex((o) => o.id === q.target.id);
    if (shouldMiss) missedR4 = true;
    await store.answerQuizOption(idx);
    await store.advanceQuiz({ autoPlay: false });
  }
  expect(aRowKana.every((k) => store.getKanaState(k.id).status === "lit")).toBe(
    true,
  );
  expect(store.litCount()).toBe(5);
  expect(store.isRowCleared("a")).toBe(false);
  expect(store.clearedRowCount()).toBe(0);
  expect(store.nextUnclearedRow()).toBe("a");

  // Return to chart, reloadFromStorage, simulate synced all-lit snapshots, and relaunch -> STILL あ行!
  store.returnToChart();
  await storage.putSnapshots(
    aRowKana.map((entry, idx) => makeJaSnapshot(entry.id, 3, 50 + idx)),
  );
  await store.reloadFromStorage();
  expect(store.isRowCleared("a")).toBe(false);

  const reopenedRound = store.startQuizRound({ autoPlay: false });
  expect(reopenedRound.mode).toBe("row");
  expect(reopenedRound.rowGroup).toBe("a");

  const relaunched = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await relaunched.hydrate();
  expect(relaunched.litCount()).toBe(5);
  expect(relaunched.isRowCleared("a")).toBe(false);
  expect(relaunched.nextUnclearedRow()).toBe("a");

  store.dispose();
  relaunched.dispose();
  vp.dispose();
});

test("PR-C5 R2 regression: initial EIO on ja:row_progress read preserves disk history on recovery and aborts write if EIO persists", async () => {
  // Part A: Initial EIO -> recovers before write -> perfect a-row merges and keeps ["a","ka","sa"]
  const mapA = new Map<string, string>([
    [
      JA_ROW_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        clearedRows: ["a", "ka", "sa"],
        preferredMode: "row",
      }),
    ],
  ]);
  let rowProgressReadCountA = 0;
  const backendA: StorageBackend = {
    async getItem(key) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY) {
        rowProgressReadCountA += 1;
        if (rowProgressReadCountA === 1) {
          throw new Error("EIO: transient initial read failure");
        }
      }
      return mapA.has(key) ? mapA.get(key)! : null;
    },
    async setItem(key, value) {
      mapA.set(key, value);
    },
    async removeItem(key) {
      mapA.delete(key);
    },
    async keys() {
      return Array.from(mapA.keys());
    },
    async clear() {
      mapA.clear();
    },
  };

  const storageA = createKoeStorage({ backend: backendA });
  const syncA = createSyncClient({ storage: storageA });
  const vp = createVoicePlayer();
  const storeA = createJaStore({
    storage: storageA,
    syncClient: syncA,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });

  await storeA.ensureHydrated();
  expect(storeA.hydrated()).toBe(true);
  expect(rowProgressReadCountA).toBe(1);

  // Complete a perfect あ行 round after transient EIO clears -> MUST merge disk ["a","ka","sa"], NOT overwrite with ["a"]!
  storeA.startQuizRound({ mode: "row", rowGroup: "a", autoPlay: false });
  while (storeA.quizSession()?.phase === "question") {
    const session = storeA.quizSession()!;
    const q = session.questions[session.currentIndex];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await storeA.answerQuizOption(rightIdx);
    await storeA.advanceQuiz({ autoPlay: false });
  }
  await storeA.flushPendingWrites();

  const savedA = JSON.parse(mapA.get(JA_ROW_PROGRESS_STORAGE_KEY) ?? "{}");
  expect(savedA.clearedRows).toEqual(["a", "ka", "sa"]);
  expect(storeA.isRowCleared("a")).toBe(true);
  expect(storeA.isRowCleared("ka")).toBe(true);
  expect(storeA.isRowCleared("sa")).toBe(true);
  storeA.dispose();

  // Part B: Persistent EIO on ja:row_progress reads -> write MUST abort without touching disk!
  const originalPayload = JSON.stringify({
    schemaVersion: 1,
    clearedRows: ["a", "ka", "sa"],
    preferredMode: "row",
  });
  const mapB = new Map<string, string>([
    [JA_ROW_PROGRESS_STORAGE_KEY, originalPayload],
  ]);
  let rowProgressWriteAttemptsB = 0;
  const backendB: StorageBackend = {
    async getItem(key) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY) {
        throw new Error("EIO: persistent read failure");
      }
      return mapB.has(key) ? mapB.get(key)! : null;
    },
    async setItem(key, value) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY) {
        rowProgressWriteAttemptsB += 1;
      }
      mapB.set(key, value);
    },
    async removeItem(key) {
      mapB.delete(key);
    },
    async keys() {
      return Array.from(mapB.keys());
    },
    async clear() {
      mapB.clear();
    },
  };

  const storageB = createKoeStorage({ backend: backendB });
  const syncB = createSyncClient({ storage: storageB });
  const storeB = createJaStore({
    storage: storageB,
    syncClient: syncB,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await storeB.ensureHydrated();

  storeB.startQuizRound({ mode: "row", rowGroup: "ya", autoPlay: false });
  while (storeB.quizSession()?.phase === "question") {
    const session = storeB.quizSession()!;
    const q = session.questions[session.currentIndex];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await storeB.answerQuizOption(rightIdx);
    await storeB.advanceQuiz({ autoPlay: false });
  }
  await storeB.flushPendingWrites();

  // Write was aborted; disk still preserves untouched ["a","ka","sa"] while in-memory session stays usable.
  expect(rowProgressWriteAttemptsB).toBe(0);
  expect(mapB.get(JA_ROW_PROGRESS_STORAGE_KEY)).toBe(originalPayload);
  expect(storeB.isRowCleared("ya")).toBe(true);

  storeB.dispose();
  vp.dispose();
});

test("PR-C5 R3 regression: 360x640 mobile exit unfinished row drill -> pick another row keeps chart highlight, copy, and next drill 100% consistent", async () => {
  const seededStorage: Record<string, string> = {
    [JA_ROW_PROGRESS_STORAGE_KEY]: JSON.stringify({
      schemaVersion: 1,
      clearedRows: JA_KANA_GROUPS,
      preferredMode: "row",
      selectedRowGroup: "a",
    }),
  };

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 360,
    height: 640,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() => app.shows("id:ja-row-selector"));

  // 1. Pick あ行, start drill, and exit via 返回图鉴 without finishing
  await app.press("id:ja-row-pick-a");
  await app.waitUntil(() => app.texts().join(" ").includes("已选 あ行"));
  await app.press("id:ja-start-quiz-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts().join(" ")).toContain("定向复习 あ行");

  await app.press("id:ja-quiz-back-btn");
  await app.waitFor("id:ja-row-selector");

  // 2. Tap か行 on the chart row selector
  await app.press("id:ja-row-pick-ka");
  await app.waitUntil(() => app.texts().join(" ").includes("已选 か行"));

  // 3. Verify highlight, copy, and primary button all agree on か行 (NOT stale あ行)
  const chartText = app.texts().join(" ");
  expect(chartText).toContain("已选 か行（共 5 音）");
  expect(chartText).toContain("练习か行");
  expect(chartText).not.toContain("已选 あ行");
  expect(app.viewStyle("id:ja-row-pick-ka")?.borderColors?.[0]?.toLowerCase()).toBe(
    "#66569dff",
  );
  expect(app.viewStyle("id:ja-row-pick-a")?.borderColors?.[0]?.toLowerCase()).not.toBe(
    "#66569dff",
  );

  // 4. Press start -> enters か行, 100% matching the chart selection
  await app.press("id:ja-start-quiz-btn");
  await app.waitFor("id:ja-quiz-view");
  expect(app.texts().join(" ")).toContain("定向复习 か行");
});

test("PR-C5 R4 regression: EIO on ja:row_progress write prevents reloadFromStorage() from rolling back in-memory quizMode and flushes on next writable save", async () => {
  const map = new Map<string, string>([
    [
      JA_ROW_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        clearedRows: JA_KANA_GROUPS,
        preferredMode: "random",
      }),
    ],
  ]);
  let failRowProgressWrite = false;
  const backend: StorageBackend = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY && failRowProgressWrite) {
        throw new Error("EIO: simulated row-progress write failure");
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
    rng: makeHarnessRng(),
  });

  await store.hydrate();
  expect(store.allRowsCleared()).toBe(true);
  expect(store.quizMode()).toBe("random");

  // Arm write EIO, switch to "row" and start round -> write fails, in-memory mode & session stay "row"
  failRowProgressWrite = true;
  expect(store.setQuizMode("row", { startRound: true })).toBe(true);
  await store.flushPendingWrites();
  expect(store.quizMode()).toBe("row");
  expect(store.quizSession()?.mode).toBe("row");
  // Disk still has stale "random"
  expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).preferredMode).toBe(
    "random",
  );

  // reloadFromStorage() (e.g. SyncClient refresh) MUST NOT roll back quizMode to "random"!
  await store.reloadFromStorage();
  expect(store.quizMode()).toBe("row");
  expect(store.quizSession()?.mode).toBe("row");

  // Once storage becomes writable again, next row-progress save flushes "row" cleanly to disk
  failRowProgressWrite = false;
  store.selectRowForDrill("sa");
  await store.flushPendingWrites();
  const persistedAfterRecovery = JSON.parse(
    map.get(JA_ROW_PROGRESS_STORAGE_KEY)!,
  );
  expect(persistedAfterRecovery.preferredMode).toBe("row");
  expect(persistedAfterRecovery.selectedRowGroup).toBe("sa");

  store.dispose();
  vp.dispose();
});

test("PR-C5 N1 regression: repeated mid-round exits (4/5 answers x 6 rounds) accumulate 5 lit kana yet never trigger legacy row clear after sync & restart", async () => {
  const map = new Map<string, string>();
  let failFirstBaselineWrite = true;
  const backend: StorageBackend = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY && failFirstBaselineWrite) {
        failFirstBaselineWrite = false;
        throw new Error("EIO: transient first baseline write failure");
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
    rng: makeHarnessRng(),
  });
  await store.hydrate();

  // Repeat 6 rounds of あ行, answering ONLY the first 4 questions correctly and exiting via returnToChart() before Q5.
  for (let roundIdx = 0; roundIdx < 6; roundIdx += 1) {
    const round = store.startQuizRound({ autoPlay: false });
    expect(round.mode).toBe("row");
    expect(round.rowGroup).toBe("a");
    for (let step = 0; step < 4; step += 1) {
      const session = store.quizSession()!;
      const q = session.questions[session.currentIndex];
      const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
      await store.answerQuizOption(rightIdx);
      if (step < 3) {
        await store.advanceQuiz({ autoPlay: false });
      }
    }
    store.returnToChart();
  }
  await store.flushPendingWrites();

  // All 5 kana of あ行 reached Leitner "lit", yet zero full rounds completed -> あ行 MUST NOT be cleared!
  const aRowKana = JA_SEION_KANA.filter((k) => k.group === "a");
  expect(aRowKana.every((k) => store.getKanaState(k.id).status === "lit")).toBe(
    true,
  );
  expect(store.litCount()).toBe(5);
  expect(store.isRowCleared("a")).toBe(false);
  expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY) ?? "{}").clearedRows).toEqual(
    [],
  );

  // Simulate cloud sync committing all 5 lit snapshots to cards:* and clearing outbox, then relaunch a fresh JaStore.
  await storage.putSnapshots(
    aRowKana.map((entry, idx) => makeJaSnapshot(entry.id, 3, 100 + idx)),
  );
  await storage.writeOutbox([]);

  const relaunched = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await relaunched.hydrate();

  expect(relaunched.litCount()).toBe(5);
  expect(relaunched.isRowCleared("a")).toBe(false);
  expect(relaunched.clearedRowCount()).toBe(0);
  expect(relaunched.nextUnclearedRow()).toBe("a");
  const nextRound = relaunched.startQuizRound({ autoPlay: false });
  expect(nextRound.mode).toBe("row");
  expect(nextRound.rowGroup).toBe("a");

  store.dispose();
  relaunched.dispose();
  vp.dispose();
});

test("PR-C5 N2 regression: EIO recovery before round settlement updates completion summary nextRowGroup and startNextRecommendedRound to ta-row", async () => {
  const vp = createVoicePlayer();

  // Verify BOTH early recovery (right after ensureHydrated) and late recovery (right before final advanceQuiz).
  for (const recoveryMode of ["early", "late"] as const) {
    const map = new Map<string, string>([
      [
        JA_ROW_PROGRESS_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: 1,
          clearedRows: ["a", "ka", "sa"],
          preferredMode: "row",
        }),
      ],
    ]);
    let failRowProgressRead = true;
    const backend: StorageBackend = {
      async getItem(key) {
        if (key === JA_ROW_PROGRESS_STORAGE_KEY && failRowProgressRead) {
          throw new Error("EIO: simulated row-progress read failure");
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
        return Array.from(map.keys());
      },
      async clear() {
        map.clear();
      },
    };

    const storage = createKoeStorage({ backend });
    const syncClient = createSyncClient({ storage });
    const store = createJaStore({
      storage,
      syncClient,
      voicePlayer: vp,
      rng: makeHarnessRng(),
    });

    await store.ensureHydrated();
    if (recoveryMode === "early") {
      failRowProgressRead = false;
    }

    store.startQuizRound({ mode: "row", rowGroup: "a", autoPlay: false });
    for (let step = 0; step < 5; step += 1) {
      const session = store.quizSession()!;
      const q = session.questions[session.currentIndex];
      const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
      await store.answerQuizOption(rightIdx);
      if (recoveryMode === "late" && step === 4) {
        // Recover right before final round settlement!
        failRowProgressRead = false;
      }
      await store.advanceQuiz({ autoPlay: false });
    }
    await store.flushPendingWrites();

    const completed = store.quizSession();
    expect(completed?.phase).toBe("complete");
    expect(completed?.summary?.perfectRound).toBe(true);
    expect(completed?.summary?.nextRowGroup).toBe("ta");
    expect(store.nextUnclearedRow()).toBe("ta");
    expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).clearedRows).toEqual([
      "a",
      "ka",
      "sa",
    ]);

    const recommended = store.startNextRecommendedRound({ autoPlay: false });
    expect(recommended.mode).toBe("row");
    expect(recommended.rowGroup).toBe("ta");

    store.dispose();
  }

  vp.dispose();
});

test("PR-C5 N3 regression: deferred preferredMode after write EIO auto-flushes on normal review round completion and on reloadFromStorage without extra clicks", async () => {
  const vp = createVoicePlayer();

  // Part A: Review round completion flushes dirty preferredMode without any extra clicks
  {
    const map = new Map<string, string>([
      [
        JA_ROW_PROGRESS_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: 1,
          clearedRows: JA_KANA_GROUPS,
          preferredMode: "random",
        }),
      ],
    ]);
    let failRowProgressWrite = false;
    const backend: StorageBackend = {
      async getItem(key) {
        return map.has(key) ? map.get(key)! : null;
      },
      async setItem(key, value) {
        if (key === JA_ROW_PROGRESS_STORAGE_KEY && failRowProgressWrite) {
          throw new Error("EIO: simulated row-progress write failure");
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
    const store = createJaStore({
      storage,
      syncClient,
      voicePlayer: vp,
      rng: makeHarnessRng(),
    });
    await store.hydrate();
    expect(store.quizMode()).toBe("random");

    failRowProgressWrite = true;
    expect(store.setQuizMode("row", { startRound: true })).toBe(true);
    await store.flushPendingWrites();
    await store.reloadFromStorage();
    expect(store.quizMode()).toBe("row");
    expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).preferredMode).toBe(
      "random",
    );

    // Recover write capability, then complete the already-cleared あ行 review round with ZERO extra mode/row clicks
    failRowProgressWrite = false;
    while (store.quizSession()?.phase === "question") {
      const session = store.quizSession()!;
      const q = session.questions[session.currentIndex];
      const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
      await store.answerQuizOption(rightIdx);
      await store.advanceQuiz({ autoPlay: false });
    }
    await store.flushPendingWrites();

    expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).preferredMode).toBe(
      "row",
    );
    store.dispose();
  }

  // Part B: reloadFromStorage() alone flushes dirty preferredMode once storage is writable (zero recursion, zero extra clicks)
  {
    const map = new Map<string, string>([
      [
        JA_ROW_PROGRESS_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: 1,
          clearedRows: JA_KANA_GROUPS,
          preferredMode: "random",
        }),
      ],
    ]);
    let failRowProgressWrite = false;
    let writeCallsAfterRecovery = 0;
    const backend: StorageBackend = {
      async getItem(key) {
        return map.has(key) ? map.get(key)! : null;
      },
      async setItem(key, value) {
        if (key === JA_ROW_PROGRESS_STORAGE_KEY) {
          if (failRowProgressWrite) {
            throw new Error("EIO: simulated row-progress write failure");
          }
          writeCallsAfterRecovery += 1;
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
    const store = createJaStore({
      storage,
      syncClient,
      voicePlayer: vp,
      rng: makeHarnessRng(),
    });
    await store.hydrate();

    failRowProgressWrite = true;
    expect(store.setQuizMode("row", { startRound: true })).toBe(true);
    await store.flushPendingWrites();
    expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).preferredMode).toBe(
      "random",
    );

    failRowProgressWrite = false;
    await store.reloadFromStorage();
    await store.flushPendingWrites();

    expect(store.quizMode()).toBe("row");
    expect(writeCallsAfterRecovery).toBe(1);
    expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).preferredMode).toBe(
      "row",
    );

    // Subsequent reloadFromStorage() after clean flush emits zero redundant writes
    await store.reloadFromStorage();
    expect(writeCallsAfterRecovery).toBe(1);

    store.dispose();
  }

  vp.dispose();
});

test("PR-C5 N4 regression: chart audio playback (kana/word) never writes ja:row_progress baseline and preserves delayed legacy all-lit sync migration", async () => {
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const vp = createVoicePlayer();

  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    assets: {
      "ja/kana/a.m4a": "asset:/ja/kana/a.m4a",
      "ja/kana/i.m4a": "asset:/ja/kana/i.m4a",
      "ja/words/ai.m4a": "asset:/ja/words/ai.m4a",
    },
    rng: makeHarnessRng(),
  });
  await store.hydrate();

  // Chart listening and word playback (no quiz answers submitted) must NOT write ja:row_progress!
  const listenA = await store.selectAndPlayKana("ja:kana:a", "chart");
  expect(listenA.eventResult.ok).toBe(true);
  const listenI = await store.selectAndPlayKana("ja:kana:i", "chart");
  expect(listenI.eventResult.ok).toBe(true);
  await store.playWord("ja:word:ai");
  await store.flushPendingWrites();

  expect(await storage.getRaw(JA_ROW_PROGRESS_STORAGE_KEY)).toBeNull();

  // Later arrival of historical authoritative all-lit snapshots for あ行 cleanly migrates あ行 as cleared!
  const aRowKana = JA_SEION_KANA.filter((k) => k.group === "a");
  await storage.putSnapshots(
    aRowKana.map((entry, idx) => makeJaSnapshot(entry.id, 3, 40 + idx)),
  );
  await store.reloadFromStorage();

  expect(store.isRowCleared("a")).toBe(true);
  expect(store.nextUnclearedRow()).toBe("ka");
  const nextRound = store.startQuizRound({ autoPlay: false });
  expect(nextRound.mode).toBe("row");
  expect(nextRound.rowGroup).toBe("ka");

  store.dispose();
  vp.dispose();
});

test("PR-C5 N5 regression: row-progress EIO recovering only during post-settlement writeback still refreshes summary.nextRowGroup and startNextRecommendedRound to ta-row", async () => {
  const map = new Map<string, string>([
    [
      JA_ROW_PROGRESS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        clearedRows: ["a", "ka", "sa"],
        preferredMode: "row",
      }),
    ],
  ]);

  // Read timeline on ja:row_progress:
  // #1: ensureHydrated() -> EIO
  // #2..#6: Q1..Q5 answerQuizOption() baseline persist retries -> EIO
  // #7: advanceQuiz() pre-summary reconcileUncertainRowProgressSafe() -> EIO
  // #8: post-settlement writeRowProgressSafe() reconcileUncertainRowProgressSafe() -> RECOVERS ["a","ka","sa"]!
  let rowProgressReadAttempts = 0;
  const backend: StorageBackend = {
    async getItem(key) {
      if (key === JA_ROW_PROGRESS_STORAGE_KEY) {
        rowProgressReadAttempts += 1;
        if (rowProgressReadAttempts <= 7) {
          throw new Error(`EIO: simulated read failure #${rowProgressReadAttempts}`);
        }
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
    rng: makeHarnessRng(),
  });

  await store.ensureHydrated();
  expect(rowProgressReadAttempts).toBe(1);

  store.startQuizRound({ mode: "row", rowGroup: "a", autoPlay: false });
  for (let step = 0; step < 5; step += 1) {
    const session = store.quizSession()!;
    const q = session.questions[session.currentIndex];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await store.answerQuizOption(rightIdx);
    await store.advanceQuiz({ autoPlay: false });
  }
  await store.flushPendingWrites();

  // Recovery occurred strictly on attempt #8 inside post-settlement writeRowProgressSafe()
  expect(rowProgressReadAttempts).toBe(8);
  expect(store.nextUnclearedRow()).toBe("ta");
  expect(store.quizSession()?.phase).toBe("complete");
  expect(store.quizSession()?.summary?.nextRowGroup).toBe("ta");
  expect(store.quizSession()?.summary?.allRowsClearedAfter).toBe(false);
  expect(JSON.parse(map.get(JA_ROW_PROGRESS_STORAGE_KEY)!).clearedRows).toEqual([
    "a",
    "ka",
    "sa",
  ]);

  const recommended = store.startNextRecommendedRound({ autoPlay: false });
  expect(recommended.mode).toBe("row");
  expect(recommended.rowGroup).toBe("ta");

  store.dispose();
  vp.dispose();
});

test("PR-C6: buildJaColumnQuizRound covers all 5 columns (u excludes ん -> 9, >5 questions) and updates Leitner box without modifying clearedRows", async () => {
  const emptyState = new Map<string, JaKanaState>();
  const expectedCounts: Record<(typeof JA_KANA_COLUMNS)[number], number> = {
    a: 10,
    i: 8,
    u: 9,
    e: 8,
    o: 10,
  };

  for (const col of JA_KANA_COLUMNS) {
    const colKana = getJaColumnKana(col);
    expect(colKana.length).toBe(expectedCounts[col]);
    expect(colKana.some((k) => k.id === "ja:kana:n" || k.romaji === "n")).toBe(
      false,
    );

    const colIdSet = new Set(colKana.map((k) => k.id));
    const round = buildJaColumnQuizRound(col, emptyState, {
      roundId: 1,
      rng: makeHarnessRng(),
    });
    expect(round.mode).toBe("col");
    expect(round.column).toBe(col);
    expect(round.rowGroup).toBeNull();
    expect(round.questions.length).toBe(expectedCounts[col]);
    expect(round.questions.length).toBeGreaterThan(5);

    for (const q of round.questions) {
      expect(q.options.length).toBe(4);
      expect(new Set(q.options.map((o) => o.id)).size).toBe(4);
      expect(q.options.some((o) => o.id === q.target.id)).toBe(true);
      const distractors = q.options.filter((o) => o.id !== q.target.id);
      const sameColDistractors = distractors.filter((d) => colIdSet.has(d.id));
      const crossColDistractors = distractors.filter((d) => !colIdSet.has(d.id));
      expect(sameColDistractors.length).toBe(2);
      expect(crossColDistractors.length).toBe(1);
    }
  }

  // Store-level verification: completing an entire u-column drill (9 questions, 100% perfect)
  // writes ja_kana_quiz outbox events & advances Leitner box, while NEVER modifying clearedRows!
  const backend = createMemoryBackend();
  await backend.setItem(
    JA_ROW_PROGRESS_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: 1,
      clearedRows: ["a"],
      preferredMode: "row",
    }),
  );
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const vp = createVoicePlayer();
  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    rng: makeHarnessRng(),
  });
  await store.ensureHydrated();

  store.toggleAxisColumn("u");
  const colSession = store.startPrimaryDrill({ autoPlay: false });
  expect(colSession.mode).toBe("col");
  expect(colSession.column).toBe("u");
  expect(colSession.questions.length).toBe(9);

  while (store.quizSession()?.phase === "question") {
    const cur = store.quizSession()!;
    const q = cur.questions[cur.currentIndex];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    const res = await store.answerQuizOption(rightIdx);
    expect(res?.ok).toBe(true);
    await store.advanceQuiz({ autoPlay: false });
  }
  await store.flushPendingWrites();

  // Leitner boxes advanced for all 9 u-column kana (and NOT for ん)
  for (const entry of getJaColumnKana("u")) {
    expect(store.getKanaState(entry.id).box).toBe(1);
    expect(store.getKanaState(entry.id).status).toBe("learning");
  }
  expect(store.getKanaState("ja:kana:n").box).toBe(0);

  // clearedRows remained strictly ["a"]
  expect(Array.from(store.clearedRows())).toEqual(["a"]);
  expect(
    JSON.parse((await backend.getItem(JA_ROW_PROGRESS_STORAGE_KEY))!).clearedRows,
  ).toEqual(["a"]);
  expect(store.quizSession()?.summary?.mode).toBe("col");
  expect(store.quizSession()?.summary?.rowNewlyCleared).toBe(false);

  store.dispose();
  vp.dispose();
});

test("PR-C6: peer mutually-exclusive row/column selection, second-click deselect, u-col excludes ん dimming, and default fallback", async () => {
  // Part A: incomplete progress (0/10 cleared) -> default CTA is 练习あ行
  const app1 = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
  });

  await app1.waitUntil(() => app1.shows("id:ja-desktop-stage"));
  expect(app1.texts().join(" ")).toContain("练习あ行");
  // Cold start: unselected -> all cells opacity 1
  expect(app1.viewStyle("id:ja-kana-cell-a")?.opacity ?? 1).toBe(1);
  expect(app1.viewStyle("id:ja-kana-cell-ta")?.opacity ?? 1).toBe(1);

  // Click た行 -> CTA updates to 练习た行, た行 stays opacity 1, out-of-scope か dims to 0.36
  await app1.press("id:ja-row-axis-ta");
  expect(app1.texts().join(" ")).toContain("练习た行");
  expect(app1.viewStyle("id:ja-kana-cell-ta")?.opacity ?? 1).toBe(1);
  expect(
    Math.abs((app1.viewStyle("id:ja-kana-cell-ka")?.opacity ?? 1) - 0.36),
  ).toBeLessThan(0.01);
  // Currently viewed cell ('あ') always stays opacity 1 with crisp 2px border
  expect(app1.viewStyle("id:ja-kana-cell-a")?.opacity ?? 1).toBe(1);

  // Click u 段 -> replaces た行 mutually exclusively, CTA becomes "练习 u 段", ん dims to 0.36 while う stays 1
  await app1.press("id:ja-col-axis-u");
  expect(app1.texts().join(" ")).toContain("练习 u 段");
  expect(app1.texts().join(" ")).toContain("不含拨音 ん");
  expect(app1.viewStyle("id:ja-kana-cell-u")?.opacity ?? 1).toBe(1);
  expect(
    Math.abs((app1.viewStyle("id:ja-kana-cell-n")?.opacity ?? 1) - 0.36),
  ).toBeLessThan(0.01);

  // Second click on u 段 -> deselects back to null, all cells full opacity, CTA returns to default 练习あ行
  await app1.press("id:ja-col-axis-u");
  expect(app1.texts().join(" ")).toContain("练习あ行");
  expect(app1.viewStyle("id:ja-kana-cell-n")?.opacity ?? 1).toBe(1);
  expect(app1.viewStyle("id:ja-kana-cell-ka")?.opacity ?? 1).toBe(1);

  // Part B: 10/10 cleared -> default unselected CTA is 随机练习, selecting i 段 switches to 练习 i 段, deselect returns to 随机练习
  const app2 = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
    storage: {
      [JA_ROW_PROGRESS_STORAGE_KEY]: JSON.stringify({
        schemaVersion: 1,
        clearedRows: JA_KANA_GROUPS,
        preferredMode: "random",
      }),
    },
  });

  await app2.waitUntil(() => app2.texts().join(" ").includes("随机练习"));
  await app2.press("id:ja-col-axis-i");
  expect(app2.texts().join(" ")).toContain("练习 i 段");
  await app2.press("id:ja-col-axis-i");
  expect(app2.texts().join(" ")).toContain("随机练习");
});

test("PR-C6: resizing across 900px preserves active quiz and completion state seamlessly", async () => {
  const emptyState = new Map<string, JaKanaState>();
  const rng = makeHarnessRng();
  let expected = createQuizRound(emptyState, {
    roundId: 1,
    mode: "row",
    rowGroup: "a",
    rng,
  });

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
  });

  await app.waitUntil(() => app.shows("id:ja-primary-drill-btn"));
  await app.press("id:ja-primary-drill-btn");
  await app.waitFor("id:ja-quiz-view");

  // Answer Q1 on desktop
  const q1 = expected.questions[0];
  const right0 = q1.options.findIndex((o) => o.id === q1.target.id);
  await app.press(`id:ja-quiz-option-${right0}`);
  await app.waitFor("id:ja-quiz-feedback");
  expected = submitQuizAnswer(expected, right0, false, rng).session;

  // Shrink desktop (1120) -> mobile (390): stays in quiz Q1 with feedback intact!
  await app.setViewport(390, 844);
  await app.waitFor("id:mobile-top-bar");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.shows("id:ja-quiz-feedback")).toBe(true);
  expect(app.texts()).toContain("第 1 / 5 题");

  // Advance to Q2 on mobile, then resize back to desktop (1120): stays on Q2!
  expected = advanceQuizSession(expected, emptyState);
  await app.press("id:ja-quiz-next-btn");
  expect(app.texts()).toContain("第 2 / 5 题");

  await app.setViewport(1120, 800);
  await app.waitFor("id:ja-desktop-stage");
  expect(app.shows("id:ja-quiz-view")).toBe(true);
  expect(app.texts()).toContain("第 2 / 5 题");

  // Finish Q2..Q5 -> complete view survives desktop -> mobile -> desktop resize
  for (let i = 1; i < 5; i += 1) {
    const q = expected.questions[i];
    const rightIdx = q.options.findIndex((o) => o.id === q.target.id);
    await app.press(`id:ja-quiz-option-${rightIdx}`);
    await app.waitFor("id:ja-quiz-next-btn");
    expected = submitQuizAnswer(expected, rightIdx, false, rng).session;
    expected = advanceQuizSession(expected, emptyState);
    await app.press("id:ja-quiz-next-btn");
  }

  await app.waitFor("id:ja-complete-view");
  await app.setViewport(390, 844);
  await app.waitFor("id:mobile-top-bar");
  expect(app.shows("id:ja-complete-view")).toBe(true);

  await app.setViewport(1120, 800);
  await app.waitFor("id:ja-desktop-stage");
  expect(app.shows("id:ja-complete-view")).toBe(true);
});

test("PR-C6: desktop sidebar renders all >6 unlocked words without truncation and displays exact Leitner remaining-count pill", async () => {
  // Seed all 10 kana of あ行 + か行 at box 3 (lit) -> unlocks 13 beginner words (> 6), plus さ at box 1 (learning -> remaining 2)
  const litRows = JA_SEION_KANA.filter(
    (entry) => entry.group === "a" || entry.group === "ka",
  );
  const seededStorage = makeSeededStorage([
    ...litRows.map((entry, idx) => makeJaSnapshot(entry.id, 3, 10 + idx)),
    makeJaSnapshot("ja:kana:sa", 1, 30),
  ]);

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitUntil(() =>
    app.texts().join(" ").includes("已解锁真词 · 13"),
  );
  // 1st word and >6th words (7th = eki, 13th = kuuki) are ALL rendered (zero .slice(0, 6) truncation!)
  expect(app.shows("id:ja-sidebar-word-ja:word:ai")).toBe(true);
  expect(app.shows("id:ja-sidebar-word-ja:word:eki")).toBe(true);
  expect(app.shows("id:ja-sidebar-word-ja:word:kuuki")).toBe(true);

  // Selecting box-1 learning kana 'さ' shows exact Leitner remaining pill: "熟悉中 · 再对 2 次点亮"
  await app.press("id:ja-kana-cell-sa");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("熟悉中 · 再对 2 次点亮"),
  );
});

test("PR-C6 R1 regression: all 4 cleared-state review-mode & axis consistency paths stay 100% unified", async () => {
  const allClearedRandomStorage: Record<string, string> = {
    [JA_ROW_PROGRESS_STORAGE_KEY]: JSON.stringify({
      schemaVersion: 1,
      clearedRows: JA_KANA_GROUPS,
      preferredMode: "random",
    }),
  };

  // Path 1: 10/10 cleared mobile: 随机练习 -> 按行复习 -> 主按钮 enters row drill (NOT random)
  const mobile1 = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: allClearedRandomStorage,
  });
  await mobile1.waitUntil(() => mobile1.shows("id:ja-mode-row"));
  expect(mobile1.texts().join(" ")).toContain("随机练习");

  await mobile1.press("id:ja-mode-row");
  await mobile1.waitUntil(() => mobile1.texts().join(" ").includes("练习あ行"));
  await mobile1.press("id:ja-start-quiz-btn");
  await mobile1.waitFor("id:ja-quiz-view");
  expect(mobile1.texts().join(" ")).toContain("按行练习 · あ行");
  expect(mobile1.texts().join(" ")).not.toContain("全表随机练习");

  // Path 2: 10/10 cleared mobile: 选择 i 段 -> 按行复习 -> 主按钮 enters row drill (1/5), NOT i 段 (1/8)
  const mobile2 = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: allClearedRandomStorage,
  });
  await mobile2.waitUntil(() => mobile2.shows("id:ja-col-axis-i"));
  await mobile2.press("id:ja-col-axis-i");
  expect(mobile2.texts().join(" ")).toContain("练习 i 段");

  await mobile2.press("id:ja-mode-row");
  await mobile2.waitUntil(() => mobile2.texts().join(" ").includes("练习あ行"));
  expect(mobile2.texts().join(" ")).not.toContain("练习 i 段");

  await mobile2.press("id:ja-start-quiz-btn");
  await mobile2.waitFor("id:ja-quiz-view");
  expect(mobile2.texts().join(" ")).toContain("按行练习 · あ行");
  expect(mobile2.texts()).toContain("第 1 / 5 题");
  expect(mobile2.texts().join(" ")).not.toContain("按段专项");

  // Path 3 & Path 4: 10/10 cleared desktop
  const desktop = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
    storage: allClearedRandomStorage,
  });
  await desktop.waitUntil(() => desktop.texts().join(" ").includes("随机练习"));

  // Path 3: 选择さ行 -> 开练 -> 局内切か行 -> 返回图鉴 => chart primary CTA & pill update to か行 (NOT stale さ行)
  await desktop.press("id:ja-row-axis-sa");
  expect(desktop.texts().join(" ")).toContain("练习さ行");
  await desktop.press("id:ja-primary-drill-btn");
  await desktop.waitFor("id:ja-quiz-view");
  expect(desktop.texts().join(" ")).toContain("按行练习 · さ行");

  await desktop.waitFor("id:ja-row-pick-ka");
  await desktop.press("id:ja-row-pick-ka");
  await desktop.waitUntil(() =>
    desktop.texts().join(" ").includes("按行练习 · か行"),
  );

  await desktop.press("id:ja-quiz-back-btn");
  await desktop.waitFor("id:ja-kana-grid");
  const afterPath3 = desktop.texts().join(" ");
  expect(afterPath3).toContain("已选 か行（共 5 音）");
  expect(afterPath3).toContain("练习か行");
  expect(afterPath3).not.toContain("练习さ行");

  // Path 4: 选择さ行 -> 开练 -> 局内切随机 -> 返回图鉴 => clears axis, primary CTA becomes 随机练习 (NOT 已选 さ行)
  await desktop.press("id:ja-row-axis-sa");
  expect(desktop.texts().join(" ")).toContain("练习さ行");
  await desktop.press("id:ja-primary-drill-btn");
  await desktop.waitFor("id:ja-quiz-view");
  expect(desktop.texts().join(" ")).toContain("按行练习 · さ行");

  await desktop.waitFor("id:ja-mode-random");
  await desktop.press("id:ja-mode-random");
  await desktop.waitUntil(() =>
    desktop.texts().join(" ").includes("全表随机练习"),
  );

  await desktop.press("id:ja-quiz-back-btn");
  await desktop.waitFor("id:ja-kana-grid");
  const afterPath4 = desktop.texts().join(" ");
  expect(afterPath4).toContain("随机练习");
  expect(afterPath4).not.toContain("已选 さ行");
  expect(afterPath4).not.toContain("练习さ行");
  // Clicking primary button now actually launches random drill
  await desktop.press("id:ja-primary-drill-btn");
  await desktop.waitFor("id:ja-quiz-view");
  expect(desktop.texts().join(" ")).toContain("全表随机练习");
});

test("PR-C6 R2 regression: 900x720 desktop chart never overflows matrix card or overlaps footnote/storage notice", async () => {
  // Part A: Normal state at 900x720
  const normal = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 900,
    height: 720,
    colorScheme: "light",
  });
  await normal.waitFor("id:ja-kana-grid");
  expect(normal.shows("id:ja-chart-scroll")).toBe(true);

  const normalMatrix = normal.layout("id:ja-matrix-card");
  const normalWo = normal.layout("id:ja-kana-cell-wo");
  const normalFootnote = normal.layout("id:ja-chart-footnote");
  expect(normalMatrix).toBeDefined();
  expect(normalWo).toBeDefined();
  expect(normalFootnote).toBeDefined();
  expect(normalWo!.y + normalWo!.height).toBeLessThanOrEqual(
    normalMatrix!.y + normalMatrix!.height,
  );
  expect(normalMatrix!.y + normalMatrix!.height).toBeLessThanOrEqual(
    normalFootnote!.y,
  );

  // Part B: 900x720 with live chartStorageNotice triggered via real KoeStorage hard-limit quota
  const nearQuotaPad = "x".repeat(5 * 1024 * 1024 - 128);
  const withNotice = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 900,
    height: 720,
    colorScheme: "light",
    storage: { "test:quota_pad": nearQuotaPad },
  });
  await withNotice.waitFor("id:ja-kana-grid");
  await withNotice.press("id:ja-kana-cell-a");
  await withNotice.waitFor("id:ja-storage-notice");
  expect(withNotice.shows("id:ja-chart-scroll")).toBe(true);

  const noticeMatrix = withNotice.layout("id:ja-matrix-card");
  const noticeWo = withNotice.layout("id:ja-kana-cell-wo");
  const noticeFootnote = withNotice.layout("id:ja-chart-footnote");
  const noticeBanner = withNotice.layout("id:ja-storage-notice");
  expect(noticeMatrix).toBeDefined();
  expect(noticeWo).toBeDefined();
  expect(noticeFootnote).toBeDefined();
  expect(noticeBanner).toBeDefined();

  expect(noticeWo!.y + noticeWo!.height).toBeLessThanOrEqual(
    noticeMatrix!.y + noticeMatrix!.height,
  );
  expect(noticeMatrix!.y + noticeMatrix!.height).toBeLessThanOrEqual(
    noticeFootnote!.y,
  );
  expect(noticeFootnote!.y + noticeFootnote!.height).toBeLessThanOrEqual(
    noticeBanner!.y,
  );
});

test("PR-C7 audio highlight isolation: sidebar word playback never highlights focus listen btn, clears on end, and focus listen clears selectedWordId", async () => {
  const seededStorage = makeSeededStorage([
    makeJaSnapshot("ja:kana:a", 3, 1, 1_700_000_000_001),
    makeJaSnapshot("ja:kana:i", 3, 2, 1_700_000_000_002),
    makeJaSnapshot("ja:kana:e", 3, 3, 1_700_000_000_003),
  ]);

  const app = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.waitFor("id:ja-sidebar-word-ja:word:ie");
  await app.waitFor("id:ja-sidebar-word-ja:word:ai");
  await app.waitFor("id:ja-focus-listen-btn");

  const focusIdleBg = app
    .viewStyle("id:ja-focus-listen-btn")
    ?.backgroundColor?.toLowerCase();
  const ieIdleBg = app
    .viewStyle("id:ja-sidebar-word-ja:word:ie")
    ?.backgroundColor?.toLowerCase();
  expect(focusIdleBg).toBe("#eee8ffff");
  expect(ieIdleBg).not.toBe("#eee8ffff");

  // 1. Clicking sidebar real word (いえ) while playing: ONLY いえ highlights;
  //    focus card ja-focus-listen-btn stays in idle accentSoft (#eee8ff), NOT playing accentFill (#c7b6f5).
  await app.press("id:ja-sidebar-word-ja:word:ie");
  await app.waitUntil(
    () =>
      app
        .viewStyle("id:ja-sidebar-word-ja:word:ie")
        ?.backgroundColor?.toLowerCase() === "#eee8ffff",
  );
  expect(
    app
      .viewStyle("id:ja-sidebar-word-ja:word:ie")
      ?.borderColors?.[0]?.toLowerCase(),
  ).toBe("#ded4ffff");
  expect(
    app
      .viewStyle("id:ja-sidebar-word-ja:word:ai")
      ?.backgroundColor?.toLowerCase(),
  ).not.toBe("#eee8ffff");
  expect(
    app.viewStyle("id:ja-focus-listen-btn")?.backgroundColor?.toLowerCase(),
  ).toBe("#eee8ffff");

  // 2. When audio finishes (end event), sidebar word highlight clears automatically.
  await app.endAudio();
  await app.waitUntil(
    () =>
      app
        .viewStyle("id:ja-sidebar-word-ja:word:ie")
        ?.backgroundColor?.toLowerCase() !== "#eee8ffff",
  );
  expect(
    app
      .viewStyle("id:ja-sidebar-word-ja:word:ie")
      ?.backgroundColor?.toLowerCase(),
  ).toBe(ieIdleBg);

  // 3. Clicking ja-focus-listen-btn while playing: ONLY focus button highlights (#c7b6f5ff);
  //    sidebar words remain unhighlighted.
  await app.press("id:ja-focus-listen-btn");
  await app.waitUntil(
    () =>
      app.viewStyle("id:ja-focus-listen-btn")?.backgroundColor?.toLowerCase() ===
      "#c7b6f5ff",
  );
  expect(
    app
      .viewStyle("id:ja-sidebar-word-ja:word:ie")
      ?.backgroundColor?.toLowerCase(),
  ).not.toBe("#eee8ffff");
  expect(
    app
      .viewStyle("id:ja-sidebar-word-ja:word:ai")
      ?.backgroundColor?.toLowerCase(),
  ).not.toBe("#eee8ffff");

  // End kana playback -> focus button returns to idle accentSoft.
  await app.endAudio();
  await app.waitUntil(
    () =>
      app.viewStyle("id:ja-focus-listen-btn")?.backgroundColor?.toLowerCase() ===
      "#eee8ffff",
  );

  // 4. Direct store-level check: playWord sets activeAudioItemId/selectedWordId, end clears
  //    activeAudioItemId, and playSelectedKana clears selectedWordId to null while playing kana.
  const backend = createMemoryBackend();
  const storage = createKoeStorage({ backend });
  const syncClient = createSyncClient({ storage });
  const endListeners: Array<() => void> = [];
  const vp = createVoicePlayer({
    createPlayer: () => {
      let state: "idle" | "playing" | "ended" | "paused" = "idle";
      return {
        on(event, listener) {
          if (event === "end") {
            const fn = listener as () => void;
            endListeners.push(fn);
            return () => {
              const idx = endListeners.indexOf(fn);
              if (idx >= 0) endListeners.splice(idx, 1);
            };
          }
          return () => {};
        },
        async play() {
          state = "playing";
        },
        preload() {},
        pause() {
          state = "paused";
        },
        seek() {},
        volume: 1,
        rate: 1,
        loop: false,
        get currentTime() {
          return 0;
        },
        get duration() {
          return 1;
        },
        get state() {
          return state;
        },
        dispose() {
          state = "idle";
        },
      };
    },
  });

  const store = createJaStore({
    storage,
    syncClient,
    voicePlayer: vp,
    assets: {
      "ja/kana/a.m4a": "asset:/ja/kana/a.m4a",
      "ja/words/ie.m4a": "asset:/ja/words/ie.m4a",
    },
    rng: makeHarnessRng(),
  });
  await store.hydrate();

  const wordRes = await store.playWord("ja:word:ie");
  expect(wordRes.ok).toBe(true);
  expect(store.playbackState()).toBe("playing");
  expect(store.activeAudioItemId()).toBe("ja:word:ie");
  expect(store.selectedWordId()).toBe("ja:word:ie");
  expect(store.activeAudioItemId()).not.toBe(store.selectedKana().id);

  // Simulate audio end -> playbackState returns to idle and activeAudioItemId clears.
  for (const fn of [...endListeners]) {
    fn();
  }
  expect(store.playbackState()).toBe("idle");
  expect(store.activeAudioItemId()).toBeNull();

  // Play selected kana -> clears selectedWordId to null and highlights only selectedKana().id.
  const kanaRes = await store.playSelectedKana();
  expect(kanaRes.ok).toBe(true);
  expect(store.playbackState()).toBe("playing");
  expect(store.activeAudioItemId()).toBe(store.selectedKana().id);
  expect(store.selectedWordId()).toBeNull();

  store.dispose();
  vp.dispose();
});

test("PR-C7 desktop topbar: legend hugs primary CTA on the right with zero overlap at 1440x800 and 900x800", async () => {
  // 1440x800 wide desktop
  const wide = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 1440,
    height: 800,
    colorScheme: "light",
  });
  await wide.waitFor("id:ja-desktop-topbar");
  await wide.waitFor("id:ja-topbar-legend");
  await wide.waitFor("id:ja-primary-drill-btn");
  expect(wide.shows("id:ja-topbar-hint")).toBe(true);

  const wideTopbar = wide.layout("id:ja-desktop-topbar")!;
  const wideTabs = wide.layout("id:ja-mode-tabs")!;
  const wideHint = wide.layout("id:ja-topbar-hint")!;
  const wideLegend = wide.layout("id:ja-topbar-legend")!;
  const wideBtn = wide.layout("id:ja-primary-drill-btn")!;

  const wideLegendToBtnGap = wideBtn.x - (wideLegend.x + wideLegend.width);
  const wideLeftToLegendGap = wideLegend.x - (wideHint.x + wideHint.width);
  expect(wideTabs.x + wideTabs.width).toBeLessThanOrEqual(wideHint.x);
  expect(wideHint.x + wideHint.width).toBeLessThan(wideLegend.x);
  expect(wideLegendToBtnGap).toBeGreaterThanOrEqual(19);
  expect(wideLegendToBtnGap).toBeLessThanOrEqual(21);
  // Legend is anchored next to primary CTA on the right, not stranded in the middle.
  expect(wideLeftToLegendGap).toBeGreaterThan(wideLegendToBtnGap * 4);
  expect(wideBtn.x + wideBtn.width).toBeLessThanOrEqual(
    wideTopbar.x + wideTopbar.width,
  );

  // 900x800 minimum desktop breakpoint (<1040 hides subtitle hint)
  const compact = await open("./__fixtures__/JaUiHarness.tsx", {
    width: 900,
    height: 800,
    colorScheme: "light",
  });
  await compact.waitFor("id:ja-desktop-topbar");
  await compact.waitFor("id:ja-topbar-legend");
  await compact.waitFor("id:ja-primary-drill-btn");
  expect(compact.shows("id:ja-topbar-hint")).toBe(false);

  const compactTopbar = compact.layout("id:ja-desktop-topbar")!;
  const compactTabs = compact.layout("id:ja-mode-tabs")!;
  const compactLegend = compact.layout("id:ja-topbar-legend")!;
  const compactBtn = compact.layout("id:ja-primary-drill-btn")!;

  const compactLegendToBtnGap =
    compactBtn.x - (compactLegend.x + compactLegend.width);
  expect(compactTabs.x).toBeGreaterThanOrEqual(compactTopbar.x);
  expect(compactTabs.x + compactTabs.width).toBeLessThanOrEqual(compactLegend.x);
  expect(compactLegendToBtnGap).toBeGreaterThanOrEqual(19);
  expect(compactLegendToBtnGap).toBeLessThanOrEqual(21);
  expect(compactBtn.x + compactBtn.width).toBeLessThanOrEqual(
    compactTopbar.x + compactTopbar.width,
  );
});
