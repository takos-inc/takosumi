import { describe, expect, test } from "bun:test";
import {
  appMonogram,
  appMonogramTone,
} from "../../../../../dashboard/src/lib/app-face.ts";
import {
  tcsBadgeLabel,
  tcsCategoryLabel,
  tcsProviderLabel,
} from "../../../../../dashboard/src/views/store/store-labels.ts";

describe("Store labels", () => {
  test("renders TCS internal category keys as user-facing labels", () => {
    expect(tcsCategoryLabel("building_block", "ja")).toBe("基盤");
    expect(tcsCategoryLabel("example", "ja")).toBe("サンプル");
    expect(tcsCategoryLabel("service", "ja")).toBe("サービス");
    expect(tcsCategoryLabel("productivity", "ja")).toBe("仕事・文書");
    expect(tcsCategoryLabel("templates", "ja")).toBe("テンプレート");
    expect(tcsCategoryLabel("workspace", "ja")).toBe("ワークスペース");
    expect(tcsCategoryLabel("starter", "ja")).toBe("スターター");
    expect(tcsCategoryLabel("developer", "ja")).toBe("開発");
    expect(tcsCategoryLabel("app", "ja")).toBe("アプリ");
    expect(tcsCategoryLabel("communication", "ja")).toBe("コミュニケーション");
    expect(tcsCategoryLabel("Communication", "ja")).toBe("コミュニケーション");

    expect(tcsCategoryLabel("building_block", "en")).toBe("Building blocks");
    expect(tcsCategoryLabel("communication", "en")).toBe("Communication");
    expect(tcsCategoryLabel("starter", "en")).toBe("Starter");
    expect(tcsCategoryLabel("developer", "en")).toBe("Developer");
    expect(tcsCategoryLabel("app", "en")).toBe("Apps");
    expect(tcsCategoryLabel("custom_provider", "en")).toBe("Custom Provider");
  });

  test("renders provider and badge values without raw internal tokens", () => {
    expect(tcsProviderLabel("takosumi")).toBe("Takosumi");
    expect(tcsProviderLabel("cloudflare")).toBe("Cloudflare");
    expect(tcsProviderLabel("aws")).toBe("AWS");
    expect(tcsBadgeLabel("official", "ja")).toBe("公式");
  });

  test("avoids Japanese prefix monogram collisions and derives consistent category tones", () => {
    expect(appMonogram("ゆるこみゅ")).toBe("ゆこ");
    expect(appMonogram("ゆるみーと")).toBe("ゆみ");
    expect(appMonogram("ゆるこみゅ")).not.toBe(appMonogram("ゆるみーと"));
    expect(appMonogram("共有オフィス")).toBe("共オ");
    expect(appMonogram("YuruCommu")).toBe("YC");
    expect(appMonogramTone("developer")).toBe("worker");
    expect(appMonogramTone("storage")).toBe("storage");
    expect(appMonogramTone("social")).toBe("site");
    expect(appMonogramTone(undefined)).toBe("default");
  });
});
