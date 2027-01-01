// runner/lib/saved_plan_configuration.ts
//
// OpenTofu applies the configuration stored inside a saved Plan, not the files
// in the working directory. The Plan must therefore hold the configuration that
// this Run has just verified there, whichever Runner version created it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { savedPlanMembers } from "./saved_plan_state_metadata.ts";
import { isRecord } from "./util.ts";

const INDEX = "tfconfig/modules.json";

/**
 * Call after `tofu init` wrote or kept the module index of the verified root. A
 * Plan that is no readable archive, such as an encrypted one, is refused.
 */
export async function assertSavedPlanConfiguration(planPath: string, moduleDir: string): Promise<void> {
  const members = await savedPlanMembers(await readFile(planPath), (name) => name.startsWith("tfconfig/"));
  const index = members.get(INDEX);
  const planned = index && moduleDirectories(JSON.parse(Buffer.from(index).toString("utf8")));
  const installed = await installedModuleDirectories(moduleDir);
  if (!planned?.size || [...planned].some(([key, dir]) => installed.get(key) !== dir)) refuse();
  for (const [name, bytes] of members) {
    if (name === INDEX) continue;
    const [, key, file] = /^tfconfig\/m-([^/]*)\/([^/]+)$/u.exec(name) ?? [];
    const directory = key === undefined ? undefined : planned.get(key);
    if (directory === undefined || file === undefined) refuse();
    const current = await readFile(join(moduleDir, directory, file)).catch(() => undefined);
    if (!current?.equals(bytes)) refuse();
  }
}

async function installedModuleDirectories(moduleDir: string): Promise<ReadonlyMap<string, string>> {
  try {
    const index: unknown = JSON.parse(
      await readFile(join(moduleDir, ".terraform", "modules", "modules.json"), "utf8"),
    );
    return moduleDirectories(isRecord(index) ? index.Modules : undefined);
  } catch (error) {
    // OpenTofu writes no index for a root without module calls.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map([["", "."]]);
    throw error;
  }
}

function moduleDirectories(entries: unknown): ReadonlyMap<string, string> {
  const directories = new Map<string, string>();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isRecord(entry) || typeof entry.Key !== "string" || typeof entry.Dir !== "string" ||
      directories.has(entry.Key)) refuse();
    directories.set(entry.Key, entry.Dir);
  }
  return directories;
}

function refuse(): never {
  throw new Error("Saved Plan holds another OpenTofu configuration; create a new Plan");
}
