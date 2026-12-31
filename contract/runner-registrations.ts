/** Provider Connections do not imply an OCI launcher. Options are published only
 * after an operator has enrolled and verified the launch path and image pin. */
export interface RunnerHostOption {
  readonly hostOptionId: string;
  readonly connectionId: string;
  readonly connectionName: string;
  readonly destinationLabel: string;
  readonly providerSource: string;
  readonly standardImageDigest: `sha256:${string}`;
  readonly expectedConnectionRevision: `sha256:${string}`;
  readonly costOwner: "customer";
}

export interface RunnerRegistration {
  readonly id: string;
  readonly profileId: string;
  readonly connectionId: string;
  readonly hostOptionId: string;
  readonly workspaceId?: string;
  readonly destinationLabel: string;
  readonly imageDigest: `sha256:${string}`;
  readonly revision: number;
  readonly status: "active" | "unavailable";
}

export interface ListRunnerRegistrationsResponse {
  readonly options: readonly RunnerHostOption[];
  readonly registrations: readonly RunnerRegistration[];
}

export interface RegisterRunnerDestinationRequest {
  readonly connectionId: string;
  readonly hostOptionId: string;
  readonly expectedConnectionRevision: `sha256:${string}`;
  readonly workspaceId?: string;
  readonly acceptedCustomerComputeCost: true;
}

export interface RegisterRunnerDestinationResponse {
  readonly registration: RunnerRegistration;
}

export interface RemoveRunnerDestinationRequest {
  readonly expectedRevision: number;
}

/** Trusted Control composition port. The implementation rechecks live
 * Connection, host enrollment and immutable image before each mutation. */
export interface RunnerRegistrationPort {
  list(subject: string, workspaceId?: string): Promise<ListRunnerRegistrationsResponse>;
  register(input: RegisterRunnerDestinationRequest & { readonly subject: string }):
    Promise<RegisterRunnerDestinationResponse>;
  remove(input: RemoveRunnerDestinationRequest & { readonly subject: string; readonly id: string }):
    Promise<boolean>;
}
