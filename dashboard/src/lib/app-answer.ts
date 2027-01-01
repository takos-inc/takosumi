/**
 * Waits until a newly installed app answers at its own address.
 *
 * A page cannot read the status of another origin, but it can load an image
 * from it. The app's own icon works as the sign: a 404 or 503 page is not an
 * image, so an icon that loads was sent by the app. Home makes the same request.
 */
import type { AuthorizedUiSurface } from "./ui-surface-interfaces.ts";

const ANSWER_BUDGET_MS = 30_000;
const ATTEMPT_MS = 5_000;
const RETRY_DELAY_MS = 2_000;

type LoadImage = (src: string, signal: AbortSignal) => Promise<boolean>;

/** Only an https image on the app's own origin says anything about the app. */
function ownIcon(surface: Pick<AuthorizedUiSurface, "url" | "icon">): URL | undefined {
  try {
    const icon = new URL(surface.icon ?? "");
    return icon.protocol === "https:" && icon.origin === new URL(surface.url).origin ? icon : undefined;
  } catch {
    return undefined; // No icon, or a glyph.
  }
}

const loadImage: LoadImage = (src, signal) => new Promise((resolve) => {
  const image = new Image();
  const finish = (loaded: boolean) => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    image.onload = image.onerror = null;
    if (!loaded) image.removeAttribute("src");
    resolve(loaded);
  };
  const stop = () => finish(false);
  const timer = setTimeout(stop, ATTEMPT_MS);
  signal.addEventListener("abort", stop, { once: true });
  image.onload = () => finish(true);
  image.onerror = stop;
  image.referrerPolicy = "no-referrer";
  image.src = src;
});

const pause = (signal: AbortSignal) => new Promise<void>((resolve) => {
  const finish = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", finish);
    resolve();
  };
  const timer = setTimeout(finish, RETRY_DELAY_MS);
  signal.addEventListener("abort", finish, { once: true });
});

/**
 * Resolves when the app answers, when nothing can tell, or after a bounded
 * wait. It never rejects: a slow start is not a failed install.
 */
export async function waitForAppAnswer(
  surface: Pick<AuthorizedUiSurface, "url" | "icon">,
  options: {
    readonly signal: AbortSignal;
    /** The first try failed, so the app is still starting. */
    readonly onStarting: () => void;
    readonly load?: LoadImage;
  },
): Promise<void> {
  const icon = ownIcon(surface);
  if (!icon || options.signal.aborted) return;
  const wait = new AbortController();
  const stop = () => wait.abort();
  const budget = setTimeout(stop, ANSWER_BUDGET_MS);
  options.signal.addEventListener("abort", stop, { once: true });
  try {
    for (let attempt = 0; !wait.signal.aborted; attempt += 1) {
      // A new address each time: a remembered error page must not hide the start.
      icon.searchParams.set("takosumi-start", `${Date.now()}-${attempt}`);
      if (await (options.load ?? loadImage)(icon.href, wait.signal)) return;
      if (attempt === 0 && !wait.signal.aborted) options.onStarting();
      if (!wait.signal.aborted) await pause(wait.signal);
    }
  } finally {
    clearTimeout(budget);
    options.signal.removeEventListener("abort", stop);
  }
}
