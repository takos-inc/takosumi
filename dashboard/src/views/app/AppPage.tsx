/**
 * The installed app's page, at its canonical URL `/apps/:id`. Older app URLs
 * (`/workloads/:id[/:tab]`, `/services/:id`, `/capsules/:id`, `/new?capsule=`)
 * redirect here; their tab becomes a section fragment (`#settings`,
 * `#history`, `#danger` …) that the page scrolls to once it has loaded.
 * `?open=<interface>#phone` opens one screen's chooser (how it opens on a
 * phone); Android comes back there with `&missing=1` when the native app did
 * not open. The page itself lives in AppManagePage so the install page can
 * show the same sections once an install completes.
 */
import { createMemo, Show } from "solid-js";
import { useLocation, useParams } from "@solidjs/router";
import Page from "../account/components/auth/Page.tsx";
import { t } from "../../i18n/index.ts";
import { appPageHref, appPageSectionFromHash } from "../../lib/app-links.ts";
import { parseOpenChooserQuery } from "../../lib/open-routing.ts";
import { parseAppLaunchRequest } from "../../lib/app-launch.ts";
import AppManagePage from "./AppManagePage.tsx";
import AppLaunch from "./AppLaunch.tsx";

function browserAppRouteIsCurrent(capsuleId: string): boolean {
  if (typeof window === "undefined") return true;
  const expected = appPageHref(capsuleId);
  const pathname = window.location.pathname;
  // Router matches the static /apps segment case-insensitively.
  const appRootLength = "/apps".length;
  const current = pathname.slice(0, appRootLength).toLowerCase() + pathname.slice(appRootLength);
  return current === expected || current === `${expected}/`;
}

export default function AppPage() {
  const params = useParams();
  const location = useLocation();
  const section = () => appPageSectionFromHash(location.hash);
  const initialAction = () =>
    new URLSearchParams(location.search).get("action") === "uninstall"
      ? ("uninstall" as const)
      : undefined;
  const launchRequest = createMemo(() => parseAppLaunchRequest(location.search));
  /** `?open=<interface>[&missing=1]`: a screen's chooser (lib/open-routing.ts). */
  const openChooser = () => parseOpenChooserQuery(location.search);
  return (
    <Page title={t("app.pageTitle")}>
      {(session) => (
        // Keyed by app so no review, notice or read of the previous app can
        // show under the next one.
        <Show when={params.id ?? ""} keyed>
          {(capsuleId) => (
            <Show when={launchRequest()} keyed fallback={
              <AppManagePage
                capsuleId={capsuleId}
                routeIsCurrent={() => browserAppRouteIsCurrent(capsuleId)}
                principalId={session().subject}
                accountId={session().primaryAccountId ?? session().subject}
                section={section()}
                initialAction={initialAction()}
                openChooser={openChooser()}
              />
            }>
              {(request) => (
                <AppLaunch
                  capsuleId={capsuleId}
                  request={request}
                  pathname={location.pathname}
                  search={location.search}
                  hash={location.hash}
                  principalId={session().subject}
                  accountId={session().primaryAccountId ?? session().subject}
                />
              )}
            </Show>
          )}
        </Show>
      )}
    </Page>
  );
}
