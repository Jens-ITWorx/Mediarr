import { describe, expect, it } from "vitest";
import type { ListSourcesTable } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import { CsvListAdapter, LIST_SOURCE_DESCRIPTORS, parseCsv } from "./list-adapters.js";

/** Master TODO 270 — CSV list exports (IMDb / Letterboxd shape) as an import list source. */
const source = {
  name: "Watchlist",
  url: "https://lists.example/watchlist.csv",
} as ListSourcesTable;
const http = (text: string): HttpRequester => ({
  request: async () => ({
    statusCode: 200,
    headers: {},
    body: Buffer.from(text),
    url: "",
    text: () => text,
    json: () => null,
  }),
});

describe("CSV list adapter", () => {
  it("parses quoted fields and doubled quotes", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\n')).toEqual([
      ["a", "b, c", 'say "hi"'],
      ["1", "2", "3"],
    ]);
  });

  it("reads an IMDb-style export keyed by tt id, and a Letterboxd-style one by title/year", async () => {
    const imdb =
      "﻿Position,Const,Created,Title,Title Type,Year\n" +
      '1,tt0133093,2026-01-01,"Matrix, The",movie,1999\n' +
      "2,tt0816692,2026-01-02,Interstellar,movie,2014\n";
    expect(await new CsvListAdapter(http(imdb)).fetchItems(source)).toEqual([
      { externalKey: "imdb:tt0133093", title: "Matrix, The", year: 1999 },
      { externalKey: "imdb:tt0816692", title: "Interstellar", year: 2014 },
    ]);
    const letterboxd = "Date,Name,Year,Letterboxd URI\n2026-02-01,Dune,2021,https://boxd.it/x\n";
    expect(await new CsvListAdapter(http(letterboxd)).fetchItems(source)).toEqual([
      { externalKey: "title:dune-2021", title: "Dune", year: 2021 },
    ]);
    await expect(new CsvListAdapter(http("Foo,Bar\n1,2\n")).fetchItems(source)).rejects.toThrow(
      /Title/
    );
    await expect(new CsvListAdapter(http("<!doctype html><p>")).fetchItems(source)).rejects.toThrow(
      /web page/
    );
    expect(LIST_SOURCE_DESCRIPTORS.csv?.kind).toBe("csv");
  });
});
