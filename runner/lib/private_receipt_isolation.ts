const PRIVATE_RECEIPT_MODE_ENV = "TAKOSUMI_RUNNER_PRIVATE_RECEIPTS";
const RUNNER_AUTH_ENV = "TAKOSUMI_RUNNER_AUTH_TOKEN";
const PR_SET_DUMPABLE = 4;
const PR_GET_DUMPABLE = 3;
export const RUNNER_PRIVATE_RECEIPT_ISOLATION_CAPABILITY =
  "takosumi.runner.private-receipt-isolation@v1";

let privateReceiptIsolationReady = false;

export class RunnerPrivateReceiptIsolationUnavailableError extends Error {
  constructor() {
    super("private Runner receipt isolation unavailable");
    this.name = "RunnerPrivateReceiptIsolationUnavailableError";
  }
}

export function runnerPrivateReceiptModeRequired(): boolean {
  const setting = Bun.env[PRIVATE_RECEIPT_MODE_ENV] ?? process.env[PRIVATE_RECEIPT_MODE_ENV];
  return typeof setting === "string" && setting.length > 0;
}

export function runnerPrivateReceiptIsolationReady(): boolean {
  return privateReceiptIsolationReady;
}

/**
 * Protect the Runner process environment from same-UID provider children. This
 * covers the Runner process only: Linux makes a process readable again at exec,
 * so a command's own environment needs the file boundary (file_boundary.ts).
 * Other OSS modes keep their existing portability; the explicit private receipt
 * mode fails closed.
 */
export async function initializeRunnerPrivateReceiptIsolation(): Promise<void> {
  const setting = Bun.env[PRIVATE_RECEIPT_MODE_ENV] ?? process.env[PRIVATE_RECEIPT_MODE_ENV];
  if (setting === undefined || setting === "") return;
  const authToken = Bun.env[RUNNER_AUTH_ENV] ?? process.env[RUNNER_AUTH_ENV];
  if (setting !== "required" || typeof authToken !== "string" || authToken.trim() === "") {
    throw new RunnerPrivateReceiptIsolationUnavailableError();
  }
  if (process.platform !== "linux") {
    throw new RunnerPrivateReceiptIsolationUnavailableError();
  }
  try {
    const { dlopen, FFIType } = await import("bun:ffi");
    const api = dlopen("libc.so.6", {
      prctl: {
        args: [FFIType.i32, FFIType.u64_fast, FFIType.u64_fast, FFIType.u64_fast, FFIType.u64_fast],
        returns: FFIType.i32,
      },
    });
    try {
      if (api.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0 ||
        api.symbols.prctl(PR_GET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) {
        throw new Error();
      }
    } finally {
      api.close();
    }
  } catch {
    throw new RunnerPrivateReceiptIsolationUnavailableError();
  }
  privateReceiptIsolationReady = true;
}
