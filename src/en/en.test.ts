import { test } from "nsh/test";
import { registerEnTestCases } from "./en.spec-cases.ts";

registerEnTestCases((name, fn) => {
  test(name, fn);
});
