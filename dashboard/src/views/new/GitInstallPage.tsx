/** Direct Git URL install entry (`/new?entry=git`). Loaded lazily from InstallView
 * so bare Store browse (`/new`) stays free of form controls and install-link parsers. */
import { createEffect, createSignal } from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import { ArrowLeft } from "lucide-solid";
import { Button, FormField, Input } from "../../components/ui/index.ts";
import { setDocumentTitle, t } from "../../i18n/index.ts";
import { isImeComposing } from "../../lib/ime.ts";
import {
  isSafeHttpsGitUrl,
  parseInstallPrefillFromInput,
} from "../../lib/install-link.ts";
import {
  installReturnPathFromPrefill,
  PROVIDER_CONNECTIONS_PATH,
  providerConnectionsHrefForInstallReturn,
} from "../../lib/install-return-context.ts";
import {
  gitDraftOrigin,
  gitDraftScope,
  useInstallHistoryDraft,
} from "./install-draft-history.ts";
import "./install-browse.css";
import "./install-app-chrome.css";

export default function GitInstallPage(props: {
  readonly principalId: string;
  readonly accountId: string;
  readonly backToStore: (event: MouseEvent) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [gitUrl, setGitUrl] = useInstallHistoryDraft(
    () => gitDraftScope(props),
    () => "",
    (value) => {
      const parsed = parseInstallPrefillFromInput(value);
      if (parsed) return parsed.git;
      return isSafeHttpsGitUrl(value) ? value.trim() : "";
    },
  );
  const [invalid, setInvalid] = createSignal(false);
  let gitInput: HTMLInputElement | undefined;
  createEffect(() => {
    setDocumentTitle(t("installStore.fromGit"));
  });
  const connectionsHref = () => {
    const returnPath = installReturnPathFromPrefill(
      parseInstallPrefillFromInput(gitUrl()) ?? { git: gitUrl() },
    );
    return returnPath
      ? providerConnectionsHrefForInstallReturn(returnPath)
      : PROVIDER_CONNECTIONS_PATH;
  };
  return (
    <div class="iv-page iv-browse-page iv-git-entry">
      <a class="iv-back-link" href="/new" onClick={props.backToStore}>
        <ArrowLeft size={18} aria-hidden="true" />{t("installStore.back")}
      </a>
      <header class="iv-hero iv-page-heading"><h1>{t("installStore.fromGit")}</h1></header>
      <form
        class="iv-form"
        novalidate
        onKeyDown={(event) => {
          if (event.key === "Enter" && isImeComposing(event)) {
            event.preventDefault();
          }
        }}
        onSubmit={(event) => {
        event.preventDefault();
        const parsed = parseInstallPrefillFromInput(gitUrl());
        const path = installReturnPathFromPrefill(parsed ?? { git: gitUrl() });
        if (!path) {
          setInvalid(true);
          gitInput?.focus();
          return;
        }
        navigate(path, { state: gitDraftOrigin(location) });
      }}>
        <FormField label={t("installStore.sourceUrl")} error={invalid() ? t("installStore.invalidSource") : undefined}>
          <Input
            ref={(el) => { gitInput = el; }}
            type="url"
            inputmode="url"
            name="gitUrl"
            value={gitUrl()}
            onInput={(event) => { setGitUrl(event.currentTarget.value); setInvalid(false); }}
            placeholder="https://github.com/example/service.git"
            autocomplete="off"
            spellcheck={false}
          />
        </FormField>
        <Button type="submit" variant="primary">{t("installStore.continue")}</Button>
      </form>
      <p class="iv-muted iv-git-example">
        <a href={connectionsHref()}>{t("installStore.connectFirst")}</a>
      </p>
    </div>
  );
}
