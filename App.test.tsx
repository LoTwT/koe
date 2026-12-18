import { expect, open, test } from "nsh/test";

test("renders minimal koe shell", async () => {
  const app = await open("./App.tsx");
  expect(app.texts()).toContain("koe");
});
