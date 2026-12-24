import { expect, test } from "bun:test";
import { VERSION } from "../src/version";

test("version is 19.7.0", () => {
  expect(VERSION).toBe("19.7.0");
});
