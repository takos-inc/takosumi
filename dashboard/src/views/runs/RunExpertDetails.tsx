import "./RunExpertDetails.css";
import { createMemo, For, Show } from "solid-js";
import type { ProviderResolution, Run, RunAuditEvent } from "../../lib/control-api-core.ts";
import { connectionNamesFromLogs, inputNamesFromLogs } from "../../lib/run-logs.ts";
import { readableProviderSourceLabel } from "../../lib/provider-labels.ts";
import type { ProviderResolutionRow } from "../../lib/run-provider-connections.ts";
import { operationLabel, policyStatusLabel, policyTone } from "../../lib/labels.ts";
import { formatDateTime, formatEpochDateTime, t } from "../../i18n/index.ts";
import {
  Badge,
  Card,
  CardHeader,
  StatusBadge,
  type Tone,
} from "../../components/ui/index.ts";
import KVList, { type KVItem } from "../../components/ui/KVList.tsx";

function providerResolutionStatusLabel(
  status: ProviderResolution["status"],
): string {
  switch (status) {
    case "resolved_provider_connection":
      return t("run.connections.statusResolved");
    case "blocked_missing_connection":
      return t("run.connections.statusMissing");
    case "blocked_policy":
      return t("run.connections.statusBlocked");
  }
}

function providerResolutionTone(status: ProviderResolution["status"]): Tone {
  switch (status) {
    case "resolved_provider_connection":
      return "ok";
    case "blocked_missing_connection":
      return "warn";
    case "blocked_policy":
      return "danger";
  }
}

function providerDisplayName(provider: string): string {
  return readableProviderSourceLabel(provider);
}

export function ProviderResolutionTable(props: {
  readonly rows: readonly ProviderResolutionRow[];
}) {
  return (
    <div class="wa-provider-resolution-list">
      <For each={props.rows}>
        {(row) => (
          <div class="wa-provider-resolution-row">
            <div>
              <span class="wa-provider-resolution-label">
                {t("run.connections.provider")}
              </span>
              <span>{providerDisplayName(row.provider)}</span>
            </div>
            <div>
              <span class="wa-provider-resolution-label">
                {t("run.connections.connection")}
              </span>
              <span>{row.connectionName ?? "-"}</span>
            </div>
            <div>
              <span class="wa-provider-resolution-label">
                {t("run.connections.status")}
              </span>
              <Badge tone={providerResolutionTone(row.status)}>
                {providerResolutionStatusLabel(row.status)}
              </Badge>
              <Show when={row.blockedReason}>
                {(reason) => <p class="muted">{reason()}</p>}
              </Show>
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

function AuditEventRow(props: { readonly event: RunAuditEvent }) {
  const eventType = () =>
    String(
      props.event.type ?? props.event.action ?? props.event.message ?? "event",
    );
  const at = () => {
    const raw = props.event.at ?? props.event.createdAt;
    if (typeof raw === "number") return formatEpochDateTime(raw);
    if (typeof raw === "string") return formatDateTime(raw);
    return "";
  };
  const detail = () => {
    const raw = props.event.detail ?? props.event.data ?? props.event.metadata;
    if (raw === undefined) return "";
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  };

  return (
    <li class="wa-audit-row">
      <div class="wa-audit-head">
        <code>{eventType()}</code>
        <Show when={at()}>
          {(value) => <span class="muted">{value()}</span>}
        </Show>
      </div>
      <Show when={detail()}>
        {(value) => (
          <details class="wb-inline-details">
            <summary>{t("run.audit.detail")}</summary>
            <pre class="wa-pre">{value()}</pre>
          </details>
        )}
      </Show>
    </li>
  );
}

function NameList(props: { readonly names: readonly string[] }) {
  return (
    <ul class="wa-list">
      <For each={props.names}>
        {(n) => (
          <li>
            <code>{n}</code>
          </li>
        )}
      </For>
    </ul>
  );
}

function supportDetailItems(r: Run): readonly KVItem[] {
  const out: KVItem[] = [
    { label: t("run.details.type"), value: operationLabel(r.type) },
    {
      label: t("run.details.policy"),
      value: r.policyStatus ? (
        <StatusBadge
          status={r.policyStatus}
          label={policyStatusLabel}
          tone={policyTone}
        />
      ) : (
        <span class="muted">-</span>
      ),
    },
  ];
  out.push({
    label: t("run.details.created"),
    value: formatDateTime(r.createdAt),
  });
  out.push({
    label: t("run.details.started"),
    value: formatDateTime(r.startedAt),
  });
  out.push({
    label: t("run.details.finished"),
    value: formatDateTime(r.finishedAt),
  });
  if (r.errorCode) {
    out.push({
      label: t("run.details.error"),
      value: <code>{r.errorCode}</code>,
    });
  }
  return out;
}

function debugDetailItems(r: Run): readonly KVItem[] {
  const out: KVItem[] = [
    { label: t("run.details.runId"), value: <code>{r.id}</code> },
  ];
  if (r.capsuleId) {
    out.push({
      label: t("run.details.capsule"),
      value: <code>{r.capsuleId}</code>,
    });
  }
  if (r.sourceSnapshotId) {
    out.push({
      label: t("run.details.sourceSnapshot"),
      value: <code>{r.sourceSnapshotId}</code>,
    });
  }
  if (r.dependencySnapshotId) {
    out.push({
      label: t("run.details.dependencySnapshot"),
      value: <code>{r.dependencySnapshotId}</code>,
    });
  }
  if (r.baseStateGeneration !== undefined) {
    out.push({
      label: t("run.details.baseGeneration"),
      value: <code>{r.baseStateGeneration}</code>,
    });
  }
  if (r.planDigest) {
    out.push({
      label: t("run.details.planDigest"),
      value: <code>{r.planDigest}</code>,
    });
  }
  return out;
}

export function RunChangesDetails(props: {
  readonly changesByAction: Readonly<Record<"create" | "update" | "delete", readonly { readonly label: string }[]>>;
}) {
  return (
    <div class="wa-change-grid">
      <For each={["create", "update", "delete"] as const}>
        {(action) => {
          const items = () => props.changesByAction[action];
          return (
            <div class="wa-change-col">
              <h2
                class="wa-change-col-title"
                style="margin:0 0 var(--tg-s-2);font-size:var(--tg-fs-sm);text-transform:uppercase;letter-spacing:0.06em;color:var(--tg-fg-muted)"
              >
                {t(`run.changes.${action}` as Parameters<typeof t>[0])}
              </h2>
              <Show
                when={items().length > 0}
                fallback={<p class="muted">{t("common.none")}</p>}
              >
                <ul>
                  <For each={items()}>
                    {(item) => (
                      <li>
                        <code>{item.label}</code>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}

export default function RunExpertDetails(props: {
  readonly run: Run;
  readonly providerRows: readonly ProviderResolutionRow[];
  readonly auditEvents: readonly RunAuditEvent[];
}) {
  const inputs = createMemo(() => inputNamesFromLogs(props.auditEvents));
  const connections = createMemo(() => connectionNamesFromLogs(props.auditEvents));
  return (
    <div class="wa-stack">
      <Card>
        <KVList items={supportDetailItems(props.run)} />
      </Card>
      <details class="wb-disclosure">
        <summary>{t("run.details.debug")}</summary>
        <Card>
          <KVList items={debugDetailItems(props.run)} />
        </Card>
      </details>
      <Card>
        <CardHeader title={t("run.inputs.title")} />
        <Show
          when={inputs().length > 0}
          fallback={<p class="muted">{t("run.inputs.empty")}</p>}
        >
          <NameList names={inputs()} />
        </Show>
      </Card>
      <Card>
        <CardHeader title={t("run.connections.title")} />
        <Show
          when={connections().length > 0 || props.providerRows.length > 0}
          fallback={<p class="muted">{t("run.connections.empty")}</p>}
        >
          <Show
            when={props.providerRows.length > 0}
            fallback={<NameList names={connections()} />}
          >
            <ProviderResolutionTable rows={props.providerRows} />
          </Show>
        </Show>
      </Card>
      <details class="wb-disclosure">
        <summary>
          {t("run.audit.title")}{" "}
          <Badge tone="muted">{props.auditEvents.length}</Badge>
        </summary>
        <Card>
          <Show
            when={props.auditEvents.length > 0}
            fallback={<p class="muted">{t("run.audit.empty")}</p>}
          >
            <ul class="wa-audit">
              <For each={props.auditEvents}>
                {(event) => <AuditEventRow event={event} />}
              </For>
            </ul>
          </Show>
        </Card>
      </details>
    </div>
  );
}
