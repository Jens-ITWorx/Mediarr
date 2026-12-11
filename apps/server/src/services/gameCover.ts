import type { Db } from "@mediarr/database";
import { artworkPresence } from "../routes/artwork.js";

/**
 * Resolve only registered artwork; game filenames are never fuzzy-matched to a provider. (OM095 looks
 * up an exact file name at libretro and stores it only after the image is proven to exist.)
 */
export async function gameCoverUrls(db: Db, ids: string[]): Promise<Map<string, string>> {
  const present = await artworkPresence(db, [...new Set(ids)], "poster");
  return new Map(ids.filter((id) => present.has(id)).map((id) => [id, `/api/v1/artwork/poster/${id}`]));
}
