// Available even when the first language download stalls.
export const bootMessages = {
  ja: {
    "common.loading": "読み込み中…",
    "common.startupFailed": "読み込めません",
    "common.startupRetry": "接続を確認して、もう一度読み込んでください。",
    "common.startupSlow": "読み込みに時間がかかっています。",
    "common.startupOffline": "オフラインです。接続が戻ると再読み込みできます。",
    "errorBoundary.reload": "再読み込み",
  },
  en: {
    "common.loading": "Loading…",
    "common.startupFailed": "Couldn't open this screen",
    "common.startupRetry": "Check your connection and reload to try again.",
    "common.startupSlow": "Loading is taking longer than usual.",
    "common.startupOffline": "You're offline. You can reload when you're back online.",
    "errorBoundary.reload": "Reload",
  },
} as const;
