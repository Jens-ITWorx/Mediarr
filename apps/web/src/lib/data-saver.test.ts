import { describe, expect, it } from "vitest";
import { dataSaverActive } from "./data-saver.js";

describe("data saver (MA022)", () => {
  it("follows the browser's signals on auto", () => {
    expect(dataSaverActive({ choice: "auto" })).toBe(false);
    expect(dataSaverActive({ choice: "auto", saveData: true })).toBe(true);
    expect(dataSaverActive({ choice: "auto", effectiveType: "3g" })).toBe(true);
    expect(dataSaverActive({ choice: "auto", effectiveType: "slow-2g" })).toBe(true);
    expect(dataSaverActive({ choice: "auto", effectiveType: "4g" })).toBe(false);
    expect(dataSaverActive({ choice: "auto", reducedDataQuery: true })).toBe(true);
  });
  it("lets the person force it either way", () => {
    expect(dataSaverActive({ choice: "on", effectiveType: "4g" })).toBe(true);
    expect(dataSaverActive({ choice: "off", saveData: true, effectiveType: "2g" })).toBe(false);
  });
});