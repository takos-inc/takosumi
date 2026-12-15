/**
 * The structured policy reasons of one Run, read from the Run itself. Used
 * where the app page names a Run without carrying it (a policy-blocked
 * problem, an open review). While the Run is still planning it is read again
 * until its policy decision exists.
 */
import { createEffect, createResource, createSignal, type JSX, onCleanup, Show } from "solid-js";
import { ControlApiError } from "../../lib/control-api-core.ts";
import { getRun } from "../../lib/control-api-runs.ts";
import { createLastGoodValue } from "../../lib/resource-read.ts";
import PolicyReasonList from "../../components/run/PolicyReasonList.tsx";
import { t } from "../../i18n/index.ts";

const PLANNING_REREAD_MS = 4_000;

function isRunAccessRefusal(error: unknown): boolean {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

export default function RunPolicyReasons(props: {
  readonly runId: string;
  readonly capsuleId: string;
  /** Say so when the reasons could not be read (a problem card needs them). */
  readonly reportLoadFailure?: boolean;
}): JSX.Element {
  let activeRequest: AbortController | undefined;
  onCleanup(() => {
    activeRequest?.abort();
    activeRequest = undefined;
  });
  const [run, { refetch }] = createResource(
    () => props.runId,
    async (id) => {
      const expectedCapsuleId = props.capsuleId;
      activeRequest?.abort();
      const controller = new AbortController();
      activeRequest = controller;
      const scope = {
        signal: controller.signal,
        isCurrent: () => !controller.signal.aborted && activeRequest === controller,
      };
      try {
        const value = await getRun(id, scope);
        if (value.id !== id || value.capsuleId !== expectedCapsuleId) {
          throw new Error(t("installStore.recoveryUnverified"));
        }
        return value;
      } finally {
        if (activeRequest === controller) activeRequest = undefined;
      }
    },
  );
  const latest = createLastGoodValue(
    run,
    (value) => value.id === props.runId && value.capsuleId === props.capsuleId,
    (error) => !isRunAccessRefusal(error),
  );
  const isDocumentHidden = () => typeof document !== "undefined" && document.hidden;
  const [hidden, setHidden] = createSignal(isDocumentHidden());
  if (typeof document !== "undefined") {
    const onVisibilityChange = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisibilityChange));
  }
  createEffect(() => {
    const value = latest();
    const loading = run.loading;
    if (!value || (value.status !== "queued" && value.status !== "running")) return;
    if (loading || hidden()) return;
    const timer = setTimeout(() => {
      if (!run.loading && !isDocumentHidden()) void refetch();
    }, PLANNING_REREAD_MS);
    onCleanup(() => clearTimeout(timer));
  });
  return (
    <>
      <PolicyReasonList reasons={latest()?.policyReasons ?? []} />
      <Show when={props.reportLoadFailure && run.error && !latest()}>
        <p class="ap-muted" role="status">{t("app.problem.reasonsLoadFailed")}</p>
      </Show>
    </>
  );
}
