import { createSignal } from "solid-js";

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  details?: { readonly label: string; readonly text: string };
  signal?: AbortSignal;
}

interface ConfirmDialogState {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  details?: ConfirmDialogOptions["details"];
  resolve: ((value: boolean) => void) | null;
}

const initialState: ConfirmDialogState = {
  isOpen: false,
  title: "",
  message: "",
  resolve: null,
};

const [confirmDialogState, setConfirmDialogState] = createSignal(initialState);

export function useConfirmDialog() {
  const confirm = ({ signal, ...options }: ConfirmDialogOptions): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (signal?.aborted) return resolve(false);
      let settled = false;
      const finish = (accepted: boolean) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        resolve(accepted);
      };
      const abort = () => {
        setConfirmDialogState((current) =>
          current.resolve === finish ? { ...initialState } : current,
        );
        finish(false);
      };
      signal?.addEventListener("abort", abort, { once: true });
      setConfirmDialogState((prev) => {
        prev.resolve?.(false);
        return {
          isOpen: true,
          ...options,
          resolve: finish,
        };
      });
    });

  return { confirm };
}

export function cancelConfirmDialog(): void {
  setConfirmDialogState((prev) => {
    if (!prev.isOpen && !prev.resolve) return prev;
    prev.resolve?.(false);
    return { ...initialState };
  });
}

export function useConfirmDialogState() {
  return confirmDialogState;
}

export function hasPendingConfirm(): boolean {
  return confirmDialogState().isOpen;
}

export function useConfirmDialogActions() {
  const handleConfirm = () => {
    setConfirmDialogState((prev) => {
      if (!prev.isOpen && !prev.resolve) return prev;
      prev.resolve?.(true);
      return { ...initialState };
    });
  };

  const handleCancel = () => {
    cancelConfirmDialog();
  };

  return { handleConfirm, handleCancel };
}
