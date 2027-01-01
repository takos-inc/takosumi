import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CommandContext, JsonRecord, TerraformTreeProviderScan } from "./types.ts";
import {
  CAPSULE_COMPATIBILITY_MAX_FILES,
  CAPSULE_COMPATIBILITY_MAX_FILE_BYTES,
  CAPSULE_COMPATIBILITY_MAX_TOTAL_BYTES,
} from "./constants.ts";
import {
  assertDirectory,
  assertPathInsideRoot,
  assertRealPathInsideSourceRoot,
  isRecord,
  pathExists,
  providerMatches,
  recordField,
  resolveModulePath,
  stringArray,
  stringField,
} from "./util.ts";
import { isOpenTofuBuiltinProviderSource } from "../../contract/provider-env-rules.ts";
import { RunnerPhaseTimer, withPhaseTimings } from "./timing.ts";
import { runOpenTofuCommand, commandFailurePayload } from "./exec.ts";
import { redactRunnerOutput } from "./redaction.ts";
import { buildPhaseEnv, assertCommandEnvHasNoProviderCredentials } from "./credentials.ts";
import { readDependencyLockIfPresent, workspaceForRun } from "./artifacts.ts";
import {
  assertProviderSetStableAfterInit,
  prepareProviderInit,
  requiredProviderSourcesFromTerraformTree,
  withProviderPluginCacheInitLock,
} from "./providers.ts";
import { enterCommandPhaseHome } from "./phase_home.ts";
import { retainSealedModules } from "./remote_modules.ts";

export async function runCompatibilityCheck(
  runId: string,
  request: unknown,
  signal?: AbortSignal,
  mirrorOnly = false,
): Promise<JsonRecord> {
  const phase = await enterCommandPhaseHome(signal);
  try {
    return await runCompatibilityCheckInPhase(runId, request, signal, phase.home.env, mirrorOnly);
  } finally {
    await phase.cleanup();
  }
}

async function runCompatibilityCheckInPhase(
  runId: string,
  request: unknown,
  signal: AbortSignal | undefined,
  phaseEnv: { readonly HOME: string; readonly XDG_CONFIG_HOME: string },
  mirrorOnly: boolean,
): Promise<JsonRecord> {
  const workspace = workspaceForRun(runId);
  await assertDirectory(workspace.sourceRoot, "source root");
  const modulePath = compatibilityModulePath(request);
  const moduleRoot = resolveModulePath(workspace.sourceRoot, modulePath);
  await assertDirectory(moduleRoot, "compatibility module root");
  await assertRealPathInsideSourceRoot(moduleRoot, workspace.sourceRoot, "compatibility module root");
  await retainSealedModules(moduleRoot);
  const context: CommandContext = {
    env: { ...buildPhaseEnv(), ...phaseEnv },
    ...(signal ? { signal } : {}),
  };
  assertCommandEnvHasNoProviderCredentials(context.env, ["HOME", "XDG_CONFIG_HOME"]);
  const preInitProviderScan =
    await requiredProviderSourcesFromTerraformTree(moduleRoot);
  if (!preInitProviderScan.complete) {
    const diagnostic = preInitProviderScan.diagnostics.find(
      (entry) => entry.fatal,
    );
    throw new Error(
      diagnostic?.message ??
        "compatibility provider scan did not complete before credential-free init",
    );
  }
  const rawAllowedProviders = recordField(request, "allowedProviders");
  if (rawAllowedProviders !== undefined) {
    const allowedProviders = stringArray(rawAllowedProviders);
    for (const provider of preInitProviderScan.providers) {
      if (isOpenTofuBuiltinProviderSource(provider)) continue;
      if (
        !allowedProviders.some(
          (allowed) => allowed === "*" || providerMatches(provider, allowed),
        )
      ) {
        throw new Error(
          `provider ${provider} is not allowed before OpenTofu compatibility init`,
        );
      }
    }
  }
  const timer = new RunnerPhaseTimer();
  const providerInit = await prepareProviderInit(
    workspace,
    context,
    mirrorOnly ? preInitProviderScan.providers : [],
    mirrorOnly ? { requireMirror: true } : undefined,
  );
  const commandContext = providerInit?.commandContext ?? context;
  const tfDataDir = commandContext.env.TF_DATA_DIR?.trim() || ".terraform";
  const [priorStatePresent, terraformDataDirPresent] = await Promise.all([
    pathExists(join(moduleRoot, "terraform.tfstate")),
    pathExists(resolve(moduleRoot, tfDataDir)),
  ]);
  const sourceLock = await readDependencyLockIfPresent(moduleRoot);
  const init = await timer.measure("tofu_init", () =>
    withProviderPluginCacheInitLock(providerInit, () =>
      runOpenTofuCommand([
        "tofu", "init", "-input=false", "-no-color",
        ...(preInitProviderScan.remoteModulesLocked ? ["-get=false"] : []),
        ...(sourceLock ? ["-lockfile=readonly"] : []),
      ], {
        cwd: moduleRoot,
        context: commandContext,
      }),
      preInitProviderScan,
      priorStatePresent,
      terraformDataDirPresent,
    ),
  );
  if (init.exitCode !== 0) {
    return withPhaseTimings(
      commandFailurePayload(
        runId,
        "compatibility_check",
        init,
        commandContext,
        "init",
      ),
      timer,
    );
  }
  const postInitProviderScan =
    await requiredProviderSourcesFromTerraformTree(moduleRoot);
  const lock = await readDependencyLockIfPresent(moduleRoot);
  if (sourceLock && sourceLock.digest !== lock?.digest) {
    throw new Error("OpenTofu changed the selected module's dependency lock during readonly init");
  }
  assertProviderSetStableAfterInit(
    preInitProviderScan,
    postInitProviderScan,
    lock?.text,
  );
  const files = await readCapsuleCompatibilityFiles(
    workspace.sourceRoot,
    postInitProviderScan,
    lock?.text,
  );
  return withPhaseTimings(
    {
      runId,
      action: "compatibility_check",
      status: "succeeded",
      exitCode: 0,
      files,
      ...(lock ? { providerLockDigest: lock.digest } : {}),
      stdout: redactRunnerOutput(init.stdout, commandContext.redactionValues),
      stderr: redactRunnerOutput(init.stderr, commandContext.redactionValues),
    },
    timer,
  );
}

export function compatibilityModulePath(request: unknown): string | undefined {
  const source = recordField(request, "source");
  return isRecord(source) ? stringField(source, "modulePath") : undefined;
}

async function readCapsuleCompatibilityFiles(
  repositoryRoot: string,
  scan: TerraformTreeProviderScan,
  dependencyLockText: string | undefined,
): Promise<readonly { readonly path: string; readonly text: string }[]> {
  const repository = await realpath(repositoryRoot);
  if (!scan.complete) {
    throw new Error("compatibility OpenTofu configuration scan did not complete");
  }
  const out: { path: string; text: string }[] = [...scan.files];
  let totalBytes = out.reduce(
    (total, file) => total + new TextEncoder().encode(file.text).byteLength,
    0,
  );
  if (dependencyLockText !== undefined) {
    const lockBytes = new TextEncoder().encode(dependencyLockText).byteLength;
    if (lockBytes > CAPSULE_COMPATIBILITY_MAX_FILE_BYTES) {
      throw new Error(
        `compatibility source file .terraform.lock.hcl exceeds ${CAPSULE_COMPATIBILITY_MAX_FILE_BYTES} bytes`,
      );
    }
    if (out.length >= CAPSULE_COMPATIBILITY_MAX_FILES) {
      throw new Error(
        `compatibility source files exceed ${CAPSULE_COMPATIBILITY_MAX_FILES} files`,
      );
    }
    totalBytes += lockBytes;
    if (totalBytes > CAPSULE_COMPATIBILITY_MAX_TOTAL_BYTES) {
      throw new Error(
        `compatibility source files exceed ${CAPSULE_COMPATIBILITY_MAX_TOTAL_BYTES} bytes`,
      );
    }
    out.unshift({ path: ".terraform.lock.hcl", text: dependencyLockText });
  }

  // Store listings are discovery pointers only. The repository-owned install
  // presentation contract lives at this well-known path and must be read from
  // the same immutable SourceSnapshot as the OpenTofu module. Keep it separate
  // from executable authority: compatibility analysis ignores non-.tf files,
  // while the control plane may consume this bounded JSON document only for
  // display text and icons.
  const metadataRelativePath = ".well-known/tcs.json";
  const metadataPath = resolve(repository, metadataRelativePath);
  try {
    const resolvedMetadataPath = await realpath(metadataPath);
    assertPathInsideRoot(
      repository,
      resolvedMetadataPath,
      "repository install metadata",
    );
    const info = await stat(resolvedMetadataPath);
    if (!info.isFile()) return out;
    if (info.size > CAPSULE_COMPATIBILITY_MAX_FILE_BYTES) {
      throw new Error(
        `repository install metadata ${metadataRelativePath} exceeds ${CAPSULE_COMPATIBILITY_MAX_FILE_BYTES} bytes`,
      );
    }
    if (out.length >= CAPSULE_COMPATIBILITY_MAX_FILES) {
      throw new Error(
        `compatibility source files exceed ${CAPSULE_COMPATIBILITY_MAX_FILES} files`,
      );
    }
    totalBytes += info.size;
    if (totalBytes > CAPSULE_COMPATIBILITY_MAX_TOTAL_BYTES) {
      throw new Error(
        `compatibility source files exceed ${CAPSULE_COMPATIBILITY_MAX_TOTAL_BYTES} bytes`,
      );
    }
    out.push({
      path: metadataRelativePath,
      text: await readFile(resolvedMetadataPath, "utf8"),
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code !== "ENOENT") throw error;
  }
  return out;
}
