import { expect, test } from "bun:test";
import { PUBLIC_SESSION_CONTROL_ENDPOINTS } from "../../../../accounts/service/src/control-route-inventory.ts";
import { createTakosumiOpenApiDocument } from "../../../../core/api/openapi.ts";

test("composed OpenAPI contains every public session route and its exact count", () => {
  const document = createTakosumiOpenApiDocument({ publicSessionControlEndpoints: PUBLIC_SESSION_CONTROL_ENDPOINTS });
  expect(document["x-takos-public-session-endpoint-count"]).toBe(PUBLIC_SESSION_CONTROL_ENDPOINTS.length);
  const ids = new Set<string>();
  for (const endpoint of PUBLIC_SESSION_CONTROL_ENDPOINTS) {
    const method = endpoint.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
    const operation = document.paths[endpoint.path]?.[method];
    expect(operation?.summary).toBe(endpoint.summary);
    expect(operation?.security).toEqual([{ accountSession: [] }, { accountsBearer: [] }]);
    expect(ids.has(operation!.operationId)).toBe(false);
    ids.add(operation!.operationId);
  }
  expect(document.paths["/api/v1/apps"]?.get).toBeDefined();
  expect(document.paths["/api/v1/ownership-transfers/{transferId}/accept"]?.post?.parameters)
    .toContainEqual({ name: "transferId", in: "path", required: true, schema: { type: "string" } });
  expect(document.paths["/internal/v1/workspaces"]).toBeUndefined();
});

test("Core without an Accounts composition does not claim unmounted app routes", () => {
  const document = createTakosumiOpenApiDocument();
  expect(document.paths["/api/v1/apps"]).toBeUndefined();
  expect(document["x-takos-public-session-endpoint-count"]).toBeUndefined();
});


test("install, update and recovery actions are discoverable through the session API", () => {
  const { paths } = createTakosumiOpenApiDocument({ publicSessionControlEndpoints: PUBLIC_SESSION_CONTROL_ENDPOINTS });
  for (const path of [
    "/api/v1/install-plans/runner-preference",
    "/api/v1/workspaces/{workspaceId}/install-plans/runner-preference",
    "/api/v1/runner-registrations",
    "/api/v1/capsules/{capsuleId}/revision-plans",
  ]) {
    expect(paths[path]?.get).toBeDefined();
  }
  for (const path of [
    "/api/v1/runner-registrations",
    "/api/v1/capsules/{capsuleId}/uninstall-review",
    "/api/v1/capsules/{capsuleId}/retry-initial-plan-review",
    "/api/v1/state-versions/{stateVersionId}/rollback-plan-if-current-review",
  ]) {
    expect(paths[path]?.post).toBeDefined();
  }
  expect(paths["/api/v1/runner-registrations/{registrationId}"]?.delete).toBeDefined();
  const parameters = paths["/api/v1/install-plans"]?.get?.parameters;
  for (const name of ["open", "includeFailed", "cursor"]) {
    expect(parameters?.some(parameter => parameter.name === name)).toBe(true);
  }
});

test("app transfer queries and personal source resolution reach composed OpenAPI", () => {
  const document = createTakosumiOpenApiDocument({ publicSessionControlEndpoints: PUBLIC_SESSION_CONTROL_ENDPOINTS });
  for (const path of ["/api/v1/capsules/{capsuleId}/ownership-transfers", "/api/v1/ownership-transfers"]) {
    expect(document.paths[path]?.get?.parameters).toContainEqual({ name: "state", in: "query", schema: { type: "string", enum: ["pending"], default: "pending" } });
  }
  expect(document.paths["/api/v1/source-ref-resolutions"]?.get).toBeUndefined();
  expect(document.paths["/api/v1/source-ref-resolutions"]?.post).toBeDefined();
  expect(document.paths["/api/v1/connections"]?.get?.parameters?.some(parameter => parameter.name === "projection")).toBe(true);
});


test("revision re-adoption context advertises exact authenticated read and required target query", () => {
  const path = "/api/v1/capsules/{capsuleId}/install-config-re-adoption-context";
  const document = createTakosumiOpenApiDocument({ publicSessionControlEndpoints: PUBLIC_SESSION_CONTROL_ENDPOINTS });
  const operation = document.paths[path]?.get;
  expect(operation).toBeDefined();
  expect(operation?.security).toEqual([{ accountSession: [] }, { accountsBearer: [] }]);
  expect(operation?.parameters).toContainEqual({ name: "capsuleId", in: "path", required: true, schema: { type: "string" } });
  expect(operation?.parameters).toContainEqual({ name: "revisionPlanId", in: "query", required: true, schema: { type: "string", minLength: 1, maxLength: 256 } });
  expect(document.paths[path]?.post).toBeUndefined();
  expect(PUBLIC_SESSION_CONTROL_ENDPOINTS.filter(endpoint => endpoint.path === path).map(endpoint => ({ method: endpoint.method, auth: endpoint.auth }))).toEqual([{ method: "GET", auth: "account-session" }]);
  expect(createTakosumiOpenApiDocument().paths[path]).toBeUndefined();
});
