import { activeProfile } from "../config";
import type { OktaClient } from "../okta/client";
import { buildClient } from "./client-factory";

export interface IO {
  out(text: string): void;
  err(text: string): void;
  prompt(question: string): string | null;
  // Shows a transient status line, or removes it (null). Absent when there is no terminal to
  // show it on (piped stderr, MCP mode).
  progress?(text: string | null): void;
  // Whether `out` goes to a terminal that may be sent hyperlink escape sequences. Unset for piped
  // stdout and in MCP mode.
  hyperlinks?: boolean;
  exit(code: number): never;
}

// Thrown by the default `io.exit` instead of calling `process.exit` directly.
// `process.exit` terminates the process immediately, discarding any output
// still buffered for an async destination (e.g. a pipe) — see main.ts. Throwing
// unwinds back to `runCli`, which turns this into the process exit code once
// the event loop (and therefore stdout/stderr) has actually drained.
export class ExitSignal extends Error {
  constructor(public readonly code: number) {
    super(`exit ${code}`);
  }
}

export interface Ctx {
  io: IO;
  getClient(verbosity: number): Promise<OktaClient>;
  now(): Date;
  env: NodeJS.ProcessEnv;
}

interface OutStream { write(text: string): unknown; isTTY?: boolean }

export function terminalIO(stdout: OutStream, stderr: OutStream, env: NodeJS.ProcessEnv = {}): IO {
  let shown = false;
  // Any other output removes the status line first, so the two never share a line.
  const clear = () => { if (shown) { stderr.write("\r\x1b[2K"); shown = false; } };
  const io: IO = {
    out: (t) => { clear(); stdout.write(t); },
    err: (t) => { clear(); stderr.write(t); },
    prompt: (q) => { clear(); return prompt(q); },
    exit: (code) => { clear(); throw new ExitSignal(code); },
  };
  if (stderr.isTTY) io.progress = (text) => { clear(); if (text !== null) { stderr.write(text); shown = true; } };
  io.hyperlinks = !!stdout.isTTY && env.TERM !== "dumb" && env.OKTA_CLI_NO_HYPERLINKS !== "1";
  return io;
}

export function defaultCtx(): Ctx {
  const io = terminalIO(process.stdout, process.stderr, process.env);
  return {
    io,
    env: process.env,
    now: () => new Date(),
    async getClient(verbosity) {
      const p = await activeProfile(process.env);
      return buildClient(p, { verbosity, log: (l) => io.err(l + "\n") }, process.env);
    },
  };
}
