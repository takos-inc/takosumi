import {
  normalizeCompatibilityReportModulePath,
  type CapsuleRootModuleVariableDeclaration,
} from "takosumi-contract/capsules";

import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";

/**
 * Canonical digest of the runner-discovered generic OpenTofu variable
 * declaration contract. Values, UI presentation, and policy are deliberately
 * excluded: the marker proves names, basic types, default presence, and
 * explicitly observed sensitive/ephemeral declarations. Omitted metadata
 * retains the historical digest but grants no proof that a variable is safe.
 */
export async function genericOpenTofuVariableContractDigest(input: {
  readonly declarations: readonly CapsuleRootModuleVariableDeclaration[];
  readonly modulePath: string;
}): Promise<string> {
  return await stableJsonDigest({
    contract: "takosumi.generic-opentofu-variable-contract/v1",
    modulePath: normalizeCompatibilityReportModulePath(input.modulePath),
    declarations: input.declarations
      .map((declaration) => ({
        name: declaration.name,
        type: declaration.type,
        hasDefault: declaration.hasDefault,
        ...(declaration.sensitive !== undefined ? { sensitive: declaration.sensitive } : {}),
        ...(declaration.ephemeral !== undefined ? { ephemeral: declaration.ephemeral } : {}),
      }))
      .sort(compareVariableDeclarations),
  });
}

export function genericOpenTofuVariableDeclarationsAreCanonical(
  declarations: readonly CapsuleRootModuleVariableDeclaration[],
): boolean {
  const names = new Set<string>();
  return declarations.every((declaration) => {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(declaration.name) ||
      names.has(declaration.name) ||
      (declaration.type !== "string" &&
        declaration.type !== "number" &&
        declaration.type !== "boolean" &&
        declaration.type !== "json" &&
        declaration.type !== "unknown") ||
      typeof declaration.hasDefault !== "boolean" ||
      (declaration.sensitive !== undefined && declaration.sensitive !== null && typeof declaration.sensitive !== "boolean") ||
      (declaration.ephemeral !== undefined && declaration.ephemeral !== null && typeof declaration.ephemeral !== "boolean")
    ) {
      return false;
    }
    names.add(declaration.name);
    return true;
  });
}

function compareVariableDeclarations(
  left: Pick<CapsuleRootModuleVariableDeclaration, "name">,
  right: Pick<CapsuleRootModuleVariableDeclaration, "name">,
): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}
