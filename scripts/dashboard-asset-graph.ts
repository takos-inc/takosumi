// Only follow static imports inside Vite's flat assets directory. A missing
// dependency must fail the build even if the route that imports it is lazy.
export function dashboardAssetGraph(
  files: readonly string[],
  read: (file: string) => string,
) {
  const available = new Set(files);
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const edges = new Map<string, string[]>();

  function entryFor(pattern: RegExp): string {
    const matches = files.filter((name) => pattern.test(name));
    if (matches.length !== 1) {
      throw new Error(`Expected one dashboard chunk matching ${pattern}, found ${matches.length}`);
    }
    return matches[0]!;
  }

  function checkImports(entry: string, deferred: readonly string[]): number {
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
      let imports = edges.get(file);
      if (!imports) {
        imports = transpiler.scanImports(read(file))
          .filter((imp) => imp.kind === "import-statement" && imp.path.startsWith("./") && imp.path.endsWith(".js"))
          .map((imp) => imp.path.slice(2));
        edges.set(file, imports);
      }
      queue.push(...imports);
    }
    return seen.size;
  }

  return { entryFor, checkImports };
}
