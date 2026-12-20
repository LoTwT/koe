import { expect, open, test } from "nsh/test";
import {
  detectIosNonStandaloneWeb,
  IOS_A2HS_DISMISSED_STORAGE_KEY,
} from "./IosA2hsBanner.tsx";

const FORBIDDEN_ANXIETY_TERMS = [
  "打卡",
  "连胜",
  "连续天数",
  "火焰",
  "欠账",
  "逾期",
  "红点",
];

test("detectIosNonStandaloneWeb: accurate matrix and safe in QuickJS / non-iOS / standalone", () => {
  // Default QuickJS / native NSH environment without browser navigator -> false, no throw
  expect(detectIosNonStandaloneWeb()).toBe(false);

  // macOS Desktop Safari -> false
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 0,
      standalone: false,
    }),
  ).toBe(false);

  // Android Chrome -> false
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
      platform: "Linux armv8l",
      maxTouchPoints: 5,
      standalone: false,
    }),
  ).toBe(false);

  // iPhone Safari non-standalone -> true
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
      standalone: false,
      matchMedia: () => ({ matches: false }),
    }),
  ).toBe(true);

  // iPadOS desktop mode (MacIntel + maxTouchPoints > 1) non-standalone -> true
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
      standalone: false,
      matchMedia: () => ({ matches: false }),
    }),
  ).toBe(true);

  // iPhone standalone via navigator.standalone === true -> false
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      standalone: true,
    }),
  ).toBe(false);

  // iPhone standalone via matchMedia("(display-mode: standalone)") -> false
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      standalone: false,
      matchMedia: (q) => ({ matches: q === "(display-mode: standalone)" }),
    }),
  ).toBe(false);

  // Throwing matchMedia must not throw
  expect(
    detectIosNonStandaloneWeb({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      standalone: false,
      matchMedia: () => {
        throw new Error("simulated matchMedia error");
      },
    }),
  ).toBe(true);

  // R5: Non-Safari iOS browsers & in-app WebViews must strictly return false
  const nonSafariIosUAs = [
    // Chrome on iOS (CriOS)
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.6613.98 Mobile/15E148 Safari/604.1",
    // Firefox on iOS (FxiOS)
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/130.0 Mobile/15E148 Safari/605.1.15",
    // Edge on iOS (EdgiOS)
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/128.0.2739.67 Mobile/15E148 Safari/605.1.15",
    // Opera on iOS (OPiOS)
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPiOS/16.0.10 Mobile/15E148 Safari/605.1.15",
    // WeChat in-app WebView (MicroMessenger)
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50(0x18003237) NetType/WIFI Language/zh_CN Safari/604.1",
    // Weibo in-app WebView
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Weibo (iPhone15,2) Safari/604.1",
    // QQ in-app WebView
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 QQ/9.0.0 Safari/604.1",
    // Line in-app WebView
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Line/14.0.0 Safari/604.1",
    // Facebook / Instagram in-app WebViews
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/475.0] Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 340.0.0 Safari/604.1",
    // Bare iOS WKWebView without Safari/ token
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  ];
  for (const ua of nonSafariIosUAs) {
    expect(
      detectIosNonStandaloneWeb({
        userAgent: ua,
        platform: "iPhone",
        maxTouchPoints: 5,
        standalone: false,
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(false);
  }
});

test("IosA2hsBanner: hidden when ineligible, visible when eligible, persists dismissal across relaunch", async () => {
  // Default App.tsx in QuickJS (non-iOS) never shows banner
  const nonIosApp = await open("../../App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });
  expect(nonIosApp.shows("id:ios-a2hs-banner")).toBe(false);

  // Eligible iOS non-standalone shows quiet banner
  const iosApp1 = await open("./__fixtures__/IosA2hsHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  await iosApp1.waitFor("id:ios-a2hs-banner");
  const bannerText = iosApp1.texts().join(" ");
  expect(bannerText).toContain("建议添加到主屏幕");
  expect(bannerText).toContain("分享 → 添加到主屏幕");
  expect(bannerText).toContain("豁免 Safari 7 天存储清理");
  // R5: Must not over-promise unverified lock-screen playback stability
  expect(bannerText).not.toContain("锁屏播放稳定");
  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(bannerText).not.toContain(forbidden);
  }

  // Dismiss persists ui:ios_a2hs_dismissed and immediately hides banner
  await iosApp1.press("id:ios-a2hs-dismiss-btn");
  expect(iosApp1.shows("id:ios-a2hs-banner")).toBe(false);
  await iosApp1.waitUntil(
    () => iosApp1.storage()[IOS_A2HS_DISMISSED_STORAGE_KEY] !== undefined,
  );
  const persisted = iosApp1.storage();
  expect(JSON.parse(persisted[IOS_A2HS_DISMISSED_STORAGE_KEY]).dismissed).toBe(
    true,
  );

  // Relaunch with persisted storage -> banner stays dismissed
  const iosApp2 = await open("./__fixtures__/IosA2hsHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: persisted,
  });
  await iosApp2.waitFor("id:koe-app-root");
  // Give async storage check microtasks a chance to settle
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(iosApp2.shows("id:ios-a2hs-banner")).toBe(false);
});

test("IosA2hsBanner: tolerates storage quota failure on dismissal without crashing", async () => {
  const app = await open("./__fixtures__/IosA2hsQuotaHarness.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
  });

  await app.waitFor("id:ios-a2hs-banner");
  await app.press("id:ios-a2hs-dismiss-btn");
  expect(app.shows("id:ios-a2hs-banner")).toBe(false);
  expect(app.shows("id:koe-app-root")).toBe(true);
});

test("SettingsDrawer: shows storage breakdown, budget thresholds, whisper +3s toggle, and formal human JA / Kokoro EN attribution", async () => {
  const seededStorage: Record<string, string> = {
    "cards:0a": JSON.stringify({
      "en:vocab:slices": {
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:vocab:slices",
        last_seq: 1,
        updated_at: 1700000000000,
        state: {
          word: "slices",
          lemma: "slices",
          clip_id: "en-01-how-tokenizers-split-text",
          gloss: "切分、拆成小块",
          context: "Most language models read slices of text.",
          collected_at: 1700000000000,
          archived: false,
          card: {
            due: "2026-12-18T00:00:00.000Z",
            stability: 0,
            difficulty: 0,
            elapsed_days: 0,
            scheduled_days: 0,
            learning_steps: 0,
            reps: 0,
            lapses: 0,
            state: 0,
            last_review: null,
          },
          last_rating: null,
          last_reviewed_at: null,
        },
      },
    }),
    outbox: JSON.stringify([{ event_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }]),
    "en:blind_progress": JSON.stringify({
      schemaVersion: 1,
      records: {},
      lastSegmentId: null,
    }),
  };

  const app = await open("../../App.tsx", {
    width: 390,
    height: 844,
    colorScheme: "light",
    storage: seededStorage,
  });

  await app.press("id:sync-dot-trigger");
  await app.waitFor("id:settings-drawer");
  await app.waitFor("id:storage-usage-breakdown");

  expect(app.shows("id:storage-usage-value")).toBe(true);
  expect(app.shows("id:storage-breakdown-cards")).toBe(true);
  expect(app.shows("id:storage-breakdown-outbox")).toBe(true);
  expect(app.shows("id:storage-breakdown-other")).toBe(true);
  expect(app.shows("id:storage-budget-thresholds")).toBe(true);
  expect(app.shows("id:settings-voice-attribution")).toBe(true);
  expect(app.shows("id:settings-whisper-toggle")).toBe(true);

  const drawerText = app.texts().join(" ");
  expect(drawerText).toContain("热数据占用");
  expect(drawerText).toContain("学习进度");
  expect(drawerText).toContain("待同步队列");
  expect(drawerText).toContain("离线缓存");
  expect(drawerText).toContain("1.50 MB");
  expect(drawerText).toContain("3.50 MiB");
  expect(drawerText).toContain("5.00 MiB");
  expect(drawerText).toContain("FUN Japanese Learning");
  expect(drawerText).toContain("arsalan-anwari/kana-sounds");
  expect(drawerText).toContain("CC BY 4.0");
  expect(drawerText).toContain("Tofugu & WaniKani");
  expect(drawerText).toContain("CC BY-SA 4.0");
  expect(drawerText).toContain("57 词");
  expect(drawerText).toContain("Lingua Libre / Fukujinzuke");
  expect(drawerText).toContain("あい・あお・ここ");
  expect(drawerText).toContain("attribution.json");
  expect(drawerText).toContain("Kokoro-82M");
  expect(drawerText).toContain("Apache-2.0");
  expect(drawerText).not.toContain("VOICEVOX");

  for (const forbidden of FORBIDDEN_ANXIETY_TERMS) {
    expect(drawerText).not.toContain(forbidden);
  }

  // Toggle whisperPauseEnabled off and verify persistence
  await app.press("id:settings-whisper-toggle");
  await app.waitUntil(
    () =>
      app.storage().settings !== undefined &&
      JSON.parse(app.storage().settings).whisperPauseEnabled === false,
  );
  // Toggle back on and verify persistence
  await app.press("id:settings-whisper-toggle");
  await app.waitUntil(
    () =>
      app.storage().settings !== undefined &&
      JSON.parse(app.storage().settings).whisperPauseEnabled === true,
  );
});

test("PR-C6: theme-quick-toggle flips from system appearance immediately and desktop 420px drawer preserves token draft across visibility toggle", async () => {
  const app = await open("../../App.tsx", {
    width: 1120,
    height: 800,
    colorScheme: "light",
  });

  // Cold start: system preference with light OS -> Paper Light (#F8F8F7)
  expect(app.shows("id:sidebar-footer")).toBe(true);
  expect(app.shows("id:theme-quick-toggle")).toBe(true);
  expect(app.shows("id:settings-open-button")).toBe(true);
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#f8f8f7ff");

  // Single click on theme-quick-toggle while on "system" (light) immediately switches to Ink Dark (#131318)
  await app.press("id:theme-quick-toggle");
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#131318ff");
  await app.waitUntil(
    () =>
      app.storage().settings !== undefined &&
      JSON.parse(app.storage().settings).themePreference === "dark",
  );

  // Second click flips back to Paper Light (#F8F8F7)
  await app.press("id:theme-quick-toggle");
  expect(
    app.viewStyle("id:koe-app-root")?.backgroundColor?.toLowerCase(),
  ).toBe("#f8f8f7ff");
  await app.waitUntil(
    () =>
      app.storage().settings !== undefined &&
      JSON.parse(app.storage().settings).themePreference === "light",
  );

  // Open 420px right-docked desktop settings drawer via gear icon
  await app.press("id:settings-open-button");
  await app.waitFor("id:settings-drawer");
  expect(app.layout("id:settings-drawer")?.width).toBe(420);

  // Type draft token, toggle visibility eye button twice, verify draft is intact and saves cleanly
  await app.type("id:sync-token-input", "koe-draft-secret-999");
  await app.press("id:sync-token-visibility-toggle");
  await app.press("id:sync-token-visibility-toggle");
  await app.press("id:sync-config-save");

  await app.waitUntil(
    () =>
      app.storage().settings !== undefined &&
      JSON.parse(app.storage().settings).syncToken === "koe-draft-secret-999",
  );
  expect(app.texts().join(" ")).toContain("同步配置已保存");
});
