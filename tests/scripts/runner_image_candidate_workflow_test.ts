import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Step = {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};

test("native Runner CI hands off one attested image without publication authority", () => {
  const workflow = Bun.YAML.parse(readFileSync(
    join(import.meta.dir, "../../.github/workflows/runner-image-proof.yml"),
    "utf8",
  )) as {
    on: Record<string, unknown>;
    jobs: Record<string, {
      "runs-on": string;
      permissions: Record<string, string>;
      steps: Step[];
    }>;
  };
  const job = workflow.jobs["prove-runner-docker"]!;
  const candidateIndex = job.steps.findIndex((step) => step.id === "candidate");
  expect(candidateIndex).toBeGreaterThanOrEqual(0);
  expect(job["runs-on"]).toBe("ubuntu-latest");
  expect(job.permissions).toEqual({
    contents: "read",
    "id-token": "write",
    attestations: "write",
  });
  expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);

  const candidate = job.steps[candidateIndex]!;
  expect(candidate.run).toContain("bun scripts/runner-image-native-candidate.ts");
  expect(candidate.run).toContain('--output-dir "$RUNNER_TEMP/runner-native-candidate"');
  expect(existsSync(join(import.meta.dir, "../../scripts/runner-image-native-candidate.ts"))).toBe(true);

  const attestIndex = job.steps.findIndex((step) => step.id === "attest");
  expect(attestIndex).toBeGreaterThan(candidateIndex);
  const attest = job.steps[attestIndex]!;
  expect(attest.uses).toMatch(/^actions\/attest@[0-9a-f]{40}$/u);
  expect(String(attest.with?.["subject-path"]).trim().split("\n")).toEqual([
    "${{ runner.temp }}/runner-native-candidate/runner-image.tar",
    "${{ runner.temp }}/runner-native-candidate/candidate.json",
  ]);
  expect(attest.with?.["push-to-registry"]).toBe(false);

  const bundleIndex = job.steps.findIndex((step) => step.id === "bundle");
  expect(bundleIndex).toBeGreaterThan(attestIndex);
  expect(job.steps[bundleIndex]!.env?.ATTESTATION_BUNDLE).toBe(
    "${{ steps.attest.outputs.bundle-path }}",
  );
  expect(job.steps[bundleIndex]!.run).toContain(
    '"$RUNNER_TEMP/runner-native-candidate/attestation.jsonl"',
  );
  const uploadIndex = job.steps.findIndex((step) => step.id === "upload");
  expect(uploadIndex).toBeGreaterThan(bundleIndex);
  const upload = job.steps[uploadIndex]!;
  expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u);
  expect(String(upload.with?.path).trim().split("\n")).toEqual([
    "${{ runner.temp }}/runner-native-candidate/runner-image.tar",
    "${{ runner.temp }}/runner-native-candidate/candidate.json",
    "${{ runner.temp }}/runner-native-candidate/attestation.jsonl",
  ]);
  expect(upload.with?.["if-no-files-found"]).toBe("error");
  expect(upload.with?.overwrite).toBe(false);
  expect(Number.isInteger(upload.with?.["retention-days"])).toBe(true);
  expect(Number(upload.with?.["retention-days"])).toBeGreaterThan(0);

  const docker = job.steps.find((step) => step.uses?.startsWith("docker/setup-docker-action@"));
  expect(docker?.with?.version).toMatch(/^v\d+\.\d+\.\d+$/u);
  expect(docker?.with?.["set-host"]).toBe(true);
  expect(JSON.parse(String(docker?.with?.["daemon-config"]))).toEqual({
    features: { "containerd-snapshotter": true },
  });
  const bun = job.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
  expect(bun?.with?.["bun-version"]).toMatch(/^\d+\.\d+\.\d+$/u);
  const cosign = job.steps.find((step) => step.uses?.startsWith("sigstore/cosign-installer@"));
  expect(cosign?.with?.["cosign-release"]).toMatch(/^v\d+\.\d+\.\d+$/u);
  for (const step of job.steps) {
    if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/u);
  }
  const commands = job.steps.map((step) => step.run ?? "").join("\n");
  expect(commands).not.toMatch(/\bwrangler\b|\bdocker\s+push\b|bun run deploy/u);
  expect(JSON.stringify(job)).not.toMatch(/secrets\.|CLOUDFLARE_API_TOKEN|APPARMOR_UNCONFINED/u);
});


test("a staging proof cannot fall through to a release build or move a release alias", () => {
  const workflow = Bun.YAML.parse(readFileSync(
    join(import.meta.dir, "../../.github/workflows/publish-runner-image.yml"), "utf8",
  )) as {
    on: { workflow_dispatch: { inputs: Record<string, { required: boolean; default?: string }> } };
    permissions: Record<string, string>;
    jobs: Record<string, {
      if?: string;
      needs?: string;
      permissions: Record<string, string>;
      steps: Step[];
    }>;
  };
  const { inputs } = workflow.on.workflow_dispatch;
  expect(inputs.destination?.default).toBe("staging");
  expect(inputs.tag?.required).toBe(true);
  expect(inputs.tag?.default).toBeUndefined();
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.publish?.if).toBe(
    "inputs.destination == 'release' && !startsWith(inputs.tag, 'staging-native-')",
  );
  const verify = workflow.jobs["verify-staging"]!;
  expect(verify.permissions).toEqual({ contents: "read", actions: "read", attestations: "read" });
  expect(verify.steps.find(step => step.id === "verify")?.run).toContain('test "$DESTINATION" = staging');
  const publish = workflow.jobs["publish-staging"]!;
  expect(publish.needs).toBe("verify-staging");
  expect(publish.steps.some(step => step.uses?.includes("checkout"))).toBe(false);
  const commands = publish.steps.map(step => step.run ?? "").join("\n");
  expect(commands).not.toMatch(/\bedge-v2\b|:sha-|docker\s+build\b|wrangler|\bbun run deploy\b/u);
  for (const gate of [
    "gh attestation verify candidate.json", "--deny-self-hosted-runners", "--signer-digest",
    "--source-digest", "sha256sum --check --strict", ".image.descriptorDigest",
  ]) {
    expect(commands.indexOf(gate)).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf(gate)).toBeLessThan(commands.indexOf("docker image load"));
  }
  expect(commands).toContain('test "$code" = 404');
  expect(commands.indexOf("MANIFEST_UNKNOWN")).toBeGreaterThan(0);
  expect(commands.indexOf("MANIFEST_UNKNOWN")).toBeLessThan(commands.indexOf("docker push"));
  expect(commands.match(/docker push\s+"\$target"/gu)).toHaveLength(1);
  expect(commands).toContain('test "$digest" = "$(jq -er \'.image.descriptorDigest\'');
  expect(commands.indexOf("RUNNER_IMAGE_REF=")).toBeGreaterThan(commands.indexOf('cmp - "$RUNNER_TEMP/manifest.json"'));
});

test("owning native candidate workflow explicitly selects a closed profile and preserves standard scheduling", () => {
  const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows/runner-image-proof.yml"), "utf8")) as {
    on: { workflow_dispatch: { inputs: { profile: { default: string; type: string; options: string[] } } } };
    jobs: Record<string, { steps: Step[] }>;
  };
  expect(workflow.on.workflow_dispatch.inputs.profile).toMatchObject({ default: "standard", type: "choice", options: ["standard", "hosted-metered-v1"] });
  const candidate = workflow.jobs["prove-runner-docker"]!.steps.find((step) => step.id === "candidate")!;
  expect(candidate.env?.RUNNER_IMAGE_PROFILE).toBe("${{ inputs.profile || 'standard' }}");
  expect(candidate.run).toContain('--profile "$RUNNER_IMAGE_PROFILE"');
});
