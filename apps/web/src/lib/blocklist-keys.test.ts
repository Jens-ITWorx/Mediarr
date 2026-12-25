import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { BLOCKLIST_FIRST_PAGE_KEY, blocklistQueryKey } from "./blocklist-keys.js";

describe("blocklist query keys", () => {
  it("finds the panel's unfiltered first page under the tab count's key", () => {
    const qc = new QueryClient();
    // what BlocklistPanel stores when it shows the first page without filters
    qc.setQueryData(blocklistQueryKey(0, "", "", null), { total: 7 });
    expect(qc.getQueryData<{ total: number }>(BLOCKLIST_FIRST_PAGE_KEY)?.total).toBe(7);
  });

  it("keeps filtered pages apart from the count", () => {
    expect(blocklistQueryKey(0, "x", "", null)).not.toEqual(BLOCKLIST_FIRST_PAGE_KEY);
    expect(blocklistQueryKey(0, "", "", "2025-12-24T00:00:00.000Z")).not.toEqual(BLOCKLIST_FIRST_PAGE_KEY);
  });
});
