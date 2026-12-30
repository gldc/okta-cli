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

// Id prefixes that belong to one object type with an Admin Console page, so the id is enough
// wherever it appears.
const PATHS: Record<string, string> = {
  "00u": "/admin/user/profile/view/",
  "00g": "/admin/group/",
  aus: "/admin/oauth2/as/",
  bnd: "/admin/customizations/brands/",
};

// The Admin Console path for the Okta id in `field`, or undefined if it isn't a linkable one.
// Two prefixes are ambiguous and need the object that holds the id: "0oa" is shared by apps and
// identity providers (and the app page also needs the app's name), "guo" by realms and devices.
// Policies, zones and other types are left out: no stable page per object is documented for them.
export function adminPath(row: Record<string, unknown>, field: string): string | undefined {
  const id = getDotted(row, field);
  if (typeof id !== "string" || !/^[A-Za-z0-9]{20}$/.test(id)) return undefined;
  const prefix = id.slice(0, 3);
  if (Object.hasOwn(PATHS, prefix)) return PATHS[prefix] + id;
  if (prefix === "guo" && /(^|\.)realmId$/.test(field)) return `/admin/realms/${id}`;
  if (field !== "id" && !field.endsWith(".id")) return undefined;
  const owner = field === "id" ? row : getDotted(row, field.slice(0, -".id".length));
  if (!isPlainObject(owner)) return undefined;
  if (prefix === "0oa" && typeof owner.name === "string" && typeof owner.signOnMode === "string") {
    return `/admin/app/${encodeURIComponent(owner.name)}/instance/${id}/`;
  }
  // Devices have no isDefault.
  if (prefix === "guo" && typeof owner.isDefault === "boolean" && isPlainObject(owner.profile)) return `/admin/realms/${id}`;
  return undefined;
}

// OSC 8 terminal hyperlink. Terminals without support print just the text.
export function hyperlink(url: string, text: string): string {
  return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}
