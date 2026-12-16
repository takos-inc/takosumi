/**
 * Sanitize an in-app sign-in return destination.
 *
 * Kept dependency-free so public `/sign-in` and `PasswordSignIn` can validate
 * a same-origin return path without pulling `auth.ts`, `http.ts`, `shell-tools`,
 * or `control-api-core`.
 */
export function safeOAuthReturnTo(value: string | null | undefined): string {
  const raw = value?.trim();
  if (!raw || raw.startsWith("//") || !raw.startsWith("/")) return "/";
  if (/[\r\n\0]/.test(raw)) return "/";
  try {
    const base = "https://takosumi.invalid";
    const parsed = new URL(raw, base);
    if (parsed.origin !== base) return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}
