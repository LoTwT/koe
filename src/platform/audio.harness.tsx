import { cleanup, mount, signal, Text, View } from "nsh";
import { createVoicePlayer } from "./audio.ts";

/**
 * Minimal headless test harness for exercising `VoicePlayer` against the real
 * NSH `AudioPlayer` backend in `nsh test` (`app.audio()` / `app.endAudio()`).
 */
function VoicePlayerTestHarness() {
  const player = createVoicePlayer();
  const statusText = signal("idle");

  const unsubState = player.onStateChange((snap) => {
    statusText.set(`${snap.state}:${snap.src ?? "none"}`);
  });

  cleanup(() => {
    unsubState();
    player.dispose();
  });

  return (
    <View>
      <Text testID="voice-status">{statusText()}</Text>
      <View
        testID="voice-play-ja"
        onPress={() => {
          void player.play("asset:/audio/ja/a.m4a", { rate: 1.0 });
        }}
      >
        <Text>Play JA</Text>
      </View>
      <View
        testID="voice-rate-slow"
        onPress={() => {
          player.setRate(0.85);
        }}
      >
        <Text>Rate 0.85x</Text>
      </View>
      <View
        testID="voice-seek"
        onPress={() => {
          player.seek(2.5);
        }}
      >
        <Text>Seek 2.5s</Text>
      </View>
      <View
        testID="voice-play-en"
        onPress={() => {
          void player.play("https://koe-cdn.eruoo.dev/en/clip-01.m4a", {
            startAt: 1.5,
          });
        }}
      >
        <Text>Play EN</Text>
      </View>
      <View
        testID="voice-stop"
        onPress={() => {
          player.stop();
        }}
      >
        <Text>Stop</Text>
      </View>
    </View>
  );
}

mount(VoicePlayerTestHarness);
