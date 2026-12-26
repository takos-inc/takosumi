import { createSignal, For, onCleanup, Show } from "solid-js";
import { Button, FormField, Input } from "../../../components/ui/index.ts";
import { t } from "../../../i18n/index.ts";
import { isImeComposing } from "../../../lib/ime.ts";
import { providerAddress, providerKeyword, searchOpenTofuProviders } from "./provider-registry.ts";

export function ProviderFinder(props: {
  readonly disabled: boolean;
  readonly select: (source: string) => boolean;
}) {
  const [input, setInput] = createSignal("");
  const [results, setResults] = createSignal<string[]>([]);
  const [message, setMessage] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  let active: AbortController | undefined;
  const reset = () => {
    active?.abort();
    active = undefined;
    setLoading(false);
    setResults([]);
    setMessage("");
  };
  onCleanup(() => {
    active?.abort();
    active = undefined;
  });

  const choose = (source: string) => {
    if (props.disabled) return;
    reset();
    if (props.select(source)) setInput("");
    else setMessage(t("conn.find.unavailable"));
  };

  const submit = async () => {
    if (props.disabled || loading()) return;
    reset();
    const term = input().trim();
    if (term.includes("/")) {
      const source = providerAddress(term);
      if (source) choose(source);
      else setMessage(t("conn.find.invalid"));
      return;
    }
    if (!providerKeyword.test(term)) {
      setMessage(t("conn.find.invalid"));
      return;
    }
    const controller = new AbortController();
    active = controller;
    setLoading(true);
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const matches = await searchOpenTofuProviders(term, controller.signal);
      if (active !== controller) return;
      setResults(matches);
      if (!matches.length) setMessage(t("conn.find.empty"));
    } catch {
      if (active === controller) setMessage(t("conn.find.failed"));
    } finally {
      clearTimeout(timer);
      if (active === controller) {
        active = undefined;
        setLoading(false);
      }
    }
  };

  return (
    <form
      role="search"
      aria-label={t("conn.find.label")}
      onKeyDown={(event) => {
        if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <FormField label={t("conn.find.label")} hint={t("conn.find.hint")}>
        <Input
          type="text"
          value={input()}
          disabled={props.disabled}
          autocomplete="off"
          spellcheck={false}
          autocapitalize="none"
          placeholder={t("conn.genericEnv.providerPlaceholder")}
          onInput={(event) => {
            reset();
            setInput(event.currentTarget.value);
          }}
        />
      </FormField>
      <div class="wc-provider-results" aria-live="polite">
        <Button variant="secondary" type="submit" disabled={props.disabled || loading() || !input().trim()}>
          {loading() ? t("conn.find.loading") : input().includes("/") ? t("conn.find.use") : t("conn.find.search")}
        </Button>
        <Show when={message()}><span>{message()}</span></Show>
        <For each={results()}>
          {(source) => (
            <Button variant="ghost" type="button" disabled={props.disabled} onClick={() => choose(source)}>
              {source}
            </Button>
          )}
        </For>
      </div>
    </form>
  );
}
