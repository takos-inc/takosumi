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
  incompatibleProviderLocks,
  MAX_HCL_BLOCK_NESTING_DEPTH,
  openTofuConfigurationFileKind,
  parseOpenTofuProviderLockObservation,
  readHclExpression,
  readOpenTofuConfigurationFile,
  selectEffectiveOpenTofuFiles,
  staticHclObjectKey,
  visitHclBodyExpressions,
  visitHclExpression,
  type HclBlock,
  type HclBody,
  type HclExpression,
  type OpenTofuConfigurationDiagnostic,
  type ProviderVersionConstraint,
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
  // Only what the review needs is kept of a file, not its parsed structure.
  // A file that cannot be read already has a diagnostic.
  const reviews: FileReview[] = [];
  let blockDepthBudgetFile: CapsuleSourceFile | undefined;
  for (const file of configuration.files) {
    const read = readOpenTofuConfigurationFile(file);
    if (read.ok) reviews.push(reviewFile(file, read.body));
    else if (read.reason === "nesting") blockDepthBudgetFile ??= file;
  }
  const hclReviews = reviews.filter((review) => review.kind === "hcl");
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
  const rootModuleOutputs = mergeRootModuleOutputs(reviews);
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

  const rootModuleVariableScan = mergeRootModuleVariables(reviews);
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
  collectHclConfigurationFindings(hclReviews, findings);
  const resources = collectResources(hclReviews, resourceAllowlist);
  const dataSources = collectDataSources(
    hclReviews,
    dataSourceAllowlist,
    forbidExternalDataSource,
  );
  const provisioners = collectProvisioners(
    hclReviews,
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
    hclReviews,
    providerPackages,
    hasInstallableProviderBackedBlocks,
    findings,
  );
  collectFilesystemSensitiveExpressionFindings(hclReviews, findings);
  collectEdgeRotatableResourceFindings(hclReviews, findings);
  collectManifestOutputParityFindings(input, rootModuleOutputs, findings);
  collectVolatileFunctionFindings(hclReviews, findings);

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

  if (!hclReviews.some((review) => review.outputs.length > 0)) {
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
      ...rootModuleVariableNames(hclReviews),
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

/** What the compatibility review needs to know of one configuration file. */
interface FileReview {
  readonly path: string;
  readonly kind: "hcl" | "json";
  readonly variables: readonly RootModuleVariableDeclarationOccurrence[];
  readonly outputs: readonly OutputOccurrence[];
  readonly providers: readonly {
    readonly name: string;
    readonly hasCredentials: boolean;
    readonly hasConfiguration: boolean;
  }[];
  readonly backends: readonly string[];
  /** One entry for each block, so that a type can be counted. */
  readonly resourceTypes: readonly string[];
  readonly dataSourceTypes: ReadonlySet<string>;
  readonly provisionerTypes: ReadonlySet<string>;
  readonly rotatableResources: readonly {
    readonly type: string;
    readonly name: string;
    readonly createBeforeDestroy: boolean;
    readonly hasStaticName: boolean;
  }[];
  readonly moduleLocalFilesystem: readonly string[];
  readonly hostFilesystem: readonly string[];
  /** File reads whose path or text the expression itself does not show. */
  readonly unshownFilesystem: readonly string[];
  readonly volatileFunctions: readonly string[];
}

interface OutputOccurrence {
  readonly name: string;
  readonly sensitive?: boolean | null;
  readonly ephemeral?: boolean | null;
}

function reviewFile(file: CapsuleSourceFile, body: HclBody): FileReview {
  const kind = openTofuConfigurationFileKind(file.path) ?? "hcl";
  const named = (type: string): readonly HclBlock[] =>
    body.blocks.filter((block) => block.type === type);
  const label = (block: HclBlock): string => block.labels[0] ?? "";
  const resources = named("resource");
  const provisionerTypes = new Set<string>();
  // Provisioners run programs, so they count wherever they are written.
  visitBlocks(body, (block) => {
    if (block.type === "provisioner") provisionerTypes.add(label(block));
  });
  const dataSources = [
    ...named("data"),
    ...named("check").flatMap((check) =>
      check.body.blocks.filter((block) => block.type === "data")
    ),
  ];
  return {
    path: file.path,
    kind,
    variables: named("variable").map((block) =>
      variableOccurrence(block, file.path, kind)
    ),
    outputs: named("output").map((block) => ({
      name: label(block),
      ...booleanMetadata(block.body, "sensitive"),
      ...booleanMetadata(block.body, "ephemeral"),
    })),
    providers: named("provider").map((block) => ({
      name: label(block),
      hasCredentials: containsCredentialAttribute(block.body),
      hasConfiguration:
        block.body.attributes.length > 0 || block.body.blocks.length > 0,
    })),
    backends: named("terraform").flatMap((block) =>
      block.body.blocks.filter((inner) => inner.type === "backend").map(label)
    ),
    resourceTypes: resources.map(label),
    dataSourceTypes: new Set(dataSources.map(label)),
    provisionerTypes,
    rotatableResources: resources
      .filter((block) =>
        EDGE_ROTATABLE_IMMUTABLE_RESOURCE_TYPES.has(label(block))
      )
      .map((block) => ({
        type: label(block),
        name: block.labels[1] ?? "",
        createBeforeDestroy: lifecycleDirectives(block.body).createBeforeDestroy,
        hasStaticName:
          attribute(block.body, "name")?.kind === "string",
      })),
    ...filesystemExpressions(file.text, body),
    volatileFunctions: volatileFunctions(body),
  };
}

function attribute(body: HclBody, name: string): HclExpression | undefined {
  return body.attributes.find((entry) => entry.name === name)?.expression;
}

function visitBlocks(body: HclBody, visit: (block: HclBlock) => void): void {
  for (const block of body.blocks) {
    visit(block);
    visitBlocks(block.body, visit);
  }
}

/** `null` stands for a value that is not a literal `true` or `false`. */
function booleanMetadata<Name extends "sensitive" | "ephemeral">(
  body: HclBody,
  name: Name,
): { readonly [Key in Name]?: boolean | null } {
  const value = attribute(body, name);
  if (!value) return {};
  return { [name]: value.kind === "keyword" ? value.value : null } as {
    readonly [Key in Name]?: boolean | null;
  };
}

/** Whether a credential is set anywhere in a provider block. */
function containsCredentialAttribute(provider: HclBody): boolean {
  const names = new Set(provider.attributes.map(({ name }) => name));
  visitBlocks(provider, (block) => {
    for (const { name } of block.body.attributes) names.add(name);
  });
  visitHclBodyExpressions(provider, (expression) => {
    if (expression.kind !== "object") return;
    for (const { key } of expression.items) {
      names.add(staticHclObjectKey(key) ?? "");
    }
  });
  return [...CREDENTIAL_PROVIDER_ATTRIBUTES].some((name) => names.has(name));
}

function collectHclConfigurationFindings(
  reviews: readonly FileReview[],
  findings: CapsuleGateFinding[],
): void {
  for (const { path, providers, backends } of reviews) {
    for (const provider of providers) {
      if (provider.hasCredentials) {
        findings.push({
          severity: "warning",
          compatibilityImpact: "needs_patch",
          code: "provider_credentials_in_source",
          message: `Provider ${provider.name} contains credential-like attributes.`,
          path,
          context: { provider: provider.name },
          suggestion:
            "Remove provider credentials from HCL and deliver them at Run time through a Provider Connection and Credential Recipe.",
        });
      }
      if (provider.hasConfiguration) {
        findings.push({
          severity: "info",
          compatibilityImpact: "none",
          code: "provider_configuration_preserved",
          message: `Provider ${provider.name} configuration remains part of the repository module.`,
          path,
          context: { provider: provider.name },
          suggestion:
            "Keep non-secret provider configuration in the module; deliver secret material through a Provider Connection.",
        });
      }
    }
    for (const backend of backends) {
      findings.push({
        severity: "info",
        compatibilityImpact: "none",
        code: "backend_state_isolated",
        message: `Backend ${backend} is not rewritten; Takosumi owns the Run state boundary outside the repository configuration.`,
        path,
      });
    }
  }
}

function collectResources(
  reviews: readonly FileReview[],
  allowedResources: ExplicitAllowlist,
): CapsuleResourceSummary[] {
  const counts = new Map<string, number>();
  for (const type of reviews.flatMap((review) => review.resourceTypes)) {
    counts.set(type, (counts.get(type) ?? 0) + 1);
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
  reviews: readonly FileReview[],
  allowedDataSources: ExplicitAllowlist,
  forbidLocalExec = false,
): CapsuleDataSourceSummary[] {
  const types = new Set(
    reviews.flatMap((review) => [...review.dataSourceTypes]),
  );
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
  reviews: readonly FileReview[],
  allowedProvisioners: ReadonlySet<string>,
  forbidLocalExec = false,
): CapsuleProvisionerSummary[] {
  const types = new Set(
    reviews.flatMap((review) => [...review.provisionerTypes]),
  );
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
  hclReviews: readonly FileReview[],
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
    if (hclReviews.length > 0 && usesExternalProviders) {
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

/** Labels in the order of the message. */
const MODULE_LOCAL_FILESYSTEM_EXPRESSIONS = [
  "file()", "fileset()", "filesha256()", "templatefile()", "path.module",
] as const;
const HOST_FILESYSTEM_EXPRESSIONS = [
  "abspath()", "pathexpand()", "path.cwd", "path.root",
] as const;

/**
 * OpenTofu's file-reading builtins take the path to read as their first
 * argument. A module-local `file()` is harmless, but the same call reaches
 * anywhere the runner process can read: the run root holds every other run's
 * workspace and the materialized provider credential files, so
 * `file("/etc/passwd")`, `templatefile("/proc/self/environ", {})`, and a
 * `fileset("/tmp/takosumi-runs", …)` state sweep are host reads that the
 * module-local warning alone let through as `ready`.
 */
const FILE_READ_FUNCTIONS: ReadonlySet<string> = new Set([
  "file", "fileexists", "fileset", "filebase64", "filebase64sha256",
  "filebase64sha512", "filemd5", "filesha1", "filesha256", "filesha512",
  "templatefile",
]);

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

/** The name of a built-in function, which may also be written `core::name`. */
function builtinFunctionName(name: string): string {
  return name.startsWith("core::") ? name.slice("core::".length) : name;
}

type ShownText = Extract<HclExpression, { kind: "string" | "template" }>;

/** The texts that an expression chooses from. `undefined` is any other value. */
function shownTexts(expression: HclExpression): readonly (ShownText | undefined)[] {
  switch (expression.kind) {
    case "string":
    case "template":
      return [expression];
    case "call":
      return ["coalesce", "try"].includes(builtinFunctionName(expression.name))
        ? expression.args.flatMap(shownTexts)
        : [undefined];
    case "operation": {
      // `(a)` has one part, and `a ? b : c ? d : e` has five in this order.
      const { operands } = expression;
      if (operands.length % 2 === 0) return [undefined];
      return operands
        .filter((_, index) => index % 2 === 1 || index === operands.length - 1)
        .flatMap(shownTexts);
    }
    default:
      return isPathModule(expression) ? [] : [undefined];
  }
}

function isPathModule(expression: HclExpression): boolean {
  return expression.kind === "traversal" && expression.root === "path" &&
    expression.steps[0] === "module";
}

function filesystemExpressions(
  text: string,
  body: HclBody,
): Pick<FileReview, "moduleLocalFilesystem" | "hostFilesystem" | "unshownFilesystem"> {
  const found = new Set<string>();
  const unshown = new Set<string>();
  const hostPaths: { readonly at: number; readonly call: string }[] = [];
  const source = (shown: ShownText) => text.slice(shown.start + 1, shown.end - 1);
  const label = (argument: HclExpression): string => {
    if (argument.kind === "string" || argument.kind === "template") {
      return `"${source(argument).slice(0, 120)}"`;
    }
    return argument.kind === "traversal"
      ? [argument.root, ...argument.steps.filter((step) => typeof step === "string")].join(".")
      : "...";
  };
  visitHclBodyExpressions(body, (expression) => {
    if (expression.kind === "traversal" && expression.root === "path") {
      found.add(`path.${String(expression.steps[0])}`);
    }
    if (expression.kind !== "call") return;
    const name = builtinFunctionName(expression.name);
    found.add(`${name}()`);
    const [path, pattern] = expression.args;
    if (!path) return;
    // A template can read files too, and its text is not part of this review.
    if (name === "templatestring" || name === "templatefile") {
      unshown.add(`${name}(${label(path)})`);
    }
    if (!FILE_READ_FUNCTIONS.has(name)) return;
    const review = (argument: HclExpression, before: string, leaves: (value: string) => boolean) => {
      for (const shown of shownTexts(argument)) {
        if (shown && leaves(shown.kind === "string" ? shown.value : source(shown))) {
          hostPaths.push({ at: shown.start, call: `${name}(${before}"${source(shown)}")` });
        } else if (!shown || shown.kind === "template" && !shown.parts.every(isPathModule)) {
          unshown.add(`${name}(${before}${label(shown ?? argument)})`);
        }
      }
    };
    review(path, "", escapesModuleFilesystem);
    // OpenTofu joins the pattern to the directory, so only `..` leaves it.
    if (name === "fileset" && pattern) {
      review(pattern, "..., ", (value) => value.split(/[/{},]/u).includes(".."));
    }
  });
  return {
    moduleLocalFilesystem: MODULE_LOCAL_FILESYSTEM_EXPRESSIONS
      .filter((label) => found.has(label)),
    hostFilesystem: [
      ...HOST_FILESYSTEM_EXPRESSIONS.filter((label) => found.has(label)),
      ...new Set(hostPaths.sort((a, b) => a.at - b.at).map(({ call }) => call)),
    ],
    unshownFilesystem: [...unshown].sort(),
  };
}

function collectFilesystemSensitiveExpressionFindings(
  reviews: readonly FileReview[],
  findings: CapsuleGateFinding[],
): void {
  for (const { path, moduleLocalFilesystem, hostFilesystem, unshownFilesystem } of reviews) {
    if (moduleLocalFilesystem.length > 0) {
      findings.push({
        severity: "warning",
        compatibilityImpact: "none",
        code: "filesystem_sensitive_expression",
        message: `Module-local OpenTofu filesystem expressions were detected: ${moduleLocalFilesystem.join(", ")}.`,
        path,
        suggestion:
          "Keep artifact paths explicit and confined to files shipped inside the repository module.",
      });
    }
    if (hostFilesystem.length > 0) {
      findings.push({
        severity: "warning",
        compatibilityImpact: "needs_patch",
        code: "filesystem_host_path_expression",
        message: `Host-path-sensitive OpenTofu expressions were detected: ${hostFilesystem.join(
          ", ",
        )}.`,
        path,
        suggestion:
          "Avoid host-path expansion in reusable Capsules; pass explicit files through the module source or variables.",
      });
    }
    if (unshownFilesystem.length > 0) {
      findings.push({
        severity: "warning",
        compatibilityImpact: "none",
        code: "filesystem_path_not_shown",
        message: `This review does not show what these expressions read: ${
          unshownFilesystem.slice(0, 10).join(", ")
        }${unshownFilesystem.length > 10 ? ", ..." : ""}. ` +
          "A Runner with its file boundary keeps files outside the app's own source out of reach.",
        path,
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

const VOLATILE_DRIFT_FUNCTIONS: ReadonlySet<string> = new Set([
  "timestamp", "uuid", "plantimestamp",
]);

interface ResourceLifecycleDirectives {
  readonly createBeforeDestroy: boolean;
  readonly ignoresAll: boolean;
  readonly ignoredAttributes: ReadonlySet<string>;
}

/** The lifecycle arguments that change what the review reports. */
function lifecycleDirectives(resource: HclBody): ResourceLifecycleDirectives {
  let createBeforeDestroy = false;
  let ignoresAll = false;
  const ignoredAttributes = new Set<string>();
  for (const block of resource.blocks) {
    if (block.type !== "lifecycle") continue;
    const replacement = attribute(block.body, "create_before_destroy");
    if (replacement?.kind === "keyword" && replacement.value === true) {
      createBeforeDestroy = true;
    }
    const ignored = attribute(block.body, "ignore_changes");
    if (ignored?.kind === "traversal" && ignored.root === "all") {
      ignoresAll = true;
    }
    for (const item of ignored?.kind === "tuple" ? ignored.items : []) {
      if (item.kind === "traversal") ignoredAttributes.add(item.root);
    }
  }
  return { createBeforeDestroy, ignoresAll, ignoredAttributes };
}

function collectEdgeRotatableResourceFindings(
  reviews: readonly FileReview[],
  findings: CapsuleGateFinding[],
): void {
  for (const { path, rotatableResources } of reviews) {
    for (const resource of rotatableResources) {
      const resourceContext: Record<string, string> = {
        resourceType: resource.type,
        resourceName: resource.name,
      };
      const resourceDisplay = `${resource.type}.${resource.name}`;
      if (!resource.createBeforeDestroy) {
        findings.push({
          severity: "warning",
          compatibilityImpact: "none",
          code: "edge_rotatable_resource_missing_create_before_destroy",
          message: `Immutable/rotatable resource ${resourceDisplay} does not set lifecycle { create_before_destroy = true }, which can cause upgrade downtime or replacement conflicts.`,
          path,
          context: resourceContext,
          suggestion:
            "Add lifecycle { create_before_destroy = true } so updates stage the replacement artifact before destroying the previous revision.",
        });
      }
      if (resource.hasStaticName) {
        findings.push({
          severity: "warning",
          compatibilityImpact: "none",
          code: "edge_rotatable_resource_static_name",
          message: `Immutable/rotatable resource ${resourceDisplay} uses a hardcoded static name without interpolation or a content hash suffix, which risks name collisions during rotation.`,
          path,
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

/** Volatile functions, except where a resource ignores the change. */
function volatileFunctions(body: HclBody): readonly string[] {
  const detected = new Set<string>();
  const collect = (expression: HclExpression): void => {
    if (expression.kind !== "call") return;
    const name = builtinFunctionName(expression.name);
    if (VOLATILE_DRIFT_FUNCTIONS.has(name)) detected.add(name);
  };
  for (const { expression } of body.attributes) visitHclExpression(expression, collect);
  for (const block of body.blocks) {
    if (block.type !== "resource") {
      visitHclBodyExpressions(block.body, collect);
      continue;
    }
    const lifecycle = lifecycleDirectives(block.body);
    if (lifecycle.ignoresAll) continue;
    for (const { name, expression } of block.body.attributes) {
      if (lifecycle.ignoredAttributes.has(name)) continue;
      visitHclExpression(expression, collect);
    }
    for (const inner of block.body.blocks) {
      if (inner.type === "lifecycle" ||
        lifecycle.ignoredAttributes.has(inner.type)) continue;
      visitHclBodyExpressions(inner.body, collect);
    }
  }
  return [...detected].sort();
}

function collectVolatileFunctionFindings(
  reviews: readonly FileReview[],
  findings: CapsuleGateFinding[],
): void {
  for (const { path, volatileFunctions: detected } of reviews) {
    if (detected.length === 0) continue;
    findings.push({
      severity: "warning",
      compatibilityImpact: "none",
      code: "drift_inducing_volatile_function",
      message: `Drift-inducing volatile OpenTofu functions were detected outside lifecycle ignore_changes: ${detected.map((fn) => `${fn}()`).join(", ")}.`,
      path,
      context: { functions: detected.join(",") },
      suggestion:
        "Replace timestamp(), uuid(), or plantimestamp() with deterministic content hashes or time_static resources, or cover the affected attribute with lifecycle { ignore_changes = [...] }.",
    });
  }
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

export function collectRootModuleVariableNames(
  files: readonly CapsuleSourceFile[],
): readonly string[] {
  return rootModuleVariableNames(
    reviewRootModule(files).filter((review) => review.kind === "hcl"),
  );
}

export function collectRootModuleVariableDeclarations(
  files: readonly CapsuleSourceFile[],
): readonly CapsuleRootModuleVariableDeclaration[] {
  return mergeRootModuleVariables(reviewRootModule(files)).declarations;
}

/** Declarations of files that OpenTofu would load from the root directory. */
function reviewRootModule(
  files: readonly CapsuleSourceFile[],
): readonly FileReview[] {
  return selectEffectiveOpenTofuFiles(
    files.filter((file) => isRootModuleConfigurationFile(file.path)),
  ).map((file) => {
    const read = readOpenTofuConfigurationFile(file);
    if (read.ok) return reviewFile(file, read.body);
    if (read.reason === "nesting") throw new HclBlockScanBudgetExceeded();
    throw new Error(
      `OpenTofu configuration ${file.path} could not be read exactly at line ${read.line}.`,
    );
  });
}

function rootModuleVariableNames(
  reviews: readonly FileReview[],
): readonly string[] {
  return Array.from(new Set(
    reviews
      .filter((review) => isRootModuleConfigurationFile(review.path))
      .flatMap((review) => review.variables)
      .map((occurrence) => occurrence.declaration.name),
  )).sort();
}

interface RootModuleVariableDeclarationOccurrence {
  readonly declaration: CapsuleRootModuleVariableDeclaration;
  readonly path: string;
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

function variableOccurrence(
  block: HclBlock,
  path: string,
  kind: "hcl" | "json",
): RootModuleVariableDeclarationOccurrence {
  const type = attribute(block.body, "type");
  const hasDefault = attribute(block.body, "default") !== undefined;
  const sensitive = booleanMetadata(block.body, "sensitive");
  const ephemeral = booleanMetadata(block.body, "ephemeral");
  return {
    declaration: {
      name: block.labels[0] ?? "",
      // JSON writes a type as a string that holds the native syntax.
      type: variableBasicType(
        kind === "json" && type?.kind === "string"
          ? readHclExpression(type.value)
          : type,
      ),
      hasDefault,
      ...sensitive,
      ...ephemeral,
    },
    path,
    hasTypeAttribute: type !== undefined,
    hasDefaultAttribute: hasDefault,
    hasSensitiveAttribute: "sensitive" in sensitive,
    hasEphemeralAttribute: "ephemeral" in ephemeral,
  };
}

function mergeRootModuleVariables(
  reviews: readonly FileReview[],
): RootModuleVariableDeclarationScan {
  const rootReviews = rootModuleReviews(reviews);
  const baseOccurrences = rootReviews
    .filter((review) => !isRootModuleOverrideFile(review.path))
    .flatMap((review) => review.variables);
  const overrideOccurrences = rootReviews
    .filter((review) => isRootModuleOverrideFile(review.path))
    .flatMap((review) => review.variables);
  const seenNames = new Set<string>();
  const duplicateByName = new Map<
    string,
    { readonly name: string; readonly path: string }
  >();
  const baseDeclarations = new Map<
    string,
    CapsuleRootModuleVariableDeclaration
  >();
  for (const occurrence of baseOccurrences) {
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
  for (const occurrence of overrideOccurrences) {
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

/** Files of the root module in the order in which OpenTofu reads them. */
function rootModuleReviews(
  reviews: readonly FileReview[],
): readonly FileReview[] {
  return reviews
    .filter((review) => isRootModuleConfigurationFile(review.path))
    .sort((left, right) => compareCodePoints(left.path, right.path));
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

function variableBasicType(
  type: HclExpression | undefined,
): CapsuleRootModuleVariableDeclaration["type"] {
  const name = type?.kind === "call"
    ? type.name
    : type?.kind === "traversal" && type.steps.length === 0
      ? type.root
      : undefined;
  switch (name) {
    case "string":
    case "number":
      return name;
    case "bool":
      return "boolean";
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
  return mergeRootModuleOutputs(reviewRootModule(files));
}

function mergeRootModuleOutputs(
  reviews: readonly FileReview[],
): readonly CapsuleRootModuleOutputDeclaration[] {
  const rootReviews = rootModuleReviews(reviews)
    .filter((review) => review.kind === "hcl");
  const byName = new Map<string, CapsuleRootModuleOutputDeclaration>();
  // An override file changes only the arguments that it names.
  for (const isOverride of [false, true]) {
    for (const review of rootReviews) {
      if (isRootModuleOverrideFile(review.path) !== isOverride) continue;
      for (const output of review.outputs) {
        const { name, sensitive, ephemeral } = output;
        const base = (isOverride ? byName.get(name) : undefined) ??
          { sensitive: false, ephemeral: false };
        byName.set(name, {
          name,
          sensitive: sensitive === undefined ? base.sensitive : sensitive,
          ephemeral: ephemeral === undefined ? base.ephemeral : ephemeral,
        });
      }
    }
  }
  return Array.from(byName.values()).sort((a, b) =>
    a.name.localeCompare(b.name),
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
