import type { Db } from "@mediarr/database";
import { isAdultFile } from "./adultScope.js";
import { resourceLabels } from "../routes/blocklist.js";

/**
 * SN055: a pasted file path → the title it belongs to. Reads Mediarr's own records only (the
 * library file assets and their active OwnershipGraph claims); it never touches the filesystem, so
 * a path on a read-only mount is looked up exactly like any other.
 *  - managed: the file is a library file of a title Mediarr can name;
 *  - managed-unresolved: the file is in the library, but its title page cannot be named here;
 *  - not-found: no library file at this path (the Import Workbench is where to bring it in).
 * A file bound to a private item reads as not-found outside the private scope.
 */
export type PathOwner =
  | { state: "managed"; title: string; href: string | null; resourceRef: string; claims: number }
  | { state: "managed-unresolved"; claims: number }
  | { state: "not-found" };

/** A pasted path is accepted when it is absolute, single-line and bounded. */
export function normalizePastedPath(raw: string): string | null {
  const value = raw.trim().replace(/^["']|["']$/g, "");
  if (!value.startsWith("/") || value.startsWith("//") || value.length > 4096 || /[\0\r\n]/.test(value)) return null;
  if (value.split("/").some((segment) => segment === "..")) return null;
  return value.length > 1 ? value.replace(/\/+$/, "") : null;
}

export async function pathOwner(db: Db, path: string, scope: { adult: boolean }): Promise<PathOwner> {
  const asset = await db
    .selectFrom("file_assets")
    .select(["id"])
    .where("path", "=", path)
    .orderBy("missing_since", "asc")
    .executeTakeFirst();
  if (!asset) return { state: "not-found" };
  if (!scope.adult && (await isAdultFile(db, asset.id))) return { state: "not-found" };
  const claims = (
    await db
      .selectFrom("ownership_claims")
      .select(["owner_ref"])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", asset.id)
      .where("active", "=", 1)
      .execute()
  ).length;
  const refs: string[] = [];
  const edition = await db
    .selectFrom("movie_edition_files")
    .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
    .select(["movie_editions.movie_identity_id as movie"])
    .where("movie_edition_files.file_asset_id", "=", asset.id)
    .executeTakeFirst();
  if (edition) refs.push(`movie:${edition.movie}`);
  const episode = await db
    .selectFrom("episode_file_mappings")
    .select(["episode_identity_id"])
    .where("file_asset_id", "=", asset.id)
    .executeTakeFirst();
  if (episode) refs.push(`episode:${episode.episode_identity_id}`);
  if (refs.length > 0) {
    const labels = await resourceLabels(db, refs);
    const ref = refs[0]!;
    const label = labels.get(ref);
    if (label) return { state: "managed", title: label.title, href: label.href, resourceRef: ref, claims };
  }
  return { state: "managed-unresolved", claims };
}
