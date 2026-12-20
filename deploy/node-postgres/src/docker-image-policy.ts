import { createHash } from "node:crypto";
import type { ConnectionRunnerHost, ConnectionRunnerTarget } from "../../../core/domains/deploy-control/mod.ts";

type Policy = NonNullable<ConnectionRunnerHost["imagePolicy"]>;
const digest = /^sha256:[0-9a-f]{64}$/;
const fields = [
  "kind", "imageDigest", "descriptorDigest", "platform", "job", "network",
  "planDigest", "stateDigest", "destroyPlanDigest", "destroyedStateDigest",
] as const;

/** Private operator decision recorded after provenance and compatibility review.
 * The report, guest and dashboard cannot supply or renew this decision. */
export interface DockerImageApproval extends ConnectionRunnerTarget {
  readonly descriptorDigest: string;
  readonly reportDigest: string;
  readonly expiresAt: number;
}

function compatibleReport(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > 4096) return;
  let report: Record<string, unknown>;
  try { report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return; }
  if (!report || typeof report !== "object" || Array.isArray(report) ||
      Object.keys(report).length !== fields.length || !fields.every((name) => Object.hasOwn(report, name)) ||
      report.kind !== "takosumi.docker-runner-compatibility@v1" || report.platform !== "linux/amd64" ||
      report.job !== "takosumi.opentofu-run@v1" || report.network !== "none" ||
      report.planDigest === report.destroyPlanDigest || report.stateDigest === report.destroyedStateDigest) return;
  for (const name of fields) {
    const value = report[name];
    if (name.endsWith("Digest") && (typeof value !== "string" || !digest.test(value))) return;
  }
  return {
    image: report.imageDigest, descriptor: report.descriptorDigest,
    hash: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  };
}

/** Read the reviewed report once. Recheck independent approval on every use. */
export function createDockerImagePolicy(input: Omit<Policy, "verify"> & {
  readonly report: Uint8Array;
  readonly lookupApproval: (target: ConnectionRunnerTarget) => Promise<DockerImageApproval | undefined>;
}): Policy {
  const { standardExecutorId, standardImageDigest, label, lookupApproval } = input;
  const report = compatibleReport(input.report);
  return Object.freeze({
    standardExecutorId, standardImageDigest, label,
    async verify(target: ConnectionRunnerTarget) {
      const { imageDigest } = target;
      const refused = { imageDigest, trusted: false, compatible: false };
      if (!report || report.image !== imageDigest) return refused;
      const approval = await lookupApproval(target);
      if (!approval || approval.ownerAccountId !== target.ownerAccountId ||
          approval.workspaceId !== target.workspaceId || approval.connectionId !== target.connectionId ||
          approval.executorId !== target.executorId || approval.imageDigest !== imageDigest ||
          (approval.computeProvider ?? "customer") !== (target.computeProvider ?? "customer") ||
          approval.descriptorDigest !== report.descriptor || approval.reportDigest !== report.hash ||
          !Number.isSafeInteger(approval.expiresAt) || approval.expiresAt <= Date.now()) return refused;
      return { imageDigest, trusted: true, compatible: true };
    },
  });
}
