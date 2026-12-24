import { expect, test } from "bun:test";
import { join } from "node:path";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";
import { recoveryApprovalWindow } from "../../helpers/deploy-control/local_operator_recovery_fixture.ts";

const worker = `
import { DurableObject } from "cloudflare:workers";
import { createStateExportConsentStore } from "../../../worker/src/state-export-consent.ts";
export class Consents extends DurableObject {
  async fetch(request) {
    const store = createStateExportConsentStore(this.ctx.storage, "target");
    const { op, value } = await request.json();
    const ref = value.approval.approvalRef;
    try {
      if (op === "record") return Response.json(await store.recordConfirmedConsent(value));
      if (op === "read") return Response.json(!!await store.readCurrentConsent(ref, "target"));
      if (op === "release") return Response.json(await store.release(value));
      if (op === "revoke") return Response.json(await store.revoke(value));
      if (op === "inspect") {
        const text = JSON.stringify([...await this.ctx.storage.list()]);
        return Response.json(!text.includes(value.sessionProof) && !text.includes(value.approval.ageRecipient));
      }
    } catch { return Response.json("refused"); }
    return new Response(null, { status: 404 });
  }
}
export default { fetch(request, env) {
  return env.STORE.get(env.STORE.idFromName("fixture")).fetch(request);
} };
`;

test("workerd makes owner revocation and one-time release mutually exclusive across concurrent requests", async () => {
  const entry = join(import.meta.dir, "consent-fixture.ts");
  const built = await Bun.build({ entrypoints: [entry], files: { [entry]: worker },
    target: "browser", format: "esm", external: ["cloudflare:workers"] });
  if (!built.success) throw Error(built.logs.map(l => l.message).join("\n"));
  const runtime = await isolatedWorkerRuntime({
    modules: [{ type: "ESModule", path: "consent.mjs", contents: await built.outputs[0]!.text() }],
    compatibilityDate: "2026-06-01", durableObjects: { STORE: "Consents" },
  }, "durable-object");
  try {
    const approval = { format: "takosumi.private-worker-state-export/v1", purpose: "export-frozen-opentofu-state",
      approvalRef: "a", selectedTargetId: "target", approvedOperatorId: "operator",
      workspaceId: "workspace", capsuleId: "app", managementEpoch: 1, generation: 1, stateVersionId: "version",
      createdByRunId: "run", environment: "test", sourceSnapshotId: "snapshot", plaintextSha256: "sha256:" + "1".repeat(64),
      ageRecipient: await identityToRecipient(await generateIdentity()), ...recoveryApprovalWindow() };
    const value = { approval, ownerAccountId: "owner", ownershipEpoch: 0, sessionProof: "sha256:" + "2".repeat(64) };
    const call = async (op: string, input = value) => (await runtime.dispatchFetch("https://fixture.invalid/", {
      method: "POST", body: JSON.stringify({ op, value: input }),
    })).json();
    expect(await call("record")).toBe("created");
    expect(await call("record")).toBe("existing");
    expect(await call("read")).toBeTrue();
    const altered = { ...value, ownershipEpoch: 1 };
    expect(await call("record", altered)).toBe("refused");
    expect(await call("release", altered)).toBeFalse();
    const race = await Promise.all(Array.from({ length: 8 }, () => call("release")));
    expect(race.filter(v => v === true)).toHaveLength(1);
    expect(race.filter(v => v === false)).toHaveLength(7);
    expect(await call("revoke")).toBeFalse();
    expect(await call("read")).toBeFalse();
    expect(await call("record")).toBe("refused");
    expect(await call("inspect")).toBeTrue();
    approval.approvalRef = "b";
    expect(await call("record")).toBe("created");
    expect(await call("revoke")).toBeTrue();
    expect(await call("release")).toBeFalse();
    expect(await call("record")).toBe("refused");
    approval.approvalRef = "c";
    expect(await call("record")).toBe("created");
    expect((await Promise.all([call("revoke"), call("release")])).sort()).toEqual([false, true]);
    expect(await call("read")).toBeFalse();
    expect(await call("inspect")).toBeTrue();
  } finally { await runtime.dispose(); }
});
