import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import { useLocation, useParams } from "@solidjs/router";
import Page from "../account/components/auth/Page.tsx";
import { Button, Spinner } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { getCapsuleApp } from "../../lib/control-api-apps.ts";
import { matchesAppPagePath } from "../../lib/app-links.ts";
import { exactAppScreenUrl, parseAppLaunchRequest, type AppLaunchRequest } from "../../lib/app-launch.ts";

export default function AppShortcut() {
  const params = useParams();
  const location = useLocation();
  const launch = createMemo(() => parseAppLaunchRequest(location.search));
  return (
    <Page title={t("app.pageTitle")}>
      {(session) => (
        <Show when={params.id ?? ""} keyed>
          {(id) => (
            <Show when={launch()} keyed>
              {(request) => (
                <AppLaunch
                  capsuleId={id}
                  request={request}
                  pathname={location.pathname}
                  search={location.search}
                  hash={location.hash}
                  principalId={session().subject}
                  accountId={session().primaryAccountId ?? session().subject}
                />
              )}
            </Show>
          )}
        </Show>
      )}
    </Page>
  );
}

interface Props {
  readonly capsuleId: string;
  readonly request: AppLaunchRequest;
  readonly principalId: string;
  readonly accountId: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

type LaunchState = "loading" | "unavailable" | "invalid" | "changed";

/** Protected, exact-screen launch. This route only reads; it never mutates app state. */
function AppLaunch(props: Props) {
  const [state, setState] = createSignal<LaunchState>("loading");
  const [retrying, setRetrying] = createSignal(false);
  const sessionIsCurrent = currentSessionCheck();
  const principal = props.principalId;
  const account = props.accountId;
  const capsuleId = props.capsuleId;
  let disposed = false;
  let epoch = 0;
  let requestController: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    epoch++;
    requestController?.abort();
  });

  const resolve = async (initial = false) => {
    if (retrying()) return;
    const { pathname, search, hash, request } = props;
    const routeIsCurrent = () => matchesAppPagePath(pathname, capsuleId) &&
      window.location.pathname === pathname &&
      window.location.search === search &&
      window.location.hash === hash;
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    const requestEpoch = ++epoch;
    const ownsView = () => !disposed && epoch === requestEpoch && !controller.signal.aborted &&
      sessionIsCurrent() && props.principalId === principal && props.accountId === account &&
      props.capsuleId === capsuleId;
    const isCurrent = () => ownsView() && routeIsCurrent();
    setRetrying(true);
    setState("loading");
    try {
      if (request.kind !== "launch" || !matchesAppPagePath(pathname, capsuleId)) {
        if (ownsView()) setState("invalid");
        return;
      }
      const app = await getCapsuleApp(capsuleId, {
        cache: "no-store",
        signal: controller.signal,
        isCurrent,
        ...(initial ? { reuseRecentSharedAuthProbe: true } : {}),
      });
      if (!isCurrent()) return;
      if (app.capsuleId !== capsuleId || !app.workspaceId || app.status === "destroyed") {
        setState("unavailable");
        return;
      }
      const target = exactAppScreenUrl(app, capsuleId, request.interfaceId);
      if (!target || !isCurrent()) {
        setState("unavailable");
        return;
      }
      window.location.replace(target);
    } catch {
      if (isCurrent()) setState("unavailable");
    } finally {
      // A history or fragment change can retire the read without unmounting
      // this view. Never redirect the old request or leave a spinner behind.
      if (ownsView()) {
        if (!routeIsCurrent()) setState("changed");
        setRetrying(false);
      }
    }
  };

  onMount(() => { void resolve(true); });

  return (
    <section class="route-loading" data-testid="app-launch" data-launch-state={state()} aria-labelledby="app-launch-title">
      <h1 class="tg-page-title" id="app-launch-title">{t("app.pageTitle")}</h1>
      <Show when={state() === "loading"} fallback={
        <p role="alert" data-testid="app-launch-unavailable">
          {t(state() === "invalid" ? "app.launch.invalid"
            : state() === "changed" ? "app.launch.changed" : "app.launch.unavailable")}
        </p>
      }>
        <p role="status"><Spinner decorative size={18} />{t("app.launch.opening")}</p>
      </Show>
      <div class="tg-page-actions">
        <Show when={state() === "unavailable"}>
          <Button variant="primary" type="button" disabled={retrying()} onClick={() => void resolve()}>
            {t("common.retry")}
          </Button>
        </Show>
        <Button variant="secondary" href="/">{t("app.backHome")}</Button>
      </div>
    </section>
  );
}
