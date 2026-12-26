import type {
  ListRunnerRegistrationsResponse,
  RegisterRunnerDestinationRequest,
  RegisterRunnerDestinationResponse,
  RunnerHostOption,
  RunnerRegistration,
} from "takosumi-contract";
import { BASE } from "./control-api-core.ts";
import { controlFetch, type RequestOpts } from "./control-transport.ts";

type Scope = Pick<RequestOpts, "isCurrent" | "signal">;
const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;

function checkedOption(value: RunnerHostOption): RunnerHostOption {
  if (!value || !id.test(value.hostOptionId) || !id.test(value.connectionId) ||
    !value.connectionName || !value.destinationLabel || !value.providerSource ||
    !digest.test(value.standardImageDigest) ||
    !digest.test(value.expectedConnectionRevision) || value.costOwner !== "customer") {
    throw new Error("Invalid Runner host option");
  }
  return value;
}

function checkedRegistration(value: RunnerRegistration): RunnerRegistration {
  if (!value || !id.test(value.id) || !id.test(value.profileId) ||
    !id.test(value.connectionId) || !id.test(value.hostOptionId) ||
    (value.workspaceId !== undefined && !id.test(value.workspaceId)) ||
    !value.destinationLabel || !digest.test(value.imageDigest) ||
    !Number.isSafeInteger(value.revision) || value.revision < 1 ||
    !["active", "unavailable"].includes(value.status)) {
    throw new Error("Invalid Runner registration");
  }
  return value;
}

export async function readRunnerRegistrations(workspaceId?: string, scope: Scope = {}):
  Promise<ListRunnerRegistrationsResponse> {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  const result = await controlFetch<ListRunnerRegistrationsResponse>(
    `${BASE}/runner-registrations${query}`, { ...scope, cache: "no-store" },
  );
  if (!Array.isArray(result.options) || !Array.isArray(result.registrations)) {
    throw new Error("Invalid Runner registration catalog");
  }
  return {
    options: result.options.map(checkedOption),
    registrations: result.registrations.map(checkedRegistration),
  };
}

export async function registerRunnerDestination(request: RegisterRunnerDestinationRequest,
  scope: Scope = {}): Promise<RunnerRegistration> {
  const result = await controlFetch<RegisterRunnerDestinationResponse>(
    `${BASE}/runner-registrations`, { ...scope, method: "POST", body: request },
  );
  return checkedRegistration(result.registration);
}

export async function removeRunnerDestination(idValue: string, expectedRevision: number,
  scope: Scope = {}): Promise<void> {
  if (!id.test(idValue) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new Error("Invalid Runner registration removal");
  }
  await controlFetch<{ removed: true }>(
    `${BASE}/runner-registrations/${encodeURIComponent(idValue)}`,
    { ...scope, method: "DELETE", body: { expectedRevision } },
  );
}
