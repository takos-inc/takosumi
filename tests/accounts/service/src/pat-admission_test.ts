/**
 * Every route and deferred job that accepts a personal access token admits it
 * through `admitPersonalAccessToken`. The account-merge cases run on all three
 * stores in identity-merge_test.ts.
 */
import { readFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import {
  createAccountsHandler,
  InMemoryAccountsStore,
} from "../../../../accounts/service/src/mod.ts";
import { admitPersonalAccessToken } from "../../../../accounts/service/src/pat-admission.ts";
import { validateUninstallRequester } from "../../../../accounts/service/src/uninstall-requester.ts";

const ORIGIN = "https://accounts.example.test";
const SUBJECT = "tsub_pat_admission";
const TOKEN = "takpat_admission";
const ROUTES = [
  ["GET", "/api/v1/apps"],
  ["GET", "/api/v1/account/notification-pushers"],
  ["GET", "/api/v1/account/tokens/current"],
  ["GET", "/oauth/userinfo"],
  ["POST", "/oauth/introspect"],
] as const;

function seeded<T extends InMemoryAccountsStore>(store: T, account = true): T {
  if (account) store.saveAccount({ subject: SUBJECT, createdAt: 1, updatedAt: 1 });
  store.savePersonalAccessToken(TOKEN, {
    tokenId: "pat_admission", tokenPrefix: "takpat_admis", subject: SUBJECT,
    name: "admission", scopes: ["read", "write"], createdAt: 1,
  });
  return store;
}

async function call(store: InMemoryAccountsStore, method: string, path: string): Promise<Response> {
  return await createAccountsHandler({
    issuer: ORIGIN,
    store,
    clients: [{
      clientId: "resource-server",
      redirectUris: ["https://resource.example.test/callback"],
      clientSecret: "resource-secret",
      tokenEndpointAuthMethod: "client_secret_post",
    }],
  })(new Request(`${ORIGIN}${path}`, method === "POST"
    ? {
      method,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: TOKEN, client_id: "resource-server", client_secret: "resource-secret" }),
    }
    : { headers: { authorization: `Bearer ${TOKEN}` } }));
}

async function accepted(store: InMemoryAccountsStore): Promise<readonly boolean[]> {
  const routes = await Promise.all(ROUTES.map(async ([method, path]) => {
    const response = await call(store, method, path);
    return method === "POST"
      ? (await response.json() as { active: boolean }).active
      : response.status !== 401;
  }));
  return [...routes, await validateUninstallRequester(store, {
    subject: SUBJECT, grant: { kind: "personal-access-token", tokenId: "pat_admission" },
  }, "ws_any")];
}

const all = (value: boolean) => Array.from({ length: ROUTES.length + 1 }, () => value);

test("a token works on every path while its account can sign in, and on none while it cannot", async () => {
  const store = seeded(new InMemoryAccountsStore());
  expect(await accepted(store)).toEqual(all(true));

  store.saveAccount({ subject: SUBJECT, createdAt: 1, updatedAt: 2, disabledAt: 2 });
  expect(await accepted(store)).toEqual(all(false));

  expect(await accepted(seeded(new InMemoryAccountsStore(), false))).toEqual(all(false));
});

test("a token is refused when a merge completes between the two account reads", async () => {
  const reads: string[] = [];
  let merged = false;
  class MergingStore extends InMemoryAccountsStore {
    override isAccountAuthenticationFenced() {
      reads.push("hold");
      merged = true;
      return false;
    }
    override findCanonicalAccount() {
      reads.push("canonical");
      return merged ? undefined : this.findAccount(SUBJECT);
    }
  }
  const store = seeded(new MergingStore());
  expect(await admitPersonalAccessToken({ store, record: store.findPersonalAccessToken(TOKEN) })).toBeUndefined();
  expect(reads).toEqual(["hold", "canonical"]);
});

test("a failed account read accepts no token and is not reported as an invalid one", async () => {
  class FailingStore extends InMemoryAccountsStore {
    override isAccountAuthenticationFenced(): boolean {
      throw new Error("store read failed");
    }
  }
  const store = seeded(new FailingStore());
  for (const [method, path] of ROUTES) {
    const status = await call(store, method, path).then((response) => response.status, () => 500);
    expect(status, path).toBeGreaterThanOrEqual(500);
  }
});

test("only the admission function decides on a stored token", async () => {
  const lookups = /(?<!function )\b(?:findPersonalAccessToken|findPersonalAccessTokenById|resolveAccountsBearerCandidates)\(/u;
  // The stores implement the lookups. These two only ever refuse a request.
  const implementations = /^accounts\/service\/src\/(?:(?:d1-|postgres-)?store(?:-contract)?\.ts|postgres\/)/u;
  const refusalOnly = ["accounts/service/src/login-email-allowlist.ts", "deploy/platform/worker.ts"];
  const root = new URL("../../../../", import.meta.url).pathname;
  const users: string[] = [];
  for (const directory of ["accounts/service/src", "core", "deploy", "worker/src", "cli/src"]) {
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: `${root}${directory}` })) {
      const path = `${directory}/${file}`;
      if (path.includes("node_modules/") || implementations.test(path)) continue;
      const source = await readFile(`${root}${path}`, "utf8");
      if (!lookups.test(source)) continue;
      users.push(path);
      if (!refusalOnly.includes(path)) expect(source, path).toContain("await admitPersonalAccessToken({");
    }
  }
  expect(users.sort()).toEqual([
    "accounts/service/src/account-session.ts",
    "accounts/service/src/login-email-allowlist.ts",
    "accounts/service/src/oidc-routes.ts",
    "accounts/service/src/pat-routes.ts",
    "accounts/service/src/uninstall-requester.ts",
    "deploy/platform/worker.ts",
  ]);
});
