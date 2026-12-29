import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";

const platform = resolve(import.meta.dir, "../../../deploy/platform/control-recovery-hold.ts");
const issuer = resolve(import.meta.dir, "../../../deploy/accounts-cloudflare/src/control-recovery-hold.ts");
const compatibilityDate = "2026-07-17";

async function source(path: string) {
  const result = await Bun.build({ entrypoints: [path], target: "browser", format: "esm", external: ["cloudflare:workers"] });
  expect(result.success, result.logs.map(value => value.message).join("\n")).toBe(true);
  return await result.outputs[0]!.text();
}

test("recovery hold denies both real workerd ingress and every named private capability", async () => {
  const [platformSource, issuerSource] = await Promise.all([source(platform), source(issuer)]);
  const bindings = {
    EXECUTION: { name: "platform", entrypoint: "PrivateRunnerExecutionWorker" },
    OBSERVATION: { name: "platform", entrypoint: "PrivateRunnerObservationWorker" },
    DIRECTORY: { name: "platform", entrypoint: "PrivateWorkspaceBindingWorker" },
    MATERIALIZER: { name: "platform", entrypoint: "TakosumiRuntimeBindingMaterializerEntrypoint" },
    OWNER: { name: "issuer", entrypoint: "AccountsOwnerAdmission" },
    SUBJECT: { name: "issuer", entrypoint: "CapsuleOwnerSubject" },
    ASSERTION: { name: "issuer", entrypoint: "AccountsFederatedAssertion" },
    STATUS: { name: "issuer", entrypoint: "AccountsFederatedGrantStatus" },
    FINANCIAL: { name: "issuer", entrypoint: "AccountsFinancialProof" },
  };
  const cronCaller = (module: string) => [
    { type: "ESModule" as const, path: "cron-caller.mjs", contents: `
      import hold from "./${module}";
      export default { async fetch() {
        try { await hold.scheduled({ cron: "* * * * *" }, {}); return new Response("unexpected success"); }
        catch (error) { return Response.json({ error: String(error) }, { status: 503 }); }
      } };` },
    { type: "ESModule" as const, path: module, contents: module.startsWith("platform") ? platformSource : issuerSource },
  ];
  const runtime = new Miniflare({ cf: false, host: "127.0.0.1", port: 0, workers: [
    { name: "platform", compatibilityDate, modules: [{ type: "ESModule", path: "platform-hold.mjs", contents: platformSource }],
      durableObjects: {
        COORDINATION: { className: "CoordinationObject", useSQLite: true },
        STATE_EXPORT_REVIEWS: { className: "StateExportReviewObject", useSQLite: true },
        RUN_OWNER: { className: "OpenTofuRunOwnerObject", useSQLite: true },
        RUNNER: { className: "OpenTofuRunnerObject", useSQLite: true },
        LOCAL_RUNNER: { className: "LocalSubstrateOpenTofuRunnerProxyObject", useSQLite: true },
      } },
    { name: "issuer", compatibilityDate, modules: [{ type: "ESModule", path: "issuer-hold.mjs", contents: issuerSource }] },
    { name: "platform-cron", compatibilityDate, modules: cronCaller("platform-hold-impl.mjs") },
    { name: "issuer-cron", compatibilityDate, modules: cronCaller("issuer-hold-impl.mjs") },
    { name: "client", compatibilityDate, serviceBindings: bindings,
      durableObjects: {
        COORDINATION: { className: "CoordinationObject", scriptName: "platform" },
        STATE_EXPORT_REVIEWS: { className: "StateExportReviewObject", scriptName: "platform" },
        RUN_OWNER: { className: "OpenTofuRunOwnerObject", scriptName: "platform" },
        RUNNER: { className: "OpenTofuRunnerObject", scriptName: "platform" },
        LOCAL_RUNNER: { className: "LocalSubstrateOpenTofuRunnerProxyObject", scriptName: "platform" },
      },
      modules: [{ type: "ESModule", path: "caller.mjs", contents: `
        export default { async fetch(request, env) {
          const { binding, method, durable } = await request.json();
          const port = durable ? env[binding].get(env[binding].idFromName("held")) : env[binding];
          try {
            if (method === "fetch") return port.fetch("https://hold.test/any-path");
            await port[method]({ arbitrary: "untrusted" });
            return new Response("unexpected success", { status: 200 });
          } catch (error) {
            return Response.json({ error: String(error) }, { status: 503 });
          }
        } };` }] },
  ] });
  try {
    const app = await runtime.getWorker("platform");
    const auth = await runtime.getWorker("issuer");
    for (const name of ["platform-cron", "issuer-cron"]) {
      const cron = await runtime.getWorker(name);
      const response = await cron.fetch("https://hold.test/cron");
      expect(response.status).toBe(503);
      expect((await response.json() as { error: string }).error).toContain("control_recovery_hold_active");
    }
    for (const target of [app, auth]) {
      for (const path of ["/", "/healthz", "/readyz", "/api/v1/workspaces", "/oauth/token", "/internal/private-run-files", "/unrecognized"]) {
        for (const method of ["GET", "POST"]) {
          const response = await target.fetch(`https://hold.test${path}`, { method });
          expect(response.status).toBe(503);
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(await response.text()).toBe("");
        }
      }
    }
    const client = await runtime.getWorker("client");
    const methods = {
      EXECUTION: ["resumeRunnerPlan", "readClosedRunnerRequests", "readRunnerExecution"],
      OBSERVATION: ["readClosedRunnerRequests", "readRunnerExecution"],
      DIRECTORY: ["currentWorkspace"],
      MATERIALIZER: ["materializeRuntimeBindings", "commitRuntimeBindings", "rollbackRuntimeBindings"],
      OWNER: ["readOwnerOperation"],
      SUBJECT: ["ownerSubject"],
      ASSERTION: ["issueForHostedSession", "isHostedGrantCurrent", "revokeHostedGrantForSession"],
      STATUS: ["isStagingAccountAllowed", "isHostedGrantCurrent"],
      FINANCIAL: ["prove", "loadFinancialIdentityProof", "verifyCurrentFinancialIdentityProof"],
    };
    for (const [binding, names] of Object.entries(methods)) {
      for (const method of ["fetch", ...names]) {
        const response = await client.fetch("https://caller.test/", { method: "POST", body: JSON.stringify({ binding, method }) });
        expect(response.status, `${binding}.${method}`).toBe(503);
        if (method === "fetch") expect(await response.text()).toBe("");
        else expect((await response.json() as { error: string }).error).toContain("control_recovery_hold_active");
      }
    }
    for (const name of ["COORDINATION", "STATE_EXPORT_REVIEWS", "RUN_OWNER", "RUNNER", "LOCAL_RUNNER"]) {
      const namespace = await runtime.getDurableObjectNamespace(name, "platform");
      const stub = namespace.get(namespace.idFromName("held"));
      const response = await stub.fetch("https://hold.test/start", { method: "POST" });
      expect(response.status, name).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const rpc = name === "COORDINATION" ? ["startReviewedInstall", "readReviewedInstall"]
        : name === "STATE_EXPORT_REVIEWS" ? ["review", "current", "approve", "cancel", "release", "readCurrentConsent"]
        : name === "RUNNER" || name === "LOCAL_RUNNER" ? ["inspectMutationAuthority", "adoptDeterminedMutation"] : [];
      for (const method of rpc) {
        const denied = await client.fetch("https://caller.test/", { method: "POST", body: JSON.stringify({ binding: name, method, durable: true }) });
        expect(denied.status, `${name}.${method}`).toBe(503);
        expect((await denied.json() as { error: string }).error).toContain("control_recovery_hold_active");
      }
    }
  } finally {
    await runtime.dispose();
  }
}, 120_000);

test("a due Run Owner alarm is rearmed without touching its pending record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "takosumi-control-recovery-hold-"));
  const persistent = join(directory, "do");
  const fixture = `
    import { DurableObject } from "cloudflare:workers";
    export class OpenTofuRunOwnerObject extends DurableObject {
      constructor(ctx, env) { super(ctx, env); this.storage = ctx.storage; }
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/seed") {
          await this.storage.put("pending", "untouched");
          await this.storage.setAlarm(Date.now() + 1500);
        }
        return Response.json({ pending: await this.storage.get("pending"),
          alarm: await this.storage.getAlarm(), fired: await this.storage.get("fired") ?? 0 });
      }
      async alarm() { await this.storage.put("fired", (await this.storage.get("fired") ?? 0) + 1); }
    }
    export default { fetch(request, env) { return env.RUN_OWNER.getByName("pending-run").fetch(request); } };
  `;
  const options = (script: string) => ({
    cf: false,
    host: "127.0.0.1",
    port: 0,
    compatibilityDate,
    durableObjectsPersist: persistent,
    durableObjects: { RUN_OWNER: { className: "OpenTofuRunOwnerObject", useSQLite: true } },
    modules: [{ type: "ESModule" as const, path: "alarm.mjs", contents: script }],
  });
  try {
    const seed = new Miniflare(options(fixture));
    let due = 0;
    try {
      const response = await seed.dispatchFetch("https://hold.test/seed");
      expect(response.status).toBe(200);
      due = (await response.json() as { alarm: number }).alarm;
      expect(due).toBeGreaterThan(Date.now());
    } finally { await seed.dispose(); }
    const hold = new Miniflare(options(await source(platform)));
    try {
      expect((await hold.dispatchFetch("https://hold.test/inspect")).status).toBe(503);
      await Bun.sleep(Math.max(0, due - Date.now()) + 500);
    } finally { await hold.dispose(); }
    const resume = new Miniflare(options(fixture));
    try {
      const state = await (await resume.dispatchFetch("https://hold.test/inspect")).json() as {
        pending: string; alarm: number; fired: number;
      };
      expect(state.pending).toBe("untouched");
      expect(state.fired).toBe(0);
      expect(state.alarm).toBeGreaterThan(Date.now() + 40_000);
    } finally { await resume.dispose(); }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
