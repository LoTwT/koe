import { cleanup, mount } from "nsh";
import { AppShell } from "../AppShell.tsx";
import { createShellStore } from "../shell-store.ts";

export function IosA2hsHarness() {
  const store = createShellStore();

  cleanup(() => {
    store.dispose();
  });

  return <AppShell store={store} iosA2hsOverride={true} />;
}

mount(IosA2hsHarness);
