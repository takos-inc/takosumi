// runner/lib/file_boundary.ts
//
// OpenTofu evaluates an app's configuration and starts its providers under the
// Runner's own UID. File functions, templates and providers all read by path,
// so this module decides which paths exist for them. The text check in Core is
// only the early answer.
//
// Each OpenTofu command gets its own mount tree. It holds the system files and
// the files of this command, and nothing else: no /proc, no Runner files, no
// other Run. The command also loses every capability, so it cannot leave the
// tree. Linux needs user namespaces for this; the Runner checks that at start.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const MODE_ENV = "TAKOSUMI_RUNNER_FILE_BOUNDARY";
const EXTRA_PATHS_ENV = "TAKOSUMI_RUNNER_FILE_BOUNDARY_PATHS";
export const RUNNER_FILE_BOUNDARY_CAPABILITY = "takosumi.runner.file-boundary@v1";

/** Programs, libraries, DNS and TLS trust. Nothing here belongs to a Run. */
const SYSTEM_PATHS = [
  "/usr", "/bin", "/sbin", "/lib", "/lib64",
  "/etc/ssl", "/etc/pki", "/etc/ca-certificates", "/etc/ld.so.cache",
  "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/host.conf", "/etc/gai.conf",
  "/etc/services", "/etc/protocols", "/etc/localtime", "/etc/mime.types",
  "/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom",
];
/** Operator-set files that a command environment can name. */
const ENV_PATHS = [
  "HOME", "TF_CLI_CONFIG_FILE",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "REQUESTS_CA_BUNDLE",
];

// Arguments: the working directory, the visible paths, `--`, the command.
// The tree is built over /proc, so nothing of the real /proc stays visible.
// Its own directories have no read permission: a path that the command was not
// told cannot be listed. Every step is an exec, so signals reach OpenTofu.
const SETUP = `set -eu
cwd=$1; shift
mask=$(umask)
mount -t tmpfs -o mode=0311,size=64m none /proc
umask 0466
while [ "$1" != -- ]; do
  if [ ! -e "/proc$1" ]; then
    mkdir -p "/proc$(dirname "$1")"
    if [ -d "$1" ]; then mkdir "/proc$1"; else : > "/proc$1"; fi
    mount --rbind "$1" "/proc$1"
  fi
  shift
done
shift
mkdir -p /proc/tmp
umask "$mask"
exec chroot /proc env -C "$cwd" setpriv --inh-caps=-all --bounding-set=-all --no-new-privs "$@"`;

/** What the boundary must refuse, and that it started a command at all. */
const SELF_CHECK = "[ ! -e /proc/self ] && [ ! -e /etc/passwd ] && " +
  "! ls / >/dev/null 2>&1 && ! ls /tmp >/dev/null 2>&1 && echo ready";

let active = false;

export class RunnerFileBoundaryUnavailableError extends Error {
  constructor() {
    super("The Runner file boundary is required but not available");
    this.name = "RunnerFileBoundaryUnavailableError";
  }
}

export function runnerFileBoundaryActive(): boolean {
  return active;
}

function boundaryRequired(): boolean {
  const mode = Bun.env[MODE_ENV] ?? "";
  if (mode !== "" && mode !== "required") throw new RunnerFileBoundaryUnavailableError();
  return mode === "required";
}

/**
 * Runs once when the Runner process starts. A Runner that requires the boundary
 * does not start without it. Any other Runner continues and tells its operator.
 */
export async function initializeRunnerFileBoundary(): Promise<void> {
  const required = boundaryRequired();
  const support = await probeFileBoundary();
  active = support.available;
  if (support.available) return;
  console.error(
    required
      ? "The Runner file boundary is required but not available."
      : "WARNING: The Runner file boundary is not available. An app's configuration and " +
        "providers can read this Runner's files, environment and credentials. " +
        "See docs/operations/runner-sandbox-security.md.",
    { reason: support.reason },
  );
  if (required) throw new RunnerFileBoundaryUnavailableError();
}

/** Starts a real boundary with a harmless command. It reads and keeps nothing. */
export async function probeFileBoundary(): Promise<
  { readonly available: true } | { readonly available: false; readonly reason: string }
> {
  if (process.platform !== "linux") return { available: false, reason: "not Linux" };
  const home = await mkdtemp(join(tmpdir(), "takosumi-file-boundary-"));
  try {
    const { command, env } = await confine(["sh", "-c", SELF_CHECK], {
      cwd: home,
      env: { PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin", HOME: home },
      paths: [],
    });
    const child = Bun.spawnSync([...command], { cwd: home, env });
    if (child.exitCode === 0 && child.stdout.toString() === "ready\n") return { available: true };
    const reason = child.stderr.toString().split("\n").find(Boolean) ?? "self-check failed";
    return { available: false, reason: reason.slice(0, 200) };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message.slice(0, 200) : "failed" };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export interface BoundaryCommand {
  readonly command: readonly string[];
  readonly env: Record<string, string>;
  /** Removes the empty file that stood in for a Plan OpenTofu did not write. */
  release(): Promise<void>;
}

/** Returns undefined when this Runner continues without the boundary. */
export async function confineOpenTofuCommand(
  command: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    /** Files of this Run that are neither in `cwd` nor named by the command. */
    readonly paths: readonly string[];
  },
): Promise<BoundaryCommand | undefined> {
  if (active) return await confine(command, options);
  if (boundaryRequired()) throw new RunnerFileBoundaryUnavailableError();
  return undefined;
}

async function confine(
  command: readonly string[],
  options: Parameters<typeof confineOpenTofuCommand>[1],
): Promise<BoundaryCommand> {
  const home = options.env.HOME;
  if (!home || !isAbsolute(home)) throw new Error("OpenTofu command has no private HOME");
  const program = Bun.which(command[0]!, { PATH: options.env.PATH ?? "" });
  if (!program) throw new Error(`${command[0]} is not installed`);
  // A mount needs an existing file, and only `-out` names one that is new.
  const placeholders: string[] = [];
  const named = command.slice(1).map((argument) => argument.replace(/^-[a-z-]+=/u, "")).filter(isAbsolute);
  for (const path of named) {
    if (await exists(path)) continue;
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
    placeholders.push(path);
  }
  // The shared /tmp is not there. Downloads and plugin sockets use the HOME.
  const temporary = join(home, "tmp");
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  const wanted = [
    ...SYSTEM_PATHS, program, options.cwd, ...options.paths, ...named,
    ...ENV_PATHS.map((name) => options.env[name] ?? ""),
    ...(Bun.env[EXTRA_PATHS_ENV] ?? "").split(":"),
  ].filter(isAbsolute);
  const visible: string[] = [];
  // A directory comes before the paths inside it, which it then already holds.
  for (const path of [...new Set(wanted)].sort((left, right) => left.length - right.length)) {
    if (await exists(path)) visible.push(path);
  }
  return {
    command: [
      "unshare", "--user", "--map-root-user", "--mount", "sh", "-c", SETUP, "sh",
      options.cwd, ...visible, "--", program, ...command.slice(1),
    ],
    env: { ...options.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    release: async () => {
      for (const path of placeholders) {
        if ((await stat(path).catch(() => undefined))?.size === 0) await rm(path, { force: true });
      }
    },
  };
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(() => true, () => false);
}

/**
 * `bun runner/lib/file_boundary.ts` reports what this host allows, without
 * starting a Runner. It changes nothing and prints no environment value.
 */
async function reportHost(): Promise<void> {
  const text = (path: string) => readFile(path, "utf8").then((value) => value.trim(), () => "unreadable");
  const status = new Map((await text("/proc/self/status")).split("\n")
    .map((line) => line.split(/:\s*/u, 2) as [string, string]));
  // Landlock is the alternative where a host allows no user namespaces.
  const landlock = Bun.spawnSync(["sh", "-c",
    "exec setpriv --no-new-privs --landlock-access fs:read-file true"]);
  console.log(JSON.stringify({
    fileBoundary: await probeFileBoundary(),
    landlock: landlock.exitCode === 0,
    kernel: await text("/proc/sys/kernel/osrelease"),
    securityModules: await text("/sys/kernel/security/lsm"),
    maxUserNamespaces: await text("/proc/sys/user/max_user_namespaces"),
    ...Object.fromEntries(["Uid", "CapEff", "CapBnd", "NoNewPrivs", "Seccomp"]
      .map((name) => [name, status.get(name) ?? "unknown"])),
  }, null, 2));
}

if (import.meta.main) await reportHost();
