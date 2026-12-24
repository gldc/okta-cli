import { expect, test } from "bun:test";
import { VERSION } from "../src/version";

test("version is 19.8.0", () => {
  expect(VERSION).toBe("19.8.0");
});
