import { cleanup, mount } from "nsh";
import { createJaAppShellSlots } from "./src/ja/index.ts";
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
  });

  return (
    <AppShell
      store={store}
      slots={{
        ...jaSlots,
        ...props.slots,
      }}
    />
  );
}

mount(App);
