import { describe, expect, it } from "vitest";
import { englishCatalog, type MessageKey } from "./messages.js";
import { nl } from "./nl.js";

const placeholders = (text: string) =>
  [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();

describe("Dutch catalog", () => {
  it("translates every English key and nothing else", () => {
    const english = Object.keys(englishCatalog).sort();
    expect(Object.keys(nl).sort()).toEqual(english);
  });

  it("keeps every placeholder of the English text", () => {
    const mismatched = (Object.keys(nl) as MessageKey[]).filter(
      (key) =>
        JSON.stringify(placeholders(nl[key]!)) !== JSON.stringify(placeholders(englishCatalog[key]))
    );
    expect(mismatched).toEqual([]);
  });
});
