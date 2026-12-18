import { cleanup, mount, View } from "nsh";
import {
  createKoeStorage,
  createVoicePlayer,
  type StorageBackend,
} from "../../platform/index.ts";
import { AppShell } from "../../shell/AppShell.tsx";
import { createShellStore } from "../../shell/shell-store.ts";
import { createSyncClient } from "../../sync/index.ts";
import { createEnStore } from "../en-store.ts";
import { createEnShellSlots } from "../EnWorkspace.tsx";
import { EN_SEED_SCRIPTS } from "../seed-scripts.ts";

/**
 * Deterministic UI harness for R4 regression:
 * Starts with one persisted EN vocab entry in outbox, injects a `backend.keys()`
 * read failure during cold start so `ensureHydrated()` and `openVault()` encounter
 * a real read error, then exposes a toggle button to heal storage and verify
 * `en-vault-retry-load-btn` recovers the saved word without ever showing empty vault.
 */
export function EnVaultReadErrorHarness() {
  const seg = EN_SEED_SCRIPTS[0]!;
  const persisted = new Map<string, string>([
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
    [
      "outbox",
      JSON.stringify([
        {
          event_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          device_id: "dev-r4",
          schema_version: 1,
          channel: "en",
          entity_type: "en_vocab",
          entity_id: "en:vocab:slices",
          kind: "en_vocab_collect",
          payload: {
            word: "slices",
            lemma: "slices",
            clip_id: seg.id,
            gloss: "切分、拆成小块",
            context: seg.sentences[0]!,
          },
          occurred_at: 1766000000000,
        },
      ]),
    ],
  ]);

  let failKeys = true;

  const backend: StorageBackend = {
    async getItem(key: string): Promise<string | null> {
      return persisted.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
      persisted.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      persisted.delete(key);
    },
    async keys(): Promise<string[]> {
      if (failKeys) {
        const err = new Error("simulated backend.keys failure");
        (err as Error & { code: string }).code = "ERR_KEYS_IO";
        throw err;
      }
      return Array.from(persisted.keys());
    },
    async clear(): Promise<void> {
      persisted.clear();
    },
  };

  const storage = createKoeStorage({ backend });
  const voicePlayer = createVoicePlayer();
  const syncClient = createSyncClient({ storage });
  const shellStore = createShellStore({ storage, voicePlayer, syncClient });
  const enStore = createEnStore({ storage, voicePlayer, syncClient });

  cleanup(() => {
    enStore.dispose();
    shellStore.dispose();
  });

  const enSlots = createEnShellSlots({
    store: enStore,
    drawerOpen: shellStore.drawerOpen,
    whisperPauseEnabled: shellStore.whisperPauseEnabled,
  });

  return (
    <View style={{ flex: 1 }}>
      <View
        testID="r4-heal-storage-btn"
        role="button"
        onPress={() => {
          failKeys = false;
        }}
        style={{ height: 24 }}
      />
      <AppShell store={shellStore} slots={enSlots} />
    </View>
  );
}

mount(EnVaultReadErrorHarness);
