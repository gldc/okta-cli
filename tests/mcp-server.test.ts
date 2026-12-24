import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { buildProgram } from "../src/cli/program";
import { buildCatalog, filterCatalog } from "../src/mcp/catalog";
import { invokeTool } from "../src/mcp/invoke";
import { rateLimiter } from "../src/mcp/ratelimit";
import { serveHttp, type HttpOptions } from "../src/mcp/server";
import { OktaClient } from "../src/okta/client";
import { testCtx } from "./fixtures/ctx";
import { startServer } from "./fixtures/server";

const okta = startServer([{ method: "GET", path: "/api/v1/groups", body: [{ id: "00g1", type: "OKTA_GROUP", profile: { name: "Everyone", description: "" } }] }]);
const client = new OktaClient(okta.url, "tok", { sleep: async () => {} });
const defs = filterCatalog(buildCatalog(buildProgram(testCtx(okta.url).ctx)), { include: ["groups_*", "users_list"] });
const logs: string[] = [];
const servers: { stop(): void }[] = [];
function serve(opts: Partial<HttpOptions> = {}, perMinute = 1000) {
  const s = serveHttp({
    defs, version: "test", log: (l) => logs.push(l), limiter: rateLimiter(perMinute),
    invoke: (d, i) => invokeTool(d, i, { getClient: async () => client, env: {} }),
  }, { host: "127.0.0.1", port: 0, path: "/mcp", ...opts });
  servers.push(s);
  return s;
}
const http = serve();
afterAll(() => { for (const s of servers) s.stop(); okta.stop(); });

const LATEST = "2026-07-28";
const eras: { name: string; mode: "legacy" | { pin: string } }[] = [
  { name: `${LATEST} client`, mode: { pin: LATEST } },
  { name: "2025-11-25 client", mode: "legacy" },
];

async function connect(mode: (typeof eras)[number]["mode"], url = http.url) {
  const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode } });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return c;
}

// A raw 2026-07-28 request, for what the client library hides.
function post(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, port = http.port) {
  const _meta = { "io.modelcontextprotocol/protocolVersion": LATEST, "io.modelcontextprotocol/clientCapabilities": {} };
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": LATEST, "mcp-method": method, ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}), ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }),
  });
}

describe("mcp http server", () => {
  test("healthz", async () => {
    const r = await fetch(`${http.url}/healthz`);
    expect(r.status).toBe(200);
    expect((await r.json()).tools).toBe(defs.length);
  });
  test("unknown path 404", async () => { expect((await fetch(`${http.url}/nope`, { method: "POST" })).status).toBe(404); });
});

describe.each(eras)("mcp http server, $name", ({ mode }) => {
  test("connect + tools/list + tools/call", async () => {
    const c = await connect(mode);
    const tools = await c.listTools();
    expect(tools.tools.length).toBe(defs.length);
    const gl = tools.tools.find((t) => t.name === "groups_list")!;
    expect(gl.inputSchema.type).toBe("object");
    expect(gl.annotations?.readOnlyHint).toBe(true);
    logs.length = 0;
    const r = await c.callTool({ name: "groups_list", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect((r.content as any[])[0].text).toContain("00g1");
    expect(logs.some((l) => l.startsWith("mcp tool=groups_list code=0"))).toBe(true);
    await c.close();
  });
  test("tool error surfaces as isError", async () => {
    const c = await connect(mode);
    const r = await c.callTool({ name: "groups_get", arguments: { [defs.find((d) => d.name === "groups_get")!.args[0]!.name]: "nomatch" } });
    expect(r.isError).toBe(true);
    await c.close();
  });
  test("invalid arguments are a tool error, and nothing reaches Okta", async () => {
    const c = await connect(mode);
    const before = okta.calls.length;
    const r = await c.callTool({ name: "groups_list", arguments: { all: "yes" } });
    expect(r.isError).toBe(true);
    expect((r.content as any[])[0].text).toContain("all must be boolean");
    expect(okta.calls.length).toBe(before);
    await c.close();
  });
  test("unknown tool is a protocol error", async () => {
    const c = await connect(mode);
    await expect(c.callTool({ name: "nope", arguments: {} })).rejects.toMatchObject({ code: -32602, message: "Unknown tool: nope" });
    await c.close();
  });
  test("two concurrent calls (stateless)", async () => {
    const c = await connect(mode);
    const [a, b] = await Promise.all([c.callTool({ name: "groups_list", arguments: {} }), c.callTool({ name: "groups_list", arguments: {} })]);
    expect(a.isError).toBeFalsy(); expect(b.isError).toBeFalsy();
    await c.close();
  });
  test("the rate limit is shared by all clients, and refused calls never reach Okta", async () => {
    const s = serve({}, 2);
    const [a, b] = [await connect(mode, s.url), await connect(mode, s.url)];
    await a.callTool({ name: "groups_list", arguments: {} });
    await b.callTool({ name: "groups_list", arguments: {} });
    const before = okta.calls.length;
    const r = await a.callTool({ name: "groups_list", arguments: {} });
    expect(r.isError).toBe(true);
    expect((r.content as any[])[0].text).toMatch(/^Rate limit reached\. Retry in \d+ seconds\.$/);
    expect(okta.calls.length).toBe(before);
    await a.close(); await b.close();
  });
});

describe("mcp 2026-07-28 wire format", () => {
  test("server/discover lists the supported version, capabilities and identity", async () => {
    const r = await post("server/discover");
    expect(r.status).toBe(200);
    const { result } = await r.json();
    expect(result).toMatchObject({ resultType: "complete", supportedVersions: expect.arrayContaining([LATEST]), capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
    expect(result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "okta-cli", version: "test" });
  });
  test("results carry resultType, and tools/list the cache fields", async () => {
    expect((await (await post("tools/list")).json()).result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect((await (await post("tools/call", { name: "groups_list", arguments: {} })).json()).result.resultType).toBe("complete");
  });
  test("headers that don't match the body are refused", async () => {
    for (const h of [{ "mcp-method": "tools/list" }, { "mcp-name": "groups_get" }] as Record<string, string>[]) {
      const r = await post("tools/call", { name: "groups_list", arguments: {} }, h);
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe(-32020);
    }
  });
  test("an unsupported version is refused with the supported ones", async () => {
    const r = await fetch(`${http.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    expect(r.status).toBe(400);
    const { error } = await r.json();
    expect(error.code).toBe(-32022);
    expect(error.data.supported).toContain(LATEST);
  });
});

describe("mcp http Origin and Host checks", () => {
  const call = (headers: Record<string, string>, port: number) => post("tools/call", { name: "groups_list", arguments: {} }, headers, port);
  test("loopback bind: local origins and no Origin pass, others get 403 before the tool runs", async () => {
    expect((await call({}, http.port)).status).toBe(200);
    expect((await call({ origin: "http://localhost:3000" }, http.port)).status).toBe(200);
    const before = okta.calls.length;
    for (const origin of ["https://evil.example", "null"]) expect((await call({ origin }, http.port)).status).toBe(403);
    expect(okta.calls.length).toBe(before);
  });
  test("loopback bind: any local Host passes, others get 403", async () => {
    expect((await call({ host: `localhost:${http.port}` }, http.port)).status).toBe(200);
    expect((await call({ host: "evil.example" }, http.port)).status).toBe(403);
  });
  test("other binds: any Host, but only configured origins", async () => {
    const s = serve({ host: "0.0.0.0", allowedOrigins: ["app.example.com"] });
    expect((await call({ host: "okta-mcp.internal" }, s.port)).status).toBe(200);
    expect((await call({ origin: "https://app.example.com" }, s.port)).status).toBe(200);
    for (const origin of ["https://evil.example", "http://localhost:3000"]) expect((await call({ origin }, s.port)).status).toBe(403);
  });
});

describe.each(eras)("mcp stdio, $name", ({ mode }) => {
  test("connect + tools/list + tools/call", async () => {
    const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode } });
    await c.connect(new StdioClientTransport({
      command: "bun", args: [join(import.meta.dir, "..", "src", "main.ts"), "mcp", "stdio", "--read-only", "--include", "groups_list"],
      env: { ...process.env as Record<string, string>, OKTA_URL: okta.url, OKTA_TOKEN: "tok" }, stderr: "ignore",
    }));
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(["groups_list"]);
    expect(((await c.callTool({ name: "groups_list", arguments: {} })).content as any[])[0].text).toContain("00g1");
    await c.close();
  }, 15000);
});

// Regression test for a real bug: the SDK's StdioServerTransport only wires 'data'/'error' on
// stdin, never onclose, so `okta-cli mcp stdio` used to hang forever once the client closed its
// end of the pipe - an orphan process holding an Okta token in memory per disconnected client.
describe("mcp stdio transport", () => {
  test("process exits once stdin closes (EOF)", async () => {
    const mainPath = join(import.meta.dir, "..", "src", "main.ts");
    const proc = Bun.spawn({
      cmd: ["bun", mainPath, "mcp", "stdio", "--read-only", "--include", "groups_list"],
      env: { ...process.env, OKTA_URL: "http://127.0.0.1:1", OKTA_TOKEN: "tok" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    const stderrP = new Response(proc.stderr).text();
    proc.stdin.write(`${JSON.stringify(initialize)}\n`);
    proc.stdin.flush();
    // The SDK drops requests still in flight at EOF, so read the answer before closing stdin.
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    while (!stdout.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value, { stream: true });
    }
    await proc.stdin.end();

    const exitCode = await Promise.race([
      proc.exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for exit")), 5000)),
    ]);
    expect(exitCode).toBe(0);
    for (let r = await reader.read(); !r.done; r = await reader.read()) stdout += decoder.decode(r.value, { stream: true });
    const lines = stdout.split("\n").filter((l) => l.length > 0);
    expect(lines).toHaveLength(1);
    const response = JSON.parse(lines[0]!);
    expect(response.result.serverInfo.name).toBe("okta-cli");
    expect(await stderrP).toContain("okta-cli mcp: serving");
  }, 10000);
});
