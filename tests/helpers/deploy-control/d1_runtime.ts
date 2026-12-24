import type { Miniflare, MiniflareOptions } from "miniflare";
import { isolatedWorkerRuntime } from "../isolated_workerd.ts";

export function isolatedD1Runtime(
  options: MiniflareOptions,
  storage: "database" | "database-and-bucket" = "database",
): Promise<Miniflare> {
  return isolatedWorkerRuntime(options, storage);
}
