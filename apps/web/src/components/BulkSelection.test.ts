import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBulkSelection, bulkLoadedScope, SelectableCard } from "./BulkSelection.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setApiMutationScope } from "../lib/mutation-intents.js";

const storage = new Map<string, string>();
const sessionStorageFixture = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() { return storage.size; },
};

afterEach(() => { setApiMutationScope(null); storage.clear(); vi.unstubAllGlobals(); });

describe("large-library bulk selection", () => {
  it.each([{}, { updated: -1 }, { updated: 2 }, { updated: "1" }, { updated: 0.5 }])("refuses an unconfirmed update count %j", body => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
    return expect(applyBulkSelection("/movies/bulk", ["a"], "monitor")).rejects.toThrow();
  });

  it("stops before the next batch and reports the completed request", async () => {
    vi.stubGlobal("sessionStorage", sessionStorageFixture); setApiMutationScope('["fixture","admin",false]');
    const fetch = vi.fn(async () => Response.json({ updated: 500 }));
    vi.stubGlobal("fetch", fetch);
    let allowed = true;
    const progress: number[] = [];
    await expect(applyBulkSelection("/movies/bulk", Array.from({ length: 501 }, (_, i) => String(i)), "monitor",
      () => allowed, completed => { progress.push(completed); allowed = false; })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(progress).toEqual([500]);
  });

  it("sends bounded batches and reports the total actually updated", async () => {
    vi.stubGlobal("sessionStorage", sessionStorageFixture); setApiMutationScope('["fixture","admin",false]');
    const batches: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { ids: string[]; action: string };
      expect(body.action).toBe("unmonitor");
      expect(body.ids.length).toBeLessThanOrEqual(500);
      batches.push(body.ids);
      return Response.json({ updated: body.ids.length });
    }));
    const ids = Array.from({ length: 1581 }, (_, i) => `movie-${i}`);
    expect(await applyBulkSelection("/movies/bulk", ids, "unmonitor")).toEqual({ updated: 1581 });
    expect(batches.map((batch) => batch.length)).toEqual([500, 500, 500, 81]);
    expect(batches.flat()).toEqual(ids);
  });

  it("stops on a failed batch rather than reporting partial work as success", async () => {
    vi.stubGlobal("sessionStorage", sessionStorageFixture); setApiMutationScope('["fixture","admin",false]');
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ updated: 500 }))
      .mockResolvedValueOnce(Response.json({ code: "INTERNAL", message: "Unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    await expect(applyBulkSelection("/series/bulk", Array.from({ length: 1200 }, (_, i) => `series-${i}`), "monitor"))
      .rejects.toThrow("Unavailable");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("sends the mass-editor minimum availability action with each batch", async () => {
    vi.stubGlobal("sessionStorage", sessionStorageFixture); setApiMutationScope('["fixture","admin",false]');
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { ids: string[] };
      bodies.push(body);
      return Response.json({ updated: body.ids.length });
    }));
    const ids = Array.from({ length: 501 }, (_, i) => `movie-${i}`);
    expect(
      await applyBulkSelection("/movies/bulk", ids, {
        action: "set-minimum-availability",
        minimumAvailability: "in_cinemas",
      })
    ).toEqual({ updated: 501 });
    expect(bodies.map((b) => [b.action, b.minimumAvailability])).toEqual([
      ["set-minimum-availability", "in_cinemas"],
      ["set-minimum-availability", "in_cinemas"],
    ]);
  });
});

describe("select-all scope (MA055)", () => {
  it("says how many of the matches are loaded only when more match", () => {
    expect(bulkLoadedScope(24, 1581)).toEqual({ loaded: 24, matching: 1581 });
    expect(bulkLoadedScope(24, 24)).toBeNull();
    expect(bulkLoadedScope(24, undefined)).toBeNull();
  });
});

it("exposes the selection checkbox while removing card navigation from keyboard access", () => {
  const props = { id: "film", selected: true, active: true, label: "Example movie", onToggle: () => undefined, children: createElement("a", { href: "/movie/film" }, "Open movie") };
  const html = renderToStaticMarkup(createElement(SelectableCard, props));
  expect(html).toContain('type="checkbox"');
  expect(html).toContain('aria-label="Select Example movie"');
  expect(html).toContain('inert="" aria-hidden="true"');
  expect(html).not.toContain('role="button"');
  const ordinary = renderToStaticMarkup(createElement(SelectableCard, { ...props, active: false }));
  expect(ordinary).toContain('href="/movie/film"');
  expect(ordinary).not.toContain("inert");
});
