import { describe, expect, it, vi } from "vitest";
import { MAX_BULK_SEARCH, runWantedBulkSearch } from "./wanted-bulk-search.js";
import { collectWantedTargets, runWantedSearchInBatches } from "./wanted-all-search.js";

const target = (n: number) => ({ resourceRef: `movie:${n}`, title: `Movie ${n}` });
const pages: Record<string, { items: { ref: string | null }[]; nextCursor: string | null }> = {
  start: { items: [{ ref: "movie:1" }, { ref: null }, { ref: "movie:2" }], nextCursor: "b" },
  b: { items: [{ ref: "movie:2" }, { ref: "movie:3" }], nextCursor: null },
};
const pick = (item: { ref: string | null }) => (item.ref ? { resourceRef: item.ref, title: item.ref } : null);

describe("search all wanted", () => {
  it("follows the cursor over every page and skips rows that cannot be searched", async () => {
    const read = vi.fn(async (cursor: string | null) => pages[cursor ?? "start"]!);
    const result = await collectWantedTargets(read, pick, () => true);
    expect(result).toEqual({ targets: ["movie:1", "movie:2", "movie:3"].map((ref) => ({ resourceRef: ref, title: ref })), truncated: false });
    expect(read.mock.calls.map(([cursor]) => cursor)).toEqual([null, "b"]);
  });

  it("stops at the cap and on a repeated cursor", async () => {
    expect((await collectWantedTargets(async (cursor) => pages[cursor ?? "start"]!, pick, () => true, 2)).truncated).toBe(true);
    const loop = vi.fn(async () => ({ items: [{ ref: "movie:9" }], nextCursor: "same" }));
    expect((await collectWantedTargets(loop, pick, () => true)).targets).toHaveLength(1);
    expect(loop).toHaveBeenCalledTimes(2);
  });

  it("searches more than one batch and reports the running total", async () => {
    const targets = Array.from({ length: MAX_BULK_SEARCH + 5 }, (_, n) => target(n));
    const progress: number[] = [];
    const send = vi.fn(async () => ({ grabbed: false, perSlot: [] }));
    const result = await runWantedSearchInBatches(
      targets,
      (batch, report) => runWantedBulkSearch(batch, send, () => true, (value) => progress.push(report(value).completed)),
      () => true
    );
    expect(send).toHaveBeenCalledTimes(targets.length);
    expect(result).toMatchObject({ requested: targets.length, completed: targets.length, remaining: [] });
    expect(progress.at(-1)).toBe(targets.length);
  });

  it("keeps every unsent title as remaining when stopped", async () => {
    const targets = Array.from({ length: MAX_BULK_SEARCH + 5 }, (_, n) => target(n));
    let sent = 0;
    const result = await runWantedSearchInBatches(
      targets,
      (batch, report) => runWantedBulkSearch(batch, async () => { sent++; return null; }, () => sent < 3, (value) => report(value)),
      () => sent < 3
    );
    expect(result.completed).toBe(3);
    expect(result.remaining).toHaveLength(targets.length - 3);
  });
});
