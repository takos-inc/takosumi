/**
 * Lazy-loaded row mutation actions for ConnectionsTab and ConnectionRowDetails:
 * test, confirmed revoke, and OAuth / direct-login reconnect. Keeping these
 * helpers out of cold ConnectionsTab keeps `takoform-direct-login.ts`,
 * `provider-env-rules.ts`, `confirm-dialog.ts`, and `action.tsx` off the
 * initial `/connections` bundle.
 */
import {
  type ConnectionOAuthSetup,
  type ConnectionSetupCatalog,
  type ProviderConnection,
  type TakoformV1DirectLoginStartResponse,
  revokeConnection,
  testConnection,
} from "../../../lib/control-api-connections.ts";
import { useConfirmDialog } from "../../../lib/confirm-dialog.ts";
import { friendlyError } from "../../../lib/error-copy-core.ts";
import { providerConnectionStatusLabel } from "../../../lib/labels.ts";
import { providerConnectionDisplayName } from "../../../lib/provider-connections.ts";
import { forgetConnectionsReturn } from "../../../lib/list-return-cache.ts";
import { routeModule } from "../../../lib/route-module.ts";
import type { ConnectionAppRef } from "../../../lib/connection-usage.ts";
import { locale, t } from "../../../i18n/index.ts";
import { resolveDirectLoginReconnectConfig } from "./takoform-direct-login.ts";

export type DirectLoginReconnectConfig = NonNullable<
  ReturnType<typeof resolveDirectLoginReconnectConfig>
>;

const loadOAuthPopup = routeModule(() => import("../../../lib/connection-oauth-popup.ts"));

export interface TestFailure {
  readonly message: string;
  readonly detail?: string;
}

export interface ReconnectDirectLoginPending {
  readonly connectionId: string;
  readonly started: TakoformV1DirectLoginStartResponse;
  readonly verificationUrl: string;
}

export interface ReconnectOAuthPending {
  readonly connectionId: string;
  readonly authorizationUrl: string;
  readonly popupBlocked: boolean;
  readonly detachPopupWatch: () => void;
}

export function oauthReconnectHelper(
  connection: ProviderConnection,
  catalog: ConnectionSetupCatalog | undefined,
): ConnectionOAuthSetup | undefined {
  if (connection.scope === "operator" || connection.status === "revoked") return undefined;
  const helpers = catalog?.oauthHelpers ?? [];
  const recipe = connection.credentialRecipe;
  if (!recipe) return undefined;
  return helpers.find(
    (helper) =>
      helper.credentialRecipe.id === recipe.id &&
      helper.credentialRecipe.authMode === recipe.authMode,
  );
}

export function directLoginReconnectConfig(
  connection: ProviderConnection,
  catalog: ConnectionSetupCatalog | undefined,
): DirectLoginReconnectConfig | undefined {
  return resolveDirectLoginReconnectConfig(connection, catalog?.takoformV1DirectLogin);
}

export function canReconnectConnection(
  connection: ProviderConnection,
  catalog: ConnectionSetupCatalog | undefined,
  isExpiringSoon: boolean,
): boolean {
  const needsReconnect =
    connection.status === "expired" ||
    connection.status === "error" ||
    connection.status === "pending" ||
    isExpiringSoon;
  if (!needsReconnect) return false;
  return Boolean(
    oauthReconnectHelper(connection, catalog) ||
      directLoginReconnectConfig(connection, catalog),
  );
}

export async function executeConnectionTest(options: {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly isDisposed: () => boolean;
  readonly fromUninstall: boolean;
  readonly inUninstallReturnContext: () => boolean;
  readonly lastCreatedConnectionId: () => string | null;
  readonly clearReverifiedUninstallId: (id: string) => void;
  readonly markReverifiedUninstallId: (id: string) => void;
  readonly setTestBusy: (id: string, busy: boolean) => void;
  readonly setTestError: (id: string, failure: TestFailure | null) => void;
  readonly setLastCreatedVerifiedHint: (verified: boolean) => void;
  readonly bumpConnectionListRequest: () => void;
  readonly refreshConnections: (isCurrent?: () => boolean) => Promise<void>;
  readonly refreshProviderUsage?: () => void;
}): Promise<void> {
  const { id } = options;
  options.clearReverifiedUninstallId(id);
  options.setTestBusy(id, true);
  options.setTestError(id, null);
  options.bumpConnectionListRequest();
  forgetConnectionsReturn();
  try {
    const result = await testConnection(id, {
      signal: options.signal,
      isCurrent: options.isCurrent,
    });
    forgetConnectionsReturn();
    if (!options.isCurrent()) return;
    if (result.status === "unconfirmed") {
      options.setTestError(id, { message: t("conn.test.unconfirmed") });
      // A fresh list shows the current status, but does not acknowledge
      // this verification or complete an uninstall handoff.
      await options.refreshConnections(options.isCurrent).catch(() => {});
      return;
    }
    await options.refreshConnections(options.isCurrent);
    if (!options.isCurrent()) return;
    // The verified hint belongs to the LAST-CREATED connection only: testing
    // some other row must not flip lastCreatedReady() (and with it the
    // install-return offer) for a connection that was never verified.
    const isLastCreated = options.lastCreatedConnectionId() === id;
    if (result.status !== "verified") {
      if (isLastCreated) options.setLastCreatedVerifiedHint(false);
      // The primary sentence stays localized (the backend enum is mapped
      // through providerConnectionStatusLabel); the raw server detail is
      // supplementary reference text, never the headline.
      options.setTestError(id, {
        message: t("conn.test.notReady", {
          status: providerConnectionStatusLabel(result.status),
        }),
        detail: result.detail,
      });
    } else {
      if (isLastCreated) options.setLastCreatedVerifiedHint(true);
      options.refreshProviderUsage?.();
      if (!options.isDisposed() && options.fromUninstall && options.inUninstallReturnContext()) {
        options.markReverifiedUninstallId(id);
      }
    }
  } catch (e) {
    if (!options.isCurrent()) return;
    // Raw server / exception text (English internals, HTTP status) never
    // becomes the headline — friendlyError localizes it and the raw text
    // rides along as folded detail only.
    const friendly = friendlyError(e, t);
    options.setTestError(id, {
      message: friendly.message,
      detail: friendly.detail,
    });
  } finally {
    forgetConnectionsReturn();
    options.setTestBusy(id, false);
  }
}

export async function confirmAndRemoveConnection(options: {
  readonly connection: ProviderConnection;
  readonly providerLabel: string;
  readonly trigger: HTMLElement | null;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly isDisposed: () => boolean;
  readonly isRemoveBusy: () => boolean;
  readonly getPreparingRemoveId: () => string | null;
  readonly setPreparingRemoveId: (id: string | null) => void;
  readonly setRemovingId: (id: string | null) => void;
  readonly setRemovalScope: (scope: () => boolean) => void;
  readonly setRemovalError: (message: string | null) => void;
  readonly setRemovalUnconfirmed: (unconfirmed: boolean) => void;
  readonly loadUsage: (fresh?: boolean) => Promise<void>;
  readonly appsUsing: (connectionId: string) => readonly ConnectionAppRef[] | undefined;
  readonly hasConnection: (connectionId: string) => boolean;
  readonly captureRemovalFocusRowId: (connectionId: string) => string | undefined;
  readonly restoreFocusAfterRemoval: (adjacentConnectionId: string | undefined) => void;
  readonly clearLastCreatedIfMatches: (connectionId: string) => void;
  readonly bumpConnectionListRequest: () => void;
  readonly refetchProviderConnections: (isCurrent?: () => boolean) => Promise<void>;
  readonly onChanged?: () => void;
  readonly embedded?: boolean;
}): Promise<void> {
  const { connection, trigger, isCurrent } = options;
  const { confirm } = useConfirmDialog();
  const appNames = (apps: readonly ConnectionAppRef[]) =>
    apps.map((app) => app.name).join(locale() === "ja" ? "、" : ", ");

  options.setPreparingRemoveId(connection.id);
  let ok = false;
  try {
    // Always refresh before removal confirmation. If part of the read fails,
    // appsUsing() remains unknown and the dialog explains that limitation.
    await options.loadUsage(true);
    if (!isCurrent()) return;
    // Same name fallback as the list row: never a raw conn_... id, and an
    // empty-string displayName must not slip through `??` and render empty quotes.
    const name = providerConnectionDisplayName(connection, options.providerLabel);
    const apps = options.appsUsing(connection.id);
    const consequence =
      apps === undefined
        ? t("conn.remove.appsUnknown")
        : apps.length === 0
          ? t("conn.remove.noApps")
          : t("conn.remove.affectsApps", { apps: appNames(apps) });
    const isOAuthOrSession =
      connection.materialization === "oauth" ||
      connection.credentialRecipe?.authMode === "oauth" ||
      connection.credentialRecipe?.authMode === "direct_login";
    ok = await confirm({
      title: t("conn.remove.confirmTitle", { name }),
      message: [
        consequence,
        t("conn.remove.keepsResources"),
        ...(isOAuthOrSession ? [t("conn.remove.oauthRevokeNote")] : []),
      ].join(" "),
      confirmText: t("conn.remove.confirm"),
      danger: true,
      signal: options.signal,
    });
  } finally {
    if (options.isCurrent() && options.getPreparingRemoveId() === connection.id) {
      options.setPreparingRemoveId(null);
    }
  }
  if (!ok) {
    if (isCurrent() && trigger?.isConnected) {
      requestAnimationFrame(() => {
        if (!options.isDisposed() && trigger.isConnected) {
          trigger.focus({ preventScroll: true });
        }
      });
    }
    return;
  }
  if (!isCurrent() || options.isRemoveBusy() || !options.hasConnection(connection.id)) return;
  const adjacentConnectionId = options.captureRemovalFocusRowId(connection.id);

  options.setRemovingId(connection.id);
  options.setRemovalScope(isCurrent);
  options.setRemovalError(null);
  options.setRemovalUnconfirmed(false);
  options.bumpConnectionListRequest();
  forgetConnectionsReturn();
  try {
    const outcome = await revokeConnection(connection.id, {
      signal: options.signal,
      isCurrent,
    });
    forgetConnectionsReturn();
    if (!isCurrent()) return;
    options.setRemovalUnconfirmed(outcome === "unconfirmed");
    options.clearLastCreatedIfMatches(connection.id);
    // The list represents current visibility. An absent row is not a
    // receipt for this POST, so keep the unconfirmed notice when needed.
    await options.refetchProviderConnections(isCurrent);
    if (!isCurrent()) return;
    if (!options.hasConnection(connection.id)) {
      options.restoreFocusAfterRemoval(adjacentConnectionId);
    }
    options.onChanged?.();
    if (!options.embedded) void options.loadUsage(true);
  } catch (error) {
    if (isCurrent()) {
      options.setRemovalError(friendlyError(error, t).message);
    }
  } finally {
    forgetConnectionsReturn();
    if (options.isCurrent()) {
      options.setRemovingId(null);
    }
  }
}

export async function executeConnectionReconnect(options: {
  readonly connection: ProviderConnection;
  readonly catalog: ConnectionSetupCatalog | undefined;
  readonly providerLabel: string;
  readonly trigger: HTMLElement | null;
  readonly isCurrent: () => boolean;
  readonly isDisposed: () => boolean;
  readonly fromUninstall: boolean;
  readonly inUninstallReturnContext: () => boolean;
  readonly beginReconnect: (controller: AbortController, trigger: HTMLElement | null) => boolean;
  readonly setReconnectPopup: (popup: Window | null) => void;
  readonly closeReconnectPopup: () => void;
  readonly finishReconnect: (controller: AbortController, openedPopup: Window | null) => void;
  readonly setReconnectingId: (id: string | undefined) => void;
  readonly setReconnectNotice: (notice: string | undefined) => void;
  readonly setReconnectDirectLogin: (pending: ReconnectDirectLoginPending | undefined) => void;
  readonly setReconnectOAuthFallback: (pending: ReconnectOAuthPending | undefined) => void;
  readonly setReconnectError: (connectionId: string, message: string | undefined) => void;
  readonly clearTestError: (connectionId: string) => void;
  readonly clearFetchedUsageRevision: (connectionId: string) => void;
  readonly markReverifiedUninstallId: (connectionId: string) => void;
  readonly bumpConnectionListRequest: () => void;
  readonly refreshConnections: (isCurrent?: () => boolean) => Promise<void>;
  readonly restoreFocusAfterReconnect: (connectionId: string) => void;
}): Promise<void> {
  const { connection, isCurrent } = options;
  const helper = oauthReconnectHelper(connection, options.catalog);
  const directLogin = directLoginReconnectConfig(connection, options.catalog);
  if (!helper && !directLogin) return;

  const controller = new AbortController();
  if (!options.beginReconnect(controller, options.trigger)) return;
  options.setReconnectingId(connection.id);
  options.setReconnectNotice(undefined);
  options.setReconnectDirectLogin(undefined);
  options.setReconnectOAuthFallback(undefined);
  options.setReconnectError(connection.id, undefined);
  options.bumpConnectionListRequest();
  forgetConnectionsReturn();

  const name = providerConnectionDisplayName(connection, options.providerLabel);
  let openedPopup: Window | null = null;
  let oauthPopup:
    | typeof import("../../../lib/connection-oauth-popup.ts")
    | undefined;
  try {
    // Open synchronously in the user-gesture turn before awaiting the popup helper chunk.
    const popup = window.open("about:blank", "_blank", "popup,width=640,height=760");
    openedPopup = popup;
    options.setReconnectPopup(popup);
    oauthPopup = await loadOAuthPopup();
    if (!isCurrent() || controller.signal.aborted) {
      options.closeReconnectPopup();
      return;
    }
    const completed = await oauthPopup.reconnectProviderConnection({
      connection,
      helper,
      directLogin,
      signal: controller.signal,
      isCurrent,
      popup,
      onOAuthAuthorizationUrl: (authorizationUrl, controls) => {
        options.setReconnectOAuthFallback({
          connectionId: connection.id,
          authorizationUrl,
          popupBlocked: !popup,
          detachPopupWatch: controls.detachPopupWatch,
        });
      },
      onDirectLoginStarted: (started, verificationUrl) => {
        options.setReconnectDirectLogin({
          connectionId: connection.id,
          started,
          verificationUrl,
        });
      },
    });
    if (!completed || !isCurrent() || controller.signal.aborted) {
      options.closeReconnectPopup();
      return;
    }
    forgetConnectionsReturn();
    options.clearTestError(connection.id);
    options.clearFetchedUsageRevision(connection.id);
    await options.refreshConnections(isCurrent);
    if (isCurrent()) {
      if (!options.isDisposed() && options.fromUninstall && options.inUninstallReturnContext()) {
        options.markReverifiedUninstallId(connection.id);
      }
      options.setReconnectNotice(t("conn.reconnect.success", { name }));
      options.restoreFocusAfterReconnect(connection.id);
    }
  } catch (error) {
    if (!controller.signal.aborted && isCurrent()) {
      const errorKey = oauthPopup?.reconnectErrorKey(error);
      const message = errorKey ? t(errorKey) : friendlyError(error, t).message;
      options.setReconnectError(connection.id, message);
    }
  } finally {
    forgetConnectionsReturn();
    options.finishReconnect(controller, openedPopup);
  }
}
