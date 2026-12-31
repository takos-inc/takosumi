import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface PortableDashboardBuildOptions<T> {
  readonly temporaryRoot?: string;
  readonly build: (distRoot: string) => void | Promise<void>;
  readonly run: (distRoot: string) => T | Promise<T>;
}

/** Give each portable browser run its own build and always remove only that build. */
export async function withPortableDashboardBuild<T>(
  options: PortableDashboardBuildOptions<T>,
): Promise<T> {
  const tempRoot = resolve(options.temporaryRoot || tmpdir());
  const buildRoot = mkdtempSync(join(tempRoot, "takosumi-dashboard-browser-e2e-"));
  const distRoot = join(buildRoot, "dashboard-dist");
  try {
    await options.build(distRoot);
    if (!existsSync(join(distRoot, "index.html"))) {
      throw new Error("portable dashboard browser build did not produce index.html");
    }
    return await options.run(distRoot);
  } finally {
    rmSync(buildRoot, { recursive: true, force: true });
  }
}
