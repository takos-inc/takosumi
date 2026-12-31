import { access, readFile } from "node:fs/promises";
import { expect, test } from "bun:test";

const ROOT = new URL("../../", import.meta.url);
const TOFU_RC = new URL("runner/tofu.rc", ROOT);
const RUNNER_DOCKERFILES = [
  new URL("runner/Dockerfile", ROOT),
  new URL("runner/Dockerfile.hosted-metered", ROOT),
];

async function exists(url: URL): Promise<boolean> {
  try {
    await access(url);
    return true;
  } catch {
    return false;
  }
}

test("standard and metered images bake no provider package or fixed provider list", async () => {
  for (const path of RUNNER_DOCKERFILES) {
    const dockerfile = await readFile(path, "utf8");
    expect(dockerfile).toContain(
      "ENV TF_CLI_CONFIG_FILE=/opt/opentofu/tofu.rc",
    );
    expect(dockerfile).toContain(
      "COPY runner/tofu.rc ${TF_CLI_CONFIG_FILE}",
    );
    expect(dockerfile).not.toContain("OPENTOFU_PROVIDER_MIRROR");
    expect(dockerfile).not.toContain("provider-mirror");
    expect(dockerfile).not.toContain("providers mirror");
    expect(dockerfile).not.toContain("mirror-providers.tf");
    expect(dockerfile).not.toContain("mirror-edge-v2.tf");
    expect(dockerfile).not.toContain("terraform-provider-*_linux_amd64.zip");
  }
});

test("baked tofu.rc is direct-only and provider-neutral", async () => {
  const config = await readFile(TOFU_RC, "utf8");

  expect(config).toContain("provider_installation {");
  expect(config).toContain("direct {}");
  expect(config).not.toContain("filesystem_mirror");
  expect(config).not.toContain("plugin_cache_dir");
  for (const source of [
    "registry.opentofu.org/cloudflare/cloudflare",
    "registry.opentofu.org/takos-inc/edge",
    "registry.terraform.io/tako0614/takoform",
    "registry.opentofu.org/hashicorp/aws",
  ]) {
    expect(config).not.toContain(source);
  }
});

test("fixed image-build provider configs are retired", async () => {
  expect(await exists(new URL("runner/mirror-providers.tf", ROOT))).toBe(false);
  expect(await exists(new URL("runner/mirror-edge-v2.tf", ROOT))).toBe(false);
});

test("operator-explicit readonly image remains a separate derivative", async () => {
  const dockerfile = await readFile(
    new URL("runner/Dockerfile.readonly-mirror", ROOT),
    "utf8",
  );
  expect(dockerfile).toContain("ARG RUNNER_IMAGE");
  expect(dockerfile).toContain("FROM ${RUNNER_IMAGE}");
  expect(dockerfile).toContain("/opt/opentofu/provider-mirror");
  expect(dockerfile).toContain(
    "ENV TF_CLI_CONFIG_FILE=/opt/opentofu/tofu-offline.rc",
  );
  expect(dockerfile).toContain("filesystem_mirror {");
  expect(dockerfile).not.toContain("direct {}");
});

test("runner images do not bake a writable cross-tenant provider plugin cache", async () => {
  for (const path of RUNNER_DOCKERFILES) {
    const dockerfile = await readFile(path, "utf8");
    expect(dockerfile).not.toContain("TAKOSUMI_OPENTOFU_PLUGIN_CACHE_DIR");
    expect(dockerfile).not.toContain("/tmp/takosumi-provider-cache");
    expect(dockerfile).not.toContain("TAKOSUMI_APP_ARTIFACT_CACHE_DIR");
    expect(dockerfile).not.toContain("TAKOSUMI_BUILD_CACHE_DIR");
  }
});

test("standard and metered runners pin the same OpenTofu runtime bytes", async () => {
  for (const path of RUNNER_DOCKERFILES) {
    const dockerfile = await readFile(path, "utf8");
    expect(dockerfile).toContain(
      "BUN_BASE_IMAGE=oven/bun:1@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4",
    );
    expect(dockerfile).toContain("ARG OPENTOFU_VERSION=1.12.5");
    expect(dockerfile).toContain(
      "ARG OPENTOFU_SHA256=dade9650e6b74fc7a8b986bd8717497d32f9e09cf82e479afef4977fa3085536",
    );
  }
});

test("standard and metered runners pin the Node runtime required by app CLIs", async () => {
  for (const path of RUNNER_DOCKERFILES) {
    const dockerfile = await readFile(path, "utf8");
    expect(dockerfile).toContain("ARG NODE_VERSION=24.19.0");
    expect(dockerfile).toContain(
      "ARG NODE_SHA256=14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647",
    );
    expect(dockerfile).toContain(
      'https://nodejs.org/dist/v${NODE_VERSION}/${archive}',
    );
    expect(dockerfile).toContain("sha256sum -c /tmp/node_SHA256SUM");
    expect(dockerfile).toContain("/usr/local/share/licenses/node");
    expect(dockerfile).toContain('test "$(node --version)" = "v${NODE_VERSION}"');
  }
});
