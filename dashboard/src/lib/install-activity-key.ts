/** A key match only loads the status reader. That reader verifies the exact account. */
export const INSTALL_ACTIVITY_PREFIX = "takosumi.installActivity.v1.";

export function hasInstallActivity(): boolean {
  try {
    const store = window.localStorage;
    for (let index = 0; index < store.length; index++) {
      if (store.key(index)?.startsWith(INSTALL_ACTIVITY_PREFIX)) return true;
    }
  } catch {
    // Storage is optional, including for private browsing.
  }
  return false;
}
