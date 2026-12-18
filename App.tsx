import { mount } from "nsh";
import { createJaAppShellSlots } from "./src/ja/index.ts";
import { AppShell, type AppShellSlots } from "./src/shell/index.ts";

export interface AppProps {
  readonly slots?: AppShellSlots;
}

export function App(props: AppProps = {}) {
  const jaSlots = createJaAppShellSlots();
  return (
    <AppShell
      slots={{
        ...jaSlots,
        ...props.slots,
      }}
    />
  );
}

mount(App);
