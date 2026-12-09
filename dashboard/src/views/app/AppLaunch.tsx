import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button, Spinner } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { getCapsuleApp } from "../../lib/control-api.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { exactAppScreenUrl, type AppLaunchRequest } from "../../lib/app-launch.ts";

interface Props {
  readonly capsuleId: string;
  readonly request: AppLaunchRequest;
  readonly principalId: string;
  readonly accountId: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

type LaunchState = "loading" | "unavailable";

/** Protected, exact-screen launch. This route only reads; it never mutates app state. */
export default function AppLaunch(props: Props) {
  const [state, setState] = createSignal<LaunchState>("loading");
  const [retrying, setRetrying] = createSignal(false);
  const sessionIsCurrent = currentSessionCheck();
  const principal = props.principalId;
  const account = props.accountId;
  const capsuleId = props.capsuleId;
  const expectedPath = appPageHref(capsuleId);
  let disposed = false;
  let epoch = 0;
  let requestController: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    epoch++;
    requestController?.abort();
  });

  const resolve = async () => {
    if (retrying()) return;
    const { pathname, search, hash, request } = props;
    const routeIsCurrent = () => pathname === expectedPath &&
      window.location.pathname === pathname &&
      window.location.search === search &&
      window.location.hash === hash;
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    const requestEpoch = ++epoch;
    const isCurrent = () => !disposed && epoch === requestEpoch && !controller.signal.aborted &&
      sessionIsCurrent() && props.principalId === principal && props.accountId === account &&
      props.capsuleId === capsuleId && routeIsCurrent();
    setRetrying(true);
    setState("loading");
    try {
      if (request.kind !== "launch") {
        if (isCurrent()) setState("unavailable");
        return;
      }
      const app = await getCapsuleApp(capsuleId, {
        cache: "no-store",
        signal: controller.signal,
        isCurrent,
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
      if (isCurrent()) setRetrying(false);
    }
  };

  onMount(() => { void resolve(); });

  return (
    <div class="ap-page" data-testid="app-launch" data-launch-state={state()}>
      <section class="ap-launch-state" aria-labelledby="app-launch-title">
        <h1 id="app-launch-title">{t("app.pageTitle")}</h1>
        <Show when={state() === "loading"} fallback={
          <p class="ap-muted" role="alert" data-testid="app-launch-unavailable">
            {t("app.launch.unavailable")}
          </p>
        }>
          <p class="ap-muted" role="status" aria-live="polite">
            <Spinner size={18} /> {t("common.loading")}
          </p>
        </Show>
        <div class="ap-actions">
          <Button variant="primary" type="button" busy={retrying()} disabled={state() === "loading"}
            onClick={() => void resolve()}>
            {t("common.retry")}
          </Button>
          <Button variant="secondary" href="/">{t("app.backHome")}</Button>
        </div>
      </section>
    </div>
  );
}
