import { routeModule } from "../../lib/route-module.ts";

export type AppInstallStoreMetaModule = typeof import("./AppInstallStoreMeta.tsx");
export type TcsDetailModule = typeof import("../../lib/tcs-detail.ts");

const loadStoreMeta = routeModule(() => import("./AppInstallStoreMeta.tsx"));
let cachedStoreMeta: AppInstallStoreMetaModule | undefined;
let inflightStoreMeta: Promise<AppInstallStoreMetaModule> | undefined;

const loadTcsDetail = routeModule(() => import("../../lib/tcs-detail.ts"));
let cachedTcsDetail: TcsDetailModule | undefined;
let inflightTcsDetail: Promise<TcsDetailModule> | undefined;

export function peekStoreMeta(): AppInstallStoreMetaModule | undefined {
  return cachedStoreMeta;
}

export function ensureStoreMeta(): Promise<AppInstallStoreMetaModule> {
  if (cachedStoreMeta) return Promise.resolve(cachedStoreMeta);
  if (!inflightStoreMeta) {
    inflightStoreMeta = loadStoreMeta().then(
      (mod) => {
        cachedStoreMeta = mod;
        inflightStoreMeta = undefined;
        return mod;
      },
      (error) => {
        inflightStoreMeta = undefined;
        throw error;
      },
    );
  }
  return inflightStoreMeta;
}

export function ensureTcsDetail(): Promise<TcsDetailModule> {
  if (cachedTcsDetail) return Promise.resolve(cachedTcsDetail);
  if (!inflightTcsDetail) {
    inflightTcsDetail = loadTcsDetail().then(
      (mod) => {
        cachedTcsDetail = mod;
        inflightTcsDetail = undefined;
        return mod;
      },
      (error) => {
        inflightTcsDetail = undefined;
        throw error;
      },
    );
  }
  return inflightTcsDetail;
}
