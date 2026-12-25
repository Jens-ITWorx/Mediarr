import { expect, it } from "vitest";
import { calibreLibraryChoices, calibreMaxMiB } from "./calibre-handoff.js";

it("accepts only a whole Calibre size cap from 1 to 2048 MiB", () => {
  expect(calibreMaxMiB("512")).toBe(512);
  expect(calibreMaxMiB(" 1 ")).toBe(1);
  expect(calibreMaxMiB("2048")).toBe(2048);
  for (const bad of ["", "0", "2049", "1.5", "-3", "abc", "99999"]) expect(calibreMaxMiB(bad)).toBeNull();
});

it("offers the libraries Calibre reports, marking the default, and nothing before they load", () => {
  expect(calibreLibraryChoices(undefined)).toBeNull();
  expect(calibreLibraryChoices({ libraries: [] })).toBeNull();
  expect(calibreLibraryChoices({ libraries: [{ id: "Calibre_Library", name: "Calibre Library", default: true }, { id: 3, name: "x" }, { id: "Comics", name: "Comics", default: false }] }))
    .toEqual([{ id: "Calibre_Library", name: "Calibre Library", default: true }, { id: "Comics", name: "Comics", default: false }]);
});
