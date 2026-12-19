import { cleanup, mount } from "nsh";
import { createEnShellSlots } from "./src/en/EnWorkspace.tsx";
import { EN_PRODUCTION_MANIFEST_PATH } from "./src/en/index.ts";
import {
  createJaAppShellSlots,
  JA_BUNDLED_AUDIO_ASSETS,
} from "./src/ja/index.ts";
import {
  AppShell,
  createShellStore,
  type AppShellSlots,
  type ShellStore,
} from "./src/shell/index.ts";

export interface AppProps {
  readonly store?: ShellStore;
  readonly slots?: AppShellSlots;
}

export function App(props: AppProps = {}) {
  const ownsStore = props.store === undefined;
  const store = props.store ?? createShellStore();

  if (ownsStore) {
    cleanup(() => {
      store.dispose();
    });
  }

  const jaSlots = createJaAppShellSlots({
    drawerOpen: store.drawerOpen,
    assets: JA_BUNDLED_AUDIO_ASSETS,
  });
  const enSlots = createEnShellSlots({
    drawerOpen: store.drawerOpen,
    whisperPauseEnabled: store.whisperPauseEnabled,
    manifestPath: EN_PRODUCTION_MANIFEST_PATH,
  });

  return (
    <AppShell
      store={store}
      slots={{
        ...jaSlots,
        ...enSlots,
        ...props.slots,
      }}
    />
  );
}

mount(App);
