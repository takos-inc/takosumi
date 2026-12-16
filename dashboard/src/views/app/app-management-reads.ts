import { createEffect, createMemo, createResource, createSignal, on, onCleanup } from "solid-js";
import {
  type CapsuleAppView, ControlApiError, resetAppOwnershipCache,
} from "../../lib/control-api-core.ts";
import {
  type CapsuleAppReadOptions, getCapsuleApp,
} from "../../lib/control-api-app-view.ts";
import {
  getCapsuleConfigurationContext,
} from "../../lib/control-api-apps-read.ts";
import { createLastGoodValue, readyOrUndefined } from "../../lib/resource-read.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { forgetLoadedAppHistory } from "./app-history-reset.ts";

type AppConfigurationContext = Awaited<ReturnType<typeof getCapsuleConfigurationContext>>;
export type AppReadTrigger = AbortSignal | CapsuleAppReadOptions;
type ScopedAppView = {
  readonly value: CapsuleAppView;
  readonly isCurrent: () => boolean;
};

export function isAppReadRefusal(error: unknown): error is ControlApiError {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

export type AppManagementReads = ReturnType<typeof createAppManagementReads>;

/**
 * Start both reads inside the authenticated, app-keyed route while the
 * management view downloads. They live only as long as that route. Never
 * start reads from a link preload or carry values into another account.
 */
export function createAppManagementReads(props: {
  readonly capsuleId: string;
  readonly principalId: string;
  readonly accountId: string;
  readonly routeIsCurrent: () => boolean;
}) {
  let disposed = false;
  let accessEpoch = 0;
  onCleanup(() => { disposed = true; });
  const capsuleId = () => props.capsuleId;
  const readOptions = (id: string, trigger?: AppReadTrigger | boolean) => {
    const options = trigger instanceof AbortSignal ? { signal: trigger } :
      typeof trigger === "object" ? trigger : {};
    const epoch = accessEpoch;
    const account = props.accountId;
    const principal = props.principalId;
    const sessionIsCurrent = currentSessionCheck();
    const routeIsCurrent = props.routeIsCurrent;
    // The incoming page's first reads can run during a router transition,
    // before the router commits the new path to browser history.
    const entryPath = trigger === false && routeIsCurrent && !routeIsCurrent() ? window.location.pathname : undefined;
    return {
      ...options,
      isCurrent: () => !disposed && accessEpoch === epoch && capsuleId() === id &&
        account === props.accountId && principal === props.principalId && sessionIsCurrent() &&
        (!routeIsCurrent || routeIsCurrent() ||
          (entryPath !== undefined && entryPath === window.location.pathname)) &&
        (options.isCurrent?.() ?? true),
    };
  };

  const [context, { refetch: refetchContext }] = createResource<AppConfigurationContext, string, AppReadTrigger>(
    capsuleId,
    (id, { refetching }) => getCapsuleConfigurationContext(id, {
      ...readOptions(id, refetching), reuseRecentSharedAuthProbe: !refetching,
    }),
  );
  const appViewSource = createMemo(() => ({ id: capsuleId(), account: props.accountId, principal: props.principalId }));
  const [appView, { refetch: refetchAppView }] = createResource<ScopedAppView, ReturnType<typeof appViewSource>, AppReadTrigger>(
    appViewSource,
    async ({ id }, { refetching }) => {
      const options = readOptions(id, refetching);
      const { isCurrent } = readOptions(id, false);
      if (!refetching) Object.assign(options, { reuseRecentSharedAuthProbe: true });
      return { value: await getCapsuleApp(id, options), isCurrent };
    },
  );
  const refetchApp = async (trigger?: AppReadTrigger) => (await refetchAppView(trigger))?.value;
  // Retain a view through transport failures while the app is still readable.
  const contextLatest = createLastGoodValue(context, (value) => value.capsule.id === capsuleId(),
    (error) => !isAppReadRefusal(error));
  const appProjection = createLastGoodValue(appView, (view) => view.isCurrent(),
    (error) => !isAppReadRefusal(error));
  const app = () => appProjection()?.value;
  const [refusal, setRefusal] = createSignal<ControlApiError>();
  const [retrying, setRetrying] = createSignal(false);
  const resourceRefusal = () => isAppReadRefusal(context.error) ? context.error :
    isAppReadRefusal(appView.error) ? appView.error : undefined;
  createEffect(on(resourceRefusal, (error) => {
    if (!error || refusal()) return;
    accessEpoch += 1;
    forgetLoadedAppHistory(capsuleId());
    resetAppOwnershipCache();
    setRefusal(error);
  }));

  const retryAppReads = async () => {
    if (retrying()) return;
    const id = capsuleId();
    const options = readOptions(id, { cache: "no-store" });
    setRetrying(true);
    try {
      const [freshContext, freshApp] = await Promise.all([refetchContext(options), refetchApp(options)]);
      if (options.isCurrent() && freshContext?.capsule.id === id && freshApp?.capsuleId === id &&
        freshContext.capsule.workspaceId === freshApp.workspaceId &&
        freshContext === readyOrUndefined(context) && freshApp === readyOrUndefined(appView)?.value) {
        if (refusal()) resetAppOwnershipCache();
        setRefusal(undefined);
      }
    } finally {
      if (!disposed) setRetrying(false);
    }
  };

  const loadError = () => resourceRefusal() ?? refusal() ??
    (contextLatest() ? undefined : context.error) ?? (app() ? undefined : appView.error);
  return {
    readOptions, context, contextLatest, refetchContext, appView, app, refetchApp,
    loadError, retrying, retryAppReads,
  };
}
