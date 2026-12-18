import { mount } from "nsh";
import { AppShell } from "./src/shell/index.ts";

export function App() {
  return <AppShell />;
}

mount(App);
