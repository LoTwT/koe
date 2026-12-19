import { Text, View, cleanup, mount, signal } from "nsh";
import { JaAudioService } from "../ja-audio.ts";
import { JA_BUNDLED_AUDIO_ASSETS } from "../ja-audio-assets.ts";

const REPRESENTATIVE_CLIPS: readonly {
  readonly testID: string;
  readonly kind: "kana" | "word";
  readonly query: string;
}[] = [
  { testID: "bundled-kana-a", kind: "kana", query: "あ" },
  { testID: "bundled-kana-ha", kind: "kana", query: "は" },
  { testID: "bundled-kana-he", kind: "kana", query: "へ" },
  { testID: "bundled-kana-wo", kind: "kana", query: "を" },
  { testID: "bundled-word-ai", kind: "word", query: "あい" },
  { testID: "bundled-word-ao", kind: "word", query: "あお" },
  { testID: "bundled-word-koko", kind: "word", query: "ここ" },
  { testID: "bundled-word-sensei", kind: "word", query: "せんせい" },
];

function JaBundledAudioHarness() {
  const status = signal("idle");
  const activeItem = signal("none");
  const lastAssetPath = signal("none");

  const service = new JaAudioService({
    assets: JA_BUNDLED_AUDIO_ASSETS,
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
      lastAssetPath.set(res.assetPath);
    } else {
      status.set(`err:${res.reason}:${res.itemId ?? res.query ?? ""}`);
      lastAssetPath.set(res.assetPath ?? "none");
    }
    activeItem.set(service.getActiveItemId() ?? "none");
  }

  return (
    <View>
      <Text testID="bundled-status">{() => `status=${status()}`}</Text>
      <Text testID="bundled-active">{() => `active=${activeItem()}`}</Text>
      <Text testID="bundled-path">{() => `path=${lastAssetPath()}`}</Text>
      {REPRESENTATIVE_CLIPS.map((clip) => (
        <View
          testID={clip.testID}
          onPress={() => {
            void runPlay(clip.kind, clip.query);
          }}
        >
          <Text>{clip.query}</Text>
        </View>
      ))}
    </View>
  );
}

mount(JaBundledAudioHarness);
