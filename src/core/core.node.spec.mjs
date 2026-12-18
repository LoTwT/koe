import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { registerCoreTestCases } from "./core.spec-cases.ts";

test("src/core/ runtime purity: zero nsh/* or node:* imports in production modules", () => {
  const coreDir = dirname(fileURLToPath(import.meta.url));
  const files = readdirSync(coreDir).filter(
    (name) =>
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".spec-cases.ts"),
  );
  assert.ok(files.length >= 5, "expected at least 5 core module files");
  for (const file of files) {
    const content = readFileSync(join(coreDir, file), "utf8");
    assert.doesNotMatch(
      content,
      /from\s+["'](nsh(?:\/[^"']*)?|node:[^"']+)["']/,
      `${file} must not import platform-specific nsh/* or node:* modules`,
    );
  }
});

registerCoreTestCases((name, fn) => {
  test(name, fn);
});
