/**
 * The launcher, the store grid and the add flow each had their own monogram
 * rule, so one service wore three faces: `photo-blog` came out "PB" on the
 * launcher and "PH" in the store. These lock the single rule and the icon
 * classification that decides whether there is a face to draw at all.
 */
import { describe, expect, test } from "bun:test";
import {
  appMonogram,
  managedAppIcon,
  resolveAppIcon,
} from "../../../../dashboard/src/lib/app-face.ts";

describe("appMonogram", () => {
  test("takes one letter per word so unrelated services stay distinguishable", () => {
    expect(appMonogram("photo-blog")).toBe("PB");
    expect(appMonogram("takos storage")).toBe("TS");
    expect(appMonogram("road_to_me")).toBe("RT");
    expect(appMonogram("takos.office")).toBe("TO");
    expect(appMonogram("takosumi のサンプル")).toBe("Tサ");
    expect(appMonogram("桜 の教室")).toBe("桜教");
    expect(appMonogram("森 のどか")).toBe("森の");
  });

  test("a single word gives up two letters rather than one lonely initial", () => {
    expect(appMonogram("yurucommu")).toBe("YU");
    expect(appMonogram("x")).toBe("X");
  });

  test("never renders punctuation as an app's face", () => {
    expect(appMonogram("")).toBe("?");
    expect(appMonogram("   ")).toBe("?");
    expect(appMonogram("---")).toBe("?");
    expect(appMonogram("...")).toBe("?");
  });

  test("is stable across the screens that used to disagree", () => {
    for (const name of ["photo-blog", "yurucommu", "takos-git", "A"]) {
      expect(appMonogram(name)).toBe(appMonogram(name));
      expect(appMonogram(name).length).toBeLessThanOrEqual(2);
    }
  });
});

describe("resolveAppIcon", () => {
  test("a URL icon is an image", () => {
    expect(resolveAppIcon("https://example.com/i.svg")).toEqual({
      imageSrc: "https://example.com/i.svg",
    });
  });

  test("a path icon resolves against the app's own origin", () => {
    expect(
      resolveAppIcon("/icons/app.svg", "https://app.example.com/x"),
    ).toEqual({ imageSrc: "https://app.example.com/icons/app.svg" });
  });

  test("a path icon with no app URL is no icon — never emoji text", () => {
    // Rendering it as the emoji slot would paint "/icons/app.svg" across the
    // tile face.
    expect(resolveAppIcon("/icons/app.svg")).toEqual({});
    expect(resolveAppIcon("./a.png")).toEqual({});
  });

  test("a short glyph is an emoji", () => {
    expect(resolveAppIcon("🐙")).toEqual({ emoji: "🐙" });
  });

  test("no icon is no face", () => {
    expect(resolveAppIcon(undefined)).toEqual({});
    expect(resolveAppIcon("")).toEqual({});
  });

  test("an unparseable base URL degrades to no icon instead of throwing", () => {
    expect(resolveAppIcon("/i.svg", "not a url")).toEqual({});
  });
});

describe("managedAppIcon", () => {
  const screens = [
    { url: "https://notes.example/home", icon: "/icons/notes.svg" },
    { url: "https://editor.example/" },
  ];
  test("no automatic icon from a launch host, even via a different scheme, port or screen", () => {
    expect(managedAppIcon(screens).imageSrc).toBeUndefined();
    for (const url of [
      "https://NOTES.example./icon.svg", "http://notes.example:8443/i.svg",
      "https://editor.example/icon.svg", "public/icons/repository.svg", "not an image",
    ]) expect(managedAppIcon(screens, url).imageSrc).toBeUndefined();
  });
  test("prefers published artwork, with an independent image or glyph as fallback", () => {
    const logo = "https://catalog.example/icons/1234";
    const icon = "https://cdn.example/notes.png";
    const remote = [{ ...screens[0]!, icon }];
    expect(managedAppIcon(screens, logo).imageSrc).toBe(logo);
    expect(managedAppIcon([], logo).imageSrc).toBe(logo);
    expect(managedAppIcon(remote, logo).imageSrc).toBe(logo);
    expect(managedAppIcon(remote).imageSrc).toBe(icon);
    expect(managedAppIcon([{ ...screens[0]!, icon: "📚" }]).emoji).toBe("📚");
  });
});
