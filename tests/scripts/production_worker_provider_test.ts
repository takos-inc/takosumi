import { afterEach, describe, expect, test } from "bun:test";
import * as provider from "../../scripts/lib/production-worker-provider.ts";

const fail = (code: string): never => { throw new Error(`web_production_${code}`); };
const ZONE = "a".repeat(32);
const HOST = "app.takosumi.com";
const MAINTENANCE = provider.MAINTENANCE_WORKER;
const domain = (hostname: string, service: string) => ({ hostname, zone_id: ZONE, service, enabled: true, previews_enabled: false });
const DOMAINS = [domain(HOST, "takosumi"), domain("auth.takos.jp", MAINTENANCE), domain("store.takosumi.com", MAINTENANCE)];

describe("moving a hostname", () => {
  const move = async (changes: Record<string, unknown>) => {
    const writes: string[] = [];
    await provider.moveProductionHostname(async (method, path) => {
      if (path.includes("/changeset")) return { added: [], removed: [], conflicting: [], ...changes };
      writes.push(`${method} ${path}`);
      return {};
    }, { hostname: HOST, target: MAINTENANCE, domains: DOMAINS }, fail);
    return writes;
  };
  const PUT = [`PUT /workers/scripts/${MAINTENANCE}/domains/records`];
  const moved = { hostname: HOST, modified: true };

  test("closing ignores hostnames the maintenance Worker already holds, as Wrangler does", async () => {
    for (const row of [{}, { modified: null }, { modified: false }, { service: MAINTENANCE, zone_id: ZONE, enabled: true, previews_enabled: false }]) {
      expect(await move({ updated: [moved, { hostname: "auth.takos.jp", ...row }, { hostname: "store.takosumi.com", ...row }] })).toEqual(PUT);
    }
  });

  test("any other effect stops before the write", async () => {
    const held = { hostname: "auth.takos.jp" };
    const cases: Record<string, unknown>[] = [
      { updated: [moved, { ...held, modified: true }] },
      { updated: [moved, { ...held, modified: "yes" }] },
      { updated: [moved, { hostname: "elsewhere.example.test" }] },
      { updated: [moved, { ...held, service: "takosumi-auth" }] },
      { updated: [moved, { ...held, zone_id: "b".repeat(32) }] },
      { updated: [moved, { ...held, enabled: false }] },
      { updated: [moved, { ...held, previews_enabled: true }] },
      { updated: [moved, held, held] },
      { updated: [moved, moved] },
      { updated: [{ hostname: HOST }] },
      { updated: [] },
      { updated: [moved], added: [held] },
      { updated: [moved], removed: [held] },
      { updated: [moved], conflicting: [held] },
    ];
    for (const changes of cases) {
      await expect(move(changes), JSON.stringify(changes)).rejects.toThrow("web_production_hostname_changeset_unexpected");
    }
  });
});

describe("the Cloudflare client", () => {
  const original = globalThis.fetch;
  afterEach(() => { globalThis.fetch = original; });
  const respond = (body: unknown, status: number) => {
    const sent: string[] = [];
    globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(`${init?.method} ${String(url)}`);
      return Response.json(body, { status });
    }, { preconnect: original.preconnect });
    const client = provider.productionProvider({ CLOUDFLARE_API_TOKEN: "test", CLOUDFLARE_ACCOUNT_ID: ZONE }, fail);
    return { client, sent };
  };
  const refusal = (message: string) => ({ success: false, result: null, errors: [{ code: 10220, message }] });
  const caught = async (message: string) => {
    const { client } = respond(refusal(message), 400);
    return client.request("POST", "/workers/scripts/takosumi/deployments", {}).then(() => null, (error: unknown) => error);
  };

  test("error 10220 keeps the names of the changed secrets", async () => {
    expect(await caught("The following secrets have changed: SECRET_B, SECRET_A [code: 10220]"))
      .toMatchObject({ message: "production_secrets_changed", names: ["SECRET_A", "SECRET_B"] });
    expect(await caught("A secret changed")).toMatchObject({ message: "production_secrets_changed", names: [] });
    expect(await caught("The following secrets have changed: not a name, X")).toMatchObject({ names: [] });
  });

  test("other errors still carry only the status", async () => {
    const { client } = respond({ success: false, errors: [{ code: 10000, message: "private detail" }] }, 403);
    await expect(client.request("POST", "/workers/scripts/takosumi/deployments", {})).rejects.toThrow("web_production_provider_post_failed:403");
  });

  test("a delete without a result body succeeds", async () => {
    const { client, sent } = respond({ success: true, errors: [], messages: [] }, 200);
    expect(await client.request("DELETE", "/workers/workers/takosumi/versions/x")).toBeNull();
    expect(sent).toHaveLength(1);
  });
});

describe("bounded reads", () => {
  test("a lost or late answer is read again, a refusal is not, and the total is bounded", async () => {
    let waited = 0;
    const wait = async (milliseconds: number) => { waited += milliseconds; };
    let calls = 0;
    expect(await provider.pollProductionRead(async () => {
      calls += 1;
      if (calls === 1) throw new Error("socket closed");
      if (calls === 2) throw new Error("web_production_provider_get_failed:404");
      return calls;
    }, wait, (value) => value === 4)).toBe(4);
    for (const code of ["web_production_unexpected_cron", "web_production_provider_get_failed:403"]) {
      calls = 0;
      await expect(provider.pollProductionRead(async () => { calls += 1; throw new Error(code); }, wait)).rejects.toThrow(code);
      expect(calls).toBe(1);
    }
    waited = 0;
    expect(await provider.pollProductionRead(async () => "old", wait, () => false)).toBe("old");
    expect(waited).toBe(55_000);
  });
});
