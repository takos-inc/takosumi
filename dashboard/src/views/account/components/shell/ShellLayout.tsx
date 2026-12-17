/**
 * Route-level shell layout: every authenticated screen is nested under this
 * one <Route component={ShellLayout}> in `index.tsx`, so views no longer wrap
 * themselves in <AppShell>. The AuthGuard runs before the chrome mounts so the
 * sidebar / top-bar data fetches never fire for signed-out visitors.
 */
import { type RouteSectionProps } from "@solidjs/router";
import type { JSX } from "solid-js";
import AppShell from "./AppShell.tsx";
import AuthGuard from "../auth/AuthGuard.tsx";
import MobileTabs from "./MobileTabs.tsx";
import PrimaryNavigation from "./Sidebar.tsx";

/**
 * Start fetching the exact cold `/account*` section chunk as soon as the
 * signed-in shell evaluates so it downloads in parallel with `AccountView`
 * without bloating `startup.js` or public routes' `__vite__mapDeps` tables.
 */
function preloadColdAccountSection(pathname: string): void {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    return;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const normalized = pathname.replace(/\/+$/u, "").toLowerCase();
  if (normalized === "/account") {
    void import("../../sections/ProfileSection.tsx").catch(() => {});
  } else if (normalized === "/account/usage" || normalized === "/account/billing") {
    void import("../../../workspace/tabs/BillingTab.tsx")
      .then((mod) => mod.preloadBillingSubsections())
      .catch(() => {});
  } else if (normalized === "/account/cli") {
    void import("../TakosumiApiKeysCard.tsx").catch(() => {});
  } else if (normalized === "/account/devices") {
    void import("../NotificationDevicesCard.tsx").catch(() => {});
  }
}

if (typeof window !== "undefined" && typeof window.location?.pathname === "string") {
  preloadColdAccountSection(window.location.pathname);
}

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
  return (
    <AuthGuard
      transportRecoveryLayout={sessionRecoveryLayout}
      revalidateOnReturn
    >
      {() => <AppShell>{props.children}</AppShell>}
    </AuthGuard>
  );
}
