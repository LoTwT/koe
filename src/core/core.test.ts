import { expect, test } from "nsh/test";
import { registerCoreTestCases } from "./core.spec-cases.ts";

test("QuickJS runtime: Date.prototype is frozen and patched ts-fsrs loads cleanly", () => {
  expect(Object.isExtensible(Date.prototype)).toBe(false);
});

registerCoreTestCases((name, fn) => {
  test(name, fn);
});
