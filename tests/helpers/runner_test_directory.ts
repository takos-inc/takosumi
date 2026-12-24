import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";

// Only opt in small disposable handoff files and synthetic receipts.
// The Runner executable, dependency cache and builds stay in the checkout.
// Each caller creates its own private subdirectory and owns cleanup.
export function runnerTestDirectory(): string {
  const root = process.env.TAKOSUMI_TEST_RUNNER_TMPDIR ?? tmpdir();
  if (!isAbsolute(root)) throw new Error("Runner test scratch must be an absolute path");
  return root;
}
