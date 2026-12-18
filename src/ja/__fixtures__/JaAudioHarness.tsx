import { Text, View, cleanup, mount, signal } from "nsh";
import { JaAudioService } from "../ja-audio.ts";
import sampleAUrl from "./sample-a.m4a";

function JaAudioHarness() {
  const status = signal("idle");
  const activeItem = signal("none");
  const muted = signal(false);

  const service = new JaAudioService({
    assets: {
      "ja/kana/a.m4a": sampleAUrl,
      "ja/words/ai.m4a": sampleAUrl,
    },
  });

  cleanup(() => {
    service.dispose();
  });

  async function runPlay(kind: "kana" | "word", query: string) {
    const res =
      kind === "kana"
        ? await service.playKana(query)
        : await service.playWord(query);
    if (res.ok) {
      status.set(`ok:${res.itemId}`);
    } else {
      status.set(`err:${res.reason}:${res.itemId ?? res.query ?? ""}`);
    }
    activeItem.set(service.getActiveItemId() ?? "none");
  }

  return (
    <View>
      <Text testID="status">{() => `status=${status()}`}</Text>
      <Text testID="active">{() => `active=${activeItem()}`}</Text>
      <Text testID="muted">{() => `muted=${muted() ? "yes" : "no"}`}</Text>
      <View
        testID="play-a"
        onPress={() => {
          void runPlay("kana", "あ");
        }}
      >
        <Text>Play a</Text>
      </View>
      <View
        testID="play-ai"
        onPress={() => {
          void runPlay("word", "あい");
        }}
      >
        <Text>Play ai</Text>
      </View>
      <View
        testID="play-missing"
        onPress={() => {
          void runPlay("kana", "い");
        }}
      >
        <Text>Play missing</Text>
      </View>
      <View
        testID="play-unknown"
        onPress={() => {
          void runPlay("kana", "が");
        }}
      >
        <Text>Play unknown</Text>
      </View>
      <View
        testID="stop"
        onPress={() => {
          service.stop();
          status.set("stopped");
          activeItem.set(service.getActiveItemId() ?? "none");
        }}
      >
        <Text>Stop</Text>
      </View>
      <View
        testID="toggle-mute"
        onPress={() => {
          const next = !muted();
          muted.set(next);
          service.setMuted(next);
          activeItem.set(service.getActiveItemId() ?? "none");
        }}
      >
        <Text>Toggle mute</Text>
      </View>
    </View>
  );
}

mount(JaAudioHarness);
