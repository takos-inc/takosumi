import { join } from "node:path";
import { Miniflare, type MiniflareOptions } from "miniflare";
import {
  createD1TestDirectory,
  disposeD1TestDirectory,
  rethrowAfterCleanup,
} from "../closed_d1_template.ts";

// Keep the real workerd bindings. Only the small per-case database may use
// the optional fixture directory. Never move bundles, source or build output.
export async function isolatedD1Runtime(options: MiniflareOptions): Promise<Miniflare> {
  const directory = options.d1Persist === undefined && process.env.TAKOSUMI_TEST_D1_TMPDIR !== undefined
    ? await createD1TestDirectory("deploy-control")
    : undefined;
  class PrivateD1 extends Miniflare {
    #closing?: Promise<void>;
    override dispose(): Promise<void> {
      return this.#closing ??= disposeD1TestDirectory(directory, { dispose: () => super.dispose() });
    }
  }
  try {
    return new PrivateD1(directory ? { ...options, d1Persist: join(directory, "d1") } : options);
  } catch (error) {
    return rethrowAfterCleanup(error, () => disposeD1TestDirectory(directory, undefined));
  }
}
