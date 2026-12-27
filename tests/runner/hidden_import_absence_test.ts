import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workspaceForRun } from "../../runner/lib/artifacts.ts";
import { runOpenTofuCommand } from "../../runner/lib/exec.ts";
import { runPlan, runReviewedPlanApply } from "../../runner/lib/plan_apply.ts";
import { resourceChangesFromPlanJson } from "../../runner/lib/plan_json_projection.ts";
import {
  selectOpenTofuToolchain,
  withSelectedOpenTofu,
} from "../../runner/lib/version_selection.ts";

const SOURCE = {
  kind: "git",
  url: "https://git.example.test/stack.git",
  commit: "a".repeat(40),
  modulePath: "infra",
} as const;

test("partial state plans the missing resource without implicit import and applies the reviewed artifact", async () => {
  const selected = await selectOpenTofuToolchain({ requirements: [] });
  const seedDir = await mkdtemp(join(tmpdir(), "takosumi-partial-state-seed-"));
  const workspaces: string[] = [];
  try {
    await writeFile(join(seedDir, "main.tf"),
      'resource "terraform_data" "recorded" { input = "recorded" }\n');
    const context = withSelectedOpenTofu({
      env: {
        PATH: "/usr/bin:/bin",
        TF_CLI_CONFIG_FILE: "/dev/null",
        TF_IN_AUTOMATION: "1",
        TF_INPUT: "0",
        CHECKPOINT_DISABLE: "1",
      },
      timeoutMs: 30_000,
    }, selected);
    const seed = async (args: string[]) => await runOpenTofuCommand(
      ["tofu", ...args], { cwd: seedDir, context },
    );
    expect((await seed(["init", "-backend=false", "-input=false", "-no-color"])).exitCode).toBe(0);
    expect((await seed(["apply", "-auto-approve", "-input=false", "-no-color"])).exitCode).toBe(0);
    const priorState = await readFile(join(seedDir, "terraform.tfstate"));

    for (const operation of ["update", "destroy"] as const) {
      const runId = `no-hidden-import-${operation}-${crypto.randomUUID()}`;
      const workspace = workspaceForRun(runId);
      workspaces.push(workspace.root);
      const moduleDir = join(workspace.sourceRoot, "infra");
      await mkdir(moduleDir, { recursive: true });
      await writeFile(join(moduleDir, "main.tf"), [
        'resource "terraform_data" "recorded" { input = "recorded" }',
        'resource "terraform_data" "missing" { input = "missing" }',
        "",
      ].join("\n"));
      await writeFile(workspace.restoredStatePath, priorState);
      const request = { planRun: { operation, source: SOURCE } };
      const result = await runPlan(runId, request);
      expect(result.status).toBe("succeeded");
      expect(result.stateReconcile).toBeUndefined();
      const changes = result.planResourceChanges as readonly {
        readonly address: string;
        readonly actions: readonly string[];
        readonly importing?: boolean;
      }[];
      expect(changes.every((change) => change.importing !== true)).toBe(true);
      if (operation === "update") {
        expect(changes.some((change) =>
          change.address === "terraform_data.missing" &&
          change.actions.includes("create"))).toBe(true);
        const applied = await runReviewedPlanApply(runId, "apply", {
          ...request,
          planArtifact: result.planArtifact,
        });
        expect(applied.status).toBe("succeeded");
        expect(applied.stateReconcile).toBeUndefined();
      } else {
        expect(changes.some((change) =>
          change.address === "terraform_data.recorded" &&
          change.actions.includes("delete"))).toBe(true);
      }
    }
  } finally {
    await Promise.all(workspaces.map((path) => rm(path, { recursive: true, force: true })));
    await rm(seedDir, { recursive: true, force: true });
  }
}, 30_000);

test("an explicit import remains visible in the Plan projection", () => {
  const changes = resourceChangesFromPlanJson(JSON.stringify({
    resource_changes: [{
      address: "terraform_data.missing",
      type: "terraform_data",
      change: {
        actions: ["no-op"],
        importing: { id: "existing-id" },
      },
    }],
  }));
  expect(changes).toEqual([{
    address: "terraform_data.missing",
    type: "terraform_data",
    actions: ["no-op"],
    importing: true,
  }]);
});

test("a moved resource retains previous-address evidence without leaking values", () => {
  expect(resourceChangesFromPlanJson(JSON.stringify({ resource_changes: [{
    address: "cloudflare_record.new", previous_address: "cloudflare_record.old",
    type: "cloudflare_record", provider_name: "registry.opentofu.org/cloudflare/cloudflare",
    change: { actions: ["create"], after: { secret: "hidden" } },
  }] }))).toEqual([{
    address: "cloudflare_record.new", type: "cloudflare_record",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    actions: ["create"], moved: true,
  }]);
});

test("a malformed plan resource is retained as unverified evidence", () => {
  expect(resourceChangesFromPlanJson(JSON.stringify({ resource_changes: [
    { address: "cloudflare_record.app", type: "cloudflare_record", change: { actions: ["create", 7] } },
  ] }))).toEqual([{ address: "cloudflare_record.app", type: "cloudflare_record", actions: [], unverified: true }]);
});
