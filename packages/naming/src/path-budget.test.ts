import { describe, expect, it } from "vitest";
import {
  DERIVED_NAME_OVERHEAD_BYTES,
  FILE_NAME_MAX_BYTES,
  NAME_MAX_BYTES,
  truncatePath,
  truncateUtf8,
  utf8Length,
} from "./sanitize.js";

const isWellFormed = (value: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);

describe("S17 — path budgets in UTF-8 bytes", () => {
  it("keeps short ASCII paths unchanged", () => {
    const p = "/data/movies/Movie (2020)/Movie (2020).mkv";
    expect(truncatePath(p)).toBe(p);
  });

  it("budgets multi-byte names in bytes, not UTF-16 units", () => {
    // 100 CJK characters = 100 UTF-16 units but 300 UTF-8 bytes
    const title = "映".repeat(100);
    const out = truncatePath(`/data/movies/${title}.mkv`, 240);
    expect(utf8Length(out)).toBeLessThanOrEqual(240);
    expect(out.endsWith(".mkv")).toBe(true);
    expect(isWellFormed(out)).toBe(true);
  });

  it("never splits a surrogate pair", () => {
    const title = "😀".repeat(120); // 4 bytes and 2 UTF-16 units each
    for (const max of [100, 101, 102, 103, 150, 240]) {
      const out = truncatePath(`/m/${title}.mkv`, max);
      expect(isWellFormed(out)).toBe(true);
      expect(utf8Length(out)).toBeLessThanOrEqual(max);
    }
    expect(truncateUtf8("a😀b", 4)).toBe("a");
    expect(truncateUtf8("a😀b", 5)).toBe("a😀");
  });

  it("leaves room for the partial and recycle names below NAME_MAX", () => {
    expect(NAME_MAX_BYTES - FILE_NAME_MAX_BYTES).toBe(DERIVED_NAME_OVERHEAD_BYTES);
    expect(DERIVED_NAME_OVERHEAD_BYTES).toBeGreaterThanOrEqual(
      utf8Length(`.${""}.mediarr-partial`)
    );
    expect(DERIVED_NAME_OVERHEAD_BYTES).toBe(utf8Length(`${crypto.randomUUID()}-`));
    // a long path budget must still cap the file name itself
    const name = "é".repeat(200); // 400 bytes
    const out = truncatePath(`/m/${name}.mkv`, 4000);
    const file = out.split("/").pop()!;
    expect(utf8Length(file)).toBeLessThanOrEqual(FILE_NAME_MAX_BYTES);
    expect(utf8Length(`.${file}.mediarr-partial`)).toBeLessThanOrEqual(NAME_MAX_BYTES);
    expect(utf8Length(`${crypto.randomUUID()}-${file}`)).toBeLessThanOrEqual(NAME_MAX_BYTES);
  });

  it("caps long directory components in bytes", () => {
    const folder = "Ü".repeat(100); // 200 bytes
    const out = truncatePath(`/m/${folder}/${folder}.mkv`, 240);
    for (const part of out.split("/").slice(0, -1)) expect(utf8Length(part)).toBeLessThanOrEqual(120);
    expect(utf8Length(out)).toBeLessThanOrEqual(240);
  });

  it("is deterministic", () => {
    const p = `/m/${"Ä".repeat(150)}/${"ß".repeat(150)}.mkv`;
    expect(truncatePath(p)).toBe(truncatePath(p));
  });
});
