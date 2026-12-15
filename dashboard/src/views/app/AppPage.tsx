/**
 * The installed app's page, at its canonical URL `/apps/:id`. Older app URLs
 * (`/workloads/:id[/:tab]`, `/services/:id`, `/capsules/:id`, `/new?capsule=`)
 * redirect here; their tab becomes a section fragment (`#settings`,
 * `#history`, `#danger` …) that the page scrolls to once it has loaded.
 * `?open=<interface>#phone` opens one screen's chooser (how it opens on a
 * phone); Android comes back there with `&missing=1` when the native app did
 * not open. The router sends exact-screen shortcuts straight to AppLaunch.
 */
import { Show } from "solid-js";
import { useLocation, useParams } from "@solidjs/router";
import Page from "../account/components/auth/Page.tsx";
import { t } from "../../i18n/index.ts";
import { appPageSectionFromHash, matchesAppPagePath } from "../../lib/app-links.ts";
import { parseOpenChooserQuery } from "../../lib/open-routing.ts";
import { createAppManagementReads } from "./app-management-reads.ts";
import { AppManagePage } from "./lazy-management.ts";

export default function AppPage() {
  const params = useParams();
  const location = useLocation();
  const section = () => appPageSectionFromHash(location.hash);
  const initialAction = () =>
    new URLSearchParams(location.search).get("action") === "uninstall"
      ? ("uninstall" as const)
      : undefined;
  /** `?open=<interface>[&missing=1]`: a screen's chooser (lib/open-routing.ts). */
  const openChooser = () => parseOpenChooserQuery(location.search);
  return (
    <Page title={t("app.pageTitle")}>
      {(session) => (
        // Keyed by app so no review, notice or read of the previous app can
        // show under the next one.
        <Show when={params.id ?? ""} keyed>
          {(capsuleId) => {
            const owner = {
              capsuleId,
              routeIsCurrent: () => typeof window === "undefined" || matchesAppPagePath(window.location.pathname, capsuleId),
              get principalId() { return session().subject; },
              get accountId() { return session().primaryAccountId ?? session().subject; },
            };
            const reads = createAppManagementReads(owner);
            return (
              <AppManagePage
                {...owner}
                reads={reads}
                section={section()}
                initialAction={initialAction()}
                openChooser={openChooser()}
              />
            );
          }}
        </Show>
      )}
    </Page>
  );
}
