/**
 * Real 404. The previous SPA had a silent catch-all that bounced any unknown
 * URL to /home, which hid typos and dead links; this page says so instead.
 * Signed-out visitors still get the sign-in redirect from AuthGuard-gated
 * pages they navigate to — this view itself is public on purpose so the 404
 * answer never depends on a session probe.
 */
import { A } from "@solidjs/router";
import { onMount } from "solid-js";
import { setDocumentTitle, t } from "../i18n/index.ts";

export default function NotFoundView() {
  onMount(() => setDocumentTitle(t("notFound.title")));
  return (
    <main class="auth-page">
      <div class="sign-in-panel notfound-panel">
        <svg
          width="40"
          height="40"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
        </svg>
        <h1 class="sign-in-title">{t("notFound.title")}</h1>
        <p class="sign-in-sub">{t("notFound.message")}</p>
        <A class="tg-btn tg-btn-primary" href="/">
          {t("notFound.goHome")}
        </A>
      </div>
    </main>
  );
}
