/**
 * Pure, dependency-free constants shared by the app handoff URL builders
 * (`app-handoff.ts`) and lightweight browser protocol-handler registration
 * (`dashboard/src/lib/install-handler.ts`).
 *
 * Kept free of imports so Account / Profile bundles that register the
 * `web+takosumi:` protocol handler synchronously inside a user click never
 * pull `app-handoff.ts` or `sources.ts`.
 */

export const TAKOSUMI_APP_HANDOFF_PUBLIC_PATH = "/install" as const;

/**
 * Custom URL scheme for the "install into your own home Takosumi" deep link.
 * A registered protocol handler routes `web+takosumi:install?...` to the user's
 * chosen home (`navigator.registerProtocolHandler("web+takosumi",
 * "/install?handoff=%s")`), which decodes it and pre-fills `/new`. Opaque form
 * (`web+takosumi:install?...`, action read from `pathname`) — never the
 * authority form `web+takosumi://install`, whose keyword lands in `host` and is
 * lowercased/punycode-normalized. Canonical spec: docs/reference/app-handoff.md.
 */
export const TAKOSUMI_APP_INSTALL_SCHEME = "web+takosumi" as const;

/** The `%s` placeholder target passed to `navigator.registerProtocolHandler`. */
export const TAKOSUMI_APP_INSTALL_HANDLER_TEMPLATE =
  `${TAKOSUMI_APP_HANDOFF_PUBLIC_PATH}?handoff=%s` as const;
