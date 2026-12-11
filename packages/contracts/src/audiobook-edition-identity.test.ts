import { expect, it } from "vitest";
import {
  parseAudiobookEditionIdentityChanges as parse,
  audiobookNarratorSetKey as key,
} from "./audiobook-edition-identity.js";
it("compares narrator sets structurally without changing credits, case or language", () => {
  expect(key(["B", " A ", "a"])).toBe(key(["a", "b"]));
  expect(key(["A|B"])).not.toBe(key(["A", "B"]));
  expect(parse({ narrators: ["B", "A"], language: "nl-BE", abridged: null })).toEqual({
    narrators: ["B", "A"],
    language: "nl-BE",
    abridged: null,
  });
  expect(parse({ narrators: [], language: null, abridged: false })).not.toBeNull();
});
it.each([
  {},
  { narrators: null },
  { narrators: [""] },
  { narrators: [" A"] },
  { narrators: ["A", "a"] },
  { narrators: ["A\nB"] },
  { narrators: ["x".repeat(4097)] },
  { narrators: Array.from({ length: 129 }, (_, i) => String(i)) },
  { narrators: Array.from({ length: 9 }, (_, i) => String(i) + "x".repeat(2000)) },
  { language: "" },
  { language: " en" },
  { language: "en " },
  { language: "English" },
  { abridged: 0 },
  { abridged: "false" },
  { abridged: undefined },
  { publisher: "other" },
])("refuses malformed or unbounded new fields %j", (input) => expect(parse(input)).toBeNull());
