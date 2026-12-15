import { describe, expect, mock, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../../");
const noop = () => null;

// AppListView is a Solid TSX view; mock JSX runtimes and child views so we can
// exercise computeTileContextMenuPosition directly in Bun under any NODE_ENV.
mock.module("react/jsx-runtime", () => ({ Fragment: noop, jsx: noop, jsxs: noop }));
mock.module("react/jsx-dev-runtime", () => ({ Fragment: noop, jsxDEV: noop }));
mock.module("@solidjs/router", () => ({
  useBeforeLeave: noop,
  useIsRouting: () => () => false,
  useLocation: () => ({ pathname: "/", search: "", hash: "", state: null }),
  useNavigate: () => noop,
  useSearchParams: () => [{}, noop],
}));
mock.module("lucide-solid", () => ({
  ExternalLink: noop,
  Inbox: noop,
  MoreVertical: noop,
  Plus: noop,
  Search: noop,
  Settings2: noop,
  Trash2: noop,
  Users: noop,
  X: noop,
}));
mock.module(resolve(root, "dashboard/src/views/apps/HomeAppGrid.tsx"), () => ({ default: noop }));
mock.module(resolve(root, "dashboard/src/views/apps/HomeInstallTile.tsx"), () => ({ createInstallTiles: () => () => [] }));
mock.module(resolve(root, "dashboard/src/views/apps/HomeLauncherSkeleton.tsx"), () => ({ default: noop }));
mock.module(resolve(root, "dashboard/src/views/account/components/auth/Page.tsx"), () => ({ default: noop }));
mock.module(resolve(root, "dashboard/src/views/apps/IncomingOwnershipTransfers.tsx"), () => ({ default: noop }));
mock.module(resolve(root, "dashboard/src/components/AppFace.tsx"), () => ({ default: noop }));
mock.module(resolve(root, "dashboard/src/components/ui/index.ts"), () => ({
  Button: noop,
  Input: noop,
  Spinner: noop,
  Toast: noop,
}));

const { computeTileContextMenuPosition } = await import(
  resolve(root, "dashboard/src/views/apps/AppListView.tsx")
);

describe("computeTileContextMenuPosition", () => {
  const menuSize = { width: 180, height: 140 };

  test("clamps below .topbar even when flipping above a tile near the top on a short/zoomed viewport", () => {
    const viewport = { width: 400, height: 220, top: 56, bottom: 220 };
    const pos = computeTileContextMenuPosition({
      anchorRect: { left: 100, right: 164, top: 70, bottom: 134, width: 64 },
      menuSize,
      viewport,
      trigger: "tile",
    });
    // minTop = topbar(56) + margin(8) = 64; never slips under .topbar.
    expect(pos.top).toBeGreaterThanOrEqual(64);
    expect(pos.top).toBe(72);
    expect(pos.maxHeight).toBe(148);
    expect(pos.top + Math.min(menuSize.height, pos.maxHeight)).toBeLessThanOrEqual(viewport.bottom - 8);
  });

  test("never places menu above .topbar on an extremely short viewport and caps maxHeight inside the clear band", () => {
    const viewport = { width: 320, height: 180, top: 56, bottom: 180 };
    const pos = computeTileContextMenuPosition({
      anchorRect: { left: 100, right: 164, top: 60, bottom: 124, width: 64 },
      menuSize,
      viewport,
      trigger: "button",
    });
    expect(pos.top).toBe(64);
    expect(pos.maxHeight).toBe(108);
    expect(pos.top + Math.min(menuSize.height, pos.maxHeight)).toBeLessThanOrEqual(viewport.bottom - 8);

    const cramped = computeTileContextMenuPosition({
      anchorRect: { left: 100, right: 164, top: 60, bottom: 124, width: 64 },
      menuSize,
      viewport: { width: 320, height: 100, top: 56, bottom: 100 },
      trigger: "button",
    });
    expect(cramped.top).toBe(64);
    expect(cramped.maxHeight).toBe(44);
  });

  test("right-click near the topbar still stays strictly below .topbar", () => {
    const pos = computeTileContextMenuPosition({
      anchorRect: { left: 80, right: 144, top: 64, bottom: 128, width: 64 },
      menuSize,
      viewport: { width: 800, height: 600, top: 56, bottom: 600 },
      trigger: "tile",
      pointer: { x: 120, y: 40 },
    });
    expect(pos.top).toBe(64);
    expect(pos.left).toBe(126);
  });

  test("flips above the anchor when near mobile-tabs without colliding with .topbar", () => {
    const pos = computeTileContextMenuPosition({
      anchorRect: { left: 100, right: 164, top: 480, bottom: 544, width: 64 },
      menuSize,
      viewport: { width: 390, height: 640, top: 56, bottom: 560 },
      trigger: "tile",
    });
    // above = 480 - 140 - 6 = 334, well clear of topbar (64) and mobile tabs (560 - 8 = 552).
    expect(pos.top).toBe(334);
    expect(pos.top + menuSize.height).toBeLessThanOrEqual(552);
  });

  test("clamps horizontal overflow on narrow screens for button and right-edge pointer triggers", () => {
    const fromRightPointer = computeTileContextMenuPosition({
      anchorRect: { left: 260, right: 304, top: 120, bottom: 164, width: 44 },
      menuSize,
      viewport: { width: 320, height: 700, top: 56, bottom: 700 },
      trigger: "tile",
      pointer: { x: 300, y: 150 },
    });
    expect(fromRightPointer.left).toBe(114);
    expect(fromRightPointer.left + menuSize.width).toBeLessThanOrEqual(312);

    const fromLeftButton = computeTileContextMenuPosition({
      anchorRect: { left: 10, right: 54, top: 120, bottom: 164, width: 44 },
      menuSize,
      viewport: { width: 320, height: 700, top: 56, bottom: 700 },
      trigger: "button",
    });
    expect(fromLeftButton.left).toBe(8);
  });
});
