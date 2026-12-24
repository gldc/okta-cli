import type { Command } from "commander";
import type { Ctx } from "../cli/context";
import { action, addOutputOptions, addVerbose, collect, subgroup } from "../cli/options";
import { parseBody } from "../lib/body";
import { deepMerge, flatToNested, isPlainObject, nestedToFlat, parseAssignments } from "../lib/dotted";
import { filterDicts } from "../lib/filter";
import { getUser, retrieve } from "../lib/lookup";
import type { OktaClient } from "../okta/client";
import { ExitError, OktaApiError } from "../okta/errors";
import { flattenSchemaProperties } from "./schemas";

export const USER_FIELDS = "id,status,profile.login,profile.firstName,profile.lastName,profile.email";
const CLIENT_FIELDS = "client_id,client_name,client_uri";
const GRANT_FIELDS = "id,status,scopeId,clientId,issuer,created";
const SUBSCRIPTION_FIELDS = "notificationType,status,channels";

export interface AddUserParams {
  fields: Record<string, string | null>;
  overrideFields?: Record<string, string>;
  profileFields?: Record<string, string>;
  groupIds?: string[];
  activate: boolean;
  provider: boolean;
  nextlogin: boolean;
}

export async function addUser(client: OktaClient, p: AddUserParams): Promise<any> {
  const merged: Record<string, unknown> = { ...p.fields, ...(p.overrideFields ?? {}) };
  const dotted: Record<string, unknown> = Object.fromEntries(Object.entries(merged).filter(([k]) => k.includes(".")));
  for (const [k, v] of Object.entries(p.profileFields ?? {})) dotted[`profile.${k}`] = v;
  if (p.groupIds && p.groupIds.length) dotted.groupIds = p.groupIds;
  const query: Record<string, string> = { activate: p.activate ? "True" : "False", provider: p.provider ? "True" : "False" };
  if (p.nextlogin) query.nextlogin = "changePassword";
  return client.json("POST", "/users", { query, body: flatToNested(dotted) });
}

// undefined means "no sets/array-sets produced anything to write" (context alone is not enough) —
// mirrors parseBody's undefined-when-empty contract in lib/body.ts.
export function usersUpdateBody(sets: string[], arraySets: string[], context?: string): Record<string, unknown> | undefined {
  if (sets.length === 0 && arraySets.length === 0) return undefined;
  const fields: Record<string, unknown> = parseAssignments(sets);
  for (const [k, v] of Object.entries(parseAssignments(arraySets))) fields[k] = v.split(",").map((s) => s.trim());
  const prefixed = context ? Object.fromEntries(Object.entries(fields).map(([k, v]) => [`${context}.${k}`, v])) : fields;
  return flatToNested(prefixed);
}

const lookupFieldOpt = (cmd: Command) => cmd.option("-f, --user-lookup-field <FIELDNAME>", "Users are matched against the ID or this profile field; default: 'login'.", "login");
const sendEmailQuery = (flag: boolean | undefined) => (flag ? { sendEmail: "true" } : {});

async function resolveUserId(client: OktaClient, idOrValue: string, lookupField: string): Promise<string> {
  if (lookupField && lookupField !== "login") return (await getUser(client, idOrValue, lookupField)).id;
  return idOrValue;
}

export function profileRows(profile: Record<string, unknown>): { field: string; value: unknown }[] {
  const flat = nestedToFlat(profile ?? {});
  return Object.entries(flat)
    .map(([field, value]) => ({ field, value: isPlainObject(value) || Array.isArray(value) ? JSON.stringify(value) : value }))
    .sort((a, b) => a.field.localeCompare(b.field));
}

export function schemaCheck(profile: Record<string, unknown>, schema: any): any[] {
  const names = new Set(flattenSchemaProperties(schema).map((p: any) => p.name));
  return profileRows(profile).map((r) => ({ ...r, status: names.has(r.field) ? "ok" : "not-in-schema" }));
}

export function registerUsers(program: Command, ctx: Ctx): Command {
  const g = subgroup(program, "users", "Add, update (etc.) users");

  addOutputOptions(addVerbose(g.command("list").description("Lists users (all or using various filters). Does not contain deprovisioned users unless -d.")
    .option("-m, --match <FIELD=VALUE>", "Filter for profile field values (slow, case-insensitive)", collect, [])
    .option("-p, --partial", "Accept partial matches for match queries.")
    .option("-f, --filter <expr>", "Add Okta filter query")
    .option("-s, --search <expr>", "Add Okta search query")
    .option("-q, --query <q>", "Add Okta query string (fast, case-sensitive, multiple fields)")
    .option("-d, --deprovisioned", "Return only deprovisioned users")), USER_FIELDS)
    .action(action(ctx, async (client, opts) => {
      const query: Record<string, string> = {};
      let search: string = opts.search ?? "";
      if (opts.deprovisioned) search = [search, 'status eq "DEPROVISIONED"'].filter(Boolean).join(" and ");
      if (search) query.search = search;
      if (opts.filter) query.filter = opts.filter;
      if (opts.query) query.q = opts.query;
      let rv: any[] = await retrieve(client, "users", undefined, { query });
      const filters = Object.fromEntries(Object.entries(parseAssignments(opts.match)).map(([k, v]) => [`profile.${k}`, v]));
      rv = filterDicts(rv, filters, Boolean(opts.partial));
      return rv.sort((a, b) => String(a.profile.login).localeCompare(String(b.profile.login)));
    }));

  addOutputOptions(addVerbose(g.command("get").description("Get one user uniquely using any profile field or ID").argument("<lookup_value>")
    .option("-f, --field <field>", "Look users up using this profile field (default: 'login')", "login")), USER_FIELDS)
    .action(action(ctx, async (client, opts, value) => {
      let rv: any[] | undefined;
      if (value.startsWith("0") && value.length === 20) {
        try { rv = [await client.get(`/users/${value}`)]; } catch (e) { if (!(e instanceof OktaApiError)) throw e; }
      }
      if (!rv) rv = await client.getAll("/users", { query: { search: `profile.${opts.field} eq "${value}"`, limit: 1000 } });
      if (rv.length === 0) throw new ExitError(`No user found with ${opts.field}=${value}`);
      if (rv.length > 1) throw new ExitError(`Criteria not unique, found ${rv.length} matches`);
      return rv[0];
    }));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("groups").description("List all groups belonging to a user").argument("<user>"))), "id,profile.name,profile.description")
    .action(action(ctx, async (client, opts, user) => {
      const u = await getUser(client, user, opts.userLookupField);
      const rv: any[] = await client.getAll(`/users/${u.id}/groups`);
      return rv.sort((a, b) => String(a.profile.name).localeCompare(String(b.profile.name)));
    }));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("apps").description("List all apps associated with a user").argument("<user>"))), "appInstanceId,appName,label")
    .action(action(ctx, async (client, opts, user) => {
      const u = await getUser(client, user, opts.userLookupField);
      const rv: any[] = await client.getAll(`/users/${u.id}/appLinks`);
      return rv.sort((a, b) => String(a.label).localeCompare(String(b.label)));
    }));

  const confirm = (loginOrId: string, question: string, skip: boolean) => {
    if (skip) return;
    if (ctx.io.prompt(question) !== loginOrId) throw new ExitError("Aborted.");
  };

  addVerbose(g.command("deactivate").description("Deactivate a user (DESTRUCTIVE OPERATION)").argument("<login_or_id>")
    .option("-e, --send-email", "Send email if set").option("--no-confirmation", "Don't ask - DANGER!!"))
    .action(action(ctx, async (client, opts, id) => {
      confirm(id, `DANGER!! Do you REALLY want to do this (maybe use 'suspend' instead)?\nThen enter '${id}': `, opts.confirmation === false);
      await client.json("POST", `/users/${id}/lifecycle/deactivate`, { query: sendEmailQuery(opts.sendEmail) });
      return `User ${id} deactivated.`;
    }));

  addOutputOptions(addVerbose(g.command("activate").description("Activate a user").argument("<login_or_id>").option("-e, --send-email", "Send email if set")), null)
    .action(action(ctx, (client, opts, id) => client.json("POST", `/users/${id}/lifecycle/activate`, { query: sendEmailQuery(opts.sendEmail) })));

  addOutputOptions(addVerbose(g.command("reactivate").description("Reactivate a user").argument("<login_or_id>").option("-e, --send-email", "Send email if set")), null)
    .action(action(ctx, (client, opts, id) => client.json("POST", `/users/${id}/lifecycle/reactivate`, { query: sendEmailQuery(opts.sendEmail) })));

  addVerbose(g.command("unlock").description("Unlock a locked user").argument("<login_or_id>"))
    .action(action(ctx, async (client, _o, id) => { await client.json("POST", `/users/${id}/lifecycle/unlock`); return `User '${id}' unlocked.`; }));

  addVerbose(g.command("delete").description("Deactivate a user, or permanently delete one that is already deactivated (DESTRUCTIVE OPERATION)").argument("<login_or_id>")
    .option("-e, --send-email", "Send email if set").option("--no-confirmation", "Don't ask - DANGER!!"))
    .action(action(ctx, async (client, opts, id) => {
      // Okta reads "me" as the owner of the API token.
      if (id.trim() === "" || id.toLowerCase() === "me") throw new ExitError(`'${id}' is not a login or user ID`);
      confirm(id, `DANGER!! Do you REALLY want to do this?\nThen enter '${id}': `, opts.confirmation === false);
      // Okta answers both cases with an empty 204: the status beforehand decides which one it was.
      const user: any = await client.json("GET", `/users/${encodeURIComponent(id)}`);
      if (typeof user?.id !== "string") throw new ExitError(`No single user found for '${id}'`);
      await client.json("DELETE", `/users/${user.id}`, { query: sendEmailQuery(opts.sendEmail) });
      return user.status === "DEPROVISIONED"
        ? `User ${id} deleted.`
        : `User ${id} deactivated, not deleted. A second delete (users delete ${user.id}) removes the user permanently.`;
    }));

  addVerbose(g.command("suspend").description("Suspend a user").argument("<login_or_id>"))
    .action(action(ctx, (client, _o, id) => client.json("POST", `/users/${id}/lifecycle/suspend`)));

  addVerbose(lookupFieldOpt(g.command("update").description("Update a user object (POST partial update). Examples: -s profile.email=me@x.com | -S profile.multi=a,b | -c credentials.recovery_question -s question=Q -s answer=A").argument("<user_id>")
    .option("-s, --set <FIELD=value>", "set a field", collect, [])
    .option("-S, --array-set <FIELD=a,b>", "set an array field", collect, [])
    .option("-c, --context <prefix>", "Set a context (profile, credentials) to save typing")
    .option("--from-json <json|FILE:path>", "JSON body merged under -s/-S; FILE:<path> reads a file")))
    .action(action(ctx, async (client, opts, id) => {
      const targetId = await resolveUserId(client, id, opts.userLookupField);
      const setBody = usersUpdateBody(opts.set, opts.arraySet, opts.context);
      if (opts.fromJson === undefined && setBody === undefined) throw new ExitError("Provide --from-json and/or -s");
      const body = opts.fromJson !== undefined ? deepMerge(parseBody(opts.fromJson) as Record<string, unknown>, setBody ?? {}) : setBody!;
      return client.json("POST", `/users/${targetId}`, { body });
    }));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("replace").description("Replace (PUT) a user object; with only -s/-S/-c the current user is fetched and merged (PUT drops unspecified profile attributes)").argument("<user>")
    .option("-s, --set <FIELD=value>", "set a field", collect, [])
    .option("-S, --array-set <FIELD=a,b>", "set an array field", collect, [])
    .option("-c, --context <prefix>", "Set a context (profile, credentials) to save typing")
    .option("--from-json <json|FILE:path>", "JSON body merged under -s/-S; FILE:<path> reads a file"))), USER_FIELDS)
    .action(action(ctx, async (client, opts, user) => {
      const setBody = usersUpdateBody(opts.set, opts.arraySet, opts.context);
      if (opts.fromJson === undefined && setBody === undefined) throw new ExitError("Provide --from-json and/or -s");
      const id = await resolveUserId(client, user, opts.userLookupField);
      let body: Record<string, unknown> = opts.fromJson !== undefined ? deepMerge(parseBody(opts.fromJson) as Record<string, unknown>, setBody ?? {}) : setBody!;
      if (opts.fromJson === undefined) {
        const existing = await client.get(`/users/${id}`);
        body = deepMerge(existing, body);
      }
      return client.json("PUT", `/users/${id}`, { body });
    }));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("profile").description("Show a user's profile as field/value rows").argument("<user>"))), "field,value")
    .action(action(ctx, async (client, opts, user) => {
      const u = await getUser(client, user, opts.userLookupField);
      return profileRows(u.profile);
    }));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("schema-check").description("Compare a user's profile fields against the user schema (useful before bulk updates)").argument("<user>"))), "field,value,status")
    .action(action(ctx, async (client, opts, user) => {
      const u = await getUser(client, user, opts.userLookupField);
      const schema = await client.get("/meta/schemas/user/default");
      return schemaCheck(u.profile, schema);
    }));

  addVerbose(g.command("add").description("Add a user to Okta. '-p login=x' equals '-s profile.login=x' (-p wins).")
    .option("-s, --set <FIELD=value>", "set any user object field", collect, [])
    .option("-p, --profile <FIELD=value>", "same as '-s profile.FIELD=value'", collect, [])
    .option("-g, --group <GROUP_ID>", "groups the user should be added to on creation", collect, [])
    .option("--activate", "Set 'activation' flag, default: True").option("--no-activate")
    .option("--provider", "Set 'provider' flag, default: False").option("--no-provider")
    .option("--nextlogin", "User must change password, default: False").option("--no-nextlogin"))
    .action(action(ctx, (client, opts) => addUser(client, {
      fields: parseAssignments(opts.set), profileFields: parseAssignments(opts.profile), groupIds: opts.group,
      activate: opts.activate ?? true, provider: opts.provider ?? false, nextlogin: opts.nextlogin ?? false,
    })));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("clients").description("List OAuth 2.0 clients that have tokens or grants for a user").argument("<user>"))), CLIENT_FIELDS)
    .action(action(ctx, async (client, opts, user) => client.getAll(`/users/${(await getUser(client, user, opts.userLookupField)).id}/clients`)));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("grants").description("List a user's OAuth 2.0 scope consent grants").argument("<user>")
    .option("--client <clientId>", "scope to grants for this client only"))), GRANT_FIELDS)
    .action(action(ctx, async (client, opts, user) => {
      const u = await getUser(client, user, opts.userLookupField);
      return client.getAll(opts.client ? `/users/${u.id}/clients/${opts.client}/grants` : `/users/${u.id}/grants`);
    }));

  addVerbose(lookupFieldOpt(g.command("grants-revoke").description("Revoke a user's grants: all, all for a client, or one by id").argument("<user>").argument("[grantId]")
    .option("--client <clientId>", "revoke all grants for this client (cannot combine with a grant id)")))
    .action(action(ctx, async (client, opts, user, grantId?: string) => {
      // Deviation from the plan: there's no endpoint for revoking a single grant scoped to
      // a client - /users/{id}/clients/{clientId}/grants only supports revoking all of them.
      if (opts.client && grantId) throw new ExitError("Provide either --client or a grant id, not both");
      const u = await getUser(client, user, opts.userLookupField);
      if (grantId) {
        await client.json("DELETE", `/users/${u.id}/grants/${grantId}`);
        return `grant ${grantId} revoked from user ${u.id} (${u.profile.login})`;
      }
      const path = opts.client ? `/users/${u.id}/clients/${opts.client}/grants` : `/users/${u.id}/grants`;
      await client.json("DELETE", path);
      return opts.client
        ? `all grants revoked for client ${opts.client} from user ${u.id} (${u.profile.login})`
        : `all grants revoked from user ${u.id} (${u.profile.login})`;
    }));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("subscriptions").description("List a user's notification subscriptions").argument("<user>"))), SUBSCRIPTION_FIELDS)
    .action(action(ctx, async (client, opts, user) => client.getAll(`/users/${(await getUser(client, user, opts.userLookupField)).id}/subscriptions`)));

  addOutputOptions(addVerbose(lookupFieldOpt(g.command("subscription").description("Retrieve a user's notification subscription").argument("<user>").argument("<notificationType>"))), SUBSCRIPTION_FIELDS)
    .action(action(ctx, async (client, opts, user, notificationType) => client.get(`/users/${(await getUser(client, user, opts.userLookupField)).id}/subscriptions/${notificationType}`)));

  for (const [verb, prep] of [["subscribe", "to"], ["unsubscribe", "from"]] as const) {
    addVerbose(lookupFieldOpt(g.command(verb).description(`${verb[0]!.toUpperCase()}${verb.slice(1)} a user from a notification type`).argument("<user>").argument("<notificationType>")))
      .action(action(ctx, async (client, opts, user, notificationType) => {
        const u = await getUser(client, user, opts.userLookupField);
        await client.json("POST", `/users/${u.id}/subscriptions/${notificationType}/${verb}`);
        return `user ${u.id} (${u.profile.login}) ${verb}d ${prep} ${notificationType}`;
      }));
  }

  return g;
}
