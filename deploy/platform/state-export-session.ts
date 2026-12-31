import { D1AccountsStore } from "@takosjp/takosumi-accounts-service";
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import { CloudflareD1OpenTofuControlStore } from "../../core/adapters/storage/control-d1/store.ts";
import { readExternalOidcExportSession, resolveExternalOidcConfig } from "../../worker/src/external_oidc_rp.ts";
import { authenticateSharedAuthRequest } from "../../worker/src/shared_auth_rpc.ts";
import type { StateExportSessionReader } from "../../worker/src/owned-state-export.ts";
import type { CloudflareWorkerEnv } from "./worker.ts";

/** External RP mode uses the exact browser session and the issuer's current
 * grant. The two stores are re-read on every phase; no email lookup or hosted
 * service fallback can manufacture an export principal. */
export function externalStateExportSessionReader(env: CloudflareWorkerEnv): StateExportSessionReader {
  const config = resolveExternalOidcConfig(env);
  return {
    async readStateExportSession(request, workspaceId, capsuleId) {
      if (request.signal.aborted || request.method !== "GET" ||
        request.headers.has("authorization") || request.headers.has("x-takosumi-account-session")) return null;
      const deadline = Date.now() + 5_000;
      let cancel!: () => void;
      const cancelled = new Promise<null>(resolve => { cancel = () => resolve(null); });
      const timer = setTimeout(cancel, Math.max(1, deadline - Date.now()));
      request.signal.addEventListener("abort", cancel, { once: true });
      let finished = false;
      const live = () => !finished && !request.signal.aborted && Date.now() < deadline;
      const verify = async () => {
        const session = await readExternalOidcExportSession(request, config);
        if (!session || !live() || session.expiresAt <= Date.now()) return null;
        const accounts = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, { schemaMode: "predeployed" });
        const control = new CloudflareD1OpenTofuControlStore(env.TAKOSUMI_CONTROL_DB, { schemaMode: "predeployed" });
        // A second check catches a grant withdrawn during the D1 reads, and
        // a membership suspended while the issuer was answering. Nothing is
        // cached across review, approval or the checks around consumption.
        for (let pass = 0; pass < 2; pass++) {
          const current = await authenticateSharedAuthRequest(request, env, undefined,
            { timeoutMs: Math.max(1, deadline - Date.now()) });
          if (current?.kind !== "authenticated" || current.accountId !== session.accountId ||
            current.sid !== session.sid || !live() || session.expiresAt <= Date.now()) return null;
          const [canonical, membership, capsule] = await Promise.all([
            accounts.isCurrentCanonicalAccount(session.accountId as TakosumiSubject),
            control.readWorkspaceMembership(workspaceId, session.accountId),
            control.getCapsule(capsuleId),
          ]);
          if (!live() || session.expiresAt <= Date.now() || !canonical || membership?.workspace.id !== workspaceId ||
            membership.workspace.archivedAt !== undefined || membership.member.workspaceId !== workspaceId ||
            membership.member.accountId !== session.accountId || membership.member.status !== "active" ||
            !membership.member.roles.some(role => ["owner", "admin", "member", "viewer"].includes(role)) ||
            capsule?.workspaceId !== workspaceId || capsule.id !== capsuleId) return null;
        }
        return { accountId: session.accountId, workspaceId, capsuleId,
          sessionProof: session.sessionProof, expiresAt: session.expiresAt };
      };
      try {
        // D1 queries may outlive the request. Only a completed verification
        // before the deadline may authorize the next phase.
        const verified = await Promise.race([verify(), cancelled]);
        return live() ? verified : null;
      } catch {
        return null;
      } finally {
        finished = true;
        clearTimeout(timer);
        request.signal.removeEventListener("abort", cancel);
      }
    },
  };
}
