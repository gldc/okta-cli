import { afterEach, describe, expect, test } from "bun:test";
import { terminalIO } from "../src/cli/context";
import { adminOrigin, adminPath, hyperlink } from "../src/lib/admin-links";
import { toTable } from "../src/lib/output";
import { runTest, testCtx } from "./fixtures/ctx";
import { startServer } from "./fixtures/server";

const USER = "00u690dwq7LP0fTIF0x7", GROUP = "00g63lwgl1qHdgDfZ0x7", APP = "0oa6a9uwbalsZ4enC0x7";
const ADMIN = "https://acme-admin.okta.com";

let srv: ReturnType<typeof startServer> | undefined;
afterEach(() => { srv?.stop(); srv = undefined; });

describe("adminOrigin", () => {
  test("adds -admin on Okta's own domains only", () => {
    expect(adminOrigin("https://acme.okta.com")).toBe(ADMIN);
    expect(adminOrigin("https://acme-admin.okta.com/")).toBe(ADMIN);
    expect(adminOrigin("https://acme.oktapreview.com")).toBe("https://acme-admin.oktapreview.com");
    for (const url of ["https://login.acme.com", "https://acme.okta.com.evil.test", "http://acme.okta.com", "nope"]) expect(adminOrigin(url)).toBeUndefined();
  });
});

describe("adminPath", () => {
  test("users and groups by id prefix, in any field", () => {
    expect(adminPath({ id: USER }, "id")).toBe(`/admin/user/profile/view/${USER}`);
    expect(adminPath({ user: { id: USER } }, "user.id")).toBe(`/admin/user/profile/view/${USER}`);
    expect(adminPath({ sourceGroupId: GROUP }, "sourceGroupId")).toBe(`/admin/group/${GROUP}`);
  });

  test("apps need the whole app object; identity providers share the prefix and are not linked", () => {
    const app = { id: APP, name: "oidc_client", signOnMode: "OPENID_CONNECT" };
    expect(adminPath(app, "id")).toBe(`/admin/app/oidc_client/instance/${APP}/`);
    expect(adminPath({ app }, "app.id")).toBe(`/admin/app/oidc_client/instance/${APP}/`);
    expect(adminPath({ id: APP, name: "Google", type: "GOOGLE" }, "id")).toBeUndefined();
    expect(adminPath({ clientId: APP }, "clientId")).toBeUndefined();
  });

  test("brands and authorization servers by id prefix", () => {
    expect(adminPath({ id: "bnd3go5kbbWGFBEyE0x7" }, "id")).toBe("/admin/customizations/brands/bnd3go5kbbWGFBEyE0x7");
    expect(adminPath({ id: "aus5rb5mt2H3d1TJd0h7" }, "id")).toBe("/admin/oauth2/as/aus5rb5mt2H3d1TJd0h7");
  });

  test("realms, but not devices, which share the prefix", () => {
    const id = "guo87sjd1lTQXwGTm0x7";
    expect(adminPath({ id, isDefault: false, profile: { name: "Partners" } }, "id")).toBe(`/admin/realms/${id}`);
    expect(adminPath({ realmId: id }, "realmId")).toBe(`/admin/realms/${id}`);
    expect(adminPath({ actions: { assignUserToRealm: { realmId: id } } }, "actions.assignUserToRealm.realmId")).toBe(`/admin/realms/${id}`);
    const device = { id, status: "ACTIVE", resourceType: "UDDevice", profile: { displayName: "iPhone" } };
    expect(adminPath(device, "id")).toBeUndefined();
    expect(adminPath({ device }, "device.id")).toBeUndefined();
  });

  test("ids of types without a documented page are not linked", () => {
    for (const prefix of ["rst", "nzo", "0pr", "aut"]) expect(adminPath({ id: `${prefix}wrlr34lIQTX4Di697`, name: "x" }, "id")).toBeUndefined();
  });

  test("anything that is not exactly an id is left alone", () => {
    for (const id of ["00u1", `${USER}\x1b\\`, `x ${USER}`, 5, null]) expect(adminPath({ id }, "id")).toBeUndefined();
  });
});

test("links change neither column alignment nor --colwidth truncation", () => {
  const rows = [{ id: USER, n: "a" }, { id: "short", n: "b" }];
  const strip = (s: string) => s.replace(/\x1b\]8;;.*?\x1b\\/g, "");
  for (const width of [undefined, 6]) {
    const linked = toTable(rows, "id,n", width, () => {}, ADMIN);
    expect(linked).toContain(`${ADMIN}/admin/user/profile/view/${USER}`);
    expect(strip(linked)).toBe(toTable(rows, "id,n", width, () => {}));
  }
});

describe("commands", () => {
  const groups = { method: "GET", path: "/api/v1/groups", body: [{ id: GROUP, type: "OKTA_GROUP", profile: { name: "Admins" } }] } as const;
  const wellKnown = (body: unknown, status = 200) => ({ method: "GET", path: "/.well-known/okta-organization", status, body }) as const;
  const org = wellKnown({ _links: { alternate: { href: "https://login.acme.com" }, organization: { href: "https://acme.okta.com" } } });

  async function run(argv: string[], hyperlinks: boolean, meta: ReturnType<typeof wellKnown> = org) {
    srv?.stop();
    srv = startServer([groups, meta]);
    const t = testCtx(srv.url);
    t.ctx.io.hyperlinks = hyperlinks;
    expect(await runTest(argv, t.ctx)).toBe(0);
    return { out: t.out.join(""), paths: srv.calls.map((c) => c.path) };
  }

  test("a custom domain is resolved to the org's admin host", async () => {
    const { out } = await run(["groups", "list"], true);
    expect(out).toBe(`${hyperlink(`${ADMIN}/admin/group/${GROUP}`, GROUP)}  OKTA_GROUP  Admins  \n`);
  });

  test("no links and no lookup for other formats or when hyperlinks are off", async () => {
    for (const [argv, on] of [[["-j"], true], [["-y"], true], [["--csv"], true], [["--output-fields", "type"], true], [[], false]] as const) {
      const { out, paths } = await run(["groups", "list", ...argv], on);
      expect(out).not.toContain("\x1b");
      expect(paths).toEqual(["/api/v1/groups"]);
    }
  });

  test("a failed or unusable lookup prints the plain table", async () => {
    for (const meta of [wellKnown({}, 500), wellKnown({}), wellKnown({ _links: { organization: { href: "https://login.acme.com" } } })]) {
      expect((await run(["groups", "list"], true, meta)).out).toBe(`${GROUP}  OKTA_GROUP  Admins  \n`);
    }
  });
});

test("terminalIO enables hyperlinks only on a capable stdout terminal", () => {
  const on = (isTTY: boolean, env = {}) => terminalIO({ write: () => {}, isTTY }, { write: () => {}, isTTY: true }, env).hyperlinks;
  expect(on(true)).toBe(true);
  expect(on(false)).toBe(false);
  expect(on(true, { TERM: "dumb" })).toBe(false);
  expect(on(true, { OKTA_CLI_NO_HYPERLINKS: "1" })).toBe(false);
});
