import { derivePairwiseSubject } from "../../../accounts/service/src/subject.ts";
import { takosumiSubjectValue } from "../../../accounts/service/src/http-helpers.ts";
import {
  authStagingControlOperations,
  authStagingOwnerBundle,
  verifyAuthStagingOwnerSchema,
  type AuthStagingEnv,
} from "./staging-owner-bundle.ts";
import { assertAuthTargetVariables, resolveAuthTarget } from "./staging-target.ts";

export interface CapsuleOwnerSubjectInput {
  readonly capsuleId: string;
  readonly capsuleName: string;
  readonly clientId: string;
  readonly installingPrincipalId: string;
  readonly issuer: string;
}

// derivePublicOidcClientId encodes 32 bytes as unpadded, canonical base64url.
const publicClientId = /^tko_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const fields = ["capsuleId", "capsuleName", "clientId", "installingPrincipalId", "issuer"] as const;

function validInput(value: unknown): value is CapsuleOwnerSubjectInput {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
    Reflect.ownKeys(value).length !== fields.length) return false;
  return fields.every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    return typeof field === "string" && field.length > 0 && field === field.trim() && !/[\r\n]/u.test(field);
  });
}

export async function resolveCapsuleOwnerSubject(env: AuthStagingEnv, input: unknown): Promise<string> {
  try {
    assertAuthTargetVariables(env);
    const target = resolveAuthTarget(env);
    const secret = env.TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET?.trim();
    if (!secret || !validInput(input) || input.issuer !== target.issuer ||
      !publicClientId.test(input.clientId) || !/^tsub_[A-Za-z0-9_-]{1,128}$/u.test(input.installingPrincipalId)) {
      throw new Error();
    }
    const { capsuleId, capsuleName, clientId, installingPrincipalId, issuer } = input;
    await verifyAuthStagingOwnerSchema(env);
    const operations = await authStagingControlOperations(env);
    const capsule = await operations.capsules.getCapsule(capsuleId);
    const subject = takosumiSubjectValue(capsule.installingPrincipalId);
    if (!subject || subject !== installingPrincipalId || capsule.id !== capsuleId ||
      capsule.name !== capsuleName || capsule.status === "destroyed") throw new Error();

    // Plan can precede registration. Once registered, both indexes must agree.
    const { store } = authStagingOwnerBundle(env);
    const [byClient, byCapsule] = await Promise.all([
      store.findOidcClient(clientId), store.findOidcClientForCapsule(capsuleId),
    ]);
    if (Boolean(byClient) !== Boolean(byCapsule)) throw new Error();
    for (const record of [byClient, byCapsule]) {
      if (record && (record.clientId !== clientId || record.capsuleId !== capsuleId ||
        record.issuerUrl !== issuer || record.namespacePath !== "identity.oidc" ||
        record.subjectMode !== "pairwise" || record.tokenEndpointAuthMethod !== "none" ||
        record.clientSecretHash !== undefined)) throw new Error();
    }
    return await derivePairwiseSubject({
      secret, takosumiSubject: subject, clientId: `${capsule.name}:${capsule.id}:${clientId}`,
    });
  } catch {
    // Don't propagate database diagnostics, caller-supplied values or key material across RPC.
    throw new Error("capsule_owner_subject_unavailable");
  }
}
