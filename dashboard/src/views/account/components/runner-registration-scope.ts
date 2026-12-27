import type { ListRunnerRegistrationsResponse, RunnerRegistration } from "takosumi-contract";

/** Account reads may include Workspace rows; they never qualify personal installs. */
export function registrationsForScope(
  catalog: ListRunnerRegistrationsResponse,
  workspaceId?: string,
): readonly RunnerRegistration[] {
  return catalog.registrations.filter((row) => row.workspaceId === workspaceId);
}

/** A scoped registration response must not be silently treated as another lane. */
export function registrationMatchesScope(registration: RunnerRegistration, workspaceId?: string): boolean {
  return registration.workspaceId === workspaceId;
}
