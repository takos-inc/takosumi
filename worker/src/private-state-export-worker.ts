import { WorkerEntrypoint } from "cloudflare:workers";
import type { createPrivateR2StateExportOperator } from "./private-state-export.ts";

/** Named private Service Binding only. The owner supplies authenticated,
 * revocation-aware approval lookup and storage bindings in the same realm. */
export function composePrivateStateExportWorker<Env>(
  compose: (env: Env) => ReturnType<typeof createPrivateR2StateExportOperator>,
) {
  return class PrivateStateExportWorker extends WorkerEntrypoint<Env> {
    fetch(): Response { return new Response(null, { status: 404 }); }
    async exportState(request: unknown): Promise<Uint8Array> {
      try { return await compose(this.env).exportState(request); }
      catch { throw new Error("private_state_export_refused"); }
    }
  };
}
