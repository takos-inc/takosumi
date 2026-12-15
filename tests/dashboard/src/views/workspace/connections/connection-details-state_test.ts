import { expect, test } from "bun:test";
import {
  CONNECTION_LIST_RETURN_STATE_KEY,
  readConnectionListReturn,
  rememberConnectionListReturn,
} from "../../../../../../dashboard/src/views/workspace/connections/connection-details-state.ts";

function remember(sessionIsCurrent = () => true) {
  const id = rememberConnectionListReturn({
    workspaceId: "ws_first", connectionId: "conn_selected", capsuleId: "cap_selected", rowTop: 88, linkTop: 212,
  }, sessionIsCurrent);
  return { [CONNECTION_LIST_RETURN_STATE_KEY]: id };
}

test("only one clicked connection and app are recalled within the same workspace", () => {
  const state = remember();
  expect(JSON.stringify(state)).not.toContain("selected");
  expect(readConnectionListReturn(state, "ws_first")).toMatchObject({
    connectionId: "conn_selected", capsuleId: "cap_selected", rowTop: 88, linkTop: 212,
  });
  expect(readConnectionListReturn(state, "ws_other")).toBeUndefined();
  expect(readConnectionListReturn(state, "ws_first")).toBeUndefined();
});

test("direct URLs, a changed session, and old history entries cannot restore a connection", () => {
  expect(readConnectionListReturn(undefined, undefined)).toBeUndefined();
  let current = true;
  const state = remember(() => current);
  current = false;
  expect(readConnectionListReturn(state, "ws_first")).toBeUndefined();
  const older = remember();
  for (let index = 0; index < 6; index++) remember();
  expect(readConnectionListReturn(older, "ws_first")).toBeUndefined();
});
