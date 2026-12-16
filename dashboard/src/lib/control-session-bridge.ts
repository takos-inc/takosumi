/**
 * Zero-dependency coordination bridge between the lightweight `session.ts`
 * bootstrap chunk and lazily loaded control-plane projection caches.
 *
 * Keeping this bridge free of runtime imports from `control-api.ts`,
 * `workspace-list.ts`, `notifications.ts`, `capsule-list.ts`, and
 * `install-config-list.ts` keeps the signed-in `session-*.js` preload bundle
 * small while preserving identical reset and priming semantics even if a
 * projection module loads after the initial session probe resolves.
 */
import type { Workspace } from "./control-api.ts";
import { runSessionResetListeners } from "./session-reset.ts";

type WorkspaceListPrimer = (
  workspaces: readonly Workspace[],
  primedAt?: number,
) => void;
type NotificationSubjectConsumer = (subject: string | undefined) => void;

const resetListeners = new Set<() => void>();
const connectionMutationListeners = new Set<() => void>();
let bridgeSessionEpoch = 0;

let workspaceListPrimer: WorkspaceListPrimer | undefined;
let pendingPrimedWorkspaces:
  | {
      readonly epoch: number;
      readonly workspaces: readonly Workspace[];
      readonly primedAt: number;
    }
  | undefined;

let notificationSubjectConsumer: NotificationSubjectConsumer | undefined;
let pendingNotificationSubject:
  | {
      readonly epoch: number;
      readonly subject: string | undefined;
    }
  | undefined;

/** Subscribe a lazily loaded cache to session clears and control 401 resets. */
export function registerControlSessionReset(fn: () => void): () => void {
  resetListeners.add(fn);
  return () => {
    resetListeners.delete(fn);
  };
}

/** Discard buffered session handoffs and notify every registered projection cache. */
export function runControlSessionResets(): void {
  bridgeSessionEpoch += 1;
  pendingPrimedWorkspaces = undefined;
  pendingNotificationSubject = undefined;
  for (const reset of [...resetListeners]) {
    reset();
  }
  runSessionResetListeners();
}

/** Subscribe a lazily loaded cache to connection write mutations. */
export function registerConnectionMutationReset(fn: () => void): () => void {
  connectionMutationListeners.add(fn);
  return () => {
    connectionMutationListeners.delete(fn);
  };
}

/** Invalidate registered connection caches immediately before a connection write dispatches. */
export function notifyConnectionMutated(): void {
  for (const reset of [...connectionMutationListeners]) {
    reset();
  }
}

/** Connect `workspace-list.ts` and replay any same-epoch workspaces primed early. */
export function registerWorkspaceListPrimer(fn: WorkspaceListPrimer): () => void {
  workspaceListPrimer = fn;
  if (
    pendingPrimedWorkspaces &&
    pendingPrimedWorkspaces.epoch === bridgeSessionEpoch
  ) {
    const pending = pendingPrimedWorkspaces;
    pendingPrimedWorkspaces = undefined;
    fn(pending.workspaces, pending.primedAt);
  }
  return () => {
    if (workspaceListPrimer === fn) workspaceListPrimer = undefined;
  };
}

/** Forward bootstrapped workspaces immediately or buffer them for lazy hydration. */
export function primeWorkspaceListCacheFromSession(
  workspaces: readonly Workspace[],
): void {
  if (workspaceListPrimer) {
    pendingPrimedWorkspaces = undefined;
    workspaceListPrimer(workspaces);
    return;
  }
  pendingPrimedWorkspaces = {
    epoch: bridgeSessionEpoch,
    workspaces,
    primedAt: Date.now(),
  };
}

/** Connect `notifications.ts` and replay any same-epoch subject observed early. */
export function registerNotificationSubjectConsumer(
  fn: NotificationSubjectConsumer,
): () => void {
  notificationSubjectConsumer = fn;
  if (
    pendingNotificationSubject &&
    pendingNotificationSubject.epoch === bridgeSessionEpoch
  ) {
    const pending = pendingNotificationSubject;
    pendingNotificationSubject = undefined;
    fn(pending.subject);
  }
  return () => {
    if (notificationSubjectConsumer === fn) {
      notificationSubjectConsumer = undefined;
    }
  };
}

/** Forward the current account subject immediately or buffer it for lazy hydration. */
export function setNotificationSubjectFromSession(
  subject: string | undefined,
): void {
  if (notificationSubjectConsumer) {
    pendingNotificationSubject = undefined;
    notificationSubjectConsumer(subject);
    return;
  }
  pendingNotificationSubject = {
    epoch: bridgeSessionEpoch,
    subject,
  };
}
