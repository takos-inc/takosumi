/**
 * The two Bearer callers of the Interface API in the Worker that staging runs:
 * its real entry, in workerd, with an external sign-in issuer and two
 * predeployed D1 databases.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Miniflare } from "miniflare";
import { workerdD1Database, workerdD1Module } from "../../helpers/deploy-control/workerd_d1.ts";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";
import {
  address,
  declareInterfaces,
  EXTRA,
  type HostFetch,
  OWNER,
  origin,
  PERMISSION,
  seedInterfaceHost,
  settings,
  TOOL,
} from "./fixtures/shared-interface-callers.ts";

const compatibility = { compatibilityDate: "2026-07-17", compatibilityFlags: ["nodejs_compat"] };
const database = { ACCOUNTS: "interface-callers-accounts", CONTROL: "interface-callers-control" };
let runtime: Miniflare;
let seeded: Awaited<ReturnType<typeof seedInterfaceHost>>;
let ids: Awaited<ReturnType<typeof declareInterfaces>>;
let fetch: HostFetch;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../../deploy/platform/entry-worker.ts")],
    target: "browser", format: "esm", external: ["cloudflare:workers", "node:*"],
  });
  expect(build.success, build.logs.map(String).join("\n")).toBe(true);
  runtime = await isolatedWorkerRuntime({
    workers: [
      { ...compatibility, name: "d1", modules: [workerdD1Module("d1.mjs", ["ACCOUNTS", "CONTROL"])], d1Databases: database },
      {
        ...compatibility,
        name: "platform",
        modules: [{ type: "ESModule", path: "platform.mjs", contents: await build.outputs[0]!.text() }],
        bindings: { ...settings },
        d1Databases: { TAKOSUMI_ACCOUNTS_DB: database.ACCOUNTS, TAKOSUMI_CONTROL_DB: database.CONTROL },
        serviceBindings: {
          TAKOSUMI_CAPSULE_OWNER_SUBJECT: { name: "neighbours", entrypoint: "OwnerSubject" },
          TAKOSUMI_WEB_BILLING: { name: "neighbours", entrypoint: "TakosumiWebBilling" },
        },
      },
      {
        ...compatibility,
        name: "neighbours",
        modules: true,
        script: `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export class OwnerSubject extends WorkerEntrypoint { ownerSubject() { return ${JSON.stringify(OWNER)}; } }
          export class TakosumiWebBilling extends WorkerEntrypoint { holdsAppAddress() { return true; } }
          export default { fetch: () => new Response(null, { status: 404 }) };
        `,
      },
    ],
  }, "database");
  await runtime.ready;
  seeded = await seedInterfaceHost({
    accounts: workerdD1Database(runtime, "ACCOUNTS"),
    control: workerdD1Database(runtime, "CONTROL"),
  });
  // A direct Fetcher keeps the public HTTPS origin of the request.
  const platform = await runtime.getWorker("platform");
  // A refusal leaves the body of its request unread, and workerd then ends that
  // connection. None may be used again for the next request.
  fetch = async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("connection", "close");
    return await platform.fetch(origin + path, { ...init, headers } as never) as unknown as Response;
  };
  ids = await declareInterfaces(fetch, [OWNER, seeded.appSubject]);
}, 180_000);
afterAll(() => runtime?.dispose());

const invoke = (token: string, path: string, headers = {}) => fetch(path, {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
  body: JSON.stringify({ permission: PERMISSION }),
});
const read = (token: string, path: string) => fetch(path, { headers: { authorization: `Bearer ${token}` } });

test("an API key and an installed app call the Interface API of the staging Worker", async () => {
  const key = await seeded.key({ appIds: [TOOL] });
  const app = await seeded.appToken();
  const callers = [
    { token: key.token, subject: OWNER, list: `/api/v1/interfaces?capsuleId=${TOOL}`, named: `?capsuleId=${TOOL}` },
    { token: app, subject: seeded.appSubject, list: `/api/v1/interfaces?permission=${PERMISSION}`, named: "" },
  ];
  for (const { token, subject, list, named } of callers) {
    const listed = await read(token, list);
    expect(listed.status).toBe(200);
    expect((await listed.json() as { interfaces: { metadata: { id: string } }[] }).interfaces.map((item) => item.metadata.id))
      .toEqual([ids[TOOL]]);
    const issued = await invoke(token, `/api/v1/interfaces/${ids[TOOL]}/token${named}`);
    expect(issued.status).toBe(200);
    const body = await issued.json() as { access_token: string };
    expect(body).toMatchObject({ scope: PERMISSION, resource: address(TOOL) });
    expect(await seeded.store.findAccessToken(body.access_token)).toMatchObject({
      subject, capsuleId: TOOL, interfaceId: ids[TOOL],
    });
    // The issued token opens the app that it names, not this API.
    expect((await read(body.access_token, list)).status).toBe(401);
  }

  expect((await read(key.token, `/api/v1/interfaces?capsuleId=${EXTRA}`)).status).toBe(403);
  expect((await invoke(app, `/api/v1/interfaces/${ids[EXTRA]}/token`)).status).toBe(404);
  expect((await invoke(app, `/api/v1/interfaces/${ids[TOOL]}/token`, { cookie: "takosumi_session=synthetic" })).status).toBe(401);
  expect((await invoke(app, `/api/v1/interfaces/${ids[TOOL]}/bindings`)).status).toBe(401);
  expect((await read(app, `/api/v1/capsules/${TOOL}`)).status).toBe(401);
  await seeded.store.saveAccount({ ...(await seeded.store.findAccount(OWNER))!, disabledAt: Date.now() });
  for (const { token, list } of callers) expect((await read(token, list)).status).toBe(401);
}, 180_000);
