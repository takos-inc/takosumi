import type { RunnerHostOption, RunnerRegistration } from "takosumi-contract";

/** A personal preference stays in its account lane while the registration
 * editor browses Workspaces. Legacy Workspace reads must still be fenced. */
export function runnerSettingsReadMatchesScope(
  readKey: string, currentKey: string | undefined, selectedWorkspace: string, currentWorkspace: string,
  confirmedAccountScope: boolean,
): boolean {
  return readKey === currentKey && (confirmedAccountScope || selectedWorkspace === currentWorkspace);
}

/** Choose the same identifying field for every option with a shared name. */
export function shortRunnerReference(id: string, ids: readonly string[]): string {
  for (const part of [(s: string) => s.slice(-8), (s: string) => s.slice(0, 8)]) {
    if (new Set(ids.map(part)).size === ids.length) return part(id);
  }
  return id;
}

/** Prefer recognizable connection names when registrations share a label. */
export function runnerRegistrationDisplayLabel(
  registration: RunnerRegistration, rows: readonly RunnerRegistration[],
  offers: readonly RunnerHostOption[] = [],
): string {
  const label = registration.destinationLabel;
  const peers = rows.filter((row) => row.destinationLabel === label);
  if (peers.length < 2) return label;
  const names = peers.map((row) => offers.find((offer) =>
    offer.connectionId === row.connectionId && offer.hostOptionId === row.hostOptionId
  )?.connectionName.trim());
  const name = names[peers.findIndex((row) => row.id === registration.id)];
  if (name && names.every(Boolean) && new Set(names).size === peers.length) {
    return `${label} · ${name}`;
  }
  const ids = peers.map((row) => row.id);
  return `${label} · ${shortRunnerReference(registration.id, ids)}`;
}
