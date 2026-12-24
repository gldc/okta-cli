import type { Command } from "commander";
import { action, addOutputOptions, addVerbose, collect, int, subgroup } from "../cli/options";
import type { Ctx } from "../cli/context";
import { buildCatalog, filterCatalog, type ToolDef } from "../mcp/catalog";
import { invokeTool, readOnlyClient } from "../mcp/invoke";
import { rateLimiter } from "../mcp/ratelimit";
import { serveHttp, serveStdio, type ServerDeps } from "../mcp/server";
import type { OktaClient } from "../okta/client";
import { ExitError } from "../okta/errors";
import { VERSION } from "../version";

function addCatalogOptions(cmd: Command): Command {
  return cmd
    .option("--read-only", "Only list/serve read-only tools; refuse every non-GET request")
    .option("--no-read-only", "Override OKTA_MCP_READ_ONLY=1 from the command line")
    .option("--include <glob>", "Only include tools matching this glob (repeatable)", collect, [])
    .option("--exclude <glob>", "Exclude tools matching this glob (repeatable)", collect, []);
}

// Calls per minute for the whole server process.
const DEFAULT_RATE_LIMIT = 300;

function addRateLimit(cmd: Command): Command {
  return cmd.option("--rate-limit <n>", `Maximum tool calls per minute (default: ${DEFAULT_RATE_LIMIT})`);
}

function splitEnvList(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function resolvedFilter(ctx: Ctx, opts: Record<string, any>) {
  const readOnly = opts.readOnly ?? ctx.env.OKTA_MCP_READ_ONLY === "1";
  const include: string[] = opts.include && opts.include.length > 0 ? opts.include : splitEnvList(ctx.env.OKTA_MCP_INCLUDE);
  const exclude: string[] = opts.exclude && opts.exclude.length > 0 ? opts.exclude : splitEnvList(ctx.env.OKTA_MCP_EXCLUDE);
  return { readOnly, include, exclude };
}

function buildDefs(ctx: Ctx, buildProgramFn: () => Command, opts: Record<string, any>): ToolDef[] {
  const filter = resolvedFilter(ctx, opts);
  return filterCatalog(buildCatalog(buildProgramFn()), filter);
}

// The SDK compares hostnames only, so a full origin would never match. Browser extensions are the
// exception (`[::1]` aside): they are listed by scheme (`moz-extension://*`).
function resolvedOrigins(ctx: Ctx, opts: Record<string, any>): string[] {
  const origins: string[] = opts.allowOrigin.length > 0 ? opts.allowOrigin : splitEnvList(ctx.env.OKTA_MCP_ALLOWED_ORIGINS);
  for (const o of origins) {
    if (/[/:]/.test(o) && !o.endsWith("-extension://*") && !/^\[[0-9a-f:.]+\]$/i.test(o)) {
      throw new ExitError(`Allowed origins are hostnames such as app.example.com, got '${o}'`);
    }
  }
  return origins;
}

function resolvedRateLimit(ctx: Ctx, opts: Record<string, any>): number {
  const raw = opts.rateLimit ?? (ctx.env.OKTA_MCP_RATE_LIMIT || DEFAULT_RATE_LIMIT);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new ExitError(`The rate limit must be a whole number of at least 1, got '${raw}'`);
  return n;
}

function buildDeps(ctx: Ctx, buildProgramFn: () => Command, opts: Record<string, any>): ServerDeps & { readOnly: boolean } {
  const { readOnly } = resolvedFilter(ctx, opts);
  let clientP: Promise<OktaClient> | undefined;
  const getClient = () => {
    if (!clientP) {
      clientP = ctx.getClient(0).then((c) => (readOnly ? readOnlyClient(c) : c));
      clientP.catch(() => { clientP = undefined; });
    }
    return clientP;
  };
  return {
    readOnly,
    defs: buildDefs(ctx, buildProgramFn, opts),
    version: VERSION,
    limiter: rateLimiter(resolvedRateLimit(ctx, opts)),
    log: (l) => ctx.io.err(l + "\n"),
    invoke: (d, i) => invokeTool(d, i, { getClient, env: ctx.env, now: ctx.now }),
  };
}

export function registerMcp(parent: Command, ctx: Ctx, buildProgramFn: () => Command): Command {
  const mcp = subgroup(parent, "mcp", "Serve the CLI as an MCP server (streamable HTTP or stdio)");

  addOutputOptions(addVerbose(addCatalogOptions(mcp.command("tools").description("List the MCP tool catalog"))), "name,readOnly,description")
    .action(action(ctx, (_client, opts) => buildDefs(ctx, buildProgramFn, opts).map((d) => ({ name: d.name, readOnly: d.readOnly, description: d.description })), { client: false }));

  addVerbose(addRateLimit(addCatalogOptions(mcp.command("serve").description("Serve the CLI as an MCP server over streamable HTTP")
    .option("--host <host>", "Bind host")
    .option("--port <n>", "Bind port", int)
    .option("--path <path>", "HTTP path for the MCP endpoint")
    .option("--allow-origin <hostname>", "Accept browser requests from this Origin hostname (repeatable)", collect, []))))
    .action(action(ctx, async (_client, opts) => {
      const deps = buildDeps(ctx, buildProgramFn, opts);
      const host = opts.host ?? ctx.env.OKTA_MCP_HOST ?? "127.0.0.1";
      const port = opts.port ?? int(ctx.env.OKTA_MCP_PORT ?? "8000");
      const path = opts.path ?? "/mcp";
      const http = serveHttp(deps, { host, port, path, allowedOrigins: resolvedOrigins(ctx, opts) });
      ctx.io.err(`okta-cli mcp: serving ${deps.defs.length} tools at ${http.url}${path} (read-only: ${deps.readOnly ? "yes" : "no"})\n`);
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      http.stop();
      return undefined;
    }, { client: false }));

  addVerbose(addRateLimit(addCatalogOptions(mcp.command("stdio").description("Serve the CLI as an MCP server over stdio"))))
    .action(action(ctx, async (_client, opts) => {
      const deps = buildDeps(ctx, buildProgramFn, opts);
      ctx.io.err(`okta-cli mcp: serving ${deps.defs.length} tools over stdio (read-only: ${deps.readOnly ? "yes" : "no"})\n`);
      await serveStdio(deps);
      return undefined;
    }, { client: false }));

  return mcp;
}
