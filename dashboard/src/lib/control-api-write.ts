/**
 * Control-plane bounded write helpers and workspace creation mutation.
 *
 * Kept separate from `control-api-core.ts` so read-only startup/shell/list
 * screens never download write-indeterminacy classification or workspace
 * creation code.
 */

import {
  controlFetch,
  withControlDeadline,
  type RequestOpts,
} from "./control-transport.ts";
import { SharedAuthSessionPreflightError } from "./shared-auth-session-preflight.ts";
import {
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  ControlApiIndeterminateError,
  type Workspace,
  type WorkspaceType,
} from "./control-api-core.ts";

export function isMutationOutcomeUnknown(error: unknown): boolean {
  // The guarded transport has not dispatched the mutation if health failed.
  if (error instanceof SharedAuthSessionPreflightError) return false;
  if (error instanceof ControlApiIndeterminateError) return true;
  if (error instanceof ControlApiError) {
    return error.status === 0 || error.status >= 500;
  }
  // `fetch` rejects with a transport error when no HTTP response was
  // observed. A definite HTTP rejection is always represented by
  // ControlApiError and is handled above.
  return true;
}

/** Bound the write and preserve a client rejection even if its body stalls. */
export async function submitBoundedControlWrite<T>(
  label: string,
  path: string,
  options: RequestOpts,
): Promise<T> {
  let responseStatus: number | undefined;
  try {
    return await withControlDeadline(label, options, (scope) =>
      controlFetch<T>(path, {
        ...options,
        ...scope,
        onResponseStatus: (status) => {
          responseStatus = status;
        },
      }),
    );
  } catch (failure) {
    throw clientRejectionOnDeadline(responseStatus, failure) ?? failure;
  }
}

export async function createWorkspace(
  input: {
    readonly handle: string;
    readonly displayName?: string;
    readonly type?: WorkspaceType;
  },
  options: Pick<RequestOpts, "beforeDispatch"> = {},
): Promise<Workspace> {
  const body = await controlFetch<{ readonly workspace: Workspace }>(
    `${BASE}/workspaces`,
    {
      ...options,
      method: "POST",
      body: {
        handle: input.handle,
        displayName: input.displayName ?? input.handle,
        type: input.type ?? "personal",
      },
    },
  );
  return body.workspace;
}
