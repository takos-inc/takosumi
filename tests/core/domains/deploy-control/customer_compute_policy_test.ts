import { expect, test } from "bun:test";
import type { CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import type { PolicyConfig } from "takosumi-contract/install-configs";
import type { SourceSnapshot } from "takosumi-contract/sources";
import {
  applyOperatorProviderPolicyCeiling,
  evaluateCompatibilityReportAgainstPolicy,
  policyForTrustedCustomerCompute,
  validCustomerComputeCommands,
} from "../../../../core/domains/deploy-control/provider_policy.ts";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";

const ceiling = { forbidLocalExec: true } as const;
const report = {
  id: "report_customer_commands", sourceId: "source_1", sourceSnapshotId: "snapshot_1",
  modulePath: ".", level: "ready", findings: [], providerPackages: [],
  rootProviderRequirements: [], resources: [],
  dataSources: [{ type: "external", allowed: true }, { type: "aws_caller_identity", allowed: true }],
  provisioners: [{ type: "local-exec", allowed: true }],
  rootModuleVariables: [], rootModuleOutputs: [], createdAt: "2026-12-26T00:00:00.000Z",
} satisfies CapsuleCompatibilityReport;

test("command consent requires trusted customer compute and cannot be serialized into authority", () => {
  const workspace = { customerComputeCommands: { localExec: true, externalDataSource: true } } satisfies PolicyConfig;
  const untrusted = policyForTrustedCustomerCompute(undefined, workspace, ceiling, false);
  expect(evaluateCompatibilityReportAgainstPolicy(report, untrusted, ceiling).runnable).toBe(false);
  const customer = policyForTrustedCustomerCompute(undefined, workspace, ceiling, true);
  expect(customer?.allowedProvisionerTypes).toEqual(["local-exec"]);
  expect(customer?.allowedDataSourceTypes).toEqual(["*"]);
  expect(evaluateCompatibilityReportAgainstPolicy(report, customer, ceiling).runnable).toBe(true);
  expect(evaluateCompatibilityReportAgainstPolicy(report, applyOperatorProviderPolicyCeiling(customer, ceiling), ceiling).runnable).toBe(true);
  expect(evaluateCompatibilityReportAgainstPolicy(report, customer, {
    forbidLocalExec: true, forbidLocalExecProvisioner: true,
  }).runnable).toBe(false);
  const forged = JSON.parse(JSON.stringify(customer)) as PolicyConfig;
  expect(evaluateCompatibilityReportAgainstPolicy(report, forged, ceiling).runnable).toBe(false);
  expect(evaluateCompatibilityReportAgainstPolicy(report,
    policyForTrustedCustomerCompute({ customerComputeCommands: workspace.customerComputeCommands }, undefined, ceiling, true),
    ceiling).runnable).toBe(false);
});

test("separate consent and explicit InstallConfig type restrictions stay narrow", () => {
  const externalOnly = policyForTrustedCustomerCompute(undefined,
    { customerComputeCommands: { externalDataSource: true } }, ceiling, true);
  expect(evaluateCompatibilityReportAgainstPolicy(report, externalOnly, ceiling).runnable).toBe(false);
  expect(evaluateCompatibilityReportAgainstPolicy({ ...report, provisioners: [] }, externalOnly, ceiling).runnable).toBe(true);
  const restricted = policyForTrustedCustomerCompute({
    allowedProvisionerTypes: ["remote-exec"], allowedDataSourceTypes: ["aws_caller_identity"],
  }, { customerComputeCommands: { localExec: true, externalDataSource: true } }, ceiling, true);
  expect(restricted?.allowedProvisionerTypes).toEqual(["remote-exec"]);
  expect(restricted?.allowedDataSourceTypes).toEqual(["aws_caller_identity"]);
  expect(evaluateCompatibilityReportAgainstPolicy(report, restricted, ceiling).runnable).toBe(false);
});

test("analyzer allows consented commands and preserves ordinary data sources", () => {
  const policy = policyForTrustedCustomerCompute(undefined,
    { customerComputeCommands: { localExec: true, externalDataSource: true } }, ceiling, true);
  const analysis = analyzeOpenTofuCapsuleFiles({
    sourceId: "source_1", sourceSnapshot: { id: "snapshot_1", path: "." } as SourceSnapshot,
    files: [{ path: "main.tf", text: 'data "external" "cmd" { program = ["echo", "ok"] }\ndata "aws_caller_identity" "me" {}\nresource "terraform_data" "x" {\n  provisioner "local-exec" { command = "echo ok" }\n}' }],
    policy, forbidLocalExecProvisioner: false, forbidExternalDataSource: false,
  });
  expect(analysis.dataSources).toEqual([{ type: "aws_caller_identity", allowed: true }, { type: "external", allowed: true }]);
  expect(analysis.provisioners).toEqual([{ type: "local-exec", allowed: true }]);
});

test("malformed consent never grants commands", () => {
  for (const value of [null, [], { localExec: "true" }, { externalDataSource: 1 }, { localExec: true, extra: true }]) {
    expect(validCustomerComputeCommands(value)).toBe(false);
    const policy = policyForTrustedCustomerCompute(undefined,
      { customerComputeCommands: value as PolicyConfig["customerComputeCommands"] }, ceiling, true);
    expect(evaluateCompatibilityReportAgainstPolicy(report, policy, ceiling).runnable).toBe(false);
  }
});
