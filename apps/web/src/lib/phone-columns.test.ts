import { describe, expect, it } from "vitest";
import {
  automaticPhoneColumns,
  columnsAfterPinch,
  phoneColumnsKey,
  readPhoneColumns,
  touchDistance,
  writePhoneColumns,
} from "./phone-columns.js";

describe("VI124 / MA053 phone grid columns", () => {
  it("spreading shows fewer columns, squeezing more, within 2 to 4", () => {
    expect(columnsAfterPinch(3, 1.5)).toBe(2);
    expect(columnsAfterPinch(3, 0.6)).toBe(4);
    expect(columnsAfterPinch(2, 1.5)).toBeNull();
    expect(columnsAfterPinch(4, 0.5)).toBeNull();
    expect(columnsAfterPinch(3, 1.05)).toBeNull();
    expect(columnsAfterPinch(3, Number.NaN)).toBeNull();
  });

  it("remembers the choice per library and ignores anything else", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readPhoneColumns(storage, "movies")).toBeNull();
    writePhoneColumns(storage, "movies", 4);
    expect(readPhoneColumns(storage, "movies")).toBe(4);
    expect(readPhoneColumns(storage, "series")).toBeNull();
    store.set(phoneColumnsKey("series"), "7");
    expect(readPhoneColumns(storage, "series")).toBeNull();
    expect(readPhoneColumns({ getItem: () => { throw new Error("blocked"); } }, "movies")).toBeNull();
  });

  it("starts a pinch from what the automatic rule shows", () => {
    expect(automaticPhoneColumns(375)).toBe(2);
    expect(automaticPhoneColumns(430)).toBe(3);
    expect(touchDistance({ clientX: 0, clientY: 0 }, { clientX: 3, clientY: 4 })).toBe(5);
  });
});
