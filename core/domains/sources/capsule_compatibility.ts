import type {
  CapsuleCompatibilityLevel,
  CapsuleDataSourceSummary,
  CapsuleGateFinding,
  CapsuleProviderPackage,
  CapsuleProvisionerSummary,
  CapsuleResourceSummary,
  CapsuleRootProviderRequirement,
  CapsuleRootModuleOutputDeclaration,
  CapsuleRootModuleVariableDeclaration,
} from "takosumi-contract/capsules";
import type { PolicyConfig } from "takosumi-contract/install-configs";
import {
  canonicalProviderSource,
  isOpenTofuBuiltinProviderSource,
} from "takosumi-contract/provider-env-rules";
import { TAKOSUMI_REPOSITORY_MANIFEST_PATH } from "takosumi-contract/repository-manifest";
import type { SourceSnapshot } from "takosumi-contract/sources";
import {
  compileOpenTofuConfigurationGraph,
  openTofuConfigurationFileKind,
  incompatibleProviderLocks,
  parseOpenTofuProviderLockObservation,
  type ProviderVersionConstraint,
  type OpenTofuConfigurationDiagnostic,
} from "takosumi-opentofu-configuration";

export interface CapsuleSourceFile {
  readonly path: string;
  readonly text: string;
}

export interface CapsuleCompatibilityAnalysisInput {
  readonly sourceId: string;
  readonly sourceSnapshot: SourceSnapshot;
  readonly files: readonly CapsuleSourceFile[];
  readonly policy?: PolicyConfig;
  readonly modulePath?: string;
  readonly forbidLocalExec?: boolean;
  readonly forbidLocalExecProvisioner?: boolean;
  readonly forbidExternalDataSource?: boolean;
}

export interface CapsuleCompatibilityAnalysis {
  readonly level: CapsuleCompatibilityLevel;
  readonly findings: readonly CapsuleGateFinding[];
  readonly providerPackages: readonly CapsuleProviderPackage[];
  readonly rootProviderRequirements: readonly CapsuleRootProviderRequirement[];
  readonly resources: readonly CapsuleResourceSummary[];
  readonly dataSources: readonly CapsuleDataSourceSummary[];
  readonly provisioners: readonly CapsuleProvisionerSummary[];
  readonly rootModuleVariables: readonly string[];
  readonly rootModuleVariableDeclarations: readonly CapsuleRootModuleVariableDeclaration[];
  readonly rootModuleOutputs: readonly CapsuleRootModuleOutputDeclaration[];
}

export interface CapsuleCompatibilityAnalyzer {
  analyze(
    input: CapsuleCompatibilityAnalysisInput,
  ): Promise<CapsuleCompatibilityAnalysis>;
}

/**
 * `undefined` means that the operator did not configure a type allowlist.
 * This is intentionally different from an empty set, which denies every type.
 * Core must not smuggle a vendor catalog into the meaning of "unset".
 */
type ExplicitAllowlist = ReadonlySet<string> | undefined;

const CREDENTIAL_PROVIDER_ATTRIBUTES = new Set([
  "access_key",
  "secret_key",
  "token",
  "api_key",
  "api_token",
  "client_secret",
  "password",
]);

const MAX_HCL_BLOCK_NESTING_DEPTH = 256;

class HclBlockScanBudgetExceeded extends Error {
  readonly code = "hcl_block_scan_budget_exceeded";
  constructor() {
    super(`HCL block nesting exceeds the fixed ${MAX_HCL_BLOCK_NESTING_DEPTH}-level compatibility budget.`);
  }
}

export class StaticHclCapsuleCompatibilityAnalyzer implements CapsuleCompatibilityAnalyzer {
  async analyze(
    input: CapsuleCompatibilityAnalysisInput,
  ): Promise<CapsuleCompatibilityAnalysis> {
    return analyzeOpenTofuCapsuleFiles(input);
  }
}

export function analyzeOpenTofuCapsuleFiles(
  input: CapsuleCompatibilityAnalysisInput,
): CapsuleCompatibilityAnalysis {
  const findings: CapsuleGateFinding[] = [];
  if (input.files.length === 0) {
    return {
      level: "needs_patch",
      findings: [
        {
          severity: "warning",
          compatibilityImpact: "needs_patch",
          code: "capsule_source_files_unavailable",
          message:
            "Capsule source files are unavailable to the compatibility analyzer; runner-backed archive expansion is required for full Gate findings.",
          path: input.sourceSnapshot.path,
          suggestion:
            "Run compatibility_check through the Runner Container so the SourceSnapshot archive can be inspected before provider credential mint.",
        },
      ],
      providerPackages: [],
      rootProviderRequirements: [],
      resources: [],
      dataSources: [],
      provisioners: [],
      rootModuleVariables: [],
      rootModuleVariableDeclarations: [],
      rootModuleOutputs: [],
    };
  }

  const configuration = compileOpenTofuConfigurationGraph({
    files: input.files,
  });
  collectOpenTofuConfigurationDiagnostics(configuration.diagnostics, findings);
  const hclFiles = configuration.files.filter(
    (file) => openTofuConfigurationFileKind(file.path) === "hcl",
  );
  const blockDepthBudgetFile = hclFiles.find(file => exceedsHclBlockNestingBudget(file.text));
  if (blockDepthBudgetFile) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "hcl_block_scan_budget_exceeded",
      message: new HclBlockScanBudgetExceeded().message,
      path: blockDepthBudgetFile.path,
      suggestion: "Reduce structural block/object nesting before compatibility review.",
    });
    return {
      level: "unsupported", findings,
      providerPackages: [], rootProviderRequirements: [], resources: [], dataSources: [], provisioners: [],
      rootModuleVariables: [], rootModuleVariableDeclarations: [], rootModuleOutputs: [],
    };
  }
  const rootModuleOutputs = collectRootModuleOutputDeclarations(hclFiles);
  for (const output of rootModuleOutputs) {
    if (output.sensitive === null || output.ephemeral === null) {
      findings.push({
        severity: "error",
        compatibilityImpact: "unsupported",
        code: "output_metadata_expression_unsupported",
        message:
          `Root module Output ${output.name} uses a non-literal sensitive or ` +
          "ephemeral expression that compatibility analysis cannot preserve safely.",
        suggestion:
          "Use literal true/false Output metadata so a generated root can preserve it exactly.",
      });
      continue;
    }
    if (!output.ephemeral) continue;
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "ephemeral_root_output_unsupported",
      message:
        `Root module Output ${output.name} is ephemeral and cannot be persisted ` +
        "or re-exported by a generated OpenTofu root.",
      suggestion:
        "Keep transient values inside the module or expose a separate non-ephemeral Output intended for the Capsule ledger.",
    });
  }

  const rootModuleVariableScan = scanRootModuleVariableDeclarations(configuration.files);
  for (const declaration of rootModuleVariableScan.declarations) {
    if (declaration.sensitive !== null && declaration.ephemeral !== null) continue;
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "variable_metadata_expression_unsupported",
      message: `Root module variable ${declaration.name} uses a non-literal sensitive or ephemeral expression that compatibility analysis cannot prove safely.`,
      suggestion: "Use literal true/false variable metadata before compatibility review.",
    });
  }
  for (const duplicate of rootModuleVariableScan.duplicates) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "duplicate_root_variable_declaration",
      message:
        "The selected root module declares the same variable more than once; the generic install contract cannot identify one declaration.",
      path: duplicate.path,
      context: { name: duplicate.name },
      suggestion:
        "Declare each selected-root variable exactly once; variables with the same name in child modules are independent.",
    });
  }
  for (const orphan of rootModuleVariableScan.orphanOverrides) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "orphan_root_variable_override",
      message:
        "The selected root override file changes a variable that has no base declaration; the generic install contract cannot infer a declaration.",
      path: orphan.path,
      context: { name: orphan.name },
      suggestion:
        "Declare the variable in a non-override selected-root file before overriding its metadata.",
    });
  }

  const providerAllowlist = allowedProviderSet(input.policy);
  const credentialRequiredProviders = explicitProviderSet(
    input.policy?.providerCredentials?.requiredProviders,
  );
  const resourceAllowlist = explicitAllowlist(
    input.policy?.allowedResourceTypes,
  );
  const forbidLocalExec = input.forbidLocalExecProvisioner ?? input.forbidLocalExec ?? false;
  const forbidExternalDataSource = input.forbidExternalDataSource ?? input.forbidLocalExec ?? false;
  const dataSourceAllowlist = explicitAllowlist(
    forbidExternalDataSource && input.policy?.allowedDataSourceTypes !== undefined
      ? input.policy.allowedDataSourceTypes.filter((entry) => {
          const normalized = entry.trim().toLowerCase();
          return normalized !== "external" && normalized !== "*";
        })
      : input.policy?.allowedDataSourceTypes,
  );
  // Provisioners execute arbitrary processes. Unlike provider/resource/data
  // type policy, absence is therefore a deliberate deny-by-default boundary.
  const provisionerAllowlist = new Set(
    (input.policy?.allowedProvisionerTypes ?? []).filter((entry) => {
      if (!forbidLocalExec) return true;
      const normalized = entry.trim().toLowerCase();
      return normalized !== "local-exec" && normalized !== "*";
    }),
  );
  const providerPackages = configuration.providerPackages.map((providerPackage) => ({
    ...providerPackage,
    allowed: providerAllowed(providerPackage.source, providerAllowlist),
  }));
  const rootProviderRequirements = configuration.rootProviderRequirements.map(
    (requirement) => ({
      ...requirement,
      ...(credentialRequiredProviders.has("*") ||
      providerInSet(requirement.source, credentialRequiredProviders)
        ? { credentialRequired: true }
        : {}),
    }),
  );
  const rootProviderSources = new Set(
    rootProviderRequirements.map((requirement) => requirement.source),
  );
  for (const providerPackage of providerPackages) {
    if (
      !(credentialRequiredProviders.has("*") ||
        providerInSet(providerPackage.source, credentialRequiredProviders)) ||
      rootProviderSources.has(providerPackage.source)
    ) {
      continue;
    }
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "binding_boundary_incomplete",
      message: `Provider ${providerPackage.source} needs host credentials but is declared only below the selected root provider boundary.`,
      suggestion:
        "Declare the provider in the selected root and pass its configuration explicitly to child modules before requesting host credential injection.",
      context: { provider: providerPackage.source },
    });
  }
  collectHclConfigurationFindings(hclFiles, findings);
  const resources = collectResources(hclFiles, resourceAllowlist);
  const dataSources = collectDataSources(
    hclFiles,
    dataSourceAllowlist,
    forbidExternalDataSource,
  );
  const provisioners = collectProvisioners(
    hclFiles,
    provisionerAllowlist,
    forbidLocalExec,
  );
  const hasInstallableProviderBackedBlocks =
    resources.some((resource) => resource.type !== "terraform_data") ||
    dataSources.some(
      (dataSource) => dataSource.type !== "terraform_remote_state",
    );
  const locked = collectDependencyLockFindings(
    input.files,
    configuration.versionConstraints,
    hclFiles,
    providerPackages,
    hasInstallableProviderBackedBlocks,
    findings,
  );
  collectFilesystemSensitiveExpressionFindings(hclFiles, findings);
  collectEdgeRotatableResourceFindings(hclFiles, findings);
  collectManifestOutputParityFindings(input, rootModuleOutputs, findings);
  collectVolatileFunctionFindings(hclFiles, findings);

  if (providerPackages.length === 0 && hasInstallableProviderBackedBlocks) {
    findings.push({
      severity: "warning",
      compatibilityImpact: "needs_patch",
      code: "required_providers_missing",
      message: "No required_providers block was detected.",
      suggestion:
        "Declare required_providers so Takosumi can pin provider source addresses before credential mint.",
    });
  }

  if (!hasOutputBlock(hclFiles)) {
    findings.push({
      severity: "warning",
      compatibilityImpact: "needs_patch",
      code: "outputs_missing",
      message: "No output blocks were detected.",
      suggestion:
        "Expose the public outputs required by the InstallConfig outputAllowlist.",
    });
  }

  for (const providerPackage of providerPackages) {
    if (!providerPackage.allowed) {
      findings.push({
        severity: "error",
        compatibilityImpact: "unsupported",
        code: "provider_not_allowed",
        message: `Provider ${providerPackage.source} is not allowed by policy.`,
        suggestion:
          "Use a qualified provider source such as namespace/name or registry-host/namespace/name.",
      });
    }
  }
  for (const resource of resources) {
    if (!resource.allowed) {
      findings.push({
        severity: "error",
        compatibilityImpact: "unsupported",
        code: "resource_type_not_allowed",
        message: `Resource type ${resource.type} is not allowed by policy.`,
        suggestion:
          "Use an allowed resource type or update the Workspace/InstallConfig resource policy.",
      });
    }
  }
  for (const dataSource of dataSources) {
    if (!dataSource.allowed) {
      findings.push({
        severity: dataSource.type === "external" ? "error" : "warning",
        compatibilityImpact:
          dataSource.type === "external" ? "unsupported" : "needs_patch",
        code:
          dataSource.type === "external"
            ? "external_data_source_unsupported"
            : "data_source_not_allowed",
        message: `Data source ${dataSource.type} is not allowed by policy.`,
      });
    }
  }
  for (const provisioner of provisioners) {
    if (!provisioner.allowed) {
      findings.push({
        severity: "error",
        compatibilityImpact: "unsupported",
        code: "provisioner_unsupported",
        message: `Provisioner ${provisioner.type} is not supported for one-touch Capsule execution.`,
        suggestion:
          "Remove provisioners or move imperative setup behind an audited build/deploy adapter.",
      });
    }
  }

  const level = compatibilityLevel(findings);
  return {
    level,
    findings,
    providerPackages: providerPackages.map((entry) => withLockedVersion(entry, locked)),
    rootProviderRequirements: rootProviderRequirements.map((entry) => withLockedVersion(entry, locked)),
    resources,
    dataSources,
    provisioners,
    rootModuleVariables: Array.from(new Set([
      ...collectRootModuleVariableNames(hclFiles),
      ...rootModuleVariableScan.declarations.map((declaration) => declaration.name),
    ])).sort(),
    rootModuleVariableDeclarations: rootModuleVariableScan.declarations,
    rootModuleOutputs,
  };
}

function collectOpenTofuConfigurationDiagnostics(
  diagnostics: readonly OpenTofuConfigurationDiagnostic[],
  findings: CapsuleGateFinding[],
): void {
  for (const diagnostic of diagnostics) {
    const code =
      diagnostic.code === "configuration_missing"
        ? "opentofu_configuration_missing"
        : diagnostic.code === "json_invalid"
          ? "opentofu_json_invalid"
          : diagnostic.code === "json_semantics_unsupported"
            ? "opentofu_json_semantics_unsupported"
            : diagnostic.code === "local_module_source_escapes"
              ? "local_module_source_escapes_capsule"
              : diagnostic.code === "local_module_source_missing"
                ? "local_module_source_missing"
                : diagnostic.code === "remote_module_source_unresolved"
                  ? "remote_module_source_unsupported"
                  : `opentofu_configuration_${diagnostic.code}`;
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code,
      message: diagnostic.message,
      path: diagnostic.path,
      suggestion:
        diagnostic.code === "json_semantics_unsupported"
          ? "Use equivalent HCL until compatibility classification covers all OpenTofu JSON block semantics."
          : diagnostic.code === "remote_module_source_unresolved"
            ? "Vendor the dependency in the immutable repository tree and reference it with a static ./ or ../ source."
            : "Make the selected OpenTofu module and every reachable local child statically readable before compatibility review.",
    });
  }
}

function collectHclConfigurationFindings(
  files: readonly CapsuleSourceFile[],
  findings: CapsuleGateFinding[],
): void {
  for (const file of files) {
    for (const providerBlock of matchNamedBlocks(file.text, "provider")) {
      if (containsCredentialAttribute(providerBlock.body)) {
        findings.push({
          severity: "warning",
          compatibilityImpact: "needs_patch",
          code: "provider_credentials_in_source",
          message: `Provider ${providerBlock.name} contains credential-like attributes.`,
          path: file.path,
          context: { provider: providerBlock.name },
          suggestion:
            "Remove provider credentials from HCL and deliver them at Run time through a Provider Connection and Credential Recipe.",
        });
      }
      if (providerBlock.body.trim().length > 0) {
        findings.push({
          severity: "info",
          compatibilityImpact: "none",
          code: "provider_configuration_preserved",
          message: `Provider ${providerBlock.name} configuration remains part of the repository module.`,
          path: file.path,
          context: { provider: providerBlock.name },
          suggestion:
            "Keep non-secret provider configuration in the module; deliver secret material through a Provider Connection.",
        });
      }
    }
    for (const backend of matchNamedBlocks(file.text, "backend")) {
      findings.push({
        severity: "info",
        compatibilityImpact: "none",
        code: "backend_state_isolated",
        message: `Backend ${backend.name} is not rewritten; Takosumi owns the Run state boundary outside the repository configuration.`,
        path: file.path,
      });
    }
  }
}

function collectResources(
  files: readonly CapsuleSourceFile[],
  allowedResources: ExplicitAllowlist,
): CapsuleResourceSummary[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const resource of matchNamedBlocks(file.text, "resource")) {
      counts.set(resource.name, (counts.get(resource.name) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([type, count]) => ({
      type,
      count,
      allowed: resourceTypeAllowed(type, allowedResources),
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

function collectDataSources(
  files: readonly CapsuleSourceFile[],
  allowedDataSources: ExplicitAllowlist,
  forbidLocalExec = false,
): CapsuleDataSourceSummary[] {
  const types = new Set<string>();
  for (const file of files) {
    for (const dataSource of matchNamedBlocks(file.text, "data")) {
      types.add(dataSource.name);
    }
  }
  return Array.from(types)
    .map((type) => ({
      type,
      // external executes a local program and stays deny-by-default. Ordinary
      // provider data sources use the generic OpenTofu path unless an operator
      // supplied an explicit allowlist.
      allowed:
        forbidLocalExec && type.trim().toLowerCase() === "external"
          ? false
          : allowedDataSources === undefined
            ? type !== "external"
            : allowlistContains(allowedDataSources, type),
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

function collectProvisioners(
  files: readonly CapsuleSourceFile[],
  allowedProvisioners: ReadonlySet<string>,
  forbidLocalExec = false,
): CapsuleProvisionerSummary[] {
  const types = new Set<string>();
  for (const file of files) {
    for (const provisioner of matchNamedBlocks(file.text, "provisioner")) {
      types.add(provisioner.name);
    }
  }
  return Array.from(types)
    .map((type) => ({
      type,
      allowed:
        forbidLocalExec && type.trim().toLowerCase() === "local-exec"
          ? false
          : allowedProvisioners.has(type),
    }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

function withLockedVersion<T extends { source: string; version?: string }>(
  entry: T,
  locked: ReadonlyMap<string, string> | undefined,
): T {
  const version = locked?.get(entry.source);
  return version && entry.version === undefined ? { ...entry, version } : entry;
}

function collectDependencyLockFindings(
  files: readonly CapsuleSourceFile[],
  constraints: readonly ProviderVersionConstraint[],
  hclFiles: readonly CapsuleSourceFile[],
  providerPackages: readonly CapsuleProviderPackage[],
  hasInstallableProviderBackedBlocks: boolean,
  findings: CapsuleGateFinding[],
): ReadonlyMap<string, string> | undefined {
  const locks = files.filter((file) => file.path === ".terraform.lock.hcl");
  if (locks.length > 1) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "dependency_lock_incomplete",
      message: "Expected one unambiguous provider dependency lock.",
      path: ".terraform.lock.hcl",
    });
    return;
  }
  const lock = locks[0];
  if (!lock) {
    const usesExternalProviders =
      providerPackages.some(
        (providerPackage) =>
          !isOpenTofuBuiltinProviderSource(providerPackage.source),
      ) || hasInstallableProviderBackedBlocks;
    if (hclFiles.length > 0 && usesExternalProviders) {
      findings.push({
        severity: "warning",
        compatibilityImpact: "none",
        code: "dependency_lock_missing",
        message:
          "No .terraform.lock.hcl provider dependency lockfile was detected; unpinned provider versions may drift across runs.",
        suggestion:
          "Commit .terraform.lock.hcl alongside the module (generated by tofu init / tofu providers lock) to pin provider versions and checksums.",
      });
    }
    return;
  }
  findings.push({
    severity: "info",
    compatibilityImpact: "none",
    code: "dependency_lock_detected",
    message:
      "A provider dependency lockfile is present and will be reviewed by the provider lockfile policy after credential-free init.",
    path: lock.path,
  });
  const staticallyDerived = Array.from(
    new Set(
      providerPackages.map((providerPackage) =>
        canonicalProviderSource(providerPackage.source)
      ),
    ),
  ).sort(compareCodePoints);
  const observation = parseOpenTofuProviderLockObservation(
    lock.text,
    lock.path,
  );
  if (!observation.complete) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "dependency_lock_incomplete",
      message: observation.diagnostics[0]?.message ??
        "The dependency lock could not be parsed exactly.",
      path: lock.path,
      suggestion:
        "Rerun credential-free OpenTofu init and review the newly generated dependency lock before Plan.",
    });
    return;
  }
  const observed = observation.sources;
  if (
    observed.length !== staticallyDerived.length ||
    observed.some((provider, index) => provider !== staticallyDerived[index])
  ) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "provider_observation_mismatch",
      message:
        "The credential-free init dependency lock provider set does not exactly match the statically derived selected-module provider set.",
      path: lock.path,
      suggestion:
        "Declare every provider required by the selected and reachable local module graph, then rerun compatibility review before Plan.",
    });
    return;
  }
  if (incompatibleProviderLocks(constraints, observation).length) {
    findings.push({
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "provider_lock_version_mismatch",
      message: "The selected provider release does not satisfy every reachable module's version constraints.",
      path: lock.path,
      suggestion: "Reconcile required_providers and regenerate the dependency lock before continuing.",
    });
    return;
  }
  // Only checked concrete versions can turn ranges into generated-root pins.
  const pinned = new Map<string, string>();
  for (const { source } of constraints) {
    const version = observation.versions?.[source];
    if (version) pinned.set(source, version);
  }
  return pinned;
}

const MODULE_LOCAL_FILESYSTEM_PATTERNS: readonly {
  readonly pattern: RegExp;
  readonly label: string;
}[] = [
  { pattern: /\bfile\s*\(/, label: "file()" },
  { pattern: /\bfileset\s*\(/, label: "fileset()" },
  { pattern: /\bfilesha256\s*\(/, label: "filesha256()" },
  { pattern: /\btemplatefile\s*\(/, label: "templatefile()" },
  { pattern: /\bpath\.module\b/, label: "path.module" },
];

const HOST_FILESYSTEM_PATTERNS: readonly {
  readonly pattern: RegExp;
  readonly label: string;
}[] = [
  { pattern: /\babspath\s*\(/, label: "abspath()" },
  { pattern: /\bpathexpand\s*\(/, label: "pathexpand()" },
  { pattern: /\bpath\.root\b/, label: "path.root" },
];

/**
 * OpenTofu's file-reading builtins take the path to read as their first
 * argument. A module-local `file()` is harmless, but the same call reaches
 * anywhere the runner process can read: the run root holds every other run's
 * workspace and the materialized provider credential files, so
 * `file("/etc/passwd")`, `templatefile("/proc/self/environ", {})`, and a
 * `fileset("/tmp/takosumi-runs", …)` state sweep are host reads that the
 * module-local warning alone let through as `ready`.
 */
const FILE_READ_CALL_PATH_LITERAL_PATTERN =
  /\b(file|fileexists|fileset|filebase64|filebase64sha256|filebase64sha512|filemd5|filesha1|filesha256|filesha512|templatefile)\s*\(\s*"((?:[^"\\]|\\.)*)"/g;

/**
 * A path literal escapes the module when it is rooted at the host filesystem
 * (`/`), expands to the runner's home (`~`), or walks out of the module with a
 * `..` segment — including after an interpolation such as
 * `"${path.module}/../../../etc/passwd"`.
 */
function escapesModuleFilesystem(literal: string): boolean {
  if (literal.startsWith("/") || literal.startsWith("~")) return true;
  return literal.split("/").includes("..");
}

function collectHostPathLiterals(text: string): string[] {
  const literals = new Set<string>();
  for (const match of text.matchAll(FILE_READ_CALL_PATH_LITERAL_PATTERN)) {
    const literal = match[2] ?? "";
    if (escapesModuleFilesystem(literal)) {
      literals.add(`${match[1]}("${literal}")`);
    }
  }
  return [...literals];
}

function collectFilesystemSensitiveExpressionFindings(
  files: readonly CapsuleSourceFile[],
  findings: CapsuleGateFinding[],
): void {
  for (const file of files) {
    const moduleLocalHits = MODULE_LOCAL_FILESYSTEM_PATTERNS.filter((entry) =>
      entry.pattern.test(file.text),
    );
    if (moduleLocalHits.length > 0) {
      findings.push({
        severity: "warning",
        compatibilityImpact: "none",
        code: "filesystem_sensitive_expression",
        message: `Module-local OpenTofu filesystem expressions were detected: ${moduleLocalHits
          .map((hit) => hit.label)
          .join(", ")}.`,
        path: file.path,
        suggestion:
          "Keep artifact paths explicit and confined to files shipped inside the repository module.",
      });
    }

    const hostHits = [
      ...HOST_FILESYSTEM_PATTERNS.filter((entry) =>
        entry.pattern.test(file.text),
      ).map((entry) => entry.label),
      ...collectHostPathLiterals(file.text),
    ];
    if (hostHits.length > 0) {
      findings.push({
        severity: "warning",
        compatibilityImpact: "needs_patch",
        code: "filesystem_host_path_expression",
        message: `Host-path-sensitive OpenTofu expressions were detected: ${hostHits.join(
          ", ",
        )}.`,
        path: file.path,
        suggestion:
          "Avoid host-path expansion in reusable Capsules; pass explicit files through the module source or variables.",
      });
    }
  }
}

const EDGE_ROTATABLE_IMMUTABLE_RESOURCE_TYPES = new Set([
  "edge_worker_bundle",
  "edge_worker_version",
  "edge_sqlite_migration_set",
  "edge_sqlite_migration_application",
]);

const VOLATILE_DRIFT_FUNCTION_PATTERN =
  /(?<![.:A-Za-z0-9_-])(timestamp|uuid|plantimestamp)\s*\(/g;

const HCL_IDENT_STICKY = /[A-Za-z_][A-Za-z0-9_-]*/uy;

interface HclBodySegment {
  readonly kind: "attribute" | "block";
  readonly ownerKey: string;
  readonly text: string;
  readonly rhs?: string;
  readonly body?: string;
}

interface ResourceLifecycleDirectives {
  readonly createBeforeDestroy: boolean;
  readonly ignoresAll: boolean;
  readonly ignoredAttributes: ReadonlySet<string>;
}

function collectEdgeRotatableResourceFindings(
  files: readonly CapsuleSourceFile[],
  findings: CapsuleGateFinding[],
): void {
  for (const file of files) {
    for (const resource of matchNamedBlockRanges(file.text, "resource")) {
      if (!EDGE_ROTATABLE_IMMUTABLE_RESOURCE_TYPES.has(resource.name)) {
        continue;
      }
      const segments = parseHclBodySegments(resource.body);
      const lifecycle = extractResourceLifecycleDirectives(segments);
      const resourceContext: Record<string, string> = {
        resourceType: resource.name,
        ...(resource.secondLabel ? { resourceName: resource.secondLabel } : {}),
      };
      const resourceDisplay = resource.secondLabel
        ? `${resource.name}.${resource.secondLabel}`
        : resource.name;
      if (!lifecycle.createBeforeDestroy) {
        findings.push({
          severity: "warning",
          compatibilityImpact: "none",
          code: "edge_rotatable_resource_missing_create_before_destroy",
          message: `Immutable/rotatable resource ${resourceDisplay} does not set lifecycle { create_before_destroy = true }, which can cause upgrade downtime or replacement conflicts.`,
          path: file.path,
          context: resourceContext,
          suggestion:
            "Add lifecycle { create_before_destroy = true } so updates stage the replacement artifact before destroying the previous revision.",
        });
      }
      const staticNameSegment = segments.find(
        (segment) =>
          segment.kind === "attribute" &&
          segment.ownerKey === "name" &&
          segment.rhs !== undefined &&
          isStaticQuotedHclStringLiteral(segment.rhs),
      );
      if (staticNameSegment) {
        findings.push({
          severity: "warning",
          compatibilityImpact: "none",
          code: "edge_rotatable_resource_static_name",
          message: `Immutable/rotatable resource ${resourceDisplay} uses a hardcoded static name without interpolation or a content hash suffix, which risks name collisions during rotation.`,
          path: file.path,
          context: resourceContext,
          suggestion:
            'Include a content hash or version interpolation in name (for example, name = "bundle-${substr(filesha256(...), 0, 12)}") so each revision gets a distinct name.',
        });
      }
    }
  }
}

function collectManifestOutputParityFindings(
  input: CapsuleCompatibilityAnalysisInput,
  rootModuleOutputs: readonly CapsuleRootModuleOutputDeclaration[],
  findings: CapsuleGateFinding[],
): void {
  const manifestDoc = resolveRepositoryManifestDocumentForParity(input);
  if (!manifestDoc) return;
  const modulesRecord = extractManifestModulesRecord(manifestDoc);
  if (!modulesRecord) return;
  const targetModulePath = normalizeManifestModulePath(
    input.modulePath ?? input.sourceSnapshot.path,
  );
  let matchedKey: string | undefined;
  let matchedModule: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(modulesRecord)) {
    if (
      normalizeManifestModulePath(key) === targetModulePath &&
      isPlainRecord(value)
    ) {
      matchedKey = key;
      matchedModule = value;
      break;
    }
  }
  if (!matchedModule || matchedKey === undefined) return;

  const declaredOutputs = collectManifestDeclaredOutputReferences(matchedModule);
  if (declaredOutputs.length === 0) return;

  const rootOutputNames = new Set(rootModuleOutputs.map((output) => output.name));
  const seenMissing = new Set<string>();
  for (const reference of declaredOutputs) {
    if (rootOutputNames.has(reference.outputName)) continue;
    const dedupeKey = `${reference.field}\0${reference.outputName}`;
    if (seenMissing.has(dedupeKey)) continue;
    seenMissing.add(dedupeKey);
    findings.push({
      severity: "warning",
      compatibilityImpact: "none",
      code: "manifest_declared_output_missing",
      message: `${TAKOSUMI_REPOSITORY_MANIFEST_PATH} declares ${reference.field} "${reference.outputName}" for module "${matchedKey}", but no matching root output "${reference.outputName}" block was found.`,
      path: TAKOSUMI_REPOSITORY_MANIFEST_PATH,
      context: {
        outputName: reference.outputName,
        field: reference.field,
        modulePath: matchedKey,
      },
      suggestion: `Declare output "${reference.outputName}" { ... } in the root module or update ${TAKOSUMI_REPOSITORY_MANIFEST_PATH} to match an existing root output.`,
    });
  }
}

function resolveRepositoryManifestDocumentForParity(
  input: CapsuleCompatibilityAnalysisInput,
): unknown {
  const manifestFile = input.files.find(
    (file) =>
      file.path === TAKOSUMI_REPOSITORY_MANIFEST_PATH ||
      file.path === `./${TAKOSUMI_REPOSITORY_MANIFEST_PATH}`,
  );
  if (manifestFile) {
    try {
      return JSON.parse(manifestFile.text) as unknown;
    } catch {
      return undefined;
    }
  }
  if (input.sourceSnapshot.repositoryManifest?.status === "present") {
    return input.sourceSnapshot.repositoryManifest.document;
  }
  return undefined;
}

function extractManifestModulesRecord(
  document: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(document)) return undefined;
  const install = document.install;
  if (!isPlainRecord(install)) return undefined;
  const modules = install.modules;
  return isPlainRecord(modules) ? modules : undefined;
}

function normalizeManifestModulePath(value: string | undefined): string {
  if (!value) return ".";
  let normalized = value.trim().replaceAll("\\", "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.endsWith("/") && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === "" || normalized === "." ? "." : normalized;
}

function collectManifestDeclaredOutputReferences(
  moduleEntry: Record<string, unknown>,
): readonly {
  readonly field: "originOutput" | "outputName";
  readonly outputName: string;
}[] {
  const references: Array<{
    readonly field: "originOutput" | "outputName";
    readonly outputName: string;
  }> = [];
  if (Array.isArray(moduleEntry.requires)) {
    for (const requirement of moduleEntry.requires) {
      if (!isPlainRecord(requirement)) continue;
      if (
        typeof requirement.originOutput === "string" &&
        requirement.originOutput.trim() !== ""
      ) {
        references.push({
          field: "originOutput",
          outputName: requirement.originOutput.trim(),
        });
      }
      if (
        typeof requirement.outputName === "string" &&
        requirement.outputName.trim() !== ""
      ) {
        references.push({
          field: "outputName",
          outputName: requirement.outputName.trim(),
        });
      }
    }
  }
  if (Array.isArray(moduleEntry.interfaces)) {
    for (const iface of moduleEntry.interfaces) {
      if (!isPlainRecord(iface) || !isPlainRecord(iface.spec)) continue;
      const inputs = iface.spec.inputs;
      if (!isPlainRecord(inputs)) continue;
      for (const entry of Object.values(inputs)) {
        if (!isPlainRecord(entry)) continue;
        if (
          entry.source === "output" &&
          typeof entry.outputName === "string" &&
          entry.outputName.trim() !== ""
        ) {
          references.push({
            field: "outputName",
            outputName: entry.outputName.trim(),
          });
        }
      }
    }
  }
  return references;
}

function collectVolatileFunctionFindings(
  files: readonly CapsuleSourceFile[],
  findings: CapsuleGateFinding[],
): void {
  for (const file of files) {
    const masked = maskHclCommentsAndHeredocs(file.text);
    const resourceRanges = matchNamedBlockRanges(file.text, "resource");
    const detected = new Set<string>();

    for (const resource of resourceRanges) {
      const segments = parseHclBodySegments(resource.body);
      const lifecycle = extractResourceLifecycleDirectives(segments);
      if (lifecycle.ignoresAll) continue;
      for (const segment of segments) {
        if (segment.ownerKey === "lifecycle") continue;
        if (lifecycle.ignoredAttributes.has(segment.ownerKey)) continue;
        collectVolatileFunctionCallsInMaskedHcl(segment.text, detected);
      }
    }

    const outsideResources = maskRangesWithSpaces(masked, resourceRanges);
    collectVolatileFunctionCallsInMaskedHcl(outsideResources, detected);

    if (detected.size > 0) {
      const sorted = [...detected].sort();
      findings.push({
        severity: "warning",
        compatibilityImpact: "none",
        code: "drift_inducing_volatile_function",
        message: `Drift-inducing volatile OpenTofu functions were detected outside lifecycle ignore_changes: ${sorted.map((fn) => `${fn}()`).join(", ")}.`,
        path: file.path,
        context: { functions: sorted.join(",") },
        suggestion:
          "Replace timestamp(), uuid(), or plantimestamp() with deterministic content hashes or time_static resources, or cover the affected attribute with lifecycle { ignore_changes = [...] }.",
      });
    }
  }
}

function collectVolatileFunctionCallsInMaskedHcl(
  maskedHcl: string,
  out: Set<string>,
): void {
  const executable = maskPlainHclStringText(maskedHcl);
  for (const match of executable.matchAll(VOLATILE_DRIFT_FUNCTION_PATTERN)) {
    const fnName = match[1];
    if (fnName) out.add(fnName);
  }
}

function maskRangesWithSpaces(
  text: string,
  ranges: readonly { readonly start: number; readonly end: number }[],
): string {
  if (ranges.length === 0) return text;
  const chars = text.split("");
  for (const range of ranges) {
    for (let i = range.start; i < range.end && i < chars.length; i += 1) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  }
  return chars.join("");
}

/**
 * Replace non-interpolation plain text inside double-quoted HCL strings with
 * spaces while preserving `${...}` / `%{...}` template expressions so volatile
 * function scans catch `"deploy-${timestamp()}"` without flagging prose strings.
 */
function maskPlainHclStringText(maskedHcl: string): string {
  const out = maskedHcl.split("");
  for (let i = 0; i < maskedHcl.length; i += 1) {
    if (maskedHcl[i] !== '"') continue;
    out[i] = " ";
    const expressionDepths = [0];
    let index = i + 1;
    for (; index < maskedHcl.length; index += 1) {
      const frame = expressionDepths.length - 1;
      const depth = expressionDepths[frame]!;
      const char = maskedHcl[index]!;
      if (depth === 0) {
        if (char === "\\") {
          out[index] = " ";
          if (index + 1 < out.length && out[index + 1] !== "\n") {
            out[index + 1] = " ";
          }
          index += 1;
          continue;
        }
        if (char === '"') {
          out[index] = " ";
          expressionDepths.pop();
          if (expressionDepths.length === 0) break;
          continue;
        }
        if (char === "$" || char === "%") {
          if (maskedHcl[index + 1] === char && maskedHcl[index + 2] === "{") {
            out[index] = " ";
            if (out[index + 1] !== "\n") out[index + 1] = " ";
            if (out[index + 2] !== "\n") out[index + 2] = " ";
            index += 2;
            continue;
          }
          if (maskedHcl[index + 1] === "{") {
            out[index] = " ";
            if (out[index + 1] !== "\n") out[index + 1] = " ";
            expressionDepths[frame] = 1;
            index += 1;
            continue;
          }
        }
        if (char !== "\n") out[index] = " ";
        continue;
      }
      if (char === '"') {
        out[index] = " ";
        expressionDepths.push(0);
      } else if (char === "{") {
        expressionDepths[frame] = depth + 1;
      } else if (char === "}") {
        expressionDepths[frame] = depth - 1;
        if (depth === 1) out[index] = " ";
      }
    }
    i = index;
  }
  return out.join("");
}

function isStaticQuotedHclStringLiteral(rawRhs: string): boolean {
  const rhs = rawRhs.trim();
  if (!rhs.startsWith('"')) return false;
  if (quotedHclTemplateEnd(rhs, 0) !== rhs.length) return false;
  return !hasUnescapedHclInterpolation(rhs);
}

function hasUnescapedHclInterpolation(quotedLiteral: string): boolean {
  for (let i = 1; i < quotedLiteral.length - 1; i += 1) {
    const char = quotedLiteral[i];
    if (char === "\\") {
      i += 1;
      continue;
    }
    if (char === "$" || char === "%") {
      if (quotedLiteral[i + 1] === char && quotedLiteral[i + 2] === "{") {
        i += 2;
        continue;
      }
      if (quotedLiteral[i + 1] === "{") {
        return true;
      }
    }
  }
  return false;
}

function parseHclBodySegments(maskedBody: string): readonly HclBodySegment[] {
  const segments: HclBodySegment[] = [];
  const length = maskedBody.length;
  let i = 0;
  while (i < length) {
    while (i < length && /\s/u.test(maskedBody[i]!)) i += 1;
    if (i >= length) break;
    HCL_IDENT_STICKY.lastIndex = i;
    const identMatch = HCL_IDENT_STICKY.exec(maskedBody);
    if (!identMatch) {
      const nextNewline = maskedBody.indexOf("\n", i);
      i = nextNewline === -1 ? length : nextNewline + 1;
      continue;
    }
    const start = i;
    const ownerKey = identMatch[0];
    let cursor = i + ownerKey.length;
    while (
      cursor < length &&
      (maskedBody[cursor] === " " || maskedBody[cursor] === "\t")
    ) {
      cursor += 1;
    }
    if (maskedBody[cursor] === "=" && maskedBody[cursor + 1] !== "=") {
      const rhsStart = cursor + 1;
      cursor = rhsStart;
      let braceDepth = 0;
      let bracketDepth = 0;
      let parenDepth = 0;
      while (cursor < length) {
        const ch = maskedBody[cursor]!;
        if (ch === '"') {
          cursor = quotedHclTemplateEnd(maskedBody, cursor);
          continue;
        }
        if (ch === "{") braceDepth += 1;
        else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
        else if (ch === "[") bracketDepth += 1;
        else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
        else if (ch === "(") parenDepth += 1;
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
        else if (
          (ch === "\n" || ch === ";") &&
          braceDepth === 0 &&
          bracketDepth === 0 &&
          parenDepth === 0
        ) {
          break;
        }
        cursor += 1;
      }
      segments.push({
        kind: "attribute",
        ownerKey,
        text: maskedBody.slice(start, cursor),
        rhs: maskedBody.slice(rhsStart, cursor),
      });
      i = cursor + 1;
      continue;
    }

    // Nested block: skip optional labels until `{`, then consume balanced `{ ... }`.
    let openBrace = -1;
    while (cursor < length) {
      const ch = maskedBody[cursor]!;
      if (ch === '"') {
        cursor = quotedHclTemplateEnd(maskedBody, cursor);
        continue;
      }
      if (ch === "{") {
        openBrace = cursor;
        break;
      }
      if (ch === "\n") break;
      cursor += 1;
    }
    if (openBrace === -1) {
      const nextNewline = maskedBody.indexOf("\n", cursor);
      i = nextNewline === -1 ? length : nextNewline + 1;
      continue;
    }
    let depth = 1;
    cursor = openBrace + 1;
    while (cursor < length && depth > 0) {
      const ch = maskedBody[cursor]!;
      if (ch === '"') {
        cursor = quotedHclTemplateEnd(maskedBody, cursor);
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      cursor += 1;
    }
    const end = cursor;
    segments.push({
      kind: "block",
      ownerKey,
      text: maskedBody.slice(start, end),
      body: depth === 0 ? maskedBody.slice(openBrace + 1, end - 1) : maskedBody.slice(openBrace + 1),
    });
    i = end;
  }
  return segments;
}

function extractResourceLifecycleDirectives(
  segments: readonly HclBodySegment[],
): ResourceLifecycleDirectives {
  let createBeforeDestroy = false;
  let ignoresAll = false;
  const ignoredAttributes = new Set<string>();
  for (const segment of segments) {
    if (segment.kind !== "block" || segment.ownerKey !== "lifecycle") continue;
    const body = segment.body ?? "";
    for (const child of parseHclBodySegments(body)) {
      if (child.kind !== "attribute" || child.rhs === undefined) continue;
      const rhs = child.rhs.trim();
      if (child.ownerKey === "create_before_destroy") {
        if (/^true\b/u.test(rhs)) {
          createBeforeDestroy = true;
        }
      } else if (child.ownerKey === "ignore_changes") {
        if (/^all\b/u.test(rhs)) {
          ignoresAll = true;
        } else if (rhs.startsWith("[")) {
          const closeIndex = rhs.lastIndexOf("]");
          const inner = closeIndex > 0 ? rhs.slice(1, closeIndex) : rhs.slice(1);
          for (const item of splitTopLevelCommaItems(inner)) {
            const leading = /^\s*([A-Za-z_][A-Za-z0-9_-]*)/u.exec(item);
            if (leading?.[1]) ignoredAttributes.add(leading[1]);
          }
        }
      }
    }
  }
  return { createBeforeDestroy, ignoresAll, ignoredAttributes };
}

function splitTopLevelCommaItems(text: string): readonly string[] {
  const items: string[] = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      i = quotedHclTemplateEnd(text, i) - 1;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (
      ch === "," &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0
    ) {
      items.push(text.slice(start, i));
      start = i + 1;
    }
  }
  items.push(text.slice(start));
  return items;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compatibilityLevel(
  findings: readonly CapsuleGateFinding[],
): CapsuleCompatibilityLevel {
  if (
    findings.some((finding) => finding.compatibilityImpact === "unsupported")
  ) {
    return "unsupported";
  }
  if (
    findings.some((finding) => finding.compatibilityImpact === "needs_patch")
  ) {
    return "needs_patch";
  }
  return "ready";
}

function hasOutputBlock(files: readonly CapsuleSourceFile[]): boolean {
  return files.some((file) => matchNamedBlocks(file.text, "output").length > 0);
}

export function collectRootModuleVariableNames(
  files: readonly CapsuleSourceFile[],
): readonly string[] {
  return collectRootModuleNamedBlocks(files, "variable");
}

export function collectRootModuleVariableDeclarations(
  files: readonly CapsuleSourceFile[],
): readonly CapsuleRootModuleVariableDeclaration[] {
  return scanRootModuleVariableDeclarations(files).declarations;
}

interface RootModuleVariableDeclarationOccurrence {
  readonly declaration: CapsuleRootModuleVariableDeclaration;
  readonly path: string;
  readonly order: number;
  readonly hasTypeAttribute: boolean;
  readonly hasDefaultAttribute: boolean;
  readonly hasSensitiveAttribute: boolean;
  readonly hasEphemeralAttribute: boolean;
}

interface RootModuleVariableDeclarationScan {
  readonly declarations: readonly CapsuleRootModuleVariableDeclaration[];
  readonly duplicates: readonly { readonly name: string; readonly path: string }[];
  readonly orphanOverrides: readonly { readonly name: string; readonly path: string }[];
}

function scanRootModuleVariableDeclarations(
  files: readonly CapsuleSourceFile[],
): RootModuleVariableDeclarationScan {
  const baseOccurrences: RootModuleVariableDeclarationOccurrence[] = [];
  const overrideOccurrences: RootModuleVariableDeclarationOccurrence[] = [];
  let order = 0;
  for (const file of files) {
    if (!isRootModuleConfigurationFile(file.path)) continue;
    const isOverride = isRootModuleOverrideFile(file.path);
    if (openTofuConfigurationFileKind(file.path) === "json") {
      let parsed: unknown;
      try { parsed = JSON.parse(file.text) as unknown; } catch { continue; }
      if (!isPlainRecord(parsed)) continue;
      const variables = parsed.variable;
      for (const block of jsonVariableBlocks(variables)) {
        for (const [name, body] of Object.entries(block)) {
          if (!isPlainRecord(body)) continue;
          const occurrence = {
            declaration: {
              name,
              type: rootModuleVariableJsonBasicType(body.type),
              hasDefault: Object.hasOwn(body, "default"),
              ...(Object.hasOwn(body, "sensitive") ? { sensitive: jsonBooleanMetadata(body.sensitive) } : {}),
              ...(Object.hasOwn(body, "ephemeral") ? { ephemeral: jsonBooleanMetadata(body.ephemeral) } : {}),
            },
            path: file.path,
            order: order++,
            hasTypeAttribute: Object.hasOwn(body, "type"),
            hasDefaultAttribute: Object.hasOwn(body, "default"),
            hasSensitiveAttribute: Object.hasOwn(body, "sensitive"),
            hasEphemeralAttribute: Object.hasOwn(body, "ephemeral"),
          } satisfies RootModuleVariableDeclarationOccurrence;
          (isOverride ? overrideOccurrences : baseOccurrences).push(occurrence);
        }
      }
      continue;
    }
    for (const block of matchNamedBlocks(file.text, "variable")) {
      const maskedBody = maskHclCommentsAndHeredocs(block.body);
      const attributes = parseHclBodySegments(maskedBody).filter((segment) => segment.kind === "attribute");
      const sensitive = hclVariableBooleanMetadata(attributes, "sensitive");
      const ephemeral = hclVariableBooleanMetadata(attributes, "ephemeral");
      const occurrence = {
        declaration: {
          name: block.name,
          type: rootModuleVariableBasicType(block.body),
          hasDefault: rootModuleVariableHasDefault(block.body),
          ...(sensitive !== undefined ? { sensitive } : {}),
          ...(ephemeral !== undefined ? { ephemeral } : {}),
        },
        path: file.path,
        order: order++,
        hasTypeAttribute: /^\s*type\s*=/mu.test(maskedBody),
        hasDefaultAttribute: /^\s*default\s*=/mu.test(maskedBody),
        hasSensitiveAttribute: sensitive !== undefined,
        hasEphemeralAttribute: ephemeral !== undefined,
      } satisfies RootModuleVariableDeclarationOccurrence;
      (isOverride ? overrideOccurrences : baseOccurrences).push(occurrence);
    }
  }
  const sortedBase = baseOccurrences.sort(compareRootModuleVariableOccurrences);
  const sortedOverrides = overrideOccurrences.sort(
    compareRootModuleVariableOccurrences,
  );
  const seenNames = new Set<string>();
  const duplicateByName = new Map<
    string,
    { readonly name: string; readonly path: string }
  >();
  const baseDeclarations = new Map<
    string,
    CapsuleRootModuleVariableDeclaration
  >();
  for (const occurrence of sortedBase) {
    const name = occurrence.declaration.name;
    if (seenNames.has(name)) {
      duplicateByName.set(
        name,
        duplicateByName.get(name) ?? { name, path: occurrence.path },
      );
      continue;
    }
    seenNames.add(name);
    baseDeclarations.set(name, occurrence.declaration);
  }
  const duplicateNames = new Set(duplicateByName.keys());
  const overriddenDeclarations = new Map(baseDeclarations);
  const orphanByName = new Map<
    string,
    { readonly name: string; readonly path: string }
  >();
  for (const occurrence of sortedOverrides) {
    const name = occurrence.declaration.name;
    if (duplicateNames.has(name)) continue;
    const base = baseDeclarations.get(name);
    if (!base) {
      orphanByName.set(
        name,
        orphanByName.get(name) ?? { name, path: occurrence.path },
      );
      continue;
    }
    const current = overriddenDeclarations.get(name) ?? base;
    overriddenDeclarations.set(name, {
      ...current,
      ...(occurrence.hasTypeAttribute
        ? { type: occurrence.declaration.type }
        : {}),
      ...(occurrence.hasDefaultAttribute
        ? { hasDefault: occurrence.declaration.hasDefault }
        : {}),
      ...(occurrence.hasSensitiveAttribute
        ? { sensitive: occurrence.declaration.sensitive }
        : {}),
      ...(occurrence.hasEphemeralAttribute
        ? { ephemeral: occurrence.declaration.ephemeral }
        : {}),
    });
  }
  return {
    // Do not choose a winning base declaration when one root name appears more
    // than once. The report remains serializable under the strict stored-report
    // contract while the duplicate finding makes the compatibility result
    // unsupported before generic-install preparation can begin. Override
    // blocks are different: OpenTofu merges them into an existing base block
    // in lexicographical filename/position order.
    declarations: Array.from(overriddenDeclarations.entries())
      .filter(([name]) => !duplicateNames.has(name))
      .map(([, declaration]) => declaration)
      .sort((left, right) => left.name.localeCompare(right.name)),
    duplicates: Array.from(duplicateByName.values()).sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
    orphanOverrides: Array.from(orphanByName.values()).sort((left, right) =>
      left.name.localeCompare(right.name),
    ),
  };
}

function compareRootModuleVariableOccurrences(
  left: RootModuleVariableDeclarationOccurrence,
  right: RootModuleVariableDeclarationOccurrence,
): number {
  const pathOrder = compareCodePoints(left.path, right.path);
  if (pathOrder !== 0) return pathOrder;
  return left.order - right.order;
}

function isRootModuleOverrideFile(path: string): boolean {
  if (!isRootModuleConfigurationFile(path)) return false;
  return (
    path === "override.tf" ||
    path === "override.tofu" ||
    path === "override.tf.json" ||
    path === "override.tofu.json" ||
    path.endsWith("_override.tf") ||
    path.endsWith("_override.tofu") ||
    path.endsWith("_override.tf.json") ||
    path.endsWith("_override.tofu.json")
  );
}

function isRootModuleConfigurationFile(path: string): boolean {
  return !path.includes("/") && openTofuConfigurationFileKind(path) !== undefined;
}

function jsonVariableBlocks(value: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(jsonVariableBlocks);
  return isPlainRecord(value) ? [value] : [];
}

function jsonBooleanMetadata(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function rootModuleVariableJsonBasicType(value: unknown): CapsuleRootModuleVariableDeclaration["type"] {
  if (typeof value !== "string") return "unknown";
  switch (value.trim()) {
    case "string": return "string";
    case "number": return "number";
    case "bool": return "boolean";
    case "any": return "json";
    default: return /^(?:list|map|object|set|tuple)\s*\(/u.test(value.trim()) ? "json" : "unknown";
  }
}

function hclVariableBooleanMetadata(
  attributes: readonly HclBodySegment[],
  name: "sensitive" | "ephemeral",
): boolean | null | undefined {
  const matches = attributes.filter((segment) => segment.ownerKey === name);
  if (matches.length === 0) return undefined;
  if (matches.length !== 1) return null;
  const value = matches[0]!.rhs?.trim();
  return value === "true" ? true : value === "false" ? false : null;
}

function rootModuleVariableBasicType(
  blockBody: string,
): CapsuleRootModuleVariableDeclaration["type"] {
  const masked = maskHclCommentsAndHeredocs(blockBody);
  const match = /^\s*type\s*=\s*([A-Za-z_][A-Za-z0-9_]*)/mu.exec(masked);
  if (!match) return "unknown";
  switch (match[1]) {
    case "string":
    case "number":
    case "bool":
      return match[1] === "bool" ? "boolean" : match[1];
    case "any":
    case "list":
    case "map":
    case "object":
    case "set":
    case "tuple":
      return "json";
    default:
      return "unknown";
  }
}

function rootModuleVariableHasDefault(blockBody: string): boolean {
  return /^\s*default\s*=/mu.test(maskHclCommentsAndHeredocs(blockBody));
}

export function collectRootModuleOutputNames(
  files: readonly CapsuleSourceFile[],
): readonly string[] {
  return collectRootModuleOutputDeclarations(files).map(
    (output) => output.name,
  );
}

export function collectRootModuleOutputDeclarations(
  files: readonly CapsuleSourceFile[],
): readonly CapsuleRootModuleOutputDeclaration[] {
  const byName = new Map<string, CapsuleRootModuleOutputDeclaration>();
  for (const file of files) {
    if (!isRootModuleTfFile(file.path)) continue;
    for (const block of matchNamedBlocks(file.text, "output")) {
      byName.set(block.name, {
        name: block.name,
        sensitive: literalBooleanAttribute(block.body, "sensitive"),
        ephemeral: literalBooleanAttribute(block.body, "ephemeral"),
      });
    }
  }
  return Array.from(byName.values()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

function literalBooleanAttribute(
  blockBody: string,
  attribute: "sensitive" | "ephemeral",
): boolean | null {
  const assignment = new RegExp(`^\\s*${attribute}\\s*=`, "imu");
  if (!assignment.test(blockBody)) return false;
  const literal = new RegExp(
    `^\\s*${attribute}\\s*=\\s*(true|false)\\s*(?:(?:#|//).*)?$`,
    "imu",
  ).exec(blockBody);
  if (!literal) return null;
  return literal[1] === "true";
}

function collectRootModuleNamedBlocks(
  files: readonly CapsuleSourceFile[],
  blockType: "variable" | "output",
): readonly string[] {
  const names = new Set<string>();
  for (const file of files) {
    if (!isRootModuleTfFile(file.path)) continue;
    for (const block of matchNamedBlocks(file.text, blockType)) {
      names.add(block.name);
    }
  }
  return Array.from(names).sort();
}

function isRootModuleTfFile(path: string): boolean {
  return (
    (path.endsWith(".tf") || path.endsWith(".tofu")) && !path.includes("/")
  );
}

function providerAllowed(
  source: string,
  allowedProviders: ExplicitAllowlist,
): boolean {
  if (!isQualifiedProviderSource(source)) return false;
  return allowlistContains(allowedProviders, source, providerInSet);
}

function providerInSet(
  source: string,
  providers: ReadonlySet<string>,
): boolean {
  const normalized = canonicalProviderSource(source);
  return providers.has(source) || providers.has(normalized);
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0) ?? 0);
  const rightPoints = Array.from(right, (character) => character.codePointAt(0) ?? 0);
  for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index++) {
    const difference = (leftPoints[index] ?? 0) - (rightPoints[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}

function isQualifiedProviderSource(source: string): boolean {
  const parts = source.trim().split("/");
  if (parts.length === 2) {
    return parts.every((part) => /^[a-z0-9][a-z0-9_-]*$/i.test(part));
  }
  return (
    parts.length === 3 &&
    /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/i.test(parts[0] ?? "") &&
    parts.slice(1).every((part) => /^[a-z0-9][a-z0-9_-]*$/i.test(part))
  );
}

function resourceTypeAllowed(
  type: string,
  allowedResources: ExplicitAllowlist,
): boolean {
  return allowlistContains(allowedResources, type);
}

function explicitAllowlist(
  configured: readonly string[] | undefined,
): ExplicitAllowlist {
  return configured === undefined ? undefined : new Set(configured);
}

function allowlistContains(
  allowlist: ExplicitAllowlist,
  value: string,
  contains: (value: string, allowlist: ReadonlySet<string>) => boolean = (
    candidate,
    entries,
  ) => entries.has(candidate),
): boolean {
  return (
    allowlist === undefined || allowlist.has("*") || contains(value, allowlist)
  );
}

function allowedProviderSet(
  policy: PolicyConfig | undefined,
): ExplicitAllowlist {
  if (policy?.allowedProviders === undefined) return undefined;
  const providers = new Set<string>();
  for (const provider of policy.allowedProviders) {
    if (provider === "*") {
      providers.add(provider);
      continue;
    }
    providers.add(provider);
    providers.add(canonicalProviderSource(provider));
  }
  return providers;
}

function explicitProviderSet(
  configured: readonly string[] | undefined,
): ReadonlySet<string> {
  const providers = new Set<string>();
  for (const provider of configured ?? []) {
    providers.add(provider);
    providers.add(canonicalProviderSource(provider));
  }
  return providers;
}

function containsCredentialAttribute(body: string): boolean {
  for (const attr of CREDENTIAL_PROVIDER_ATTRIBUTES) {
    const pattern = new RegExp(`(^|\\n)\\s*${attr}\\s*=`, "m");
    if (pattern.test(body)) return true;
  }
  return false;
}

interface NamedBlock {
  readonly name: string;
  readonly secondLabel?: string;
  readonly body: string;
}

interface BlockRange extends NamedBlock {
  readonly start: number;
  readonly end: number;
}

// Return the first offset after a whole quoted template. Quotes inside a
// ${...}/%{...} expression start another template rather than ending this one.
// Keep the scan iterative so nested templates do not recurse on the JS stack.
function quotedHclTemplateEnd(text: string, start: number): number {
  const expressionDepths = [0];
  for (let index = start + 1; index < text.length; index += 1) {
    const frame = expressionDepths.length - 1;
    const depth = expressionDepths[frame]!;
    const char = text[index];
    if (depth === 0) {
      if (char === "\\") { index += 1; continue; }
      if (char === '"') {
        expressionDepths.pop();
        if (expressionDepths.length === 0) return index + 1;
      } else if (char === "$" || char === "%") {
        if (text[index + 1] === char && text[index + 2] === "{") {
          index += 2;
        } else if (text[index + 1] === "{") {
          expressionDepths[frame] = 1;
          index += 1;
        }
      }
      continue;
    }
    if (char === '"') {
      expressionDepths.push(0);
    } else if (char === "#" || (char === "/" && text[index + 1] === "/")) {
      const end = text.indexOf("\n", index);
      if (end === -1) return text.length;
      index = end;
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) return text.length;
      index = end + 1;
    } else if (char === "<" && text[index + 1] === "<") {
      const heredoc = /^<<-?(\w+)\r?\n/u.exec(text.slice(index));
      if (!heredoc) continue;
      const bodyStart = index + heredoc[0].length;
      const terminator = new RegExp(`(?:^|\\n)[ \\t]*${heredoc[1]}[ \\t]*(?:\\r?\\n|$)`, "u").exec(text.slice(bodyStart));
      if (!terminator) return text.length;
      index = bodyStart + terminator.index + terminator[0].length - 1;
    } else if (char === "{") {
      expressionDepths[frame] = depth + 1;
    } else if (char === "}") {
      expressionDepths[frame] = depth - 1;
    }
  }
  return text.length;
}

// HCL comments (`#` / `//` line, `/* */` block) and heredoc bodies can carry
// brace characters and decoy keywords (e.g. a commented-out `provisioner`), so
// a naive regex + brace-counting scan can be evaded by a crafted-but-valid
// Capsule (e.g. `provisioner /* x */ "local-exec" { command = "…" }` parses as
// provisioners:[] yet runs local-exec at apply). Before any block matching we
// neutralize comment and heredoc content with an equal-length run of spaces so
// every BlockRange `start`/`end` offset stays aligned with the original text
// (consumed by removeRanges) while braces/keywords inside comments and heredocs
// no longer participate in matching or brace counting. String literals are left
// intact so attributes like `"http://x"` are never mistaken for comments.
function maskHclCommentsAndHeredocs(text: string): string {
  const out = text.split("");
  const mask = (start: number, end: number) => {
    for (let i = start; i < end && i < out.length; i += 1) {
      if (out[i] !== "\n") out[i] = " ";
    }
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      i = quotedHclTemplateEnd(text, i) - 1;
      continue;
    }
    if (char === "#" || (char === "/" && text[i + 1] === "/")) {
      const lineEnd = text.indexOf("\n", i);
      const end = lineEnd === -1 ? text.length : lineEnd;
      mask(i, end);
      i = end - 1;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close + 2;
      mask(i, end);
      i = end - 1;
      continue;
    }
    const heredoc = /^<<-?(\w+)\r?\n/.exec(text.slice(i));
    if (heredoc) {
      const tag = heredoc[1]!;
      const bodyStart = i + heredoc[0].length;
      const terminator = new RegExp(`(?:^|\\n)[ \\t]*${tag}[ \\t]*(?:\\r?\\n|$)`, "u").exec(
        text.slice(bodyStart),
      );
      const bodyEnd = terminator
        ? bodyStart + terminator.index
        : text.length;
      mask(bodyStart, bodyEnd);
      i = terminator ? bodyEnd + terminator[0].length - 1 : text.length;
      continue;
    }
  }
  return out.join("");
}

// Comments/heredocs are already masked. Quoted text (including escaped
// quotes) remains available for attribute readers but contributes no structural
// brace or nesting work. This also keeps braces in block labels out of ranges.
function* structuralHclBraces(masked: string): Generator<readonly [number, "{" | "}"]> {
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '"') { index = quotedHclTemplateEnd(masked, index) - 1; continue; }
    if (char === "{" || char === "}") yield [index, char];
  }
}

function exceedsHclBlockNestingBudget(text: string): boolean {
  let depth = 0;
  for (const [, brace] of structuralHclBraces(maskHclCommentsAndHeredocs(text))) {
    if (brace === "{") {
      depth += 1;
      if (depth > MAX_HCL_BLOCK_NESTING_DEPTH) return true;
    } else if (depth > 0) depth -= 1;
  }
  return false;
}

function matchNamedBlocks(text: string, blockType: string): NamedBlock[] {
  return matchNamedBlockRanges(text, blockType);
}

function matchNamedBlockRanges(text: string, blockType: string): BlockRange[] {
  const masked = maskHclCommentsAndHeredocs(text);
  const pattern = new RegExp(
    `\\b${blockType}\\b\\s+"([^"]+)"(?:\\s+"([^"]+)")?\\s*\\{`,
    "g",
  );
  const candidates: Array<{
    readonly name: string;
    readonly secondLabel?: string;
    readonly start: number;
    readonly open: number;
    end?: number;
  }> = [];
  for (const match of masked.matchAll(pattern)) {
    candidates.push({
      name: match[1]!,
      ...(match[2] !== undefined ? { secondLabel: match[2] } : {}),
      start: match.index!,
      open: match.index! + match[0].length - 1,
    });
  }
  const candidatesByOpen = new Map(candidates.map(candidate => [candidate.open, candidate]));
  const openings: number[] = [];
  // Resolve each candidate's closing brace once, rather than restarting a walk
  // for each header. Keep the bound here for standalone declaration consumers.
  for (const [index, brace] of structuralHclBraces(masked)) {
    if (brace === "{") {
      if (openings.length >= MAX_HCL_BLOCK_NESTING_DEPTH) throw new HclBlockScanBudgetExceeded();
      openings.push(index);
      continue;
    }
    const open = openings.pop();
    if (open === undefined) continue;
    const candidate = candidatesByOpen.get(open);
    if (candidate) candidate.end = index + 1;
  }
  const blocks: BlockRange[] = [];
  for (const candidate of candidates) {
    const end = candidate.end;
    if (end === undefined) continue;
    blocks.push({
      name: candidate.name,
      ...(candidate.secondLabel !== undefined
        ? { secondLabel: candidate.secondLabel }
        : {}),
      start: candidate.start,
      end,
      get body() { return masked.slice(candidate.open + 1, end - 1); },
    });
  }
  return blocks;
}
