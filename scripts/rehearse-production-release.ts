/**
 * Rehearses the production Auth and Web releases on disposable Cloudflare
 * resources. See docs/operations/production-release-rehearsal.md.
 *
 * It calls the same functions as `bun run deploy`, which has no option that
 * leads here. Not a deploy surface: it cannot name a production resource.
 */
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { runControlD1SchemaProductionV79V85Cli } from "../deploy/platform/control_d1_schema_cli.ts";
import { authProductionRuntime, runAuthProductionRelease } from "./auth-production-release.ts";
import { parseRehearsalNames, rehearsalCommand, rehearsalProvider, type RehearsalNames, verifyRehearsalDatabases } from "./lib/production-rehearsal.ts";
import { prepareRehearsal } from "./lib/production-rehearsal-setup.ts";
import { type ProductionProvider, productionProvider } from "./lib/production-worker-provider.ts";
import { packageProductionPlatform, type PlatformReleaseCommand, requiredCommand } from "./platform-worker-release.ts";
import { runWebProductionRelease, webProductionRuntime } from "./web-production-release.ts";

const USAGE = `usage: bun scripts/rehearse-production-release.ts --names <absolute-path> [--allow-unmerged-source] <command>
  prepare <auth-config> <web-config> <new-directory>   offline; writes the files that create the disposable resources
  auth <apply|open|close|rollback> ...                 as bun run deploy -- takosumi-auth
  schema <plan|preflight|apply|release|verify> ...     as bun run deploy -- takosumi-control-d1-schema-production-v79-v85
  web <apply|open|close|rollback|discard-upload> ...   as bun run deploy -- takosumi-platform
--allow-unmerged-source replaces only the check that the clean commit is on origin/main
`;

const fail = (code: string): never => {
  throw new Error(`rehearsal_${code}`);
};

export interface RehearsalDependencies {
  readonly provider: () => ProductionProvider;
  readonly command: PlatformReleaseCommand;
  readonly root?: string;
  readonly schema?: typeof runControlD1SchemaProductionV79V85Cli;
  readonly wait?: (milliseconds: number) => Promise<void>;
  readonly source?: () => Promise<{ readonly commit: string; readonly clean: boolean; readonly merged: boolean }>;
}

const live: RehearsalDependencies = { provider: () => productionProvider(process.env, fail), command: requiredCommand };

export async function runProductionRehearsal(argv: readonly string[], dependencies: RehearsalDependencies = live): Promise<number> {
  const allowUnmerged = argv.includes("--allow-unmerged-source");
  const [flag, path, command, ...rest] = argv.filter((value) => value !== "--allow-unmerged-source");
  let names: RehearsalNames;
  try {
    if (flag !== "--names" || !path || !command || !["prepare", "schema", "auth", "web"].includes(command)) {
      process.stderr.write(USAGE);
      return 1;
    }
    if (!isAbsolute(path)) return fail("names_path_must_be_absolute");
    names = parseRehearsalNames(readFileSync(path, "utf8"));
    if (command === "prepare") {
      const [auth, web, directory, ...extra] = rest;
      if (!auth || !web || !directory || extra.length) return fail("arguments_invalid");
      const written = await prepareRehearsal(names, readFileSync(auth, "utf8"), readFileSync(web, "utf8"), directory);
      process.stdout.write(`${JSON.stringify({ directory, written }, null, 2)}\n`);
      return 0;
    }
    if (command === "schema") {
      const [step, ...args] = rest;
      if (!["plan", "preflight", "apply", "release", "verify"].includes(step ?? "") || args.some((value) => value.startsWith("--environment"))) return fail("arguments_invalid");
      await verifyRehearsalDatabases(dependencies.provider(), names);
      const lane = "TAKOSUMI_CONTROL_D1_PRODUCTION";
      return await (dependencies.schema ?? runControlD1SchemaProductionV79V85Cli)(
        [step!, "--environment", "production", ...args, ...(step === "apply" && !args.includes("--retain-maintenance-fence") ? ["--retain-maintenance-fence"] : [])],
        { ...process.env, [`${lane}_DATABASE_ID`]: names.controlDatabaseId,
          [`${lane}_CLOUDFLARE_ACCOUNT_ID`]: process.env.CLOUDFLARE_ACCOUNT_ID, [`${lane}_CLOUDFLARE_API_TOKEN`]: process.env.CLOUDFLARE_API_TOKEN });
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "rehearsal_failed"}\n`);
    return 1;
  }
  process.stderr.write(`rehearsal on ${names.prefix}-* and ${names.authHostname}, ${names.webHostname}; output below uses the production names\n`);
  const adapt = <T extends { wait: (milliseconds: number) => Promise<void>; source: () => Promise<{ readonly commit: string; readonly clean: boolean; readonly merged: boolean }> }>(runtime: T): T => {
    const source = dependencies.source ?? runtime.source;
    return { ...runtime, wait: dependencies.wait ?? runtime.wait,
      source: async () => {
        const value = await source();
        if (!value.merged && allowUnmerged) process.stderr.write(`rehearsal uses unmerged commit ${value.commit}\n`);
        return { ...value, merged: value.merged || allowUnmerged };
      } };
  };
  const provider = () => rehearsalProvider(dependencies.provider(), names);
  if (command === "auth") return await runAuthProductionRelease(rest, () => adapt(authProductionRuntime(provider())));
  return await runWebProductionRelease(rest, (configPath) => {
    const mapped = provider();
    return adapt({ ...webProductionRuntime(mapped, configPath),
      package: (source) => packageProductionPlatform(source, configPath ?? fail("arguments_invalid"), rehearsalCommand(dependencies.command, mapped, names), dependencies.root) });
  });
}

if (import.meta.main) process.exitCode = await runProductionRehearsal(process.argv.slice(2));
