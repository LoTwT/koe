import { mount } from "nsh";
import { AppShell } from "../../shell/index.ts";
import { createEnShellSlots } from "../EnWorkspace.tsx";

export const EN_HARNESS_MANIFEST_PATH =
  "en/packs/1.0.0/harness-auto-sync/manifest.json" as const;

export function EnAutoSyncHarness() {
  const enSlots = createEnShellSlots({
    manifestPath: EN_HARNESS_MANIFEST_PATH,
  });

  return (
    <AppShell
      slots={{
        renderEnWorkspace: enSlots.renderEnWorkspace,
        renderEnSidebarExtra: enSlots.renderEnSidebarExtra,
      }}
    />
  );
}

mount(EnAutoSyncHarness);
