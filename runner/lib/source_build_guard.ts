// runner/lib/source_build_guard.ts
//
// A repository build runs as the Runner user, one directory below the Run's
// private files. It may only produce application artifacts: it must not see the
// uploaded State or Plan, leave files for a later phase, or change the OpenTofu
// configuration that compatibility and policy checks already accepted.
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { readDependencyLockIfPresent } from "./artifacts.ts";
import { requiredProviderSourcesFromTerraformTree } from "./providers.ts";
import { retainSealedModules } from "./remote_modules.ts";
import { runSourceBuild } from "./source_build.ts";
import type { RunWorkspace, SourceBuildConfig } from "./types.ts";
import { assertRealPathInsideSourceRoot } from "./util.ts";

export async function runGuardedSourceBuild(
  sourceBuild: SourceBuildConfig | undefined,
  workspace: RunWorkspace,
  /** The selected module; absent when the phase runs no OpenTofu. */
  moduleDir: string | undefined,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<string | undefined> {
  if (!sourceBuild) return undefined;
  const reviewed = moduleDir && await configuration(moduleDir, workspace.sourceRoot);
  const held = await holdPrivateFiles(workspace);
  // A failed or undrained build ends the Run, so nothing is written back.
  const log = await runSourceBuild(sourceBuild, workspace.sourceRoot, options);
  await held.restore();
  // Configuration that can no longer be read or verified is changed, too.
  if (moduleDir &&
    await configuration(moduleDir, workspace.sourceRoot).catch(() => undefined) !== reviewed) {
    throw new Error("sourceBuild must not change the OpenTofu configuration");
  }
  return log;
}

/** Every reachable configuration file, the provider lock and the sealed modules, by content. */
async function configuration(moduleDir: string, sourceRoot: string): Promise<string> {
  await assertRealPathInsideSourceRoot(moduleDir, sourceRoot, "source module directory");
  await retainSealedModules(moduleDir);
  const { files, complete, moduleLockDigest } = await requiredProviderSourcesFromTerraformTree(moduleDir);
  const lock = await readDependencyLockIfPresent(moduleDir);
  return JSON.stringify([files, complete, lock?.digest, moduleLockDigest]);
}

/** Keep the Run's own files in memory while repository commands can run. */
async function holdPrivateFiles(workspace: RunWorkspace): Promise<{ restore(): Promise<void> }> {
  const others = async () =>
    (await readdir(workspace.root, { withFileTypes: true }))
      .filter((entry) => entry.name !== basename(workspace.sourceRoot));
  const files = new Map<string, Uint8Array>();
  const directories: string[] = [];
  const entries = await others();
  for (const entry of entries) {
    const path = join(workspace.root, entry.name);
    if (entry.isDirectory()) directories.push(path);
    else if (entry.isFile()) files.set(path, await readPrivateFile(path));
    else throw new Error("Run workspace contains an unexpected file");
  }
  const clear = async () => {
    for (const entry of await others()) {
      await rm(join(workspace.root, entry.name), { recursive: true, force: true });
    }
  };
  await clear();
  return {
    async restore() {
      const source = await lstat(workspace.sourceRoot);
      if (!source.isDirectory()) throw new Error("sourceBuild replaced its source root");
      await clear();
      // Later phases fill these directories themselves.
      for (const path of directories) await mkdir(path, { mode: 0o700 });
      for (const [path, bytes] of files) {
        const file = await open(
          path,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
          0o600,
        );
        try {
          await file.writeFile(bytes);
        } finally {
          await file.close();
        }
      }
    },
  };
}

async function readPrivateFile(path: string): Promise<Uint8Array> {
  const file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await file.readFile();
  } finally {
    await file.close();
  }
}
