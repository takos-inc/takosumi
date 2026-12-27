// Loaded with the authenticated route boundary, before any destination route
// import can fail. Recovery must never depend on importing a retired chunk.
const STARTUP_SCRIPT = /^\/assets\/startup-[\w-]{8}\.js$/u;

function startupScript(root: ParentNode): string | undefined {
  const scripts = [...root.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')]
    .map(script => script.getAttribute("src"))
    .filter((src): src is string => Boolean(src && STARTUP_SCRIPT.test(src)));
  return scripts.length === 1 ? scripts[0] : undefined;
}

/** A retired route chunk can only be fixed by a different, live document.
 * Parse into an inert template and read only the build's fixed asset path. */
export async function replacementEntryAvailable(controller: AbortController): Promise<boolean> {
  const current = startupScript(document);
  if (!current || controller.signal.aborted) return false;
  const timer = window.setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch("/", {
      cache: "reload", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal,
    });
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/html") return false;
    const template = document.createElement("template");
    template.innerHTML = await response.text();
    const replacement = startupScript(template.content);
    if (!template.content.querySelector("#root") || !replacement || replacement === current || controller.signal.aborted) return false;
    const script = await fetch(replacement, {
      cache: "reload", mode: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal,
    });
    const type = script.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    return script.status === 200 && Boolean(type && /^(?:text|application)\/(?:javascript|ecmascript)$/u.test(type)) &&
      (await script.arrayBuffer()).byteLength > 0 && !controller.signal.aborted;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}
