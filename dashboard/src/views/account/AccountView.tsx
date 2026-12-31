/** Account settings and their direct links. */
import "../../styles/settings-surface.css";
import "./AccountView.css";
import { createEffect, createSignal, lazy, Match, onCleanup, Show, Switch } from "solid-js";
import { A, Navigate, useBeforeLeave, useIsRouting, useParams } from "@solidjs/router";
import { ArrowLeft } from "lucide-solid";
import { routeModule } from "../../lib/route-module.ts";
import { isKnownSharedAuthRoutePresent } from "../../lib/shared-auth-session-preflight.ts";
import Page from "./components/auth/Page.tsx";
import type { SessionRecord } from "./lib/session.ts";
import { ensurePageMessages, type MessageKey, setDocumentTitle, t } from "../../i18n/index.ts";
import { forgetAccountProfileReturn } from "./lib/profile-return-cache.ts";

// Keep Profile, keys, devices, and billing decoupled so visiting any
// /account/:section loads only that section's code and CSS. The shell's
// existing Suspense boundary keeps the previous view while navigating.
const ProfileSection = lazy(routeModule(() => import("./sections/ProfileSection.tsx")));
const preloadSignInMethodsCard = routeModule(() => import("./components/SignInMethodsCard.tsx"));
const TakosumiApiKeysCard = lazy(routeModule(() => import("./components/TakosumiApiKeysCard.tsx")));
const NotificationDevicesCard = lazy(routeModule(() => import("./components/NotificationDevicesCard.tsx")));
const BillingTab = lazy(routeModule(() => import("../workspace/tabs/BillingTab.tsx"), () => ensurePageMessages("billing")));

export type AccountSection = "me" | "usage" | "cli" | "devices";

const ACCOUNT_SECTIONS = [
  { id: "me", href: "/account", labelKey: "account.section.me" },
  { id: "usage", href: "/account/usage", labelKey: "account.section.usage" },
  { id: "cli", href: "/account/cli", labelKey: "account.section.cli" },
  { id: "devices", href: "/account/devices", labelKey: "account.section.devices" },
] as const satisfies readonly { id: AccountSection; href: string; labelKey: MessageKey }[];
const profileLinks = ACCOUNT_SECTIONS.filter((item) => item.id !== "me");

function sectionFromParam(raw: string | undefined): AccountSection | undefined {
  if (raw === undefined || raw === "") return "me";
  return ACCOUNT_SECTIONS.find((section) => section.id === raw && raw !== "me")?.id;
}

function sectionFromPath(pathname: string): AccountSection | undefined {
  const path = pathname.replace(/\/+$/u, "");
  if (path === "/account/billing") return "usage";
  return ACCOUNT_SECTIONS.find((item) => item.href === path)?.id;
}

// Fetch only the requested section's code on intent or direct entry.
// The account guard still owns mounting the section and starting its reads.
export function preloadAccountSection(sectionOrPath: AccountSection | "profile" | string): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const section =
    sectionOrPath === "profile" || sectionOrPath === "me"
      ? "me"
      : sectionOrPath.startsWith("/")
        ? sectionFromPath(sectionOrPath)
        : sectionFromParam(sectionOrPath);
  if (section === "me") {
    void ProfileSection.preload().catch(() => {});
    if (!isKnownSharedAuthRoutePresent()) {
      void preloadSignInMethodsCard().catch(() => {});
    }
  } else if (section === "usage") {
    void BillingTab.preload()
      .then(() => import("../workspace/tabs/BillingTab.tsx"))
      .then((mod) => mod.preloadBillingSubsections())
      .catch(() => {});
  }
  else if (section === "cli") void TakosumiApiKeysCard.preload().catch(() => {});
  else if (section === "devices") void NotificationDevicesCard.preload().catch(() => {});
}

// /account and /account/:section are separate route registrations; navigating
// between them remounts this component. Hand focus to the matching next mount,
// but only when the router is moving between two known Account sections.
let focusHandoff: { readonly from: AccountSection; readonly to: AccountSection } | undefined;

export default function AccountView() {
  useBeforeLeave((event) => {
    focusHandoff = undefined;
    if (event.defaultPrevented) return;
    const from = sectionFromPath(event.from.pathname);
    // On history traversal the browser already exposes the destination URL.
    const destination = typeof event.to === "number"
      ? window.location.pathname
      : new URL(event.to, window.location.href).pathname;
    const to = sectionFromPath(destination);
    if (from && to && from !== to) focusHandoff = { from, to };
    else if (from && !to) forgetAccountProfileReturn();
  });

  return (
    <Page title={t("account.title")}>
      {(session) => <Inner session={session()} />}
    </Page>
  );
}

function Inner(props: { readonly session: SessionRecord }) {
  const params = useParams<{ section?: string }>();
  const section = () => sectionFromParam(params.section);
  const isRouting = useIsRouting();
  const [billingActions, setBillingActions] = createSignal<HTMLDivElement>();
  let content: HTMLDivElement | undefined;
  let heading: HTMLHeadingElement | undefined;

  createEffect(() => {
    const target = section();
    const handoff = focusHandoff;
    if (isRouting() || !handoff || target !== handoff.to) return;
    const frame = requestAnimationFrame(() => {
      if (focusHandoff !== handoff || sectionFromPath(window.location.pathname) !== target) return;
      const row = target === "me"
        ? content?.querySelector<HTMLElement>(`[data-account-section="${handoff.from}"]`)
        : undefined;
      const focusTarget = row ?? heading;
      if (!focusTarget?.isConnected) return;
      focusHandoff = undefined;
      focusTarget.focus({ preventScroll: !row });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const titleFor = (current: AccountSection) => {
    const label = ACCOUNT_SECTIONS.find((item) => item.id === current)?.labelKey;
    return current !== "me" && label ? t(label) : t("account.title");
  };

  return (
    <Show when={section()} fallback={<Navigate href="/account" />}>
      {(current) => {
        createEffect(() => {
          setDocumentTitle(titleFor(current()));
        });
        return (
          <div class="acct-page tg-settings-page acct-account" ref={content}>
            <Show when={current() !== "me"}>
              <div classList={{ "acct-usage-nav": current() === "usage" }}>
                <A
                  class="tg-settings-back"
                  href="/account"
                  onPointerEnter={() => preloadAccountSection("profile")}
                  onFocus={() => preloadAccountSection("profile")}
                  onTouchStart={() => preloadAccountSection("profile")}
                >
                  <ArrowLeft size={16} aria-hidden="true" />
                  {t("account.title")}
                </A>
                <Show when={current() === "usage"}>
                  <div ref={setBillingActions} class="acct-usage-action" />
                </Show>
              </div>
            </Show>
            <header class="tg-page-header">
              <div class="tg-page-header-text">
                <h1 class="tg-page-title" tabindex="-1" ref={heading}>{titleFor(current())}</h1>
              </div>
            </header>
            <div class="acct-section">
              <Switch>
                <Match when={current() === "me"}>
                  <ProfileSection
                    session={props.session}
                    links={profileLinks}
                    preloadSection={preloadAccountSection}
                  />
                </Match>
                <Match when={current() === "usage"}>
                  <BillingTab actionTarget={billingActions()} />
                </Match>
                <Match when={current() === "cli"}>
                  <TakosumiApiKeysCard subject={props.session.subject} />
                </Match>
                <Match when={current() === "devices"}>
                  <NotificationDevicesCard />
                </Match>
              </Switch>
            </div>
          </div>
        );
      }}
    </Show>
  );
}
