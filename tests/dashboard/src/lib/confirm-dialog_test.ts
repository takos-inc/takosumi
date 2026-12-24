import { afterEach, expect, test } from "bun:test";
import {
  cancelConfirmDialog,
  useConfirmDialog,
  useConfirmDialogActions,
  useConfirmDialogState,
} from "../../../../dashboard/src/lib/confirm-dialog.ts";

const { confirm } = useConfirmDialog();
const { handleCancel, handleConfirm } = useConfirmDialogActions();
const state = useConfirmDialogState();

afterEach(handleCancel);

test("retiring a confirmation closes its dialog and resolves without consent", async () => {
  const owner = new AbortController();
  const result = confirm({ title: "Review", message: "Confirm the selected app", signal: owner.signal });
  expect(state().isOpen).toBe(true);
  owner.abort();
  expect(await result).toBe(false);
  expect(state().isOpen).toBe(false);
});

test("retiring an earlier confirmation does not close the current dialog", async () => {
  const owner = new AbortController();
  const earlier = confirm({ title: "Earlier review", message: "First app", signal: owner.signal });
  const current = confirm({ title: "Current review", message: "Second app" });
  owner.abort();
  expect(await earlier).toBe(false);
  expect(state().title).toBe("Current review");
  handleConfirm();
  expect(await current).toBe(true);
});

test("opening a new confirmation immediately resolves the superseded dialog with false", async () => {
  const first = confirm({ title: "First", message: "Old dialog" });
  const second = confirm({ title: "Second", message: "Replacement dialog" });
  expect(await first).toBe(false);
  expect(state().isOpen).toBe(true);
  expect(state().title).toBe("Second");
  handleConfirm();
  expect(await second).toBe(true);
  expect(state().isOpen).toBe(false);
});

test("cancelConfirmDialog resolves an open dialog with false and is idempotent when closed", async () => {
  const pending = confirm({ title: "Sign out", message: "Leave this session?" });
  expect(state().isOpen).toBe(true);
  cancelConfirmDialog();
  expect(await pending).toBe(false);
  expect(state().isOpen).toBe(false);
  // Repeating cancel while closed is a safe no-op.
  cancelConfirmDialog();
  expect(state().isOpen).toBe(false);
});
