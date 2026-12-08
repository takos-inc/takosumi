import Home from "~/routes/index";
import LegalPage from "~/routes/legal";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tokens.css";
import "./styles/redesign.css";

export default function App(props: { readonly pathname?: string }) {
  const pathname =
    props.pathname ??
    (typeof window !== "undefined" ? window.location.pathname : "/");
  const normalized = pathname.replace(/\/+$/u, "") || "/";
  if (normalized === "/privacy") return <LegalPage doc="privacy" />;
  if (normalized === "/terms") return <LegalPage doc="terms" />;
  return <Home />;
}
