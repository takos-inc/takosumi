/** Personal cloud connections are a primary destination. */
import "../../styles/settings-surface.css";
import "../../styles/connections-views.css";
import { createSignal, Show } from "solid-js";
import { Plus } from "lucide-solid";
import Page from "../account/components/auth/Page.tsx";
import { Button, PageHeader } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import ConnectionsTab, { preloadConnectionCreateForm } from "./tabs/ConnectionsTab.tsx";

export default function ConnectionsView() {
  const [createFormOpen, setCreateFormOpen] = createSignal(false);
  const [hasConnections, setHasConnections] = createSignal(false);

  return (
    <Page title={t("nav.connections")}>
      {() => (
        <div class="acct-page tg-settings-page connections-page">
          <PageHeader
            title={t("nav.connections")}
            actions={
              <Show when={hasConnections() && !createFormOpen()}>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  icon={<Plus size={16} />}
                  data-add-connection
                  aria-label={t("conn.add.open")}
                  title={t("conn.add.open")}
                  onPointerEnter={preloadConnectionCreateForm}
                  onFocus={preloadConnectionCreateForm}
                  onTouchStart={preloadConnectionCreateForm}
                  onClick={() => setCreateFormOpen(true)}
                >
                  <span class="conn-add-label">{t("conn.add.open")}</span>
                </Button>
              </Show>
            }
          />
          <ConnectionsTab
            createFormOpen={createFormOpen()}
            onCreateFormOpenChange={setCreateFormOpen}
            onHasConnectionsChange={setHasConnections}
            hideInlineAddButton
          />
        </div>
      )}
    </Page>
  );
}
