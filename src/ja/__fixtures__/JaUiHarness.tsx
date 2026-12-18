import { mount } from "nsh";
import { AppShell } from "../../shell/index.ts";
import { createJaAppShellSlots } from "../JaWorkspace.tsx";
import sampleAUrl from "./sample-a.m4a";

/**
 * Deterministic test harness mounting the real `AppShell` + `createJaAppShellSlots`
 * with bundled `.m4a` fixtures for selected kana/words and a deterministic RNG
 * so UI tests can verify `VoicePlayer` traces, missing-asset fallback, Q5 requeue,
 * newly unlocked words, and desktop keyboard shortcuts without flaky randomness.
 */
function makeDeterministicRng(): () => number {
  let state = 0x12345678;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function JaUiHarness() {
  const jaSlots = createJaAppShellSlots({
    assets: {
      "ja/kana/a.m4a": sampleAUrl,
      "ja/kana/i.m4a": sampleAUrl,
      "ja/kana/e.m4a": sampleAUrl,
      "ja/kana/o.m4a": sampleAUrl,
      "ja/words/ai.m4a": sampleAUrl,
    },
    rng: makeDeterministicRng(),
  });

  return <AppShell slots={jaSlots} />;
}

mount(JaUiHarness);
