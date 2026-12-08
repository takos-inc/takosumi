import { generateHydrationScript, renderToString } from "solid-js/web";
import App from "./app";

export function renderApp(pathname = "/") {
  return renderToString(() => <App pathname={pathname} />);
}

export function renderHydrationBootstrap() {
  return generateHydrationScript();
}
