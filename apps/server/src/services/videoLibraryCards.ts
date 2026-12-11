import type { Db } from "@mediarr/database";
import { artworkPresence, selectedArtworkUrls } from "../routes/artwork.js";

export interface VideoLibraryCardRow {identity_id:string;title:string;year:number|null;monitored:number}
/** Shared ordinary-library/upgrade card identity and artwork projection, batched by returned IDs. */
export async function projectVideoLibraryCards(db:Db,rows:readonly VideoLibraryCardRow[]) {
  const ids=rows.map(row=>row.identity_id);
  if(!ids.length)return [];
  const [present,selected]=await Promise.all([artworkPresence(db,ids,"poster"),selectedArtworkUrls(db,ids,"poster")]);
  return rows.map(row=>({id:row.identity_id,title:row.title,year:row.year,monitored:row.monitored===1,
    posterUrl:selected.get(row.identity_id) ?? (present.has(row.identity_id) ? `/api/v1/artwork/poster/${row.identity_id}` : null)}));
}
