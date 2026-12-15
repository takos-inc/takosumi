// Keep the build's code-only hints and the router's early session read on
// the same direct entries. Neither path grants access to a protected view.
export const SHELL_ENTRY_PATH = /^\/(?:(?:new|connections|notifications|account(?:\/[^/]+)?|(?:apps|runs|run-groups)\/[^/]+)\/?)?$/iu;

export const APP_ENTRY_PATH = /^\/apps\/[^/]+\/?$/iu;

// A malformed or duplicate launch value still belongs to the shortcut path.
// The launch screen validates the exact request before it can open anything.
export function isAppLaunchEntry(location: Pick<Location, "pathname" | "search">): boolean {
  return APP_ENTRY_PATH.test(location.pathname) && new URLSearchParams(location.search).has("launch");
}
