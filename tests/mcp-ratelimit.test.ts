import { describe, expect, test } from "bun:test";
import { rateLimiter } from "../src/mcp/ratelimit";

describe("rateLimiter", () => {
  test("allows the full budget at once, then says how long to wait", () => {
    let t = 0;
    const l = rateLimiter(2, () => t);
    expect([l.take(), l.take()]).toEqual([0, 0]);
    expect(l.take()).toBe(30); // 2 per minute is one every 30 seconds
    t = 29_000;
    expect(l.take()).toBe(1);
    t = 30_000;
    expect(l.take()).toBe(0);
    expect(l.take()).toBe(30);
  });
  test("an idle period never saves up more than one minute's budget", () => {
    let t = 0;
    const l = rateLimiter(2, () => t);
    t = 3_600_000;
    expect([l.take(), l.take()]).toEqual([0, 0]);
    expect(l.take()).toBeGreaterThan(0);
  });
});
