/**
 * Lightweight control-plane client for reading a single installed app view
 * (`GET /api/v1/capsules/:id/app`).
 *
 * Kept independent of `control-api-apps-read.ts`, `control-api-install.ts`,
 * `git-plan-reconcile.ts`, and `takosumi-contract` so Home (`/`), App launch
 * shortcuts, and `/new` review recovery never pull heavier inventory, source,
 * or plan-reconciliation modules.
 */

import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
} from "./control-transport.ts";
import {
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  isRecord,
  type CapsuleAppView,
} from "./control-api-core.ts";

/** The view kind this dashboard build understands. */
const CAPSULE_APP_VIEW_KIND = "takosumi.capsule-app@v1";

const TRANSIENT_RETRY_MAX_READS = 4;
const TRANSIENT_RETRY_FLOOR_MS = 250;
const TRANSIENT_RETRY_CEILING_MS = 2_000;

function transientRetryDelayMs(attempt: number): number {
  const growth = 2 ** Math.min(16, Math.max(0, attempt - 1));
  const target = Math.min(
    TRANSIENT_RETRY_CEILING_MS,
    TRANSIENT_RETRY_FLOOR_MS * growth,
  );
  if (target <= TRANSIENT_RETRY_FLOOR_MS) return TRANSIENT_RETRY_FLOOR_MS;
  return Math.round(
    TRANSIENT_RETRY_FLOOR_MS +
      Math.random() * (target - TRANSIENT_RETRY_FLOOR_MS),
  );
}

async function retryTransientAppRead<T>(
  scope: ControlReadScope,
  read: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    try {
      return await read();
    } catch (failure) {
      throwIfAborted(scope.signal);
      throwIfReadRetired(scope);
      const transient = failure instanceof ControlApiError
        ? failure.status === 0 || failure.status >= 500
        : failure instanceof TypeError;
      if (!transient || attempt === TRANSIENT_RETRY_MAX_READS) throw failure;
    }
    const delayMs = transientRetryDelayMs(attempt);
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        scope.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      scope.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/** Scope and optional retry policy for one installed app projection read. */
export type CapsuleAppReadOptions = ControlReadScope & {
  readonly workspaceId?: string;
  readonly retryTransient?: true;
  readonly reuseRecentSharedAuthProbe?: boolean;
};

/** Reads the server-computed view of one installed app. */
export async function getCapsuleApp(
  capsuleId: string,
  options: CapsuleAppReadOptions = {},
): Promise<CapsuleAppView> {
  let responseStatus: number | undefined;
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/app`;
  const read = async (
    scope: ControlReadScope,
    reuseRecentSharedAuthProbe?: boolean,
  ) => {
    const body = await controlFetch<{ app?: CapsuleAppView }>(path, {
      ...scope,
      ...(reuseRecentSharedAuthProbe
        ? { reuseRecentSharedAuthProbe: true }
        : {}),
      onResponseStatus: (status) => {
        if (status === 403 || status === 404) responseStatus = status;
      },
    });
    if (!body) {
      throw new ControlApiError(
        502,
        "invalid_capsule_app_response",
        "App read returned an invalid response.",
      );
    }
    return body;
  };
  const baseScope: ControlReadScope = {
    signal: options.signal,
    cache: options.cache,
    isCurrent: options.isCurrent,
  };
  const body = await withControlDeadline("App read", baseScope, async (scope) => {
    if (!options.retryTransient) {
      return await read(scope, options.reuseRecentSharedAuthProbe);
    }
    return await retryTransientAppRead(scope, () =>
      read({ ...scope, cache: "no-store" }),
    );
  }).catch((failure: unknown) => {
    throwIfReadRetired({ signal: undefined, ...options });
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  });
  throwIfReadRetired({ signal: undefined, ...options });
  const app = body.app;
  if (
    !isRecord(app) ||
    app.kind !== CAPSULE_APP_VIEW_KIND ||
    app.capsuleId !== capsuleId ||
    (options.workspaceId !== undefined &&
      app.workspaceId !== options.workspaceId) ||
    (app.viewerRole !== undefined &&
      app.viewerRole !== null &&
      app.viewerRole !== "owner" &&
      app.viewerRole !== "member") ||
    typeof app.state !== "string" ||
    typeof app.primaryAction !== "string" ||
    !Array.isArray(app.problems) ||
    !Array.isArray(app.screens) ||
    !isRecord(app.version) ||
    !isRecord(app.progress) ||
    !isRecord(app.uninstall)
  ) {
    throw new ControlApiError(
      502,
      "invalid_capsule_app_response",
      "App read returned an invalid response.",
    );
  }
  return app;
}
