import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { providerVersionMeetsRuntimeInputFloor } from "../../contract/credential-recipes.ts";
import { isOpenTofuBuiltinProviderSource } from "../../contract/provider-env-rules.ts";
import { providerConfigSnapshot } from "./provider-config-schema.ts";

const exec = promisify(execFile);
const runDocker = async (args: string[]) => {
  try {
    return (await exec("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
      env: { PATH: process.env.PATH }, timeout: 120_000, maxBuffer: 1024 * 1024,
    })).stdout;
  } catch {
    // Do not echo provider diagnostics, environment, or partial JSON.
    throw new Error("Offline provider schema collection failed. Check the local image, mirror package and exact version.");
  }
};

// Executed in an empty tmpfs in a trusted, immutable Runner image. No repo,
// account credentials, Docker socket, provider cache or host directories.
const collect = String.raw`
const [source, version] = process.argv.slice(1);
const mirror = "/opt/opentofu/provider-mirror";
async function tofu(...args) {
  const child = Bun.spawn(["/usr/local/bin/tofu", ...args], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const text = await new Response(child.stdout).text();
  if (await child.exited !== 0) process.exit(11);
  return text;
}
await Bun.write("tofu.rc", 'provider_installation {\n  filesystem_mirror {\n    path = "' + mirror + '"\n  }\n}\n');
const platform = JSON.parse(await tofu("version", "-json")).platform;
const archive = (await Bun.file(mirror + "/" + source + "/" + version + ".json").json()).archives[platform];
const digest = archive.hashes.find(value => /^zh:[a-f0-9]{64}$/.test(value));
if (!digest || archive.url !== "terraform-provider-" + source.split("/")[2] + "_" + version + "_" + platform + ".zip") process.exit(12);
const hasher = new Bun.CryptoHasher("sha256");
for await (const chunk of Bun.file(mirror + "/" + source + "/" + archive.url).stream()) hasher.update(chunk);
if ("zh:" + hasher.digest("hex") !== digest) process.exit(12);
await Bun.write("main.tf.json", JSON.stringify({
  terraform: { required_providers: { target: { source, version: "= " + version } } },
}));
await Bun.write(".terraform.lock.hcl", 'provider "' + source + '" {\n  version = "' + version +
  '"\n  constraints = "' + version + '"\n  hashes = ["' + digest + '"]\n}\n');
// init verifies the archive against zh: and adds h1: for the extracted files.
await tofu("init", "-input=false", "-backend=false", "-no-color");
const lock = await Bun.file(".terraform.lock.hcl").text();
if (!lock.includes(digest) || !lock.includes("h1:")) process.exit(14);
const selected = JSON.parse(await tofu("version", "-json")).provider_selections;
if (Object.keys(selected).length !== 1 || selected[source] !== version) process.exit(13);
const schema = JSON.parse(await tofu("providers", "schema", "-json"));
const block = schema.provider_schemas[source].provider.block;
const attributes = Object.create(null);
for (const [name, field] of Object.entries(block.attributes ?? {})) {
  const {type, optional, required, sensitive, computed, write_only, deprecated, nested_type} = field;
  if (typeof type !== "string" || nested_type !== undefined) continue;
  attributes[name] = { type, optional, required, sensitive, computed, write_only, deprecated };
}
console.log(JSON.stringify({selected, platform, digest, format_version: schema.format_version,
  provider_schemas: { [source]: {provider: {block: {attributes}}} } }));
`;

export async function collectMirrorSnapshot(
  source: string, version: string, image: string, docker = runDocker,
) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || source.length > 255 || version.length > 128 ||
      !/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9_-]+\/[a-z0-9_-]+$/.test(source) ||
      source.includes("..") || isOpenTofuBuiltinProviderSource(source) ||
      !providerVersionMeetsRuntimeInputFloor(version, version)) {
    throw new Error("Expected a canonical provider address, exact release and immutable local image ID");
  }
  const raw = await docker([
    "run", "--rm", "--pull=never", "--network=none", "--user=bun", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--pids-limit=128", "--memory=1g", "--cpus=1", "--log-driver=none",
    "--tmpfs=/tmp:rw,exec,nosuid,nodev,size=512m", "--workdir=/tmp", "--entrypoint=/usr/bin/env", image,
    "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/tmp", "TF_CLI_CONFIG_FILE=/tmp/tofu.rc",
    "CHECKPOINT_DISABLE=1", "/usr/bin/timeout", "-k", "3", "90", "/usr/local/bin/bun", "-e", collect, source, version,
  ]);
  let result;
  try { result = JSON.parse(raw); } catch { throw new Error("Invalid schema collection response"); }
  if (!result?.selected || Object.keys(result.selected).length !== 1 || result.selected[source] !== version ||
      typeof result.digest !== "string" || !/^zh:[a-f0-9]{64}$/.test(result.digest) ||
      typeof result.platform !== "string" || !/^linux_[a-z0-9]+$/.test(result.platform)) {
    throw new Error("Provider package identity mismatch");
  }
  return { ...providerConfigSnapshot(result, source, version),
    package: { image, platform: result.platform, digest: result.digest } };
}
