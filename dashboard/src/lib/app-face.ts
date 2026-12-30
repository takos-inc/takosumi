/**
 * How an app is FACED — the icon or, failing that, the initials.
 *
 * Three screens used to answer this separately (the launcher tile, the store
 * card, the add flow's header), with three different monogram rules: the same
 * `photo-blog` came out "PB" on the launcher and "PH" in the store, and only
 * the launcher fell back when the icon 404'd or kept the dashboard URL out of
 * the icon host's Referer. One rule, one fallback chain, one place.
 */
import { isUrlString } from "./capsules-ui.ts";

/**
 * Classify a Unicode letter/number character into a broad script bucket so
 * mixed-script names like `共有オフィス` or `ゆるMeet` split naturally without
 * requiring an explicit space or hyphen.
 */
function charScript(ch: string): "han" | "hiragana" | "katakana" | "latin" | "other" {
  if (/[\p{Script=Han}]/u.test(ch)) return "han";
  if (/[\p{Script=Hiragana}]/u.test(ch)) return "hiragana";
  if (/[\p{Script=Katakana}]/u.test(ch)) return "katakana";
  if (/[A-Za-z0-9]/u.test(ch)) return "latin";
  return "other";
}

/** Prolonged sound mark and small kana that make poor secondary monogram letters. */
const KANA_MODIFIER = /^[ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ]$/u;

/**
 * Initials for an app with no icon. Word-aware first (`photo-blog` → PB,
 * `YuruCommu` → YC, `共有オフィス` → 共オ) so unrelated apps do not collapse
 * onto the same two letters. For longer same-script kana names with shared
 * prefixes (`ゆるこみゅ` / `ゆるみーと`), pair the opening character with the
 * first distinguishing character after the prefix (`ゆこ` / `ゆみ`).
 */
export function appMonogram(name: string): string {
  const trimmed = name.trim();
  const segments = trimmed
    .split(/[-_\s./]+/u)
    .map((segment) => Array.from(segment.replace(/[^\p{L}\p{N}]+/gu, "")))
    .filter((chars) => chars.length > 0);
  if (segments.length >= 2) {
    const second = segments[1]!;
    // A separated Japanese possessive prefix is not an initial.
    const initial = second[0] === "の" && second[1] && /[\p{Script=Han}\p{Script=Katakana}]/u.test(second[1])
      ? second[1] : second[0]!;
    return (segments[0]![0]! + initial).toUpperCase();
  }
  const chars = segments[0] ?? [];
  if (chars.length === 0) return "?";
  if (chars.length === 1) return chars[0]!.toUpperCase();

  // Split a single token at script transitions (e.g. `共有オフィス` → `共オ`,
  // `ゆるMeet` → `ゆM`) or camelCase boundaries (`YuruCommu` → `YC`).
  const firstScript = charScript(chars[0]!);
  for (let i = 1; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (KANA_MODIFIER.test(ch)) continue;
    const script = charScript(ch);
    if (script !== firstScript) {
      return (chars[0]! + ch).toUpperCase();
    }
    if (
      firstScript === "latin" &&
      /[a-z]/u.test(chars[i - 1]!) &&
      /[A-Z]/u.test(ch)
    ) {
      return (chars[0]! + ch).toUpperCase();
    }
  }

  // Longer hiragana/katakana brand names often share a 2-char prefix
  // (`ゆるこみゅ` vs `ゆるみーと`): pick the first distinguishing character at
  // index >= 2 (skipping prolonged sound marks and small kana) so they stay distinct.
  if ((firstScript === "hiragana" || firstScript === "katakana") && chars.length >= 4) {
    const distinguishing = chars.slice(2).find((ch) => !KANA_MODIFIER.test(ch));
    if (distinguishing) return chars[0]! + distinguishing;
  }

  return (chars[0]! + chars[1]!).toUpperCase();
}

export type AppMonogramTone = "worker" | "site" | "storage" | "default";

/**
 * Shared neutral/category monogram palette token across Store, Detail, and Home
 * so the same app wears a consistent face on every screen.
 */
export function appMonogramTone(category?: string): AppMonogramTone {
  switch (category?.trim().toLowerCase()) {
    case "site":
    case "social":
    case "community":
      return "site";
    case "storage":
      return "storage";
    case "worker":
    case "developer":
    case "tools":
    case "building_block":
      return "worker";
    default:
      return "default";
  }
}

/**
 * Split an Interface-declared `icon` into the two things it can actually be.
 * A path-style icon resolves against the app's own origin; anything path-ish
 * or URL-ish must never fall through to the emoji slot, or the tile paints
 * "/icons/app.svg" across its face.
 */
export function resolveAppIcon(
  icon: string | undefined,
  baseUrl?: string | undefined,
): { readonly imageSrc?: string; readonly emoji?: string } {
  if (!icon) return {};
  if (isUrlString(icon)) return { imageSrc: icon };
  if (/[./]/u.test(icon)) {
    if (!baseUrl) return {};
    try {
      return { imageSrc: new URL(icon, baseUrl).href };
    } catch {
      return {};
    }
  }
  return { emoji: icon };
}

/**
 * Rendering the management UI must not invoke an installed app. An image
 * declared by a screen can be a paid Worker request, even for a plain SVG.
 * Prefer separate catalog artwork and keep the launch metadata untouched.
 */
export function managedAppIcon(
  screens: readonly { readonly url: string; readonly icon?: string }[],
  artwork?: string,
): { readonly imageSrc?: string; readonly emoji?: string } {
  const first = screens[0];
  const face = resolveAppIcon(first?.icon, first?.url);
  for (const image of [artwork, face.imageSrc]) {
    // A repository path is not a dashboard asset. Do not resolve it against
    // the current page or guess an external repository URL.
    if (!image || (!isUrlString(image) && !/^\/(?![/\\])/u.test(image))) continue;
    try {
      const target = new URL(image, globalThis.location?.origin);
      if (target.username || target.password || target.hash) continue;
      // Include secondary screens, upgrades from HTTP and alternate ports.
      const host = target.hostname.replace(/\.$/u, "");
      if (screens.some(screen => new URL(screen.url).hostname.replace(/\.$/u, "") === host)) continue;
      return { ...face, imageSrc: image };
    } catch {
      // An invalid address cannot establish an independent image host.
    }
  }
  return face.emoji ? { emoji: face.emoji } : {};
}
