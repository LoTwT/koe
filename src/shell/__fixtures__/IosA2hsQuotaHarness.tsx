import { cleanup, mount } from "nsh";
import { createKoeStorage, type StorageBackend } from "../../platform/index.ts";
import { AppShell } from "../AppShell.tsx";
import { createShellStore } from "../shell-store.ts";

function createQuotaFailingDismissBackend(): StorageBackend {
  const data = new Map<string, string>();
  return {
    async getItem(key: string): Promise<string | null> {
      return data.get(key) ?? null;
    },
    async setItem(key: string, value: string): Promise<void> {
      if (key === "ui:ios_a2hs_dismissed") {
        const err = new Error("ERR_NSH_QUOTA_EXCEEDED: simulated dismiss quota");
        (err as Error & { code: string }).code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      data.set(key, value);
    },
    async removeItem(key: string): Promise<void> {
      data.delete(key);
    },
    async keys(): Promise<string[]> {
      return Array.from(data.keys());
    },
    async clear(): Promise<void> {
      data.clear();
    },
  };
}

export function IosA2hsQuotaHarness() {
  const storage = createKoeStorage({
    backend: createQuotaFailingDismissBackend(),
  });
  const store = createShellStore({ storage });

  cleanup(() => {
    store.dispose();
  });

  return <AppShell store={store} iosA2hsOverride={true} />;
}

mount(IosA2hsQuotaHarness);
