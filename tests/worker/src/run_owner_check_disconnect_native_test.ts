import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import type { D1Database } from "../../../worker/src/bindings.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { createD1TestDirectory, disposeD1TestDirectory } from "../../helpers/closed_d1_template.ts";
import { customerCompatibilityProfiles, seedCustomerCompatibility } from "../../helpers/customer_compatibility_fixture.ts";

// Real workerd: Bun cannot reproduce that a disconnect ends a Worker request.
// The Source service, ledger and Run owner are the production code; only the
// customer's container is replaced by a slow read that counts its launches.
const source = `
  import { SourcesService } from "../../../core/domains/sources/mod.ts";
  import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
  import { D1GitInstallPlanStore } from "../../../core/domains/install-plans/d1_store.ts";
  import { createCloudflareD1OpenTofuControlStore } from "../../../worker/src/d1_opentofu_store.ts";
  import { bindOwnedCheck, customerCompatibilityStarter, inspectOnRunOwner, runCheckAlarm,
    startCheckOnRunOwner } from "../../../worker/src/run_owner_compatibility.ts";
  const RECOVERY_MS = 1500;
  function service(env, deps) {
    const store = createCloudflareD1OpenTofuControlStore(env.DB);
    return new SourcesService({ store, appOwnership: new D1AppOwnershipStore(env.DB, store),
      plans: new D1GitInstallPlanStore(env.DB), ...deps });
  }
  export class Owner {
    constructor(state, env) { this.state = state; this.env = env; }
    async read(job, claim) {
      await claim();
      const storage = this.state.storage;
      await storage.put("launches", (await storage.get("launches") ?? 0) + 1);
      await storage.sync();
      if (this.env.CRASH) { await scheduler.wait(200); this.state.abort("container host lost"); }
      await scheduler.wait(this.env.DELAY_MS);
      return [{ path: "main.tf", text: "terraform {}" }];
    }
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/start-check") return startCheckOnRunOwner(request, this.env, this.state, Date.now());
      if (pathname === "/inspect-source") return inspectOnRunOwner(request, this.env, this.state,
        async () => ({ inspectOwnedSource: (job, claim) => this.read(job, claim) }));
      return Response.json({ owner: await this.state.storage.get("run"),
        launches: await this.state.storage.get("launches") ?? 0, alarm: await this.state.storage.getAlarm() });
    }
    async alarm() {
      const sources = service(this.env, {});
      await runCheckAlarm(this.state.storage, async () => bindOwnedCheck(this.env.DB,
        (job, claim) => this.read(job, claim),
        (...input) => sources.settleOwnedCompatibilityCheck(...input)), Date.now, RECOVERY_MS);
    }
  }
  export default { async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const stub = env.RUN_OWNER.get(env.RUN_OWNER.idFromName("ccr_0011223344556677"));
    if (pathname === "/evidence") return stub.fetch("https://fixture/evidence");
    const { sourceId, request: check, authority, runId, reportId, workspaceId, sourceSnapshotId } = await request.json();
    const inline = { readCapsuleSourceFiles: async (snapshot, options) => {
      const response = await stub.fetch("https://opentofu-run-owner/inspect-source", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: check.installPlanIdentity.runId,
          workspaceId: authority.workspaceId, sourceSnapshotId: snapshot.id, leaseToken: options.runLease.leaseToken }) });
      if (!response.ok) throw new Error("unavailable");
      return response.json();
    } };
    const owned = { compatibilityCheckOwner: { owns: async () => true, start: customerCompatibilityStarter(env) } };
    const sources = service(env, pathname === "/old-web" ? inline : owned);
    if (pathname === "/follow") return Response.json(
      await sources.followOwnedCompatibilityCheck({ runId, reportId, workspaceId, sourceSnapshotId }) ?? null);
    const result = await sources.createCompatibilityCheck(sourceId, check, { kind: "captured", authority });
    return Response.json(result.run);
  } };
`;

let script: string;
beforeAll(async () => {
  const path = join(import.meta.dir, "check-disconnect-fixture.ts");
  const built = await Bun.build({ entrypoints: [path], files: { [path]: source }, target: "browser",
    format: "esm", external: ["cloudflare:workers", "node:*"], write: false });
  if (!built.success || built.outputs.length !== 1) throw new Error("Check disconnect fixture build failed");
  script = await built.outputs[0]!.text();
});

const open: { runtime: Miniflare; directory: string }[] = [];
afterAll(async () => {
  for (const { runtime, directory } of open) await disposeD1TestDirectory(directory, runtime);
});

async function fixture(bindings: { DELAY_MS: number; CRASH?: boolean }) {
  const directory = await createD1TestDirectory("check-disconnect");
  const runtime = new Miniflare({
    host: "127.0.0.1", port: 0, cf: false, compatibilityDate: "2026-06-01", compatibilityFlags: ["nodejs_compat"],
    durableObjectsPersist: join(directory, "objects"), d1Persist: join(directory, "d1"), cachePersist: join(directory, "cache"),
    durableObjects: { RUN_OWNER: { className: "Owner", useSQLite: true } },
    d1Databases: { DB: "check-disconnect" }, bindings: { CRASH: false, ...bindings },
    modules: [{ type: "ESModule", path: "check-disconnect.mjs", contents: script }],
  });
  open.push({ runtime, directory });
  const url = await runtime.ready;
  const db = await runtime.getD1Database("DB") as unknown as D1Database;
  await ensureD1OpenTofuLedgerSchema(db);
  const store = createCloudflareD1OpenTofuControlStore(db);
  const seeded = await seedCustomerCompatibility(db, store);
  await store.putRunnerProfile(customerCompatibilityProfiles[0]);
  const identity = seeded.request.installPlanIdentity;
  const post = (path: string, body: unknown, signal?: AbortSignal) =>
    fetch(new URL(path, url), { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  const run = () => store.getCompatibilityCheckRun(identity.runId);
  return {
    db, run,
    check: (path: string, signal?: AbortSignal) => post(path, seeded, signal),
    follow: async () => await (await post("follow", { runId: identity.runId, reportId: identity.reportId,
      workspaceId: seeded.workspaceId, sourceSnapshotId: seeded.snapshotId })).json(),
    evidence: async () => await (await fetch(new URL("evidence", url))).json() as
      { owner?: { status: string }; launches: number; alarm: number | null },
    settled: async (withinMs: number) => {
      for (const end = Date.now() + withinMs; Date.now() < end; await Bun.sleep(100)) {
        const current = await run();
        if (current && current.status !== "running") return current;
      }
      return await run();
    },
  };
}

/** Send the request, then close the connection while the check is running. */
async function disconnectDuring(f: Awaited<ReturnType<typeof fixture>>, path: string) {
  const controller = new AbortController();
  const answer = f.check(path, controller.signal).then(() => "answered", () => "disconnected");
  for (let round = 0; round < 100 && (await f.evidence().catch(() => undefined))?.launches !== 1; round++) {
    await Bun.sleep(50);
  }
  controller.abort();
  expect(await answer).toBe("disconnected");
}

test("a closed connection does not stop a check its Run owner carries", async () => {
  const f = await fixture({ DELAY_MS: 3_000 });
  await disconnectDuring(f, "check");
  expect((await f.run())?.status).toBe("running");
  // Reopening the page follows the same check.
  expect(await f.follow()).toBe("running");
  expect(await f.follow()).toBe("running");
  expect((await f.settled(15_000))?.status).toBe("succeeded");
  expect(await (await f.check("check")).json()).toMatchObject({ status: "succeeded" });
  await Bun.sleep(300);
  expect(await f.evidence()).toMatchObject({ launches: 1, owner: { status: "closed" } });
  expect(JSON.stringify(await f.evidence())).not.toContain("lease");
});

test("a check an older Web Worker lost to a disconnect ends as a failure without a second launch", async () => {
  const f = await fixture({ DELAY_MS: 2_000 });
  await disconnectDuring(f, "old-web");
  await Bun.sleep(3_000);
  // This is the stored state that could never be continued.
  expect((await f.run())?.status).toBe("running");
  expect(await f.follow()).toBe("running");
  expect(await f.settled(15_000)).toMatchObject({ status: "failed", finishedAt: expect.any(String) });
  expect((await f.evidence()).launches).toBe(1);
});

test("a Run owner lost during the check records a failure soon and never launches again", async () => {
  const f = await fixture({ DELAY_MS: 60_000, CRASH: true });
  const answer = f.check("check").then(async (response) => await response.json(), () => undefined);
  const settled = await f.settled(20_000);
  expect(settled?.status).toBe("failed");
  expect((await f.evidence()).launches).toBe(1);
  expect(await answer).toMatchObject({ status: "failed" });
});
