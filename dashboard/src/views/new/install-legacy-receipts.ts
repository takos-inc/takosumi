const LEGACY_STORE_INSTALL_KEY_RE = /^takosumi\.store-install(?:-index)?:[a-f0-9]{64}$/u;

/**
 * Remove legacy Store resume receipts written by earlier dashboard builds so
 * stale browser state never hijacks Store cards or reopen flows.
 */
export function clearLegacyStoreInstallReceipts(storage?: Storage): void {
  try {
    const target = storage ?? window.localStorage;
    const keys: string[] = [];
    for (let i = 0; i < target.length; i += 1) {
      const key = target.key(i);
      if (key && LEGACY_STORE_INSTALL_KEY_RE.test(key)) keys.push(key);
    }
    for (const key of keys) target.removeItem(key);
  } catch {
    // Storage access is optional (e.g. private browsing or restricted iframes).
  }
}
