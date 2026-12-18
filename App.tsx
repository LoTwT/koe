import { mount } from "nsh";
import { createEnShellSlots } from "./src/en/EnWorkspace.tsx";
import { AppShell } from "./src/shell/index.ts";

export function App() {
  const enSlots = createEnShellSlots();
  return (
    <AppShell
      slots={{
        renderEnWorkspace: enSlots.renderEnWorkspace,
        renderEnSidebarExtra: enSlots.renderEnSidebarExtra,
      }}
    />
  );
}

mount(App);
