import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDockerImagePolicy, type DockerImageApproval } from "../../../../deploy/node-postgres/src/docker-image-policy.ts";

const hash = (digit: string) => "sha256:" + digit.repeat(64);
const target = { connectionId: "conn", workspaceId: "workspace", ownerAccountId: "owner",
  executorId: "docker.extra", imageDigest: hash("a") };
const report = {
  kind: "takosumi.docker-runner-compatibility@v1", imageDigest: target.imageDigest,
  descriptorDigest: hash("b"), platform: "linux/amd64", job: "takosumi.opentofu-run@v1", network: "none",
  planDigest: hash("c"), stateDigest: hash("d"), destroyPlanDigest: hash("e"), destroyedStateDigest: hash("f"),
};
function fixture(value: unknown = report) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const approval = { ...target, descriptorDigest: report.descriptorDigest,
    reportDigest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), expiresAt: Date.now() + 60_000 };
  const live: { current?: DockerImageApproval } = { current: approval };
  const policy = createDockerImagePolicy({ standardExecutorId: "docker.default", standardImageDigest: hash("1"),
    label: "Team tools", report: bytes, lookupApproval: async () => live.current });
  return { policy, approval, live };
}

test("Docker review requires an independent live approval for this exact report and target", async () => {
  const { policy, approval, live } = fixture();
  expect(await policy.verify(target)).toEqual({ imageDigest: target.imageDigest, trusted: true, compatible: true });
  for (const patch of [{ expiresAt: Date.now() }, { ownerAccountId: "other" }, { workspaceId: "other" },
    { computeProvider: "operator" as const }, { connectionId: "other" }, { executorId: "other" }, { descriptorDigest: hash("1") },
    { imageDigest: hash("1") }, { reportDigest: hash("1") }]) {
    live.current = { ...approval, ...patch };
    expect((await policy.verify(target)).trusted).toBe(false);
  }
  delete live.current;
  expect((await policy.verify(target)).trusted).toBe(false);
});

test("a pin cannot substitute for a complete compatible Docker report", async () => {
  for (const patch of [{ job: "other" }, { platform: "other" }, { imageDigest: hash("1") },
    { network: "host" }, { extra: true }, { stateDigest: undefined }, { planDigest: "invalid" },
    { destroyPlanDigest: report.planDigest }, { destroyedStateDigest: report.stateDigest }]) {
    expect((await fixture({ ...report, ...patch }).policy.verify(target)).compatible).toBe(false);
  }
});
