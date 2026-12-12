// Keep the build's code-only hints and the router's early session read on
// the same direct entries. Neither path grants access to a protected view.
export const SHELL_ENTRY_PATH = /^\/(?:(?:new|connections|notifications|account(?:\/[^/]+)?|(?:apps|runs|run-groups)\/[^/]+)\/?)?$/iu;
