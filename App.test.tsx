import { expect, open, test } from "nsh/test";
import type { SyncResponse } from "./src/core/sync-types.ts";
import {
  EN_DEFAULT_CDN_BASE_URL,
  EN_PRODUCTION_MANIFEST_PATH,
  EN_SEED_PACK_SCHEMA_VERSION,
  EN_SEED_SCRIPTS,
  tokenizeWords,
  type EnSeedPackManifest,
} from "./src/en/index.ts";

const FORBIDDEN_ANXIETY_TERMS = [
  "打卡",
  "连胜",
  "连续天数",
  "火焰",
  "欠账",
  "逾期",
  "红点",
];

test("App shell smoke test: renders JA/EN switch, 7px sync dot, and zero anti-anxiety copy", async () => {
  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  expect(app.shows("id:koe-app-root")).toBe(true);
  expect(app.shows("id:mobile-top-bar")).toBe(true);
  expect(app.shows("id:channel-tab-ja")).toBe(true);
  expect(app.shows("id:channel-tab-en")).toBe(true);
  expect(app.shows("id:sync-dot-trigger")).toBe(true);
  expect(app.shows("id:ja-workspace")).toBe(true);
  expect(app.shows("id:en-workspace")).toBe(false);

  const dotLayout = app.layout("id:sync-dot-indicator");
  expect(dotLayout).toBeDefined();
  expect(dotLayout?.width).toBe(7);
  expect(dotLayout?.height).toBe(7);

  // Verify Paper Light surface background (#F8F8F7)
  const rootStyle = app.viewStyle("id:koe-app-root");
  expect(rootStyle?.backgroundColor?.toLowerCase()).toBe("#f8f8f7ff");

  // Verify zero anxiety / streak / debt copy anywhere on screen
  const allText = app.texts().join(" ");
  expect(allText).toContain("koe");
  expect(allText).toContain("日语");
  expect(allText).toContain("英语");
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(allText).not.toContain(forbidden);
  }
});

test("Dual-channel switch isolates workspaces and persists activeChannel across relaunch", async () => {
  const app1 = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  expect(app1.shows("id:ja-workspace")).toBe(true);
  await app1.press("id:channel-tab-en");

  expect(app1.shows("id:en-workspace")).toBe(true);
  expect(app1.shows("id:ja-workspace")).toBe(false);

  await app1.waitUntil(() => app1.storage().settings !== undefined);
  const persisted = app1.storage();
  expect(JSON.parse(persisted.settings).activeChannel).toBe("en");

  // Relaunch with persisted storage -> must land directly in EN channel.
  const app2 = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: persisted,
  });

  await app2.waitFor("id:en-workspace");
  expect(app2.shows("id:en-workspace")).toBe(true);
  expect(app2.shows("id:ja-workspace")).toBe(false);
});

test("Q1 theme preference: follows system by default, locks Paper/Ink manually, and persists", async () => {
  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  // Default: system (light -> Paper #F8F8F7)
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#f8f8f7ff");

  // System switches to dark -> follows system to Ink (#131318)
  await app.setColorScheme("dark");
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#131318ff");

  // Open lightweight sync & theme settings drawer via the 7px dot
  await app.press("id:sync-dot-trigger");
  expect(app.shows("id:settings-drawer")).toBe(true);

  // Verify drawer copy also has zero anxiety terms
  const drawerText = app.texts().join(" ");
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(drawerText).not.toContain(forbidden);
  }

  // Lock to Paper Light even while OS is dark
  await app.press("id:theme-mode-light");
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#f8f8f7ff");

  // Lock to Ink Dark
  await app.press("id:theme-mode-dark");
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#131318ff");

  await app.waitUntil(
    () =>
      app.storage().settings !== undefined &&
      JSON.parse(app.storage().settings).themePreference === "dark",
  );

  // Reopen under light OS scheme with saved dark preference -> stays Ink Dark
  const savedStorage = app.storage();
  const app2 = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: savedStorage,
  });
  await app2.waitUntil(
    () =>
      app2.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase() ===
      "#131318ff",
  );

  // Return to system -> immediately follows light OS scheme back to Paper
  await app2.press("id:sync-dot-trigger");
  await app2.press("id:theme-mode-system");
  expect(
    app2.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#f8f8f7ff");
});

test("Responsive desktop shell (>=900px) renders 248px sidebar + workspace and syncs over POST /sync", async () => {
  const app = await open("./App.tsx", {
    width: 1024,
    height: 768,
    colorScheme: "light",
    network: {
      "POST https://koe-api.eruoo.dev/sync": (req) => {
        expect(req.headers.authorization ?? req.headers.Authorization).toBe(
          "Bearer koe-live-token",
        );
        return {
          status: 200,
          body: {
            accepted_event_ids: [],
            snapshots: [],
            cursor: 42,
            server_seq: 42,
          } satisfies SyncResponse,
        };
      },
    },
  });

  expect(app.shows("id:desktop-shell")).toBe(true);
  expect(app.shows("id:desktop-sidebar")).toBe(true);
  expect(app.shows("id:mobile-top-bar")).toBe(false);

  const sidebarLayout = app.layout("id:desktop-sidebar");
  expect(sidebarLayout?.width).toBe(248);

  // Open drawer, enter token, trigger sync, verify cursor updates to seq #42
  await app.press("id:sync-dot-trigger");
  await app.type("id:sync-token-input", "koe-live-token");
  await app.press("id:sync-now-button");

  await app.waitUntil(() => app.texts().some((t) => t.includes("seq #42")));
  expect(app.requests()).toHaveLength(1);
  expect(app.requests()[0].url).toBe("https://koe-api.eruoo.dev/sync");

  // Resize below 900px -> transitions to mobile top bar layout
  await app.press("id:settings-drawer-close");
  await app.setViewport(390, 844);
  expect(app.shows("id:mobile-top-bar")).toBe(true);
  expect(app.shows("id:desktop-sidebar")).toBe(false);
});

test("Regression R8 & R9: settings drawer rejects CDN sync node and JA/EN slots render live PR-5 & PR-7 workspaces", async () => {
  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    network: {
      "POST *": () => ({
        status: 500,
        body: { error: "should not be called" },
      }),
    },
  });

  // PR-5 JA slot is now wired: 5x10 chart, positive lit count, row progression, and 5-sound quick quiz CTA render live.
  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.shows("id:ja-start-quiz-btn")).toBe(true);
  expect(app.shows("id:ja-row-progress-card")).toBe(true);
  expect(app.shows("id:ja-mode-random")).toBe(false);
  const jaText = app.texts().join(" ");
  expect(jaText).toContain("46 平假名清音图鉴");
  expect(jaText).toContain("あ行 · 0/10 行已过关");
  expect(jaText).toContain("点击左侧行头或顶部段头可切换范围");
  expect(jaText).toContain("练习あ行");
  expect(jaText).not.toContain("待接入");

  // PR-7 EN slot is now wired into AppShell and renders EN-1 queue cleanly without stale placeholders.
  await app.press("id:channel-tab-en");
  await app.waitFor("id:en-home-view");
  const enText = app.texts().join(" ");
  expect(enText).toContain("开始一段 30 秒盲听");
  expect(enText).not.toContain("英语工作台就绪");
  expect(enText).not.toContain("英语学习模块待接入");

  // R8: Attempting to configure koe-cdn.eruoo.dev as sync endpoint is rejected inline.
  await app.press("id:sync-dot-trigger");
  await app.clear("id:sync-endpoint-input");
  await app.type("id:sync-endpoint-input", "https://koe-cdn.eruoo.dev");
  await app.type("id:sync-token-input", "do-not-send-to-cdn");
  await app.press("id:sync-now-button");

  expect(app.shows("id:sync-config-message")).toBe(true);
  expect(app.texts().join(" ")).toContain(
    "同步节点仅允许 https://koe-api.eruoo.dev",
  );
  // R8: ZERO POST /sync or authenticated requests may ever be sent to CDN.
  const postRequests = app.requests().filter((r) => r.method === "POST");
  expect(postRequests).toHaveLength(0);
  for (const req of app.requests()) {
    const headerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
    expect(headerKeys.includes("authorization")).toBe(false);
    expect(req.url).toBe(
      `${EN_DEFAULT_CDN_BASE_URL}/${EN_PRODUCTION_MANIFEST_PATH}`,
    );
  }
});

test("EN desktop shell slots: renders isolated EN sidebar progress/queue and syncs selection with workspace", async () => {
  const app = await open("./App.tsx", {
    width: 1024,
    height: 768,
    colorScheme: "light",
  });

  await app.press("id:channel-tab-en");
  await app.waitFor("id:en-home-view");
  expect(app.shows("id:en-sidebar-extra")).toBe(true);
  expect(app.shows("id:en-sidebar-summary")).toBe(true);
  expect(app.shows("id:en-sidebar-queue")).toBe(true);

  const sidebarLayout = app.layout("id:desktop-sidebar");
  expect(sidebarLayout?.width).toBe(248);

  // Clicking a segment in the EN desktop sidebar enters Step 1 blind listening in the main workspace.
  await app.press("id:en-sidebar-item-en-02-prompt-caching-in-practice");
  await app.waitFor("id:en-blind-view");
  expect(app.texts().join(" ")).toContain("Prompt Caching in Practice");
});

test("App shell smoke test: desktop JA slot renders single main stage, isolated sidebar extra, and blocks shortcuts while settings drawer is open", async () => {
  const app = await open("./App.tsx", {
    width: 900,
    height: 800,
    colorScheme: "light",
  });

  await app.waitUntil(() => app.shows("id:ja-desktop-stage"));
  expect(app.shows("id:desktop-sidebar")).toBe(true);
  expect(app.shows("id:ja-sidebar-extra")).toBe(true);
  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.shows("id:ja-quiz-view")).toBe(false);
  // Window width < 1040 hides topbar subtitle hint to avoid overlap at 900px breakpoint
  expect(app.shows("id:ja-topbar-hint")).toBe(false);

  // Enter zero-spoiler quiz stage via single primary CTA
  await app.press("id:ja-primary-drill-btn");
  await app.waitUntil(() => app.shows("id:ja-quiz-view"));
  expect(app.shows("id:ja-kana-grid")).toBe(false);

  // R4: Opening settings drawer without focusing an input blocks desktop '1' shortcut
  await app.press("id:settings-open-button");
  expect(app.shows("id:settings-drawer")).toBe(true);
  await app.keyboard.press("1");
  expect(app.shows("id:ja-quiz-feedback")).toBe(false);
  expect(app.storage().outbox).toBeUndefined();

  // Closing settings drawer restores desktop '1' shortcut cleanly
  await app.press("id:settings-drawer-close");
  await app.keyboard.press("1");
  await app.waitUntil(() => app.shows("id:ja-quiz-feedback"));
  await app.waitUntil(() => app.storage().outbox !== undefined);
});

test("Desktop-EN full Step 1 -> Step 2 reveal loop, vocab outbox collect, and drawer/channel shortcut isolation on real App.tsx", async () => {
  const app = await open("./App.tsx", {
    width: 1024,
    height: 768,
    colorScheme: "light",
  });

  // Switch to EN channel on desktop
  await app.press("id:channel-tab-en");
  await app.waitFor("id:en-home-view");
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");
  expect(app.shows("id:en-blind-desktop-studio")).toBe(true);

  // Desktop 'S' shortcut toggles rate 1.0x -> 0.85x
  await app.keyboard.press("s");
  await app.waitUntil(() => app.texts().includes("0.85x"));

  // Drawer open without focusing input blocks desktop 'S' shortcut
  await app.press("id:sync-dot-trigger");
  expect(app.shows("id:settings-drawer")).toBe(true);
  await app.keyboard.press("s");
  expect(app.texts()).toContain("0.85x");
  await app.press("id:settings-drawer-close");

  // Complete Step 1 -> enter live Step 2/3 EN Reveal workbench
  await app.press("id:en-rating-understood");
  await app.waitFor("id:en-keyword-check");
  await app.press("id:en-keyword-opt-0");
  await app.press("id:en-enter-reveal-btn");

  await app.waitFor("id:en-reveal-view");
  expect(app.shows("id:en-reveal-desktop-studio")).toBe(true);
  // R5: Offline built-in segment uses honest estimated-grid copy rather than claiming aligned exact seek
  expect(app.texts().join(" ")).toContain("按句词估算定位");
  expect(app.texts().join(" ")).not.toContain("点任意单词精准跳播复听");

  // Collect curated vocab word -> enqueues EnVocabCollectEvent in outbox and updates sidebar count
  await app.press("id:en-vocab-chip-0");
  await app.waitFor("id:en-vocab-collect-btn");
  await app.press("id:en-vocab-collect-btn");
  await app.waitUntil(() => app.texts().includes("已在词库 ✓"));
  await app.waitUntil(() => app.storage().outbox !== undefined);

  const outbox = JSON.parse(app.storage().outbox);
  expect(outbox).toHaveLength(1);
  expect(outbox[0].channel).toBe("en");
  expect(outbox[0].entity_type).toBe("en_vocab");
  expect(outbox[0].kind).toBe("en_vocab_collect");
  expect(outbox[0].entity_id).toBe("en:vocab:slices");
  expect(outbox[0].payload.gloss).toBe("切分、拆成小块");

  // R5: Non-curated word ("Most") omits optional gloss in persisted outbox event
  await app.press("id:en-word-0");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("暂无精选释义（收藏时将保留原句语境）"),
  );
  await app.press("id:en-vocab-collect-btn");
  await app.waitUntil(
    () => JSON.parse(app.storage().outbox ?? "[]").length === 2,
  );
  const outboxAfterNonCurated = JSON.parse(app.storage().outbox);
  expect(outboxAfterNonCurated[1].entity_id).toBe("en:vocab:most");
  expect(outboxAfterNonCurated[1].payload.gloss).toBeUndefined();
  expect(Object.hasOwn(outboxAfterNonCurated[1].payload, "gloss")).toBe(false);

  // Desktop 'W' shortcut starts whisper shadowing; switching to JA unmounts and cleans up
  await app.keyboard.press("w");
  await app.waitFor("id:en-whisper-stop-btn");
  await app.press("id:channel-tab-ja");
  await app.waitFor("id:ja-workspace");
  expect(app.shows("id:en-workspace")).toBe(false);
});

test("JA bundled audio integration: tapping kana on real App plays bundled .m4a without missing_asset fallback", async () => {
  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  expect(app.shows("id:ja-kana-grid")).toBe(true);
  expect(app.audio()).toEqual([]);

  // Tap 'あ' on the live chart -> triggers real bundled .m4a playback
  await app.press("id:ja-kana-cell-a");
  await app.waitUntil(() =>
    app.audio().some((cmd) => cmd.command === "open"),
  );

  const afterA = app.audio().filter((cmd) => cmd.command === "open");
  expect(afterA).toHaveLength(1);
  expect(afterA[0].src.endsWith(".m4a")).toBe(true);

  const textsAfterA = app.texts().join(" ");
  expect(textsAfterA).not.toContain("离线音轨待装入");
  expect(textsAfterA).not.toContain("当前静音播放");
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(textsAfterA).not.toContain(forbidden);
  }

  // Tap particle-disambiguated 'を' -> disposes previous player and opens second bundled .m4a
  await app.press("id:ja-kana-cell-wo");
  await app.waitUntil(
    () => app.audio().filter((cmd) => cmd.command === "open").length === 2,
  );

  const allCommands = app.audio();
  const opens = allCommands.filter((cmd) => cmd.command === "open");
  const closes = allCommands.filter((cmd) => cmd.command === "close");
  expect(opens[1].src.endsWith(".m4a")).toBe(true);
  expect(opens[1].src).not.toBe(opens[0].src);
  expect(closes.length).toBeGreaterThanOrEqual(1);
});

function buildProductionTestManifest(): EnSeedPackManifest {
  const subset = EN_SEED_SCRIPTS.slice(0, 3);
  return {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-19T00:00:00.000Z",
    totalSegments: subset.length,
    segments: subset.map((seg, idx) => ({
      id: seg.id,
      order: idx + 1,
      tier: seg.tier,
      title: seg.title,
      topic: seg.topic,
      durationSec: seg.estimatedDurationSec,
      sentenceCount: seg.sentences.length,
      wordCount: seg.sentences.reduce(
        (sum, s) => sum + tokenizeWords(s).length,
        0,
      ),
      audioPath: `en/prod0${idx + 1}/audio.m4a`,
      timingsPath: `en/prod0${idx + 1}/word_timings.json`,
      breakdownPath: `en/prod0${idx + 1}/breakdown.json`,
      waveformPath: `en/prod0${idx + 1}/waveform.json`,
    })),
    hashAlgorithm: "hmac-sha256",
  };
}

test("PR-C4 E2E: real App.tsx auto-fetches production EN CDN manifest on EN switch and plays koe-cdn.eruoo.dev audio", async () => {
  const prodManifestUrl = `${EN_DEFAULT_CDN_BASE_URL}/${EN_PRODUCTION_MANIFEST_PATH}`;
  const prodManifest = buildProductionTestManifest();
  let manifestFetches = 0;

  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    network: {
      [`GET ${prodManifestUrl}`]: (req) => {
        manifestFetches += 1;
        const headerKeys = Object.keys(req.headers).map((k) => k.toLowerCase());
        expect(headerKeys.includes("authorization")).toBe(false);
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: prodManifest,
        };
      },
    },
  });

  // Initially on JA -> no EN CDN manifest fetch yet
  expect(app.shows("id:ja-workspace")).toBe(true);
  expect(manifestFetches).toBe(0);

  // Switch to EN channel -> automatically fetches production manifest from koe-cdn.eruoo.dev
  await app.press("id:channel-tab-en");
  await app.waitFor("id:en-home-view");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("音频就绪 · 0.85x / 1.0x 原调")),
  );
  expect(manifestFetches).toBe(1);
  expect(app.texts().join(" ")).toContain("/ 3 段已盲听");
  expect(app.texts().join(" ")).toContain(EN_SEED_SCRIPTS[0].title);

  // Resize mobile -> desktop shares store -> still strictly 1 manifest request
  await app.setViewport(1024, 768);
  expect(app.shows("id:en-sidebar-extra")).toBe(true);
  await app.wait(20);
  expect(manifestFetches).toBe(1);

  // Enter blind view and press Play -> opens koe-cdn.eruoo.dev audio URL
  await app.press("id:en-start-blind-btn");
  await app.waitFor("id:en-blind-view");
  expect(app.shows("id:en-silent-notice")).toBe(false);

  await app.press("id:en-play-pause-btn");
  await app.waitUntil(() =>
    app.audio().some((cmd) => cmd.command === "open"),
  );
  const audioOpens = app.audio().filter((cmd) => cmd.command === "open");
  expect(audioOpens).toHaveLength(1);
  expect(audioOpens[0].src).toBe("https://koe-cdn.eruoo.dev/en/prod01/audio.m4a");
});

test("PR-C4 E2E offline: real App.tsx degrades smoothly to 36 built-in EN scripts with zero errors or anxiety copy when CDN fails", async () => {
  const prodManifestUrl = `${EN_DEFAULT_CDN_BASE_URL}/${EN_PRODUCTION_MANIFEST_PATH}`;
  let failedCalls = 0;

  const app = await open("./App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    network: {
      [`GET ${prodManifestUrl}`]: () => {
        failedCalls += 1;
        return { status: 503, body: { error: "offline" } };
      },
    },
  });

  await app.press("id:channel-tab-en");
  await app.waitFor("id:en-home-view");
  await app.waitUntil(() => failedCalls >= 1);

  const homeText = app.texts().join(" ");
  expect(homeText).toContain("内置种子包 · 静音可练");
  expect(homeText).toContain("当前显示 36 段");
  expect(homeText).toContain("开始一段 30 秒盲听");
  expect(app.shows("id:en-quota-notice")).toBe(false);
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(homeText).not.toContain(forbidden);
  }
});
