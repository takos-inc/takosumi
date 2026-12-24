/**
 * Lazy post-apply readiness & launch surface section for `/runs/:id`.
 *
 * Mounted ONLY when `run.status === "succeeded" && run.type === "apply"` so
 * review, running, failed, and non-apply runs never download
 * `run-completed-launch.ts`, `state-version-readiness.ts`,
 * `applied-run-state-version.ts`, or `AppPhoneSection`.
 */
import {
  type Accessor,
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  ErrorBoundary,
  lazy,
  onCleanup,
  type Resource,
  Show,
  Suspense,
} from "solid-js";
import {
  type Capsule,
  ControlApiError,
  type PublicStateVersion,
  type Run,
} from "../../lib/control-api-core.ts";
import { listCapsuleActivity } from "../../lib/control-api-apps-read.ts";
import {
  stateVersionReadinessAfterApply,
  type StateVersionReadiness,
} from "../../lib/state-version-readiness.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { routeModule } from "../../lib/route-module.ts";
import type { AppHandoff } from "../../lib/app-handoff.ts";
import { Skeleton } from "../../components/ui/index.ts";
import { ensurePageMessages, t } from "../../i18n/index.ts";
import { createCompletedRunLaunch } from "./run-completed-launch.ts";

const RELEASE_ACTIVATION_POLL_MS = 3_000;
const READINESS_UNAVAILABLE_WAIT_MS = 30_000;
const READINESS_UNAVAILABLE_MAX_RETRIES = Math.floor(
  READINESS_UNAVAILABLE_WAIT_MS / RELEASE_ACTIVATION_POLL_MS,
);

const AppPhoneSection = lazy(
  routeModule(() => import("../app/AppPhoneSection.tsx"), () => ensurePageMessages("app-phone")),
);
const loadAppliedRunStateVersion = routeModule(
  () => import("../../lib/applied-run-state-version.ts"),
);

/** Pure receipt check matching `applied-run-state-version.ts` without eager chunk pull. */
export function committedStateVersionIdForApply(run: Run | undefined): string | undefined {
  const evidence = run?.executionEvidence;
  if (
    run?.type !== "apply" ||
    run.status !== "succeeded" ||
    !run.planRunId ||
    evidence?.action !== "apply" ||
    evidence.outcome !== "committed" ||
    evidence.runId !== run.id ||
    evidence.planRunId !== run.planRunId
  ) {
    return undefined;
  }
  const id = evidence.commit?.stateVersionId;
  return typeof id === "string" && id.trim().length > 0 ? id : undefined;
}

function isRunReadUnavailable(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

export interface CompletedLaunchState {
  readonly readiness: StateVersionReadiness | "historical";
  readonly launchUrl: string | undefined;
  readonly launchNotice: boolean;
  readonly reloadingLaunchSurfaces: boolean;
  readonly retryReadiness: () => unknown;
  readonly reloadLaunchSurfaces: () => Promise<void>;
}

export default function RunCompletedLaunchSection(props: {
  readonly runLatest: Accessor<Run | undefined>;
  readonly capsuleId: Accessor<string | null>;
  readonly capsule: Pick<Resource<unknown>, "loading" | "error">;
  readonly capsuleLatest: Accessor<Capsule | undefined>;
  readonly refetchCapsule: () => unknown;
  readonly pageVisible: Accessor<boolean>;
  readonly readOptions: () => {
    readonly signal: AbortSignal;
    readonly isCurrent: () => boolean;
  };
  readonly appName: Accessor<string | undefined>;
  readonly appHandoff: Accessor<AppHandoff | undefined>;
  readonly appHandoffPending: Accessor<boolean>;
  readonly onStateChange: (state: CompletedLaunchState | undefined) => void;
}) {
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    props.onStateChange(undefined);
  });

  const appliedRunStateVersionKey = createMemo(() => {
    const r = props.runLatest();
    const id = props.capsuleId();
    if (!id || !r || r.type !== "apply" || r.status !== "succeeded") {
      return undefined;
    }
    return JSON.stringify([id, r.id, r.workspaceId, r.environment, committedStateVersionIdForApply(r)]);
  });
  const [stateVersions, { refetch: refetchStateVersions }] = createResource<
    PublicStateVersion | undefined,
    string
  >(
    appliedRunStateVersionKey,
    async (key, { refetching }) => {
      const [capsuleId, runId, workspaceId, environment, stateVersionId] = JSON.parse(key) as [
        string,
        string,
        string,
        string | null,
        string | null,
      ];
      const options = { ...props.readOptions(), reuseRecentSharedAuthProbe: !refetching };
      const { readAppliedRunStateVersion } = await loadAppliedRunStateVersion();
      if (options.signal.aborted || !options.isCurrent()) {
        throw (
          options.signal.reason ??
          new DOMException("The operation was aborted", "AbortError")
        );
      }
      return await readAppliedRunStateVersion(
        {
          capsuleId,
          runId,
          workspaceId,
          environment: environment ?? undefined,
          stateVersionId: stateVersionId ?? undefined,
        },
        undefined,
        options,
      );
    },
  );
  const completedRunStateVersion = createMemo(() => {
    const r = props.runLatest();
    if (!r || r.type !== "apply" || r.status !== "succeeded") {
      return undefined;
    }
    // Use a settled read; Solid can retain the previous value while reloading.
    const version = readyOrUndefined(stateVersions);
    return version?.createdByRunId === r.id &&
      version.capsuleId === r.capsuleId &&
      version.workspaceId === r.workspaceId &&
      (r.environment === undefined || version.environment === r.environment) &&
      (committedStateVersionIdForApply(r) === undefined ||
        version.id === committedStateVersionIdForApply(r))
      ? version
      : undefined;
  });
  // Activity is useful only after this Run's StateVersion is visible. Starting
  // it then also prevents an older Activity read from authorizing a late version.
  const [activity, { refetch: refetchActivity }] = createResource<
    Awaited<ReturnType<typeof listCapsuleActivity>>,
    string
  >(
    () => {
      const r = props.runLatest();
      const version = completedRunStateVersion();
      return version &&
        r?.type === "apply" &&
        r.status === "succeeded" &&
        r.capsuleId === version.capsuleId
        ? JSON.stringify([r.capsuleId, r.id, version.id])
        : null;
    },
    (key, { refetching }) => {
      const [id, , stateVersionId] = JSON.parse(key) as [string, string, string];
      return listCapsuleActivity(id, 100, {
        ...props.readOptions(),
        stateVersionId,
        reuseRecentSharedAuthProbe: !refetching,
      });
    },
  );

  const [readinessRetryEpoch, setReadinessRetryEpoch] = createSignal(0);
  let unavailablePollStartedAt: number | undefined;
  let unavailablePollAttempts = 0;
  // Distinguish initial readiness load from background poll refetches so
  // already-resolved states (such as `"activation_pending"` or `"unavailable"`)
  // do not flip back to `"settling"` and spam `aria-live` every 3 seconds.
  const completedRunReadinessState = createMemo<{
    readonly runId: string;
    readonly retryEpoch: number;
    readonly settled: boolean;
    readonly value: StateVersionReadiness | "historical";
  }>((previous) => {
    const r = props.runLatest();
    const retryEpoch = readinessRetryEpoch();
    if (!r || r.type !== "apply" || r.status !== "succeeded") {
      return { runId: r?.id ?? "", retryEpoch, settled: false, value: "settling" };
    }
    const hasSettled =
      previous !== undefined &&
      previous.settled &&
      previous.runId === r.id &&
      previous.retryEpoch === retryEpoch;
    if (props.capsule.loading) {
      return hasSettled
        ? previous
        : { runId: r.id, retryEpoch, settled: false, value: "settling" };
    }
    const app = props.capsuleLatest();
    if (!app || app.workspaceId !== r.workspaceId) {
      return { runId: r.id, retryEpoch, settled: true, value: "unavailable" };
    }
    const version = completedRunStateVersion();
    if (
      app.status === "destroyed" ||
      (version && app.currentStateGeneration > version.generation)
    ) {
      return { runId: r.id, retryEpoch, settled: true, value: "historical" };
    }
    if (stateVersions.loading || activity.loading) {
      return hasSettled
        ? previous
        : { runId: r.id, retryEpoch, settled: false, value: "settling" };
    }
    if (stateVersions.error || activity.error) {
      return { runId: r.id, retryEpoch, settled: true, value: "unavailable" };
    }
    // Older Capsule projections can omit the StateVersion id. In either
    // case the current generation must match the one committed by this Run.
    if (
      version &&
      (app.currentStateGeneration !== version.generation ||
        (app.currentStateVersionId !== undefined &&
          app.currentStateVersionId !== version.id))
    ) {
      return { runId: r.id, retryEpoch, settled: true, value: "unavailable" };
    }
    const value = stateVersionReadinessAfterApply(
      version,
      activity.latest ?? [],
      props.capsuleId() ?? undefined,
    );
    return { runId: r.id, retryEpoch, settled: value !== "settling", value };
  });
  const completedRunReadiness = createMemo(
    (): StateVersionReadiness | "historical" => completedRunReadinessState().value,
  );
  const {
    url: completedRunLaunchUrl,
    name: completedRunLaunchName,
    notice: completedRunLaunchNotice,
    refetch: refetchCompletedRunUiSurfaces,
  } = createCompletedRunLaunch({
    runLatest: props.runLatest,
    capsuleId: props.capsuleId,
    completedRunReadiness,
    readOptions: props.readOptions,
  });

  const readinessReadRefused = () =>
    isRunReadUnavailable(props.capsule.error) ||
    isRunReadUnavailable(stateVersions.error) ||
    isRunReadUnavailable(activity.error);

  const [readinessOnline, setReadinessOnline] = createSignal(
    typeof navigator === "undefined" || navigator.onLine !== false,
  );
  if (typeof window !== "undefined") {
    const onReadinessOnline = () => setReadinessOnline(true);
    const onReadinessOffline = () => setReadinessOnline(false);
    window.addEventListener("online", onReadinessOnline);
    window.addEventListener("offline", onReadinessOffline);
    onCleanup(() => {
      window.removeEventListener("online", onReadinessOnline);
      window.removeEventListener("offline", onReadinessOffline);
    });
  }

  const refetchCompletedRunReadiness = () =>
    Promise.all([
      props.capsule.loading ? undefined : props.refetchCapsule(),
      stateVersions.loading || completedRunStateVersion()
        ? undefined
        : refetchStateVersions(),
      activity.loading || !completedRunStateVersion()
        ? undefined
        : refetchActivity(),
    ]);

  const retryCompletedRunReadiness = () => {
    unavailablePollStartedAt = undefined;
    unavailablePollAttempts = 0;
    let pending: Promise<unknown> | undefined;
    batch(() => {
      setReadinessRetryEpoch((epoch) => epoch + 1);
      pending = refetchCompletedRunReadiness();
    });
    return pending;
  };

  createEffect(() => {
    const current = props.runLatest();
    if (
      !current ||
      current.type !== "apply" ||
      current.status !== "succeeded" ||
      !props.capsuleId() ||
      !props.pageVisible()
    ) {
      return;
    }
    if (
      !readinessOnline() ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return;
    }
    readinessRetryEpoch();
    const readiness = completedRunReadiness();
    if (readiness !== "unavailable") {
      unavailablePollStartedAt = undefined;
      unavailablePollAttempts = 0;
    }
    if (
      readiness === "ready" ||
      readiness === "activation_failed" ||
      readiness === "historical"
    ) {
      return;
    }
    // Wait for in-flight reads to settle before arming the next tick; tracking
    // `.loading` also re-arms polling while readiness stays stably resolved.
    if (props.capsule.loading || stateVersions.loading || activity.loading) {
      return;
    }
    if (readiness === "unavailable") {
      if (readinessReadRefused()) return;
      const now = Date.now();
      if (unavailablePollStartedAt === undefined) unavailablePollStartedAt = now;
      if (
        unavailablePollAttempts >= READINESS_UNAVAILABLE_MAX_RETRIES ||
        now - unavailablePollStartedAt >= READINESS_UNAVAILABLE_WAIT_MS
      ) {
        return;
      }
    }
    const timer = setTimeout(() => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (readiness === "unavailable") unavailablePollAttempts += 1;
      void refetchCompletedRunReadiness();
    }, RELEASE_ACTIVATION_POLL_MS);
    onCleanup(() => clearTimeout(timer));
  });

  const [reloadingLaunchSurfaces, setReloadingLaunchSurfaces] = createSignal(false);
  let launchReloadToken = 0;
  const reloadCompletedRunUiSurfaces = async (): Promise<void> => {
    if (reloadingLaunchSurfaces()) return;
    const token = ++launchReloadToken;
    setReloadingLaunchSurfaces(true);
    try {
      await refetchCompletedRunUiSurfaces();
    } catch {
      // Notice remains shown while incomplete/errored.
    } finally {
      if (!disposed && launchReloadToken === token) {
        setReloadingLaunchSurfaces(false);
      }
    }
  };

  let lastRunId = props.runLatest()?.id;
  createEffect(() => {
    const id = props.runLatest()?.id;
    if (id === lastRunId) return;
    lastRunId = id;
    unavailablePollStartedAt = undefined;
    unavailablePollAttempts = 0;
    setReadinessRetryEpoch(0);
    launchReloadToken += 1;
    setReloadingLaunchSurfaces(false);
  });

  createEffect(() => {
    props.onStateChange({
      readiness: completedRunReadiness(),
      launchUrl: completedRunLaunchUrl(),
      launchNotice: Boolean(completedRunLaunchNotice()),
      reloadingLaunchSurfaces: reloadingLaunchSurfaces(),
      retryReadiness: retryCompletedRunReadiness,
      reloadLaunchSurfaces: reloadCompletedRunUiSurfaces,
    });
  });

  return (
    <Show when={!props.appHandoffPending()}>
      <Show
        when={
          !props.appHandoff() &&
          props.runLatest()?.status === "succeeded" &&
          props.runLatest()?.type === "apply" &&
          completedRunLaunchUrl()
        }
      >
        {(url) => (
          <ErrorBoundary
            fallback={() => {
              const id = props.capsuleId();
              return id ? (
                <a
                  class="tg-btn tg-btn-secondary"
                  href={appPageHref(id, "phone")}
                  rel="external"
                >
                  {t("app.phone.title")}
                </a>
              ) : null;
            }}
          >
            <Suspense fallback={<Skeleton variant="row" count={2} />}>
              <AppPhoneSection
                url={url()}
                appName={completedRunLaunchName() ?? props.appName() ?? ""}
              />
            </Suspense>
          </ErrorBoundary>
        )}
      </Show>
    </Show>
  );
}
