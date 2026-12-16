// Check the just-built assets, including imports through shared chunks.
// A source test may run before Vite and see yesterday's build or no build.
const deferred = [
  "AppManageWorkspace-",
  "app-page-details-",
  "capsule-uninstall-",
  "uninstall-replacement-ready-",
  "connection-verification-",
  "app-attention-problems-",
  "run-errors-",
  "app-history-return-",
  "uninstall-review-hold-",
];

export function checkDashboardOverviewImports(
  files: readonly string[],
  read: (file: string) => string,
): void {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const available = new Set(files);
  const entryFor = (pattern: RegExp) => {
    const matches = files.filter((name) => pattern.test(name));
    if (matches.length !== 1) {
      throw new Error(`Expected one dashboard chunk matching ${pattern}, found ${matches.length}`);
    }
    return matches[0]!;
  };
  for (const pattern of [/^AppManagePage-[\w-]+\.js$/u, /^AppPage-[\w-]+\.js$/u]) {
    const entry = entryFor(pattern);
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      if (!available.has(file)) throw new Error(`Missing dashboard import ${file} from ${entry}`);
      if (deferred.some((prefix) => file.startsWith(prefix))) {
        throw new Error(`${entry} statically imports deferred chunk ${file}`);
      }
      seen.add(file);
      for (const imp of transpiler.scanImports(read(file))) {
        if (imp.kind === "import-statement" && imp.path.startsWith("./") && imp.path.endsWith(".js")) {
          queue.push(imp.path.slice(2));
        }
      }
    }
    if (seen.size < 2) throw new Error(`Incomplete dashboard import graph for ${entry}`);
  }
  const errorChunk = entryFor(/^LazySectionError-[\w-]+\.js$/u);
  if (read(errorChunk).includes("takosumi.uninstall-review-hold:")) {
    throw new Error(`${errorChunk} includes uninstall-review-hold storage`);
  }
}
