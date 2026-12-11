import { describe, expect, it, vi } from "vitest";
import { fetchInventory } from "./library-inventory.js";
import { api } from "./api.js";
vi.mock("./api.js", () => ({ api: vi.fn() }));
const selection = { q: "Alien", filter: "monitored" as const, sort: "year" as const, order: "desc" as const, genre: "Drama", decade: 1990, rootFolderId: "legacy-root", representationProfileId: "profile" };
describe("filtered inventory read scope", () => {
  it("carries every visible filter and public-only boundary on every page", async () => {
    vi.mocked(api).mockReset().mockResolvedValueOnce({ movies: [{ id: "first" }, { id: "second" }], filteredTotal: 3 }).mockResolvedValueOnce({ movies: [{ id: "last" }], filteredTotal: 3 });
    const guard = vi.fn();
    expect(await fetchInventory("/movies", "movies", selection, { publicOnly: true, assertCurrent: guard })).toEqual([{ id: "first" }, { id: "second" }, { id: "last" }]);
    expect(api).toHaveBeenCalledTimes(2);
    for (const [index, call] of vi.mocked(api).mock.calls.entries()) {
      const query = new URL(String(call[0]), "http://fixture").searchParams;
      for (const [key, value] of Object.entries(selection)) expect(query.get(key)).toBe(String(value));
      expect(query.get("publicOnly")).toBe("1"); expect(query.get("offset")).toBe(index === 0 ? "0" : "2");
    }
    expect(guard).toHaveBeenCalledTimes(5);
  });
  it("stops immediately after a held page resolves under an obsolete scope", async () => {
    let current = true;
    vi.mocked(api).mockReset().mockImplementationOnce(async () => { current = false; return { movies: [{ id: "private" }], filteredTotal: 2 }; });
    await expect(fetchInventory("/movies", "movies", selection, { assertCurrent: () => { if (!current) throw new Error("Scope changed"); } })).rejects.toThrow("Scope changed");
    expect(api).toHaveBeenCalledTimes(1);
  });
  it("propagates read cancellation before accepting a page", async () => {
    const controller = new AbortController();
    vi.mocked(api).mockReset().mockImplementationOnce(async () => { controller.abort(); return { movies: [{ id: "late" }], filteredTotal: 2 }; });
    await expect(fetchInventory("/movies", "movies", selection, { signal: controller.signal })).rejects.toThrow();
    expect(api).toHaveBeenCalledTimes(1);
  });
});
