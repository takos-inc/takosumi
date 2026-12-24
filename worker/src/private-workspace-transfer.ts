import { DurableObject } from "cloudflare:workers";
import { createCloudflareD1OpenTofuControlStore } from "../../core/adapters/storage/control-d1/store.ts";
import { runWorkspaceTransfer, type TransferDecisionStorage, type TransferOperator } from "../../core/domains/deploy-control/workspace_transfer.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import type { D1Database } from "./bindings.ts";

interface Namespace {
  idFromName(name: string): { toString(): string };
}
type PrivateWorkspaceTransferAuthority = Pick<TransferOperator,
  "sourceId" | "readCurrentApproval" | "readDestinationEvidence"> & {
    readonly database: D1Database;
    readonly transfers: Namespace;
  };

export async function workspaceTransferObjectName(sourceId: string, workspaceId: string) {
  return stableJsonDigest(["workspace-transfer/v1", sourceId, workspaceId]);
}

/** The owner's dedicated namespace keeps the destination pin across restarts.
 * Only the owner supplies approval and destination verification. The public
 * Worker, Hosted session and app-level download route cannot call this class. */
export function composePrivateWorkspaceTransfer<Env>(
  compose: (env: Env) => PrivateWorkspaceTransferAuthority,
) {
  return class PrivateWorkspaceTransfer extends DurableObject<Env> {
    readonly #context: { readonly id: { toString(): string }; readonly storage: TransferDecisionStorage };
    readonly #bindings: Env;
    constructor(ctx: { readonly id: { toString(): string }; readonly storage: TransferDecisionStorage }, env: Env) {
      super(ctx, env);
      this.#context = ctx;
      this.#bindings = env;
    }
    fetch(): Response { return new Response(null, { status: 404 }); }

    async decide(approvalRef: string) {
      try {
        const authority = compose(this.#bindings);
        const { sourceId, database, transfers } = authority;
        const objectId = this.#context.id.toString();
        const store = createCloudflareD1OpenTofuControlStore(database, { schemaMode: "predeployed" });
        return await runWorkspaceTransfer({
          sourceId, store, decisions: this.#context.storage,
          async readCurrentApproval(ref) {
            const approved = structuredClone(await authority.readCurrentApproval(ref));
            if (!approved || approved.sourceId !== sourceId || approved.approvalRef !== ref) return undefined;
            const name = await workspaceTransferObjectName(sourceId, approved.workspaceId);
            return transfers.idFromName(name).toString() === objectId ? approved : undefined;
          },
          readDestinationEvidence: input => authority.readDestinationEvidence(input),
        }, approvalRef);
      } catch { throw new Error("workspace_transfer_refused"); }
    }
  };
}
