import type { ContainerHostContext } from "./durable/OpenTofuRunnerObject.ts";

type Storage = ContainerHostContext["storage"];
type Transaction = Parameters<Parameters<Storage["transaction"]>[0]>[0];

function refused(): never {
  throw new Error("Connection Runner receipt storage unavailable");
}

// The RunOwner schedules dispatch and recovery. A connection relay is only
// allowed to record mutations here, never to schedule Restore or run a list.
function receiptKeys(storage: Transaction): Transaction {
  const key = (name: string) => {
    if (!name.startsWith("runner-mutation-") && !name.startsWith("runner-release-")) refused();
    return "connection-receipt/" + name;
  };
  return {
    get: <T>(name: string) => storage.get<T>(key(name)),
    put: (name, value) => storage.put(key(name), value),
    delete: name => storage.delete(key(name)),
    getAlarm: refused,
    setAlarm: refused,
  };
}

/** The actual Durable Object, never the shared API environment, owns the
 * receipt. Reopening the same Run after eviction uses the same durable keys. */
export async function runOwnerReceiptContext(
  storage: Storage, workspaceId: string, runId: string,
): Promise<ContainerHostContext> {
  const owner = await storage.get<{ kind: string; workspaceId: string; runId: string; status: string }>("run");
  if (!workspaceId || !runId || owner?.kind !== "takosumi.opentofu-run-owner@v1" ||
      owner.runId !== runId || owner.workspaceId !== workspaceId || owner.status !== "running" ||
      typeof storage.sync !== "function" || typeof storage.transaction !== "function") refused();
  return {
    storage: {
      ...receiptKeys(storage),
      sync: () => storage.sync(),
      transaction: callback => storage.transaction(tx => callback(receiptKeys(tx))),
      list: refused,
    },
  };
}
