(() => {
  try {
    const stored = localStorage.getItem("tg_theme");
    const preference =
      stored === "light" || stored === "dark" || stored === "system"
        ? stored
        : "dark";
    const resolved =
      preference === "dark" ||
      (preference === "system" &&
        matchMedia("(prefers-color-scheme: dark)").matches)
        ? "dark"
        : "light";
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePreference = preference;
    document.documentElement.style.colorScheme = resolved;
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) {
      themeColor.setAttribute(
        "content",
        resolved === "dark" ? "#0a0a0b" : "#f6f7f9",
      );
    }
  } catch {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.dataset.themePreference = "dark";
    document.documentElement.style.colorScheme = "dark";
  }
})();

// The entry itself can disappear during a rollout, before the module loader
// and its recovery UI have run. Never replay a form or a signed callback.
(() => {
  const recover = (event) => {
    const script = event.target;
    if (!(script instanceof HTMLScriptElement) || script.type !== "module" ||
        !/^\/assets\/startup-[\w-]{8}\.js$/.test(script.getAttribute("src") || "")) return;
    window.removeEventListener("error", recover, true);
    const show = () => {
      const boot = document.getElementById("dashboard-boot-loading");
      const root = document.getElementById("root");
      if (!boot || !root || root.childElementCount) return;
      const ja = navigator.language.toLowerCase().startsWith("ja");
      const status = boot.querySelector('[role="status"]');
      if (status) status.textContent = ja
        ? "画面を読み込めませんでした。通信を確認して、もう一度読み込んでください。"
        : "The page could not load. Check your connection and reload.";
      if (!/^\/(?:new|connections|account(?:\/[^/]+)?|notifications|(?:apps|runs|run-groups)\/[^/]+)?\/?$/i.test(location.pathname)) return;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = ja ? "もう一度読み込む" : "Reload page";
      retry.addEventListener("click", () => location.reload());
      boot.append(retry);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", show, { once: true });
    } else show();
  };
  window.addEventListener("error", recover, true);
})();
