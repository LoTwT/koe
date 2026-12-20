import { cleanup, mount } from "nsh";
import { AppShell, createShellStore } from "../../shell/index.ts";
import { createJaAppShellSlots } from "../JaWorkspace.tsx";
import sampleAUrl from "./sample-a.m4a";

/**
 * Deterministic test harness mounting the real `AppShell` + `createJaAppShellSlots`
 * with bundled `.m4a` fixtures for selected kana/words and a deterministic RNG
 * so UI tests can verify `VoicePlayer` traces, missing-asset fallback, Q5 requeue,
 * newly unlocked words, drawer-aware shortcuts, and desktop studio behavior.
 */
function makeDeterministicRng(): () => number {
  let state = 0x12345678;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function JaUiHarness() {
  const store = createShellStore();
  cleanup(() => {
    store.dispose();
  });

  const jaSlots = createJaAppShellSlots({
    drawerOpen: store.drawerOpen,
    assets: {
      "ja/kana/a.m4a": sampleAUrl,
      "ja/kana/i.m4a": sampleAUrl,
      "ja/kana/e.m4a": sampleAUrl,
      "ja/kana/o.m4a": sampleAUrl,
      "ja/words/ai.m4a": sampleAUrl,
      "ja/words/ie.m4a": sampleAUrl,
    },
    rng: makeDeterministicRng(),
  });

  return <AppShell store={store} slots={jaSlots} />;
}

mount(JaUiHarness);
