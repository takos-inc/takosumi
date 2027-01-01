import {
  canonicalProviderSource,
  isOpenTofuBuiltinProviderSource,
} from "../../../contract/provider-env-rules.ts";
import {
  hclReferenceRoot,
  readHcl,
  readHclExpression,
  readHclJson,
  staticHclObjectKey,
  visitHclBodyExpressions,
  type HclBlock,
  type HclBlockSchema,
  type HclBody,
  type HclExpression,
  type HclReadResult,
} from "./hcl.ts";
export {
  MAX_HCL_BLOCK_NESTING_DEPTH,
  readHclExpression,
  staticHclObjectKey,
  visitHclBodyExpressions,
  visitHclExpression,
  type HclBlock,
  type HclBody,
  type HclExpression,
} from "./hcl.ts";

export interface OpenTofuSourceFile {
  readonly path: string;
  readonly text: string;
}

export interface OpenTofuProviderPackage {
  readonly source: string;
  readonly version?: string;
}

export interface OpenTofuRootProviderRequirement {
  readonly source: string;
  readonly moduleLocalName: string;
  readonly childAlias?: string;
  readonly version?: string;
}

export type OpenTofuConfigurationDiagnosticCode =
  | "configuration_missing"
  | "file_limit_exceeded"
  | "file_too_large"
  | "total_bytes_exceeded"
  | "hcl_incomplete"
  | "json_invalid"
  | "block_type_unsupported"
  | "json_semantics_unsupported"
  | "provider_declaration_incomplete"
  | "provider_version_constraints_conflict"
  | "provider_usage_incomplete"
  | "local_module_source_incomplete"
  | "remote_module_source_unresolved"
  | "local_module_source_escapes"
  | "local_module_source_missing"
  | "module_directory_unreadable"
  | "source_path_invalid"
  | "duplicate_source_file"
  | "module_candidate_limit_exceeded"
  | "module_execution_layout_unsupported"
  | "module_topology_incomplete"
  | "dependency_lock_incomplete"
  | "required_version_incomplete";

export interface OpenTofuConfigurationDiagnostic {
  readonly code: OpenTofuConfigurationDiagnosticCode;
  readonly path: string;
  readonly message: string;
  /** Fatal diagnostics mean the provider set is not complete. */
  readonly fatal: boolean;
}

export interface OpenTofuConfigurationGraph {
  readonly versionConstraints: readonly ProviderVersionConstraint[];
  readonly requiredVersions: readonly { readonly path: string; readonly constraint: string }[];
  readonly complete: boolean;
  readonly files: readonly OpenTofuSourceFile[];
  /** Reachable package set used only for install policy, mirrors, and locks. */
  readonly providerPackages: readonly OpenTofuProviderPackage[];
  /** Exact installable provider identities used by the selected root directory. */
  readonly rootProviderRequirements: readonly OpenTofuRootProviderRequirement[];
  readonly diagnostics: readonly OpenTofuConfigurationDiagnostic[];
}

export interface OpenTofuProviderLockObservation {
  readonly versions?: Readonly<Record<string, string>>;
  readonly complete: boolean;
  readonly sources: readonly string[];
  readonly diagnostics: readonly OpenTofuConfigurationDiagnostic[];
}

export interface OpenTofuConfigurationLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

export const DEFAULT_OPENTOFU_CONFIGURATION_LIMITS = {
  maxFiles: 256,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
} as const satisfies OpenTofuConfigurationLimits;

export interface OpenTofuModuleDirectory {
  /** Whether the physical directory exists and was read completely. */
  readonly exists: boolean;
  readonly files: readonly OpenTofuSourceFile[];
  readonly diagnostic?: OpenTofuConfigurationDiagnostic;
}

export interface OpenTofuConfigurationLoaderInput {
  readonly selectedModuleDirectory?: string;
  /** Verified module-call key (`parent-directory\0name`) to installed snapshot directory. */
  readonly remoteModuleDirectories?: Readonly<Record<string, string>>;
  readonly loadModuleDirectory: (
    directory: string,
  ) => Promise<OpenTofuModuleDirectory>;
  readonly limits?: OpenTofuConfigurationLimits;
}

export interface OpenTofuConfigurationFilesInput {
  readonly selectedModuleDirectory?: string;
  readonly remoteModuleDirectories?: Readonly<Record<string, string>>;
  readonly files: readonly OpenTofuSourceFile[];
  readonly directories?: readonly string[];
  readonly limits?: OpenTofuConfigurationLimits;
}

export interface OpenTofuModuleCandidate {
  readonly path: string;
  readonly providerPackages: readonly OpenTofuProviderPackage[];
  readonly rootProviderRequirements: readonly OpenTofuRootProviderRequirement[];
}

export interface OpenTofuModuleDiscovery {
  readonly complete: boolean;
  readonly modules: readonly OpenTofuModuleCandidate[];
  readonly diagnostics: readonly OpenTofuConfigurationDiagnostic[];
}

export interface OpenTofuModuleDiscoveryInput {
  readonly files: readonly OpenTofuSourceFile[];
  readonly limits?: OpenTofuConfigurationLimits;
  readonly maxModules?: number;
}

export const DEFAULT_OPENTOFU_MODULE_CANDIDATE_LIMIT = 32;

export function openTofuConfigurationFileKind(
  path: string,
): "hcl" | "json" | undefined {
  // OpenTofu ignores hidden files.
  if (path.slice(path.lastIndexOf("/") + 1).startsWith(".")) return undefined;
  return path.endsWith(".tf.json") || path.endsWith(".tofu.json")
    ? "json"
    : path.endsWith(".tf") || path.endsWith(".tofu")
      ? "hcl"
      : undefined;
}

export interface OpenTofuModuleCall {
  readonly name: string;
  readonly source: string;
  readonly version?: string;
  readonly path: string;
}

export interface OpenTofuCandidateDirectoryDiscovery {
  readonly complete: boolean;
  readonly roots: readonly string[];
  readonly diagnostics: readonly OpenTofuConfigurationDiagnostic[];
}

/** Candidate roots from tracked configuration only; remote children resolve later. */
export function discoverOpenTofuCandidateDirectories(
  files: readonly OpenTofuSourceFile[],
  maxModules = DEFAULT_OPENTOFU_MODULE_CANDIDATE_LIMIT,
): OpenTofuCandidateDirectoryDiscovery {
  const byDirectory = new Map<string, OpenTofuSourceFile[]>();
  const diagnostics: OpenTofuConfigurationDiagnostic[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  if (!Number.isSafeInteger(maxModules) || maxModules < 1) {
    throw new Error("OpenTofu candidate root limit is invalid");
  }
  for (const file of files) {
    if (!openTofuConfigurationFileKind(file.path)) continue;
    let path: string;
    try { path = normalizeFilePath(file.path); }
    catch {
      diagnostics.push({ code: "source_path_invalid", path: file.path,
        message: "OpenTofu candidate path is invalid.", fatal: true });
      continue;
    }
    if (path.split("/").includes(".terraform")) {
      diagnostics.push({ code: "source_path_invalid", path,
        message: "Tracked OpenTofu module cache cannot be a candidate root.", fatal: true });
      continue;
    }
    if (seenPaths.has(path)) {
      diagnostics.push({ code: "duplicate_source_file", path,
        message: "OpenTofu candidate file is duplicated.", fatal: true });
      continue;
    }
    seenPaths.add(path);
    const size = new TextEncoder().encode(file.text).byteLength;
    totalBytes += size;
    if (seenPaths.size > DEFAULT_OPENTOFU_CONFIGURATION_LIMITS.maxFiles ||
      size > DEFAULT_OPENTOFU_CONFIGURATION_LIMITS.maxFileBytes ||
      totalBytes > DEFAULT_OPENTOFU_CONFIGURATION_LIMITS.maxTotalBytes) {
      diagnostics.push({ code: "total_bytes_exceeded", path,
        message: "OpenTofu candidate scan exceeds source limits.", fatal: true });
      break;
    }
    const directory = dirname(path);
    const group = byDirectory.get(directory) ?? [];
    group.push({ path, text: file.text });
    byDirectory.set(directory, group);
  }
  const childDirectories = new Set<string>();
  for (const [directory, group] of byDirectory) {
    const parsed = readOpenTofuModuleCalls(group);
    diagnostics.push(...parsed.diagnostics);
    for (const call of parsed.calls) {
      if (!isLocalModuleSource(call.source)) continue;
      const child = resolveLocalModuleDirectory(directory, call.source);
      if (!child) {
        diagnostics.push({ code: "local_module_source_escapes", path: call.path,
          message: "Local module leaves the source snapshot.", fatal: true });
      } else {
        childDirectories.add(child);
      }
    }
  }
  const roots = [...byDirectory.keys()].filter((directory) => !childDirectories.has(directory))
    .sort(compareCodePoints);
  if (roots.length === 0 || roots.length > maxModules) {
    diagnostics.push({ code: "module_candidate_limit_exceeded", path: ".",
      message: "OpenTofu candidate root count is invalid.", fatal: true });
  }
  return { complete: !diagnostics.some((item) => item.fatal),
    roots: diagnostics.some((item) => item.fatal) ? [] : roots,
    diagnostics };
}

/** Static module calls in one configuration directory, using OpenTofu file precedence. */
export function readOpenTofuModuleCalls(files: readonly OpenTofuSourceFile[]): {
  readonly complete: boolean;
  readonly calls: readonly OpenTofuModuleCall[];
  readonly diagnostics: readonly OpenTofuConfigurationDiagnostic[];
} {
  const calls = new Map<string, OpenTofuModuleCall>();
  const diagnostics: OpenTofuConfigurationDiagnostic[] = [];
  for (const file of selectEffectiveOpenTofuFiles(files)) {
    const read = readOpenTofuConfigurationFile(file);
    if (read.ok) collectModuleCalls(read.body, file.path, calls, diagnostics);
    else diagnostics.push(unreadableFileDiagnostic(file.path, read));
  }
  return { complete: !diagnostics.some((item) => item.fatal),
    calls: [...calls.values()].sort((a, b) => compareCodePoints(a.name, b.name)),
    diagnostics };
}

/** The structure of one configuration file, in native syntax or JSON. */
export function readOpenTofuConfigurationFile(
  file: OpenTofuSourceFile,
): HclReadResult {
  return openTofuConfigurationFileKind(file.path) === "json"
    ? readHclJson(file.text, CONFIGURATION_BLOCKS)
    : readHcl(file.text);
}

function unreadableFileDiagnostic(
  path: string,
  failure: Extract<HclReadResult, { ok: false }>,
): OpenTofuConfigurationDiagnostic {
  const json = openTofuConfigurationFileKind(path) === "json";
  const where = json ? "" : ` at line ${failure.line}`;
  return {
    code: json ? "json_invalid" : "hcl_incomplete",
    path,
    message: failure.reason === "nesting"
      ? `OpenTofu configuration is nested too deeply to be read${where}.`
      : `OpenTofu configuration could not be read exactly${where}.`,
    fatal: true,
  };
}

function collectModuleCalls(
  body: HclBody,
  path: string,
  calls: Map<string, OpenTofuModuleCall>,
  diagnostics: OpenTofuConfigurationDiagnostic[],
): void {
  for (const block of body.blocks) {
    if (block.type !== "module" || block.labels.length !== 1) continue;
    const name = block.labels[0]!;
    const source = attributeValue(block.body, "source");
    const version = attributeValue(block.body, "version");
    const problem = !source
      ? "has no source attribute"
      : source.kind !== "string"
        ? "source is not a static string"
        : version && version.kind !== "string"
          ? "version is not a static string"
          : !CONFIGURATION_NAME.test(name) || calls.has(name)
            ? "is not one call with an exact name"
            : undefined;
    if (problem || source?.kind !== "string") {
      diagnostics.push({ code: "local_module_source_incomplete", path,
        message: `Module ${name} ${problem}.`, fatal: true });
      continue;
    }
    calls.set(name, { name, source: source.value,
      ...(version?.kind === "string" ? { version: version.value } : {}), path });
  }
}

// A range is never itself a release. Check the version selected by init,
// including constraints from every reachable local module using the package.
export interface ProviderVersionConstraint {
  readonly source: string;
  readonly constraint: string;
}

const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function releaseParts(value: string) {
  const match = RELEASE.exec(value);
  if (!match || match[0] !== value || match[4]?.split(".").some((part) => /^0\d+$/u.test(part))) return;
  return { core: match.slice(1, 4), prerelease: match[4] };
}

function satisfiesConstraint(version: string, expression: string): boolean {
  const selected = releaseParts(version);
  if (!selected) return false;
  return expression.split(",").every((term) => {
    const match = /^(~>|!=|>=|<=|>|<|=)?\s*(\d+(?:\.\d+){0,2})([-+].*)?$/u.exec(term.trim());
    if (!match) return false;
    const operator = match[1] ?? "=";
    const core = match[2]!.split(".");
    const precision = core.length;
    while (core.length < 3) core.push("0");
    const bound = releaseParts(core.join(".") + (match[3] ?? ""));
    if (!bound) return false;
    if (selected.prerelease !== undefined || bound.prerelease !== undefined) {
      if (operator !== "=" || selected.prerelease !== bound.prerelease) return false;
    }
    let order = 0;
    for (let index = 0; index < 3 && !order; index++) {
      // Compare decimal identifiers without losing precision to Number.
      const a = selected.core[index]!;
      const b = bound.core[index]!;
      order = a.length - b.length || compareCodePoints(a, b);
    }
    switch (operator) {
      case "=": return order === 0;
      case "!=": return order !== 0;
      case ">": return order > 0;
      case ">=": return order >= 0;
      case "<": return order < 0;
      case "<=": return order <= 0;
      case "~>": return order >= 0 && selected.core[0] === bound.core[0] &&
        (precision < 3 || selected.core[1] === bound.core[1]);
      default: return false;
    }
  });
}

/** Evaluate a literal terraform.required_version against one installed CLI release. */
export function satisfiesOpenTofuVersionConstraint(version: string, expression: string): boolean {
  return satisfiesConstraint(version, expression);
}

export function incompatibleProviderLocks(
  constraints: readonly ProviderVersionConstraint[],
  observation: OpenTofuProviderLockObservation,
): readonly string[] {
  const invalid = new Set<string>();
  for (const { source, constraint } of constraints) {
    const version = observation.versions?.[source];
    if (!version || !satisfiesConstraint(version, constraint)) invalid.add(source);
  }
  return [...invalid].sort(compareCodePoints);
}

/** Provider package sources observed after credential-free `tofu init`. */
export function parseOpenTofuProviderLockObservation(
  text: string,
  path = ".terraform.lock.hcl",
): OpenTofuProviderLockObservation {
  const read = readHcl(text);
  const sources = new Set<string>();
  const versions = new Map<string, string>();
  let complete = read.ok && read.body.attributes.length === 0;
  for (const block of read.ok ? read.body.blocks : []) {
    const canonical = block.type === "provider" && block.labels.length === 1
      ? canonicalProviderAddress(block.labels[0]!)
      : undefined;
    if (!canonical || sources.has(canonical)) {
      complete = false;
      continue;
    }
    sources.add(canonical);
    const version = attributeValue(block.body, "version");
    if (version === undefined) continue;
    if (version.kind !== "string" || !releaseParts(version.value)) complete = false;
    else versions.set(canonical, version.value);
  }
  return {
    complete,
    ...(complete && versions.size ? { versions: Object.fromEntries(versions) } : {}),
    sources: [...sources].sort(compareCodePoints),
    diagnostics: complete
      ? []
      : [
          {
            code: "dependency_lock_incomplete",
            path,
            message: "The OpenTofu dependency lock provider set could not be parsed exactly.",
            fatal: true,
          },
        ],
  };
}

/**
 * Compile one selected module plus only its reachable local child modules from
 * a bounded in-memory source listing. Unselected sibling directories never
 * contribute requirements or consume the graph's file/byte limits.
 */
export function compileOpenTofuConfigurationGraph(
  input: OpenTofuConfigurationFilesInput,
): OpenTofuConfigurationGraph {
  const selected = normalizeDirectory(input.selectedModuleDirectory ?? ".");
  const byDirectory = new Map<string, OpenTofuSourceFile[]>();
  const inputDiagnostics: OpenTofuConfigurationDiagnostic[] = [];
  const directories = new Set(
    (input.directories ?? []).map((directory) => normalizeDirectory(directory)),
  );
  directories.add(selected);
  for (const file of input.files) {
    let normalizedPath: string;
    try {
      normalizedPath = normalizeFilePath(file.path);
    } catch {
      inputDiagnostics.push({
        code: "source_path_invalid",
        path: file.path,
        message: "OpenTofu source file path must stay relative to the source records.",
        fatal: true,
      });
      continue;
    }
    const kind = openTofuConfigurationFileKind(normalizedPath);
    if (!kind) continue;
    const directory = dirname(normalizedPath);
    const entries = byDirectory.get(directory) ?? [];
    entries.push({ path: normalizedPath, text: file.text });
    byDirectory.set(directory, entries);
    directories.add(directory);
  }
  const compiler = new ConfigurationGraphCompiler(
    selected,
    input.limits ?? DEFAULT_OPENTOFU_CONFIGURATION_LIMITS,
    input.remoteModuleDirectories,
  );
  compiler.addDiagnostics(inputDiagnostics);
  while (compiler.nextDirectory() !== undefined) {
    const directory = compiler.currentDirectory!;
    compiler.consume({
      exists: directories.has(directory) || byDirectory.has(directory),
      files: byDirectory.get(directory) ?? [],
    });
  }
  return compiler.finish();
}

/**
 * Discover independently installable root modules from one bounded Git tree.
 *
 * A directory containing OpenTofu configuration is a candidate unless another
 * configuration directory reaches it through a statically parsed local module
 * edge. Provider requirements are then compiled from each candidate and all of
 * its reachable local children. Dynamic/ambiguous module sources and any
 * global scan cap fail the whole observation closed: a partial candidate list
 * must never become install-path authority.
 */
export function discoverOpenTofuModules(
  input: OpenTofuModuleDiscoveryInput,
): OpenTofuModuleDiscovery {
  const limits = input.limits ?? DEFAULT_OPENTOFU_CONFIGURATION_LIMITS;
  assertLimits(limits);
  const maxModules =
    input.maxModules ?? DEFAULT_OPENTOFU_MODULE_CANDIDATE_LIMIT;
  if (!Number.isSafeInteger(maxModules) || maxModules <= 0) {
    throw new Error("OpenTofu module candidate limit must be a positive integer");
  }

  const normalized: OpenTofuSourceFile[] = [];
  const diagnostics: OpenTofuConfigurationDiagnostic[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  for (const file of input.files) {
    if (openTofuConfigurationFileKind(file.path.replace(/\\/gu, "/")) === undefined) {
      continue;
    }
    let path: string;
    try {
      path = normalizeFilePath(file.path);
    } catch {
      diagnostics.push({
        code: "source_path_invalid",
        path: file.path,
        message: "OpenTofu source file path must stay relative to the source records.",
        fatal: true,
      });
      continue;
    }
    if (seenPaths.has(path)) {
      diagnostics.push({
        code: "duplicate_source_file",
        path,
        message: `OpenTofu source file ${path} was observed more than once.`,
        fatal: true,
      });
      continue;
    }
    seenPaths.add(path);
    const bytes = new TextEncoder().encode(file.text).byteLength;
    if (normalized.length >= limits.maxFiles) {
      diagnostics.push({
        code: "file_limit_exceeded",
        path,
        message: `OpenTofu module discovery exceeds ${limits.maxFiles} files.`,
        fatal: true,
      });
      break;
    }
    if (bytes > limits.maxFileBytes) {
      diagnostics.push({
        code: "file_too_large",
        path,
        message: `OpenTofu configuration file ${path} exceeds ${limits.maxFileBytes} bytes.`,
        fatal: true,
      });
      break;
    }
    if (totalBytes + bytes > limits.maxTotalBytes) {
      diagnostics.push({
        code: "total_bytes_exceeded",
        path,
        message: `OpenTofu module discovery exceeds ${limits.maxTotalBytes} bytes.`,
        fatal: true,
      });
      break;
    }
    normalized.push({ path, text: file.text });
    totalBytes += bytes;
  }
  if (diagnostics.some((diagnostic) => diagnostic.fatal)) {
    return incompleteModuleDiscovery(diagnostics);
  }
  normalized.sort((left, right) => compareCodePoints(left.path, right.path));
  const directories = [...new Set(normalized.map((file) => dirname(file.path)))]
    .sort(compareCodePoints);
  if (directories.length === 0) {
    return { complete: true, modules: [], diagnostics: [] };
  }

  const directorySet = new Set(directories);
  const childDirectories = new Set<string>();
  const graphs = new Map<string, OpenTofuConfigurationGraph>();
  for (const directory of directories) {
    const graph = compileOpenTofuConfigurationGraph({
      selectedModuleDirectory: directory,
      files: normalized,
      directories,
      limits,
    });
    graphs.set(directory, graph);
    diagnostics.push(...graph.diagnostics);
    for (const file of graph.files) {
      const reachableDirectory = dirname(file.path);
      if (
        reachableDirectory !== directory &&
        directorySet.has(reachableDirectory)
      ) {
        childDirectories.add(reachableDirectory);
      }
    }
  }
  if (diagnostics.some((diagnostic) => diagnostic.fatal)) {
    return incompleteModuleDiscovery(diagnostics);
  }

  const roots = directories.filter((directory) => !childDirectories.has(directory));
  if (roots.length === 0) {
    return incompleteModuleDiscovery([
      ...diagnostics,
      {
        code: "module_topology_incomplete",
        path: ".",
        message: "OpenTofu module discovery found no unambiguous root module.",
        fatal: true,
      },
    ]);
  }
  if (roots.length > maxModules) {
    return incompleteModuleDiscovery([
      ...diagnostics,
      {
        code: "module_candidate_limit_exceeded",
        path: ".",
        message: `OpenTofu module discovery exceeds ${maxModules} root modules.`,
        fatal: true,
      },
    ]);
  }
  for (const root of roots) {
    if (root === ".") continue;
    const prefix = `${root}/`;
    const outside = graphs
      .get(root)!
      .files.find((file) => {
        const directory = dirname(file.path);
        return directory !== root && !directory.startsWith(prefix);
      });
    if (outside) {
      return incompleteModuleDiscovery([
        ...diagnostics,
        {
          code: "module_execution_layout_unsupported",
          path: outside.path,
          message:
            "A discovered module reaches a local child outside its directory and cannot be materialized by the current generated-root runner.",
          fatal: true,
        },
      ]);
    }
  }
  return {
    complete: true,
    modules: roots.map((path) => ({
      path,
      providerPackages: graphs.get(path)!.providerPackages,
      rootProviderRequirements: graphs.get(path)!.rootProviderRequirements,
    })),
    diagnostics: [],
  };
}

export interface MaterializedModuleDiscoveryInput {
  readonly trackedFiles: readonly OpenTofuSourceFile[];
  /** Verified files inside candidate-root `.terraform/modules` trees only. */
  readonly installedFiles: readonly OpenTofuSourceFile[];
  /** Each mapping is relative to its candidate root, as returned by the lock verifier. */
  readonly remoteModuleDirectoriesByRoot: Readonly<
    Record<string, Readonly<Record<string, string>>>
  >;
  readonly maxModules?: number;
}

/** Discover candidates from Git files, then include only their locked remote children. */
export function discoverOpenTofuModulesFromMaterializedSnapshot(
  input: MaterializedModuleDiscoveryInput,
): OpenTofuModuleDiscovery {
  const candidates = discoverOpenTofuCandidateDirectories(
    input.trackedFiles, input.maxModules,
  );
  if (!candidates.complete) return incompleteModuleDiscovery(candidates.diagnostics);
  const allFiles = [...input.trackedFiles, ...input.installedFiles];
  const diagnostics: OpenTofuConfigurationDiagnostic[] = [];
  const modules: OpenTofuModuleCandidate[] = [];
  for (const root of candidates.roots) {
    const prefixed: Record<string, string> = {};
    for (const [call, directory] of Object.entries(
      input.remoteModuleDirectoriesByRoot[root] ?? {},
    )) {
      const separator = call.indexOf("\0");
      if (separator < 0) {
        diagnostics.push({ code: "remote_module_source_unresolved", path: root,
          message: "Materialized module call key is invalid.", fatal: true });
        continue;
      }
      const parent = call.slice(0, separator);
      const name = call.slice(separator + 1);
      const prefix = (path: string) => root === "." ? path :
        path === "." ? root : `${root}/${path}`;
      prefixed[`${prefix(parent)}\0${name}`] = prefix(directory);
    }
    const graph = compileOpenTofuConfigurationGraph({
      selectedModuleDirectory: root,
      files: allFiles,
      remoteModuleDirectories: prefixed,
    });
    diagnostics.push(...graph.diagnostics);
    if (!graph.complete) continue;
    if (root !== ".") {
      const outside = graph.files.find((file) =>
        file.path !== root && !file.path.startsWith(`${root}/`));
      if (outside) {
        diagnostics.push({ code: "module_execution_layout_unsupported", path: outside.path,
          message: "Reachable module leaves the selected candidate root.", fatal: true });
        continue;
      }
    }
    modules.push({ path: root, providerPackages: graph.providerPackages,
      rootProviderRequirements: graph.rootProviderRequirements });
  }
  return diagnostics.some((item) => item.fatal)
    ? incompleteModuleDiscovery(diagnostics)
    : { complete: true, modules, diagnostics: [] };
}

function incompleteModuleDiscovery(
  diagnostics: readonly OpenTofuConfigurationDiagnostic[],
): OpenTofuModuleDiscovery {
  const unique = new Map<string, OpenTofuConfigurationDiagnostic>();
  for (const diagnostic of diagnostics) {
    unique.set(
      `${diagnostic.path}\0${diagnostic.code}\0${diagnostic.message}`,
      diagnostic,
    );
  }
  return {
    complete: false,
    modules: [],
    diagnostics: [...unique.values()].sort(
      (left, right) =>
        compareCodePoints(left.path, right.path) ||
        compareCodePoints(left.code, right.code) ||
        compareCodePoints(left.message, right.message),
    ),
  };
}

/** Same compiler with an injected directory loader for the runner filesystem. */
export async function compileOpenTofuConfigurationGraphFromLoader(
  input: OpenTofuConfigurationLoaderInput,
): Promise<OpenTofuConfigurationGraph> {
  const compiler = new ConfigurationGraphCompiler(
    normalizeDirectory(input.selectedModuleDirectory ?? "."),
    input.limits ?? DEFAULT_OPENTOFU_CONFIGURATION_LIMITS,
    input.remoteModuleDirectories,
  );
  while (compiler.nextDirectory() !== undefined) {
    const directory = compiler.currentDirectory!;
    let loaded: OpenTofuModuleDirectory;
    try {
      loaded = await input.loadModuleDirectory(directory);
    } catch {
      loaded = {
        exists: false,
        files: [],
        diagnostic: {
          code: "module_directory_unreadable",
          path: directory,
          message: `OpenTofu module directory ${directory} could not be read completely.`,
          fatal: true,
        },
      };
    }
    compiler.consume(loaded);
  }
  return compiler.finish();
}

interface ProviderDeclaration {
  readonly constraint?: string;
  readonly path: string;
  readonly source: string;
  readonly moduleLocalName: string;
  readonly childAliases: readonly string[];
  readonly version?: string;
}

interface CompiledDirectory {
  readonly declarations: readonly ProviderDeclaration[];
  readonly requiredVersions: readonly { readonly path: string; readonly constraint: string }[];
  readonly localModuleSources: readonly Readonly<{
    source: string;
    path: string;
  }>[];
  readonly remoteModuleSources: readonly Readonly<{
    name: string;
    source: string;
    path: string;
  }>[];
  readonly diagnostics: readonly OpenTofuConfigurationDiagnostic[];
}

class ConfigurationGraphCompiler {
  readonly #selected: string;
  readonly #limits: OpenTofuConfigurationLimits;
  readonly #remoteModuleDirectories: Readonly<Record<string, string>>;
  readonly #queue: string[];
  readonly #queued = new Set<string>();
  readonly #visited = new Set<string>();
  readonly #files: OpenTofuSourceFile[] = [];
  readonly #compiledDirectories = new Map<string, CompiledDirectory>();
  readonly #diagnostics: OpenTofuConfigurationDiagnostic[] = [];
  #inputFileCount = 0;
  #inputTotalBytes = 0;
  currentDirectory: string | undefined;

  constructor(selected: string, limits: OpenTofuConfigurationLimits,
    remoteModuleDirectories: Readonly<Record<string, string>> = {}) {
    assertLimits(limits);
    this.#selected = selected;
    this.#limits = limits;
    this.#remoteModuleDirectories = remoteModuleDirectories;
    this.#queue = [selected];
    this.#queued.add(selected);
  }

  nextDirectory(): string | undefined {
    const next = this.#queue.shift();
    this.currentDirectory = next;
    return next;
  }

  addDiagnostics(
    diagnostics: readonly OpenTofuConfigurationDiagnostic[],
  ): void {
    this.#diagnostics.push(...diagnostics);
  }

  consume(directory: OpenTofuModuleDirectory): void {
    const current = this.currentDirectory;
    if (current === undefined || this.#visited.has(current)) {
      throw new Error("OpenTofu graph compiler directory protocol violated");
    }
    this.#visited.add(current);
    if (directory.diagnostic) this.#diagnostics.push(directory.diagnostic);
    if (!directory.exists) {
      if (!directory.diagnostic) {
        this.#diagnostics.push({
          code: "local_module_source_missing",
          path: current,
          message: `Reachable local OpenTofu module ${current} is missing.`,
          fatal: true,
        });
      }
      return;
    }
    const files: OpenTofuSourceFile[] = [];
    const paths = new Set<string>();
    for (const file of directory.files) {
      let normalizedPath: string;
      try {
        normalizedPath = normalizeFilePath(file.path);
      } catch {
        this.#diagnostics.push({
          code: "source_path_invalid",
          path: file.path,
          message: `Module loader returned an invalid source path for directory ${current}.`,
          fatal: true,
        });
        continue;
      }
      if (openTofuConfigurationFileKind(normalizedPath) === undefined) continue;
      if (paths.has(normalizedPath)) {
        this.#diagnostics.push({
          code: "duplicate_source_file",
          path: normalizedPath,
          message: `Module loader returned ${normalizedPath} more than once.`,
          fatal: true,
        });
        continue;
      }
      paths.add(normalizedPath);
      files.push({ path: normalizedPath, text: file.text });
    }
    files.sort((left, right) => compareCodePoints(left.path, right.path));
    if (current === this.#selected && files.length === 0) {
      this.#diagnostics.push({
        code: "configuration_missing",
        path: current,
        message: "The selected directory has no OpenTofu configuration files.",
        fatal: true,
      });
    }
    const directoryFiles: OpenTofuSourceFile[] = [];
    for (const file of files) {
      if (dirname(file.path) !== current) {
        this.#diagnostics.push({
          code: "module_directory_unreadable",
          path: file.path,
          message: `Module loader returned ${file.path} for directory ${current}.`,
          fatal: true,
        });
        continue;
      }
      const bytes = new TextEncoder().encode(file.text).byteLength;
      if (this.#inputFileCount >= this.#limits.maxFiles) {
        this.#diagnostics.push({
          code: "file_limit_exceeded",
          path: file.path,
          message: `Reachable OpenTofu configuration exceeds ${this.#limits.maxFiles} files.`,
          fatal: true,
        });
        return;
      }
      if (bytes > this.#limits.maxFileBytes) {
        this.#diagnostics.push({
          code: "file_too_large",
          path: file.path,
          message: `OpenTofu configuration file ${file.path} exceeds ${this.#limits.maxFileBytes} bytes.`,
          fatal: true,
        });
        return;
      }
      if (this.#inputTotalBytes + bytes > this.#limits.maxTotalBytes) {
        this.#diagnostics.push({
          code: "total_bytes_exceeded",
          path: file.path,
          message: `Reachable OpenTofu configuration exceeds ${this.#limits.maxTotalBytes} bytes.`,
          fatal: true,
        });
        return;
      }
      this.#inputFileCount += 1;
      this.#inputTotalBytes += bytes;
      directoryFiles.push(file);
    }
    // OpenTofu ignores the lower-precedence spelling when the same normalized
    // path basename is present in both extension families. Select only after
    // strict path, duplicate, directory, and input-limit validation so ignored
    // source records cannot bypass the bounded observation contract.
    const effectiveFiles = selectEffectiveOpenTofuFiles(directoryFiles);
    this.#files.push(...effectiveFiles);
    const compiled = compileModuleDirectory(effectiveFiles);
    this.#compiledDirectories.set(current, compiled);
    this.#diagnostics.push(...compiled.diagnostics);
    for (const local of compiled.localModuleSources) {
      const resolved = resolveLocalModuleDirectory(current, local.source);
      if (resolved === undefined) {
        this.#diagnostics.push({
          code: "local_module_source_escapes",
          path: local.path,
          message: `Local module source ${local.source} escapes the selected module tree.`,
          fatal: true,
        });
        continue;
      }
      if (!this.#queued.has(resolved)) {
        this.#queued.add(resolved);
        this.#queue.push(resolved);
      }
    }
    for (const remote of compiled.remoteModuleSources) {
      const mapped = this.#remoteModuleDirectories[`${current}\0${remote.name}`];
      let resolved: string | undefined;
      try {
        resolved = mapped === undefined ? undefined : normalizeDirectory(mapped);
      } catch {
        resolved = undefined;
      }
      if (!resolved || resolved === "." || !resolved.split("/").includes(".terraform") ||
        !resolved.split("/").includes("modules")) {
        this.#diagnostics.push({
          code: "remote_module_source_unresolved",
          path: remote.path,
          message: `Module ${remote.name} has no verified materialized source directory.`,
          fatal: true,
        });
        continue;
      }
      if (!this.#queued.has(resolved)) {
        this.#queued.add(resolved);
        this.#queue.push(resolved);
      }
    }
    this.#queue.sort(compareCodePoints);
  }

  finish(): OpenTofuConfigurationGraph {
    const reachableDeclarations = [...this.#compiledDirectories.values()]
      .flatMap((directory) => directory.declarations);
    const selectedDeclarations =
      this.#compiledDirectories.get(this.#selected)?.declarations ?? [];
    const diagnostics = [
      ...this.#diagnostics,
      ...conflictingExactProviderVersionDiagnostics(reachableDeclarations),
    ];
    return {
      complete: !diagnostics.some((diagnostic) => diagnostic.fatal),
      files: [...this.#files].sort((left, right) =>
        compareCodePoints(left.path, right.path),
      ),
      versionConstraints: reachableDeclarations.flatMap(({ source, constraint }) =>
        constraint && !isOpenTofuBuiltinProviderSource(source) ? [{ source, constraint }] : []
      ).sort((a, b) => compareCodePoints(a.source, b.source) || compareCodePoints(a.constraint, b.constraint)),
      requiredVersions: [...this.#compiledDirectories.values()]
        .flatMap((directory) => directory.requiredVersions)
        .sort((a, b) => compareCodePoints(a.path, b.path) || compareCodePoints(a.constraint, b.constraint)),
      providerPackages: mergeProviderPackages(reachableDeclarations),
      rootProviderRequirements:
        mergeRootProviderRequirements(selectedDeclarations),
      diagnostics: diagnostics.sort(
        (left, right) =>
          compareCodePoints(left.path, right.path) ||
          compareCodePoints(left.code, right.code) ||
          compareCodePoints(left.message, right.message),
      ),
    };
  }
}

/** The files that OpenTofu loads: a `.tofu` file replaces its `.tf` twin. */
export function selectEffectiveOpenTofuFiles(
  files: readonly OpenTofuSourceFile[],
): readonly OpenTofuSourceFile[] {
  const selected = new Map<
    string,
    Readonly<{ file: OpenTofuSourceFile; precedence: number }>
  >();
  for (const file of files) {
    const selection = effectiveOpenTofuFileSelection(file.path);
    if (!selection) continue;
    const previous = selected.get(selection.key);
    if (!previous || selection.precedence > previous.precedence) {
      selected.set(selection.key, { file, precedence: selection.precedence });
    }
  }
  return [...selected.values()]
    .map(({ file }) => file)
    .sort((left, right) => compareCodePoints(left.path, right.path));
}

function effectiveOpenTofuFileSelection(
  path: string,
): Readonly<{ key: string; precedence: number }> | undefined {
  const kind = openTofuConfigurationFileKind(path);
  if (kind === undefined) return undefined;
  if (kind === "hcl") {
    if (path.endsWith(".tofu")) {
      return {
        key: `hcl\0${path.slice(0, -".tofu".length)}`,
        precedence: 2,
      };
    }
    return {
      key: `hcl\0${path.slice(0, -".tf".length)}`,
      precedence: 1,
    };
  }
  if (path.endsWith(".tofu.json")) {
    return {
      key: `json\0${path.slice(0, -".tofu.json".length)}`,
      precedence: 2,
    };
  }
  return {
    key: `json\0${path.slice(0, -".tf.json".length)}`,
    precedence: 1,
  };
}

/** The targets of encryption have no effect here; the two others may. */
const ENCRYPTION_BLOCKS: HclBlockSchema = new Map([
  ["key_provider", { labels: 2 }],
  ["method", { labels: 2 }],
  ["state", { labels: 0 }],
  ["plan", { labels: 0 }],
  ["remote_state_data_sources", { labels: 0 }],
]);
/**
 * Every block type of an OpenTofu configuration file, with its label count.
 *
 * The review looks for providers, modules, resources, data sources and
 * programs. Types marked "no effect" hold none of them. A type that is not
 * listed stops the review, because OpenTofu may load something for it.
 */
const TERRAFORM_BLOCKS: HclBlockSchema = new Map([
  ["required_providers", { labels: 0 }],
  ["encryption", { labels: 0, blocks: ENCRYPTION_BLOCKS }],
  // No effect: Takosumi owns where state is kept.
  ["backend", { labels: 1 }],
  ["cloud", { labels: 0 }],
  // No effect: an argument for a provider that is declared elsewhere.
  ["provider_meta", { labels: 1 }],
]);
const CONFIGURATION_BLOCKS: HclBlockSchema = new Map([
  ["terraform", { labels: 0, blocks: TERRAFORM_BLOCKS }],
  ["provider", { labels: 1 }],
  ["module", { labels: 1 }],
  ["resource", { labels: 2, blocks: new Map([
    ["connection", { labels: 0 }],
    ["lifecycle", { labels: 0 }],
    ["provisioner", { labels: 1 }],
  ]) }],
  ["data", { labels: 2 }],
  ["ephemeral", { labels: 2 }],
  ["check", { labels: 1, blocks: new Map([
    ["data", { labels: 2 }],
    ["assert", { labels: 0 }],
  ]) }],
  ["import", { labels: 0 }],
  ["removed", { labels: 0, blocks: new Map([
    ["lifecycle", { labels: 0 }],
    ["provisioner", { labels: 1 }],
  ]) }],
  // No effect: names, values and addresses inside the configuration.
  ["variable", { labels: 1 }],
  ["locals", { labels: 0 }],
  ["output", { labels: 1 }],
  ["moved", { labels: 0 }],
  ["language", { labels: 0 }],
]);
const TERRAFORM_ARGUMENTS: ReadonlySet<string> = new Set([
  "required_version", "experiments", "language",
]);

/** What one file adds to its module, apart from module calls. */
interface ProviderUse {
  readonly declarations: ProviderDeclaration[];
  readonly requiredVersions: { path: string; constraint: string }[];
  /** Provider local names that need a declaration or an implied source. */
  readonly localNames: Set<string>;
  /** Names used for functions, for which OpenTofu implies no source. */
  readonly functionLocalNames: Set<string>;
  readonly diagnostics: OpenTofuConfigurationDiagnostic[];
}

function compileModuleDirectory(
  files: readonly OpenTofuSourceFile[],
): CompiledDirectory {
  const use: ProviderUse = {
    declarations: [],
    requiredVersions: [],
    localNames: new Set(),
    functionLocalNames: new Set(),
    diagnostics: [],
  };
  const { declarations, diagnostics } = use;
  const calls = new Map<string, OpenTofuModuleCall>();
  // One file at a time, so that only one parsed file is in memory.
  for (const file of files) {
    const read = readOpenTofuConfigurationFile(file);
    if (!read.ok) {
      diagnostics.push(unreadableFileDiagnostic(file.path, read));
      continue;
    }
    if (openTofuConfigurationFileKind(file.path) === "json") {
      diagnostics.push({
        code: "json_semantics_unsupported",
        path: file.path,
        message:
          "Provider identities are derived from JSON, but full compatibility semantics for JSON blocks are not yet classified.",
        fatal: false,
      });
    }
    collectStructureProblems(read.body, file.path, diagnostics);
    collectProviderUse(read.body, file.path, use);
    collectModuleCalls(read.body, file.path, calls, diagnostics);
  }
  const declaredLocalNames = new Set(
    declarations.map((declaration) => declaration.moduleLocalName),
  );
  for (const localName of [...use.localNames].sort(compareCodePoints)) {
    if (declaredLocalNames.has(localName)) continue;
    if (use.functionLocalNames.has(localName)) {
      diagnostics.push({
        code: "provider_usage_incomplete",
        path: files[0]?.path ?? ".",
        message: `Provider function namespace ${localName} requires an explicit required_providers declaration.`,
        fatal: true,
      });
      continue;
    }
    const source = implicitProviderSource(localName);
    if (!source) {
      diagnostics.push({
        code: "provider_usage_incomplete",
        path: files[0]?.path ?? ".",
        message: `Implicit provider ${localName} could not be mapped to an exact source.`,
        fatal: true,
      });
      continue;
    }
    declarations.push({
      path: files[0]?.path ?? ".",
      source,
      moduleLocalName: localName,
      childAliases: [],
    });
  }
  return {
    declarations,
    requiredVersions: use.requiredVersions,
    localModuleSources: [...calls.values()]
      .filter((call) => isLocalModuleSource(call.source)),
    remoteModuleSources: [...calls.values()]
      .filter((call) => !isLocalModuleSource(call.source)),
    diagnostics,
  };
}

/** Everything in a file that this review has no meaning for. */
function collectStructureProblems(
  body: HclBody,
  path: string,
  diagnostics: OpenTofuConfigurationDiagnostic[],
): void {
  const unknown = (message: string): void => {
    diagnostics.push({
      code: "block_type_unsupported", path, message, fatal: true,
    });
  };
  const inspect = (
    parent: HclBody,
    schema: HclBlockSchema,
    place: string,
  ): void => {
    for (const block of parent.blocks) {
      const known = schema.get(block.type);
      if (!known) {
        unknown(`Block type ${block.type} ${place} is not known to this review.`);
      } else if (block.labels.length !== known.labels) {
        unknown(`Block ${block.type} ${place} must have ${known.labels} labels.`);
      }
    }
  };
  for (const argument of body.attributes) {
    unknown(`Argument ${argument.name} is not known at the top of a file.`);
  }
  inspect(body, CONFIGURATION_BLOCKS, "at the top of a file");
  for (const block of body.blocks) {
    if (block.type === "check" || block.type === "removed") {
      inspect(
        block.body,
        CONFIGURATION_BLOCKS.get(block.type)!.blocks!,
        `in ${block.type}`,
      );
    }
    if (block.type !== "terraform") continue;
    inspect(block.body, TERRAFORM_BLOCKS, "in terraform");
    for (const argument of block.body.attributes) {
      if (TERRAFORM_ARGUMENTS.has(argument.name)) continue;
      unknown(`Argument ${argument.name} is not known in terraform.`);
    }
    for (const encryption of block.body.blocks) {
      if (encryption.type !== "encryption") continue;
      inspect(encryption.body, ENCRYPTION_BLOCKS, "in encryption");
      for (const part of encryption.body.blocks) {
        if (part.labels[0] !== "external") continue;
        unknown(`Encryption ${part.type} external starts a program.`);
      }
    }
  }
}

function collectProviderUse(
  body: HclBody,
  path: string,
  use: ProviderUse,
): void {
  const json = openTofuConfigurationFileKind(path) === "json";
  const incomplete = (message: string): void => {
    use.diagnostics.push({
      code: "provider_usage_incomplete", path, message, fatal: true,
    });
  };
  const consumer = (block: HclBlock): void => {
    const type = block.labels[0] ?? "<unknown>";
    const explicit = attributeValue(block.body, "provider");
    const localName = explicit
      ? providerReference(explicit, json)
      : providerLocalNameFromResourceType(type);
    if (localName) {
      use.localNames.add(localName);
    } else {
      incomplete(explicit
        ? `${block.type} ${type} has a provider reference that could not be parsed exactly.`
        : `${block.type} ${type} does not identify an exact provider local name.`);
    }
  };
  for (const block of body.blocks) {
    switch (block.type) {
      case "terraform":
        collectTerraformSettings(block.body, path, use);
        break;
      case "provider":
        if (CONFIGURATION_NAME.test(block.labels[0] ?? "")) {
          use.localNames.add(block.labels[0]!);
        } else {
          incomplete("A provider configuration local name could not be parsed exactly.");
        }
        break;
      case "resource":
      case "data":
      case "ephemeral":
        consumer(block);
        break;
      case "check":
        for (const inner of block.body.blocks) {
          if (inner.type === "data") consumer(inner);
        }
        break;
      case "import": {
        // An import needs the provider of its target, even without a resource.
        const explicit = attributeValue(block.body, "provider");
        const type = importTargetType(attributeValue(block.body, "to"), json);
        const localName = explicit
          ? providerReference(explicit, json)
          : type && providerLocalNameFromResourceType(type);
        if (localName) use.localNames.add(localName);
        else incomplete("An import target does not identify an exact provider.");
        break;
      }
    }
  }
  visitHclBodyExpressions(body, (expression) => {
    if (expression.kind !== "call") return;
    const [namespace, localName] = expression.name.split("::");
    if (namespace !== "provider" || localName === undefined) return;
    if (!CONFIGURATION_NAME.test(localName)) {
      incomplete("A provider function namespace could not be parsed exactly.");
      return;
    }
    use.localNames.add(localName);
    use.functionLocalNames.add(localName);
  });
}

function collectTerraformSettings(
  body: HclBody,
  path: string,
  use: ProviderUse,
): void {
  const version = attributeValue(body, "required_version");
  if (version?.kind === "string") {
    use.requiredVersions.push({ path, constraint: version.value });
  } else if (version) {
    use.diagnostics.push({ code: "required_version_incomplete", path,
      message: "terraform.required_version must be one static string.", fatal: true });
  }
  for (const block of body.blocks) {
    if (block.type !== "required_providers") continue;
    const incomplete = (message: string): void => {
      use.diagnostics.push({
        code: "provider_declaration_incomplete", path, message, fatal: true,
      });
    };
    if (block.body.blocks.length > 0) {
      incomplete("A required_providers entry could not be parsed exactly.");
    }
    for (const { name, expression } of block.body.attributes) {
      const declaration = providerDeclaration(name, expression, path);
      if (declaration) use.declarations.push(declaration);
      else incomplete(`Provider ${name} could not be derived exactly.`);
    }
  }
}

function providerDeclaration(
  localName: string,
  specification: HclExpression,
  path: string,
): ProviderDeclaration | undefined {
  if (!CONFIGURATION_NAME.test(localName)) return undefined;
  let source = `hashicorp/${localName}`;
  let constraint: string | undefined;
  let childAliases: readonly string[] = [];
  if (specification.kind === "string") {
    constraint = specification.value;
  } else if (specification.kind === "object") {
    const seen = new Set<string>();
    for (const { key, value } of specification.items) {
      const name = staticHclObjectKey(key);
      if (name === undefined || seen.has(name)) return undefined;
      seen.add(name);
      if (name === "configuration_aliases") {
        const aliases = configurationAliases(value, localName);
        if (!aliases) return undefined;
        childAliases = aliases;
      } else if (value.kind !== "string") {
        return undefined;
      } else if (name === "source") {
        source = value.value;
      } else if (name === "version") {
        constraint = value.value;
      } else {
        return undefined;
      }
    }
  } else {
    return undefined;
  }
  const canonical = canonicalProviderAddress(source);
  if (!canonical) return undefined;
  const version = constraint ? exactProviderVersion(constraint) : undefined;
  return {
    path,
    ...(constraint ? { constraint } : {}),
    source: canonical,
    moduleLocalName: localName,
    childAliases,
    ...(version === undefined ? {} : { version }),
  };
}

function configurationAliases(
  value: HclExpression,
  localName: string,
): readonly string[] | undefined {
  if (value.kind !== "tuple") return undefined;
  const aliases = new Set<string>();
  for (const item of value.items) {
    const reference = item.kind === "string"
      ? readHclExpression(item.value)
      : item;
    if (reference?.kind !== "traversal" || reference.root !== localName ||
      reference.steps.length !== 1) return undefined;
    const alias = reference.steps[0];
    if (typeof alias !== "string" || !CONFIGURATION_NAME.test(alias)) {
      return undefined;
    }
    aliases.add(alias);
  }
  return [...aliases].sort(compareCodePoints);
}

/** The value of an argument; a repeated one (JSON only) has no exact value. */
function attributeValue(body: HclBody, name: string): HclExpression | undefined {
  const found = body.attributes.filter((attribute) => attribute.name === name);
  return found.length > 1
    ? { kind: "operation", operands: [] }
    : found[0]?.expression;
}

/** JSON writes a reference as a string that holds the native syntax. */
function jsonReference(value: HclExpression): HclExpression | undefined {
  if (value.kind === "string") return readHclExpression(value.value);
  return value.kind === "template" && value.parts.length === 1
    ? value.parts[0]
    : undefined;
}

/** Local name of `name` or `name.alias`. */
function providerReference(
  value: HclExpression,
  json: boolean,
): string | undefined {
  const reference = json ? jsonReference(value) : value;
  const name = reference && hclReferenceRoot(reference);
  const alias = reference?.kind === "traversal" ? reference.steps : [];
  return name !== undefined && CONFIGURATION_NAME.test(name) &&
      alias.length <= 1 && alias.every((step) => typeof step === "string")
    ? name
    : undefined;
}

/** Resource type of `type.name`, also below `module.name` with any index. */
function importTargetType(
  to: HclExpression | undefined,
  json: boolean,
): string | undefined {
  const target = to && json ? jsonReference(to) : to;
  if (target?.kind !== "traversal") return undefined;
  const names = [
    target.root,
    ...target.steps.filter((step) => typeof step === "string"),
  ];
  while (names[0] === "module") names.splice(0, 2);
  return names.length === 2 ? names[0] : undefined;
}

function providerLocalNameFromResourceType(
  resourceType: string,
): string | undefined {
  const localName = resourceType.split("_", 1)[0]!;
  return CONFIGURATION_NAME.test(localName) ? localName : undefined;
}

function implicitProviderSource(localName: string): string | undefined {
  return canonicalProviderAddress(
    localName === "terraform"
      ? "terraform.io/builtin/terraform"
      : `hashicorp/${localName}`,
  );
}

function conflictingExactProviderVersionDiagnostics(
  declarations: readonly ProviderDeclaration[],
): readonly OpenTofuConfigurationDiagnostic[] {
  const bySource = new Map<string, ProviderDeclaration[]>();
  for (const declaration of declarations) {
    if (declaration.version === undefined) continue;
    bySource.set(declaration.source, [
      ...(bySource.get(declaration.source) ?? []),
      declaration,
    ]);
  }
  const diagnostics: OpenTofuConfigurationDiagnostic[] = [];
  for (const [source, entries] of bySource) {
    const versions = [...new Set(entries.map((entry) => entry.version!))]
      .sort(compareCodePoints);
    if (versions.length < 2) continue;
    const paths = [...new Set(entries.map((entry) => entry.path))]
      .sort(compareCodePoints);
    diagnostics.push({
      code: "provider_version_constraints_conflict",
      path: paths[0] ?? ".",
      message: `Provider ${source} has conflicting exact versions ${versions.join(", ")} across reachable configuration (${paths.join(", ")}).`,
      fatal: true,
    });
  }
  return diagnostics.sort(
    (left, right) =>
      compareCodePoints(left.path, right.path) ||
      compareCodePoints(left.message, right.message),
  );
}

function mergeProviderPackages(
  declarations: readonly ProviderDeclaration[],
): readonly OpenTofuProviderPackage[] {
  const exactVersionsBySource = exactProviderVersionsBySource(declarations);
  const sources = new Set(
    declarations
      .map((declaration) => declaration.source)
      .filter((source) => !isOpenTofuBuiltinProviderSource(source)),
  );
  return [...sources]
    .sort(compareCodePoints)
    .map((source) => {
      const exactVersions = exactVersionsBySource.get(source);
      const version =
        exactVersions?.size === 1 ? exactVersions.values().next().value : undefined;
      return {
        source,
        ...(version === undefined ? {} : { version }),
      };
    });
}

function mergeRootProviderRequirements(
  declarations: readonly ProviderDeclaration[],
): readonly OpenTofuRootProviderRequirement[] {
  const requirements = new Map<string, OpenTofuRootProviderRequirement>();
  for (const declaration of declarations) {
    if (isOpenTofuBuiltinProviderSource(declaration.source)) continue;
    for (const childAlias of [undefined, ...declaration.childAliases]) {
      const key = JSON.stringify([
        declaration.source,
        declaration.moduleLocalName,
        childAlias ?? null,
      ]);
      const requirement = {
        source: declaration.source,
        moduleLocalName: declaration.moduleLocalName,
        ...(childAlias === undefined ? {} : { childAlias }),
        ...(declaration.version === undefined
          ? {}
          : { version: declaration.version }),
      };
      const existing = requirements.get(key);
      if (!existing || existing.version === undefined) {
        requirements.set(key, requirement);
      }
    }
  }
  return [...requirements.values()].sort(compareRootProviderRequirements);
}

function exactProviderVersionsBySource(
  declarations: readonly ProviderDeclaration[],
): ReadonlyMap<string, Set<string>> {
  const exactVersionsBySource = new Map<string, Set<string>>();
  for (const declaration of declarations) {
    if (declaration.version === undefined) continue;
    const versions = exactVersionsBySource.get(declaration.source) ?? new Set();
    versions.add(declaration.version);
    exactVersionsBySource.set(declaration.source, versions);
  }
  return exactVersionsBySource;
}

function canonicalProviderAddress(source: string): string | undefined {
  const canonical = canonicalProviderSource(source);
  return PROVIDER_SOURCE.test(canonical) ? canonical : undefined;
}

function resolveLocalModuleDirectory(
  fromDirectory: string,
  source: string,
): string | undefined {
  const parts = [
    ...(fromDirectory === "." ? [] : fromDirectory.split("/")),
    ...source.replace(/\\/gu, "/").split("/"),
  ];
  const output: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (output.length === 0) return undefined;
      output.pop();
      continue;
    }
    output.push(part);
  }
  return output.length === 0 ? "." : output.join("/");
}

function normalizeDirectory(path: string): string {
  const normalized = path.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized.split("/").every((part) => part === "" || part === ".")
  ) {
    return ".";
  }
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new Error("selected OpenTofu module directory must stay relative");
  }
  return normalized
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

function normalizeFilePath(path: string): string {
  const normalized = path.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (
    normalized === "" ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..")
  ) {
    throw new Error("OpenTofu source file path must stay relative");
  }
  return normalized
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "." : path.slice(0, index);
}

function isLocalModuleSource(source: string): boolean {
  return source.startsWith("./") || source.startsWith("../");
}

/**
 * A compatibility requirement may carry only one proven concrete version.
 * OpenTofu accepts range/operator expressions in required_providers, but those
 * are constraints rather than the immutable version selected by init.
 */
function exactProviderVersion(constraint: string): string | undefined {
  const candidate = constraint.trim().replace(/^=\s*/u, "");
  return EXACT_PROVIDER_VERSION.test(candidate) ? candidate : undefined;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareRootProviderRequirements(
  left: OpenTofuRootProviderRequirement,
  right: OpenTofuRootProviderRequirement,
): number {
  return (
    compareCodePoints(left.source, right.source) ||
    compareCodePoints(left.moduleLocalName, right.moduleLocalName) ||
    compareCodePoints(left.childAlias ?? "", right.childAlias ?? "")
  );
}

function assertLimits(limits: OpenTofuConfigurationLimits): void {
  for (const value of [
    limits.maxFiles,
    limits.maxFileBytes,
    limits.maxTotalBytes,
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("OpenTofu configuration limits must be positive integers");
    }
  }
}

const CONFIGURATION_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const PROVIDER_SOURCE =
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9_-]+\/[a-z0-9_-]+$/u;
const EXACT_PROVIDER_VERSION =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
