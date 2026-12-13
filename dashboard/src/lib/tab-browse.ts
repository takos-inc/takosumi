import { createContext, createMemo, useContext } from "solid-js";
import { useBeforeLeave } from "@solidjs/router";
import type { StoreCatalogCache } from "../views/store/StoreBrowser.tsx";
import { currentWorkspaceId } from "./workspace-state.ts";

interface BrowseState {
  homeQuery?: string;
  catalogue?: StoreCatalogCache;
}

// Only navigation intent goes to history. Search terms and the public
// catalogue live under the authenticated shell, never in a URL or storage.
export function browseTabState(href: string, from: { pathname: string; search: string }) {
  // Home reached from setup or progress must show the new app, even if an
  // earlier search would have hidden it.
  if (href === "/" && from.pathname === "/new" && from.search) return;
  if (href === "/" || href === "/new") return { browseTab: true } as const;
}
export const TabBrowseContext = createContext<ReturnType<typeof createTabBrowse>>();

export function createTabBrowse() {
  // AuthGuard remounts the shell when the subject or account changes.
  const scope = createMemo<{ workspaceId: string; state: BrowseState }>(() => ({
    workspaceId: currentWorkspaceId(),
    state: {},
  }));
  let traversal = false;
  useBeforeLeave(event => {
    traversal = typeof event.to === "number" &&
      !(event.from.pathname === "/new" && event.from.search);
  });
  return (navigation: unknown) => ({
    memory: scope().state,
    returning: traversal || Boolean(navigation && typeof navigation === "object" &&
      "browseTab" in navigation && navigation.browseTab === true),
  });
}

export function useTabBrowse(navigation: unknown) {
  return useContext(TabBrowseContext)?.(navigation);
}
