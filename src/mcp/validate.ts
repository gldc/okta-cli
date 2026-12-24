import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import type { ToolDef } from "./catalog";

// Tool schemas have no `$schema`, which MCP defines as JSON Schema 2020-12.
// Stops at the first problem: with `allErrors`, one request with a long bad list could use gigabytes.
// `verbose` adds the failing schema to each error, which describe() reads for anyOf.
const ajv = new Ajv2020({ strict: false, verbose: true });
// Compiled on first use: a server can list ~780 tools and only ever run a handful.
const compiled = new WeakMap<ToolDef, ValidateFunction>();

function describe(e: ErrorObject): string {
  if (e.keyword === "required") return `missing argument: ${e.params.missingProperty}`;
  if (e.keyword === "additionalProperties") return `unknown argument: ${e.params.additionalProperty}`;
  const field = e.instancePath.slice(1).replaceAll("/", ".") || "arguments";
  if (e.keyword === "enum") return `${field} must be one of: ${(e.params.allowedValues as unknown[]).join(", ")}`;
  if (e.keyword === "anyOf") {
    const types = (e.schema as { type: string }[]).map((s) => s.type);
    return `${field} must be one of these types: ${types.join(", ")}`;
  }
  return `${field} ${e.message}`;
}

// Returns why `input` doesn't match the schema published in tools/list, or undefined if it does.
export function validateInput(def: ToolDef, input: Record<string, unknown>): string | undefined {
  let validate = compiled.get(def);
  if (!validate) {
    validate = ajv.compile(def.inputSchema);
    compiled.set(def, validate);
  }
  // Some clients send null for an argument they leave out; buildArgv skips it as well.
  const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null));
  if (validate(given)) return undefined;
  // An anyOf failure also reports each branch; the anyOf error alone says it all.
  const errors = (validate.errors ?? []).filter((e) => !e.schemaPath.includes("/anyOf/"));
  return errors.map(describe).join("; ");
}
