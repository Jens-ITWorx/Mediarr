import { describe, expect, it, vi } from "vitest";
import { activeFilter } from "./ActiveFilterChips.js";

describe("activeFilter", () => {
  it("makes a chip only for a filter that narrows the list", () => {
    const clear = vi.fn();
    expect(activeFilter("format", false, "EPUB", clear)).toBeNull();
    const chip = activeFilter("format", true, "EPUB", clear);
    expect(chip).toMatchObject({ id: "format", label: "EPUB" });
    chip?.onClear();
    expect(clear).toHaveBeenCalledOnce();
  });
});
