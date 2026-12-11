import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { keysNamedIn, parseCatalog } from "../../i18n-split-plugin.js";

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

describe("i18n split (MA046 startup budget)", () => {
  it("parses every English and Dutch catalog entry, or fails the build", () => {
    const english = parseCatalog(read("../i18n/messages.ts"), "\nconst en = {");
    const dutch = parseCatalog(read("../i18n/nl.ts"), "= {");
    expect(english.entries.size).toBeGreaterThan(10_000);
    expect(english.spreads).toEqual(["englishApiMessages", "englishSuccessMessages"]);
    expect(dutch.spreads).toEqual(["nlApiMessages", "nlSuccessMessages"]);
    expect(english.entries.has("tour.region")).toBe(true);
    expect(() => parseCatalog('const en = {\n  "a.b": "x",\n  weird,\n};\n', "const en = {")).toThrow(/unexpected catalog content/);
    expect(() => parseCatalog('const en = {\n  "a.b": "x" + y,\n};\n', "const en = {")).toThrow(/parsed 0 of 1/);
  });

  it("finds exact keys, template prefixes and dotted prefixes, nothing else", () => {
    const keys = ["a.one", "a.two", "b.x.one", "b.x.two", "b.y", "c.z"].sort();
    const known = new Set(keys);
    const found = (code: string) => [...keysNamedIn(code, keys, known)].sort();
    expect(found('t("a.one"); t(\'c.z\')')).toEqual(["a.one", "c.z"]);
    expect(found("t(`b.x.${kind}` as MessageKey)")).toEqual(["b.x.one", "b.x.two"]);
    expect(found('const key = "b." + rest;')).toEqual(["b.x.one", "b.x.two", "b.y"]);
    expect(found('"Done." "a.three" `${x}.one` "a"')).toEqual([]);
  });
});
