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
    billing: () => import("./billing/ja.ts").then((module) => module.jaBilling),
    notifications: () =>
      import("./notifications/ja.ts").then((module) => module.jaNotifications),
    connections: () =>
      import("./connections/ja.ts").then((module) => module.jaConnections),
    errors: () => import("./errors/ja.ts").then((module) => module.jaErrors),
    flow: () => import("./flow/ja.ts").then((module) => module.jaFlow),
    runs: () => import("./runs/ja.ts").then((module) => module.jaRuns),
    app: () => import("./app/ja.ts").then((module) => module.jaApp),
    install: () => import("./install/ja.ts").then((module) => module.jaInstall),
  },
  en: {
    public: () => import("./public/en.ts").then((module) => module.enPublic),
    home: () => import("./home/en.ts").then((module) => module.enHome),
    account: () => import("./account/en.ts").then((module) => module.enAccount),
    billing: () => import("./billing/en.ts").then((module) => module.enBilling),
    notifications: () =>
      import("./notifications/en.ts").then((module) => module.enNotifications),
    connections: () =>
      import("./connections/en.ts").then((module) => module.enConnections),
    errors: () => import("./errors/en.ts").then((module) => module.enErrors),
    flow: () => import("./flow/en.ts").then((module) => module.enFlow),
    runs: () => import("./runs/en.ts").then((module) => module.enRuns),
    app: () => import("./app/en.ts").then((module) => module.enApp),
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
