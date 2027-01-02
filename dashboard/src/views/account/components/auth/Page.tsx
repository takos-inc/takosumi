import { type Accessor, createMemo, createRenderEffect, type JSX } from "solid-js";
import AuthGuard from "./AuthGuard.tsx";
import type { SessionRecord } from "../../lib/session.ts";
import { dashboardProductName } from "../../../../lib/runtime-capabilities.ts";

interface Props {
  /**
   * Document title. The repeated dashboard pattern always appends
   * " — product", so pass only the page-specific prefix. Omit on routes
   * that set the title dynamically inside their body.
   */
  title?: string;
  children: (session: Accessor<SessionRecord>) => JSX.Element;
}

/**
 * Shared auth-gated page preamble for the account screens. Behaviour mirrors
 * the dashboard `Page`: set the document title (when given), then AuthGuard
 * handles the session probe / spinner / sign-in redirect and only invokes
 * `children` with a live session once authenticated.
 *
 * The takos web SPA does not depend on `@solidjs/meta`, so the title is set
 * imperatively via `document.title` instead of `<Title>`.
 *
 * Ported from takosumi dashboard-ui/src/components/auth/Page.tsx.
 */
export default function Page(props: Props) {
  // The page may choose a more exact title later, and this must not replace it.
  // So it is set at once, because an effect waits until the page has loaded and
  // can then run last. Texts that load later re-read the same title.
  const title = createMemo(() => props.title);
  createRenderEffect(() => {
    if (title() && typeof document !== "undefined") {
      document.title = `${title()} | ${dashboardProductName()}`;
    }
  });
  return <AuthGuard insideMain>{(session) => props.children(session)}</AuthGuard>;
}
