import { getDotted, isPlainObject } from "./dotted";

const OKTA_HOST = /^([a-z0-9-]+)\.(okta\.com|oktapreview\.com|okta-emea\.com|okta-gov\.com|okta\.mil)$/;

// The Admin Console origin for an org served from one of Okta's own domains. undefined for any
// other host: adding "-admin" to a custom domain would point at a host that is not Okta's.
export function adminOrigin(orgUrl: string): string | undefined {
  let url: URL;
  try { url = new URL(orgUrl); } catch { return undefined; }
  const m = OKTA_HOST.exec(url.hostname);
  if (!m || url.protocol !== "https:") return undefined;
  return `https://${m[1]!.replace(/-admin$/, "")}-admin.${m[2]}`;
}

// The Admin Console path for the Okta id in `field`, or undefined if it isn't a linkable one.
// User and group ids are recognizable by prefix wherever they appear. "0oa" is shared by apps and
// identity providers, and the app page also needs the app's name, so those are linked only when
// the object holding the id is a whole app.
export function adminPath(row: Record<string, unknown>, field: string): string | undefined {
  const id = getDotted(row, field);
  if (typeof id !== "string" || !/^(00u|00g|0oa)[A-Za-z0-9]{17}$/.test(id)) return undefined;
  if (id.startsWith("00u")) return `/admin/user/profile/view/${id}`;
  if (id.startsWith("00g")) return `/admin/group/${id}`;
  if (field !== "id" && !field.endsWith(".id")) return undefined;
  const app = field === "id" ? row : getDotted(row, field.slice(0, -".id".length));
  if (!isPlainObject(app) || typeof app.name !== "string" || typeof app.signOnMode !== "string") return undefined;
  return `/admin/app/${encodeURIComponent(app.name)}/instance/${id}/`;
}

// OSC 8 terminal hyperlink. Terminals without support print just the text.
export function hyperlink(url: string, text: string): string {
  return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}
