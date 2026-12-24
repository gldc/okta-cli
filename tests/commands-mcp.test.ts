import { describe, expect, test } from "bun:test";
import { runTest, testCtx } from "./fixtures/ctx";

describe("mcp tools", () => {
  test("lists tools as JSON, read-only filter, include glob", async () => {
    const { ctx, out } = testCtx("http://127.0.0.1:1");
    expect(await runTest(["mcp", "tools", "-j"], ctx)).toBe(0);
    const all = JSON.parse(out.join(""));
    expect(all.length).toBeGreaterThan(700);
    expect(all.some((t: any) => t.name.startsWith("mcp_"))).toBe(false);
    out.length = 0;
    expect(await runTest(["mcp", "tools", "-j", "--read-only", "--include", "users_*"], ctx)).toBe(0);
    const ro = JSON.parse(out.join(""));
    expect(ro.length).toBeGreaterThan(5);
    expect(ro.every((t: any) => t.readOnly && t.name.startsWith("users_"))).toBe(true);
  });
  test("env defaults: OKTA_MCP_READ_ONLY=1 and OKTA_MCP_INCLUDE", async () => {
    const { ctx, out } = testCtx("http://127.0.0.1:1");
    ctx.env = { OKTA_MCP_READ_ONLY: "1", OKTA_MCP_INCLUDE: "groups_*,users_list" };
    expect(await runTest(["mcp", "tools", "-j"], ctx)).toBe(0);
    const t = JSON.parse(out.join(""));
    expect(t.every((x: any) => x.readOnly)).toBe(true);
    expect(t.some((x: any) => x.name === "users_list")).toBe(true);
    expect(t.some((x: any) => x.name === "users_get")).toBe(false);
  });
  test("table mode (no -j) prints a real table, not a field-not-found warning", async () => {
    const { ctx, out, err } = testCtx("http://127.0.0.1:1");
    expect(await runTest(["mcp", "tools", "--include", "groups_list"], ctx)).toBe(0);
    const stdout = out.join("");
    expect(stdout).toContain("groups_list");
    expect(err.join("")).not.toContain("never filled or non-existant");
  });
  test("--no-read-only on the command line overrides OKTA_MCP_READ_ONLY=1", async () => {
    const { ctx, out } = testCtx("http://127.0.0.1:1");
    ctx.env = { OKTA_MCP_READ_ONLY: "1", OKTA_MCP_INCLUDE: "users_*" };
    expect(await runTest(["mcp", "tools", "-j", "--no-read-only"], ctx)).toBe(0);
    const t = JSON.parse(out.join(""));
    expect(t.some((x: any) => x.readOnly === false)).toBe(true);
  });
  test("mcp serve is registered with host/port/path options", async () => {
    const { ctx, out, err } = testCtx("http://127.0.0.1:1");
    await runTest(["mcp", "serve", "--help"], ctx);
    const help = out.join("") + err.join("");
    expect(help).toContain("--host");
    expect(help).toContain("--port");
    expect(help).toContain("--read-only");
  });
  test("mcp serve/stdio reject a bad rate limit or allowed origin before serving", async () => {
    for (const [argv, env, message] of [
      [["mcp", "stdio", "--rate-limit", "0"], {}, "rate limit must be a whole number"],
      [["mcp", "serve"], { OKTA_MCP_RATE_LIMIT: "lots" }, "rate limit must be a whole number"],
      [["mcp", "serve", "--allow-origin", "https://app.example.com"], {}, "Allowed origins are hostnames"],
      [["mcp", "serve"], { OKTA_MCP_ALLOWED_ORIGINS: "app.example.com:8080" }, "Allowed origins are hostnames"],
    ] as const) {
      const { ctx, err } = testCtx("http://127.0.0.1:1");
      ctx.env = env;
      expect(await runTest([...argv], ctx)).toBe(255);
      expect(err.join("")).toContain(message);
    }
  });
});
