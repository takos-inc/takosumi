import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

interface Template<T> {
  readonly directory: string;
  readonly value: T;
}

export interface D1FixtureCopy<T> extends Template<T> {
  readonly close: () => Promise<void>;
}

export async function rethrowAfterCleanup(error: unknown, close: () => Promise<void>): Promise<never> {
  try {
    await close();
  } catch (cleanup) {
    throw new AggregateError([error, cleanup], "D1 fixture operation and cleanup both failed", { cause: error });
  }
  throw error;
}

// Always dispose the runtime before a schema can be copied or removed.
export async function withD1Cleanup<T>(run: () => Promise<T>, close: () => Promise<void>): Promise<T> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    return rethrowAfterCleanup(error, close);
  }
  await close();
  return result;
}

/** Create an isolated directory for a small native D1 fixture. */
export function createD1TestDirectory(label: string): Promise<string> {
  const scratch = process.env.TAKOSUMI_TEST_D1_TMPDIR ?? tmpdir();
  if (!isAbsolute(scratch)) throw new Error("D1 test scratch must be an absolute path");
  return mkdtemp(join(scratch, `takosumi-${label}-`));
}

/** Remove private files after workerd closes, preserving both failures if necessary. */
export function disposeD1TestDirectory(
  directory: string | undefined,
  worker: { dispose(): Promise<void> } | undefined,
): Promise<void> {
  return withD1Cleanup(
    async () => { await worker?.dispose(); },
    async () => { if (directory) await rm(directory, { recursive: true, force: true }); },
  );
}

/**
 * Build an empty schema with the suite's real workerd implementation.
 * The initializer must dispose Miniflare before returning. Copy only its
 * closed D1 files; never share a live binding or any per-case writes.
 */
export function closedD1Template<T>(
  label: string,
  initialize: (directory: string) => Promise<T>,
) {
  let seed: Template<T> | undefined;
  let closing: Promise<void> | undefined;
  const copies = new Set<Promise<D1FixtureCopy<T>>>();
  // Keep small, disposable workerd databases separate from the private
  // filesystem used by process recovery fixtures, CLI state and builds.
  const create = (suffix: string) => createD1TestDirectory(`${label}-${suffix}`);
  const remove = (directory: string) => rm(directory, { recursive: true, force: true });

  async function build(): Promise<Template<T>> {
    const directory = await create("schema");
    try {
      return { directory, value: await initialize(directory) };
    } catch (error) {
      return rethrowAfterCleanup(error, () => remove(directory));
    }
  }

  async function prepared(): Promise<Template<T>> {
    // A case can time out and lose its workerd while setup is still pending.
    // Share only a completed seed. Concurrent cold callers own their own
    // runtimes, and a late successful opener discards its redundant seed.
    if (seed) return seed;
    const built = await build();
    if (!seed) seed = built;
    else await remove(built.directory);
    return seed;
  }

  async function copy(): Promise<D1FixtureCopy<T>> {
    const original = await prepared();
    const directory = await create("case");
    try {
      await cp(join(original.directory, "d1"), join(directory, "d1"), {
        recursive: true, force: false, errorOnExist: true,
      });
      let releasing: Promise<void> | undefined;
      return { directory, value: original.value, close: () => releasing ??= remove(directory) };
    } catch (error) {
      return rethrowAfterCleanup(error, () => remove(directory));
    }
  }

  return {
    open(): Promise<D1FixtureCopy<T>> {
      if (closing) return Promise.reject(new Error("D1 template closed"));
      const opening = copy();
      copies.add(opening);
      return opening.finally(() => { copies.delete(opening); });
    },
    close(): Promise<void> {
      // The callers still observe each failed open. The template owns only
      // the source and must not delete a copy in use by a late test.
      closing ??= (async () => {
        await Promise.allSettled(copies);
        if (seed) await remove(seed.directory);
      })();
      return closing;
    },
  };
}
