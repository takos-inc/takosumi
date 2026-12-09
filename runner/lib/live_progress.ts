// runner/lib/live_progress.ts
//
// Bounded, secret-redacted, strict-allowlist OpenTofu live progress tracker.
//
// Only sanitized execution phase markers and structured OpenTofu CLI progress
// lines (`<address>: Creating...`, `Still creating...`, `Creation complete...`,
// `Plan: ...`, `Apply complete! ...`, etc.) are admitted into the ring buffer.
// Raw provider error dumps, HCL snippets, variable values, sensitive outputs,
// and opaque `[id=...]` tokens are NEVER recorded.
import { redactRunnerOutput } from "./redaction.ts";

const MAX_ACTIVE_RUNS = 32;
const MAX_LINES_PER_RUN = 200;
const HEAD_LINES_RETAINED = 20;
const MAX_LINE_CHARS = 240;
const MAX_RAW_LINE_CHARS = 512;
const MAX_PRE_STRIP_LINE_CHARS = 4096;
const MAX_TOTAL_BYTES_PER_RUN = 16 * 1024;

// ANSI CSI escape sequences (defensive even when `-no-color` is passed).
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/gu;
// Strip opaque provider resource IDs (`[id=...]`) so a misbehaving provider
// can never leak credentials or private identifiers inside a progress line.
const RESOURCE_ID_BRACKET_RE = /\s+\[id=[^\]]*\]/gu;

const SAFE_OPENTOFU_PROGRESS_PATTERNS: readonly RegExp[] = [
  /^Initializing (?:the backend|provider plugins)\.{3}$/u,
  /^- (?:Finding|Installing|Installed|Using previously-installed|Reusing previous version of) [A-Za-z0-9_./-]+(?: [A-Za-z0-9_.v:+-]+){0,6}\.{0,3}$/u,
  /^OpenTofu has been successfully initialized!$/u,
  /^[A-Za-z0-9_-]+(?:\[[A-Za-z0-9_."':/-]+\])?(?:\.[A-Za-z0-9_-]+(?:\[[A-Za-z0-9_."':/-]+\])?)*: (?:Refreshing state\.{3}|Reading\.{3}|Read complete after [0-9a-zA-Z.]+|Creating\.{3}|Still creating\.{3} \[[0-9a-zA-Z.]+ elapsed\]|Creation complete after [0-9a-zA-Z.]+|Modifying\.{3}|Still modifying\.{3} \[[0-9a-zA-Z.]+ elapsed\]|Modifications complete after [0-9a-zA-Z.]+|Destroying\.{3}|Still destroying\.{3} \[[0-9a-zA-Z.]+ elapsed\]|Destruction complete after [0-9a-zA-Z.]+)$/u,
  /^Plan: \d+ to add, \d+ to change, \d+ to destroy\.$/u,
  /^No changes\. Your infrastructure matches the configuration\.$/u,
  /^(?:Apply|Destroy) complete! Resources: \d+ added, \d+ changed, \d+ destroyed\.$/u,
];

interface RunProgressBuffer {
  readonly lines: string[];
  bytes: number;
}

const activeRuns = new Map<string, RunProgressBuffer>();

/**
 * Redacts and filters one OpenTofu stdout/stderr line through the strict
 * progress-line allowlist. Returns `undefined` for non-progress or unsafe lines.
 */
export function sanitizeOpenTofuProgressLine(
  rawLine: string,
  redactionValues: readonly string[] = [],
): string | undefined {
  if (
    typeof rawLine !== "string" ||
    rawLine.length === 0 ||
    rawLine.length > MAX_PRE_STRIP_LINE_CHARS
  ) {
    return undefined;
  }
  const stripped = rawLine
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r/gu, "")
    .replace(RESOURCE_ID_BRACKET_RE, "")
    .trim();
  if (stripped.length === 0 || stripped.length > MAX_RAW_LINE_CHARS) {
    return undefined;
  }
  const redacted = redactRunnerOutput(stripped, redactionValues).trim();
  if (redacted.length === 0 || redacted.length > MAX_RAW_LINE_CHARS) {
    return undefined;
  }
  if (!SAFE_OPENTOFU_PROGRESS_PATTERNS.some((pattern) => pattern.test(redacted))) {
    return undefined;
  }
  return redacted.length > MAX_LINE_CHARS
    ? `${redacted.slice(0, MAX_LINE_CHARS - 3)}...`
    : redacted;
}

export function beginRunLiveProgress(runId: string): void {
  if (!runId) return;
  activeRuns.delete(runId);
  while (activeRuns.size >= MAX_ACTIVE_RUNS) {
    const oldest = activeRuns.keys().next().value;
    if (oldest === undefined) break;
    activeRuns.delete(oldest);
  }
  activeRuns.set(runId, { lines: [], bytes: 0 });
}

export function recordRunLiveProgressPhase(runId: string, phaseLine: string): void {
  const buffer = activeRuns.get(runId);
  if (!buffer) return;
  const clean = phaseLine.replace(/[\r\n]/gu, " ").trim().slice(0, MAX_LINE_CHARS);
  if (!clean) return;
  appendBoundedLine(buffer, clean);
}

export function recordRunLiveProgressLine(
  runId: string,
  rawLine: string,
  redactionValues: readonly string[] = [],
): void {
  const buffer = activeRuns.get(runId);
  if (!buffer) return;
  const safe = sanitizeOpenTofuProgressLine(rawLine, redactionValues);
  if (!safe) return;
  appendBoundedLine(buffer, safe);
}

export function getRunLiveProgressLines(runId: string): readonly string[] {
  const buffer = activeRuns.get(runId);
  return buffer ? [...buffer.lines] : [];
}

export function finishRunLiveProgress(runId: string): readonly string[] {
  const buffer = activeRuns.get(runId);
  activeRuns.delete(runId);
  return buffer ? [...buffer.lines] : [];
}

function appendBoundedLine(buffer: RunProgressBuffer, line: string): void {
  // Collapse consecutive identical lines (e.g. duplicate phase markers).
  if (buffer.lines[buffer.lines.length - 1] === line) return;
  const lineBytes = line.length + 1;
  if (buffer.bytes + lineBytes > MAX_TOTAL_BYTES_PER_RUN) {
    // Drop oldest tail entries after the initial header window to preserve live progress.
    while (
      buffer.lines.length > HEAD_LINES_RETAINED &&
      buffer.bytes + lineBytes > MAX_TOTAL_BYTES_PER_RUN
    ) {
      const removed = buffer.lines.splice(HEAD_LINES_RETAINED, 1)[0];
      if (removed !== undefined) buffer.bytes -= removed.length + 1;
    }
  }
  if (buffer.lines.length >= MAX_LINES_PER_RUN) {
    const removed = buffer.lines.splice(HEAD_LINES_RETAINED, 1)[0];
    if (removed !== undefined) buffer.bytes -= removed.length + 1;
  }
  if (buffer.bytes + lineBytes > MAX_TOTAL_BYTES_PER_RUN) return;
  buffer.lines.push(line);
  buffer.bytes += lineBytes;
}
