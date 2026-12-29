/** Standalone browser loader; shared translation/formatting lives in runtime. */
import {
  applyLocale,
  locale,
  setLocaleLoadState,
  type Locale,
  type MessageKey,
  type PageMessageScope,
} from "./runtime.ts";
import { createI18nLoader, type SliceLoaders } from "./loader.ts";

export type { Locale, MessageKey, PageMessageScope };
export { locale };

// Keep preloads scoped to one language and one slice. Combining conditional
// imports in a single expression can make the bundler request both locales.
const sliceLoaders: SliceLoaders = {
  ja: {
    public: () => import("./public/ja.ts").then((module) => module.jaPublic),
    home: () => import("./home/ja.ts").then((module) => module.jaHome),
    account: () => import("./account/ja.ts").then((module) => module.jaAccount),
    usage: () => import("./usage/ja.ts").then((module) => module.jaUsage),
    "commercial-billing": () =>
      import("./commercial-billing/ja.ts").then(
        (module) => module.jaCommercialBilling,
      ),
    notifications: () =>
      import("./notifications/ja.ts").then((module) => module.jaNotifications),
    connections: () =>
      import("./connections/ja.ts").then((module) => module.jaConnections),
    "connection-usage": () =>
      import("./connection-usage/ja.ts").then((module) => module.jaConnectionUsage),
    "run-errors": () =>
      import("./run-errors/ja.ts").then((module) => module.jaRunErrors),
    "error-copy": () =>
      import("./error-copy/ja.ts").then((module) => module.jaErrorCopy),
    runs: () => import("./runs/ja.ts").then((module) => module.jaRuns),
    "run-review": () =>
      import("./run-review/ja.ts").then((module) => module.jaRunReview),
    "app-overview": () =>
      import("./app-overview/ja.ts").then((module) => module.jaAppOverview),
    "app-manage": () =>
      import("./app-manage/ja.ts").then((module) => module.jaAppManage),
    "app-phone": () =>
      import("./app-phone/ja.ts").then((module) => module.jaAppPhone),
    install: () => import("./install/ja.ts").then((module) => module.jaInstall),
  },
  en: {
    public: () => import("./public/en.ts").then((module) => module.enPublic),
    home: () => import("./home/en.ts").then((module) => module.enHome),
    account: () => import("./account/en.ts").then((module) => module.enAccount),
    usage: () => import("./usage/en.ts").then((module) => module.enUsage),
    "commercial-billing": () =>
      import("./commercial-billing/en.ts").then(
        (module) => module.enCommercialBilling,
      ),
    notifications: () =>
      import("./notifications/en.ts").then((module) => module.enNotifications),
    connections: () =>
      import("./connections/en.ts").then((module) => module.enConnections),
    "connection-usage": () =>
      import("./connection-usage/en.ts").then((module) => module.enConnectionUsage),
    "run-errors": () =>
      import("./run-errors/en.ts").then((module) => module.enRunErrors),
    "error-copy": () =>
      import("./error-copy/en.ts").then((module) => module.enErrorCopy),
    runs: () => import("./runs/en.ts").then((module) => module.enRuns),
    "run-review": () =>
      import("./run-review/en.ts").then((module) => module.enRunReview),
    "app-overview": () =>
      import("./app-overview/en.ts").then((module) => module.enAppOverview),
    "app-manage": () =>
      import("./app-manage/en.ts").then((module) => module.enAppManage),
    "app-phone": () =>
      import("./app-phone/en.ts").then((module) => module.enAppPhone),
    install: () => import("./install/en.ts").then((module) => module.enInstall),
  },
};

const browserLoader = createI18nLoader({
  loaders: sliceLoaders,
  getLocale: locale,
  applyLocale,
  setLocaleLoadState,
  getLocation: () => (typeof window !== "undefined" ? window.location : undefined),
});

/** Resolve the initial route's dictionary slices before mounting translated UI. */
export const initializeI18n = browserLoader.initializeI18n;

/** Load a route's required dictionary slices in parallel with its code chunk. */
export const ensurePageMessages = browserLoader.ensurePageMessages;

/** Scope a synchronous preload call whose lazy wrapper invokes `ensurePageMessages()`. */
export const withPageMessageScope = browserLoader.withPageMessageScope;

/** Provide the live router location so in-flight SPA transitions infer the destination scope. */
export const setPageMessageLocation = browserLoader.setPageMessageLocation;

/** Commit a locale only after all active/visited slices load; ignore stale requests. */
export const setLocale = browserLoader.setLocale;

export {
  localeLoadState,
  t,
  setDocumentTitle,
  intlLocale,
  formatDateTime,
  formatEpochDateTime,
  formatDate,
  relativeTime,
} from "./runtime.ts";
