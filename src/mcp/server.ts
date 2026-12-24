import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Tool,
} from "@modelcontextprotocol/server";
import { serveStdio as sdkServeStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { PassThrough } from "node:stream";
import { toCallToolResult, type InvokeResult } from "./invoke";
import type { ToolDef } from "./catalog";
import type { RateLimiter } from "./ratelimit";

export interface ServerDeps {
  defs: ToolDef[];
  invoke: (def: ToolDef, input: Record<string, unknown>) => Promise<InvokeResult>;
  log: (line: string) => void;
  version: string;
  // Shared by every request: the HTTP transport builds a new Server for each one.
  limiter: RateLimiter;
}

// SDK errors and request headers quote the client's input: keep them to one short log line.
function printable(s: string): string {
  // JSON leaves DEL and the C1 controls raw, and some terminals act on those.
  return JSON.stringify(s.slice(0, 300)).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function createMcpServer(deps: ServerDeps): Server {
  const server = new Server({ name: "okta-cli", version: deps.version }, { capabilities: { tools: {} } });
  const byName = new Map(deps.defs.map((d) => [d.name, d]));

  server.setRequestHandler("tools/list", async () => ({
    tools: deps.defs.map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.inputSchema as Tool["inputSchema"],
      annotations: d.annotations,
    })),
  }));

  server.setRequestHandler("tools/call", async (req) => {
    const { name, arguments: args } = req.params;
    const def = byName.get(name);
    if (!def) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`);
    const wait = deps.limiter.take();
    if (wait > 0) {
      deps.log(`mcp tool=${def.name} rate-limited retry=${wait}s`);
      return { content: [{ type: "text", text: `Rate limit reached. Retry in ${wait} second${wait === 1 ? "" : "s"}.` }], isError: true };
    }
    const t0 = performance.now();
    const r = await deps.invoke(def, (args ?? {}) as Record<string, unknown>);
    deps.log(`mcp tool=${def.name} code=${r.code} ms=${Math.round(performance.now() - t0)}`);
    return toCallToolResult(r);
  });

  return server;
}

export interface HttpOptions {
  host: string;
  port: number;
  path: string;
  allowedOrigins?: string[]; // hostnames, in addition to the local ones on a loopback bind
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function serveHttp(deps: ServerDeps, opts: HttpOptions): { url: string; port: number; stop(): void } {
  const isLoopback = LOOPBACK_HOSTS.has(opts.host);
  const allowedOrigins = [...(isLoopback ? localhostAllowedOrigins() : []), ...(opts.allowedOrigins ?? [])];
  // Serves 2026-07-28 clients and, from the same factory, clients that open with `initialize`.
  const mcp = createMcpHandler(() => createMcpServer(deps), {
    onerror: (e) => deps.log(`mcp error: ${printable(e.message)}`),
    // Bun closes a connection after 10 idle seconds, so ping an open event stream more often.
    keepAliveMs: 5000,
  });

  const bunServer = Bun.serve({
    hostname: opts.host,
    port: opts.port,
    fetch: async (req): Promise<Response> => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/healthz") {
        return Response.json({ ok: true, tools: deps.defs.length, version: deps.version });
      }
      if (url.pathname !== opts.path) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      // The SDK handler checks neither header. Host can only be checked on a loopback bind; a
      // 0.0.0.0 bind (Docker, behind a gateway) can see any Host a proxy forwards.
      const badHost = isLoopback ? hostHeaderValidationResponse(req, localhostAllowedHostnames()) : undefined;
      if (badHost) {
        deps.log(`mcp refused Host ${printable(req.headers.get("host") ?? "")}`);
        return badHost;
      }
      const badOrigin = originValidationResponse(req, allowedOrigins);
      if (badOrigin) {
        deps.log(`mcp refused Origin ${printable(req.headers.get("origin") ?? "")} (see --allow-origin)`);
        return badOrigin;
      }
      return mcp.fetch(req);
    },
  });

  const port = bunServer.port ?? opts.port;
  return {
    url: `http://${opts.host}:${port}`,
    port,
    stop: () => {
      void mcp.close();
      bunServer.stop(true);
    },
  };
}

export async function serveStdio(deps: ServerDeps): Promise<void> {
  // The SDK drops running requests as soon as stdin ends, although a write may already be on its
  // way to Okta. So it never sees the end: we close once every request has been answered.
  const input = new PassThrough();
  const transport = new StdioServerTransport(input);
  const handle = sdkServeStdio(() => createMcpServer(deps), {
    transport,
    onerror: (e) => deps.log(`mcp error: ${printable(e.message)}`),
  });

  // Counted per id, because a careless script may reuse one while it is still running.
  const pending = new Map<unknown, number>();
  const settle = (id: unknown) => {
    const left = (pending.get(id) ?? 0) - 1;
    if (left > 0) pending.set(id, left);
    else pending.delete(id);
  };
  let ended = false;
  let resolve!: () => void;
  const finished = new Promise<void>((r) => { resolve = r; });
  const finishIfDone = () => { if (ended && input.readableLength === 0 && pending.size === 0) resolve(); };

  const { onmessage, onclose } = transport;
  const send = transport.send.bind(transport);
  transport.onmessage = (m) => {
    // A subscription stays open until the client leaves, so it is never waited for.
    if ("method" in m && "id" in m && m.method !== "subscriptions/listen") pending.set(m.id, (pending.get(m.id) ?? 0) + 1);
    // A cancelled request gets no answer.
    if ("method" in m && m.method === "notifications/cancelled") settle(m.params?.requestId);
    onmessage?.(m);
  };
  transport.send = async (m) => {
    try {
      await send(m);
    } finally {
      if (!("method" in m)) settle(m.id);
      finishIfDone();
    }
  };
  // The SDK closes the transport itself, for example when a message is too large.
  transport.onclose = () => {
    onclose?.();
    resolve();
  };

  const onEnd = () => {
    ended = true;
    // The last chunk may still be on its way through `input`.
    const check = () => { if (input.readableLength > 0) setImmediate(check); else finishIfDone(); };
    setImmediate(check);
  };
  process.stdin.once("end", onEnd);
  process.stdin.once("close", onEnd);
  process.stdin.pipe(input, { end: false });

  await finished;
  // Let go of stdin, so the process exits instead of holding an Okta token.
  process.stdin.unpipe(input);
  process.stdin.pause();
  await handle.close();
}
