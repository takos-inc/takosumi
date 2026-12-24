import "./RunDiagnosticsSection.css";
import { createEffect, createSignal, For, type JSX, Match, Show, Switch } from "solid-js";
import { redactString } from "takosumi-contract/redaction";
import type { Run, RunDiagnostic } from "../../lib/control-api-core.ts";
import { diagnosticSeverityLabel } from "../../lib/labels.ts";
import { fetchFailedMessage } from "../../lib/error-copy-core.ts";
import { t } from "../../i18n/index.ts";
import { Badge, Button, Skeleton } from "../../components/ui/index.ts";

export type RunDiagnosticsAccessIssueKind =
  | "connection_verification"
  | "connection_setup"
  | "connection_changed"
  | "credential_service";

function diagnosticDisplayText(value: string | undefined): string | undefined {
  if (!value || value.trim().length === 0) return undefined;
  const redacted = redactString(value);
  return redacted.length > 4_000 ? `${redacted.slice(0, 4_000)}...` : redacted;
}

function diagnosticSummaryText(diagnostic: RunDiagnostic): string | undefined {
  const summary = (diagnostic as RunDiagnostic & { readonly summary?: unknown }).summary;
  return typeof summary === "string" ? summary : undefined;
}

const CORE_PLAN_TIMING_FIELDS = [
  "preClaimPreparationMs",
  "claimMs",
  "resolveRunEnvironmentMs",
  "providerBindingResolutionMs",
  "credentialMintMs",
  "brokerBindingResolutionMs",
  "brokerPrePolicyMs",
  "brokerRuntimeInputsMs",
  "vaultMintMs",
  "credentialValidationMs",
  "postMintPolicyAuditMs",
  "dispatchPreparationMs",
  "renewalOutsideRunnerMs",
  "runnerPlanMs",
] as const;

function corePlanTimingDetail(diagnostic: RunDiagnostic): string | undefined {
  if (diagnostic.code !== "core_plan_elapsed_timings" || diagnostic.severity !== "info" ||
    diagnostic.message !== "core Plan elapsed timings (ms)" || !diagnostic.detail ||
    diagnostic.detail.length > 4_000) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnostic.detail);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Object.keys(parsed).length !== CORE_PLAN_TIMING_FIELDS.length) {
    return undefined;
  }
  // Rebuild the documented, numeric-only projection. All other details use
  // ordinary diagnostic redaction, including malformed timings.
  const fields = parsed as Record<string, unknown>;
  const durations: Record<string, number> = {};
  for (const key of CORE_PLAN_TIMING_FIELDS) {
    const duration = fields[key];
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return undefined;
    durations[key] = duration;
  }
  return JSON.stringify(durations);
}

function accessIssueDiagnostic(issue: RunDiagnosticsAccessIssueKind): {
  readonly title: string;
  readonly short: string;
  readonly detail: string;
} {
  switch (issue) {
    case "connection_verification":
      return {
        title: t("run.diagnostics.connectionVerificationRequired"),
        short: t("run.diagnostics.connectionVerificationShort"),
        detail: t("run.diagnostics.connectionVerificationDetail"),
      };
    case "connection_setup":
      return {
        title: t("run.diagnostics.connectionSetupRequired"),
        short: t("run.diagnostics.connectionSetupShort"),
        detail: t("run.diagnostics.connectionSetupDetail"),
      };
    case "connection_changed":
      return {
        title: t("run.diagnostics.connectionChanged"),
        short: t("run.diagnostics.connectionChangedShort"),
        detail: t("run.diagnostics.connectionChangedDetail"),
      };
    case "credential_service":
      return {
        title: t("run.diagnostics.credentialServiceIssue"),
        short: t("run.diagnostics.credentialServiceShort"),
        detail: t("run.diagnostics.credentialServiceDetail"),
      };
  }
}

function DiagnosticRow(props: {
  readonly diagnostic: RunDiagnostic;
  readonly classifyCode: (code: string | undefined) => RunDiagnosticsAccessIssueKind | undefined;
  readonly Pre: (props: { readonly text: string }) => JSX.Element;
}) {
  const accessIssue = () => props.classifyCode(props.diagnostic.code);
  const message = () =>
    accessIssue()
      ? accessIssueDiagnostic(accessIssue()!).short
      : (diagnosticDisplayText(props.diagnostic.message) ??
        diagnosticDisplayText(diagnosticSummaryText(props.diagnostic)) ??
        t("run.diagnostics.logs"));
  const detail = () =>
    accessIssue()
      ? accessIssueDiagnostic(accessIssue()!).detail
      : corePlanTimingDetail(props.diagnostic) ?? diagnosticDisplayText(props.diagnostic.detail);
  // A raw (code-less) runner error keeps its own newlines — the .wa-diag-msg
  // span flattens them into flowing prose. Render multi-line raw text in a
  // <pre> (THEME's .wa-pre applies white-space: pre-wrap). Classified issues
  // stay a tidy one-line span. Provider-connection causes are selected only by
  // the diagnostic's stable code and receive friendly copy above.
  const rawMultilineMessage = () =>
    !accessIssue() && /\n/u.test(message());
  return (
    <li class={`wa-diag wa-diag-${props.diagnostic.severity}`}>
      <span class="wa-diag-sev">
        {diagnosticSeverityLabel(props.diagnostic.severity)}
      </span>
      <Show
        when={rawMultilineMessage()}
        fallback={<span class="wa-diag-msg">{message()}</span>}
      >
        <props.Pre text={message()} />
      </Show>
      <Show when={detail()}>
        {(text) => <props.Pre text={text()} />}
      </Show>
    </li>
  );
}

export default function RunDiagnosticsSection(props: {
  readonly runStatus: Run["status"];
  readonly accessIssue: RunDiagnosticsAccessIssueKind | undefined;
  readonly diagnostics: readonly RunDiagnostic[];
  readonly logsInitialLoading: boolean;
  readonly logsLoading: boolean;
  readonly logsError: unknown;
  readonly hasLogData?: boolean;
  readonly onRetryLogs: (trigger?: HTMLElement) => void;
  readonly classifyCode: (code: string | undefined) => RunDiagnosticsAccessIssueKind | undefined;
  readonly Pre: (props: { readonly text: string }) => JSX.Element;
  readonly embeddedInDisclosure?: boolean;
}) {
  // Open once when a run enters `running`/`failed`, never forcibly collapsing
  // the disclosure when a running run transitions to a terminal state mid-read.
  const [detailsEl, setDetailsEl] = createSignal<HTMLDetailsElement>();
  let autoOpened = false;
  createEffect(() => {
    const el = detailsEl();
    if (!el || autoOpened) return;
    if (props.runStatus === "running" || props.runStatus === "failed") {
      autoOpened = true;
      el.open = true;
    }
  });
  const diagnosticList = () => (
    <ul class="wa-diags">
      <For each={props.diagnostics}>
        {(d) => (
          <DiagnosticRow
            diagnostic={d}
            classifyCode={props.classifyCode}
            Pre={props.Pre}
          />
        )}
      </For>
    </ul>
  );
  return (
    <>
      <Show when={!props.embeddedInDisclosure && props.accessIssue}>
        {(issue) => (
          <div class="wa-stack">
            <p class="wa-notice">
              {accessIssueDiagnostic(issue()).title}
            </p>
          </div>
        )}
      </Show>
      <Show when={props.logsError && !props.logsInitialLoading}>
        <p class="wa-error" role="alert">
          {fetchFailedMessage(props.logsError, t)}
        </p>
        <div class="wa-form-actions">
          <Button
            variant="secondary"
            size="sm"
            type="button"
            busy={props.logsLoading}
            onClick={(event) => props.onRetryLogs(event.currentTarget)}
          >
            {t("common.retry")}
          </Button>
        </div>
      </Show>
      <Switch>
        <Match when={props.logsInitialLoading}>
          <Skeleton variant="row" count={2} />
        </Match>
        <Match when={props.diagnostics.length > 0 && props.embeddedInDisclosure}>
          {diagnosticList()}
        </Match>
        <Match when={props.diagnostics.length > 0}>
          <Show
            when={
              props.runStatus === "failed" &&
              props.accessIssue === undefined
            }
          >
            <p class="wa-error">{t("run.diagnostics.failed")}</p>
          </Show>
          <details
            class="wb-disclosure"
            ref={setDetailsEl}
          >
            <summary>
              {t("run.diagnostics.logs")}{" "}
              <Badge tone="muted">
                {props.diagnostics.length}
              </Badge>
            </summary>
            {diagnosticList()}
          </details>
        </Match>
      </Switch>
    </>
  );
}
