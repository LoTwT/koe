import {
  mount,
  signal,
  Text,
  View,
  type AudioErrorInfo,
  type AudioProgress,
} from "nsh";
import {
  createKoeStorage,
  createVoicePlayer,
  type AudioPlayerLike,
  type StorageBackend,
} from "../../platform/index.ts";
import { AppShell, createShellStore } from "../../shell/index.ts";
import { createEnShellSlots } from "../EnWorkspace.tsx";
import { EN_SEED_SCRIPTS } from "../seed-scripts.ts";
import {
  createCachedAssetEnvelope,
  EN_SEED_STORAGE_KEYS,
  timingsCacheKey,
} from "../seed-loader.ts";
import {
  EN_SEED_PACK_SCHEMA_VERSION,
  tokenizeWords,
  type EnSeedPackManifest,
  type EnWordTimingsFile,
} from "../seed-schema.ts";

/**
 * Test fixture harness for PR-8 UI tests:
 * - Preloads a validated manifest + aligned `word_timings.json` for segment #01
 * - Uses a controllable in-memory AudioPlayer mock that records seek/rate/play calls
 * - Exposes reactive probe counters for zero-putSnapshot verification and seek precision
 * - Supports toggling outbox quota failure and whisperPauseEnabled setting
 */
export function EnRevealInteractiveHarness() {
  const seg0 = EN_SEED_SCRIPTS[0];
  const seg1 = EN_SEED_SCRIPTS[1];

  const manifest: EnSeedPackManifest = {
    version: EN_SEED_PACK_SCHEMA_VERSION,
    generatedAt: "2026-12-18T00:00:00.000Z",
    totalSegments: 2,
    segments: [
      {
        id: seg0.id,
        order: 1,
        tier: seg0.tier,
        title: seg0.title,
        topic: seg0.topic,
        durationSec: seg0.estimatedDurationSec,
        sentenceCount: seg0.sentences.length,
        wordCount: seg0.sentences.reduce((s, t) => s + tokenizeWords(t).length, 0),
        audioPath: "en/reveal01/audio.m4a",
        timingsPath: "en/reveal01/word_timings.json",
        breakdownPath: "en/reveal01/breakdown.json",
        waveformPath: "en/reveal01/waveform.json",
      },
      {
        id: seg1.id,
        order: 2,
        tier: seg1.tier,
        title: seg1.title,
        topic: seg1.topic,
        durationSec: seg1.estimatedDurationSec,
        sentenceCount: seg1.sentences.length,
        wordCount: seg1.sentences.reduce((s, t) => s + tokenizeWords(t).length, 0),
        audioPath: "en/reveal02/audio.m4a",
        timingsPath: "en/reveal02/word_timings.json",
        breakdownPath: "en/reveal02/breakdown.json",
        waveformPath: "en/reveal02/waveform.json",
      },
    ],
    hashAlgorithm: "hmac-sha256",
  };

  const allTokens: Array<{ word: string; sentenceIndex: number }> = [];
  for (let s = 0; s < seg0.sentences.length; s += 1) {
    for (const tok of tokenizeWords(seg0.sentences[s]!)) {
      allTokens.push({ word: tok, sentenceIndex: s });
    }
  }
  const totalMs = seg0.estimatedDurationSec * 1000;
  const wordTimings: EnWordTimingsFile = {
    segmentId: seg0.id,
    alignedOnFormat: "m4a",
    audioDurationMs: totalMs,
    words: allTokens.map((item, idx) => {
      const startMs = Math.floor((idx * totalMs) / allTokens.length);
      const endMs = Math.floor(((idx + 1) * totalMs) / allTokens.length);
      return {
        index: idx,
        word: item.word,
        startMs,
        endMs: Math.max(startMs, endMs),
        sentenceIndex: item.sentenceIndex,
      };
    }),
  };

  const data = new Map<string, string>([
    [
      "settings",
      JSON.stringify({
        activeChannel: "en",
        themePreference: "light",
        syncApiUrl: "https://koe-api.eruoo.dev",
        syncToken: "",
        whisperPauseEnabled: true,
      }),
    ],
    [EN_SEED_STORAGE_KEYS.MANIFEST, JSON.stringify(manifest)],
    [
      timingsCacheKey(seg0.id),
      JSON.stringify(
        createCachedAssetEnvelope(wordTimings, {
          assetPath: "en/reveal01/word_timings.json",
          manifestVersion: EN_SEED_PACK_SCHEMA_VERSION,
        }),
      ),
    ],
  ]);

  let failOutboxQuota = false;
  const cardsWrites = signal(0);
  const outboxLen = signal(0);
  const lastSeekSec = signal(-1);
  const lastRate = signal(1.0);
  const playCalls = signal(0);
  let activeProgressListeners = new Set<(e: AudioProgress) => void>();
  let activeErrorListeners = new Set<(e: AudioErrorInfo) => void>();
  const lastOutboxJson = signal("[]");

  const backend: StorageBackend = {
    async getItem(key: string) {
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      if (key.startsWith("cards:")) {
        cardsWrites.set(cardsWrites() + 1);
      }
      if (failOutboxQuota && key === "outbox") {
        const err = new Error("ERR_NSH_QUOTA_EXCEEDED: outbox quota full");
        (err as Error & { code: string }).code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      data.set(key, value);
      if (key === "outbox") {
        lastOutboxJson.set(value);
        try {
          const parsed = JSON.parse(value) as unknown[];
          outboxLen.set(Array.isArray(parsed) ? parsed.length : 0);
        } catch {
          outboxLen.set(0);
        }
      }
    },
    async removeItem(key: string) {
      data.delete(key);
    },
    async keys() {
      return Array.from(data.keys());
    },
    async clear() {
      data.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const voicePlayer = createVoicePlayer({
    createPlayer: (_src, opts): AudioPlayerLike => {
      const progressListeners = new Set<(e: AudioProgress) => void>();
      const errorListeners = new Set<(e: AudioErrorInfo) => void>();
      activeProgressListeners = progressListeners;
      activeErrorListeners = errorListeners;
      let currentTime = 0;
      let rate = opts?.rate ?? 1.0;
      let volume = opts?.volume ?? 1.0;
      let loop = opts?.loop ?? false;
      let state: "idle" | "loading" | "playing" | "paused" | "ended" = "idle";
      lastRate.set(rate);

      return {
        on: ((event: string, listener: unknown) => {
          if (event === "progress") {
            const fn = listener as (e: AudioProgress) => void;
            progressListeners.add(fn);
            return () => {
              progressListeners.delete(fn);
            };
          }
          if (event === "error") {
            const fn = listener as (e: AudioErrorInfo) => void;
            errorListeners.add(fn);
            return () => {
              errorListeners.delete(fn);
            };
          }
          return () => {};
        }) as AudioPlayerLike["on"],
        async play() {
          state = "playing";
          playCalls.set(playCalls() + 1);
        },
        preload() {},
        pause() {
          state = "paused";
        },
        seek(sec: number) {
          currentTime = sec;
          lastSeekSec.set(sec);
        },
        get volume() {
          return volume;
        },
        set volume(v: number) {
          volume = v;
        },
        get rate() {
          return rate;
        },
        set rate(r: number) {
          rate = r;
          lastRate.set(r);
        },
        get loop() {
          return loop;
        },
        set loop(l: boolean) {
          loop = l;
        },
        get currentTime() {
          return currentTime;
        },
        get duration() {
          return seg0.estimatedDurationSec;
        },
        get state() {
          return state;
        },
        dispose() {
          state = "idle";
          progressListeners.clear();
          errorListeners.clear();
        },
      };
    },
  });

  const shellStore = createShellStore({ storage, voicePlayer });
  const enSlots = createEnShellSlots({
    drawerOpen: shellStore.drawerOpen,
    whisperPauseEnabled: shellStore.whisperPauseEnabled,
    whisperPauseMs: 3000,
    whisperSilentSentenceMs: 120,
  });

  return (
    <View style={{ flex: 1 }}>
      <AppShell
        store={shellStore}
        slots={{
          renderEnWorkspace: enSlots.renderEnWorkspace,
          renderEnSidebarExtra: enSlots.renderEnSidebarExtra,
        }}
      />
      {/* Test control & probe bar */}
      <View style={{ flexDirection: "row", height: 24, gap: 6 }}>
        <View
          testID="harness-toggle-outbox-quota"
          role="button"
          onPress={() => {
            failOutboxQuota = !failOutboxQuota;
          }}
        >
          <Text>toggle-quota</Text>
        </View>
        <View
          testID="harness-disable-whisper"
          role="button"
          onPress={() => {
            void shellStore.setWhisperPauseEnabled(false);
          }}
        >
          <Text>disable-whisper</Text>
        </View>
        <View
          testID="harness-emit-sentence0-end"
          role="button"
          onPress={() => {
            const s0Last = wordTimings.words
              .filter((w) => w.sentenceIndex === 0)
              .slice(-1)[0];
            const endSec = s0Last ? s0Last.endMs / 1000 : 9;
            for (const fn of activeProgressListeners) {
              fn({ currentTime: endSec, duration: seg0.estimatedDurationSec });
            }
          }}
        >
          <Text>emit-s0-end</Text>
        </View>
        <View
          testID="harness-emit-audio-error"
          role="button"
          onPress={() => {
            for (const fn of activeErrorListeners) {
              fn({ code: "ERR_TEST_DECODE", message: "Simulated decoder error" });
            }
          }}
        >
          <Text>emit-error</Text>
        </View>
        <Text testID="harness-probe">
          {() =>
            `seek:${lastSeekSec().toFixed(2)}|rate:${lastRate()}|plays:${playCalls()}|cardsWrites:${cardsWrites()}|outboxLen:${outboxLen()}`
          }
        </Text>
        <Text testID="harness-outbox-json">{() => `outbox:${lastOutboxJson()}`}</Text>
      </View>
    </View>
  );
}

mount(EnRevealInteractiveHarness);
