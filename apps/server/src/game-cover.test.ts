import { expect, it, vi } from "vitest";
import type { Db } from "@mediarr/database";
import * as artwork from "./routes/artwork.js";
import { gameCoverUrls } from "./services/gameCover.js";

it("exposes only registered requested covers through the local artwork endpoint", async () => {
  const db = {} as Db;
  const lookup = vi.spyOn(artwork, "artworkPresence").mockResolvedValue(new Set(["known", "unrequested"]));
  try {
    expect(await gameCoverUrls(db, ["known", "missing", "known"])).toEqual(new Map([["known", "/api/v1/artwork/poster/known"]]));
    expect(lookup).toHaveBeenCalledExactlyOnceWith(db, ["known", "missing"], "poster");
  } finally {
    lookup.mockRestore();
  }
});
