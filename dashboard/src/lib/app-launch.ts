import { hasCredentialQueryParams, isSafeLinkHref, type CapsuleAppView } from "takosumi-contract";

const CAPSULE_ID = /^cap_[A-Za-z0-9_-]{1,124}$/u;
const INTERFACE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const HOME_SHORTCUT_CAPABILITY = /\bTakosumiHomeShortcut\/1\b/u;
const UNSAFE_NAME_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export type AppLaunchRequest =
  | { readonly kind: "launch"; readonly interfaceId: string }
  | { readonly kind: "invalid" };

/** Presence of a malformed or duplicated launch parameter is still a launch attempt. */
export function parseAppLaunchRequest(search: string): AppLaunchRequest | undefined {
  const values = new URLSearchParams(search).getAll("launch");
  if (values.length === 0) return undefined;
  const interfaceId = values[0];
  if (values.length !== 1 || !interfaceId || !INTERFACE_ID.test(interfaceId)) {
    return { kind: "invalid" };
  }
  return { kind: "launch", interfaceId };
}

/** Resolve only one exact, currently projected screen; never substitute a default. */
export function exactAppScreenUrl(
  app: CapsuleAppView,
  capsuleId: string,
  interfaceId: string,
): string | undefined {
  if (!app.applied || app.capsuleId !== capsuleId || !INTERFACE_ID.test(interfaceId)) return undefined;
  const matching = app.screens.filter((screen) => screen.interfaceId === interfaceId);
  if (matching.length !== 1) return undefined;
  const value = matching[0]?.url;
  if (typeof value !== "string" || value !== value.trim() || !value.startsWith("https://") || !isSafeLinkHref(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password ||
      hasCredentialQueryParams(url.searchParams) ||
      (url.hash !== "" && hasCredentialQueryParams(new URLSearchParams(url.hash.slice(1))))) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

export function cleanHomeShortcutName(value: string): string | undefined {
  const name = value.trim();
  if (!name || Array.from(name).length > 80 || UNSAFE_NAME_CHARS.test(name)) return undefined;
  return name;
}

/** The native Web Home capability carries only app/screen identity and a label. */
export function nativeHomeShortcutHref(options: {
  readonly app: CapsuleAppView;
  readonly capsuleId: string;
  readonly interfaceId: string;
  readonly name: string;
  readonly userAgent: string;
}): string | undefined {
  if (!HOME_SHORTCUT_CAPABILITY.test(options.userAgent) || !CAPSULE_ID.test(options.capsuleId) ||
    !exactAppScreenUrl(options.app, options.capsuleId, options.interfaceId)) return undefined;
  const name = cleanHomeShortcutName(options.name);
  if (!name) return undefined;
  const query = new URLSearchParams({
    capsule: options.capsuleId,
    screen: options.interfaceId,
    name,
  });
  return `takosumi://pin-app?${query.toString().replaceAll("+", "%20")}`;
}
