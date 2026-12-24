import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("commercial billing transactions pagination retains rows, retries cursor, deduplicates, and guards stale scopes", async () => {
  // Match production's Solid browser condition in a separate module cache.
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--conditions=browser",
      resolve(import.meta.dir, "./commercial-billing-transactions-reactive.ts"),
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 8_000,
      killSignal: "SIGKILL",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
  expect(stderr).toContain("5 pass");
  expect(stderr).toContain("0 fail");
}, 10_000);
