import { expect, test } from "bun:test";
import { createDockerIsolatedTask, reconcileDockerRetirement } from "../../../../deploy/node-postgres/src/docker-isolated-task.ts";

const image = "sha256:" + "a".repeat(64);
const invocation = "sha256:" + "b".repeat(64);
const name = "takosumi-task-" + "b".repeat(64);
const id = "c".repeat(64);
const other = "d".repeat(64);

function fixture() {
  const calls: string[][] = [];
  const docker = {
    calls,
    byName: id,
    byId: id,
    created: id,
    removed: id,
    startState: "running",
    state: "created",
    fields: [id, "/" + name, image, invocation],
    async command(args: string[]) {
      calls.push(args);
      switch (args[1]) {
        case "ls": return args.at(-1)?.startsWith("name=") ? docker.byName : docker.byId;
        case "create": return docker.created;
        case "inspect": return [...docker.fields, docker.state].join("|");
        case "start":
          docker.state = docker.startState;
          return id;
        case "rm": return docker.removed;
        default: throw new Error("Unexpected command");
      }
    },
  };
  return docker;
}

test("creates an offline bounded task without dispatch and retires only by exact ID", async () => {
  const docker = fixture();
  const task = await createDockerIsolatedTask(image, invocation, docker.command);
  expect(task.imageDigest).toBe(image);
  expect(typeof task.fetch).toBe("function");
  expect(docker.calls[0]).toEqual(["container", "create", "--pull=never", "--name", name,
    "--label", "takosumi.runner.invocation=" + invocation, "--network", "none", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--read-only", "--user", "bun",
    "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=512m", "--memory", "1g", "--cpus", "1",
    "--pids-limit", "128", "--env", "HOME=/tmp", image]);
  expect(docker.calls.map((args) => args[1])).toEqual(["create", "inspect", "start", "inspect"]);
  expect(docker.calls[2]).toEqual(["container", "start", id]);
  await task.retire();
  expect(docker.calls.at(-2)?.at(-1)).toBe(id);
  expect(docker.calls.at(-1)).toEqual(["container", "rm", "--force", id]);
});

test("rejects mutable or malformed digests before create and never claims a failed create", async () => {
  const docker = fixture();
  for (const bad of ["latest", image.toUpperCase(), invocation.slice(1), image + "\n"]) {
    await expect(createDockerIsolatedTask(bad, invocation, docker.command)).rejects.toThrow("digest");
    await expect(createDockerIsolatedTask(image, bad, docker.command)).rejects.toThrow("digest");
  }
  expect(docker.calls).toHaveLength(0);
  docker.created = id.slice(1);
  await expect(createDockerIsolatedTask(image, invocation, docker.command)).rejects.toThrow("ID");
  expect(docker.calls).toHaveLength(1);
  await expect(createDockerIsolatedTask(image, invocation, async (args) => {
    docker.calls.push(args);
    throw new Error("private collision details");
  })).rejects.toThrow(/^Docker task command failed$/);
  expect(docker.calls.map((args) => args[1])).toEqual(["create", "create"]);
});

test("never starts or removes an instance with mismatched identity", async () => {
  for (const [index, value] of [other, "/other", "sha256:" + other, "sha256:" + other].entries()) {
    const docker = fixture();
    docker.fields[index] = value;
    await expect(createDockerIsolatedTask(image, invocation, docker.command)).rejects.toThrow("unconfirmed");
    expect(docker.calls.map((args) => args[1])).toEqual(["create", "inspect", "inspect"]);
  }
});

test("failed start or early exit removes the verified task and hides daemon diagnostics", async () => {
  for (const state of ["error", "exited"]) {
    const docker = fixture();
    docker.startState = state;
    const command = async (args: string[]) => {
      if (args[1] === "start" && state === "error") throw new Error("private daemon details");
      return docker.command(args);
    };
    await expect(createDockerIsolatedTask(image, invocation, command)).rejects.toThrow(
      state === "error" ? /^Docker task command failed$/ : /did not start/,
    );
    expect(docker.calls.at(-1)).toEqual(["container", "rm", "--force", id]);
  }
});

test("retirement rechecks ownership and requires exact removal confirmation", async () => {
  const docker = fixture();
  const task = await createDockerIsolatedTask(image, invocation, docker.command);
  docker.fields[0] = other;
  await expect(task.retire()).rejects.toThrow("identity mismatch");
  expect(docker.calls.some((args) => args[1] === "rm")).toBe(false);
  docker.fields[0] = id;
  docker.removed = other;
  await expect(task.retire()).rejects.toThrow("removal unconfirmed");
});

test("pins the inspected ID before start and removes the task if persistence fails", async () => {
  const docker = fixture();
  const pins: string[] = [];
  const task = await createDockerIsolatedTask(image, invocation, docker.command, (value) => {
    expect(docker.calls.map((args) => args[1])).toEqual(["create", "inspect"]);
    pins.push(value);
  });
  expect(pins).toEqual([id]);
  expect(task.containerId).toBe(id);
  const failed = fixture();
  await expect(createDockerIsolatedTask(image, invocation, failed.command, () => {
    throw new Error("record unavailable");
  })).rejects.toThrow("ID recording failed");
  expect(failed.calls.map((args) => args[1])).toEqual(["create", "inspect", "inspect", "rm"]);
});

test("recovery requires confirmed absence of both the name and any pinned ID", async () => {
  const docker = fixture();
  docker.byName = "";
  expect(await reconcileDockerRetirement(image, invocation, null, docker.command)).toBe("absent");
  expect(docker.calls).toEqual([["container", "ls", "--all", "--quiet", "--no-trunc",
    "--filter", "name=^/" + name + "$"]]);
  expect(await reconcileDockerRetirement(image, invocation, id, docker.command)).toBe("unknown");
  expect(docker.calls.at(-1)?.at(-1)).toBe("id=" + id);
  docker.byId = "";
  expect(await reconcileDockerRetirement(image, invocation, id, docker.command)).toBe("absent");
  expect(await reconcileDockerRetirement(image, invocation, id, async () => {
    throw new Error("private daemon details");
  })).toBe("unknown");
});

test("recovery never adopts an unpinned, replaced or mismatched instance", async () => {
  const docker = fixture();
  for (const pin of [null, other, id.slice(1)]) {
    expect(await reconcileDockerRetirement(image, invocation, pin, docker.command)).toBe("unknown");
  }
  docker.byName = id + "\n" + other;
  expect(await reconcileDockerRetirement(image, invocation, id, docker.command)).toBe("unknown");
  docker.byName = id;
  docker.fields[3] = image;
  expect(await reconcileDockerRetirement(image, invocation, id, docker.command)).toBe("unknown");
  expect(docker.calls.some((args) => args[1] === "rm")).toBe(false);
});

test("recovery removes only the pinned verified ID with an exact acknowledgement", async () => {
  for (const ack of [id, other]) {
    const docker = fixture();
    docker.removed = ack;
    expect(await reconcileDockerRetirement(image, invocation, id, docker.command))
      .toBe(ack === id ? "removed" : "unknown");
    expect(docker.calls.map((args) => args[1])).toEqual(["ls", "inspect", "rm"]);
    expect(docker.calls.at(-1)).toEqual(["container", "rm", "--force", id]);
  }
});
