/**
 * Route-level shell layout: every authenticated screen is nested under this
 * one <Route component={ShellLayout}> in `index.tsx`, so views no longer wrap
 * themselves in <AppShell>. The AuthGuard runs before the chrome mounts so the
 * sidebar / top-bar data fetches never fire for signed-out visitors.
 */
import { type RouteSectionProps, useLocation } from "@solidjs/router";
import type { JSX } from "solid-js";
import AppShell from "./AppShell.tsx";
import AuthGuard from "../auth/AuthGuard.tsx";
import MobileTabs from "./MobileTabs.tsx";
import PrimaryNavigation from "./Sidebar.tsx";
import HomeLauncherSkeleton from "../../../apps/HomeLauncherSkeleton.tsx";
import { t } from "../../../../i18n/index.ts";

function sessionRecoveryLayout(body: JSX.Element): JSX.Element {
  return (
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-inner">
          <PrimaryNavigation />
        </div>
      </header>
      <div class="app-shell-main">{body}</div>
      <MobileTabs />
    </div>
  );
}

export default function ShellLayout(props: RouteSectionProps) {
  const location = useLocation();
  return (
    <AuthGuard
      transportRecoveryLayout={sessionRecoveryLayout}
      revalidateHomeOnReturn={() => location.pathname === "/"}
      homeVerificationFallback={
        <div class="app-shell">
          <header class="topbar" inert>
            <div class="topbar-inner"><PrimaryNavigation /></div>
          </header>
          <div class="app-shell-main">
            <main class="app-shell-content">
              <div class="av-section-head"><h1>{t("apps.sectionYours")}</h1></div>
              <HomeLauncherSkeleton />
            </main>
          </div>
          <div inert><MobileTabs /></div>
        </div>
      }
    >
      {() => <AppShell>{props.children}</AppShell>}
    </AuthGuard>
  );
}
