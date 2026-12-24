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
import { serveStdio as sdkServeStdio } from "@modelcontextprotocol/server/stdio";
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
  const mcp = createMcpHandler(() => createMcpServer(deps), { onerror: (e) => deps.log(`mcp error: ${e.message}`) });

  const bunServer = Bun.serve({
    hostname: opts.host,
    port: opts.port,
    fetch: async (req, srv): Promise<Response> => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/healthz") {
        return Response.json({ ok: true, tools: deps.defs.length, version: deps.version });
      }
      if (url.pathname !== opts.path) {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      // The SDK handler checks neither header. Host can only be checked on a loopback bind; a
      // 0.0.0.0 bind (Docker, behind a gateway) can see any Host a proxy forwards.
      const rejected =
        (isLoopback ? hostHeaderValidationResponse(req, localhostAllowedHostnames()) : undefined) ??
        originValidationResponse(req, allowedOrigins);
      if (rejected) return rejected;
      // Bun closes a connection after 10 idle seconds, and a tool call can run for longer.
      srv.timeout(req, 0);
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
  // Resolve when the client closes stdin, so the process exits instead of holding an Okta token.
  const closed = new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  const handle = sdkServeStdio(() => createMcpServer(deps), { onerror: (e) => deps.log(`mcp error: ${e.message}`) });
  await closed;
  await handle.close();
}
