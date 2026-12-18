import { mount } from "nsh";
import {
  createKoeStorage,
  type StorageBackend,
} from "../../platform/index.ts";
import { AppShell, createShellStore } from "../../shell/index.ts";
import { EN_BLIND_PROGRESS_STORAGE_KEY } from "../en-store.ts";
import { createEnShellSlots } from "../EnWorkspace.tsx";

export function EnQuotaRevealHarness() {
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
  ]);

  const backend: StorageBackend = {
    async getItem(key: string) {
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      if (key === EN_BLIND_PROGRESS_STORAGE_KEY) {
        const err = new Error("ERR_NSH_QUOTA_EXCEEDED: simulated full storage");
        (err as Error & { code: string }).code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      data.set(key, value);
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
  const shellStore = createShellStore({ storage });
  const enSlots = createEnShellSlots();

  return (
    <AppShell
      store={shellStore}
      slots={{
        renderEnWorkspace: enSlots.renderEnWorkspace,
        renderEnSidebarExtra: enSlots.renderEnSidebarExtra,
      }}
    />
  );
}

mount(EnQuotaRevealHarness);
