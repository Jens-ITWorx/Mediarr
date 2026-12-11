import { describe, expect, it } from "vitest";
import { categoryCellProblem, changedCells, clientCategoryCells, parseDomainCategoryMatrix } from "./domain-categories.js";

const matrix = parseDomainCategoryMatrix({
  domains: [
    { domain: "movie", defaults: ["mediarr-movies"] },
    { domain: "series", defaults: ["mediarr-tv"] },
    { domain: "book", defaults: ["mediarr-book-work", "mediarr-book-edition"] },
  ],
  clients: [
    { id: "a", name: "Alpha", enabled: true, clientCategory: null, categories: { movie: "films", adult: "x" } },
    { id: "b", name: "Beta", enabled: true, clientCategory: "everything", categories: {} },
  ],
})!;

describe("ST055 category per domain table", () => {
  it("reads the matrix and drops domains it does not know", () => {
    expect(matrix.clients[0]!.categories).toEqual({ movie: "films" });
    expect(parseDomainCategoryMatrix({ domains: [{ domain: "adult", defaults: [] }], clients: [] })).toBeNull();
  });

  it("shows the effective category and its source per cell", () => {
    const cells = clientCategoryCells(matrix, matrix.clients[0]!);
    expect(cells.movie).toEqual({ effective: "films", source: "domain", duplicate: false });
    expect(cells.book).toEqual({ effective: "mediarr-book-work / mediarr-book-edition", source: "default", duplicate: false });
  });

  it("warns when two domains of one client share a category", () => {
    const shared = clientCategoryCells(matrix, matrix.clients[1]!);
    expect(shared.movie.duplicate).toBe(true);
    expect(shared.series.source).toBe("client");
    const drafted = clientCategoryCells(matrix, matrix.clients[0]!, { series: "Films" });
    expect(drafted.movie.duplicate).toBe(true);
    expect(drafted.book.duplicate).toBe(false);
  });

  it("shows stored Music labels and submits explicit edits and clears", () => {
    const music = parseDomainCategoryMatrix({
      domains: [{ domain: "music", defaults: ["mediarr-music"] }],
      clients: [
        { id: "a", name: "Alpha", enabled: true, clientCategory: "global", categories: { music: "music" } },
      ],
    })!;
    const client = music.clients[0]!;
    expect(clientCategoryCells(music, client).music).toEqual({ effective: "music", source: "domain", duplicate: false });
    expect(clientCategoryCells(music, client, { music: "" }).music).toEqual({ effective: "global", source: "client", duplicate: false });
    expect(changedCells(client, { music: " music-library " })).toEqual({ music: "music-library" });
    expect(changedCells(client, { music: "" })).toEqual({ music: null });
  });

  it("validates cells and sends only real changes", () => {
    expect(categoryCellProblem("")).toBeNull();
    expect(categoryCellProblem("mediarr-adult")).toBe("reserved");
    expect(categoryCellProblem("a/b")).toBe("invalid");
    expect(changedCells(matrix.clients[0]!, { movie: "films", series: " tv ", book: "" })).toEqual({ series: "tv" });
    expect(changedCells(matrix.clients[0]!, { movie: "" })).toEqual({ movie: null });
  });
});
