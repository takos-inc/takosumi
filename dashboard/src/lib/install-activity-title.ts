import { repositoryExampleTitle, type GitInstallPlan } from "takosumi-contract";
import { locale } from "../i18n/index.ts";
import { readableAppTitle } from "./workspace-labels.ts";

function repositoryLabel(value: string): string {
  let path = value.trim();
  try {
    path = new URL(path).pathname;
  } catch {
    const colon = path.indexOf(":");
    if (colon >= 0) path = path.slice(colon + 1);
  }
  const part = path.split(/[\\/]/u).filter(Boolean).at(-1) ?? "";
  const safe = part.replace(/\.git$/iu, "").replace(/[^\p{L}\p{N}._ -]/gu, "").trim();
  return safe.slice(0, 80) || "App";
}

/** The same human name for a submitted install and a recovered draft.
 * Repository paths and generated deployment names are not display names. */
export function installActivityTitle(plan: GitInstallPlan): string {
  const name = readableAppTitle(plan.capsule.name, plan.id);
  if (name && !/^(?:app[-_])?[a-f0-9]{8}-[a-f0-9-]{20,}$/iu.test(name)) return name;
  const repository = repositoryLabel(plan.source.url);
  return repositoryExampleTitle(repository, plan.source.path,
    plan.installModulePath ?? plan.options.modulePath)?.[locale()] ?? repository;
}
