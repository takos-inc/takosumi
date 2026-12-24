import { join } from "node:path";
import { Miniflare, type MiniflareOptions } from "miniflare";
import {
  createD1TestDirectory,
  disposeD1TestDirectory,
  rethrowAfterCleanup,
} from "./closed_d1_template.ts";

// Even a Worker without storage bindings opens a local Cache API database.
// Keep each opted-in fixture's small stores private, including cache state
// used beside a caller-owned, persistent D1 directory. Never relocate code.
export async function isolatedWorkerRuntime(
  options: MiniflareOptions,
  storage: "cache" | "database" | "database-and-bucket" | "durable-object" | "database-and-durable-object" = "cache",
): Promise<Miniflare> {
  // A caller-specified root owns every plugin without an explicit override.
  const callerRoot = options.defaultPersistRoot !== undefined;
  const cache = options.cachePersist === undefined;
  const paired = storage === "database-and-durable-object";
  const database = (paired || storage === "database" || storage === "database-and-bucket") && options.d1Persist === undefined;
  const durable = (paired || storage === "durable-object") && options.durableObjectsPersist === undefined;
  const bucket = storage === "database-and-bucket" && options.r2Persist === undefined;
  const directory = !callerRoot && (cache || database || bucket || durable) &&
    process.env.TAKOSUMI_TEST_D1_TMPDIR !== undefined
    ? await createD1TestDirectory("workerd")
    : undefined;
  class IsolatedWorker extends Miniflare {
    #closing?: Promise<void>;
    override dispose(): Promise<void> {
      return this.#closing ??= disposeD1TestDirectory(directory, { dispose: () => super.dispose() });
    }
  }
  try {
    if (!directory) return new IsolatedWorker(options);
    return new IsolatedWorker({
      ...options,
      ...(cache ? { cachePersist: join(directory, "cache") } : {}),
      ...(database ? { d1Persist: join(directory, "d1") } : {}),
      ...(bucket ? { r2Persist: join(directory, "r2") } : {}),
      ...(durable ? { durableObjectsPersist: join(directory, "do") } : {}),
    });
  } catch (error) {
    return rethrowAfterCleanup(error, () => disposeD1TestDirectory(directory, undefined));
  }
}
