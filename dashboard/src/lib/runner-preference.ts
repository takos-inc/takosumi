import { createMemo, createSignal, onCleanup } from "solid-js";

interface Scope {
  readonly subject: string;
  readonly accountId: string;
  readonly workspaceId?: string;
}

export function runnerPreferenceKey(scope: Scope): string {
  return "takosumi.runner.v1:" + JSON.stringify([scope.subject, scope.accountId, scope.workspaceId || null]);
}

const valid = (value: string) => value === "" || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);

/** Empty uses the configured default. Null blocks a silent fallback on read failure. */
export function readRunnerPreference(key: string, storage?: Storage): string | null {
  try {
    const value = (storage ?? window.localStorage).getItem(key) ?? "";
    return valid(value) ? value : null;
  } catch {
    return null;
  }
}

export function createRunnerPreference(scope: () => Scope) {
  const key = createMemo(() => runnerPreferenceKey(scope()));
  const [revision, notify] = createSignal(0);
  const refresh = () => notify((value) => value + 1);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === key() || event.key === key() + ":revision") refresh();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("pageshow", refresh);
  onCleanup(() => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("pageshow", refresh);
  });
  const value = createMemo(() => {
    revision();
    return readRunnerPreference(key());
  });
  return {
    value, key, revision,
    synchronized(savedRevision: number) {
      try {
        window.localStorage.removeItem(key());
        window.localStorage.setItem(key() + ":revision", String(savedRevision));
      } catch {
        // Browser storage is optional once the service has confirmed the write.
      } finally {
        refresh();
      }
    },
    save(next: string) {
      if (!valid(next)) return false;
      try {
        window.localStorage.setItem(key(), next);
        refresh();
        return value() === next;
      } catch {
        return false;
      }
    },
    current: () => readRunnerPreference(key()),
  };
}
