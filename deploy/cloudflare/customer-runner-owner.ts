import type { ConnectionRunnerInvocation } from "../../core/domains/deploy-control/connection_runner.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { sourceTaskPhase, validRunnerTaskSourceInvocation } from "../shared/runner-task-protocol.ts";

/** Private service binding supplied by the customer's owner Worker. It has no public route. */
export interface CustomerRunnerOwnerBinding {
  fetch(request: Request): Promise<Response>;
}

export type CustomerRunnerInstance =
  | "lite"
  | "basic"
  | "standard-1"
  | "standard-2"
  | "standard-3"
  | "standard-4";

export interface CustomerRunnerProfileStatus {
  readonly nonce: string;
  readonly enrollmentCurrent: true;
  readonly profileId: string;
  readonly imageDigest: string;
  readonly imageName: string;
  readonly instance: CustomerRunnerInstance;
  readonly launchAuthority?: "private-container-host-v1";
  readonly accountId?: string;
}

export interface CustomerRunnerTaskStatus extends CustomerRunnerProfileStatus {
  readonly leaseCurrent: true;
  readonly invocationDigest: string;
  readonly invocation: ConnectionRunnerInvocation;
  readonly executionApproved: true;
  readonly spendingApproved: true;
  readonly approvalId: string;
  readonly expiresAt: number;
}

export const CUSTOMER_RUNNER_OWNER_ORIGIN = "https://customer-runner-owner.internal";
const MAX_OWNER_BYTES = 16 * 1024;
const PROFILE = /^oci-[a-f0-9]{64}$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const IMAGE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;
const INSTANCES = new Set<CustomerRunnerInstance>([
  "lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4",
]);

function denied(): never {
  throw new Error("customer_runner_owner_denied");
}

async function readJson(response: Response): Promise<unknown> {
  if (response.status !== 200 || response.redirected || response.type === "opaqueredirect" ||
    response.headers.get("content-type")?.split(";")[0] !== "application/json") denied();
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_OWNER_BYTES)) denied();
  if (!response.body) denied();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      size += step.value.byteLength;
      if (size > MAX_OWNER_BYTES) denied();
      parts.push(step.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { denied(); }
}

async function queryOwner(
  owner: CustomerRunnerOwnerBinding | undefined,
  path: "/v1/runner-owner/profile" | "/v1/runner-owner/task",
  payload: Record<string, string>,
): Promise<unknown> {
  if (!owner || typeof owner.fetch !== "function") denied();
  const signal = AbortSignal.timeout(5_000);
  try {
    const response = await owner.fetch(new Request(CUSTOMER_RUNNER_OWNER_ORIGIN + path, {
      method: "POST", redirect: "manual", signal,
      headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    }));
    const value = await readJson(response);
    if (signal.aborted) denied();
    return value;
  } catch { denied(); }
}

function validProfile(value: unknown, nonce: string): value is CustomerRunnerProfileStatus {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return row.nonce === nonce && row.enrollmentCurrent === true &&
    typeof row.profileId === "string" && PROFILE.test(row.profileId) &&
    typeof row.imageDigest === "string" && IMAGE.test(row.imageDigest) &&
    typeof row.imageName === "string" && IMAGE_NAME.test(row.imageName) &&
    typeof row.instance === "string" && INSTANCES.has(row.instance as CustomerRunnerInstance) &&
    (row.launchAuthority === undefined
      ? row.accountId === undefined
      : row.launchAuthority === "private-container-host-v1" &&
        typeof row.accountId === "string" && /^[a-f0-9]{32}$/u.test(row.accountId));
}

export async function readCurrentCustomerRunnerProfile(
  owner: CustomerRunnerOwnerBinding | undefined,
  profileId: string,
): Promise<CustomerRunnerProfileStatus> {
  if (!PROFILE.test(profileId)) denied();
  const nonce = crypto.randomUUID();
  const value = await queryOwner(owner, "/v1/runner-owner/profile", { profileId, nonce });
  if (!validProfile(value, nonce) || value.profileId !== profileId) denied();
  return value;
}

export async function readCurrentCustomerRunnerTask(
  owner: CustomerRunnerOwnerBinding | undefined,
  invocationDigest: string,
  now = Date.now(),
): Promise<CustomerRunnerTaskStatus> {
  if (!DIGEST.test(invocationDigest)) denied();
  const nonce = crypto.randomUUID();
  const value = await queryOwner(owner, "/v1/runner-owner/task", { invocationDigest, nonce });
  if (!validProfile(value, nonce)) denied();
  const task = value as Partial<CustomerRunnerTaskStatus>;
  if (task.leaseCurrent !== true || task.executionApproved !== true ||
    task.spendingApproved !== true || task.invocationDigest !== invocationDigest ||
    !task.invocation || typeof task.invocation !== "object" ||
    task.invocation.computeProvider !== undefined ||
    task.invocation.profileId !== task.profileId ||
    task.invocation.imageDigest !== task.imageDigest ||
    typeof task.approvalId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(task.approvalId) ||
    !Number.isSafeInteger(task.expiresAt) || task.expiresAt! <= now) denied();
  if (await stableJsonDigest(task.invocation) !== invocationDigest) denied();
  if (sourceTaskPhase(task.invocation.phase) && !validRunnerTaskSourceInvocation(task.invocation)) denied();
  return task as CustomerRunnerTaskStatus;
}
