import { expect, open, test } from "nsh/test";
import {
  JA_BEGINNER_WORDS,
  JA_BEGINNER_WORD_COUNT,
  JA_EMPTY_SLOT_COUNT,
  JA_GRID_COLS,
  JA_GRID_ROWS,
  JA_KANA_EMPTY_SLOTS,
  JA_SEION_COUNT,
  JA_SEION_KANA,
  buildJaKanaGrid,
  getUnlockedWords,
  validateJaManifest,
} from "./kana-manifest.ts";
import {
  JaAudioService,
  NshExclusiveAudioPlayer,
  type JaClipPlayer,
  type NshAudioPlayerLike,
} from "./ja-audio.ts";

test("JA manifest: 46 seion + 4 empty slots = 50 grid cells with valid VOICEVOX readings", () => {
  const result = validateJaManifest();
  expect(result.ok).toBe(true);
  expect(result.errors).toEqual([]);

  expect(JA_SEION_KANA.length).toBe(JA_SEION_COUNT);
  expect(JA_KANA_EMPTY_SLOTS.length).toBe(JA_EMPTY_SLOT_COUNT);
  expect(JA_SEION_KANA.length + JA_KANA_EMPTY_SLOTS.length).toBe(
    JA_GRID_ROWS * JA_GRID_COLS,
  );

  const grid = buildJaKanaGrid();
  expect(grid.length).toBe(JA_GRID_ROWS);
  let kanaCells = 0;
  let emptyCells = 0;
  for (const row of grid) {
    expect(row.length).toBe(JA_GRID_COLS);
    for (const cell of row) {
      if (cell.kind === "kana") {
        kanaCells += 1;
      } else {
        emptyCells += 1;
      }
    }
  }
  expect(kanaCells).toBe(46);
  expect(emptyCells).toBe(4);

  // Key particle-disambiguated VOICEVOX readings
  const byKana = new Map(JA_SEION_KANA.map((k) => [k.kana, k]));
  expect(byKana.get("は")?.voicevoxKana).toBe("ハ'");
  expect(byKana.get("へ")?.voicevoxKana).toBe("ヘ'");
  expect(byKana.get("を")?.katakanaRef).toBe("ヲ");
  expect(byKana.get("を")?.voicevoxKana).toBe("オ'");
  expect(byKana.get("ん")?.voicevoxKana).toBe("ン'");
});

test("JA manifest: 60 beginner words and getUnlockedWords gating", () => {
  expect(JA_BEGINNER_WORDS.length).toBe(JA_BEGINNER_WORD_COUNT);
  expect(getUnlockedWords(new Set())).toEqual([]);

  // Single kana 'こ' unlocks 'ここ' (requiredKana: ['こ']), not 'こえ'
  const onlyKo = getUnlockedWords(new Set(["こ"]));
  expect(onlyKo.map((w) => w.kana)).toEqual(["ここ"]);

  // Partial a-row: あ + い unlocks only あい
  const aAndI = getUnlockedWords(new Set(["あ", "い"]));
  expect(aAndI.map((w) => w.kana)).toEqual(["あい"]);

  // Full a-row unlocks あい, あお, いえ, うえ
  const aRow = getUnlockedWords(["あ", "い", "う", "え", "お"]);
  expect(aRow.map((w) => w.kana)).toEqual(["あい", "あお", "いえ", "うえ"]);

  // Canonical entity IDs (matching src/core/ja-leitner.ts) also work
  const byIds = getUnlockedWords(["ja:kana:a", "ja:kana:o"]);
  expect(byIds.map((w) => w.kana)).toEqual(["あお"]);

  // All 46 kana unlock all 60 beginner words
  const allLit = new Set(JA_SEION_KANA.map((k) => k.kana));
  expect(getUnlockedWords(allLit).length).toBe(60);
});

test("JA manifest: validateJaManifest detects non-seion words and romaji drift", () => {
  const brokenWords = [
    ...JA_BEGINNER_WORDS.slice(0, 59),
    {
      id: "ja:word:broken",
      kana: "がく",
      romaji: "wrong",
      meaningZh: "测试错误词",
      requiredKana: ["が", "く"],
      audioAssetPath: "ja/words/broken.m4a",
      tag: "daily" as const,
    },
  ];
  const result = validateJaManifest(JA_SEION_KANA, brokenWords);
  expect(result.ok).toBe(false);
  expect(result.errors.some((e) => e.includes("non-seion"))).toBe(true);
  expect(result.errors.some((e) => e.includes("romaji mismatch"))).toBe(true);
});

test("JaAudioService: fake speaker trace verifies .m4a play, exclusive dispose on switch, and missing asset safety", async () => {
  const app = await open("./__fixtures__/JaAudioHarness.tsx");

  // 1. Missing asset does not crash and emits zero speaker calls
  await app.press("id:play-missing");
  await app.waitUntil(() =>
    app.texts().includes("status=err:missing_asset:ja:kana:i"),
  );
  expect(app.audio()).toEqual([]);

  // 2. Unknown kana does not crash and emits zero speaker calls
  await app.press("id:play-unknown");
  await app.waitUntil(() =>
    app.texts().includes("status=err:unknown_item:が"),
  );
  expect(app.audio()).toEqual([]);

  // 3. Play bundled .m4a kana 'あ'
  await app.press("id:play-a");
  await app.waitUntil(() => app.texts().includes("status=ok:ja:kana:a"));
  expect(app.texts()).toContain("active=ja:kana:a");

  const afterFirst = app.audio();
  expect(afterFirst.length).toBeGreaterThanOrEqual(1);
  expect(afterFirst[0].command).toBe("open");
  expect(afterFirst[0].src.endsWith(".m4a")).toBe(true);
  expect(afterFirst.some((c) => c.command === "close")).toBe(false);

  // 4. Rapidly switch to word 'あい' -> previous AudioPlayer instance MUST be closed/disposed
  await app.press("id:play-ai");
  await app.waitUntil(() => app.texts().includes("status=ok:ja:word:ai"));
  expect(app.texts()).toContain("active=ja:word:ai");

  const afterSwitch = app.audio();
  const commands = afterSwitch.map((c) => c.command);
  const firstOpenIdx = commands.indexOf("open");
  const firstCloseIdx = commands.indexOf("close");
  const secondOpenIdx = commands.indexOf("open", firstOpenIdx + 1);
  expect(firstOpenIdx).toBeGreaterThanOrEqual(0);
  expect(firstCloseIdx).toBeGreaterThan(firstOpenIdx);
  expect(secondOpenIdx).toBeGreaterThan(firstCloseIdx);

  // 5. Stop disposes the second active instance cleanly
  await app.press("id:stop");
  await app.waitUntil(() => app.texts().includes("status=stopped"));
  expect(app.texts()).toContain("active=none");

  const closeCountAfterStop = app
    .audio()
    .filter((c) => c.command === "close").length;
  expect(closeCountAfterStop).toBe(2);

  // 6. Play again and let fake speaker finish naturally via endAudio()
  await app.press("id:play-a");
  await app.waitUntil(() => app.texts().includes("status=ok:ja:kana:a"));
  await app.endAudio();
  const closeCountAfterEnd = app
    .audio()
    .filter((c) => c.command === "close").length;
  expect(closeCountAfterEnd).toBe(3);

  // 7. Muted mode blocks playback cleanly with zero additional open calls
  const openCountBeforeMute = app
    .audio()
    .filter((c) => c.command === "open").length;
  await app.press("id:toggle-mute");
  await app.press("id:play-a");
  await app.waitUntil(() =>
    app.texts().includes("status=err:muted:ja:kana:a"),
  );
  expect(app.audio().filter((c) => c.command === "open").length).toBe(
    openCountBeforeMute,
  );
});

test("JaAudioService: supports custom JaClipPlayer injection and preemptive disposal under concurrent play()", async () => {
  const events: string[] = [];
  const customPlayer: JaClipPlayer = {
    async play(src, opts) {
      events.push(`play:${src}:v=${opts?.volume ?? 1}`);
    },
    stop() {
      events.push("stop");
    },
    dispose() {
      events.push("dispose");
    },
    getActiveSrc() {
      return null;
    },
  };

  const service = new JaAudioService({
    player: customPlayer,
    assets: { "ja/kana/a.m4a": "asset:/ja/kana/a.m4a" },
    volume: 0.8,
  });

  const okRes = await service.playKana("ja:kana:a");
  expect(okRes.ok).toBe(true);
  expect(events).toEqual(["play:asset:/ja/kana/a.m4a:v=0.8"]);

  // Disposing service with externally-owned player stops it without disposing the external player
  service.dispose();
  expect(events).toEqual(["play:asset:/ja/kana/a.m4a:v=0.8", "stop"]);

  // Preemption race check on NshExclusiveAudioPlayer with deferred play()
  const disposedSrcs: string[] = [];
  let resolveFirst!: () => void;
  let rejectFirst!: (err: Error) => void;
  const fakeFactory = (src: string): NshAudioPlayerLike => {
    let isDisposed = false;
    return {
      on() {
        return () => {};
      },
      play() {
        if (src === "asset:/first.m4a") {
          return new Promise<void>((res, rej) => {
            resolveFirst = res;
            rejectFirst = rej;
          });
        }
        return Promise.resolve();
      },
      pause() {},
      dispose() {
        if (!isDisposed) {
          isDisposed = true;
          disposedSrcs.push(src);
          if (src === "asset:/first.m4a" && rejectFirst) {
            rejectFirst(new Error("disposed while loading"));
          }
        }
      },
    };
  };

  const exclusive = new NshExclusiveAudioPlayer(fakeFactory);
  const p1 = exclusive.play("asset:/first.m4a");
  const p2 = exclusive.play("asset:/second.m4a");
  await Promise.all([p1, p2]);
  // Prevent unused warning if branch changes
  if (false) resolveFirst();

  expect(disposedSrcs).toEqual(["asset:/first.m4a"]);
  expect(exclusive.getActiveSrc()).toBe("asset:/second.m4a");
  exclusive.dispose();
  expect(disposedSrcs).toEqual(["asset:/first.m4a", "asset:/second.m4a"]);
});
