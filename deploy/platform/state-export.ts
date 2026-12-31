import { transferConfiguration } from "../../worker/src/transfer-configuration.ts";
import { Encrypter } from "age-encryption";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { createCloudflareD1OpenTofuControlStore } from "../../core/adapters/storage/control-d1/store.ts";
import { SECRET_STORE_KEY_ENV_KEYS, SECRET_STORE_PARTITION_KEYS_ENV } from "../../core/adapters/secret-store/memory.ts";
import { frozenSource } from "../../core/domains/deploy-control/frozen_state_transfer.ts";
import { readCurrentStatePlanRunForCapsule, readCurrentStateVersionForCapsule } from "../../core/domains/deploy-control/run-engine/applied_state_provenance.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { exportOwnedState, type StateExportConsent, type StateExportSessionReader } from "../../worker/src/owned-state-export.ts";
import type { StateExportReviewObject } from "./state-export-review.ts";
import type { CloudflareWorkerEnv } from "./worker.ts";
import { readBoundedBody } from "./browser-billing.ts";
import { privateHeaders, stateExportPage } from "./state-export-page.ts";
import { externalOidcConfigured, resolveExternalOidcConfig } from "../../worker/src/external_oidc_rp.ts";
import { externalStateExportSessionReader } from "./state-export-session.ts";

type ReviewNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): Pick<StateExportReviewObject, "review" | "approve" | "current" | "cancel" | "release" | "readCurrentConsent">;
};
export interface StateExportEnvironment {
  readonly TAKOSUMI_STATE_EXPORT_TARGET?: string;
  readonly TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED?: string;
  readonly STATE_EXPORT_REVIEWS?: ReviewNamespace;
  readonly STATE_EXPORT_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
}

const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
export const STATE_EXPORT_PATH = "/account/state-export";
export const STATE_EXPORT_CAPABILITY = "takosumi.state-export.v1";
export function stateExportEnabled(env: CloudflareWorkerEnv, origin: string) {
  let sessionReady = false;
  if (externalOidcConfigured(env)) {
    try {
      const config = resolveExternalOidcConfig(env);
      sessionReady = env.TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED === "true" &&
        origin === config.origin && env.TAKOSUMI_ACCOUNTS_ISSUER === config.issuer &&
        env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE === "predeployed" && !!env.TAKOSUMI_ACCOUNTS_DB &&
        typeof env.TAKOSUMI_FEDERATED_ASSERTION_ISSUER?.isHostedGrantCurrent === "function";
    } catch { return false; }
  } else {
    sessionReady = env.TAKOSUMI_ENVIRONMENT === "staging" &&
      origin === env.TAKOSUMI_SHARED_AUTH_ORIGIN && origin.startsWith("https://") &&
      typeof (env.HOSTED as StateExportSessionReader | undefined)?.readStateExportSession === "function";
  }
  return env.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" && sessionReady &&
    env.TAKOSUMI_CONTROL_D1_SCHEMA_MODE === "predeployed" && !!env.TAKOSUMI_CONTROL_DB &&
    typeof env.TAKOSUMI_STATE_EXPORT_TARGET === "string" && id.test(env.TAKOSUMI_STATE_EXPORT_TARGET) &&
    typeof env.STATE_EXPORT_REVIEWS?.get === "function" && typeof env.STATE_EXPORT_REVIEWS.idFromName === "function" &&
    typeof env.STATE_EXPORT_LIMITER?.limit === "function" && !!env.R2_STATE &&
    [...SECRET_STORE_KEY_ENV_KEYS, SECRET_STORE_PARTITION_KEYS_ENV].some(key => typeof env[key] === "string" && !!env[key]);
}
export async function handleStateExport(request: Request, env: CloudflareWorkerEnv): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname !== STATE_EXPORT_PATH) return undefined;
  const target = env.TAKOSUMI_STATE_EXPORT_TARGET;
  const reviews = env.STATE_EXPORT_REVIEWS, limiter = env.STATE_EXPORT_LIMITER;
  const bucket = env.R2_STATE;
  if (!target || !reviews || !limiter || !bucket || !stateExportEnabled(env, url.origin)) return new Response(null, { status: 404, headers: privateHeaders });
  const direct = externalOidcConfigured(env);
  const sessions = direct ? externalStateExportSessionReader(env) : env.HOSTED as StateExportSessionReader;
  const page = stateExportPage(/^ja\b/i.test(request.headers.get("accept-language") ?? ""));
  try {
    const workspaceId = url.searchParams.get("workspaceId"), capsuleId = url.searchParams.get("capsuleId");
    if (!workspaceId || !id.test(workspaceId) || !capsuleId || !id.test(capsuleId) ||
      [...url.searchParams.keys()].sort().join() !== "capsuleId,workspaceId" ||
      request.headers.has("authorization") || request.headers.has("x-takosumi-account-session")) return page.unavailable();
    const opening = request.method === "GET";
    if (opening && !direct) return page.start(!!env.R2_ARTIFACTS);
    if (!request.headers.get("cookie")) return page.unavailable();
    if (opening) {
      const site = request.headers.get("sec-fetch-site");
      if ((site && site !== "same-origin" && site !== "none") ||
        (request.headers.has("origin") && request.headers.get("origin") !== url.origin)) return page.unavailable();
    } else if (request.method !== "POST" || request.headers.get("origin") !== url.origin ||
      request.headers.get("sec-fetch-site") !== "same-origin" ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return page.unavailable();
    const data = opening ? new URLSearchParams() : new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(
      await readBoundedBody(request, request.signal, 1024)));
    const action = data.get("action"), ref = data.get("ref");
    const bundle = data.get("bundle") === "configuration";
    const artifactsBucket = typeof env.R2_ARTIFACTS_BUCKET_NAME === "string" && env.R2_ARTIFACTS_BUCKET_NAME.trim()
      ? env.R2_ARTIFACTS_BUCKET_NAME.trim() : "takos-artifacts";
    if (!opening && (!action || !["review", "approve", "download", "cancel", "resume"].includes(action) ||
      [...data.keys()].sort().join() !== (action === "review" ? (bundle ? "action,bundle,recipient" : "action,recipient") : action === "resume" ? "action" : "action,ref"))) return page.unavailable();
    const auth = () => new Request(url.origin + STATE_EXPORT_PATH, { signal: request.signal, headers: {
      cookie: request.headers.get("cookie")!, origin: url.origin, "sec-fetch-site": "same-origin",
    } });
    const session = await sessions.readStateExportSession(auth(), workspaceId, capsuleId);
    if (!session || session.workspaceId !== workspaceId || session.capsuleId !== capsuleId ||
      !id.test(session.accountId) || !/^sha256:[a-f0-9]{64}$/u.test(session.sessionProof) ||
      !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now()) return page.unavailable();
    const account = await stableJsonDigest(["state-export", target, session.accountId]);
    if ((action === "review" || action === "download") &&
      (await limiter.limit({ key: account + ":" + action })).success !== true) {
      return page.limited();
    }
    const database = env.TAKOSUMI_CONTROL_DB;
    const store = createCloudflareD1OpenTofuControlStore(database, { schemaMode: "predeployed" });
    const owners = new D1AppOwnershipStore(database, store);
    const capsule = await store.getCapsule(capsuleId);
    const owner = await owners.getOwnership(capsuleId);
    if (!owner || owner.ownerAccountId !== session.accountId || !capsule || capsule.workspaceId !== workspaceId ||
      capsule.id !== capsuleId || !owner.storageRoot || owner.storageRoot !== await store.getCapsuleStorageRoot(capsuleId)) return page.unavailable();
    if (opening) {
      // Check readiness before asking for a recipient key. A GET never drains,
      // freezes, starts a review, reserves a consent, or reads an R2 object.
      const management = await store.getWorkspaceManagement(workspaceId);
      if (request.signal.aborted || session.expiresAt <= Date.now() || management?.workspaceId !== workspaceId) return page.unavailable();
      if (management.managementState === "active" || management.managementState === "draining") return page.active(capsuleId);
      return management.managementState === "frozen" ? page.start(!!env.R2_ARTIFACTS) : page.unavailable();
    }
    const stub = reviews.get(reviews.idFromName(await stableJsonDigest([account, workspaceId, capsuleId])));
    const currentOwner = async () => {
      const live = await sessions.readStateExportSession(auth(), workspaceId, capsuleId);
      const latest = await owners.getOwnership(capsuleId);
      return live && live.accountId === session.accountId && live.sessionProof === session.sessionProof &&
        live.workspaceId === workspaceId && live.capsuleId === capsuleId && live.expiresAt > Date.now() &&
        latest?.ownerAccountId === owner.ownerAccountId && latest.ownershipEpoch === owner.ownershipEpoch &&
        latest.storageRoot === owner.storageRoot && !request.signal.aborted;
    };
    if (action === "review") {
      const ageRecipient = data.get("recipient");
      if (!ageRecipient || !/^age1[a-z0-9]{58}$/u.test(ageRecipient)) return page.invalidKey();
      try { new Encrypter().addRecipient(ageRecipient); } catch { return page.invalidKey(); }
      const management = await store.getWorkspaceManagement(workspaceId);
      if (management?.managementState === "active" || management?.managementState === "draining") return page.active(capsuleId);
      const version = await readCurrentStateVersionForCapsule(store, capsule);
      const plan = await readCurrentStatePlanRunForCapsule(store, capsule);
      if (management?.managementState !== "frozen" || !version || !plan?.sourceSnapshotId) return page.unavailable();
      let configurationDigest: string | undefined;
      if (bundle) {
        if (!env.R2_ARTIFACTS) return page.missingConfiguration();
        try { configurationDigest = (await transferConfiguration(store, capsuleId, artifactsBucket)).digest; }
        catch { return page.missingConfiguration(); }
      }
      const now = Date.now();
      const consent: StateExportConsent = {
        ownerAccountId: owner.ownerAccountId, ownershipEpoch: owner.ownershipEpoch, sessionProof: session.sessionProof,
        approval: { format: "takosumi.private-worker-state-export/v1", purpose: "export-frozen-opentofu-state",
          ...(configurationDigest ? { configurationDigest } : {}),
          approvalRef: crypto.randomUUID(), selectedTargetId: target, approvedOperatorId: session.accountId,
          workspaceId, capsuleId, environment: capsule.environment, generation: version.generation,
          managementEpoch: management.managementEpoch, stateVersionId: version.id, createdByRunId: version.createdByRunId,
          sourceSnapshotId: plan.sourceSnapshotId, plaintextSha256: version.digest, ageRecipient,
          commandTimestamp: new Date(now).toISOString(), expiresAt: new Date(Math.min(session.expiresAt, now + 300_000)).toISOString() },
      };
      await frozenSource(store, consent.approval);
      if (!await currentOwner()) return page.unavailable();
      return await stub.review(consent) ? page.review(consent, false, capsule.name) : page.busy();
    }
    const row = await stub.current();
    if (!row) return page.unavailable();
    const { consent } = row, a = consent.approval;
    if (a.selectedTargetId !== target || a.workspaceId !== workspaceId || a.capsuleId !== capsuleId ||
      consent.ownerAccountId !== owner.ownerAccountId || consent.ownershipEpoch !== owner.ownershipEpoch ||
      consent.sessionProof !== session.sessionProof || (action !== "resume" && a.approvalRef !== ref) ||
      Date.parse(a.expiresAt) <= Date.now()) return page.unavailable();
    if (action === "cancel") return await currentOwner() && await stub.cancel(consent) ? page.cancelled() : page.unavailable();
    if (action === "download" && row.status === "approved") {
      const cryptoEnv: Record<string, string> = {};
      for (const key of [...SECRET_STORE_KEY_ENV_KEYS, SECRET_STORE_PARTITION_KEYS_ENV]) {
        const value = env[key];
        if (typeof value === "string") cryptoEnv[key] = value;
      }
      const bytes = await exportOwnedState({
        request: auth(), sessions, selectedTargetId: target, approvalRef: a.approvalRef,
        openBindings: () => ({ database, bucket, cryptoEnv, artifacts: env.R2_ARTIFACTS, artifactsBucket }),
        readCurrentConsent: (ref, target) => stub.readCurrentConsent(ref, target),
        release: value => stub.release(value),
      });
      return new Response(new Uint8Array(bytes), { headers: { ...privateHeaders,
        "content-type": "application/octet-stream", "content-disposition": a.configurationDigest
          ? 'attachment; filename="opentofu.zip.age"' : 'attachment; filename="terraform.tfstate.age"' } });
    }
    await frozenSource(store, a);
    if (a.configurationDigest && (await transferConfiguration(store, capsuleId, artifactsBucket)).digest !== a.configurationDigest) return page.missingConfiguration();
    if (!await currentOwner()) return page.unavailable();
    if (action === "resume") return page.review(consent, row.status === "approved", capsule.name);
    if (action === "approve" && row.status === "pending" && await stub.approve(consent)) return page.review(consent, true, capsule.name);
    return page.unavailable();
  } catch { return page.unavailable(); }
}
