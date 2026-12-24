import { afterEach, describe, expect, test } from "bun:test";
import { terminalIO } from "../src/cli/context";
import { testCtx, runTest } from "./fixtures/ctx";
import { startServer } from "./fixtures/server";

let srv: ReturnType<typeof startServer>;
afterEach(() => srv?.stop());

function pagedServer(path: string) {
  srv = startServer([]);
  srv.add({ method: "GET", path, handler: (_req, url) => {
    const page = Number(url.searchParams.get("after") ?? 1);
    const headers: Record<string, string> = page < 3 ? { Link: `<${srv.url}${path}?after=${page + 1}>; rel="next"` } : {};
    return Response.json([{ id: `${page}a`, profile: { login: `${page}a`, department: "IT" } }, { id: `${page}b`, profile: { login: `${page}b` } }], { headers });
  } });
}

async function progressOf(argv: string[]) {
  const t = testCtx(srv.url);
  const seen: (string | null)[] = [];
  t.ctx.io.progress = (text) => { seen.push(text); };
  expect(await runTest(argv, t.ctx)).toBe(0);
  return { seen, out: t.out.join("") };
}

describe("fetch progress", () => {
  test("getAll and getAuto commands report a running total, then clear it", async () => {
    for (const [argv, path] of [[["users", "list"], "/api/v1/users"], [["raw", "/users"], "/api/v1/users"]] as const) {
      pagedServer(path);
      expect((await progressOf([...argv])).seen).toEqual(["Fetched 2 items...", "Fetched 4 items...", null]);
      srv.stop();
    }
  });

  test("a single page and -v show no progress", async () => {
    srv = startServer([{ method: "GET", path: "/api/v1/users", body: [{ id: "1", profile: { login: "a" } }] }]);
    expect((await progressOf(["users", "list"])).seen).toEqual([null]);
    srv.stop();
    pagedServer("/api/v1/users");
    expect((await progressOf(["users", "list", "-v"])).seen.filter(Boolean)).toEqual([]);
  });

  test("--add-output-fields extends the default table", async () => {
    pagedServer("/api/v1/users");
    const { out } = await progressOf(["users", "list", "--add-output-fields", "profile.department"]);
    expect(out.split("\n")[0]).toMatch(/^1a .*IT/);
  });
});

describe("terminalIO", () => {
  test("removes the status line before other output, and only when one is shown", () => {
    const err: string[] = [], out: string[] = [];
    const io = terminalIO({ write: (s) => out.push(s) }, { write: (s) => err.push(s), isTTY: true });
    io.progress!("Fetched 2 items...");
    io.out("x");
    io.err("y");
    io.progress!(null);
    expect(out).toEqual(["x"]);
    expect(err).toEqual(["Fetched 2 items...", "\r\x1b[2K", "y"]);
  });

  test("has no progress when stderr is not a terminal", () => {
    expect(terminalIO({ write: () => {} }, { write: () => {} }).progress).toBeUndefined();
  });
});
