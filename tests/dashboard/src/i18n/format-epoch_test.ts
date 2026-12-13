import { expect, test } from "bun:test";
import {
  formatDate,
  formatDateTime,
  locale,
  setLocale,
  formatEpochDateTime,
} from "../../../../dashboard/src/i18n/index.ts";

test("epoch timestamps format like ISO ones and never throw", () => {
  const ms = Date.UTC(2026, 9, 13, 12, 0, 0);
  expect(formatEpochDateTime(ms)).toBe(
    formatDateTime(new Date(ms).toISOString()),
  );
  // `new Date(x).toISOString()` throws a RangeError for these.
  for (const bad of [8.64e15 + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(formatEpochDateTime(bad)).toBe("-");
  }
  expect(formatEpochDateTime(undefined)).toBe("-");
});

test("a render shares date formats across rows but not languages or later renders", async () => {
  const previous = locale();
  const Native = Intl.DateTimeFormat;
  const time = Date.UTC(2025, 5, 20, 8, 12, 53);
  const iso = new Date(time).toISOString();
  const expected = (tag: string) => [
    new Native(tag, { dateStyle: "medium" }).format(time),
    new Native(tag, { dateStyle: "medium", timeStyle: "short" }).format(time),
  ];
  await setLocale("ja");
  let count = 0;
  try {
    Intl.DateTimeFormat = new Proxy(Native, {
      construct(target, args) {
        count++;
        return Reflect.construct(target, args);
      },
    });
    const ja = expected("ja-JP");
    const en = expected("en-US");
    for (let index = 0; index < 20; index++) {
      expect([formatDate(iso), formatDateTime(iso)]).toEqual(ja);
    }
    expect(count).toBe(2);
    // The synchronous dictionary changes inside this same turn.
    void setLocale("en");
    expect([formatDate(iso), formatDateTime(iso)]).toEqual(en);
    expect(count).toBe(4);
    await Promise.resolve();
    expect(formatDateTime(iso)).toBe(en[1]);
    expect(count).toBe(5);
    expect(formatDateTime("invalid")).toBe("invalid");
    expect(formatDate("invalid")).toBe("invalid");
    expect(count).toBe(5);
  } finally {
    Intl.DateTimeFormat = Native;
    await setLocale(previous);
  }
});
